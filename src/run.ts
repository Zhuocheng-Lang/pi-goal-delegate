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

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";
import {
	activeBudgetMs,
	activeStall,
	addUsage,
	backstopGraceMsFromEnv,
	budgetSummary,
	buildGoalPrompt,
	DEFAULT_MAX_COST_USD,
	DEFAULT_MAX_TURNS,
	DEFAULT_TIMEOUT_MINUTES,
	emptyActiveClock,
	emptyAwakeClock,
	emptyProgress,
	emptyUsage,
	formatCost,
	formatDuration,
	formatTurns,
	formatUsage,
	isTerminal,
	isThinkingLevel,
	MAX_MAX_TURNS,
	MAX_TIMEOUT_MINUTES,
	MAX_WAIT_MS,
	maxGapMsFromEnv,
	noteActiveCpu,
	noteActiveEvidence,
	noteAwake,
	normalizeThinkingLevel,
	parentBudgetVerdict,
	PROTOCOL_TOOLS,
	shortGoal,
	splitModelThinking,
	stallMsFromEnv,
	verifiedStatus,
	type ActiveClock,
	type AwakeClock,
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
	claimStartRequest,
	describeRead,
	ensureRunDir,
	isRequestKey,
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
import { mutationsObserved, mutationReport, snapshotWorkspace, type MutationReport, type WorkspaceSnapshot } from "./mutations.ts";
import {
	EXACT_CAPTURE_ENV,
	EXACT_TOOLS_ENV,
	captureFacts,
	payloadTools,
	readCapture,
	supportedApi,
	type CaptureFacts,
} from "./exact.ts";
import { descendantsOf, procOf } from "./identity.ts";
import { parseVerifyOutput } from "./result-schema.ts";
import { runVerification, verificationPassed } from "./verify.ts";
import {
	createWorktree,
	exportWorktreeIntegration,
	removeSealedWorktree,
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
	/** What an exact child observed about its own splice. */
	exact?: { spliced?: boolean; reason?: string; firstCacheRatio?: number };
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
	/** What the run changed on the host, measured with git rather than claimed. */
	mutations?: MutationReport;
	/** Why a completion was not accepted, when no verify command decided it. */
	gate?: string;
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
	/** The wall-clock cap this run was admitted with. */
	timeoutMinutes?: number;
	/** How the run shared context with its parent, when it is not a fresh one. */
	exact?: ExactContext;
	sessionFile?: string;
	model?: string;
	modelSource: RunSpec["modelSource"];
	/** The thinking level the child ran with. */
	thinking?: string;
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

/** How a run inherited its parent's context, and what that cost or bought. */
export interface ExactContext {
	/** exact: the parent payload was spliced. rebuilt: a fork was materialized instead. */
	mode: "exact" | "rebuilt";
	/** Why exact was downgraded: no-capture, api:<name>, or a launch-time refusal. */
	reason?: string;
	/** Identity of the pinned capture, so a reader can prove it is the same bytes. */
	captureSha256?: string;
	/** How old the capture was when the run launched. */
	ageMsAtLaunch?: number;
	/** The first request's cache read over its input, when the child reported it. */
	firstCacheRatio?: number;
}

export interface StartRequest {
	goal: string;
	doneWhen?: string;
	context?: string;
	/** 0 or omitted is unlimited. */
	maxTurns?: number;
	/** 0 or omitted is unlimited. */
	timeoutMinutes?: number;
	maxCostUsd?: number;
	resultSchema?: Record<string, unknown>;
	/** Absolute position and maximum for this delegation tree. */
	depth?: number;
	maxDepth?: number;
	/** A parent run's deadline, which a nested run may not exceed. */
	parentDeadline?: number;
	model?: string;
	/**
	 * The delegating session's own model, used only when the caller named none and
	 * no resume supplied one.
	 *
	 * It is a separate field on purpose. Pre-filling `model` with it made a resume
	 * look like an explicit choice, so the previous run's model was silently
	 * replaced by the parent's and the child session's prompt cache prefix
	 * changed with it.
	 */
	parentModel?: string;
	modelSource: RunSpec["modelSource"];
	/** Omitted when the caller did not choose: a resume inherits the previous run's. */
	thinking?: string;
	/** The session's own thinking level, used when neither the caller nor a resume chose. */
	defaultThinking?: string;
	tools?: string;
	/** Omitted when the caller did not choose: a resume inherits the previous run's cwd. */
	cwd?: string;
	/** The session directory, used when no cwd was given, and recorded for adoption. */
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
	/** The ref the worktree starts from. Defaults to HEAD. */
	baseRef?: string;
	/** A shared-tree run must leave the parent's index as it found it. */
	preserveIndex?: boolean;
	/** A shared-tree run must be shown to have changed something. */
	expectChanges?: boolean;
	/** The verify command's stdout is the structured result. */
	verifyJson?: boolean;
	/** Accept interleaved edits with another writer in the same checkout. */
	allowSharedWrite?: boolean;
	/** How the child shares this session's context: fresh (default), fork, or exact. */
	contextMode?: "fresh" | "fork" | "exact";
	/**
	 * Write the parent's effective context into a run directory and return the
	 * session file, or undefined when this session cannot produce one.
	 *
	 * The caller knows Pi's session format; this module knows the run directory.
	 * Passing the writer keeps the two apart.
	 */
	writeForkSession?: (runDir: string) => string | undefined;
	/**
	 * A caller-chosen idempotency key. A retried script that names the same key
	 * and the same inputs gets the run the first attempt started, not a second
	 * child; the same key with different inputs is a request-conflict.
	 */
	request?: string;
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
	readonly thinking?: string;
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
	/** Active time: what the deadline is measured on. */
	clock: ActiveClock;
	/** Awake time: the backstop clock, which advances while the run is silent. */
	awake: AwakeClock;
	/** Awake time the run may hold past its active budget. */
	backstopGraceMs: number;
	/** The workspace as admission found it, so the seal can report what changed. */
	snapshot?: WorkspaceSnapshot;
	/** When the child tree's CPU was last read, for progress evidence. */
	lastCpuScanAt: number;
	/** The stall that was last reported, so it is announced once. */
	reportedStall?: string;
	/** How this run shares its parent's context. */
	context: ContextPlan;
}

/** What a run decided about context, before the child exists. */
export interface ContextPlan {
	mode: "fresh" | "fork" | "exact";
	/** Why exact was not used, when it was asked for and refused. */
	reason?: string;
	/** The pinned capture inside the run directory. */
	capturePath?: string;
	facts?: CaptureFacts;
	/** The tool names an exact child may run: the capture's own tools. */
	allow?: string[];
	/** The session file a fork hands the child. */
	session?: string;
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
	// The wall-clock deadline becomes the active budget it always meant: the same
	// number of minutes of work, and nothing charged for a suspended host.
	const planned = activeBudgetMs(spec.deadline, spec.createdAt);
	return {
		maxTurns: spec.maxTurns ?? 0,
		deadline: spec.deadline,
		maxCostUsd: spec.maxCostUsd ?? 0,
		...(planned !== undefined ? { maxActiveMs: planned } : {}),
	};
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
	let gateReason: string | undefined;
	const turns = Math.max(result?.turns ?? 0, handle.progress.turns);
	const durationMs = Date.now() - runtime.spec.createdAt;
	const usage = mergeUsage(result, handle.progress);

	const { verified, verification } = await verifyClaim(runtime, status, result);
	let accepted = verified;
	let resultValue = result?.result;
	// The gate's own JSON is stronger evidence than a child's summary of it, so
	// when the caller asked for it, it becomes the run's structured result.
	if (accepted === true && runtime.spec.verifyJson) {
		const parsed = parseVerifyOutput(verification?.stdout, runtime.spec.resultSchema);
		if (parsed.ok === false) {
			accepted = false;
			gateReason = `the verify output was not usable as the result: ${parsed.error}`;
		} else {
			resultValue = parsed.value as JsonValue;
		}
	}
	status = verifiedStatus(status, accepted);

	// What the run changed, measured after the child and its tree are gone. This
	// is the evidence a shared-tree run never had.
	const mutations = runtime.snapshot ? mutationReport(runtime.snapshot, await snapshotWorkspace(runtime.spec.cwd)) : undefined;
	if (status === "complete" && mutations) {
		// preserveIndex: a shared-tree run that committed to the parent's index left
		// the parent's next commit carrying work it never reviewed.
		if (!runtime.spec.worktree && runtime.spec.preserveIndex && mutations.indexChanged) {
			status = "unverified";
			// The completion was refused, so it is not verified - even when a verify
			// command passed. `gate` names the reason, and `verification` still holds
			// what the command itself proved.
			accepted = false;
			gateReason = "the run changed the parent's git index; preserveIndex requires the index to be left as it was found";
		}
		// expectChanges: a completion that changed nothing is a claim about work
		// that is not in the tree.
		if (runtime.spec.expectChanges && !mutations.headMoved && mutations.changedFiles.length === 0 && mutations.untrackedFiles.length === 0) {
			status = "unverified";
			accepted = false;
			gateReason = "the run was expected to change the workspace, and neither HEAD, the index, nor any file did";
		}
	}
	if (gateReason) runtime.killDetail = runtime.killDetail ? `${runtime.killDetail} · ${gateReason}` : `The completion was not accepted: ${gateReason}`;
	const exact = exactOutcome(runtime.context, result, runtime.spec.createdAt);
	const integration = runtime.spec.worktree
		? exportWorktreeIntegration(runtime.spec.worktree, runtime.paths.dir)
		: undefined;

	// Cleanup happens before the outcome is written, so the outcome records what
	// the cleanup decided: a branch kept for its unmerged commits is a fact a
	// later reader needs, and it is gone once the checkout is.
	if (runtime.spec.worktree && worktreeCleanupEnabled()) {
		try {
			const removal = removeSealedWorktree(runtime.spec.worktree, integration);
			if (removal.keptBranchTip && integration) integration.keptBranchTip = removal.keptBranchTip;
		} catch {
			// A worktree that cannot be removed is a directory, not a run failure.
		}
	}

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
		result: resultValue,
		mutations,
		gate: gateReason,
		childVerification: result?.childVerification,
		resumedFrom: runtime.spec.resumedFrom,
		verified: accepted,
		verification,
		timeoutMinutes: runtime.spec.timeoutMinutes,
		exact,
		sessionFile: result?.sessionFile,
		model: runtime.spec.model,
		modelSource: runtime.spec.modelSource,
		thinking: runtime.spec.thinking,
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
		runId: runtime.spec.runId,
		side: "parent",
	});
	// A timed-out, unspawnable, or leaking command is not a pass.
	const passed = verificationPassed(verification);
	if (!passed && result) {
		runtime.killDetail = [
			`The child reported complete, but the verify command failed: \`${runtime.spec.verify.command}\``,
			verification.timedOut
				? `timed out after ${formatDuration(verification.durationMs)}`
				: verification.leakedPids?.length
					? `left ${verification.leakedPids.length} descendant process(es) running (pids ${verification.leakedPids.join(", ")})`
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

/**
 * What the run's context mode turned out to be.
 *
 * A planned exact run that never spliced is reported as rebuilt, with the reason
 * the child gave. A run that asked for a fork says so, because "this child
 * started from the parent's conversation" is a fact a reader needs before
 * trusting a summary that refers to "the file we discussed".
 */
export function exactOutcome(
	context: ContextPlan,
	result: ChildResult | undefined,
	createdAt: number,
): ExactContext | undefined {
	if (context.mode === "fresh" && !context.reason) return undefined;
	const child = result?.exact;
	const spliced = context.mode === "exact" && context.reason === undefined && child?.spliced !== false;
	const reason = spliced ? undefined : (context.reason ?? child?.reason ?? "fork");
	const outcome: ExactContext = {
		mode: spliced ? "exact" : "rebuilt",
		...(reason ? { reason } : {}),
		...(context.facts ? { captureSha256: context.facts.sha256 } : {}),
		...(context.facts ? { ageMsAtLaunch: Math.max(0, createdAt - context.facts.at) } : {}),
		...(child?.firstCacheRatio !== undefined ? { firstCacheRatio: child.firstCacheRatio } : {}),
	};
	return outcome;
}

/**
 * Decide how a run shares its parent's context, before the child exists.
 *
 * `exact` is a decision that can fail downward: no capture, an api this code
 * cannot splice, or a payload that is not the parent's real request all degrade
 * to a rebuilt fork, and the reason travels with the outcome instead of
 * disappearing into a log line.
 */
function planContext(request: StartRequest, paths: RunPaths): ContextPlan {
	const requested = request.contextMode ?? "fresh";
	if (requested === "fresh") return { mode: "fresh" };
	if (requested === "fork") {
		const session = request.writeForkSession?.(paths.dir);
		return { mode: "fork", ...(session ? { session } : { reason: "no-session" }) };
	}
	if (request.modelSource === "explicit") {
		throw new Error(
			'context: "exact" cannot be combined with an explicit model: the captured payload fixes the model, provider, and api, and a different one would be a cold request.',
		);
	}
	const capture = readCapture(request.sessionId);
	if (!capture) {
		// Nothing to splice: a fork is the honest fallback, and it still saves the
		// child from rediscovering the parent's work.
		const session = request.writeForkSession?.(paths.dir);
		return { mode: "fork", reason: "no-capture", ...(session ? { session } : {}) };
	}
	if (!supportedApi(capture.api)) {
		const session = request.writeForkSession?.(paths.dir);
		return { mode: "fork", reason: `api:${capture.api || "unknown"}`, ...(session ? { session } : {}) };
	}
	// The protocol tools and the four delegation tools are never in an exact
	// child's list: the parent's own payload omits the first two (the RFC's
	// point), and an exact child never delegates again.
	const blocked = new Set<string>([...PROTOCOL_TOOLS, "delegate_start", "delegate_status", "delegate_send", "delegate_cancel"]);
	const allow = payloadTools(capture.payload).filter((name) => !blocked.has(name));
	if (allow.length === 0) {
		// A payload whose tool list was all protocol tools leaves nothing to run.
		// The exact prompt promises a JSON completion instead of delegate_complete,
		// which a child with no tools at all can still give - but it cannot work.
		const session = request.writeForkSession?.(paths.dir);
		return { mode: "fork", reason: "no-tools", ...(session ? { session } : {}) };
	}
	// The capture is copied into the run directory and pinned there: the parent
	// may make another request before this child finishes, and the child must
	// splice the payload its parent actually paid to cache. It is written after
	// the decision, so a refused exact run leaves no pinned copy behind.
	const capturePath = join(paths.dir, "exact-capture.json");
	writeFileSync(capturePath, JSON.stringify(capture), { mode: 0o600 });
	return { mode: "exact", capturePath, facts: captureFacts(capture), allow };
}

/**
 * Undo the parts of admission that reached the filesystem before it failed.
 *
 * A failed admission must not leave a checkout, a pinned capture, or a run
 * directory that no record points at: the next reader of the record root counts
 * those bytes, and `git worktree list` keeps reporting a checkout forever.
 * Every step is best-effort - the caller is already throwing the real error, and
 * a cleanup failure must not replace it.
 */
function discardAdmission(paths: RunPaths, worktree: WorktreeRef | undefined): void {
	if (worktree) {
		try {
			// The checkout was created seconds ago and is clean, which is the only
			// tree this conservative removal will accept.
			removeWorktree(worktree);
		} catch {
			// leave it to git worktree prune; the directory removal below still runs
		}
	}
	try {
		rmSync(paths.dir, { recursive: true, force: true });
	} catch {
		// a directory another process just removed is not a failure
	}
}

/** The extra environment an exact child needs, empty for every other mode. */
function contextEnv(context: ContextPlan): Record<string, string> | undefined {
	if (context.mode !== "exact" || !context.capturePath) return undefined;
	return {
		[EXACT_CAPTURE_ENV]: context.capturePath,
		[EXACT_TOOLS_ENV]: JSON.stringify(context.allow ?? []),
	};
}

function buildSpec(runId: string, request: StartRequest, cwd: string): RunSpec {
	const paths = runPaths(runId);
	const createdAt = Date.now();
	const timeoutMinutes = request.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES;
	const ownDeadline = timeoutMinutes > 0 ? createdAt + timeoutMinutes * 60_000 : undefined;
	const parentDeadline =
		typeof request.parentDeadline === "number" && Number.isFinite(request.parentDeadline) && request.parentDeadline > 0
			? request.parentDeadline
			: undefined;
	const deadline = ownDeadline !== undefined && parentDeadline !== undefined ? Math.min(ownDeadline, parentDeadline) : (ownDeadline ?? parentDeadline ?? 0);
	return {
		version: 1,
		runId,
		goal: request.goal,
		doneWhen: request.doneWhen,
		context: request.context,
		maxTurns: request.maxTurns ?? DEFAULT_MAX_TURNS,
		timeoutMinutes,
		deadline,
		resultPath: paths.result,
		inboxPath: paths.inbox,
		inboxAckPath: paths.inboxAck,
		model: request.model,
		modelSource: request.modelSource,
		thinking: request.thinking ?? "off",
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
		preserveIndex: request.preserveIndex,
		expectChanges: request.expectChanges,
		verifyJson: request.verifyJson,
		createdAt,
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
	const tailer = new LiveTail(sourcePath, progress, readRange, startOffset, runtime.clock);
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
				if (tail.changed) noteActiveEvidence(runtime.clock);
				// CPU progress while a tool call is open is evidence too: a long
				// build moves the clock, a deadlock does not. The table is read at
				// most every couple of seconds because a ps snapshot is expensive.
				// Every five seconds: a full process table read is the most expensive thing
				// this loop does, and stall detection does not need finer granularity than
				// the stall window it reports.
				if (runtime.clock.openTools.size > 0 && Date.now() - runtime.lastCpuScanAt > 5000) {
					runtime.lastCpuScanAt = Date.now();
					const roots = runtime.identity ? [runtime.identity] : [];
					if (roots.length > 0) {
						noteActiveCpu(
							runtime.clock,
							descendantsOf(roots).map((pid) => ({ pid, cpuMs: procOf(pid)?.cpuMs })),
						);
					}
				}
				// A run that produces no evidence is stalled, not slow. Reporting it
				// once is what separates "still building" from "waiting forever".
				const stall = activeStall(runtime.clock);
				const stallKey = stall ? String(stall.sinceMs - (stall.sinceMs % 60_000)) + (stall.toolName ?? "") : undefined;
				if (stallKey !== runtime.reportedStall) {
					runtime.reportedStall = stallKey;
					progress.stalled = stall;
					const live: RunStatus = runtime.killReason ? handle.status : "running";
					runtime.onProgress?.(progress, live, handle.runId);
				}
				if (progress.noProgressReason && !runtime.killReason) {
					runtime.killDetail = progress.noProgressReason;
					await cancelRun(runtime, handle, "no_progress");
					return;
				}
				// The backstop. Active time cannot fire while a child sits in one call
				// that neither streams nor burns CPU, so a run like that would hold its
				// slot forever. Awake time advances on this tick whether the run said
				// anything or not, and it is charged with host sleep removed, so the
				// only thing this can end is a run that is really there and really idle.
				// An unlimited run has no active budget to expire, so it has no backstop.
				const limits = budgetLimits(runtime.spec);
				const awakeMs = noteAwake(runtime.awake);
				const awakeLimit = limits.maxActiveMs !== undefined ? limits.maxActiveMs + runtime.backstopGraceMs : undefined;
				if (awakeLimit !== undefined && awakeMs > awakeLimit && !runtime.killReason) {
					runtime.killDetail = [
						`The run produced no evidence for ${formatDuration(awakeMs)} of awake time, past its ${formatDuration(awakeLimit)} backstop.`,
						"The active budget is not spent: a blocked call does not spend it. Reading the child log shows what it is waiting on.",
						"Raise PI_DELEGATE_BACKSTOP_GRACE_MS, or resume with a narrower goal.",
					].join(" · ");
					runtime.onProgress?.(progress, "timeout", handle.runId);
					await cancelRun(runtime, handle, "timeout");
					return;
				}
				// The parent's share of the budget: the same limits the child
				// enforces, plus a grace, so this is a runaway net rather than a
				// second, tighter budget. Time here is active time, which is why a
				// suspending laptop no longer kills a run that worked for minutes.
				const verdict: BudgetVerdict = parentBudgetVerdict(limits, {
					turns: progress.turns,
					cost: progress.usage.cost,
					now: Date.now(),
					activeMs: runtime.clock.totalMs,
				});
				if (verdict !== "ok" && !runtime.killReason) {
					runtime.killDetail = budgetSummary(verdict, limits, {
						turns: progress.turns,
						cost: progress.usage.cost,
						now: Date.now(),
						activeMs: runtime.clock.totalMs,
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
}

/**
 * A canonical JSON string: object keys sorted, so equal inputs hash equally.
 */
function canonicalJson(value: unknown): string {
	if (value === undefined) return "null";
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
	return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/**
 * The identity of a start request: everything that decides what the child is.
 *
 * The idempotency key itself is not in it, and neither is the wait: a retry that
 * changed only `wait` asked for the same run, and a retry that changed the goal
 * did not.
 */
export function startSpecDigest(request: StartRequest): string {
	const inputs = {
		goal: request.goal,
		doneWhen: request.doneWhen,
		context: request.context,
		maxTurns: request.maxTurns,
		timeoutMinutes: request.timeoutMinutes,
		maxCostUsd: request.maxCostUsd,
		resultSchema: request.resultSchema,
		depth: request.depth,
		maxDepth: request.maxDepth,
		model: request.model,
		thinking: request.thinking,
		tools: request.tools,
		cwd: request.cwd,
		sessionCwd: request.sessionCwd,
		scope: request.scope,
		isolated: request.isolated,
		verify: request.verify,
		resumeFrom: request.resumeFrom,
		worktree: request.worktree,
		baseRef: request.baseRef,
		// Every option that changes what the child is, or what the seal will
		// accept, belongs here: a retry that flipped one of these with the same key
		// would otherwise be answered with the first run's handle and outcome.
		contextMode: request.contextMode,
		verifyJson: request.verifyJson,
		preserveIndex: request.preserveIndex,
		expectChanges: request.expectChanges,
		allowSharedWrite: request.allowSharedWrite,
		parentActiveTools: request.parentActiveTools,
	};
	return createHash("sha256").update(canonicalJson(inputs), "utf8").digest("hex");
}

/**
 * A resume inherits the run it continues.
 *
 * A resumed run used to inherit the worktree and nothing else, so a retry of
 * "fix the test" silently dropped `verify`, `resultSchema`, the model, the tool
 * allowlist and `isolated`. Dropping the model and thinking level is what
 * invalidates the child session prompt cache: the same session continued on a
 * different request shape is a different prefix.
 *
 * Only what the caller omitted is inherited. Whoever passes a value has decided.
 */
export function inheritFromResume(request: StartRequest): StartRequest {
	if (!request.resumeFrom || !isRunId(request.resumeFrom)) return request;
	const previous = readSpecFile(request.resumeFrom);
	if (!previous) return request;
	// A previous cwd only exists while it exists: a removed checkout is not a
	// directory to continue in.
	const inheritedCwd = request.cwd === undefined && previous.cwd && existsSync(previous.cwd) ? previous.cwd : request.cwd;
	const inheritedModel = request.model ?? previous.model;
	return {
		...request,
		model: inheritedModel,
		modelSource: request.model ? request.modelSource : inheritedModel ? "inherited" : request.modelSource,
		thinking: request.thinking ?? previous.thinking,
		tools: request.tools ?? previous.tools,
		isolated: request.isolated ?? previous.isolated,
		verify: request.verify ?? previous.verify,
		resultSchema: request.resultSchema ?? previous.resultSchema,
		cwd: inheritedCwd,
		worktree: request.worktree ?? (previous.worktree ? true : undefined),
	};
}

/** A handle for a run whose work is already on disk, with nothing to watch. */
function settledHandle(paths: RunPaths, spec: RunSpec, outcome: RunOutcome): RunHandle {
	let resolveDone: (value: RunOutcome) => void = () => undefined;
	const done = new Promise<RunOutcome>((resolve) => {
		resolveDone = resolve;
	});
	resolveDone(outcome);
	return {
		runId: spec.runId,
		runDir: paths.dir,
		paths,
		status: outcome.status,
		goal: spec.goal,
		scope: spec.scope,
		maxTurns: spec.maxTurns,
		model: spec.model,
		thinking: spec.thinking,
		progress: emptyProgress(),
		outcome,
		startedAt: spec.createdAt,
		canReap: false,
		done,
		resumeSession: spec.resumeSession,
		cancel: async () => outcome,
	};
}

/**
 * The handle a retried request gets: the run it already started.
 *
 * A live run is attached, so the retry watches the child that already exists. A
 * sealed run is reported from its outcome. A record nothing can prove alive and
 * nothing can prove dead is reported as lost, which is what the adoption path
 * says about the same record.
 */
async function handleForExisting(runId: string, request: StartRequest): Promise<RunHandle> {
	const paths = runPaths(runId);
	const spec = readSpecFile(runId);
	if (!spec) throw new Error(`request: the recorded run ${runId} has no readable spec`);
	const attached = await attachRun(
		runId,
		spec,
		{ onSettle: request.onSettle, onProgress: request.onProgress },
		readMetaFile(runId),
	);
	if (attached.kind === "attached" || attached.kind === "sealed") return attached.handle;
	const recorded = readOutcomeFile(runId);
	if (recorded) return settledHandle(paths, spec, recorded);
	const lost: RunOutcome = {
		version: 1,
		runId,
		runDir: paths.dir,
		goal: spec.goal,
		status: "lost",
		turns: 0,
		maxTurns: spec.maxTurns,
		toolCalls: 0,
		durationMs: 0,
		summary:
			attached.kind === "gone"
				? "The request key already named a run with no exit record and no provable liveness: it is lost, not complete."
				: `The request key already named a run whose liveness cannot be proven on this platform (${attached.detail}). Read the record before starting another.`,
		model: spec.model,
		modelSource: spec.modelSource,
		verified: "not-run",
		usage: emptyUsage(),
		exitCode: null,
		signal: null,
		containment: containmentMode(),
	};
	return settledHandle(paths, spec, lost);
}
/**
 * Admit a run and return its handle.
 *
 * Admission is the only thing this call guarantees: a live supervisor, a spec on
 * disk, and a recorded identity. It does not wait for the goal.
 */
export async function startRun(incoming: StartRequest): Promise<RunHandle> {
	// Inheritance first: what the child is depends on the run it continues, and
	// the request digest has to describe the child that will exist.
	const explicitThinking = normalizeThinkingLevel(incoming.thinking);
	const chosenModel = splitModelThinking(incoming.model);
	const incomingThinking = explicitThinking ?? chosenModel.thinking;
	const normalizedIncoming: StartRequest = {
		...incoming,
		...(incoming.model !== undefined ? { model: chosenModel.model } : {}),
		...(incomingThinking !== undefined ? { thinking: incomingThinking } : {}),
	};
	const request: StartRequest = { ...inheritFromResume(normalizedIncoming) };
	request.maxTurns = request.maxTurns ?? DEFAULT_MAX_TURNS;
	request.timeoutMinutes = request.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES;
	const inheritedModel = splitModelThinking(request.model);
	if (inheritedModel.thinking !== undefined) {
		request.model = inheritedModel.model;
		if (incomingThinking === undefined) request.thinking = inheritedModel.thinking;
	}
	request.thinking =
		request.thinking !== undefined
			? (normalizeThinkingLevel(request.thinking) ?? "off")
			: isThinkingLevel(request.defaultThinking)
				? request.defaultThinking
				: "off";
	// The session's model is the last resort, after the caller's choice and the
	// resumed run's own: filling it in earlier made "inherited" mean two
	// different things and cost a resumed child its prompt cache.
	if (request.model === undefined && request.parentModel) {
		request.model = request.parentModel;
		request.modelSource = "inherited";
	}
	const runId = newRunId();
	// The caller's idempotency key is claimed before anything is created. A
	// retried script that reached this line twice must not start two children,
	// and the claim is the only step that can decide that.
	if (request.request !== undefined) {
		if (!isRequestKey(request.request)) {
			throw new Error(
				`request must be 1-124 characters matching /^[A-Za-z0-9][A-Za-z0-9._:-]{0,123}$/u: ${JSON.stringify(request.request)}`,
			);
		}
		const digest = startSpecDigest(request);
		const claim = claimStartRequest(request.request, digest, runId);
		if (claim.kind === "conflict") throw new Error(`request-conflict: ${claim.detail}`);
		if (claim.kind === "existing") {
			const recorded = claim.record.runId;
			// A claim whose run was never admitted is not an admission: the process
			// died between the claim and the spec. Its record is taken over.
			if (readSpecFile(recorded) || readOutcomeFile(recorded)) return handleForExisting(recorded, request);
			claimStartRequest(request.request, digest, runId, { replace: true });
		}
	}
	if ((request.contextMode === "fork" || request.contextMode === "exact") && request.resumeFrom) {
		throw new Error(`context: "${request.contextMode}" cannot be combined with resumeFrom: a resumed session already carries its own context.`);
	}
	const baseCwd = request.cwd ?? request.sessionCwd ?? process.cwd();
	const paths = runPaths(runId);
	ensureRunDir(paths);
	// Both of these are admission artifacts and both can fail: the context plan
	// needs the run directory for its pinned capture or materialized fork, and the
	// checkout decides the child's cwd. A failure in either must leave nothing
	// behind - the run was never admitted, and a stale checkout or capture would
	// outlive the attempt it belonged to.
	let worktree: WorktreeRef | undefined;
	let context: ContextPlan;
	try {
		context = planContext(request, paths);
		if (request.worktree) {
			const previous = request.resumeFrom && isRunId(request.resumeFrom) ? readSpecFile(request.resumeFrom) : undefined;
			// A resumed run continues in the checkout it already has: a second one
			// would start from the same base and lose the edits in the first.
			worktree = previous?.worktree && existsSync(previous.worktree.path)
				? previous.worktree
				: createWorktree(runId, baseCwd, { baseRef: request.baseRef });
		}
	} catch (error) {
		discardAdmission(paths, worktree);
		throw error;
	}
	const cwd = worktree?.path ?? baseCwd;
	const resumeSession = context.session ?? resolveResume(request.resumeFrom);
	// An exact child runs the parent's tool list from the captured payload; the
	// protocol tools are deliberately not in it, so a completion is a JSON answer
	// rather than a tool call.
	const tools =
		context.mode === "exact" && context.allow && context.allow.length > 0
			? context.allow.join(",")
			: mergeTools(request.tools, request.parentActiveTools ?? []);
	const draft = buildSpec(runId, { ...request, contextMode: context.mode }, cwd);
	draft.exact = context.mode === "exact";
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
		context,
		onSettle: request.onSettle,
		onProgress: request.onProgress,
		resolveDone,
		lastProgressAt: Date.now(),
		clock: emptyActiveClock({ stallMs: stallMsFromEnv(), gapLimitMs: maxGapMsFromEnv() }),
		awake: emptyAwakeClock(),
		backstopGraceMs: backstopGraceMsFromEnv(),
		lastCpuScanAt: 0,
	};

	// The workspace as admission sees it. For a fresh checkout that is the base,
	// so everything the seal reports is the child's work; for a shared tree it is
	// what was already there, so the report does not blame the child for it.
	runtime.snapshot = await snapshotWorkspace(cwd);

	const handle: RunHandle = {
		runId,
		runDir: paths.dir,
		paths,
		status: "starting",
		goal: spec.goal,
		scope: spec.scope,
		maxTurns: spec.maxTurns,
		model: spec.model,
		thinking: spec.thinking,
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
			env: contextEnv(context),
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

/** What a steering message reached. */
export type DeliveryState = "delivered" | "queued" | "missed";

export interface SendResult {
	ok: boolean;
	runId?: string;
	/**
	 * delivered: the child's receipt covers this line. queued: it was written and
	 * the child has not read it yet. missed: the run had already ended, so nothing
	 * was written and nothing will read it.
	 */
	delivery?: DeliveryState;
	/** The inbox line the message occupies, 1-based. null when nothing was written. */
	seq?: number | null;
	error?: string;
}

export interface SendOptions {
	/** How long to wait for the child's receipt. 0 returns `queued` at once. */
	ackMs?: number;
	/** A caller-chosen idempotency key for this message. */
	request?: string;
}

const DEFAULT_ACK_MS = 500;
const MAX_ACK_MS = 3000;

/** One physical line of the steering inbox, as the parent can read it back. */
interface InboxLine {
	text?: string;
	request?: string;
	digest?: string;
	at?: number;
}

/**
 * The inbox as lines, including the ones that are not JSON.
 *
 * Indices matter here: a line's position is the sequence number the child
 * acknowledges, so a torn line still occupies its place. Dropping it would make
 * every later receipt point at the wrong message.
 */
function readInboxLines(paths: RunPaths): InboxLine[] {
	let raw: string;
	try {
		raw = readFileSync(paths.inbox, "utf8");
	} catch {
		return [];
	}
	const lines: InboxLine[] = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as Record<string, unknown>;
			lines.push({
				...(typeof parsed.text === "string" ? { text: parsed.text } : {}),
				...(typeof parsed.request === "string" ? { request: parsed.request } : {}),
				...(typeof parsed.digest === "string" ? { digest: parsed.digest } : {}),
				...(typeof parsed.at === "number" ? { at: parsed.at } : {}),
			});
		} catch {
			lines.push({});
		}
	}
	return lines;
}

/** The child's receipt: the highest inbox line it has queued. */
export function inboxAck(paths: RunPaths): { seq: number; at?: number } | undefined {
	const ack = value(readJson<{ seq?: unknown; at?: unknown }>(paths.inboxAck));
	if (!ack || typeof ack.seq !== "number" || !Number.isFinite(ack.seq)) return undefined;
	return { seq: Math.max(0, Math.trunc(ack.seq)), ...(typeof ack.at === "number" ? { at: ack.at } : {}) };
}

/** True when the run has ended: a sealed verdict, or the supervisor's exit record. */
export function runEnded(paths: RunPaths): boolean {
	return existsSync(paths.outcome) || Boolean(stateExit(paths));
}

/** Wait for the child's receipt, bounded. */
async function awaitDelivery(paths: RunPaths, seq: number, ackMs: number): Promise<DeliveryState> {
	if (seq <= 0) return "queued";
	if ((inboxAck(paths)?.seq ?? 0) >= seq) return "delivered";
	if (runEnded(paths)) return "missed";
	const deadline = Date.now() + ackMs;
	while (Date.now() < deadline) {
		await sleep(Math.min(25, Math.max(1, deadline - Date.now())));
		if ((inboxAck(paths)?.seq ?? 0) >= seq) return "delivered";
		// A run that ends while the parent waits will never read the line, and
		// reporting it as queued is how a caller comes to believe it was delivered.
		if (runEnded(paths)) return "missed";
	}
	return "queued";
}

/**
 * Hand one steering message to a run.
 *
 * Three things a retry must not do, and this function is where each is refused:
 *
 * - append to the inbox of a run that already ended. Before this, a message to a
 *   dead child was written and reported `{ ok: true }`, so the caller believed a
 *   correction had been delivered to a process that no longer existed.
 * - write the same message twice. A `request` key names the message; the same key
 *   with the same text is one message, and the same key with other text is a
 *   conflict rather than a silent second steering turn.
 * - call a queued message delivered. The receipt is the child's own record, and
 *   the answer distinguishes delivered, queued and missed.
 */
export async function sendToRun(runId: string, text: string, options: SendOptions = {}): Promise<SendResult> {
	if (!isRunId(runId)) return { ok: false, error: `not a run id: ${runId}` };
	const trimmed = text.trim();
	if (!trimmed) return { ok: false, error: "empty message" };
	const paths = runPaths(runId);
	if (!existsSync(paths.dir)) return { ok: false, error: `no such run: ${runId}` };
	if (options.request !== undefined && !isRequestKey(options.request)) {
		return {
			ok: false,
			error: `request must be 1-124 characters matching /^[A-Za-z0-9][A-Za-z0-9._:-]{0,123}$/u: ${JSON.stringify(options.request)}`,
		};
	}
	const ackMs = Math.min(Math.max(0, Math.trunc(options.ackMs ?? DEFAULT_ACK_MS)), MAX_ACK_MS);
	const digest = createHash("sha256").update(trimmed, "utf8").digest("hex");
	const lines = readInboxLines(paths);
	if (options.request) {
		const prior = lines.findIndex((line) => line.request === options.request);
		if (prior >= 0) {
			const entry = lines[prior] as InboxLine;
			if (entry.digest !== digest) {
				return {
					ok: false,
					runId,
					error: `request-conflict: message ${options.request} was already sent with different text`,
				};
			}
			// Already written, maybe already read: answer with where it stands
			// rather than writing it twice.
			const seq = prior + 1;
			const delivery = runEnded(paths) ? "missed" : await awaitDelivery(paths, seq, ackMs);
			return { ok: true, runId, delivery, seq };
		}
	}
	if (runEnded(paths)) return { ok: true, runId, delivery: "missed", seq: null };
	const seq = lines.length + 1;
	const appended = appendJsonLine(paths.inbox, {
		text: trimmed.slice(0, 8000),
		at: Date.now(),
		digest,
		...(options.request ? { request: options.request } : {}),
	});
	if (!appended.ok) return { ok: false, runId, error: appended.error };
	const delivery = await awaitDelivery(paths, seq, ackMs);
	return { ok: true, runId, delivery, seq };
}

/**
 * How many steering messages a run has waiting.
 *
 * The count used to be the number of lines the inbox had ever held, so a run
 * that had read twelve messages still reported twelve waiting. The child's
 * receipt is what makes "waiting" mean waiting.
 */
export function inboxCount(runId: string): number {
	if (!isRunId(runId)) return 0;
	const paths = runPaths(runId);
	const ack = inboxAck(paths);
	return Math.max(0, readInboxLines(paths).length - (ack?.seq ?? 0));
}

/** Format an outcome for the model: status, budget, cost, verdict, evidence. */
export function formatOutcome(outcome: RunOutcome): string {
	const usage = formatUsage(outcome.usage);
	const head = [
		`delegate ${outcome.status}`,
		formatTurns(outcome.turns, outcome.maxTurns),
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
		// The patch applies cleanly and still does the wrong thing when it edits a
		// file the caller had already changed: git says "ok" and the two edits meet.
		if (outcome.integration.overlappingDirtyPaths?.length) {
			lines.push(
				`Worktree overlap: the patch touches ${outcome.integration.overlappingDirtyPaths.length} file(s) already modified in the source tree: ${outcome.integration.overlappingDirtyPaths.slice(0, 5).join(", ")}`,
			);
		}
	}
	if (outcome.mutations && mutationsObserved(outcome.mutations)) {
		const m = outcome.mutations;
		const parts = [
			m.headMoved ? `HEAD ${m.headBefore?.slice(0, 8)} -> ${m.headAfter?.slice(0, 8)}` : undefined,
			m.indexChanged ? "index changed" : undefined,
			m.changedFiles.length > 0 ? `${m.changedFiles.length} changed file(s)` : undefined,
			m.untrackedFiles.length > 0 ? `${m.untrackedFiles.length} untracked file(s)` : undefined,
			m.truncated ? "(list truncated)" : undefined,
		].filter(Boolean);
		lines.push(`Mutations: ${parts.join(" · ")}`);
	}
	if (outcome.containmentVerdict) lines.push(`Containment: ${containmentLine(outcome)}`);
	if (outcome.leakedPids?.length) lines.push(`WARNING: descendants survived cancellation: ${outcome.leakedPids.join(", ")}`);
	if (outcome.exact) {
		const exact = outcome.exact;
		lines.push(
			exact.mode === "exact"
				? `Context: exact splice of the parent payload (${(exact.captureSha256 ?? "").slice(0, 12)})`
				: `Context: rebuilt fork (${exact.reason ?? "unspecified"})`,
		);
	}
	// The transition hints are the recovery step a caller would otherwise have to
	// rediscover: each of these statuses has exactly one useful next action, and
	// printing it costs one line instead of a skill paragraph.
	lines.push(...transitionHints(outcome));
	lines.push(`Run record: ${outcome.runDir}`);
	return lines.join("\n");
}

/**
 * One or two lines teaching the recovery action for a terminal status.
 *
 * These belong in the tool output rather than in a skill: the status is known at
 * the moment it is printed, and advice that names the actual run id and the
 * actual observed usage is usable where a general paragraph is not.
 */
export function transitionHints(outcome: RunOutcome): string[] {
	/**
	 * The exact `delegate_start` call that continues this run.
	 *
	 * `context` is the note the child reads, and it is a TOP-LEVEL parameter.
	 * Inside `options` the same name is the context mode (`fresh`, `fork`,
	 * `exact`), so an answer written there is refused as an invalid mode - which
	 * is exactly what the first version of this hint told the model to do.
	 */
	const resume = (extra: { context?: string; options?: Record<string, string | number> } = {}) => {
		const parts: string[] = [];
		if (extra.context !== undefined) parts.push(`context: ${extra.context}`);
		const options = [
			`resumeFrom: ${JSON.stringify(outcome.runId)}`,
			...Object.entries(extra.options ?? {}).map(([key, value]) => `${key}: ${value}`),
		];
		parts.push(`options: { ${options.join(", ")} }`);
		return `delegate_start({ goal: <the same goal>, ${parts.join(", ")} })`;
	};
	switch (outcome.status) {
		case "blocked":
			// `Needs:` is printed above the hints: repeating it here would say the
			// same thing twice under two different labels.
			return ["", `Next: put the answer in \`context\` and continue the same child session: ${resume({ context: '"<the answer>"' })}`];
		case "unverified": {
			const failed = outcome.verification;
			const tail = failed?.output?.trim();
			const tailLines = tail ? tail.split("\n").slice(-12) : [];
			const lines = [""];
			if (failed) {
				const exit = failed.timedOut
					? "timed out"
					: failed.exitCode === null || failed.exitCode === undefined
						? "did not run"
						: `exited ${failed.exitCode}`;
				lines.push(`Gate: \`${failed.command}\` ${exit}.`);
				// A command can pass and the completion still be refused: the index moved,
				// nothing changed, or the gate's own JSON was unusable.
				if (outcome.gate) lines.push(`Gate note: ${outcome.gate}.`);
				if (tailLines.length > 0) lines.push("Output tail:", ...tailLines);
			} else if (outcome.gate) {
				lines.push(`Gate: ${outcome.gate}.`);
			}
			lines.push(`Next: fix what the gate found, then repair with a fresh budget against the same session: ${resume()}`);
			return lines;
		}
		case "no_progress": {
			return [
				"",
				`Breaker: ${outcome.summary}`,
				`Next: narrow the goal or split it into smaller runs. Restarting the same goal reaches the same breaker; continuing the same session: ${resume({ context: '"<what to change>"' })}`,
			];
		}
		case "limit":
		case "timeout": {
			const cap = formatTurns(outcome.turns, outcome.maxTurns);
			const cost = outcome.usage.cost > 0 ? ` · ${formatCost(outcome.usage.cost)} spent` : "";
			const wall =
				outcome.timeoutMinutes && outcome.timeoutMinutes > 0
					? ` · ${formatDuration(outcome.durationMs)} of ${outcome.timeoutMinutes} minutes`
					: ` · ${formatDuration(outcome.durationMs)}`;
			const next =
				outcome.status === "limit"
					? resume({ options: { maxTurns: Math.min(MAX_MAX_TURNS, outcome.maxTurns * 2) } })
					: resume({ options: { timeoutMinutes: Math.min(MAX_TIMEOUT_MINUTES, Math.max(1, Math.round((outcome.timeoutMinutes && outcome.timeoutMinutes > 0 ? outcome.timeoutMinutes : 60) * 2))) } });
			return [
				"",
				`Budget: ${cap}${cost}${wall}`,
				`Next: split the goal into smaller runs, or continue it with a fresh budget: ${next}`,
			];
		}
		default:
			return [];
	}
}

/** One line saying what was proven about the completion claim. */
export function verificationLine(outcome: RunOutcome): string {
	// A gate that this package decided - the index, or a run that changed nothing -
	// is reported before the command, because there may not have been one.
	if (outcome.gate && outcome.verified !== true) return `UNVERIFIED: ${outcome.gate}.`;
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
		clock: emptyActiveClock({ stallMs: stallMsFromEnv(), gapLimitMs: maxGapMsFromEnv() }),
		awake: emptyAwakeClock(),
		backstopGraceMs: backstopGraceMsFromEnv(),
		lastCpuScanAt: 0,
		context: { mode: spec.contextMode ?? "fresh" },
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
