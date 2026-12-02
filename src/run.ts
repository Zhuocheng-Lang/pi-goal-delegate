/**
 * run.ts - one delegation's lifecycle.
 *
 * Start admits the run and returns a handle. Settle is discovered from the run
 * directory, not from a pipe: the supervisor seals state.json, and the child
 * seals result.json with its own verdict. A parent that dies leaves both on
 * disk, which is what makes a later process able to re-adopt the run.
 *
 * Nothing here blocks on the child. The only wait is the bounded inline window
 * that turns an immediate failure into an immediate error.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import {
	addUsage,
	budgetSummary,
	buildGoalPrompt,
	DEFAULT_MAX_COST_USD,
	emptyProgress,
	emptyUsage,
	formatDuration,
	formatUsage,
	isTerminal,
	MAX_WAIT_MS,
	parentBudgetVerdict,
	shortGoal,
	verifiedStatus,
	type BudgetLimits,
	type BudgetVerdict,
	type ContainmentVerdict,
	type JsonValue,
	type RunProgress,
	type RunScope,
	type RunSpec,
	type RunStatus,
	type Usage,
	type VerificationRecord,
	type VerificationVerdict,
} from "./contract.ts";
import { foldText, LiveTail, readRange } from "./events.ts";
import {
	fence,
	identityAlive,
	killTree,
	observability,
	processIdentity,
	probeGroup,
	probePid,
	sleep,
	supportsFence,
	verifyGone,
	type ProcessGroupRef,
	type ProcessIdentity,
} from "./identity.ts";
import {
	buildChildCommand,
	childEnvironment,
	describeRead,
	ensureRunDir,
	isRunId,
	mergeTools,
	pgidFor,
	readJson,
	readRunJson,
	runPaths,
	spawnSupervisor,
	value,
	writeJsonAtomic,
	writeJsonOrThrow,
	type ReadResult,
	type RunPaths,
	appendJsonLine,
} from "./spawn.ts";
import { runVerification } from "./verify.ts";
import {
	createWorktree,
	exportWorktreeIntegration,
	removeWorktree,
	worktreeCleanupEnabled,
	type WorktreeIntegration,
	type WorktreeRef,
} from "./worktree.ts";

const TICK_MS = 250;
const INLINE_LIMIT_MS = MAX_WAIT_MS;
const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;

/** What the child writes at the moment it has a verdict. */
export interface ChildResult {
	version?: number;
	runId?: string;
	status?: string;
	summary?: string;
	evidence?: string;
	/** What the parent must provide. Only a blocked verdict carries one. */
	needs?: string;
	result?: JsonValue;
	/** The child's successful completion gate, before the parent's independent check. */
	childVerification?: VerificationRecord;
	turns?: number;
	maxTurns?: number;
	toolCalls?: number;
	costUsd?: number;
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

/**
 * The supervisor's single record of the child process it owns.
 *
 * It replaced pid.json, exit.json and log-cap.json. Everything a reader needs to
 * answer "is this run alive, and how did it end" is in one file, written by one
 * process through one atomic rename.
 */
export interface StateRecord {
	version?: number;
	runId?: string | null;
	supervisor?: { pid: number; pgid?: number | null; start?: number; capturedAt?: number };
	childPid?: number | null;
	capBytes?: number;
	capped?: string[];
	capReachedAt?: number;
	startedAt?: number;
	exit?: ExitRecord;
	sealedAt?: number;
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
	maxCostUsd?: number;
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
	container?: string;
	worktree?: WorktreeRef;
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
	/** What the child needs in order to continue. Set only for a blocked run. */
	needs?: string;
	/** Structured JSON returned to the parent or a codemode orchestrator. */
	result?: JsonValue;
	/** The successful child-side gate; `verification` below is the parent's recheck. */
	childVerification?: VerificationRecord;
	/** Previous run whose session and worktree this run continues. */
	resumedFrom?: string;
	/**
	 * What the parent proved about the completion claim.
	 *
	 * `not-run` means the run carried no verify command (or did not claim
	 * completion), so the evidence is the child's own account and nothing more.
	 */
	verified: VerificationVerdict;
	verification?: VerificationRecord;
	sessionFile?: string;
	model?: string;
	modelSource: RunSpec["modelSource"];
	usage: Usage;
	exitCode: number | null;
	signal: string | null;
	containment: "fence" | "group";
	/** What was actually observed after cancellation. */
	containmentVerdict?: ContainmentVerdict;
	leakedPids?: number[];
	logCapReached?: boolean;
	settledInline?: boolean;
	worktree?: WorktreeRef;
	/** Diff, patch, and apply-check for integrating an isolated checkout. */
	integration?: WorktreeIntegration;
	error?: string;
}

export interface StartRequest {
	goal: string;
	doneWhen?: string;
	context?: string;
	maxTurns: number;
	timeoutMinutes: number;
	maxCostUsd?: number;
	resultSchema?: Record<string, unknown>;
	/** Absolute position and maximum for this delegation tree. */
	depth?: number;
	maxDepth?: number;
	/** A parent run's deadline, which a nested run may not exceed. */
	parentDeadline?: number;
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
	/** A command the parent runs to prove a `complete` verdict. */
	verify?: { command: string };
	/** A run id or child session to continue instead of starting cold. */
	resumeFrom?: string;
	/** Give the child its own git worktree. */
	worktree?: boolean;
	/** Bounded wait for an immediate settle. 0 returns the handle at once. */
	inlineSettleMs?: number;
	/** Aborts only the inline wait; the admitted run continues in the background. */
	signal?: AbortSignal;
	/**
	 * Called once admission is real: spec on disk, supervisor spawned, watcher
	 * running. A registry uses it to register the handle before the inline wait,
	 * so a run is visible and claimable while that wait is still open.
	 */
	onAdmitted?: (handle: RunHandle) => void;
	/** Tools active in the parent, used to keep codemode callable in the child. */
	parentActiveTools?: readonly string[];
	onProgress?: (progress: RunProgress, status: RunStatus, runId: string) => void;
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
	/** Where a resume would point. Known once the child has a session. */
	resumeSession?: string;
	/** Stop the run. graceMs is the window between the graceful signal and the fence. */
	cancel: (reason?: KillReason, graceMs?: number) => Promise<RunOutcome>;
}

type KillReason = "abort" | "timeout" | "limit" | "no_progress";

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
	/** The process group the detached supervisor leads: the containment handle. */
	pgid?: number;
	groups: ProcessGroupRef[];
	killReason?: KillReason;
	killDetail?: string;
	containmentVerdict?: ContainmentVerdict;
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
	onProgress?: (progress: RunProgress, status: RunStatus, runId: string) => void;
	resolveDone: (outcome: RunOutcome) => void;
	lastProgressAt: number;
}

function containmentMode(): "fence" | "group" {
	return supportsFence() ? "fence" : "group";
}

function statusFrom(killReason: Runtime["killReason"], result: ChildResult | undefined): RunStatus {
	if (killReason === "timeout") return "timeout";
	if (killReason === "limit") return "limit";
	if (killReason === "abort") return "aborted";
	if (killReason === "no_progress") return "no_progress";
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
 * Read the supervisor's record, falling back to the three files it replaced.
 *
 * The fallback exists for records written by a previous version of this
 * package: they keep working, and nothing new is written to them.
 */
export function readState(paths: RunPaths): ReadResult<StateRecord> {
	const primary = readJson<StateRecord>(paths.state);
	if (primary.kind === "ok") return primary;
	if (primary.kind !== "missing") return primary;
	const legacyExit = readJson<ExitRecord>(paths.legacyExit);
	const legacyPid = readJson<{ pid?: number; pgid?: number; starttime?: number }>(paths.legacyPid);
	const legacyCap = readJson<{ streams?: string[]; capBytes?: number; reachedAt?: number }>(paths.legacyCap);
	if (legacyExit.kind !== "ok" && legacyPid.kind !== "ok" && legacyCap.kind !== "ok") return primary;
	const supervisor: StateRecord["supervisor"] =
		legacyPid.kind === "ok"
			? {
					pid: legacyPid.value.pid ?? 0,
					pgid: legacyPid.value.pgid,
					start: legacyPid.value.starttime,
					capturedAt: undefined,
				}
			: undefined;
	return {
		kind: "ok",
		path: paths.state,
		value: {
			supervisor,
			capped: legacyCap.kind === "ok" ? (legacyCap.value.streams ?? []) : [],
			capBytes: legacyCap.kind === "ok" ? legacyCap.value.capBytes : undefined,
			capReachedAt: legacyCap.kind === "ok" ? legacyCap.value.reachedAt : undefined,
			exit: legacyExit.kind === "ok" ? legacyExit.value : undefined,
		},
	};
}

export function stateExit(paths: RunPaths): ExitRecord | undefined {
	const state = readState(paths);
	if (state.kind !== "ok") return undefined;
	return state.value.exit;
}

function budgetLimits(spec: RunSpec): BudgetLimits {
	return { maxTurns: spec.maxTurns, deadline: spec.deadline, maxCostUsd: spec.maxCostUsd ?? 0 };
}

/**
 * Finalize exactly once.
 *
 * The child's verdict wins over anything the parent inferred, except for the
 * reasons the parent itself imposed and for a completion the verify command
 * contradicts. A run with no exit record and no verdict is an error, never a
 * success.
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
	const result = value(readJson<ChildResult>(runtime.paths.result));
	const state = readState(runtime.paths);
	const exit = state.kind === "ok" ? state.value.exit : undefined;
	let status = statusFrom(runtime.killReason, result);
	const turns = Math.max(result?.turns ?? 0, handle.progress.turns);
	const durationMs = Date.now() - runtime.spec.createdAt;
	const usage = mergeUsage(result, handle.progress);

	const { verified, verification } = await verifyClaim(runtime, status, result);
	status = verifiedStatus(status, verified);
	const integration = runtime.spec.worktree
		? exportWorktreeIntegration(runtime.spec.worktree, runtime.paths.dir)
		: undefined;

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
		summary: runtime.killDetail ?? summarize(result, handle.progress, exit),
		evidence: result?.evidence?.trim() || undefined,
		needs: result?.needs?.trim() || undefined,
		result: result?.result,
		childVerification: result?.childVerification,
		resumedFrom: runtime.spec.resumedFrom,
		verified,
		verification,
		sessionFile: result?.sessionFile,
		model: runtime.spec.model,
		modelSource: runtime.spec.modelSource,
		usage,
		exitCode: exit?.exitCode ?? null,
		signal: exit?.signal ?? null,
		containment: containmentMode(),
		containmentVerdict: runtime.containmentVerdict,
		leakedPids: runtime.leakedPids,
		logCapReached: state.kind === "ok" && (state.value.capped?.length ?? 0) > 0,
		worktree: runtime.spec.worktree,
		integration,
		error: result?.error ?? exit?.error,
	};
	writeJsonAtomic(runtime.paths.outcome, outcome);
	const meta = readMetaFile(runtime.spec.runId);
	if (meta) {
		meta.status = status;
		meta.endedAt = Date.now();
		writeJsonAtomic(runtime.paths.meta, meta);
	}
	handle.status = status;
	handle.outcome = outcome;
	handle.resumeSession = result?.sessionFile ?? runtime.spec.resumeSession;
	if (runtime.spec.worktree && worktreeCleanupEnabled()) {
		try {
			removeWorktree(runtime.spec.worktree);
		} catch {
			// A worktree that cannot be removed is a directory, not a run failure.
		}
	}
	runtime.onSettle?.(outcome);
	runtime.resolveDone(outcome);
	return outcome;
}

/**
 * Run the spec's verify command against a completion claim.
 *
 * This is the difference between "the child says it is done" and "the parent
 * watched the check pass". A run with no command is `not-run`, which is what
 * the outcome says rather than implying a verification that never happened.
 */
async function verifyClaim(
	runtime: Runtime,
	status: RunStatus,
	result: ChildResult | undefined,
): Promise<{ verified: VerificationVerdict; verification?: VerificationRecord }> {
	if (status !== "complete" || !runtime.spec.verify) return { verified: "not-run" };
	const timeout = Number(process.env.PI_DELEGATE_VERIFY_TIMEOUT_MS ?? DEFAULT_VERIFY_TIMEOUT_MS);
	const verification = await runVerification({
		command: runtime.spec.verify.command,
		cwd: runtime.spec.cwd,
		timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_VERIFY_TIMEOUT_MS,
		env: childEnvironment({}),
	});
	// A timed-out or unspawnable command is not a pass. `exitCode === 0` is.
	const passed = !verification.timedOut && verification.exitCode === 0;
	if (!passed && result) {
		runtime.killDetail = [
			`The child reported complete, but the verify command failed: \`${runtime.spec.verify.command}\``,
			verification.timedOut
				? `timed out after ${formatDuration(verification.durationMs)}`
				: `exited with ${verification.exitCode === null ? "no status" : String(verification.exitCode)}`,
			result.summary ? `Child said: ${boundedText(result.summary, 500)}` : "",
		]
			.filter(Boolean)
			.join(" · ");
	}
	return { verified: passed, verification };
}

/**
 * Stop whatever the run owns.
 *
 * The group is the handle that exists on every POSIX platform, because
 * spawn(detached: true) makes the supervisor its leader. Windows has no group
 * signal, so taskkill /T is asked to walk the tree instead.
 */
function killGroup(runtime: Runtime, signal: NodeJS.Signals): void {
	const graceful = signal !== "SIGKILL";
	if (runtime.pgid && killTree(runtime.pgid, signal, graceful)) return;
	if (runtime.identity) {
		killTree(runtime.identity.pid, signal, graceful);
	}
}

/**
 * The cancellation ladder: graceful signal, grace period, fence, verification.
 *
 * A signal asks the tree to stop. The fence proves that it did, or reports that
 * it could not prove it. Cancelling the run is not cancelling a waiter: an
 * await that gave up leaves this untouched.
 */
function cancelRun(
	runtime: Runtime,
	handle: RunHandle,
	reason: KillReason,
	graceMs = 3000,
): Promise<RunOutcome> {
	if (runtime.finalizing) return runtime.finalizing;
	// Claim the settle before the first await. The ladder below takes seconds —
	// a graceful signal, a grace period, a fence — and the watcher finalizes the
	// moment it sees the supervisor's sealed exit record. When the watcher won
	// that race, the outcome was built before the ladder had measured anything,
	// so the run reported `containmentVerdict: undefined` while the tree was
	// provably gone. A cancel owns the settle from here.
	runtime.finalized = true;
	runtime.owner?.destroy();
	runtime.owner = undefined;
	if (!runtime.killReason) runtime.killReason = reason;
	runtime.finalizing = cancelLadder(runtime, handle, graceMs);
	return runtime.finalizing;
}

/** The ladder itself: signal, fence, verify, then seal once. */
async function cancelLadder(runtime: Runtime, handle: RunHandle, graceMs: number): Promise<RunOutcome> {
	if (handle.canReap) {
		killGroup(runtime, "SIGTERM");
		const deadline = Date.now() + Math.max(0, graceMs);
		while (Date.now() < deadline) {
			if (stateExit(runtime.paths)) break;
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
		// Re-verify for a bounded window. A group signal is delivered
		// asynchronously, so the first look after it can still see a dying process:
		// off Linux the group probe is the only view there is, and reporting
		// `leaked` for a tree that is mid-death is as wrong as reporting `gone` for
		// one that never died.
		const identities = runtime.identity ? [runtime.identity] : [];
		let verdict = verifyGone(runtime.spec.runId, identities, runtime.groups);
		// The window is the fence's own grace, not a guess about how long a
		// process takes to die: a supervisor that has to flush two streams and seal
		// its record can easily outlast a second on a loaded runner.
		const verifyDeadline = Date.now() + Math.max(1000, Math.min(graceMs, 3000)) + 3000;
		while (verdict.verdict === "leaked" && Date.now() < verifyDeadline) {
			await sleep(100);
			verdict = verifyGone(runtime.spec.runId, identities, runtime.groups);
		}
		runtime.containmentVerdict = verdict.verdict;
		if (verdict.verdict === "leaked") runtime.leakedPids = verdict.remaining;
	}
	// Sealed here, not through finalize(): finalize() would return the promise it
	// is already inside.
	return seal(runtime, handle);
}

function buildSpec(runId: string, request: StartRequest, cwd: string): RunSpec {
	const paths = runPaths(runId);
	return {
		version: 1,
		runId,
		goal: request.goal,
		doneWhen: request.doneWhen,
		context: request.context,
		maxTurns: request.maxTurns,
		timeoutMinutes: request.timeoutMinutes,
		deadline: Math.min(
			Date.now() + request.timeoutMinutes * 60_000,
			request.parentDeadline ?? Number.POSITIVE_INFINITY,
		),
		resultPath: paths.result,
		inboxPath: paths.inbox,
		model: request.model,
		modelSource: request.modelSource,
		thinking: request.thinking,
		tools: request.tools,
		cwd,
		scope: request.scope,
		sessionId: request.sessionId,
		isolated: request.isolated,
		resultSchema: request.resultSchema,
		depth: request.depth ?? 0,
		maxDepth: request.maxDepth ?? 0,
		verify: request.verify,
		resumeSession: request.resumeFrom,
		resumedFrom: request.resumeFrom,
		maxCostUsd: Math.max(0, request.maxCostUsd ?? DEFAULT_MAX_COST_USD),
		createdAt: Date.now(),
	};
}

/**
 * Follow a live run to its settle.
 *
 * The tick is not a poll of the agent's status: it is the internal observer of a
 * file another process appends to. Reading it incrementally is what turns a
 * durable log into a live turn count, a live cost, and a runaway net.
 */
function watch(runtime: Runtime, handle: RunHandle, startOffset: number, sourcePath: string): void {
	const { paths } = runtime;
	const progress = handle.progress;
	const tailer = new LiveTail(sourcePath, progress, readRange, startOffset);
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
						runtime.killReason === "timeout"
							? "timeout"
							: runtime.killReason === "abort"
								? "aborted"
								: runtime.killReason === "limit"
									? "limit"
									: "running";
					handle.status = live;
					runtime.onProgress?.(progress, live, handle.runId);
				}
				if (progress.noProgressReason && !runtime.killReason) {
					runtime.killDetail = progress.noProgressReason;
					await cancelRun(runtime, handle, "no_progress");
					return;
				}
				// The parent's share of the budget: the same limits the child
				// enforces, plus a grace, so this is a runaway net rather than a
				// second, tighter budget.
				const verdict: BudgetVerdict = parentBudgetVerdict(budgetLimits(runtime.spec), {
					turns: progress.turns,
					cost: progress.usage.cost,
					now: Date.now(),
				});
				if (verdict !== "ok" && !runtime.killReason) {
					runtime.killDetail = budgetSummary(verdict, budgetLimits(runtime.spec), {
						turns: progress.turns,
						cost: progress.usage.cost,
						now: Date.now(),
					});
					await cancelRun(runtime, handle, verdict === "timeout" ? "timeout" : "limit");
					return;
				}
				if (stateExit(paths)) {
					await finalize(runtime, handle);
					return;
				}
				// A supervisor that vanished without sealing its own record was killed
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
	// The worktree comes first: it decides the child's cwd, and the spec records
	// where it is. A repository that cannot give one is an admission failure, not
	// a silent fall back to the shared tree.
	let worktree: WorktreeRef | undefined;
	if (request.worktree) worktree = createWorktree(runId, request.cwd);
	const resumeSession = resolveResume(request.resumeFrom);
	if (!request.worktree && request.resumeFrom && isRunId(request.resumeFrom)) {
		const previous = readSpecFile(request.resumeFrom);
		if (previous?.worktree && existsSync(previous.worktree.path)) worktree = previous.worktree;
	}
	const cwd = worktree?.path ?? request.cwd;
	const paths = runPaths(runId);
	ensureRunDir(paths);
	const tools = mergeTools(request.tools, request.parentActiveTools ?? []);
	const draft = buildSpec(runId, request, cwd);
	const child = buildChildCommand({
		prompt: buildGoalPrompt({ ...draft, worktree, resumeSession }),
		name: `delegate: ${shortGoal(request.goal, 40)}`,
		model: request.model,
		thinking: request.thinking,
		tools,
		isolated: request.isolated,
		session: resumeSession,
	});
	const spec: RunSpec = { ...draft, worktree, resumeSession, child };
	// A run whose contract cannot be recorded must not start: every later reader,
	// including a re-adopting process, depends on this file.
	writeJsonOrThrow(paths.spec, spec);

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
		resumeSession,
		cancel: (reason: KillReason = "abort", graceMs?: number) => cancelRun(runtime, handle, reason, graceMs),
	};

	let spawned: ReturnType<typeof spawnSupervisor>;
	try {
		spawned = spawnSupervisor({
			runId,
			paths,
			cwd,
			watch: request.scope === "session",
			sessionId: request.sessionId,
		});
	} catch (error) {
		writeJsonAtomic(paths.state, {
			version: 1,
			runId,
			exit: { exitCode: null, signal: null, endedAt: Date.now(), error: String(error) },
			sealedAt: Date.now(),
		});
		await finalize(runtime, handle);
		return handle;
	}

	// The group handle exists on every POSIX platform without asking the kernel
	// anything, because spawn(detached: true) makes the supervisor its leader.
	const pgid = pgidFor(spawned);
	runtime.pgid = pgid;
	if (pgid) runtime.groups.push({ pgid, since: 0 });

	// Procfs proves *which* process, which survives a reused pid. Off Linux there
	// is nothing to read, so the wait is skipped rather than paid for and the
	// group handle is the whole containment story.
	if (supportsFence()) {
		for (let attempt = 0; attempt < 20; attempt += 1) {
			const identity = processIdentity(spawned.child.pid ?? 0);
			if (identity) {
				runtime.identity = identity;
				if (pgid) runtime.groups[0] = { pgid, since: identity.start };
				break;
			}
			await sleep(10);
		}
	}
	runtime.owner = spawned.owner;
	// Procfs is the primary liveness proof. A supervisor that dies without
	// sealing its record still has to be caught where procfs is missing, so the
	// supervisor process handle is watched as well. It is a fallback, not a
	// replacement: on Linux the start time disambiguates a reused pid.
	spawned.child.once("exit", () => {
		const timer = setTimeout(() => {
			if (runtime.finalized || stateExit(paths)) return;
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
		maxCostUsd: spec.maxCostUsd,
		model: spec.model,
		modelSource: spec.modelSource,
		containment: containmentMode(),
		sessionCwd: request.sessionCwd,
		identity: runtime.identity,
		pgid,
		container: observability(),
		worktree,
		owner: { pid: process.pid, sessionId: request.sessionId, identity: processIdentity(process.pid) },
	};
	writeJsonAtomic(paths.meta, meta);
	handle.status = "running";

	watch(runtime, handle, 0, paths.control);
	request.onAdmitted?.(handle);

	// The window is a deadline, not a timer that outlives it: when the run
	// settles first or the caller aborts the wait, the timeout and listener are
	// cleared while the child keeps running in its own process.
	const inlineSettleMs = Math.min(Math.max(0, request.inlineSettleMs ?? 1000), INLINE_LIMIT_MS);
	if (inlineSettleMs > 0 && !request.signal?.aborted) {
		let expired: ReturnType<typeof setTimeout> | undefined;
		let onAbort: (() => void) | undefined;
		const window = new Promise<false>((resolve) => {
			expired = setTimeout(() => resolve(false), inlineSettleMs);
			if (request.signal) {
				onAbort = () => resolve(false);
				request.signal.addEventListener("abort", onAbort, { once: true });
			}
		});
		const settled = await Promise.race([done.then(() => true), window]);
		if (expired) clearTimeout(expired);
		if (onAbort && request.signal) request.signal.removeEventListener("abort", onAbort);
		if (settled && handle.outcome && !request.signal?.aborted) handle.outcome.settledInline = true;
	}
	return handle;
}

/**
 * Resolve the thing a run should continue.
 *
 * A run id resolves to the child session that run recorded; anything else is
 * taken at face value, because `pi --session` accepts a path and a session id
 * alike. An unknown value is left alone rather than guessed at.
 */
export function resolveResume(resumeFrom: string | undefined): string | undefined {
	const trimmed = resumeFrom?.trim();
	if (!trimmed) return undefined;
	if (!isRunId(trimmed)) return trimmed;
	const outcome = readOutcomeFile(trimmed);
	if (outcome?.sessionFile) return outcome.sessionFile;
	const spec = readSpecFile(trimmed);
	if (spec?.resumeSession) return spec.resumeSession;
	return trimmed;
}

/** Append one steering message to a run's inbox. The child reads it next turn. */
export function sendToRun(runId: string, text: string): { ok: boolean; error?: string } {
	if (!isRunId(runId)) return { ok: false, error: `not a run id: ${runId}` };
	const trimmed = text.trim();
	if (!trimmed) return { ok: false, error: "empty message" };
	const paths = runPaths(runId);
	if (!existsSync(paths.dir)) return { ok: false, error: `no such run: ${runId}` };
	const result = appendJsonLine(paths.inbox, { text: trimmed.slice(0, 8000), at: Date.now() });
	return result.ok ? { ok: true } : { ok: false, error: result.error };
}

/** How many steering messages a run has waiting, for a status line. */
export function inboxCount(runId: string): number {
	try {
		const text = readFileSync(runPaths(runId).inbox, "utf8");
		return text.split("\n").filter((line) => line.trim()).length;
	} catch {
		return 0;
	}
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
	// A blocked run has no evidence and no result: it has a request. Printing that
	// request under "Evidence:" told the parent the opposite of what it was.
	if (outcome.needs) lines.push("", `Needs: ${outcome.needs}`);
	if (outcome.result !== undefined) lines.push("", `Result: ${JSON.stringify(outcome.result)}`);
	lines.push("", verificationLine(outcome));
	if (outcome.sessionFile) lines.push(`Child session: ${outcome.sessionFile}`);
	if (outcome.worktree) lines.push(`Worktree: ${outcome.worktree.path} (branch ${outcome.worktree.branch})`);
	if (outcome.integration) {
		if (outcome.integration.diffStat) lines.push("", "Diff stat:", outcome.integration.diffStat);
		if (outcome.integration.status) lines.push("", "Worktree status:", outcome.integration.status);
		if (outcome.integration.patchPath) {
			lines.push(`Patch: ${outcome.integration.patchPath}`);
			lines.push(`Apply check: ${outcome.integration.applyCheck?.ok ? "passed" : "failed"}`);
			if (outcome.integration.applyCommand) lines.push(`Apply with: ${outcome.integration.applyCommand}`);
		}
		if (outcome.integration.error) lines.push(`Worktree integration error: ${outcome.integration.error}`);
	}
	if (outcome.containmentVerdict) lines.push(`Containment: ${containmentLine(outcome)}`);
	if (outcome.leakedPids?.length) lines.push(`WARNING: descendants survived cancellation: ${outcome.leakedPids.join(", ")}`);
	lines.push(`Run record: ${outcome.runDir}`);
	return lines.join("\n");
}

/** One line saying what was proven about the completion claim. */
export function verificationLine(outcome: RunOutcome): string {
	if (outcome.verified === true) {
		const command = outcome.verification?.command ?? "(command)";
		return `Verified: \`${command}\` exited 0.`;
	}
	if (outcome.verified === false) {
		const failed = outcome.verification;
		const how = failed?.timedOut
			? "timed out"
			: failed?.exitCode === null || failed?.exitCode === undefined
				? "did not run"
				: `exited ${failed.exitCode}`;
		return `UNVERIFIED: \`${failed?.command ?? "(command)"}\` ${how}. The completion claim was not accepted.`;
	}
	if (outcome.status === "complete") return "Not verified: no verify command was given, so the evidence is the child's own account.";
	return "";
}

function containmentLine(outcome: RunOutcome): string {
	if (outcome.containmentVerdict === "gone") return `proven gone after cancellation (${outcome.containment}).`;
	if (outcome.containmentVerdict === "leaked") {
		return `LEAKED: ${outcome.leakedPids?.length ?? 0} process(es) survived the fence.`;
	}
	if (outcome.containmentVerdict === "unproven") {
		return "UNPROVEN: this platform exposes no process table, so absence could not be proven.";
	}
	return "not cancelled.";
}

/** Rebuild progress from a run's event log, and report how far it was read. */
export async function progressOf(paths: RunPaths): Promise<{ progress: RunProgress; bytes: number }> {
	const progress = emptyProgress();
	let bytes = 0;
	try {
		const source = existsSync(paths.control) ? paths.control : paths.events;
		const size = (await stat(source)).size;
		if (size <= 0) return { progress, bytes };
		const buffer = await readRange(source, 0, size);
		foldText(buffer.toString("utf8"), progress);
		bytes = buffer.length;
	} catch {
		// Missing log: the run is still adoptable, just without live detail.
	}
	return { progress, bytes };
}

export type AttachResult =
	| { kind: "attached"; handle: RunHandle }
	| { kind: "sealed"; handle: RunHandle }
	/** The platform proved the owner is gone. */
	| { kind: "gone" }
	/**
	 * Nothing observable either way. Reporting `lost` here would be a claim the
	 * parent cannot support: on a platform without procfs every live workspace
	 * run used to be marked lost on the next start.
	 */
	| { kind: "unproven"; detail: string };

/**
 * Attach to a workspace run that outlived its owner.
 *
 * An unprovable run is not adopted and is not declared lost either: reporting a
 * stranger's exit code as ours is wrong, and so is declaring a live child dead.
 */
export async function attachRun(
	runId: string,
	spec: RunSpec,
	sink: { onSettle?: (outcome: RunOutcome) => void; onProgress?: (progress: RunProgress, status: RunStatus, runId: string) => void },
	meta?: RunMetaRecord,
): Promise<AttachResult> {
	const paths = runPaths(runId);
	const { progress, bytes } = await progressOf(paths);
	const record = meta ?? readMetaFile(runId);
	const identity = record?.identity;
	const pgid = record?.pgid;
	const observable = Boolean(identity) || typeof pgid === "number";
	// Procfs identity wins; without it the recorded group is probed, and a probe
	// that cannot answer leaves the run unproven rather than lost.
	const alive = identity
		? identityAlive(identity)
		: typeof pgid === "number"
			? probeGroup(pgid) === "alive"
			: false;
	let resolveDone: (outcome: RunOutcome) => void = () => undefined;
	const done = new Promise<RunOutcome>((resolve) => {
		resolveDone = resolve;
	});
	const runtime: Runtime = {
		paths,
		spec,
		identity,
		pgid: typeof pgid === "number" ? pgid : undefined,
		groups: pgid ? [{ pgid, since: identity?.start ?? 0 }] : [],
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
		resumeSession: spec.resumeSession,
		cancel: (reason: KillReason = "abort", graceMs?: number) => cancelRun(runtime, handle, reason, graceMs),
	};
	if (stateExit(paths)) {
		await finalize(runtime, handle);
		return { kind: "sealed", handle };
	}
	if (alive) {
		watch(runtime, handle, bytes, existsSync(paths.control) ? paths.control : paths.events);
		return { kind: "attached", handle };
	}
	if (!observable) {
		const probe = typeof pgid === "number" ? probeGroup(pgid) : probePid(identity?.pid ?? 0);
		return {
			kind: "unproven",
			detail: `no identity on this platform (probe: ${probe}, observability: ${observability()})`,
		};
	}
	return { kind: "gone" };
}

export function readOutcomeFile(runId: string): RunOutcome | undefined {
	return value(readRunJson<RunOutcome>(runId, "outcome.json"));
}

export function readMetaFile(runId: string): RunMetaRecord | undefined {
	return value(readRunJson<RunMetaRecord>(runId, "meta.json"));
}

export function readSpecFile(runId: string): RunSpec | undefined {
	return value(readRunJson<RunSpec>(runId, "spec.json"));
}

/** The read errors behind a missing record, for a warning that names the cause. */
export function describeRecord(runId: string): string {
	return [readRunJson(runId, "spec.json"), readRunJson(runId, "meta.json")]
		.map((result) => describeRead(result))
		.filter(Boolean)
		.join("; ");
}

export function readEventLog(paths: RunPaths): string {
	try {
		return readFileSync(paths.events, "utf8");
	} catch {
		return "";
	}
}

/** Where a run would put an absolute cwd, resolved once. */
export function absoluteCwd(cwd: string): string {
	return resolvePath(cwd);
}
