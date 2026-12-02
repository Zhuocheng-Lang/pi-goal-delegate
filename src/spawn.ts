/**
 * spawn.ts - the run directory layout and the one spawn recipe.
 *
 * A delegated child is started through a detached supervisor, never with a pipe
 * held by Pi. Pi's only handle on a run is a file descriptor it can close, and
 * closing it is what tears the run down.
 *
 * Records are owned, and each one has exactly one writer:
 *
 *   spec.json      parent, at admission, never rewritten afterwards
 *   meta.json      parent, admission facts and the current owner
 *   outcome.json   parent, when the run settles
 *   result.json    the child, its verdict, and nothing else
 *   state.json     the supervisor: pid, process group, exit, log cap
 *   inbox.jsonl    the parent, appended; the child reads it
 *   child.jsonl    the supervisor, the child's capped raw stdout
 *   control.jsonl  the supervisor, compact accounting and breaker events
 *   child.log      the supervisor, the child's stderr
 *
 * Before this split the supervisor wrote three files (pid.json, exit.json,
 * log-cap.json) that all described the same process, and a reader had to merge
 * them to answer one question. A fact about the child process now lives in
 * exactly one place.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Writable } from "node:stream";
import { PROTOCOL_TOOLS, RECORD_VERSION, RUN_DIR_ENV, RUN_TAG_ENV, SPEC_ENV } from "./contract.ts";

export const SUPERVISOR_PATH = fileURLToPath(new URL("./supervisor.mjs", import.meta.url));
export const WORKER_PATH = fileURLToPath(new URL("./worker.ts", import.meta.url));

/** Default 32 MiB per stream: a 300-turn JSON log is a few MiB, and the cap drains. */
export const DEFAULT_LOG_CAP_BYTES = 32 * 1024 * 1024;

export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

/** Root of every run record. PI_DELEGATE_HOME overrides it, which tests rely on. */
export function delegateRoot(): string {
	return process.env.PI_DELEGATE_HOME ?? join(agentDir(), "delegate");
}

/**
 * Run ids are `dl_<time36>_<random hex>`. Anything else is not a record this
 * extension created, and it is never allowed to name a path: a run id arrives
 * from the model (`delegate_status`) and from a command line, so a value like
 * `../../etc` must be rejected before it is joined to the record root.
 */
const RUN_ID = /^dl_[a-z0-9]+_[a-z0-9]+$/u;

export function isRunId(value: string): boolean {
	return RUN_ID.test(value);
}

export interface RunPaths {
	dir: string;
	spec: string;
	meta: string;
	state: string;
	events: string;
	/** Compact accounting and breaker events, written even after the raw log cap. */
	control: string;
	log: string;
	result: string;
	outcome: string;
	inbox: string;
	/** Claim file for workspace adoption: created with O_EXCL, one owner at a time. */
	lock: string;
	/** Read-only fallbacks for records written before state.json existed. */
	legacyExit: string;
	legacyPid: string;
	legacyCap: string;
}

export function runPaths(runId: string): RunPaths {
	if (!isRunId(runId)) throw new Error(`Not a run id: ${runId}`);
	const dir = join(delegateRoot(), runId);
	return {
		dir,
		spec: join(dir, "spec.json"),
		meta: join(dir, "meta.json"),
		state: join(dir, "state.json"),
		events: join(dir, "child.jsonl"),
		control: join(dir, "control.jsonl"),
		log: join(dir, "child.log"),
		result: join(dir, "result.json"),
		outcome: join(dir, "outcome.json"),
		inbox: join(dir, "inbox.jsonl"),
		lock: join(dir, "owner.lock"),
		legacyExit: join(dir, "exit.json"),
		legacyPid: join(dir, "pid.json"),
		legacyCap: join(dir, "log-cap.json"),
	};
}

/**
 * Create the run directory, private to this user.
 *
 * The record holds the goal, the context note, the child's full event log and
 * its stderr. On a shared machine that is the user's own source code, so the
 * directory is 0700 and every record inside it is 0600.
 */
export function ensureRunDir(paths: RunPaths): void {
	mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
}

/** Why a record could not be read. Each one means something different to a caller. */
export type ReadFailure =
	/** The file does not exist. A run that has not reached that stage yet. */
	| "missing"
	/** The file exists but this process cannot read it. */
	| "unreadable"
	/** The file is not JSON: a torn write, or a different tool. */
	| "malformed"
	/** The record was written by a version this code does not understand. */
	| "version";

/**
 * A read either produced a value or named why it did not.
 *
 * The discriminant is `kind`, not a boolean: with `strictNullChecks` off — which
 * is how the test suites are checked — a `true | false` field widens to
 * `boolean` and stops narrowing, while a string literal union keeps working in
 * both configurations.
 */
export type ReadResult<T> =
	| { kind: "ok"; path: string; value: T }
	| { kind: ReadFailure; path: string; detail: string };

/**
 * Read a JSON record as a result.
 *
 * The previous version returned `undefined` for every failure, which made "the
 * child has not written its verdict yet" and "the verdict is corrupt" the same
 * answer. A caller that has to distinguish them now can.
 */
export function readJson<T>(path: string): ReadResult<T> {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		const kind: ReadFailure = code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
		return { kind, path, detail: String(error) };
	}
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch (error) {
		return { kind: "malformed", path, detail: String(error) };
	}
	if (!checkVersion(value)) {
		return { kind: "version", path, detail: "unsupported record version" };
	}
	return { kind: "ok", path, value: value as T };
}

/**
 * Reject a record whose `version` this code does not implement.
 *
 * `version: 1` was written into every record and never read back, so a future
 * format would have been interpreted as this one. A record with no version is
 * still accepted: that is a record written before the check existed.
 */
export function checkVersion(value: unknown): boolean {
	if (typeof value !== "object" || value === null) return false;
	const version = (value as { version?: unknown }).version;
	if (version === undefined) return true;
	return version === RECORD_VERSION;
}

/** Read a record for one run id. An id that is not ours names no path. */
export function readRunJson<T>(runId: string, name: string): ReadResult<T> {
	if (!isRunId(runId)) {
		return { kind: "missing", path: name, detail: `not a run id: ${runId}` };
	}
	return readJson<T>(join(delegateRoot(), runId, name));
}

/** The value, or undefined. For callers that genuinely treat every failure alike. */
export function value<T>(result: ReadResult<T>): T | undefined {
	return result.kind === "ok" ? result.value : undefined;
}

/** Why the read failed, in a phrase a warning line can carry. */
export function describeRead<T>(result: ReadResult<T>): string | undefined {
	return result.kind === "ok" ? undefined : `${result.kind}: ${result.detail}`;
}

/** The outcome of a write. A failure is reported, never swallowed. */
export interface WriteResult {
	ok: boolean;
	error?: string;
}

/**
 * Write-temp-then-rename: a reader never observes a half-written record.
 *
 * The failure is returned instead of swallowed. A record this process cannot
 * write is a degraded run, and the caller decides what that costs: a spec that
 * cannot be written must fail the start, while a status field that cannot be
 * updated must not fail the settle that produced it.
 */
export function writeJsonAtomic(path: string, value: unknown): WriteResult {
	const temporary = `${path}.${process.pid}.tmp`;
	try {
		writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
		renameSync(temporary, path);
		return { ok: true };
	} catch (error) {
		reportWriteFailure(path, error);
		return { ok: false, error: String(error) };
	}
}

/** Write, and treat a failure as fatal for the operation that needed it. */
export function writeJsonOrThrow(path: string, value: unknown): void {
	const result = writeJsonAtomic(path, value);
	if (!result.ok) throw new Error(`cannot write ${path}: ${result.error}`);
}

let reportedWrite = false;

function reportWriteFailure(path: string, error: unknown): void {
	// Once per process: a run directory on a full disk would otherwise fill the
	// parent's stderr with one line per record.
	if (reportedWrite) return;
	reportedWrite = true;
	process.stderr.write(`[delegate] cannot write ${path}: ${String(error)}\n`);
}

/** Append one line to a record. Used for the steering inbox. */
export function appendJsonLine(path: string, value: unknown): WriteResult {
	try {
		writeFileSync(path, `${JSON.stringify(value)}\n`, { flag: "a", mode: 0o600 });
		return { ok: true };
	} catch (error) {
		reportWriteFailure(path, error);
		return { ok: false, error: String(error) };
	}
}

/**
 * How to start another Pi process.
 *
 * A JavaScript entry point is run by this Node binary. A packaged binary is its
 * own entry: process.argv[1] is absent or not a script. The two overrides exist
 * for a launcher that does not pass its own entry through, and for tests.
 */
export function piCommand(): { command: string; prefix: string[] } {
	const entryOverride = process.env.PI_DELEGATE_PI_ENTRY?.trim();
	if (entryOverride) return { command: process.execPath, prefix: [entryOverride] };
	const commandOverride = process.env.PI_DELEGATE_PI_COMMAND?.trim();
	if (commandOverride) return { command: commandOverride, prefix: [] };
	const entry = process.argv[1];
	if (entry && /\.(c|m)?js$/u.test(entry)) return { command: process.execPath, prefix: [entry] };
	return { command: process.execPath, prefix: [] };
}

export interface ChildArgvRequest {
	prompt: string;
	name: string;
	model?: string;
	thinking: string;
	tools?: string;
	/** Drop ambient extensions, skills, MCP servers and context files. */
	isolated?: boolean;
	/** Continue this session instead of starting a fresh one. */
	session?: string;
}

/**
 * Build the child's argument vector.
 *
 * --mode json is the contract with the parent: the child's stdout becomes the
 * durable event log that turn counts, usage and progress are read from.
 * The parent's model is passed explicitly: a child that inherits by omission
 * falls back to settings.json defaultModel, which is not the parent's model.
 */
export interface ChildCommand {
	command: string;
	args: string[];
}

export function buildChildCommand(request: ChildArgvRequest): ChildCommand {
	const { command, prefix } = piCommand();
	const args = [...prefix, "--mode", "json"];
	args.push("--name", request.name);
	args.push("--thinking", request.thinking);
	if (request.model) args.push("--model", request.model);
	if (request.isolated) args.push("--no-extensions", "--no-skills", "--no-mcp", "--no-context-files");
	if (request.session) args.push("--session", request.session);
	args.push("-e", WORKER_PATH);
	if (request.tools) args.push("--tools", request.tools);
	args.push("--", request.prompt);
	return { command, args };
}

export interface SpawnRequest {
	runId: string;
	paths: RunPaths;
	cwd: string;
	watch: boolean;
	capBytes?: number;
	/** The delegating session, named so permission asks can be forwarded to it. */
	sessionId: string;
}

/**
 * Name the delegating session for permission forwarding.
 *
 * @gotgenes/pi-permission-system treats PI_SUBAGENT_PARENT_SESSION as the parent
 * to forward an approval ask to, so delegation keeps authority with the human
 * instead of failing closed with "no interactive UI". An inherited value wins:
 * that is how a chain of delegations relays through the middle hop.
 */
/**
 * Name the variables a child must not see.
 *
 * The child runs with this process's authority, so it inherits the environment
 * by default: a provider key in the environment is how it authenticates, and
 * stripping the environment would break that. A caller that delegates work over
 * content it does not control names what it wants withheld instead:
 * `PI_DELEGATE_ENV_DROP=AWS_SECRET_ACCESS_KEY,GITHUB_TOKEN`.
 */
export const ENV_DROP = "PI_DELEGATE_ENV_DROP";

/** The environment a child is started with. */
export function childEnvironment(
	overrides: Record<string, string>,
	env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const child: NodeJS.ProcessEnv = { ...env, ...overrides };
	const drop = env[ENV_DROP];
	if (drop) {
		for (const entry of drop.split(",")) {
			const name = entry.trim();
			if (name) delete child[name];
		}
	}
	return child;
}

function childParentMarker(sessionId: string): Record<string, string> {
	if (process.env.PI_SUBAGENT_PARENT_SESSION) return {};
	return { PI_SUBAGENT_PARENT_SESSION: sessionId };
}

export interface SpawnResult {
	child: ChildProcess;
	/** fd 3: closing it means the owner is gone. Absent for workspace runs. */
	owner?: Writable;
}

/**
 * Spawn the detached supervisor.
 *
 * detached:true puts the supervisor in its own session and process group, so
 * Pi's exit sends it no signal and kill(-pgid) reaches the whole tree. The
 * supervisor's pid *is* its process group id, which is the containment handle
 * that survives on a platform without procfs.
 */
export function spawnSupervisor(request: SpawnRequest): SpawnResult {
	const capBytes = request.capBytes ?? DEFAULT_LOG_CAP_BYTES;
	const child = spawn(
		process.execPath,
		[SUPERVISOR_PATH, request.paths.dir, String(capBytes), request.watch ? "1" : "0", request.cwd],
		{
			cwd: request.cwd,
			env: childEnvironment({
				[RUN_TAG_ENV]: request.runId,
				[RUN_DIR_ENV]: request.paths.dir,
				[SPEC_ENV]: request.paths.spec,
				...childParentMarker(request.sessionId),
			}),
			detached: true,
			stdio: request.watch ? ["ignore", "ignore", "ignore", "pipe"] : ["ignore", "ignore", "ignore"],
			windowsHide: true,
		},
	);
	child.unref();
	const owner = request.watch ? ((child.stdio[3] as Writable | null) ?? undefined) : undefined;
	owner?.on("error", () => undefined);
	return { child, owner };
}

/**
 * The process group a detached supervisor leads.
 *
 * On POSIX, spawn(detached: true) calls setsid(2) in the child, so the
 * supervisor is a session and group leader and its pid is the pgid. That is an
 * observation, not an assumption: Windows has no such handle, and there the
 * answer is undefined and containment falls back to taskkill /T.
 */
export function pgidFor(spawned: SpawnResult): number | undefined {
	const pid = spawned.child.pid;
	if (!pid) return undefined;
	if (process.platform === "win32") return undefined;
	return pid;
}

/**
 * Merge the caller's tool allowlist with the tools a child cannot lose.
 *
 * Two entries are structural. The protocol tools are how a delegation ends.
 * codemode is how a child does anything at all when the host runs codemode in
 * mode "only": that mode hides every other tool from the model, so an
 * absolute allowlist without codemode would hand the child no visible tool.
 */
export function mergeTools(requested: string | undefined, parentActiveTools: readonly string[]): string | undefined {
	const trimmed = requested?.trim();
	if (!trimmed) return undefined;
	const entries = trimmed.split(",").map((entry) => entry.trim()).filter(Boolean);
	if (entries.length === 0) return undefined;
	const additive = entries.every((entry) => entry.startsWith("+") || entry.startsWith("-"));
	const required: string[] = [...PROTOCOL_TOOLS];
	if (!additive && parentActiveTools.includes("codemode")) {
		if (!entries.includes("codemode") && !entries.includes("*")) required.push("codemode");
	}
	const tail = additive ? required.map((name) => `+${name}`) : required;
	return [...entries, ...tail].join(",");
}
