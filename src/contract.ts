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
 */
export const DEFAULT_MAX_TURNS = 150;
export const MAX_MAX_TURNS = 500;
export const DEFAULT_TIMEOUT_MINUTES = 60;
export const MAX_TIMEOUT_MINUTES = 240;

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
	| "no_progress"
	| "limit"
	| "timeout"
	| "aborted"
	| "error"
	| "lost";

const TERMINAL: ReadonlySet<RunStatus> = new Set<RunStatus>([
	"complete",
	"blocked",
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

/** Statuses the parent treats as a failed delegation. */
export function isFailure(status: RunStatus): boolean {
	return status === "error" || status === "aborted" || status === "timeout" || status === "lost";
}

export type RunScope = "session" | "workspace";

export interface RunSpec {
	version: 1;
	runId: string;
	goal: string;
	doneWhen?: string;
	context?: string;
	/** Maximum model turns. A turn is one assistant response plus its tool calls. */
	maxTurns: number;
	timeoutMinutes: number;
	/** Absolute epoch milliseconds; the child enforces it on its own too. */
	deadline: number;
	/** Where the child writes its verdict. */
	resultPath: string;
	model?: string;
	modelSource: "explicit" | "inherited" | "default";
	thinking: string;
	tools?: string;
	cwd: string;
	scope: RunScope;
	sessionId: string;
	/** The child ran without ambient extensions, skills, MCP servers or context files. */
	isolated?: boolean;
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
	/** The child's session header was seen. */
	started: boolean;
	/** The child reached its idle boundary at least once. */
	settledOnce: boolean;
	sessionId?: string;
}

export function emptyProgress(): RunProgress {
	return {
		turns: 0,
		toolCalls: 0,
		toolErrors: 0,
		usage: emptyUsage(),
		lastText: "",
		started: false,
		settledOnce: false,
	};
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
		"- Keep working until the goal is verifiably done, then call delegate_complete(summary, evidence).",
		"- Evidence means the commands you ran, the files you changed, and the checks that pass. Without evidence the delegation is only a claim.",
		"- Call delegate_blocked(reason, needs) when you cannot proceed without a decision, credential, or fact you cannot obtain.",
		"- If an automatic continuation arrives, do not restate progress: continue the work.",
		"- Keep changes scoped to the goal. Do not start unrelated work.",
		"- Do not ask questions. Either make a defensible decision and note it, or call delegate_blocked.",
		`- Budget: at most ${spec.maxTurns} model turns and ${spec.timeoutMinutes} minutes.`,
	].join("\n");
}

export function buildContinuation(spec: RunSpec, turn: number): string {
	const doneWhen = spec.doneWhen?.trim() || "the stated completion criteria are met";
	return [
		`Continue working toward the goal. Turn ${turn} of at most ${spec.maxTurns}.`,
		"",
		"# Goal",
		spec.goal,
		"",
		"# Done when",
		doneWhen,
		"",
		"Rules: keep working until the goal is verifiably done, then call delegate_complete(summary, evidence). If you are blocked, call delegate_blocked(reason, needs). Do not ask questions.",
	].join("\n");
}
