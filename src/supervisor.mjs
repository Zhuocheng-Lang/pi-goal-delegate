/**
 * supervisor.mjs - the detached owner of one delegated child's output.
 *
 * Pi never holds the child's stdout. This process does, and it writes the bytes
 * to files in the run directory. That single property is what lets a run
 * outlive a turn, survive /reload, and be read back by a later Pi process.
 *
 * Contract:
 * - stdout of the child is the JSON event stream -> child.jsonl
 * - stderr of the child is diagnostics -> child.log
 * - the cap is a logging policy: past it we keep draining and discard the rest,
 *   because a reader that stops reading turns a full pipe into a hung child
 * - exit.json is sealed atomically after the child closes, always
 * - fd 3 is the owner watch: EOF means the owning Pi died and the tree must go.
 *   There is no in-band release: ownership never moves between processes while
 *   a run is live, so EOF is the whole protocol
 *
 * Usage: node supervisor.mjs <runDir> <capBytes> <watch 0|1> <cwd>
 */

import { spawn } from "node:child_process";
import { createReadStream, createWriteStream, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dir, capArgument, watchArgument, cwdArgument] = process.argv.slice(2);
if (!dir || capArgument === undefined) {
	throw new Error("usage: supervisor.mjs <runDir> <capBytes> <watch 0|1> <cwd>");
}
const capBytes = Math.max(0, Number.isFinite(Number(capArgument)) ? Math.trunc(Number(capArgument)) : 32 * 1024 * 1024);
const watch = watchArgument === "1";
const cwd = cwdArgument || process.cwd();

function writeJsonAtomic(name, value) {
	const path = join(dir, name);
	const temporary = path + "." + process.pid + ".tmp";
	// 0600: the run record holds the goal, the context note, and the child's
	// output. On a shared machine it is the user's own source.
	writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
	renameSync(temporary, path);
}

function writeIdentity() {
	const raw = readFileSync("/proc/self/stat", "utf8");
	const fields = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/);
	writeJsonAtomic("pid.json", {
		pid: process.pid,
		pgid: Number(fields[2]),
		starttime: Number(fields[19]),
		capturedAt: Date.now(),
	});
}

try {
	writeIdentity();
} catch {
	// Identity is a diagnostic on a platform without procfs, never a precondition.
}

let argv;
try {
	argv = JSON.parse(readFileSync(join(dir, "argv.json"), "utf8"));
} catch (error) {
	writeJsonAtomic("exit.json", { exitCode: null, signal: null, endedAt: Date.now(), error: "cannot read argv.json: " + String(error) });
	process.exit(1);
}

const stdout = createWriteStream(join(dir, "child.jsonl"), { flags: "a", mode: 0o600 });
const stderr = createWriteStream(join(dir, "child.log"), { flags: "a", mode: 0o600 });
for (const stream of [stdout, stderr]) stream.on("error", () => undefined);

const logged = { stdout: 0, stderr: 0 };
const capped = { stdout: false, stderr: false };

function append(streamName, chunk) {
	const stream = streamName === "stdout" ? stdout : stderr;
	const room = Math.max(0, capBytes - logged[streamName]);
	const slice = chunk.length <= room ? chunk : chunk.subarray(0, room);
	if (slice.length > 0) {
		stream.write(slice);
		logged[streamName] += slice.length;
	}
	if (slice.length < chunk.length && !capped[streamName]) {
		capped[streamName] = true;
		try {
			// Both streams can reach the cap, so the record names every one of
			// them instead of the last writer winning the file.
			writeJsonAtomic("log-cap.json", {
				stream: streamName,
				streams: Object.keys(capped).filter((name) => capped[name]),
				capBytes,
				reachedAt: Date.now(),
			});
		} catch {
			// Logging protection must not become a process-level failure.
		}
	}
}

let child;
try {
	child = spawn(argv.command, argv.args ?? [], {
		cwd,
		env: process.env,
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
} catch (error) {
	writeJsonAtomic("exit.json", { exitCode: null, signal: null, endedAt: Date.now(), error: "spawn failed: " + String(error) });
	process.exit(1);
}


child.stdout.on("data", (chunk) => append("stdout", chunk));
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
await Promise.all([closeStream(stdout), closeStream(stderr)]);
writeJsonAtomic("exit.json", {
	exitCode: outcome.exitCode ?? null,
	exitCodeRaw: outcome.exitCode,
	signal: outcome.signal ?? null,
	endedAt: Date.now(),
	...(
		outcome.error ? { error: outcome.error } : {}
	),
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
