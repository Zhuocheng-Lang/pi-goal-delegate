/**
 * delegate - bounded cognitive delegation with a verification contract.
 *
 * Three primitives on the same seam pi-async-shell uses:
 *
 *   delegate_start   admit a child and return a handle (about one second)
 *   delegate_await   narrow the wait for this tool call (<= 50s, never cancels)
 *   delegate_cancel  ladder + verified absence of the process tree
 *
 * codemode owns orchestration: parallel starts, control flow, fan-out. This
 * extension owns the contract with the child: what goal, what evidence, what
 * budget, and how it ends. It supervises no other process.
 *
 * Layout:
 *   index.ts      tool and command registration (discovered by Pi)
 *   command.ts    /delegate for the TUI
 *   registry.ts   handles, claims, coalesced completion, /reload handoff
 *   run.ts        admission, live tail, cancellation ladder, sealed outcome
 *   spawn.ts      run directory layout, child argv, detached supervisor spawn
 *   supervisor.mjs detached owner of the child output and exit record
 *   identity.ts   procfs identity, process-tree fence, verified absence
 *   events.ts     the child JSON event stream: turns, usage, last text
 *   worker.ts     child-side goal loop (loaded into the child with -e)
 *   contract.ts   statuses, usage shape, prompt text shared by both sides
 *
 * Artifacts per run: <agentDir>/delegate/<runId>/{spec,argv,meta,pid,result,outcome,exit}.json
 *                   plus child.jsonl and child.log.
 */

import { resolve } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerDelegateCommand } from "./command.ts";
import {
	DEFAULT_MAX_TURNS,
	DEFAULT_TIMEOUT_MINUTES,
	MAX_MAX_TURNS,
	MAX_TIMEOUT_MINUTES,
	SPEC_ENV,
	type RunStatus,
} from "./contract.ts";
import {
	acquireRegistry,
	discardHandoff,
	forgetRegistry,
	publishHandoff,
	type RegistryHost,
} from "./registry.ts";
import type { RunRegistry } from "./registry.ts";
import { formatOutcome, type RunHandle, type RunOutcome } from "./run.ts";

const STATUS_KEY = "delegate";
const DEFAULT_INLINE_SETTLE_MS = 1000;
const MAX_INLINE_SETTLE_MS = 10_000;

const usageSchema = Type.Object({
	input: Type.Number(),
	output: Type.Number(),
	cacheRead: Type.Number(),
	cacheWrite: Type.Number(),
	totalTokens: Type.Number(),
	cost: Type.Number(),
});

const outcomeSchema = Type.Object({
	runId: Type.String(),
	runDir: Type.String(),
	goal: Type.String(),
	status: Type.String(),
	turns: Type.Number(),
	maxTurns: Type.Number(),
	toolCalls: Type.Number(),
	durationMs: Type.Number(),
	summary: Type.String(),
	evidence: Type.Optional(Type.String()),
	sessionFile: Type.Optional(Type.String()),
	model: Type.Optional(Type.String()),
	modelSource: Type.String(),
	usage: usageSchema,
	exitCode: Type.Union([Type.Number(), Type.Null()]),
	signal: Type.Union([Type.String(), Type.Null()]),
	containment: Type.String(),
	leakedPids: Type.Optional(Type.Array(Type.Number())),
	logCapReached: Type.Optional(Type.Boolean()),
	settledInline: Type.Optional(Type.Boolean()),
	error: Type.Optional(Type.String()),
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
	return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
}

function isFailureStatus(status: RunStatus): boolean {
	return status === "error" || status === "aborted" || status === "timeout" || status === "lost";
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
		usage: handle.progress.usage,
		exitCode: null,
		signal: null,
		containment: "fence",
	};
}

export default function delegateExtension(pi: ExtensionAPI) {
	// The child process loads this file through extension discovery. In child
	// mode the worker owns the session, so the parent tools stay unregistered:
	// delegation depth is one.
	if (process.env[SPEC_ENV]) return;

	// The registry belongs to the session directory. A child's cwd is a property
	// of one run, not of the registry: binding it here would let a
	// delegate_start with cwd point later adoption at another project.
	const hostFor = (ctx: ExtensionContext): RegistryHost => ({
		sessionId: ctx.sessionManager.getSessionId(),
		cwd: ctx.cwd,
		thinking: pi.getThinkingLevel(),
		parentModel: modelLabel(ctx),
		activeTools: pi.getActiveTools(),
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
	};

	pi.registerTool({
		name: "delegate_start",
		label: "Delegate Goal",
		description:
			"Delegate one self-contained goal to a fresh Pi child process and return a handle in about a second. The child works in its own agent loop, keeps going after this call returns, and its completion wakes this session as a message. The child receives the goal, the done criteria, and a short context note: no conversation history, no plan, no file dump. Use codemode to start several delegations in parallel. Use delegate_await only when the next step in this same turn needs the result; a delegation usually takes minutes.",
		promptSnippet: "Delegate a self-contained goal to a fresh child agent without blocking the turn",
		promptGuidelines: [
			"Use delegate_start when a goal is self-contained and worth many turns of independent work in a clean context. A one-shot question belongs inline.",
			"delegate_start returns a handle immediately; do not follow it with a long wait. End the turn and let the delegate-completion message resume the conversation.",
			"Give delegate_start a goal plus doneWhen, not a conversation summary. Keep context to the few facts the child cannot discover itself.",
			"Use delegate_await only when the next action in the same turn depends on the result: waitMs is capped at 50 seconds and a delegation usually needs minutes.",
			"Use delegate_cancel to stop a delegation. It waits until the whole process tree is verified gone, so a heavy grandchild cannot leak.",
			"Pass model to delegate_start when the child should run cheaper or on a different provider; without it the child runs the parent session model.",
		],
		parameters: Type.Object({
			goal: Type.String({ description: "The objective, stated as one self-contained goal. The child sees only this, doneWhen, and context." }),
			doneWhen: Type.Optional(
				Type.String({
					description: "Explicit completion criteria. Prefer verifiable conditions: a command exits 0, a test passes, a file exists with specific content.",
				}),
			),
			context: Type.Optional(
				Type.String({
					maxLength: 4000,
					description: "Only the facts the child cannot discover itself: decisions already made, paths, constraints, what not to touch. Keep it short.",
				}),
			),
			maxTurns: Type.Optional(
				Type.Integer({
					minimum: 1,
					maximum: MAX_MAX_TURNS,
					description: "Maximum model turns for the child. One turn is one assistant response plus its tool calls. Default 150; the measured median of real delegations is 110.",
				}),
			),
			timeoutMinutes: Type.Optional(
				Type.Number({
					minimum: 1,
					maximum: MAX_TIMEOUT_MINUTES,
					description: "Wall-clock limit for the whole delegation. Default 60. The child enforces it even if this process dies.",
				}),
			),
			model: Type.Optional(
				Type.String({ description: "Child model as provider/id. Defaults to the parent session model, passed explicitly with --model." }),
			),
			tools: Type.Optional(
				Type.String({
					description: "Optional comma-separated tool allowlist for the child, for example read,bash,edit,write. delegate_complete and delegate_blocked are always kept.",
				}),
			),
			cwd: Type.Optional(Type.String({ description: "Working directory for the child. Defaults to the session directory." })),
			scope: Type.Optional(
				Type.String({
					description: "session (default) reaps the child when this session quits and survives /reload. workspace lets the child outlive Pi and be re-adopted by a later Pi process.",
				}),
			),
			isolated: Type.Optional(
				Type.Boolean({
					description:
						"Start the child without ambient extensions, skills, MCP servers, and context files, keeping only the delegation protocol tools and the built-in tools. Default false: the child inherits the parent environment.",
				}),
			),
			inlineSettleMs: Type.Optional(
				Type.Integer({
					minimum: 0,
					maximum: MAX_INLINE_SETTLE_MS,
					description: "Hold this call open up to this many milliseconds for an immediate settle, so a broken start fails here instead of in a background run. Default 1000. Expiry cancels nothing.",
				}),
			),
		}),
		outputSchema: outcomeSchema,
		async execute(_toolCallId, params, _signal, onUpdate, ctx) {
			const goal = params.goal?.trim();
			if (!goal) throw new Error("delegate_start needs a non-empty goal.");
			if (params.scope && params.scope !== "session" && params.scope !== "workspace") {
				throw new Error("scope must be session or workspace.");
			}
			const cwd = params.cwd ? resolve(ctx.cwd, params.cwd) : ctx.cwd;
			const registry = registryFor(ctx);
			const maxTurns = params.maxTurns ?? DEFAULT_MAX_TURNS;
			const timeoutMinutes = params.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES;
			const handle = await registry.start({
				goal,
				doneWhen: params.doneWhen,
				context: params.context,
				maxTurns,
				timeoutMinutes,
				model: params.model,
				tools: params.tools,
				cwd,
				scope: params.scope === "workspace" ? "workspace" : "session",
				isolated: params.isolated,
				inlineSettleMs: params.inlineSettleMs ?? DEFAULT_INLINE_SETTLE_MS,
				onProgress: (progress) => {
					const preview = progress.lastText ? ` · ${progress.lastText.slice(0, 90)}` : "";
					onUpdate?.({
						content: [{ type: "text", text: `delegate ${progress.turns}/${maxTurns} turns${preview}` }],
						details: { runId: handle.runId, turns: progress.turns, maxTurns },
					});
					refreshStatus(ctx, registry);
				},
			});
			refreshStatus(ctx, registry);
			const settled = Boolean(handle.outcome);
			const text = handle.outcome
				? formatOutcome(handle.outcome)
				: [
						`delegate started · ${handle.runId} · ${handle.model ?? "default model"}`,
						`Goal: ${goal}`,
						`Budget: ${maxTurns} turns, ${timeoutMinutes} minutes`,
						"",
						"The child runs in its own process. End the turn: its completion arrives as a delegate-completion message. To wait inside one tool call, call delegate_await with waitMs up to 50000.",
					].join("\n");
			const outcome = view(handle);
			return {
				content: [{ type: "text" as const, text }],
				structuredContent: asJson({ ...outcome, settledInline: settled }),
				details: { runId: handle.runId, status: outcome.status, turns: outcome.turns, maxTurns },
				isError: isFailureStatus(outcome.status),
			};
		},
	});

	pi.registerTool({
		name: "delegate_await",
		label: "Await Delegations",
		description:
			"Wait up to waitMs for one or more delegations to settle, then report their outcomes. This is the short form: it blocks this tool call and never cancels the work. waitMs is capped at 50000 to fit the codemode budget; a delegation usually needs minutes, so end the turn and let the completion message resume the conversation instead. waitMs 0 is a snapshot. A settle this call reports is not announced again.",
		promptSnippet: "Wait briefly for delegated goals, or snapshot their state",
		promptGuidelines: [
			"Use delegate_await only when the next action in this same turn depends on the result, and keep waitMs under 50 seconds.",
			"Use delegate_await with waitMs 0 to snapshot a delegation instead of guessing its progress.",
		],
		parameters: Type.Object({
			runIds: Type.Union([Type.String(), Type.Array(Type.String())], { description: "One run id or an array of run ids." }),
			mode: Type.Optional(Type.String({ description: "all (default) waits for every run, any returns when one settles." })),
			waitMs: Type.Optional(
				Type.Integer({
					minimum: 0,
					maximum: 50000,
					description: "Bounded wait in milliseconds. Default 30000. Expiry cancels nothing.",
				}),
			),
		}),
		outputSchema: Type.Object({
			settled: Type.Boolean(),
			timedOutWaiting: Type.Boolean(),
			outcomes: Type.Array(outcomeSchema),
			stillRunning: Type.Array(outcomeSchema),
			unknown: Type.Array(Type.String()),
			note: Type.Optional(Type.String()),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const registry = registryFor(ctx);
			const runIds = Array.isArray(params.runIds) ? params.runIds : [params.runIds];
			const mode = params.mode === "any" ? "any" : "all";
			const result = await registry.awaitRuns({ runIds, mode, waitMs: params.waitMs, signal });
			refreshStatus(ctx, registry);
			const lines = result.outcomes.map((outcome) => formatOutcome(outcome));
			if (result.stillRunning.length > 0) {
				lines.push("", "Still running:");
				for (const outcome of result.stillRunning) {
					lines.push(`  ${outcome.runId} · ${outcome.status} · ${outcome.turns} turns`);
				}
			}
			if (result.unknown.length > 0) lines.push("", `Unknown runs: ${result.unknown.join(", ")}`);
			if (result.note) lines.push("", result.note);
			if (lines.length === 0) lines.push("No delegation matched those run ids.");
			return {
				content: [{ type: "text" as const, text: lines.join("\n") }],
				structuredContent: asJson(result),
				details: { settled: result.settled, timedOutWaiting: result.timedOutWaiting },
			};
		},
	});

	pi.registerTool({
		name: "delegate_cancel",
		label: "Cancel Delegations",
		description:
			"Stop running delegations. Cancellation is a ladder: a graceful signal, a grace period, then a process-tree fence, then a check that the tree is actually gone. It reports leaked child pids instead of claiming a clean stop. Cancelling the wait and cancelling the work are different operations: delegate_await never cancels.",
		promptSnippet: "Cancel delegated goals and verify the process tree is gone",
		promptGuidelines: [
			"Use delegate_cancel when a delegation is no longer wanted or is stuck; a timeout already cancels on its own.",
		],
		parameters: Type.Object({
			runIds: Type.Union([Type.String(), Type.Array(Type.String())], { description: "One run id, an array of run ids, or the string all." }),
			graceMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 30000, description: "Grace period between the graceful signal and the fence. Default 3000." })),
		}),
		outputSchema: Type.Object({
			verifiedGone: Type.Boolean(),
			outcomes: Type.Array(outcomeSchema),
			unknown: Type.Array(Type.String()),
			note: Type.Optional(Type.String()),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const registry = registryFor(ctx);
			const requested = Array.isArray(params.runIds) ? params.runIds : [params.runIds];
			const all = requested.length === 1 && requested[0] === "all";
			const runIds = all
				? registry.list().filter((handle) => !handle.outcome).map((handle) => handle.runId)
				: requested;
			if (runIds.length === 0) {
				return {
					content: [{ type: "text" as const, text: "No running delegations to cancel." }],
					structuredContent: asJson({ verifiedGone: true, outcomes: [], unknown: [] }),
					details: {},
				};
			}
			const result = await registry.cancelRuns({ runIds, graceMs: params.graceMs });
			refreshStatus(ctx, registry);
			const lines = result.outcomes.map((outcome) => formatOutcome(outcome));
			lines.push("", result.verifiedGone ? "Process tree verified gone." : "WARNING: some descendants survived the fence.");
			if (result.note) lines.push(result.note);
			return {
				content: [{ type: "text" as const, text: lines.join("\n") }],
				structuredContent: asJson(result),
				details: { verifiedGone: result.verifiedGone },
			};
		},
	});

	registerDelegateCommand(pi, {
		registryFor,
		defaults: { maxTurns: DEFAULT_MAX_TURNS, timeoutMinutes: DEFAULT_TIMEOUT_MINUTES },
	});

	pi.on("session_start", async (event, ctx) => {
		const registry = registryFor(ctx);
		refreshStatus(ctx, registry);
		if (event.reason === "reload") return;
		const adopted = await registry.adoptExisting();
		if (adopted.length > 0) {
			try {
				ctx.ui.notify(`delegate: re-adopted ${adopted.length} workspace run(s)`, "info");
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
		forgetRegistry(registry.sessionId);
	});
}
