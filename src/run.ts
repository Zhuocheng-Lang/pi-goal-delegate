/**
 * run.ts - one delegation's lifecycle.
 *
 * Start admits the run and returns a handle. Settle is discovered from the run
 * directory, not from a pipe: the supervisor seals exit.json, and the child
 * seals result.json with its own verdict. A parent that dies leaves both on
 * disk, which is what makes a later process able to re-adopt the run.
 *
 * Nothing here blocks on the child. The only wait is the bounded inline window
 * that turns an immediate failure into an immediate error.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import {
	addUsage,
	buildGoalPrompt,
	emptyProgress,
	emptyUsage,
	formatDuration,
	formatUsage,
	isTerminal,
	shortGoal,
	type RunProgress,
	type RunScope,
	type RunSpec,
	type RunStatus,
	type Usage,
} from "./contract.ts";
import { foldText, LiveTail, readRange } from "./events.ts";
import {
	fence,
	identityAlive,
	pgidOf,
	processIdentity,
	signalGroup,
	sleep,
	supportsFence,
	verifyGone,
	type ProcessGroupRef,
	type ProcessIdentity,
} from "./identity.ts";
import {
	buildChildCommand,
	ensureRunDir,
	mergeTools,
	readJson,
	readRunJson,
	runPaths,
	spawnSupervisor,
	writeJsonAtomic,
	type RunPaths,
} from "./spawn.ts";

const TICK_MS = 250;
const INLINE_LIMIT_MS = 10_000;

/** What the child writes at the moment it has a verdict. */
export interface ChildResult {
	version?: number;
	runId?: string;
	status?: string;
	summary?: string;
	evidence?: string;
	turns?: number;
	maxTurns?: number;
	toolCalls?: number;
	usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; cost?: number };
	sessionFile?: string;
	startedAt?: number;
	finishedAt?: number;
	durationMs?: number;
	error?: string;
}

export interface ExitRecord {
	exitCode?: number | null;
	signal?: string | null;
	endedAt?: number;
	error?: string;
}

export interface RunMetaRecord {
	version: 1;
	runId: string;
	scope: RunScope;
	status: RunStatus;
	goal: string;
	cwd: string;
	startedAt: number;
	endedAt?: number;
	maxTurns: number;
	timeoutMinutes: number;
	model?: string;
	modelSource: RunSpec["modelSource"];
	containment: "fence" | "group";
	/**
	 * The session directory that started the run. Workspace adoption is keyed on
	 * this, not on the child's cwd: a delegation started from a project may work
	 * in a subdirectory, and the project is still the owner.
	 */
	sessionCwd?: string;
	/** Identity of the supervisor: the process that owns the run. */
	identity?: ProcessIdentity;
	pgid?: number;
	owner: { pid: number; sessionId: string; identity?: ProcessIdentity };
}

export interface RunOutcome {
	version: 1;
	runId: string;
	runDir: string;
	goal: string;
	status: RunStatus;
	turns: number;
	maxTurns: number;
	toolCalls: number;
	durationMs: number;
	summary: string;
	evidence?: string;
	sessionFile?: string;
	model?: string;
	modelSource: RunSpec["modelSource"];
	usage: Usage;
	exitCode: number | null;
	signal: string | null;
	containment: "fence" | "group";
	leakedPids?: number[];
	logCapReached?: boolean;
	settledInline?: boolean;
	error?: string;
}

export interface StartRequest {
	goal: string;
	doneWhen?: string;
	context?: string;
	maxTurns: number;
	timeoutMinutes: number;
	model?: string;
	modelSource: RunSpec["modelSource"];
	thinking: string;
	tools?: string;
	cwd: string;
	/** The session directory, recorded so a later session can re-adopt the run. */
	sessionCwd?: string;
	scope: RunScope;
	sessionId: string;
	/** Drop ambient extensions, skills, MCP servers and context files. */
	isolated?: boolean;
	/** Bounded wait for an immediate settle. 0 returns the handle at once. */
	inlineSettleMs?: number;
	/**
	 * Called once admission is real: spec on disk, supervisor spawned, watcher
	 * running. A registry uses it to register the handle before the inline wait,
	 * so a run is visible and claimable while that wait is still open.
	 */
	onAdmitted?: (handle: RunHandle) => void;
	/** Tools active in the parent, used to keep codemode callable in the child. */
	parentActiveTools?: readonly string[];
	onProgress?: (progress: RunProgress, status: RunStatus) => void;
	onSettle?: (outcome: RunOutcome) => void;
}

export interface RunHandle {
	runId: string;
	runDir: string;
	readonly paths: RunPaths;
	status: RunStatus;
	/** The goal exactly as the child received it. */
	readonly goal: string;
	/** session runs die with the session; workspace runs outlive Pi. */
	readonly scope: RunScope;
	readonly maxTurns: number;
	readonly model?: string;
	readonly progress: RunProgress;
	outcome?: RunOutcome;
	readonly startedAt: number;
	/** This process holds the owner descriptor and may reap the run. */
	readonly canReap: boolean;
	readonly done: Promise<RunOutcome>;
	/** Stop the run. graceMs is the window between the graceful signal and the fence. */
	cancel: (reason?: "abort" | "timeout", graceMs?: number) => Promise<RunOutcome>;
}

function newRunId(): string {
	return `dl_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function boundedText(text: string | undefined, limit: number): string {
	const trimmed = (text ?? "").trim();
	return trimmed.length > limit ? trimmed.slice(-limit) : trimmed;
}

interface Runtime {
	paths: RunPaths;
	spec: RunSpec;
	identity?: ProcessIdentity;
	groups: ProcessGroupRef[];
	killReason?: "abort" | "timeout";
	finalized: boolean;
	/** Set before the first await inside sealing, so a second caller joins it. */
	finalizing?: Promise<RunOutcome>;
	leakedPids?: number[];
	tailer?: LiveTail;
	/** fd 3 for a session-scoped run: the owner watch. Closed when the run ends. */
	owner?: import("node:stream").Writable;
	tick?: ReturnType<typeof setInterval>;
	deadline?: ReturnType<typeof setTimeout>;
	onSettle?: (outcome: RunOutcome) => void;
	onProgress?: (progress: RunProgress, status: RunStatus) => void;
	resolveDone: (outcome: RunOutcome) => void;
	lastProgressAt: number;
}

function containmentMode(): "fence" | "group" {
	return supportsFence() ? "fence" : "group";
}

function statusFrom(killReason: Runtime["killReason"], result: ChildResult | undefined): RunStatus {
	if (killReason === "timeout") return "timeout";
	if (killReason === "abort") return "aborted";
	if (result?.status && result.status !== "stopped" && isTerminal(result.status as RunStatus)) {
		return result.status as RunStatus;
	}
	// No verdict, or a torn one: the delegation did not succeed, and inventing
	// success from exit code 0 would report a protocol violation as an answer.
	return "error";
}

function summarize(result: ChildResult | undefined, progress: RunProgress, exit: ExitRecord | undefined): string {
	const fromChild = boundedText(result?.summary, 4000);
	if (fromChild) return fromChild;
	const fromText = boundedText(progress.lastText, 4000);
	if (fromText) return fromText;
	const fromError = boundedText(result?.error ?? progress.lastError ?? exit?.error, 2000);
	if (fromError) return fromError;
	return "The child produced no summary.";
}

function mergeUsage(result: ChildResult | undefined, progress: RunProgress): Usage {
	if (result?.usage && typeof result.usage === "object") {
		const total = emptyUsage();
		addUsage(total, result.usage);
		if (total.totalTokens > 0 || total.cost > 0) return total;
	}
	return progress.usage;
}

/**
 * Finalize exactly once.
 *
 * The child's verdict wins over anything the parent inferred, except for the
 * two reasons the parent itself imposed. A run with no exit record and no
 * verdict is an error, never a success.
 */
function finalize(runtime: Runtime, handle: RunHandle): Promise<RunOutcome> {
	if (runtime.finalizing) return runtime.finalizing;
	runtime.finalized = true;
	// The owner watch is a file descriptor held by this process. Left open, it
	// keeps a print-mode parent alive after its last run settled.
	runtime.owner?.destroy();
	runtime.owner = undefined;
	runtime.finalizing = seal(runtime, handle);
	return runtime.finalizing;
}

async function seal(runtime: Runtime, handle: RunHandle): Promise<RunOutcome> {
	if (runtime.tick) clearInterval(runtime.tick);
	if (runtime.deadline) clearTimeout(runtime.deadline);
	try {
		await runtime.tailer?.poll();
	} catch {
		// A torn tail costs detail, not the outcome.
	}
	const result = readJson<ChildResult>(runtime.paths.result);
	const exit = readJson<ExitRecord>(runtime.paths.exit);
	const status = statusFrom(runtime.killReason, result);
	const turns = Math.max(result?.turns ?? 0, handle.progress.turns);
	const durationMs = Date.now() - runtime.spec.createdAt;
	const outcome: RunOutcome = {
		version: 1,
		runId: runtime.spec.runId,
		runDir: runtime.paths.dir,
		goal: runtime.spec.goal,
		status,
		turns,
		maxTurns: runtime.spec.maxTurns,
		toolCalls: Math.max(result?.toolCalls ?? 0, handle.progress.toolCalls),
		durationMs,
		summary: summarize(result, handle.progress, exit),
		evidence: result?.evidence?.trim() || undefined,
		sessionFile: result?.sessionFile,
		model: runtime.spec.model,
		modelSource: runtime.spec.modelSource,
		usage: mergeUsage(result, handle.progress),
		exitCode: exit?.exitCode ?? null,
		signal: exit?.signal ?? null,
		containment: containmentMode(),
		leakedPids: runtime.leakedPids,
		logCapReached: existsSync(runtime.paths.cap),
		error: result?.error ?? exit?.error,
	};
	writeJsonAtomic(runtime.paths.outcome, outcome);
	const meta = readJson<RunMetaRecord>(runtime.paths.meta);
	if (meta) {
		meta.status = status;
		meta.endedAt = Date.now();
		writeJsonAtomic(runtime.paths.meta, meta);
	}
	handle.status = status;
	handle.outcome = outcome;
	runtime.onSettle?.(outcome);
	runtime.resolveDone(outcome);
	return outcome;
}

function killGroup(runtime: Runtime, signal: NodeJS.Signals): void {
	if (runtime.groups.length > 0 && signalGroup(runtime.groups[0]?.pgid, signal)) return;
	if (runtime.identity) {
		try {
			process.kill(runtime.identity.pid, signal);
		} catch {
			// already gone
		}
	}
}

/**
 * The cancellation ladder: graceful signal, grace period, fence, verification.
 *
 * A signal asks the tree to stop. The fence proves that it did. Cancelling the
 * run is not cancelling a waiter: an await that gave up leaves this untouched.
 */
async function cancelRun(
	runtime: Runtime,
	handle: RunHandle,
	reason: "abort" | "timeout",
	graceMs = 3000,
): Promise<RunOutcome> {
	if (runtime.finalizing) return runtime.finalizing;
	if (!runtime.killReason) runtime.killReason = reason;
	if (handle.canReap) {
		killGroup(runtime, "SIGTERM");
		const deadline = Date.now() + Math.max(0, graceMs);
		while (Date.now() < deadline) {
			if (existsSync(runtime.paths.exit)) break;
			await sleep(100);
		}
		// The fence runs even when the leader exited. A leader that dies on SIGTERM
		// says nothing about its children, and a heavy grandchild is exactly the
		// case containment exists for.
		await fence({
			tag: runtime.spec.runId,
			identities: runtime.identity ? [runtime.identity] : [],
			groups: runtime.groups,
			deadlineMs: 3000,
		});
		const verdict = verifyGone(
			runtime.spec.runId,
			runtime.identity ? [runtime.identity] : [],
			runtime.groups,
		);
		if (!verdict.gone) runtime.leakedPids = verdict.remaining;
	}
	return finalize(runtime, handle);
}

function buildSpec(runId: string, request: StartRequest): RunSpec {
	return {
		version: 1,
		runId,
		goal: request.goal,
		doneWhen: request.doneWhen,
		context: request.context,
		maxTurns: request.maxTurns,
		timeoutMinutes: request.timeoutMinutes,
		deadline: Date.now() + request.timeoutMinutes * 60_000,
		resultPath: runPaths(runId).result,
		model: request.model,
		modelSource: request.modelSource,
		thinking: request.thinking,
		tools: request.tools,
		cwd: request.cwd,
		scope: request.scope,
		sessionId: request.sessionId,
		isolated: request.isolated,
		createdAt: Date.now(),
	};
}

/**
 * Follow a live run to its settle.
 *
 * The tick is not a poll of the agent's status: it is the internal observer of a
 * file another process appends to. Reading it incrementally is what turns a
 * durable log into a live turn count and a live cost.
 */
function watch(runtime: Runtime, handle: RunHandle, startOffset: number): void {
	const { paths } = runtime;
	const progress = handle.progress;
	const tailer = new LiveTail(paths.events, progress, readRange, startOffset);
	runtime.tailer = tailer;
	// One poll at a time. A large log, or the fence that follows a dead
	// supervisor, can outlast the tick; two overlapping polls would read the same
	// bytes twice and fence the same tree twice.
	let polling = false;
	const tick = setInterval(() => {
		if (polling) return;
		polling = true;
		void (async () => {
			try {
				if (runtime.finalized) return;
			const before = progress.turns + progress.usage.totalTokens + progress.toolCalls;
			const tail = await tailer.poll();
			const after = progress.turns + progress.usage.totalTokens + progress.toolCalls;
			if (tail.changed && after !== before) {
				runtime.lastProgressAt = Date.now();
				const live: RunStatus =
					runtime.killReason === "timeout" ? "timeout" : runtime.killReason === "abort" ? "aborted" : "running";
				handle.status = live;
				runtime.onProgress?.(progress, live);
			}
			if (existsSync(paths.exit)) {
				await finalize(runtime, handle);
				return;
			}
			// A supervisor that vanished without sealing its outcome was killed
			// from outside. The tree may still be alive, so it is fenced before
			// the run is called failed.
			if (runtime.identity && !identityAlive(runtime.identity) && Date.now() - runtime.lastProgressAt > 2000) {
				await fence({ tag: runtime.spec.runId, identities: [runtime.identity], groups: runtime.groups, deadlineMs: 2000 });
				await finalize(runtime, handle);
			}
			} finally {
				polling = false;
			}
		})();
	}, TICK_MS);
	// The timers stay referenced on purpose. A run is owned until it settles, so a
	// print-mode parent waits for it instead of exiting and orphaning the child.
	runtime.tick = tick;
	const remaining = Math.max(1000, runtime.spec.deadline - Date.now());
	runtime.deadline = setTimeout(() => {
		void cancelRun(runtime, handle, "timeout");
	}, remaining);
}

/**
 * Admit a run and return its handle.
 *
 * Admission is the only thing this call guarantees: a live supervisor, a spec on
 * disk, and a recorded identity. It does not wait for the goal.
 */
export async function startRun(request: StartRequest): Promise<RunHandle> {
	const runId = newRunId();
	const paths = runPaths(runId);
	ensureRunDir(paths);
	const spec = buildSpec(runId, request);
	writeJsonAtomic(paths.spec, spec);
	const tools = mergeTools(request.tools, request.parentActiveTools ?? []);
	const child = buildChildCommand({
		prompt: buildGoalPrompt(spec),
		name: `delegate: ${shortGoal(request.goal, 40)}`,
		model: spec.model,
		thinking: spec.thinking,
		tools,
		isolated: request.isolated,
	});
	writeJsonAtomic(paths.argv, child);

	const progress = emptyProgress();
	let resolveDone: (outcome: RunOutcome) => void = () => undefined;
	const done = new Promise<RunOutcome>((resolve) => {
		resolveDone = resolve;
	});
	const runtime: Runtime = {
		paths,
		spec,
		groups: [],
		finalized: false,
		onSettle: request.onSettle,
		onProgress: request.onProgress,
		resolveDone,
		lastProgressAt: Date.now(),
	};

	const handle: RunHandle = {
		runId,
		runDir: paths.dir,
		paths,
		status: "starting",
		goal: spec.goal,
		scope: spec.scope,
		maxTurns: spec.maxTurns,
		model: spec.model,
		progress,
		startedAt: spec.createdAt,
		canReap: true,
		done,
		cancel: (reason: "abort" | "timeout" = "abort", graceMs?: number) =>
			cancelRun(runtime, handle, reason, graceMs),
	};

	let spawned: ReturnType<typeof spawnSupervisor>;
	try {
		spawned = spawnSupervisor({
			runId,
			paths,
			cwd: request.cwd,
			watch: request.scope === "session",
			sessionId: request.sessionId,
		});
	} catch (error) {
		writeJsonAtomic(paths.exit, { exitCode: null, signal: null, endedAt: Date.now(), error: String(error) });
		await finalize(runtime, handle);
		return handle;
	}

	// The supervisor writes pid.json itself. Reading the identity from the live
	// pid is equivalent and skips a race with its first write. Without procfs
	// there is nothing to read, so the wait is skipped rather than paid for.
	if (supportsFence()) {
		for (let attempt = 0; attempt < 20; attempt += 1) {
			const identity = processIdentity(spawned.child.pid ?? 0);
			if (identity) {
				runtime.identity = identity;
				break;
			}
			await sleep(10);
		}
	}
	runtime.owner = spawned.owner;
	// Procfs is the primary liveness proof. A supervisor that dies without
	// sealing its exit record still has to be caught where procfs is missing, so
	// the supervisor process handle is watched as well. It is a fallback, not a
	// replacement: on Linux the start time disambiguates a reused pid.
	spawned.child.once("exit", () => {
		const timer = setTimeout(() => {
			if (runtime.finalized || existsSync(paths.exit)) return;
			void (async () => {
				await fence({
					tag: runId,
					identities: runtime.identity ? [runtime.identity] : [],
					groups: runtime.groups,
					deadlineMs: 2000,
				});
				await finalize(runtime, handle);
			})();
		}, 500);
		timer.unref?.();
	});
	const pgid = spawned.child.pid ? pgidOf(spawned.child.pid) : undefined;
	if (pgid && runtime.identity) runtime.groups.push({ pgid, since: runtime.identity.start });

	const meta: RunMetaRecord = {
		version: 1,
		runId,
		scope: spec.scope,
		status: "running",
		goal: spec.goal,
		cwd: spec.cwd,
		startedAt: spec.createdAt,
		maxTurns: spec.maxTurns,
		timeoutMinutes: spec.timeoutMinutes,
		model: spec.model,
		modelSource: spec.modelSource,
		containment: containmentMode(),
		sessionCwd: request.sessionCwd,
		identity: runtime.identity,
		pgid,
		owner: { pid: process.pid, sessionId: request.sessionId, identity: processIdentity(process.pid) },
	};
	writeJsonAtomic(paths.meta, meta);
	handle.status = "running";

	watch(runtime, handle, 0);
	request.onAdmitted?.(handle);

	// The window is a deadline, not a timer that outlives it: when the run
	// settles first the timeout is cleared, so nothing keeps the process awake
	// for the rest of the budget.
	const inlineSettleMs = Math.min(Math.max(0, request.inlineSettleMs ?? 1000), INLINE_LIMIT_MS);
	if (inlineSettleMs > 0) {
		let expired;
		const window = new Promise<false>((resolve) => {
			expired = setTimeout(() => resolve(false), inlineSettleMs);
		});
		const settled = await Promise.race([done.then(() => true), window]);
		clearTimeout(expired);
		if (settled && handle.outcome) handle.outcome.settledInline = true;
	}
	return handle;
}

/** Format an outcome for the model: status, budget, cost, verdict, evidence. */
export function formatOutcome(outcome: RunOutcome): string {
	const usage = formatUsage(outcome.usage);
	const head = [
		`delegate ${outcome.status}`,
		`${outcome.turns}/${outcome.maxTurns} turns`,
		formatDuration(outcome.durationMs),
		usage,
	].filter(Boolean).join(" · ");
	const lines = [head, `Goal: ${shortGoal(outcome.goal, 80)}`, "", outcome.summary];
	if (outcome.evidence) lines.push("", `Evidence: ${outcome.evidence}`);
	if (outcome.sessionFile) lines.push("", `Child session: ${outcome.sessionFile}`);
	if (outcome.leakedPids?.length) lines.push("", `WARNING: descendants survived cancellation: ${outcome.leakedPids.join(", ")}`);
	lines.push(`Run record: ${outcome.runDir}`);
	return lines.join("\n");
}

/** Rebuild progress from a run's event log, and report how far it was read. */
export async function progressOf(paths: RunPaths): Promise<{ progress: RunProgress; bytes: number }> {
	const progress = emptyProgress();
	let bytes = 0;
	try {
		const size = (await stat(paths.events)).size;
		if (size <= 0) return { progress, bytes };
		const buffer = await readRange(paths.events, 0, size);
		foldText(buffer.toString("utf8"), progress);
		bytes = buffer.length;
	} catch {
		// Missing log: the run is still adoptable, just without live detail.
	}
	return { progress, bytes };
}

/**
 * Attach to a workspace run that outlived its owner.
 *
 * An unprovable run is not adopted: reporting `lost` is honest, and reporting a
 * stranger's exit code as ours is not.
 */
export async function attachRun(
	runId: string,
	spec: RunSpec,
	sink: { onSettle?: (outcome: RunOutcome) => void; onProgress?: (progress: RunProgress, status: RunStatus) => void },
): Promise<RunHandle | undefined> {
	const paths = runPaths(runId);
	const { progress, bytes } = await progressOf(paths);
	const meta = readJson<RunMetaRecord>(paths.meta);
	const identity = meta?.identity;
	const alive = identityAlive(identity);
	let resolveDone: (outcome: RunOutcome) => void = () => undefined;
	const done = new Promise<RunOutcome>((resolve) => {
		resolveDone = resolve;
	});
	const runtime: Runtime = {
		paths,
		spec,
		identity,
		groups: meta?.pgid && identity ? [{ pgid: meta.pgid, since: identity.start }] : [],
		finalized: false,
		onSettle: sink.onSettle,
		onProgress: sink.onProgress,
		resolveDone,
		lastProgressAt: Date.now(),
	};
	const handle: RunHandle = {
		runId,
		runDir: paths.dir,
		paths,
		status: alive ? "running" : "starting",
		goal: spec.goal,
		scope: spec.scope,
		maxTurns: spec.maxTurns,
		model: spec.model,
		progress,
		startedAt: spec.createdAt,
		canReap: true,
		done,
		cancel: (reason: "abort" | "timeout" = "abort", graceMs?: number) =>
			cancelRun(runtime, handle, reason, graceMs),
	};
	if (existsSync(paths.exit)) {
		await finalize(runtime, handle);
		return handle;
	}
	if (!alive) {
		return undefined;
	}
	watch(runtime, handle, bytes);
	return handle;
}

export function readOutcomeFile(runId: string): RunOutcome | undefined {
	return readRunJson<RunOutcome>(runId, "outcome.json");
}

export function readMetaFile(runId: string): RunMetaRecord | undefined {
	return readRunJson<RunMetaRecord>(runId, "meta.json");
}

export function readSpecFile(runId: string): RunSpec | undefined {
	return readRunJson<RunSpec>(runId, "spec.json");
}

export function readEventLog(paths: RunPaths): string {
	try {
		const buffer = readFileSync(paths.events);
		return buffer.toString("utf8");
	} catch {
		return "";
	}
}
