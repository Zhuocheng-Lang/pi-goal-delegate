/**
 * delegate - bounded cognitive delegation with a verification contract.
 *
 * Six primitives on the same seam pi-async-shell uses:
 *
 *   delegate_start   admit a child and return a handle (about one second)
 *   delegate_list    what is running, and how each run ended
 *   delegate_await   narrow the wait for this tool call (<= 50s, never cancels)
 *   delegate_send    hand a running child one message, read at its next turn
 *   delegate_cancel  ladder + containment verdict
 *   (child side)     delegate_complete, delegate_blocked
 *
 * codemode owns orchestration: parallel starts, control flow, fan-out. This
 * extension owns the contract with the child: what goal, what evidence, what
 * budget, and how it ends. It supervises no other process.
 *
 * Layout:
 *   index.ts      tool and command registration (discovered by Pi)
 *   command.ts    /delegate for the TUI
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
 *   retention.ts  reclaim run records by age, count and bytes
 *
 * Artifacts per run: <agentDir>/delegate/<runId>/{spec,meta,state,result,outcome}.json
 *                   plus child.jsonl, control.jsonl, child.log, inbox.jsonl, owner.lock,
 *                   and changes.patch for a worktree run with changes.
 */

import { resolve } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerDelegateCommand } from "./command.ts";
import {
	attenuationRefusal,
	DEFAULT_MAX_COST_USD,
	DEFAULT_MAX_DEPTH,
	DEFAULT_MAX_TURNS,
	DEFAULT_TIMEOUT_MINUTES,
	isFailure,
	MAX_MAX_DEPTH,
	MAX_MAX_TURNS,
	MAX_TIMEOUT_MINUTES,
	SPEC_ENV,
	type RunSpec,
} from "./contract.ts";
import {
	acquireRegistry,
	discardHandoff,
	forgetRegistry,
	maxCostUsd,
	publishHandoff,
	type RegistryHost,
} from "./registry.ts";
import type { RunRegistry } from "./registry.ts";
import { formatOutcome, type RunHandle, type RunOutcome } from "./run.ts";
import { auditResultSchema } from "./result-schema.ts";
import { readJson } from "./spawn.ts";
import { gitAvailable } from "./worktree.ts";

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

const verificationSchema = Type.Object({
	command: Type.String(),
	exitCode: Type.Union([Type.Number(), Type.Null()]),
	signal: Type.Union([Type.String(), Type.Null()]),
	output: Type.String(),
	durationMs: Type.Number(),
	timedOut: Type.Boolean(),
});

const worktreeSchema = Type.Object({
	path: Type.String(),
	branch: Type.String(),
	repo: Type.String(),
	base: Type.Optional(Type.String()),
});

const integrationSchema = Type.Object({
	base: Type.Optional(Type.String()),
	head: Type.String(),
	clean: Type.Boolean(),
	status: Type.String(),
	diffStat: Type.String(),
	patchPath: Type.Optional(Type.String()),
	applyCommand: Type.Optional(Type.String()),
	checkCommand: Type.Optional(Type.String()),
	applyCheck: Type.Optional(Type.Object({ ok: Type.Boolean(), output: Type.String() })),
	error: Type.Optional(Type.String()),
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
	needs: Type.Optional(Type.String()),
	result: Type.Optional(Type.Any()),
	childVerification: Type.Optional(verificationSchema),
	resumedFrom: Type.Optional(Type.String()),
	verified: Type.Union([Type.Boolean(), Type.Literal("not-run")]),
	verification: Type.Optional(verificationSchema),
	sessionFile: Type.Optional(Type.String()),
	resumeSession: Type.Optional(Type.String()),
	model: Type.Optional(Type.String()),
	modelSource: Type.String(),
	usage: usageSchema,
	exitCode: Type.Union([Type.Number(), Type.Null()]),
	signal: Type.Union([Type.String(), Type.Null()]),
	containment: Type.String(),
	containmentVerdict: Type.Optional(Type.String()),
	leakedPids: Type.Optional(Type.Array(Type.Number())),
	logCapReached: Type.Optional(Type.Boolean()),
	settledInline: Type.Optional(Type.Boolean()),
	worktree: Type.Optional(worktreeSchema),
	integration: Type.Optional(integrationSchema),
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
		verified: "not-run",
	};
}

/** The line a cancel prints for one run: what was measured, not what was hoped. */
export function containmentLine(verdict: string | undefined, leaked: number[] | undefined): string {
	if (verdict === "gone") return "Containment: verified gone. No process from the run survived.";
	if (verdict === "leaked") {
		return `Containment: LEAKED. ${leaked?.length ?? 0} process(es) survived the fence: ${(leaked ?? []).join(", ")}`;
	}
	if (verdict === "unproven") {
		return "Containment: UNPROVEN. This platform exposes no process table, so absence could not be proven. Do not report the tree as gone.";
	}
	return "Containment: not measured (nothing was cancelled).";
}

export default function delegateExtension(pi: ExtensionAPI) {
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
			"Admit one self-contained goal into a fresh Pi child process and return a handle in about a second. The child runs asynchronously without this session's conversation history. When the child settles, a delegate-completion message wakes this session.",
		promptSnippet: "Delegate a self-contained goal to a fresh child agent without blocking the turn",
		promptGuidelines: [
			"When a goal is self-contained and needs multi-turn work in a clean context, call delegate_start. Keep one-shot questions inline.",
			"After delegate_start returns a live handle, end the turn and let the delegate-completion message resume the conversation.",
			"Pass a falsifiable doneWhen and limit context to facts the child cannot discover from the repository.",
			"Pass verify with the exact command that proves the goal: it gates child completion, and the parent independently re-runs it with the same dropped-environment policy.",
			"Pass resultSchema when a codemode orchestrator needs delegate_complete to return a validated structured result.",
			"Nested delegation is off by default. Set maxDepth (0-3) explicitly; children cannot raise depth, cost, or deadline limits.",
			"When the child needs a cheaper model or a different provider, pass model explicitly.",
			"At most PI_DELEGATE_MAX_LIVE delegations run at once (default 4). A start over the limit is refused with the live runs listed.",
		],
		parameters: Type.Object({
			goal: Type.String({ description: "One self-contained objective. The child receives only goal, doneWhen, and context." }),
			doneWhen: Type.Optional(
				Type.String({
					description: "Verifiable completion criteria: a command exits 0, a test passes, or a file exists with specific content.",
				}),
			),
			context: Type.Optional(
				Type.String({
					maxLength: 4000,
					description: "Facts the child cannot discover from the repository: prior decisions, paths, constraints, and files to leave unchanged.",
				}),
			),
			verify: Type.Optional(
				Type.String({
					description:
						"A shell command that gates delegate_complete in the child and is independently re-run by the parent. Failure returns to the child for repair; a final parent failure is unverified.",
				}),
			),
			resultSchema: Type.Optional(
				Type.Record(Type.String(), Type.Any(), {
					description: "JSON Schema that the structured `result` argument to delegate_complete must satisfy.",
				}),
			),
			maxTurns: Type.Optional(
				Type.Integer({
					minimum: 1,
					maximum: MAX_MAX_TURNS,
					description: "Maximum model turns (one assistant response plus its tool calls). Default 150.",
				}),
			),
			timeoutMinutes: Type.Optional(
				Type.Number({
					minimum: 1,
					maximum: MAX_TIMEOUT_MINUTES,
					description: "Wall-clock limit in minutes. Default 60. Enforced by both parent and child.",
				}),
			),
			maxCostUsd: Type.Optional(
				Type.Number({
					minimum: 0,
					description:
						"Cumulative spend cap in US dollars for this run, from provider usage cost. It bounds this run, not the whole delegation tree: a child may not exceed its own parent's cap. 0 disables it. Defaults to PI_DELEGATE_MAX_COST_USD.",
				}),
			),
			maxDepth: Type.Optional(
				Type.Integer({
					minimum: 0,
					maximum: MAX_MAX_DEPTH,
					description: "Maximum absolute delegation depth for this run tree. Default 0 disables nested delegation; maximum 3.",
				}),
			),
			model: Type.Optional(
				Type.String({ description: "Child model as provider/id. Defaults to the parent session model, passed explicitly with --model." }),
			),
			tools: Type.Optional(
				Type.String({
					description: "Comma-separated tool allowlist for the child, for example read,bash,edit,write. delegate_complete and delegate_blocked are always kept.",
				}),
			),
			cwd: Type.Optional(Type.String({ description: "Working directory for the child. Defaults to the session directory." })),
			scope: Type.Optional(
				Type.String({
					description: "session (default) reaps the child on session exit and survives /reload. workspace lets the child outlive Pi for re-adoption in the same directory.",
				}),
			),
			isolated: Type.Optional(
				Type.Boolean({
					description:
						"Start the child without ambient extensions, skills, MCP servers, and context files, keeping only protocol and built-in tools. Default false.",
				}),
			),
			worktree: Type.Optional(
				Type.Boolean({
					description:
						"Give the child its own git worktree and branch (delegate/<runId>), so parallel children cannot overwrite each other's files. Requires git. Default false.",
				}),
			),
			resumeFrom: Type.Optional(
				Type.String({
					description:
						"Continue a previous child instead of starting cold: a run id whose child session is reused, or a session file path. Default none.",
				}),
			),
			inlineSettleMs: Type.Optional(
				Type.Integer({
					minimum: 0,
					maximum: MAX_INLINE_SETTLE_MS,
					description: "Wait up to this many milliseconds for an immediate settle so startup failures surface inline. Default 1000. Expiry cancels nothing.",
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
			if (params.worktree && !gitAvailable()) {
				throw new Error("worktree: true needs git on PATH, and git did not run.");
			}
			if (params.resultSchema) {
				const problem = auditResultSchema(params.resultSchema);
				if (problem) throw new Error(problem);
			}
			const inheritedMaxDepth = parentSpec?.maxDepth ?? DEFAULT_MAX_DEPTH;
			const requestedMaxDepth = params.maxDepth ?? inheritedMaxDepth;
			if (!Number.isInteger(requestedMaxDepth) || requestedMaxDepth < 0 || requestedMaxDepth > MAX_MAX_DEPTH) {
				throw new Error(`maxDepth must be an integer from 0 to ${MAX_MAX_DEPTH}.`);
			}
			const spendCap = params.maxCostUsd ?? (parentSpec ? (parentSpec.maxCostUsd ?? 0) : maxCostUsd());
			// The attenuation rule lives in contract.ts, so this check and the one
			// registry.start() runs cannot drift into two different answers.
			const refusal = attenuationRefusal(
				{ depth: parentSpec?.depth, maxDepth: parentSpec?.maxDepth, maxCostUsd: parentSpec?.maxCostUsd },
				{ maxDepth: requestedMaxDepth, maxCostUsd: spendCap },
			);
			if (refusal) throw new Error(refusal);
			const cwd = params.cwd ? resolve(ctx.cwd, params.cwd) : ctx.cwd;
			const registry = registryFor(ctx);
			const maxTurns = params.maxTurns ?? DEFAULT_MAX_TURNS;
			const timeoutMinutes = params.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES;
			const handle = await registry.start({
				goal,
				doneWhen: params.doneWhen,
				context: params.context,
				verify: params.verify ? { command: params.verify } : undefined,
				maxTurns,
				timeoutMinutes,
				maxCostUsd: spendCap,
				resultSchema: params.resultSchema,
				maxDepth: requestedMaxDepth,
				model: params.model,
				tools: params.tools,
				cwd,
				scope: params.scope === "workspace" ? "workspace" : "session",
				isolated: params.isolated,
				worktree: params.worktree,
				resumeFrom: params.resumeFrom,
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
						`Budget: ${maxTurns} turns, ${timeoutMinutes} minutes${params.verify ? `, verified by \`${params.verify}\`` : ""}`,
						...(handle.resumeSession ? [`Continues session: ${handle.resumeSession}`] : []),
						"",
						"The child runs in its own process. End the turn: its completion arrives as a delegate-completion message. To wait inside one tool call, call delegate_await with waitMs up to 50000. To redirect it, call delegate_send.",
					].join("\n");
			const outcome = view(handle);
			return {
				content: [{ type: "text" as const, text }],
				structuredContent: asJson({ ...outcome, settledInline: settled }),
				details: { runId: handle.runId, status: outcome.status, turns: outcome.turns, maxTurns },
				isError: isFailure(outcome.status),
			};
		},
	});

	pi.registerTool({
		name: "delegate_list",
		label: "List Delegations",
		description:
			"List every delegation this session knows about, live or settled, with status, turns, cost, and how a completion was verified. Reading a run's state does not claim or cancel it.",
		promptSnippet: "List delegations in this session without waiting on them",
		promptGuidelines: [
			"Call delegate_list to see what is already running before starting more work, and to recover a run id without waiting.",
			"A listed run is not consumed: unlike delegate_await, listing never claims the completion message.",
		],
		parameters: Type.Object({
			includeSettled: Type.Optional(
				Type.Boolean({ description: "Include runs that already settled. Default true." }),
			),
		}),
		outputSchema: Type.Object({
			runs: Type.Array(
				Type.Object({
					runId: Type.String(),
					status: Type.String(),
					scope: Type.String(),
					turns: Type.Number(),
					maxTurns: Type.Number(),
					durationMs: Type.Number(),
					goal: Type.String(),
					verified: Type.String(),
					resumeSession: Type.Optional(Type.String()),
					worktree: Type.Optional(Type.String()),
				}),
			),
			live: Type.Number(),
			note: Type.Optional(Type.String()),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const registry = registryFor(ctx);
			const includeSettled = params.includeSettled ?? true;
			const handles = registry.list().filter((handle) => includeSettled || !handle.outcome);
			refreshStatus(ctx, registry);
			const runs = handles.map((handle) => {
				const outcome = handle.outcome;
				return {
					runId: handle.runId,
					status: outcome?.status ?? handle.status,
					scope: handle.scope,
					turns: outcome?.turns ?? handle.progress.turns,
					maxTurns: handle.maxTurns,
					durationMs: outcome?.durationMs ?? Date.now() - handle.startedAt,
					goal: handle.goal,
					verified: String(outcome?.verified ?? "not-run"),
					resumeSession: outcome?.sessionFile ?? handle.resumeSession,
					worktree: outcome?.worktree?.path,
				};
			});
			const live = registry.runningCount;
			const lines = registry.lines();
			const text =
				lines.length === 0
					? "No delegations in this session."
					: [`${live} live · ${lines.length} total`, "", ...lines].join("\n");
			return {
				content: [{ type: "text" as const, text }],
				structuredContent: asJson({ runs, live }),
				details: { live, total: lines.length },
			};
		},
	});

	pi.registerTool({
		name: "delegate_await",
		label: "Await Delegations",
		description:
			"Wait up to waitMs (max 50000) for one or more delegations to settle, or pass waitMs 0 for a point-in-time snapshot. Expiry never cancels the child. A settle reported here is claimed and will not trigger a duplicate delegate-completion message.",
		promptSnippet: "Wait briefly for delegated goals, or snapshot their state",
		promptGuidelines: [
			"Call delegate_await only when the next action in the same turn depends on the result. For multi-minute runs, end the turn instead.",
			"Pass waitMs 0 to snapshot live progress without blocking.",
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
			const anyFailure = result.outcomes.some((outcome) => isFailure(outcome.status));
			return {
				content: [{ type: "text" as const, text: lines.join("\n") }],
				structuredContent: asJson(result),
				details: { settled: result.settled, timedOutWaiting: result.timedOutWaiting },
				isError: anyFailure,
			};
		},
	});

	pi.registerTool({
		name: "delegate_send",
		label: "Send To Delegation",
		description:
			"Hand a running delegated child one message. The child reads it at its next turn start and treats it as direction for the work, not as a new goal. Delivered through the run directory, so it works across /reload and across processes.",
		promptSnippet: "Send one message to a running delegation",
		promptGuidelines: [
			"Use delegate_send to correct course on a running child instead of cancelling and starting again.",
			"A message is not a question: the child cannot answer, and it cannot be interrupted mid-turn.",
		],
		parameters: Type.Object({
			runId: Type.String({ description: "The run to message." }),
			text: Type.String({ maxLength: 8000, description: "What the child should do differently, in one or two sentences." }),
		}),
		outputSchema: Type.Object({
			ok: Type.Boolean(),
			runId: Type.String(),
			error: Type.Optional(Type.String()),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const registry = registryFor(ctx);
			const result = registry.send(params.runId, params.text);
			const text = result.ok
				? `Sent to ${params.runId}. The child reads it at its next turn start.`
				: `Could not send to ${params.runId}: ${result.error ?? "unknown error"}.`;
			return {
				content: [{ type: "text" as const, text }],
				structuredContent: asJson({ ok: result.ok, runId: params.runId, error: result.error }),
				details: { ok: result.ok },
				isError: !result.ok,
			};
		},
	});

	pi.registerTool({
		name: "delegate_cancel",
		label: "Cancel Delegations",
		description:
			"Stop running delegations with a graceful signal, a grace period, a process-tree fence, and a containment verdict. The verdict is 'gone' only when the tree was observed absent; where no process table exists it is 'unproven', never a claim.",
		promptSnippet: "Cancel delegated goals and report what was proven about the tree",
		promptGuidelines: [
			"When a delegation is no longer needed or is stuck, call delegate_cancel to terminate it.",
			"Report the containment verdict as measured: 'unproven' means the platform cannot prove absence, so do not describe the tree as gone.",
		],
		parameters: Type.Object({
			runIds: Type.Union([Type.String(), Type.Array(Type.String())], { description: "One run id, an array of run ids, or the string all." }),
			graceMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 30000, description: "Grace period between the graceful signal and the fence. Default 3000." })),
		}),
		outputSchema: Type.Object({
			containment: Type.String(),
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
				// A cancellation that leaked is a failed cancellation. Reporting it
				// as a clean tool result is the same class of bug as reporting
				// `unproven` as `gone`.
				isError: result.containment === "leaked",
			};
		},
	});

	registerDelegateCommand(pi, {
		registryFor,
		defaults: {
			maxTurns: DEFAULT_MAX_TURNS,
			timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
			maxCostUsd: parentSpec?.maxCostUsd ?? DEFAULT_MAX_COST_USD,
			maxDepth: parentSpec?.maxDepth ?? DEFAULT_MAX_DEPTH,
		},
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

/** Every pid a cancel could not prove gone, deduplicated. */
function leakedOf(outcomes: RunOutcome[]): number[] {
	const pids = new Set<number>();
	for (const outcome of outcomes) for (const pid of outcome.leakedPids ?? []) pids.add(pid);
	return [...pids];
}
