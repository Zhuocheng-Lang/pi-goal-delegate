/**
 * contract.ts - the vocabulary shared by the parent tools and the child worker.
 *
 * The child starts from one goal, its done criteria, and a short context note.
 * Everything else it discovers itself. This file names the statuses, the usage
 * shape, and the two protocol tools, so the parent and the child cannot drift.
 */

export const RUN_DIR_ENV = "PI_DELEGATE_DIR";
export const RUN_TAG_ENV = "PI_DELEGATE_RUN";
export const SPEC_ENV = "PI_DELEGATE_SPEC";

/** Tools the child must always keep: they are how a delegation ends. */
export const PROTOCOL_TOOLS = ["delegate_complete", "delegate_blocked"] as const;

/**
 * Budget limits, shared by the tool schema, the `/delegate` command, and the
 * docs. One definition, because a command that accepts 900 turns while the tool
 * rejects 501 is two different products.
 *
 * Zero means no limit for every budget: turns, active minutes, and spend. A
 * caller gets an unbounded run by default and opts into a cap explicitly.
 */
export const DEFAULT_MAX_TURNS = 0;
export const MAX_MAX_TURNS = 500;
export const DEFAULT_TIMEOUT_MINUTES = 0;
export const MAX_TIMEOUT_MINUTES = 240;

/** Thinking levels Pi accepts, from least to most reasoning effort. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

/** Validate a caller-chosen thinking level, or undefined when none was given. */
export function normalizeThinkingLevel(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const trimmed = value.trim();
	if (!isThinkingLevel(trimmed)) {
		throw new Error(`thinking must be one of ${THINKING_LEVELS.join(", ")}.`);
	}
	return trimmed;
}

/**
 * Split Pi's `provider/model:<thinking>` shorthand into its base model and level.
 *
 * Pi treats the last colon as the boundary only when the suffix is a valid
 * thinking level; anything else is part of the model text and left unchanged.
 */
export function splitModelThinking(model: string | undefined): { model?: string; thinking?: string } {
	if (model === undefined) return {};
	const text = model.trim();
	const colon = text.lastIndexOf(":");
	if (colon <= 0) return { model: text };
	const suffix = text.slice(colon + 1);
	if (!isThinkingLevel(suffix)) return { model: text };
	return { model: text.slice(0, colon), thinking: suffix };
}

/**
 * The ceiling on a tool-call wait: the ceiling on a delegation itself.
 *
 * A wait that outlives the run it waits for is a wait that cannot report a
 * result, so the two limits are the same number. `codemode` scripts accept
 * `timeout_ms` up to 2^31-1, so nothing above this module had to cap it.
 */
export const MAX_WAIT_MS = MAX_TIMEOUT_MINUTES * 60_000;

/**
 * Delegation depth is the number of further child levels a run tree may create.
 * Zero preserves the original one-level default. An explicit cap enables task
 * decomposition without replacing budget control with unbounded recursion.
 */
export const DEFAULT_MAX_DEPTH = 0;
export const MAX_MAX_DEPTH = 3;

/**
 * Why a nested run may not set these limits, or undefined when it may.
 *
 * A child inherits the depth and spend budget of the run that started it.
 * Raising one is indistinguishable from removing the bound its parent set, so
 * the rule is one function rather than a copy in each entry point: two copies of
 * "how much of its budget may a child spend" are two answers to one question.
 */
export function attenuationRefusal(
	parent: { depth?: number; maxDepth?: number; maxCostUsd?: number },
	request: { maxDepth: number; maxCostUsd: number },
): string | undefined {
	// A run that no delegation started has no parent budget to honour.
	if (parent.depth === undefined) return undefined;
	const allowedDepth = parent.maxDepth ?? DEFAULT_MAX_DEPTH;
	if (request.maxDepth > allowedDepth) {
		return `maxDepth must be at most ${allowedDepth} in this delegation.`;
	}
	const allowedCost = parent.maxCostUsd ?? 0;
	if (allowedCost > 0 && (request.maxCostUsd <= 0 || request.maxCostUsd > allowedCost)) {
		return `maxCostUsd must be greater than 0 and at most ${allowedCost} in this delegation.`;
	}
	return undefined;
}

/** One completion message should normally contain the whole verdict. */
export const COMPLETION_MESSAGE_LIMIT = 24_000;
/** A structured result must remain a bounded, model- and codemode-readable value. */
export const MAX_STRUCTURED_RESULT_CHARS = 64_000;
export const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;

/**
 * How many delegations one session may keep live at once.
 *
 * A `Promise.all` over fifty goals used to start fifty children, each with its
 * own process, model call stream, and budget. Four is the default because it is
 * the largest fan-out that still leaves the human able to read every run;
 * PI_DELEGATE_MAX_LIVE raises it for a host that genuinely wants more.
 */
export const DEFAULT_MAX_LIVE = 4;
export const MAX_MAX_LIVE = 32;

/**
 * Cumulative spend cap in US dollars, from `Usage.cost`. 0 disables the gate:
 * a default that kills a healthy run is worse than no default, so the cap is
 * opt-in per run or per environment (PI_DELEGATE_MAX_COST_USD).
 */
export const DEFAULT_MAX_COST_USD = 0;

/**
 * Turns the parent tolerates past the budget before it stops the child itself.
 *
 * The child enforces `turns >= maxTurns` exactly. The parent only sees
 * `turn_start` records, so a strict equality there would kill a legitimate last
 * turn; the parent's rule is a runaway net, not the budget.
 */
export const PARENT_TURN_GRACE = 2;

/**
 * Child-side goal tools owned by other extensions. A delegated child has exactly
 * one goal protocol, so these are deactivated when the worker starts.
 */
export const FOREIGN_GOAL_TOOLS = [
	"goal_complete",
	"goal_blocked",
	"goal_wait",
	"goal_handoff_complete",
	"goal_handoff_blocked",
] as const;

/**
 * A run status answers one question: did the delegation end, and why.
 * complete and blocked are the child's own verdicts. The rest are limits and
 * failures that somebody else imposed.
 */
export type RunStatus =
	| "starting"
	| "running"
	| "complete"
	| "blocked"
	| "unverified"
	| "no_progress"
	| "limit"
	| "timeout"
	| "aborted"
	| "error"
	| "lost";

const TERMINAL: ReadonlySet<RunStatus> = new Set<RunStatus>([
	"complete",
	"blocked",
	"unverified",
	"no_progress",
	"limit",
	"timeout",
	"aborted",
	"error",
	"lost",
]);

export function isTerminal(status: RunStatus): boolean {
	return TERMINAL.has(status);
}

/**
 * Statuses the parent treats as a failed delegation.
 *
 * Only `complete` and `blocked` are outcomes the child chose and the parent can
 * report as a delivered delegation. `no_progress` and `limit` are the child
 * stopping short, so an orchestrator that branches on `isError` must see them
 * as failures — reporting a turn limit as success made a stalled run look like
 * work that had been done.
 */
const FAILURES: ReadonlySet<RunStatus> = new Set<RunStatus>([
	"unverified",
	"no_progress",
	"limit",
	"timeout",
	"aborted",
	"error",
	"lost",
]);

export function isFailure(status: RunStatus): boolean {
	return FAILURES.has(status);
}

/**
 * What the parent proved about containment after a cancel.
 *
 * `unproven` is a first-class answer. Before this existed, a platform with no
 * procfs produced an empty evidence set and `verifyGone` called that "gone":
 * the absence of an observation was reported as proof of absence.
 */
export type ContainmentVerdict = "gone" | "leaked" | "unproven";

/** What a verify command proved about a completion claim. */
export type VerificationVerdict = true | false | "not-run";

/** JSON data crosses the child/parent protocol; functions and class instances do not. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** The recorded result of running a run's verify command in the parent. */
export interface VerificationRecord {
	command: string;
	/** null when the command never produced an exit status (spawn failure, timeout). */
	exitCode: number | null;
	signal: string | null;
	/** Tail of the combined output, bounded. */
	output: string;
	/**
	 * Tail of stdout alone, bounded more generously than `output`.
	 *
	 * `verifyJson` reads the structured result from here. Parsing the combined
	 * tail would splice a stderr warning into the JSON document and fail a gate
	 * that passed.
	 */
	stdout?: string;
	durationMs: number;
	timedOut: boolean;
	/**
	 * What the fence proved about the gate's own process tree.
	 *
	 * A test command starts servers, and a timeout that killed only the shell
	 * leaves them holding ports. The gate is fenced like a run is, and a gate
	 * with surviving descendants is not a failed containment report: it is a
	 * failed gate, because the check described a machine that was still busy.
	 */
	containment?: ContainmentVerdict;
	/** Descendants the fence could not prove gone. */
	leakedPids?: number[];
}

/** A completion the parent could not confirm is not a completion. */
export function verifiedStatus(status: RunStatus, verified: VerificationVerdict): RunStatus {
	return status === "complete" && verified === false ? "unverified" : status;
}

/*
 * ---------------------------------------------------------------- clocks ---
 */

/**
 * The longest single gap that counts as work.
 *
 * A host that suspends for two hours produces no events and no CPU progress, and
 * the first evidence after it wakes would otherwise carry the whole two hours
 * into the budget. Every gap is clamped to this, which bounds what a suspend can
 * charge whether or not the platform reports it.
 */
export const DEFAULT_MAX_GAP_MS = 60_000;

/** How long a run may produce no evidence before it is reported as stalled. */
export const DEFAULT_STALL_MS = 10 * 60_000;

/**
 * Awake time a run may hold past its active budget before the backstop ends it.
 *
 * Active time answers "how much work did this buy". It cannot answer "is this
 * process still there for a reason", because a child blocked in one call
 * produces no evidence at all: the busy-wait and the two-hour network hang look
 * identical, and neither advances the active clock. This grace is what stops a
 * silent run from holding a slot, an inline wait, and a checkout forever.
 */
export const DEFAULT_BACKSTOP_GRACE_MS = 5 * 60_000;

/** The stall window, from PI_DELEGATE_STALL_MS. A malformed value keeps the default. */
export function stallMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
	return positiveFromEnv(env.PI_DELEGATE_STALL_MS, DEFAULT_STALL_MS);
}

/**
 * The largest gap one active-time advance may charge, from
 * PI_DELEGATE_MAX_GAP_MS. A malformed value keeps the default.
 */
export function maxGapMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
	return positiveFromEnv(env.PI_DELEGATE_MAX_GAP_MS, DEFAULT_MAX_GAP_MS);
}

/** The backstop grace, from PI_DELEGATE_BACKSTOP_GRACE_MS. Malformed keeps the default. */
export function backstopGraceMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
	return positiveFromEnv(env.PI_DELEGATE_BACKSTOP_GRACE_MS, DEFAULT_BACKSTOP_GRACE_MS);
}

function positiveFromEnv(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : fallback;
}

/**
 * Active time: the clock a delegation's budget is measured on.
 *
 * Two facts move it: an event arrived (the child is doing something), or a
 * process of the child's tree consumed CPU while a tool call was open. Nothing
 * else does. That is what makes a suspend cost nothing and a silent deadlock
 * visible instead of indistinguishable from a build.
 */
export interface ActiveClock {
	/** Active milliseconds consumed so far. */
	totalMs: number;
	/** Monotonic reference of the last advance (performance.now). */
	anchor: number;
	/** Wall-clock millisecond when evidence last arrived (Date.now). */
	lastEvidenceAt: number;
	/** The largest gap one advance may charge. */
	gapLimitMs: number;
	/** How long silence may last before the run is reported stalled. */
	stallMs: number;
	/** Tool calls that started and have not ended, by id. */
	openTools: Map<string, string>;
	/** Last CPU time seen per pid, for progress detection. */
	cpu: Map<number, number>;
}

function monotonicNow(): number {
	return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export interface ActiveClockOptions {
	gapLimitMs?: number;
	stallMs?: number;
	now?: number;
}

export function emptyActiveClock(options: ActiveClockOptions = {}): ActiveClock {
	const now = options.now ?? monotonicNow();
	return {
		totalMs: 0,
		anchor: now,
		lastEvidenceAt: Date.now(),
		gapLimitMs: Math.max(1000, options.gapLimitMs ?? DEFAULT_MAX_GAP_MS),
		stallMs: Math.max(0, options.stallMs ?? DEFAULT_STALL_MS),
		openTools: new Map(),
		cpu: new Map(),
	};
}

/** Charge the time since the last advance, clamped, as active time. */
export function noteActiveEvidence(clock: ActiveClock, at: number = monotonicNow()): void {
	const gap = Math.max(0, at - clock.anchor);
	clock.totalMs += Math.min(gap, clock.gapLimitMs);
	clock.anchor = Math.max(clock.anchor, at);
	clock.lastEvidenceAt = Date.now();
}

/** Fold one child event: it is evidence, and it opens or closes a tool call. */
export function noteActiveEvent(
	clock: ActiveClock,
	event: { type?: unknown; toolCallId?: unknown; toolName?: unknown },
	at: number = monotonicNow(),
): void {
	noteActiveEvidence(clock, at);
	const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
	if (event.type === "tool_execution_start") clock.openTools.set(id, typeof event.toolName === "string" ? event.toolName : "tool");
	if (event.type === "tool_execution_end") clock.openTools.delete(id);
}

/**
 * Fold one CPU table scan: progress while a tool call is open is evidence.
 *
 * CPU time only counts while something is open, because an idle agent process
 * that polls its own event loop forever is not progress.
 */
export function noteActiveCpu(
	clock: ActiveClock,
	rows: readonly { pid: number; cpuMs?: number }[],
	at: number = monotonicNow(),
): boolean {
	let progress = false;
	for (const row of rows) {
		if (row.cpuMs === undefined) continue;
		const before = clock.cpu.get(row.pid) ?? 0;
		if (row.cpuMs > before) progress = true;
		clock.cpu.set(row.pid, row.cpuMs);
	}
	if (progress && clock.openTools.size > 0) noteActiveEvidence(clock, at);
	return progress;
}

/**
 * Awake time: the clock that keeps running while the run says nothing.
 *
 * It advances on every observation of the host, evidence or not, and it charges
 * the smaller of the wall-clock gap and the monotonic gap. A host that suspends
 * for two hours moves the wall clock and not the monotonic clock, so the sleep
 * costs nothing; a process that was merely descheduled moves both, so it costs
 * what it took. This is the clock a run's backstop is measured on, and it is the
 * reason a silent deadlock can be told apart from a long build.
 */
export interface AwakeClock {
	/** Awake milliseconds observed so far. */
	totalMs: number;
	/** Wall-clock reference of the last advance (Date.now). */
	wall: number;
	/** Monotonic reference of the last advance (performance.now). */
	mono: number;
}

export function emptyAwakeClock(now: number = Date.now(), mono: number = monotonicNow()): AwakeClock {
	return { totalMs: 0, wall: now, mono };
}

/** Advance the awake clock by what really elapsed awake, and return its total. */
export function noteAwake(clock: AwakeClock, wall: number = Date.now(), mono: number = monotonicNow()): number {
	const wallGap = wall - clock.wall;
	const monoGap = mono - clock.mono;
	// The smaller of the two is real elapsed time with a host suspend removed: a
	// suspend inflates the wall gap and leaves the monotonic gap at one tick.
	if (wallGap > 0 && monoGap > 0) clock.totalMs += Math.min(wallGap, monoGap);
	clock.wall = wall;
	clock.mono = mono;
	return clock.totalMs;
}

/** The stall this clock is in, when it has produced no evidence for `stallMs`. */
export function activeStall(
	clock: ActiveClock,
	wallNow: number = Date.now(),
): { sinceMs: number; toolName?: string } | undefined {
	if (clock.stallMs <= 0) return undefined;
	const silent = wallNow - clock.lastEvidenceAt;
	if (silent < clock.stallMs) return undefined;
	const toolName = [...clock.openTools.values()].pop();
	return { sinceMs: silent, ...(toolName ? { toolName } : {}) };
}

export type RunScope = "session" | "workspace";

/** The current on-disk record format. A record with any other version is rejected. */
export const RECORD_VERSION = 1;

export interface RunSpec {
	version: 1;
	runId: string;
	goal: string;
	doneWhen?: string;
	context?: string;
	/** Maximum model turns. 0 is unlimited. A turn is one assistant response plus its tool calls. */
	maxTurns: number;
	/** Active-time budget in minutes. 0 is unlimited. */
	timeoutMinutes: number;
	/** Absolute epoch milliseconds; 0 means no deadline. The child enforces it on its own too. */
	deadline: number;
	/** Where the child writes its verdict. */
	resultPath: string;
	/** Where the parent appends steering messages. The child reads it at turn_start. */
	inboxPath: string;
	/** Where the child writes its receipt: the highest inbox line it has queued. */
	inboxAckPath?: string;
	model?: string;
	modelSource: "explicit" | "inherited" | "default";
	thinking: string;
	tools?: string;
	cwd: string;
	scope: RunScope;
	sessionId: string;
	/** The child ran without ambient extensions, skills, MCP servers or context files. */
	isolated?: boolean;
	/**
	 * A command that gates the child's completion claim and is then independently
	 * re-run by the parent. A failed child-side check returns to the child as a
	 * tool result; it does not terminate the run. The parent uses the same
	 * PI_DELEGATE_ENV_DROP policy as the child.
	 */
	verify?: { command: string };
	/** Optional JSON Schema for the structured value passed to delegate_complete. */
	resultSchema?: Record<string, unknown>;
	/** Zero-based position in the delegation tree. */
	depth?: number;
	/** Maximum absolute depth for this run tree; zero disables nested delegation. */
	maxDepth?: number;
	/** Session to continue instead of starting from the goal alone. */
	resumeSession?: string;
	/** The previous run whose session and, when present, worktree this run continues. */
	resumedFrom?: string;
	/** The child's workspace, when it was created as a git worktree. */
	worktree?: { path: string; branch: string; repo: string; base?: string; baseRef?: string; sourceDirtyPaths?: string[] };
	/** Cumulative spend cap in USD. 0 disables it. */
	maxCostUsd: number;
	/** A shared-tree run must leave the parent's git index as it was found. */
	preserveIndex?: boolean;
	/** The run must be shown to have changed the workspace. */
	expectChanges?: boolean;
	/** The verify command's stdout is the run's structured result. */
	verifyJson?: boolean;
	/** How the child shares the parent's context: fresh (default), fork, or exact. */
	contextMode?: "fresh" | "fork" | "exact";
	/**
	 * An exact child has no protocol tools: the spliced payload carries the
	 * parent's tool list, which never included them. Its completion is the final
	 * JSON object it prints, which the prompt asks for instead.
	 */
	exact?: boolean;
	/**
	 * The exact child command line, recorded at admission.
	 *
	 * The supervisor reads it from here instead of a second file: one record per
	 * fact means a reader cannot see a spec and an argv that disagree.
	 */
	child?: { command: string; args: string[] };
	createdAt: number;
}

/** Normalised token and cost accounting for one delegation. */
export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: number;
}

export function emptyUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
}

interface RawUsageLike {
	input?: unknown;
	output?: unknown;
	cacheRead?: unknown;
	cacheWrite?: unknown;
	totalTokens?: unknown;
	cost?: unknown;
}

function numberOf(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Fold one usage record into a running total.
 *
 * Provider usage carries cost as an object; this module's own normalised shape
 * carries it as a number. Both arrive here, so both are accepted: a child result
 * read back by the parent is already normalised.
 */
export function addUsage(total: Usage, raw: RawUsageLike | undefined | null): Usage {
	if (!raw) return total;
	const costValue = raw.cost;
	const cost =
		typeof costValue === "object" && costValue !== null
			? numberOf((costValue as { total?: unknown }).total)
			: numberOf(costValue);
	const input = numberOf(raw.input);
	const output = numberOf(raw.output);
	const cacheRead = numberOf(raw.cacheRead);
	const cacheWrite = numberOf(raw.cacheWrite);
	total.input += input;
	total.output += output;
	total.cacheRead += cacheRead;
	total.cacheWrite += cacheWrite;
	total.totalTokens += numberOf(raw.totalTokens) || input + output;
	total.cost += cost;
	return total;
}

export function formatUsage(usage: Usage | undefined): string | undefined {
	if (!usage) return undefined;
	const tokens = usage.input + usage.output;
	if (tokens === 0 && usage.cost === 0) return undefined;
	return `${formatTokens(tokens)} tokens · ${formatCost(usage.cost)}`;
}

export function formatTokens(tokens: number): string {
	if (tokens < 1000) return String(tokens);
	if (tokens < 1_000_000) return `${Math.round(tokens / 100) / 10}k`;
	return `${Math.round(tokens / 10_000) / 100}M`;
}

export function formatCost(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "$0";
	if (cost < 0.01) return `$${cost.toFixed(4)}`;
	return `$${cost.toFixed(2)}`;
}

export function formatDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.round(ms / 1000));
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes < 60) return `${minutes}m${String(seconds).padStart(2, "0")}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** Turns observed against a cap, or just the count when the run is uncapped. */
export function formatTurns(turns: number, maxTurns: number): string {
	return maxTurns > 0 ? `${turns}/${maxTurns} turns` : `${turns} turns`;
}

/** One budget sentence for a tool reply or command acknowledgement. */
export function formatBudget(maxTurns: number, timeoutMinutes: number): string {
	const turns = maxTurns > 0 ? `${maxTurns} turns` : "unlimited turns";
	const time = timeoutMinutes > 0 ? `${timeoutMinutes} minutes` : "unlimited active time";
	return `${turns}, ${time}`;
}

/** One line of goal text: collapsed whitespace, bounded length. */
export function shortGoal(goal: string, limit = 60): string {
	const oneLine = goal.replace(/\s+/gu, " ").trim();
	return oneLine.length > limit ? `${oneLine.slice(0, limit - 3)}...` : oneLine;
}

export interface RunProgress {
	/** Turn count observed in the child's event stream. */
	turns: number;
	/** Tool calls observed. */
	toolCalls: number;
	toolErrors: number;
	usage: Usage;
	/** Tail of the last assistant text, bounded. */
	lastText: string;
	lastError?: string;
	/** Parent-side copy of the shared circuit-breaker state. */
	breaker: BreakerState;
	toolCallsThisTurn: number;
	noProgressReason?: string;
	/** The child's session header was seen. */
	started: boolean;
	/** The child reached its idle boundary at least once. */
	settledOnce: boolean;
	sessionId?: string;
	/**
	 * The run has produced no evidence for a while: no event, no log growth, no
	 * CPU progress while a tool call is open. This is what a deadlock looks like
	 * from outside, and it is the difference between a stuck run and a long build.
	 */
	stalled?: { sinceMs: number; toolName?: string };
}

export function emptyProgress(): RunProgress {
	return {
		turns: 0,
		toolCalls: 0,
		toolErrors: 0,
		usage: emptyUsage(),
		lastText: "",
		breaker: emptyBreaker(),
		toolCallsThisTurn: 0,
		started: false,
		settledOnce: false,
	};
}

/**
 * Budget verdict for the child: exact, no grace.
 *
 * The child counts its own turns as it starts them, so equality with maxTurns
 * is the boundary it must respect. The parent uses `parentBudgetVerdict` on the
 * same limits, because it only observes turn starts through a log.
 */
export interface BudgetLimits {
	/** 0 is unlimited. */
	maxTurns: number;
	/** Absolute epoch milliseconds. Non-positive means no wall-clock deadline. */
	deadline: number;
	/** 0 disables the spend gate. */
	maxCostUsd: number;
	/**
	 * Active milliseconds the run may consume before it is out of time.
	 *
	 * Wall-clock time is a lie about work: a laptop that sleeps for two hours
	 * kills a run that worked for six minutes, and a child that deadlocks in a
	 * single call looks exactly like a child running a long build. Active time is
	 * what the clock below measures, so this is the budget the deadline becomes.
	 * Undefined disables the active-time limit; 0 is a budget already spent.
	 */
	maxActiveMs?: number;
}

export interface BudgetObserved {
	turns: number;
	cost: number;
	/** Wall-clock milliseconds, for a caller with no clock of its own. */
	now: number;
	/** Active milliseconds, when the caller measures them. */
	activeMs?: number;
}

export type BudgetVerdict = "ok" | "limit" | "timeout" | "cost";

function budgetCore(limits: BudgetLimits, observed: BudgetObserved, turnAllowance: number): BudgetVerdict {
	if (limits.maxTurns > 0 && observed.turns >= limits.maxTurns + turnAllowance) return "limit";
	const overtime =
		limits.maxActiveMs !== undefined
			? (observed.activeMs ?? 0) >= limits.maxActiveMs
			: limits.deadline > 0 && observed.now >= limits.deadline;
	if (overtime) return "timeout";
	if (limits.maxCostUsd > 0 && observed.cost >= limits.maxCostUsd) return "cost";
	return "ok";
}

/** The child's own rule: stop at exactly maxTurns, at the deadline, or at the cap. */
export function childBudgetVerdict(limits: BudgetLimits, observed: BudgetObserved): BudgetVerdict {
	return budgetCore(limits, observed, 0);
}

/** The parent's runaway net: the same limits plus a grace, never tighter. */
export function parentBudgetVerdict(limits: BudgetLimits, observed: BudgetObserved): BudgetVerdict {
	return budgetCore(limits, observed, PARENT_TURN_GRACE);
}

/** The status a budget overrun ends the run as. */
export function budgetStatus(verdict: BudgetVerdict): RunStatus {
	return verdict === "timeout" ? "timeout" : "limit";
}

export function budgetSummary(verdict: BudgetVerdict, limits: BudgetLimits, observed: BudgetObserved): string {
	if (verdict === "timeout") {
		return limits.maxTurns > 0
			? `Time limit reached before the goal was complete (${limits.maxTurns} turns allowed).`
			: "Time limit reached before the goal was complete.";
	}
	if (verdict === "cost") return `Spend cap reached: ${formatCost(observed.cost)} of ${formatCost(limits.maxCostUsd)}.`;
	if (verdict === "limit") return `Turn limit reached before the goal was complete (${observed.turns} turns observed, ${limits.maxTurns} allowed).`;
	return "Budget is not exhausted.";
}

/**
 * Circuit breakers, shared by the child and by any observer.
 *
 * These rules used to live inside worker.ts, which meant the parent's own
 * budget check and the child's rule could disagree. One state machine, one set
 * of thresholds, one place to read them.
 */
export const MAX_CONSECUTIVE_ERRORS = 8;
export const MAX_REPEAT_CALLS = 6;
export const BLOCK_REPEAT_CALLS = 3;
export const MAX_IDLE_REPEATS = 2;

export interface BreakerState {
	consecutiveErrors: number;
	repeatSignature: string;
	repeatCount: number;
	idleText: string;
	idleRepeats: number;
}

export function emptyBreaker(): BreakerState {
	return { consecutiveErrors: 0, repeatSignature: "", repeatCount: 0, idleText: "", idleRepeats: 0 };
}

export type BreakerVerdict =
	| { kind: "ok" }
	| { kind: "warn"; reason: string }
	| { kind: "stop"; status: RunStatus; reason: string };

type Canonical = string | number | boolean | null | Canonical[] | { [key: string]: Canonical };

/** Canonical tool-call identity shared by the child and the parent's event observer. */
export function canonicalCallSignature(toolName: unknown, input: unknown): string {
	const seen = new WeakSet<object>();
	const walk = (value: unknown): Canonical => {
		if (value === null || value === undefined) return null;
		if (Array.isArray(value)) return value.map(walk);
		switch (typeof value) {
			case "string":
			case "boolean":
				return value;
			case "number":
				return Number.isFinite(value) ? value : String(value);
			case "object": {
				if (seen.has(value)) return "[circular]";
				seen.add(value);
				const source = value as Record<string, unknown>;
				const sorted: Record<string, Canonical> = {};
				for (const key of Object.keys(source).sort()) sorted[key] = walk(source[key]);
				return sorted;
			}
			default:
				return String(value);
		}
	};
	try {
		return `${String(toolName ?? "?")}:${JSON.stringify(walk(input ?? {}))}`;
	} catch {
		return `${String(toolName ?? "?")}:unserialisable`;
	}
}

/** Fold one tool result. A success clears the error streak. */
export function noteToolResult(state: BreakerState, failed: boolean): BreakerVerdict {
	state.consecutiveErrors = failed ? state.consecutiveErrors + 1 : 0;
	if (state.consecutiveErrors < MAX_CONSECUTIVE_ERRORS) return { kind: "ok" };
	return {
		kind: "stop",
		status: "no_progress",
		reason: `No progress: ${state.consecutiveErrors} consecutive tool calls failed.`,
	};
}

/** Fold one tool call, before it runs: the third repeat warns, the sixth stops. */
export function noteToolCall(state: BreakerState, signature: string, toolName: string): BreakerVerdict {
	if (signature === state.repeatSignature) state.repeatCount += 1;
	else {
		state.repeatSignature = signature;
		state.repeatCount = 1;
	}
	if (state.repeatCount >= MAX_REPEAT_CALLS) {
		return {
			kind: "stop",
			status: "no_progress",
			reason: `No progress: the child repeated the same ${toolName || "tool"} call ${state.repeatCount} times.`,
		};
	}
	if (state.repeatCount >= BLOCK_REPEAT_CALLS) {
		return {
			kind: "warn",
			reason: "You already ran this exact call and it returned the same result. Change approach, or call delegate_blocked(reason, needs).",
		};
	}
	return { kind: "ok" };
}

/**
 * Fold one idle turn: an answer with no tool call behind it.
 *
 * A run that keeps answering without acting is stuck. A changed answer re-arms
 * the counter, so a child that varies its wording is judged only on the repeat.
 */
export function noteIdleTurn(state: BreakerState, text: string, toolCallsThisTurn: number): BreakerVerdict {
	const idle = Boolean(text) && toolCallsThisTurn === 0;
	if (!idle) {
		state.idleRepeats = 0;
		state.idleText = text;
		return { kind: "ok" };
	}
	state.idleRepeats = text === state.idleText ? state.idleRepeats + 1 : 1;
	state.idleText = text;
	if (state.idleRepeats < MAX_IDLE_REPEATS) return { kind: "ok" };
	const label = state.idleRepeats === 2 ? "two" : String(state.idleRepeats);
	return {
		kind: "stop",
		status: "no_progress",
		reason: `No progress: ${label} consecutive turns produced the same answer without any tool calls.`,
	};
}

/**
 * Notices that a provider answered HTTP 200 with a quota message.
 *
 * A soft quota is not an assistant turn: it is the provider declining the work
 * and returning prose about it. Queuing another continuation turn on top of it
 * pollutes the context with a reply that is not about the goal, and the run keeps
 * spending budget to collect the same notice again.
 */
export const DEFAULT_EXHAUSTED_PATTERNS: readonly string[] = [
	"insufficient_quota",
	"quota exceeded",
	"exceeded your current quota",
	"reached (?:your|the) (?:daily|monthly|weekly) (?:limit|quota|cap)",
	"out of credits",
	"credit balance is too low",
];

/**
 * Read the exhausted-reply patterns: PI_DELEGATE_EXHAUSTED_PATTERNS when set,
 * one regular expression source per comma, otherwise the defaults.
 *
 * A pattern that does not compile is skipped rather than fatal: a typo in an
 * environment variable must not take the delegation down with it.
 */
export function exhaustedPatterns(env: NodeJS.ProcessEnv = process.env): RegExp[] {
	const raw = env.PI_DELEGATE_EXHAUSTED_PATTERNS;
	// One pattern per line or semicolon: a comma is part of a quantifier
	// (`{1,3}`, `a, b`), so splitting on it cut patterns in half.
	const sources = raw?.trim() ? raw.split(/[\n;]/u).map((entry) => entry.trim()).filter(Boolean) : DEFAULT_EXHAUSTED_PATTERNS;
	const patterns: RegExp[] = [];
	for (const source of sources) {
		try {
			patterns.push(new RegExp(source, "iu"));
		} catch {
			// an unparsable pattern is not a quota notice
		}
	}
	return patterns;
}

/**
 * How far into a reply a provider notice is looked for.
 *
 * A provider that declines the work says so at the top of its reply. A child
 * that reports "fixed the insufficient_quota handling" says it in the middle of
 * a paragraph about the work, and ending a healthy run over that sentence was
 * the cost of scanning the whole message.
 */
export const QUOTA_SCAN_LIMIT = 240;

/** The pattern a tool-free assistant reply matches, when it is a quota notice. */
export function quotaNotice(text: string, patterns: readonly RegExp[], limit = QUOTA_SCAN_LIMIT): string | undefined {
	if (!text.trim()) return undefined;
	// A leading notice is the signal; the same words later are a description of
	// one. The window keeps the check from reading a whole summary.
	const window = text.slice(0, Math.max(0, limit));
	for (const pattern of patterns) {
		const match = pattern.exec(window);
		if (match) return match[0];
	}
	return undefined;
}

/** Active milliseconds a spec's deadline allows, or undefined when it has none. */
export function activeBudgetMs(deadline: number | undefined, createdAt: number): number | undefined {
	if (typeof deadline !== "number" || !Number.isFinite(deadline) || deadline <= 0) return undefined;
	return Math.max(0, deadline - createdAt);
}

/** Minutes a run really has: its own cap, or the parent's deadline if nearer. */
function budgetMinutes(spec: RunSpec): number | undefined {
	// What the child is told must match what is enforced. The deadline is an
	// absolute instant and the budget is measured in active time, so the number is
	// the planned span, not the wall clock remaining.
	const planned = activeBudgetMs(spec.deadline, spec.createdAt);
	if (planned !== undefined) {
		const minutes = Math.ceil(planned / 60_000);
		return spec.timeoutMinutes > 0 ? Math.max(1, Math.min(spec.timeoutMinutes, minutes)) : Math.max(1, minutes);
	}
	return spec.timeoutMinutes > 0 ? spec.timeoutMinutes : undefined;
}

function budgetPromptLine(spec: RunSpec): string {
	const minutes = budgetMinutes(spec);
	if (spec.maxTurns > 0 && minutes !== undefined) {
		return `- Budget: at most ${spec.maxTurns} model turns and ${minutes} minutes of active work (a suspended host does not spend it).`;
	}
	if (spec.maxTurns > 0) {
		return `- Budget: at most ${spec.maxTurns} model turns and no active-time limit (a suspended host does not spend it).`;
	}
	if (minutes !== undefined) {
		return `- Budget: unlimited model turns and ${minutes} minutes of active work (a suspended host does not spend it).`;
	}
	return "- Budget: unlimited model turns and active time; only the no-progress breakers and cancellation end the run.";
}

export function buildGoalPrompt(spec: RunSpec): string {
	const doneWhen = spec.doneWhen?.trim() || "You decide the concrete completion criteria, state them, then meet them.";
	const context = spec.context?.trim() || "(none provided; discover what you need from the repository and the environment)";
	return [
		"# Goal",
		spec.goal,
		"",
		"## Done when",
		doneWhen,
		"",
		"## Context",
		context,
		"",
		"## How this session works",
		"You are a delegated sub-agent working alone on this goal. The user is not present and cannot answer questions.",
		...(spec.exact
			? [
					// An exact child has no protocol tools: the spliced payload carries
					// the parent's tool list, which never included them. Its completion is
					// the final answer, and the parent reads it from there.
					'- Keep working until the goal is verifiably done, then end your final message with one JSON object: {"summary": string, "evidence"?: string, "result"?: <the requested structure>}.',
					'- If you cannot proceed, end your final message with {"needs": string, "summary": string} instead: there is no delegate_blocked tool in this session.',
				]
			: [
					"- Keep working until the goal is verifiably done, then call delegate_complete with summary, evidence, and any requested structured result.",
					"- Call delegate_blocked(reason, needs) when you cannot proceed without a decision, credential, or fact you cannot obtain.",
				]),
		"- Evidence means the commands you ran, the files you changed, and the checks that pass. Without evidence the delegation is only a claim.",
		"- If an automatic continuation arrives, do not restate progress: continue the work.",
		"- Keep changes scoped to the goal. Do not start unrelated work.",
		"- Do not ask questions. Either make a defensible decision and note it, or call delegate_blocked.",
		// A nested run inherits its parent's deadline, so timeoutMinutes is what
		// the parent asked for, not what this child actually has left. Telling a
		// child it has an hour when it has two minutes spends the budget on a
		// plan it cannot finish.
		budgetPromptLine(spec),
		...(spec.verify
			? [
					`- Completion is gated by: \`${spec.verify.command}\` in this directory. delegate_complete runs it before ending. If it fails, fix the cause and retry; the parent independently re-runs it after your final claim.`,
				]
			: []),
		...(spec.resultSchema
			? [
					"- delegate_complete requires a structured `result` value satisfying this JSON Schema:",
					"```json",
					JSON.stringify(spec.resultSchema),
					"```",
				]
			: []),
		"(A steering message from the parent is delivered between turns. Treat it as direction for the work, not as a new goal.)",
	].join("\n");
}

/**
 * The message that starts the next turn of the goal loop.
 *
 * Steering from the parent is prepended when the run has any: the parent is the
 * only party that knows the goal changed, and a child that keeps working on last
 * turn's instructions wastes the budget it was given.
 */
export function buildSteeringMessage(steering: readonly string[]): string {
	return [
		"# Message from the delegating agent",
		...steering.map((entry) => `- ${entry}`),
		"",
		"Treat this as direction for the work you are already doing. It does not replace the goal.",
	].join("\n");
}

export function buildContinuation(spec: RunSpec, turn: number, steering: readonly string[] = []): string {
	const doneWhen = spec.doneWhen?.trim() || "the stated completion criteria are met";
	const progress = spec.maxTurns > 0 ? `Turn ${turn} of at most ${spec.maxTurns}.` : `Turn ${turn}.`;
	return [
		...(steering.length > 0 ? [buildSteeringMessage(steering), ""] : []),
		`Continue working toward the goal. ${progress}`,
		"",
		"# Goal",
		spec.goal,
		"",
		"# Done when",
		doneWhen,
		"",
		"Rules: keep working until the goal is verifiably done, then call delegate_complete with summary, evidence, and any requested structured result. If you are blocked, call delegate_blocked(reason, needs). Do not ask questions.",
	].join("\n");
}
