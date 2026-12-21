/**
 * delegate - one goal, one fresh child agent, one verified outcome.
 *
 * Four primitives on the same seam pi-async-shell uses:
 *
 *   delegate_start   run one goal in a child and return its verified outcome
 *   delegate_status  list this session's runs, or wait for named ones
 *   delegate_send    hand a running child one message, read at its next turn
 *   delegate_cancel  ladder + containment verdict
 *   (child side)     delegate_complete, delegate_blocked
 *
 * codemode owns orchestration: parallel starts, control flow, fan-out. This
 * extension owns the contract with the child: what goal, what evidence, what
 * budget, and how it ends. It supervises no other process.
 *
 * The wait is inline by default. Every recorded delegation ran longer than a
 * minute, so a bounded wait in tens of seconds could never report a result and
 * pushed callers into cross-turn polling; under pi-goal that polling was a live
 * continuation loop. `wait: false` still returns a handle in about a second for
 * a caller that has other work to do, and the detached supervisor means an
 * interrupted wait never interrupts the child.
 *
 * Layout:
 *   index.ts      tool and command registration (discovered by Pi)
 *   command.ts    /delegate for the TUI
 *   doctor.ts     the installation and health self-check
 *   registry.ts   handles, claims, coalesced completion, admission gate, /reload handoff
 *   run.ts        admission, live tail, cancellation ladder, sealed outcome
 *   spawn.ts      run directory layout, child argv, detached supervisor spawn
 *   supervisor.mjs detached owner of the child output and of state.json
 *   identity.ts   procfs identity, process-tree fence, containment verdict
 *   events.ts     the child JSON event stream: turns, usage, last text
 *   worker.ts     child-side goal loop (loaded into the child with -e)
 *   verify.ts     the parent's own check on a completion claim
 *   worktree.ts   a checkout of its own for a child that asks for one
 *   contract.ts   statuses, budgets, breakers, prompt text shared by both sides
 *   retention.ts  reclaim run records by age, count and bytes, and report the plan
 *
 * Artifacts per run: <agentDir>/delegate/<runId>/{spec,meta,state,result,outcome}.json
 *                   plus child.jsonl, control.jsonl, child.log, inbox.jsonl, owner.lock,
 *                   and changes.patch for a worktree run with changes.
 */

import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as piModules from "@earendil-works/pi-coding-agent";
import { registerDelegateCommand } from "./command.ts";
import { checkCapabilities, disabledMessage, type CapabilityReport } from "./capabilities.ts";
import { captureEnabled, registerCapture } from "./exact.ts";
import { renderForkSession, type ForkEntry, type ForkHeader } from "./fork.ts";
import {
	attenuationRefusal,
	DEFAULT_MAX_COST_USD,
	DEFAULT_MAX_DEPTH,
	DEFAULT_MAX_TURNS,
	DEFAULT_TIMEOUT_MINUTES,
	formatBudget,
	formatTurns,
	isFailure,
	MAX_MAX_DEPTH,
	MAX_MAX_TURNS,
	MAX_TIMEOUT_MINUTES,
	MAX_WAIT_MS,
	normalizeThinkingLevel,
	SPEC_ENV,
	type RunSpec,
} from "./contract.ts";
import { runDoctor, startupWarning, type DoctorReport } from "./doctor.ts";
import {
	acquireRegistry,
	discardHandoff,
	forgetRegistry,
	maxCostUsd,
	maxLive,
	publishHandoff,
	type RegistryHost,
} from "./registry.ts";
import type { RunRegistry } from "./registry.ts";
import { formatOutcome, type RunHandle, type RunOutcome } from "./run.ts";
import { scanRetention } from "./retention.ts";
import { auditResultSchema } from "./result-schema.ts";
import { delegateRoot, readJson } from "./spawn.ts";
import { gitAvailable } from "./worktree.ts";

const STATUS_KEY = "delegate";

/**
 * The knobs that are not worth the decision surface of a top-level parameter.
 *
 * They all exist, they all matter to somebody, and none of them changes the
 * answer to "should I delegate". One optional object keeps the primary call at
 * seven inputs while keeping every capability.
 */
const OPTION_KEYS = [
	"allowSharedWrite",
	"baseRef",
	"cwd",
	"expectChanges",
	"isolated",
	"maxCostUsd",
	"maxDepth",
	"maxTurns",
	"model",
	"preserveIndex",
	"request",
	"resultSchema",
	"resumeFrom",
	"scope",
	"thinking",
	"timeoutMinutes",
	"tools",
	"verifyJson",
] as const;

interface StartOptionsInput {
	allowSharedWrite?: boolean;
	baseRef?: string;
	context?: string;
	expectChanges?: boolean;
	fork?: boolean;
	preserveIndex?: boolean;
	request?: string;
	verifyJson?: boolean;
	maxTurns?: number;
	timeoutMinutes?: number;
	maxCostUsd?: number;
	maxDepth?: number;
	model?: string;
	thinking?: string;
	tools?: string;
	cwd?: string;
	scope?: string;
	isolated?: boolean;
	resumeFrom?: string;
	resultSchema?: Record<string, unknown>;
}

interface StartParameters {
	goal: string;
	doneWhen?: string;
	verify?: string;
	context?: string;
	wait?: boolean;
	worktree?: boolean;
	/** Shorthand for options.context: "fork". */
	fork?: boolean;
	options?: StartOptionsInput;
}

/**
 * The context mode a start asks for.
 *
 * `context` lives inside the option bag because the top-level `context` is the
 * note the child reads. A top-level `fork: true` is the shorthand, and the two
 * spellings mean the same thing.
 */
export function contextModeOf(options: StartOptionsInput, fork: boolean | undefined): "fresh" | "fork" | "exact" {
	const requested = options.context?.trim();
	if (requested !== undefined && requested !== "") {
		if (requested !== "fresh" && requested !== "fork" && requested !== "exact") {
			throw new Error('options.context must be "fresh", "fork", or "exact".');
		}
		return requested;
	}
	if (fork === true || options.fork === true) return "fork";
	return "fresh";
}

/**
 * A writer for the parent's effective context.
 *
 * Pi's session format is a header line and one entry per line; the child loads it
 * with `--session`. The run directory does not exist until admission, so the
 * writer is handed the directory rather than a path.
 */
function forkWriter(ctx: ExtensionContext): (runDir: string) => string | undefined {
	return (runDir: string) => {
		try {
			const header = ctx.sessionManager.getHeader?.() as ForkHeader | undefined;
			const entries = (ctx.sessionManager.getBranch?.() ?? []) as unknown as ForkEntry[];
			const path = join(runDir, "fork-session.jsonl");
			writeFileSync(path, renderForkSession(header, entries, ctx.cwd), { mode: 0o600 });
			return path;
		} catch {
			return undefined;
		}
	};
}

/**
 * Lift a known option written at the top level into `options`.
 *
 * A model that has just been told about `timeoutMinutes` will sometimes put it
 * beside `goal` rather than inside the bag. That is a near miss, not a mistake
 * worth a failed call: the declared location wins on a conflict, and everything
 * else moves. The input is never mutated, and an input with nothing to lift is
 * returned as it came in, which is the common case.
 */
export type StartArguments = Record<string, unknown>;

export function normalizeStartArguments(raw: unknown): StartArguments {
	// The boundary narrows, once: everything past this point is a plain record
	// whose known keys are read by the handler, and an argument list that is not
	// a record becomes an empty one, which fails the missing-goal check.
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const input = raw as StartArguments;
	const declared = input.options;
	const nested: Record<string, unknown> =
		declared && typeof declared === "object" && !Array.isArray(declared) ? { ...(declared as Record<string, unknown>) } : {};
	let lifted = false;
	for (const key of OPTION_KEYS) {
		const given = input[key];
		if (given === undefined) continue;
		if (nested[key] === undefined) nested[key] = given;
		lifted = true;
	}
	if (!lifted) return input;
	const copy: StartArguments = { ...input };
	for (const key of OPTION_KEYS) delete copy[key];
	copy.options = nested;
	return copy;
}

/**
 * The declared shape of one run, as a codemode caller branches on it.
 *
 * A projection, not a transcription: the outcome carries more fields than this
 * (usage, containment, the worktree integration record), and they are documented
 * in the README. Declaring all of them in three tools cost more context than the
 * whole rest of the surface.
 */
const runSchema = Type.Object({
	runId: Type.String(),
	status: Type.String(),
	verified: Type.Union([Type.Boolean(), Type.Literal("not-run")]),
	turns: Type.Number(),
	maxTurns: Type.Number(),
	settledInline: Type.Optional(Type.Boolean()),
	result: Type.Optional(Type.Any()),
	error: Type.Optional(Type.String()),
});

const listRowSchema = Type.Object({
	runId: Type.String(),
	status: Type.String(),
	verified: Type.String(),
	turns: Type.Number(),
	goal: Type.String(),
});

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/**
 * structuredContent is JSON by contract. The round trip also drops undefined
 * optional fields, which JSON cannot represent.
 */
function asJson(value: unknown): Json {
	return JSON.parse(JSON.stringify(value)) as Json;
}

function modelLabel(ctx: ExtensionContext): string | undefined {
	return ctx.model ? ctx.model.provider + "/" + ctx.model.id : undefined;
}

/**
 * The active pi-goal contract's id, when Goal mode is running.
 *
 * Under an active /goal, ending a turn without `goal_wait` starts automatic
 * continuation while the child is still working. Knowing the id lets a handle
 * that comes back name the exact call that pauses Goal mode instead of
 * describing the problem.
 */
function activeGoalId(ctx: ExtensionContext): string | undefined {
	try {
		const entries = ctx.sessionManager?.getBranch?.() ?? ctx.sessionManager?.getEntries?.() ?? [];
		for (let index = entries.length - 1; index >= 0; index -= 1) {
			const entry = entries[index] as
				| {
						type?: string;
						customType?: string;
						data?: { goal?: { id?: unknown; status?: unknown } };
						details?: { state?: unknown; goalId?: unknown };
				  }
				| undefined;
			if (!entry || typeof entry !== "object") continue;
			if (entry.type === "custom" && entry.customType === "goal-state") {
				const goal = entry.data?.goal;
				if (!goal || typeof goal !== "object") return undefined;
				return goal.status === "active" && typeof goal.id === "string" && goal.id ? goal.id : undefined;
			}
			if (entry.type === "custom_message" && entry.customType === "goal-contract") {
				return entry.details?.state === "active" && typeof entry.details.goalId === "string" && entry.details.goalId
					? entry.details.goalId
					: undefined;
			}
		}
	} catch {
		// Session projection is optional in minimal test harnesses.
	}
	return undefined;
}

/**
 * What a status-bar or title extension needs to follow delegations.
 *
 * `busy` is the question those extensions ask ("is the agent doing work it did
 * not ask for"), and `live` is the count. `costUsd` is cumulative for the
 * session, because a spend display that resets when nothing is running is a
 * spend display that is wrong most of the time.
 */
export function activitySnapshot(registry: RunRegistry): { sessionId: string; busy: boolean; live: number; costUsd: number } {
	let cost = 0;
	for (const handle of registry.list()) cost += handle.outcome?.usage.cost ?? handle.progress.usage.cost;
	return {
		sessionId: registry.sessionId,
		busy: registry.runningCount > 0,
		live: registry.liveIds().length,
		costUsd: Math.round(cost * 1e6) / 1e6,
	};
}

/** Publish one activity snapshot on the shared bus. A host without one is fine. */
function emitActivity(api: ExtensionAPI, registry: RunRegistry): void {
	try {
		const bus = (api as { events?: { emit?: (channel: string, data: unknown) => void } }).events;
		bus?.emit?.("delegate:activity", activitySnapshot(registry));
	} catch {
		// an event bus that cannot carry a status update is not a run failure
	}
}

/** A uniform shape for a run that may still be live. */
function view(handle: RunHandle): RunOutcome {
	if (handle.outcome) return handle.outcome;
	return {
		version: 1,
		runId: handle.runId,
		runDir: handle.runDir,
		goal: handle.goal,
		status: handle.status,
		turns: handle.progress.turns,
		maxTurns: handle.maxTurns,
		toolCalls: handle.progress.toolCalls,
		durationMs: Date.now() - handle.startedAt,
		summary: handle.progress.lastText,
		model: handle.model,
		modelSource: handle.model ? "explicit" : "default",
		thinking: handle.thinking,
		usage: handle.progress.usage,
		exitCode: null,
		signal: null,
		containment: "fence",
		verified: "not-run",
	};
}

/** The line a cancel prints for one run: what was measured, not what was hoped. */
export function containmentLine(verdict: string | undefined, leaked: number[] | undefined): string {
	if (verdict === "gone") return "Containment: verified gone. No process from the run survived.";
	if (verdict === "leaked") {
		return "Containment: LEAKED. " + (leaked?.length ?? 0) + " process(es) survived the fence: " + (leaked ?? []).join(", ");
	}
	if (verdict === "unproven") {
		return "Containment: UNPROVEN. This platform exposes no process table, so absence could not be proven. Do not report the tree as gone.";
	}
	return "Containment: not measured (nothing was cancelled).";
}

/** One compact row, for the listing view. */
interface RunRow {
	runId: string;
	status: string;
	verified: string;
	turns: number;
	maxTurns: number;
	durationMs: number;
	goal: string;
}

/** The listing a status call with no run ids reports. Claims nothing. */
function describeSession(registry: RunRegistry): { lines: string[]; rows: RunRow[]; total: number; live: number } {
	const total = registry.list().length;
	const live = registry.liveIds().length;
	const rows = registry.list().map(rowOf);
	const lines = registry.lines();
	if (lines.length > 0) return { lines, rows, total, live };
	const records = scanRetention({ root: delegateRoot() }).total;
	const spend = maxCostUsd();
	lines.push(
		"No delegations in this session.",
		"Run root: " + delegateRoot() + " · " + records + " record(s) on disk",
		"Limits: max live " + maxLive() + " · spend cap " + (spend > 0 ? "$" + spend : "off"),
	);
	return { lines, rows, total, live };
}

function rowOf(handle: RunHandle): RunRow {
	const outcome = handle.outcome;
	return {
		runId: handle.runId,
		status: outcome?.status ?? handle.status,
		verified: String(outcome?.verified ?? "not-run"),
		turns: outcome?.turns ?? handle.progress.turns,
		maxTurns: handle.maxTurns,
		durationMs: outcome?.durationMs ?? Date.now() - handle.startedAt,
		goal: handle.goal,
	};
}

/**
 * The run ids a status call names.
 *
 * No ids is the listing case and names nothing; `"all"` means every run that is
 * live right now, because waiting for a run that already settled is a read, not
 * a wait.
 */
function namedRuns(registry: RunRegistry, requested: string | string[] | undefined): string[] {
	if (requested === "all") return registry.liveIds();
	if (Array.isArray(requested)) return requested;
	if (requested) return [requested];
	return [];
}

/**
 * The Pi surfaces this session provides, cached for the load pass.
 *
 * The probe runs before anything is registered: a Pi upgrade that dropped an
 * execution hook used to register four tools that could not work, and the model
 * found out by calling one. A missing execution surface now registers nothing
 * and says exactly what is missing; a missing UI surface costs only the native
 * watch view.
 */
let capabilityReport: CapabilityReport | undefined;

function probeCapabilities(api: ExtensionAPI, ui?: object): CapabilityReport {
	// SAFETY: the namespace object of the package this extension is built for.
	// Only named exports are read, and a missing one is the answer being sought.
	const modules = { "@earendil-works/pi-coding-agent": piModules as unknown as Record<string, unknown> };
	return checkCapabilities({
		modules,
		api,
		ui,
		version: typeof (piModules as { VERSION?: unknown }).VERSION === "string" ? String((piModules as { VERSION: string }).VERSION) : undefined,
	});
}

/** The cached report, or a fresh probe when this process has not made one. */
export function capabilities(): CapabilityReport | undefined {
	return capabilityReport;
}

export default function delegateExtension(pi: ExtensionAPI) {
	const report = probeCapabilities(pi);
	capabilityReport = report;
	if (!report.execution) {
		// One exact message, and nothing registered: a tool that cannot work is
		// worse than no tool, because the model discovers it by calling it.
		const message = disabledMessage(report) ?? "delegate disabled: this Pi is missing an execution surface.";
		process.stderr.write(`${message}\n`);
		if (typeof (pi as { on?: unknown }).on === "function") {
			try {
				pi.on("session_start", (_event, ctx) => {
					try {
						ctx.ui?.notify?.(message, "error");
					} catch {
						// a non-interactive session has no footer to write to
					}
				});
			} catch {
				// a host that cannot register a handler has already been told on stderr
			}
		}
		return;
	}
	// A top-level session records the last payload it sent, which is what an exact
	// child splices. A child does not: its requests are already somebody's splice.
	if (!process.env[SPEC_ENV]) {
		try {
			registerCapture(pi as never, { enabled: captureEnabled() });
		} catch {
			// a host without the hook costs the exact mode, never the tools
		}
	}
	// A child may decompose only when its contract explicitly leaves depth. An
	// unreadable spec fails closed, and old records retain the original depth 0.
	const parentSpecPath = process.env[SPEC_ENV];
	const parentSpecRecord = parentSpecPath ? readJson<RunSpec>(parentSpecPath) : undefined;
	const parentSpec = parentSpecRecord?.kind === "ok" ? parentSpecRecord.value : undefined;
	if (parentSpecPath && (!parentSpec || (parentSpec.depth ?? 0) >= (parentSpec.maxDepth ?? DEFAULT_MAX_DEPTH))) return;

	// The registry belongs to the session directory. A child's cwd is a property
	// of one run, not of the registry: binding it here would let a
	// delegate_start with cwd point later adoption at another project.
	const hostFor = (ctx: ExtensionContext): RegistryHost => ({
		sessionId: ctx.sessionManager.getSessionId(),
		cwd: ctx.cwd,
		thinking: pi.getThinkingLevel(),
		parentModel: modelLabel(ctx),
		activeTools: pi.getActiveTools(),
		depth: parentSpec?.depth,
		maxDepth: parentSpec?.maxDepth,
		deadline: parentSpec?.deadline,
		maxCostUsd: parentSpec?.maxCostUsd,
		deliver: (message) => {
			pi.sendMessage(
				{
					customType: "delegate-completion",
					content: message.content,
					display: true,
					details: { runIds: message.runIds },
				},
				{ deliverAs: "steer", triggerTurn: true },
			);
		},
		refresh: (registry) => {
			try {
				ctx.ui.setStatus(STATUS_KEY, registry.statusLine());
			} catch {
				// a stale UI context after a session switch is not an error
			}
			emitActivity(pi, registry);
		},
	});

	const registryFor = (ctx: ExtensionContext) => {
		const { registry } = acquireRegistry(hostFor(ctx));
		return registry;
	};

	const refreshStatus = (ctx: ExtensionContext, registry: RunRegistry) => {
		try {
			ctx.ui.setStatus(STATUS_KEY, registry.statusLine());
		} catch {
			// status is a TUI affordance
		}
		emitActivity(pi, registry);
	};

	pi.registerTool({
		name: "delegate_start",
		label: "Delegate Goal",
		description:
			"Run one goal in a fresh child process and return its verified outcome. Use for independent workstreams, a long exploration or build loop, or mechanical work on a cheaper model. Waits inline by default; wait: false returns a handle.",
		promptSnippet: "Run a goal in a fresh child agent and get the verified outcome back",
		promptGuidelines: [
			"Delegate when a task splits into two or more independent workstreams, or when a loop would take more than about fifteen tool calls here.",
			"Fan out in one codemode script with Promise.all; raise that script's timeout_ms above the runs.",
			"Pass verify with the command that proves the goal, worktree: true for parallel edits, and model for mechanical work.",
			"wait: false returns a handle: end the turn for the delegate-completion message, or under /goal call goal_wait.",
		],
		parameters: Type.Object({
			goal: Type.String({ description: "One objective, stated so it stands without this conversation." }),
			doneWhen: Type.Optional(Type.String({ description: "A command exits 0, a test passes, a file has specific content." })),
			verify: Type.Optional(
				Type.String({
					description: "Command that gates delegate_complete in the child, then is re-run by the parent; a failed re-run makes the outcome unverified.",
				}),
			),
			context: Type.Optional(
				Type.String({ maxLength: 4000, description: "Only what the child cannot discover: decisions, paths, constraints, files to leave alone." }),
			),
			wait: Type.Optional(
				Type.Boolean({
					description: "Hold the call until the child settles (default true; capped by timeoutMinutes or 4h). false returns a live handle.",
				}),
			),
			worktree: Type.Optional(
				Type.Boolean({ description: "Give the child its own worktree and branch so parallel children cannot collide. Needs git." }),
			),
			fork: Type.Optional(Type.Boolean({ description: 'Shorthand for options.context: "fork".' })),
			options: Type.Optional(
				Type.Object({
					request: Type.Optional(Type.String({ description: "Idempotency key for a retried start." })),
					baseRef: Type.Optional(Type.String({ description: "The commit or ref a worktree starts from. Defaults to HEAD." })),
					preserveIndex: Type.Optional(Type.Boolean({ description: "Shared tree: a moved index makes it unverified." })),
					expectChanges: Type.Optional(Type.Boolean({ description: "No change at all makes it unverified." })),
					verifyJson: Type.Optional(Type.Boolean({ description: "Read verify stdout as the result." })),
					allowSharedWrite: Type.Optional(Type.Boolean({ description: "Accept a second writer in this checkout." })),
					context: Type.Optional(Type.String({ description: "Context sharing: fresh, fork, or exact." })),
					maxTurns: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_MAX_TURNS, description: "Model turns. Default unlimited." })),
					timeoutMinutes: Type.Optional(
						Type.Number({ minimum: 1, maximum: MAX_TIMEOUT_MINUTES, description: "Active-time cap and wait ceiling. Default unlimited." }),
					),
					maxCostUsd: Type.Optional(Type.Number({ minimum: 0, description: "Spend cap in USD. 0 disables." })),
					maxDepth: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_MAX_DEPTH, description: "Delegation depth; 0 disables nesting." })),
					model: Type.Optional(Type.String({ description: "Child provider/id[:thinking]. Default: session model." })),
					thinking: Type.Optional(Type.String({ description: "Child thinking: off, minimal, low, medium, high, xhigh, max." })),
					tools: Type.Optional(Type.String({ description: "Child tool allowlist, e.g. read,grep." })),
					cwd: Type.Optional(Type.String({ description: "Child working directory. Defaults to the session directory." })),
					scope: Type.Optional(Type.String({ description: "session (default) dies with Pi; workspace outlives Pi." })),
					isolated: Type.Optional(Type.Boolean({ description: "Drop ambient extensions, skills, MCP servers, and context files." })),
					resumeFrom: Type.Optional(Type.String({ description: "Continue a previous run; inherits its contract." })),
					resultSchema: Type.Optional(
						Type.Record(Type.String(), Type.Any(), { description: "JSON Schema for the structured result." }),
					),
				}),
			),
		}),
		outputSchema: runSchema,
		prepareArguments: (args: unknown) => normalizeStartArguments(args) as never,
		async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
			// SAFETY: Pi validated these arguments against the schema above, and
			// normalizeStartArguments moved a known option into its declared place.
			// The one thing the schema cannot promise is a non-empty goal, which the
			// next check does.
			const params = normalizeStartArguments(rawParams) as unknown as StartParameters;
			const options = params.options ?? {};
			const goal = params.goal?.trim();
			if (!goal) throw new Error("delegate_start needs a non-empty goal.");
			if (options.scope && options.scope !== "session" && options.scope !== "workspace") {
				throw new Error("scope must be session or workspace.");
			}
			const thinking = normalizeThinkingLevel(options.thinking);
			if (params.worktree && !gitAvailable()) {
				throw new Error("worktree: true needs git on PATH, and git did not run.");
			}
			if (options.resultSchema) {
				const problem = auditResultSchema(options.resultSchema);
				if (problem) throw new Error(problem);
			}
			const inheritedMaxDepth = parentSpec?.maxDepth ?? DEFAULT_MAX_DEPTH;
			const requestedMaxDepth = options.maxDepth ?? inheritedMaxDepth;
			if (!Number.isInteger(requestedMaxDepth) || requestedMaxDepth < 0 || requestedMaxDepth > MAX_MAX_DEPTH) {
				throw new Error("maxDepth must be an integer from 0 to " + MAX_MAX_DEPTH + ".");
			}
			const spendCap = options.maxCostUsd ?? (parentSpec ? (parentSpec.maxCostUsd ?? 0) : maxCostUsd());
			// The attenuation rule lives in contract.ts, so this check and the one
			// registry.start() runs cannot drift into two different answers.
			const refusal = attenuationRefusal(
				{ depth: parentSpec?.depth, maxDepth: parentSpec?.maxDepth, maxCostUsd: parentSpec?.maxCostUsd },
				{ maxDepth: requestedMaxDepth, maxCostUsd: spendCap },
			);
			if (refusal) throw new Error(refusal);
			const cwd = options.cwd ? resolve(ctx.cwd, options.cwd) : ctx.cwd;
			const contextMode = contextModeOf(options, params.fork);
			if (contextMode !== "fresh" && options.resumeFrom) {
				throw new Error(`context: "${contextMode}" cannot be combined with resumeFrom: a resumed session already carries its own context.`);
			}
			if (contextMode === "exact" && options.model) {
				throw new Error('context: "exact" cannot be combined with an explicit model: the captured payload fixes the model, provider, and api.');
			}
			if (contextMode === "exact" && thinking !== undefined) {
				throw new Error(
					'context: "exact" cannot be combined with an explicit thinking level: the captured payload fixes the model, provider, and thinking fields.',
				);
			}
			const registry = registryFor(ctx);
			const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
			const timeoutMinutes = options.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES;
			// One knob decides the mode, and the run's own budget decides the ceiling:
			// a call can never wait longer than the delegation it waits for. A handle
			// is a handle, so `wait: false` does not hold the call at all: a start
			// that cannot spawn has already failed synchronously by the time
			// registry.start() returns.
			const inlineSettleMs = params.wait === false ? 0 : timeoutMinutes > 0 ? Math.round(timeoutMinutes * 60_000) : MAX_WAIT_MS;
			const handle = await registry.start({
				goal,
				doneWhen: params.doneWhen,
				context: params.context,
				verify: params.verify ? { command: params.verify } : undefined,
				maxTurns,
				timeoutMinutes,
				maxCostUsd: spendCap,
				resultSchema: options.resultSchema,
				maxDepth: requestedMaxDepth,
				model: options.model,
				thinking,
				tools: options.tools,
				cwd,
				scope: options.scope === "workspace" ? "workspace" : "session",
				isolated: options.isolated,
				worktree: params.worktree,
				baseRef: options.baseRef,
				preserveIndex: options.preserveIndex,
				expectChanges: options.expectChanges,
				verifyJson: options.verifyJson,
				allowSharedWrite: options.allowSharedWrite,
				request: options.request,
				contextMode,
				writeForkSession: contextMode === "exact" || contextMode === "fork" ? forkWriter(ctx) : undefined,
				resumeFrom: options.resumeFrom,
				inlineSettleMs,
				signal,
				// `handle` is not assigned yet when the watch reports its first turn.
				// The run id comes from the callback, so this closure never reads a
				// value that start() has not returned.
				onProgress: (progress, _status, runId) => {
					const preview = progress.lastText ? " · " + progress.lastText.slice(0, 90) : "";
					onUpdate?.({
						content: [{ type: "text", text: "delegate " + formatTurns(progress.turns, maxTurns) + preview }],
						details: { runId, turns: progress.turns, maxTurns },
					});
					refreshStatus(ctx, registry);
				},
			});
			refreshStatus(ctx, registry);
			const settled = Boolean(handle.outcome);
			const goalId = settled ? undefined : activeGoalId(ctx);
			const awaitHint = 'delegate_status({ runIds: "' + handle.runId + '", waitMs: 600000 })';
			const nextStep = goalId
				? "Goal mode (" + goalId + ") is active, so ending this turn continues automatically while the child runs. Either come back with " +
					awaitHint +
					' in a script whose timeout_ms covers it, or call goal_wait({ goal_id: "' +
					goalId +
					'", reason: "Waiting for delegation ' +
					handle.runId +
					'" }) alone to pause Goal mode until the delegate-completion message wakes it.'
				: "Returning the handle. End the turn and its delegate-completion message wakes you, or call " +
					awaitHint +
					" inside a script whose timeout_ms covers it. To redirect it, delegate_send.";
			if (handle.outcome) {
				return {
					content: [{ type: "text" as const, text: formatOutcome(handle.outcome) }],
					structuredContent: asJson({ ...handle.outcome, settledInline: settled }),
					details: { runId: handle.runId, status: handle.outcome.status, turns: handle.outcome.turns, maxTurns },
					isError: isFailure(handle.outcome.status),
				};
			}
			const verifyNote = params.verify ? ", verified by " + params.verify : "";
			const text = [
				"delegate started · " + handle.runId + " · " + (handle.model ?? "default model"),
				"Goal: " + goal,
				"Budget: " + formatBudget(maxTurns, timeoutMinutes) + verifyNote,
				...(handle.resumeSession ? ["Continues session: " + handle.resumeSession] : []),
				"",
				nextStep,
			].join("\n");
			const outcome = view(handle);
			return {
				content: [{ type: "text" as const, text }],
				structuredContent: asJson({ ...outcome, settledInline: false }),
				details: { runId: handle.runId, status: outcome.status, turns: outcome.turns, maxTurns },
				isError: isFailure(outcome.status),
			};
		},
	});

	pi.registerTool({
		name: "delegate_status",
		label: "Delegations",
		description:
			"List this session's delegations, or wait for named runs to settle. Naming run ids claims the settles this call reports, so they are not announced again; no runIds lists and claims nothing.",
		promptSnippet: "List or wait for delegated runs without cancelling them",
		promptGuidelines: [
			'Pass runIds (or "all") with waitMs to collect background runs; omit runIds to list what exists and claim nothing.',
			"waitMs never cancels a run and is capped at four hours: raise the codemode script's timeout_ms above it.",
		],
		parameters: Type.Object({
			runIds: Type.Optional(
				Type.Union([Type.String(), Type.Array(Type.String())], {
					description: 'One run id, an array, or "all" for every live run. Omit to list this session.',
				}),
			),
			mode: Type.Optional(Type.String({ description: "all (default) waits for every named run; any returns at the first." })),
			waitMs: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_WAIT_MS, description: "0 is a snapshot (default). Above 0, wait up to this many ms." })),
		}),
		outputSchema: Type.Object({
			total: Type.Number(),
			live: Type.Number(),
			settled: Type.Boolean(),
			timedOutWaiting: Type.Boolean(),
			outcomes: Type.Array(runSchema),
			stillRunning: Type.Array(runSchema),
			runs: Type.Array(listRowSchema),
			unknown: Type.Array(Type.String()),
			note: Type.Optional(Type.String()),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const registry = registryFor(ctx);
			const requested = params.runIds;
			const all = requested === "all";
			const named = namedRuns(registry, requested);
			const total = registry.list().length;
			refreshStatus(ctx, registry);

			// No run ids is a listing. Reporting a settle and announcing it are one
			// event or the other, never both, so a read claims nothing.
			if (!all && named.length === 0) {
				const listing = describeSession(registry);
				const lines = [...listing.lines];
				if ((params.waitMs ?? 0) > 0) {
					lines.push('waitMs was ignored: pass runIds or "all" to wait for something.');
				}
				return {
					content: [{ type: "text" as const, text: lines.join("\n") }],
					structuredContent: asJson({
						total: listing.total,
						live: listing.live,
						settled: false,
						timedOutWaiting: false,
						outcomes: [],
						stillRunning: [],
						runs: listing.rows,
						unknown: [],
					}),
					details: { total: listing.total, live: listing.live },
				};
			}

			if (named.length === 0) {
				// "all" with nothing live: a wait that names no run is a wait that
				// returns at once, and saying so is clearer than an empty result.
				return {
					content: [{ type: "text" as const, text: "No live delegations to wait for." }],
					structuredContent: asJson({
						total,
						live: 0,
						settled: false,
						timedOutWaiting: false,
						outcomes: [],
						stillRunning: [],
						runs: [],
						unknown: [],
						note: "Nothing was live. Pass a settled run id to read its outcome.",
					}),
					details: { total, live: 0 },
				};
			}

			const result = await registry.awaitRuns({
				runIds: named,
				mode: params.mode === "any" ? "any" : "all",
				waitMs: params.waitMs ?? 0,
				signal,
				claim: true,
			});
			const lines = result.outcomes.map((outcome) => formatOutcome(outcome));
			if (result.stillRunning.length > 0) {
				lines.push("", "Still running:");
				for (const outcome of result.stillRunning) {
					lines.push("  " + outcome.runId + " · " + outcome.status + " · " + outcome.turns + " turns");
				}
			}
			if (result.unknown.length > 0) lines.push("", "Unknown runs: " + result.unknown.join(", "));
			if (result.note) lines.push("", result.note);
			if (lines.length === 0) lines.push("No delegation matched those run ids.");
			const anyFailure = result.outcomes.some((outcome) => isFailure(outcome.status));
			return {
				content: [{ type: "text" as const, text: lines.join("\n") }],
				structuredContent: asJson({
					total,
					live: registry.liveIds().length,
					settled: result.settled,
					timedOutWaiting: result.timedOutWaiting,
					outcomes: result.outcomes,
					stillRunning: result.stillRunning,
					runs: [],
					unknown: result.unknown,
					note: result.note,
				}),
				details: { settled: result.settled, timedOutWaiting: result.timedOutWaiting },
				isError: anyFailure,
			};
		},
	});

	pi.registerTool({
		name: "delegate_send",
		label: "Send To Delegation",
		description:
			"Hand a running delegated child one message. It reads it at its next turn start as direction for the existing work, not as a new goal. Works across /reload and processes.",
		promptSnippet: "Send one message to a running delegation",
		promptGuidelines: [
			"Use delegate_send to correct course on a running child instead of cancelling and starting again.",
			"A message is not a question: the child cannot answer it, and it cannot be interrupted mid-turn.",
		],
		parameters: Type.Object({
			runId: Type.String({ description: "The run to message." }),
			text: Type.String({ maxLength: 8000, description: "What the child should do differently, in one or two sentences." }),
			request: Type.Optional(
				Type.String({
					description: "Idempotency key: a retry with the same key and text is one message, not two.",
				}),
			),
			ackMs: Type.Optional(
				Type.Integer({ minimum: 0, maximum: 3000, description: "Wait for the child's receipt. Default 500; 0 returns at once." }),
			),
		}),
		outputSchema: Type.Object({
			ok: Type.Boolean(),
			runId: Type.String(),
			delivery: Type.Optional(Type.String()),
			seq: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
			error: Type.Optional(Type.String()),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const registry = registryFor(ctx);
			const result = await registry.send(params.runId, params.text, { request: params.request, ackMs: params.ackMs });
			const delivery = result.delivery;
			const text = !result.ok
				? "Could not send to " + params.runId + ": " + (result.error ?? "unknown error") + "."
				: delivery === "delivered"
					? "Delivered to " + params.runId + ": the child has already queued it (inbox line " + result.seq + ")."
					: delivery === "queued"
						? "Queued for " + params.runId + " as inbox line " + result.seq + ". The child reads it at its next turn start."
						: "Not delivered to " + params.runId + ": the run had already ended, so nothing was written.";
			return {
				content: [{ type: "text" as const, text }],
				structuredContent: asJson({
					ok: result.ok,
					runId: params.runId,
					delivery: result.delivery,
					seq: result.seq ?? null,
					error: result.error,
				}),
				details: { ok: result.ok, delivery },
				isError: !result.ok,
			};
		},
	});

	pi.registerTool({
		name: "delegate_cancel",
		label: "Cancel Delegations",
		description:
			"Stop running delegations with a graceful signal, a grace period, a process-tree fence, and a containment verdict. 'gone' means the tree was observed absent; without a process table the verdict is 'unproven'.",
		promptSnippet: "Cancel delegated runs and report what was proven about the tree",
		promptGuidelines: [
			"When a delegation is no longer needed or is stuck, cancel it instead of waiting out its budget.",
			"Report containment as measured: 'unproven' means absence could not be proven, so never describe that tree as gone.",
		],
		parameters: Type.Object({
			runIds: Type.Union([Type.String(), Type.Array(Type.String())], { description: 'One run id, an array of run ids, or "all" for every live run.' }),
			graceMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 30000, description: "Grace period between the graceful signal and the fence. Default 3000." })),
		}),
		outputSchema: Type.Object({
			containment: Type.String(),
			outcomes: Type.Array(runSchema),
			unknown: Type.Array(Type.String()),
			note: Type.Optional(Type.String()),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const registry = registryFor(ctx);
			const requested = Array.isArray(params.runIds) ? params.runIds : [params.runIds];
			const all = requested.length === 1 && requested[0] === "all";
			const runIds = all ? registry.liveIds() : requested;
			if (runIds.length === 0) {
				return {
					content: [{ type: "text" as const, text: "No running delegations to cancel." }],
					structuredContent: asJson({ containment: "not-run", outcomes: [], unknown: [] }),
					details: {},
				};
			}
			const result = await registry.cancelRuns({ runIds, graceMs: params.graceMs });
			refreshStatus(ctx, registry);
			const lines = result.outcomes.map((outcome) => formatOutcome(outcome));
			lines.push("", containmentLine(result.containment, leakedOf(result.outcomes)));
			if (result.note) lines.push(result.note);
			return {
				content: [{ type: "text" as const, text: lines.join("\n") }],
				structuredContent: asJson(result),
				details: { containment: result.containment },
				// A cancellation that leaked is a failed cancellation. Reporting it as a
				// clean tool result is the same class of bug as reporting unproven as gone.
				isError: result.containment === "leaked",
			};
		},
	});

	registerDelegateCommand(pi, {
		registryFor,
		// The native watch view costs the overlay only: a Pi without these
		// components still has /delegate inspect, as formatted text.
		uiAvailable: () => capabilityReport?.ui !== false,
		watchComponents: () => ({
			AssistantMessageComponent: (piModules as Record<string, unknown>).AssistantMessageComponent as never,
			ToolExecutionComponent: (piModules as Record<string, unknown>).ToolExecutionComponent as never,
			getMarkdownTheme: (piModules as Record<string, unknown>).getMarkdownTheme as never,
		}),
		defaults: {
			maxTurns: DEFAULT_MAX_TURNS,
			timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
			maxCostUsd: parentSpec?.maxCostUsd ?? DEFAULT_MAX_COST_USD,
			maxDepth: parentSpec?.maxDepth ?? DEFAULT_MAX_DEPTH,
		},
		doctor: (ctx): DoctorReport =>
			runDoctor({
				registry: registryFor(ctx),
				sessionId: ctx.sessionManager.getSessionId(),
				cwd: ctx.cwd,
				isChild: Boolean(parentSpecPath),
			}),
	});

	pi.on("session_start", async (event, ctx) => {
		const registry = registryFor(ctx);
		refreshStatus(ctx, registry);
		if (event.reason === "reload") return;
		// A delegated child shares the record root with its parent, and its own
		// session is a short-lived one. Adopting here claimed a workspace run the
		// real session was supposed to report, and consumed its verdict inside a
		// child that exits minutes later; pruning deleted records no child owns.
		// Both belong to the session that owns the machine, not to a child.
		if (parentSpec) return;
		// The one installation failure worth announcing: an unwritable record root
		// used to surface days later as a start that failed for an unrelated reason.
		const warning = startupWarning();
		if (warning) {
			try {
				ctx.ui.notify(warning, "warning");
			} catch {
				// a non-interactive session has no footer to write to
			}
		}
		const adopted = await registry.adoptExisting();
		if (adopted.length > 0) {
			try {
				ctx.ui.notify("delegate: re-adopted " + adopted.length + " workspace run(s)", "info");
			} catch {
				// a non-interactive session has no footer to write to
			}
			refreshStatus(ctx, registry);
		}
		// Reclaim disk from records nobody will read again. Best effort: retention
		// is a chore, and a record that cannot be removed is not a run failure.
		try {
			registry.pruneRecords();
		} catch {
			// the next session tries again
		}
	});

	pi.on("session_shutdown", async (event, ctx) => {
		// The registry of the session that is shutting down, not of whichever
		// session happened to activate last: reaping another session's children
		// on the way out is the same contamination in a different direction.
		const registry = registryFor(ctx);
		if (event.reason === "reload") {
			// The extensions reload; the children do not. Hand the live runs to the
			// next activation, and let the slot expire into cancellation when nobody
			// claims it.
			publishHandoff(registry, ctx.cwd);
			return;
		}
		discardHandoff(registry.sessionId, ctx.cwd);
		await registry.cancelSessionRuns();
		// One last snapshot with nothing live: a status bar that only hears about
		// starts would show a busy session after the last child settled.
		emitActivity(pi, registry);
		forgetRegistry(registry.sessionId);
	});
}

/** Every pid a cancel could not prove gone, deduplicated. */
function leakedOf(outcomes: RunOutcome[]): number[] {
	const pids = new Set<number>();
	for (const outcome of outcomes) for (const pid of outcome.leakedPids ?? []) pids.add(pid);
	return [...pids];
}
