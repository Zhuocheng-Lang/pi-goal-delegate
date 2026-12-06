/**
 * supervisor.mjs - the detached owner of one delegated child's output.
 *
 * Pi never holds the child's stdout. This process does, and it writes the bytes
 * to files in the run directory. That single property is what lets a run
 * outlive a turn, survive /reload, and be read back by a later Pi process.
 *
 * Contract:
 * - stdout of the child is the raw JSON event stream -> child.jsonl
 * - compact accounting and breaker events survive the raw cap -> control.jsonl
 * - stderr of the child is diagnostics -> child.log
 * - the cap is a logging policy: past it we keep draining and discard the rest,
 *   because a reader that stops reading turns a full pipe into a hung child
 * - state.json is the single record of this process, sealed atomically:
 *   { version, runId, supervisor: {pid, pgid, start}, childPid, capBytes,
 *     capped: [...], exit?: {...}, sealedAt? }
 *   It replaces pid.json, exit.json and log-cap.json, which described the same
 *   process in three files that a reader had to merge.
 * - fd 3 is the owner watch: EOF means the owning Pi died and the tree must go.
 *   There is no in-band release: ownership never moves between processes while
 *   a run is live, so EOF is the whole protocol
 *
 * Usage: node supervisor.mjs <runDir> <capBytes> <watch 0|1> <cwd>
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

const RECORD_VERSION = 1;

const [dir, capArgument, watchArgument, cwdArgument] = process.argv.slice(2);
if (!dir || capArgument === undefined) {
	throw new Error("usage: supervisor.mjs <runDir> <capBytes> <watch 0|1> <cwd>");
}
const capBytes = Math.max(0, Number.isFinite(Number(capArgument)) ? Math.trunc(Number(capArgument)) : 32 * 1024 * 1024);
const watch = watchArgument === "1";
const cwd = cwdArgument || process.cwd();

const WIN_SHARING_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RETRY_WAIT = new Int32Array(new SharedArrayBuffer(4));

/**
 * Write and rename, retrying a transient Windows sharing conflict.
 *
 * Windows refuses to replace a file another handle has open, and reports it as
 * EPERM, EACCES or EBUSY; a scanner or an indexer holding state.json for a few
 * milliseconds is the whole failure. POSIX replaces the file in one step, so the
 * first error there is a real error and propagates.
 */
function retryWinSharingSync(operation, timeoutMs = 2000, maxAttempts = 10) {
	const deadline = Date.now() + timeoutMs;
	for (let attempt = 0; ; attempt += 1) {
		try {
			return operation();
		} catch (error) {
			const sharing = WIN_SHARING_CODES.has(error?.code ?? "");
			if (process.platform !== "win32" || !sharing || attempt + 1 >= maxAttempts) throw error;
			const left = deadline - Date.now();
			if (left <= 0) throw error;
			Atomics.wait(RETRY_WAIT, 0, 0, Math.min(left, Math.min(100, 10 * (attempt + 1))));
		}
	}
}

function writeJsonAtomic(name, value) {
	const path = join(dir, name);
	const temporary = path + "." + process.pid + ".tmp";
	try {
		retryWinSharingSync(() => {
			// 0600: the run record holds the goal, the context note, and the child's
			// output. On a shared machine it is the user's own source.
			writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
			renameSync(temporary, path);
		});
	} catch (error) {
		try {
			unlinkSync(temporary);
		} catch {
			// never created, or already gone
		}
		throw error;
	}
}

/**
 * The one record this process owns.
 *
 * Every field is a fact about this process or about the child it started. The
 * parent never writes it, and it is never rewritten in place: the whole record
 * is written through a temp file, so a reader sees either the previous state or
 * the next one.
 */
const state = {
	version: RECORD_VERSION,
	runId: null,
	supervisor: { pid: process.pid },
	childPid: null,
	capBytes,
	capped: [],
	startedAt: Date.now(),
};

function sealState(patch) {
	Object.assign(state, patch);
	try {
		writeJsonAtomic("state.json", state);
	} catch {
		// A record we cannot write is a diagnostic loss, not a reason to leave the
		// child unsupervised. The exit status still reaches the parent.
	}
}

try {
	const raw = readFileSync(join(dir, "spec.json"), "utf8");
	const spec = JSON.parse(raw);
	if (spec && typeof spec === "object" && (spec.version === undefined || spec.version === RECORD_VERSION)) {
		state.runId = typeof spec.runId === "string" ? spec.runId : null;
	}
} catch {
	// The run id in the record is a convenience; the directory name is the id.
}

try {
	const raw = readFileSync("/proc/self/stat", "utf8");
	const fields = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/);
	state.supervisor = {
		pid: process.pid,
		pgid: Number(fields[2]),
		start: Number(fields[19]),
		capturedAt: Date.now(),
	};
} catch {
	// Without procfs, the supervisor's pid is its process group id anyway
	// (spawn detached), so the group handle survives even here.
	state.supervisor = { pid: process.pid, pgid: process.platform === "win32" ? null : process.pid, capturedAt: Date.now() };
}
sealState({});

let argv;
try {
	const spec = JSON.parse(readFileSync(join(dir, "spec.json"), "utf8"));
	argv = spec.child;
	if (!argv || typeof argv !== "object" || !Array.isArray(argv.args)) throw new Error("spec.child is missing");
} catch (error) {
	sealState({
		exit: { exitCode: null, signal: null, endedAt: Date.now(), error: "cannot read the child command: " + String(error) },
		sealedAt: Date.now(),
	});
	process.exit(1);
}

const stdout = createWriteStream(join(dir, "child.jsonl"), { flags: "a", mode: 0o600 });
const stderr = createWriteStream(join(dir, "child.log"), { flags: "a", mode: 0o600 });
const control = createWriteStream(join(dir, "control.jsonl"), { flags: "a", mode: 0o600 });
for (const stream of [stdout, stderr, control]) stream.on("error", () => undefined);

function canonical(value) {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map(canonical);
	const sorted = {};
	for (const key of Object.keys(value).sort()) sorted[key] = canonical(value[key]);
	return sorted;
}

function signature(toolName, args) {
	const canonicalArgs = JSON.stringify(canonical(args ?? {}));
	return `${String(toolName ?? "?")}:${createHash("sha256").update(canonicalArgs).digest("hex")}`;
}

/** Copy only accounting and breaker facts; never large tool results or thinking payloads. */
function controlEvent(event) {
	switch (event.type) {
		case "session":
			return { type: "session", id: event.id };
		case "turn_start":
		case "agent_settled":
			return { type: event.type };
		case "tool_execution_start":
			return {
				type: event.type,
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				signature: signature(event.toolName, event.args),
			};
		case "tool_execution_end":
			return { type: event.type, toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError === true };
		case "message_end": {
			const message = event.message;
			if (!message || message.role !== "assistant") return undefined;
			// The text of a message can arrive as one string or as content blocks.
			// Dropping the string form left lastText empty, which silently disabled
			// the parent's idle-answer breaker for that child.
			const content =
				typeof message.content === "string"
					? [{ type: "text", text: message.content.slice(-4000) }]
					: Array.isArray(message.content)
						? message.content
								.filter((block) => block?.type === "text" && typeof block.text === "string")
								.map((block) => ({ type: "text", text: block.text.slice(-4000) }))
						: [];
			return {
				type: event.type,
				message: {
					role: "assistant",
					content,
					usage: message.usage,
					errorMessage: typeof message.errorMessage === "string" ? message.errorMessage.slice(-2000) : undefined,
					stopReason: message.stopReason,
				},
			};
		}
		case "compaction_end":
			return {
				type: event.type,
				result: event.result ? { usage: event.result.usage } : undefined,
				errorMessage: typeof event.errorMessage === "string" ? event.errorMessage.slice(-2000) : undefined,
			};
		case "auto_retry_end":
			return { type: event.type, success: event.success, finalError: typeof event.finalError === "string" ? event.finalError.slice(-2000) : undefined };
		case "extension_error":
			return { type: event.type, error: typeof event.error === "string" ? event.error.slice(-2000) : undefined };
		default:
			return undefined;
	}
}

// Decode with a stateful decoder: a pipe chunk can split a multi-byte UTF-8
// character in half, and chunk.toString() would turn both halves into U+FFFD.
// That corrupts lastText and the call signature used for repetition detection.
const controlDecoder = new StringDecoder("utf8");
let controlBuffer = "";

function parseControlLine(line) {
	if (!line.trim()) return;
	try {
		const compact = controlEvent(JSON.parse(line));
		if (compact) control.write(JSON.stringify(compact) + "\n");
	} catch {
		// A torn or non-JSON raw line is payload, not a control failure.
	}
}

function observeControl(chunk) {
	controlBuffer += typeof chunk === "string" ? chunk : controlDecoder.write(chunk);
	const lines = controlBuffer.split("\n");
	controlBuffer = lines.pop() ?? "";
	if (controlBuffer.length > 4 * 1024 * 1024) controlBuffer = "";
	for (const line of lines) parseControlLine(line);
}

/** Emit whatever the child wrote without a final newline before the file closes. */
function flushControl() {
	const rest = controlBuffer + controlDecoder.end();
	controlBuffer = "";
	parseControlLine(rest);
}

const logged = { stdout: 0, stderr: 0 };

function append(streamName, chunk) {
	const stream = streamName === "stdout" ? stdout : stderr;
	const room = Math.max(0, capBytes - logged[streamName]);
	const slice = chunk.length <= room ? chunk : chunk.subarray(0, room);
	if (slice.length > 0) {
		stream.write(slice);
		logged[streamName] += slice.length;
	}
	if (slice.length < chunk.length && !state.capped.includes(streamName)) {
		// Both streams can reach the cap, so the record names every one of them
		// instead of the last writer winning.
		state.capped = [...state.capped, streamName];
		sealState({ capReachedAt: Date.now() });
	}
}

// A standalone Bun host starts this supervisor with BUN_BE_BUN=1 so the Pi
// binary behaves as a plain Bun runtime. The child must be a real Pi, so the
// flag stops here: inherited, it would turn the child into Bun as well.
const childEnv = { ...process.env };
delete childEnv.BUN_BE_BUN;

let child;
try {
	child = spawn(argv.command, argv.args, {
		cwd,
		env: childEnv,
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
} catch (error) {
	sealState({
		exit: { exitCode: null, signal: null, endedAt: Date.now(), error: "spawn failed: " + String(error) },
		sealedAt: Date.now(),
	});
	process.exit(1);
}

state.childPid = child.pid ?? null;
sealState({});

child.stdout.on("data", (chunk) => {
	append("stdout", chunk);
	observeControl(chunk);
});
child.stderr.on("data", (chunk) => append("stderr", chunk));

let settled = false;
let killTimer;
let owner;

// A group signal reaches this supervisor too. Absorb TERM so the exit record
// is sealed before we go; cancellation escalates to KILL when that is not enough.
process.on("SIGTERM", () => undefined);
process.on("SIGHUP", () => undefined);

function terminateTree() {
	if (settled) return;
	try {
		process.kill(-process.pid, "SIGTERM");
	} catch {
		try {
			child.kill("SIGTERM");
		} catch {
			// already gone
		}
	}
	if (killTimer) clearTimeout(killTimer);
	killTimer = setTimeout(() => {
		try {
			process.kill(-process.pid, "SIGKILL");
		} catch {
			// already gone
		}
	}, 1500);
	killTimer.unref();
}

if (watch) {
	const ownerStream = createReadStream("", { fd: 3, autoClose: true });
	owner = ownerStream;
	// Resume, or the stream stays paused and 'end' never arrives: a paused stream
	// is only read on demand, and nothing here demands anything.
	ownerStream.on("end", terminateTree);
	ownerStream.on("error", terminateTree);
	ownerStream.resume();
}

function closeStream(stream) {
	return new Promise((resolve) => stream.end(resolve));
}

const outcome = await new Promise((resolve) => {
	child.once("error", (error) => resolve({ exitCode: null, signal: null, error: String(error) }));
	child.once("close", (exitCode, signal) => resolve({ exitCode, signal }));
});
settled = true;
if (killTimer) clearTimeout(killTimer);
if (owner) owner.destroy();
flushControl();
await Promise.all([closeStream(stdout), closeStream(stderr), closeStream(control)]);
sealState({
	exit: {
		exitCode: outcome.exitCode ?? null,
		exitCodeRaw: outcome.exitCode,
		signal: outcome.signal ?? null,
		endedAt: Date.now(),
		...(outcome.error ? { error: outcome.error } : {}),
	},
	sealedAt: Date.now(),
});
// No supervisor outlives its sealed outcome, and it leaves the way a process
// should: a controlled exit with a status code, not a signal to itself. The
// owner watch and the signal handlers existed to keep the tree alive while the
// child ran; with the exit record durable they are only handles holding the
// event loop open, so they are dropped before the exit.
process.removeAllListeners("SIGTERM");
process.removeAllListeners("SIGHUP");
if (owner) owner.destroy();
process.exit(outcome.error ? 1 : 0);
