/**
 * worker.ts - the child half of a delegation.
 *
 * Loaded only inside a child Pi process that delegate_start spawned. It turns
 * that session into a bounded goal loop and writes one verdict file. It owns no
 * status file: the parent reads the child's JSON event stream for live progress,
 * and this file for the answer.
 *
 * Not discovered as an extension: Pi discovers extensions/<name>/index.ts and
 * extensions/*.ts, not extensions/<name>/worker.ts.
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	addUsage,
	buildContinuation,
	emptyUsage,
	FOREIGN_GOAL_TOOLS,
	PROTOCOL_TOOLS,
	SPEC_ENV,
	type RunSpec,
	type RunStatus,
	type Usage,
} from "./contract.ts";
import type { ChildResult } from "./run.ts";

interface Terminal {
	status: RunStatus;
	summary: string;
	evidence?: string;
}

function readSpec(): RunSpec | undefined {
	const path = process.env[SPEC_ENV];
	if (!path) return undefined;
	try {
		return JSON.parse(readFileSync(path, "utf8")) as RunSpec;
	} catch (error) {
		process.stderr.write(`[delegate worker] cannot read spec: ${String(error)}\n`);
		return undefined;
	}
}

function assistantTextOf(messages: unknown[]): string {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index] as { role?: string; content?: unknown };
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		const text = message.content
			.filter((block): block is { type: "text"; text: string } => {
				const candidate = block as { type?: string; text?: unknown };
				return candidate?.type === "text" && typeof candidate.text === "string";
			})
			.map((block) => block.text)
			.join("\n")
			.trim();
		if (text) return text;
	}
	return "";
}

function errorOf(messages: unknown[]): string | undefined {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index] as { role?: string; errorMessage?: unknown; stopReason?: unknown };
		if (message?.role !== "assistant") continue;
		if (typeof message.errorMessage === "string" && message.errorMessage) return message.errorMessage;
		if (message.stopReason === "error") return "provider error";
		return undefined;
	}
	return undefined;
}

/** A value this module is willing to compare: JSON, with cycles already cut. */
type Canonical = string | number | boolean | null | Canonical[] | { [key: string]: Canonical };

/**
 * Canonical form of a tool call's input.
 *
 * Two calls with the same content in a different key order are the same call.
 * A signature that depends on insertion order would let a loop retry the same
 * command forever by rewriting its arguments, and JSON.stringify throws on a
 * circular value that a tool managed to pass.
 */
function callSignature(toolName: unknown, input: unknown): string {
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
				// Functions, symbols, bigints: name them rather than dropping them,
				// so two different calls never collapse into one signature.
				return String(value);
		}
	};
	try {
		return `${String(toolName ?? "?")}:${JSON.stringify(walk(input ?? {}))}`;
	} catch {
		return `${String(toolName ?? "?")}:unserialisable`;
	}
}

export default function delegateWorker(pi: ExtensionAPI) {
	// A hoisted function declaration below cannot rely on the narrowing of an
	// optional binding, so the checked value is rebound to a required local.
	const loaded = readSpec();
	if (!loaded) return;
	const spec: RunSpec = loaded;

	const startedAt = Date.now();
	/** Model turns. One turn is one assistant response plus its tool calls. */
	let turns = 0;
	let toolCalls = 0;
	const usage: Usage = emptyUsage();
	let terminal: Terminal | undefined;
	let lastAssistantText = "";
	let lastError: string | undefined;
	let sessionFile: string | undefined;
	let resultWritten = false;

	let lastSignature = "";
	let repeatCount = 0;
	let toolCallsThisTurn = 0;
	let consecutiveErrors = 0;
	let noProgressTurns = 0;
	let previousTurnText = "";

	function writeResult(): void {
		if (resultWritten) return;
		resultWritten = true;
		const payload: ChildResult = {
			version: 1,
			runId: spec.runId,
			status: terminal?.status ?? "stopped",
			summary: (terminal?.summary ?? lastAssistantText).slice(-4000),
			evidence: terminal?.evidence,
			turns,
			maxTurns: spec.maxTurns,
			toolCalls,
			usage,
			sessionFile,
			startedAt,
			finishedAt: Date.now(),
			durationMs: Date.now() - startedAt,
			error: lastError,
		};
		const target = spec.resultPath;
		try {
			const temporary = `${target}.${process.pid}.tmp`;
			writeFileSync(temporary, JSON.stringify(payload, null, 2));
			renameSync(temporary, target);
		} catch (error) {
			process.stderr.write(`[delegate worker] cannot write result: ${String(error)}\n`);
		}
	}

	function finish(status: RunStatus, summary: string, evidence?: string): void {
		if (terminal) {
			writeResult();
			return;
		}
		terminal = { status, summary, evidence };
		writeResult();
	}

	function stopRun(): void {
		try {
			ctxAbort();
		} catch {
			// the recorded terminal state still ends the loop
		}
	}

	let ctxAbort: () => void = () => undefined;

	pi.registerTool({
		name: "delegate_complete",
		label: "Delegation Complete",
		description:
			"Declare the delegated goal complete. Call this only when the goal is verifiably done, and include concrete evidence: commands run, files changed, checks that pass.",
		parameters: Type.Object({
			summary: Type.String({ description: "What was achieved, in 1-3 sentences." }),
			evidence: Type.Optional(
				Type.String({ description: "Concrete proof: commands and results, files changed, tests or checks that pass." }),
			),
		}),
		async execute(_toolCallId, params) {
			finish("complete", params.summary, params.evidence);
			return {
				content: [{ type: "text" as const, text: "Goal recorded as complete. Stop working now; the parent receives your summary and evidence." }],
				details: {},
				terminate: true,
			};
		},
	});

	pi.registerTool({
		name: "delegate_blocked",
		label: "Delegation Blocked",
		description:
			"Stop and report that the goal cannot proceed without a decision, access, or information you cannot obtain yourself.",
		parameters: Type.Object({
			reason: Type.String({ description: "Why the goal cannot proceed." }),
			needs: Type.Optional(
				Type.String({ description: "What the parent agent or user must provide or decide." }),
			),
		}),
		async execute(_toolCallId, params) {
			finish("blocked", params.reason, params.needs);
			return {
				content: [{ type: "text" as const, text: "Blocked state recorded. Stop working now; the parent receives the reason." }],
				details: {},
				terminate: true,
			};
		},
	});

	pi.on("session_start", (_event, ctx) => {
		try {
			sessionFile = ctx.sessionManager.getSessionFile();
		} catch {
			sessionFile = undefined;
		}
		// Another goal extension in the same child (pi-goal, for example) registers
		// its own goal_complete/goal_blocked/goal_wait tools. Exactly one goal
		// protocol may exist in a delegated child: this worker's.
		try {
			const foreign = new Set<string>(FOREIGN_GOAL_TOOLS);
			const current = pi.getActiveTools();
			const next = [...new Set([...current.filter((name) => !foreign.has(name)), ...PROTOCOL_TOOLS])];
			pi.setActiveTools(next);
		} catch {
			// tool policy is best effort
		}
	});

	// The fence is here, before the request, not at the idle boundary. A single
	// agent run can contain hundreds of model turns, so a limit checked only at
	// agent_settled never bounds the loop it exists to bound.
	pi.on("turn_start", (_event, ctx) => {
		ctxAbort = () => ctx.abort();
		if (terminal) return;
		if (turns >= spec.maxTurns) {
			finish("limit", lastAssistantText || "Turn limit reached before the goal was complete.");
			stopRun();
			return;
		}
		turns += 1;
		// Only the per-turn counter resets here. The consecutive-error and
		// repeated-call counters survive a turn boundary on purpose: the usual way
		// a goal loop gets stuck is one identical failing call per turn, and a
		// reset at every turn_start would exempt exactly that case. They are
		// cleared where the condition is actually broken: a successful tool result
		// clears the error count, and a different call restarts the repeat count.
		toolCallsThisTurn = 0;
	});

	pi.on("message_end", (event) => {
		const message = (event as { message?: { role?: string; usage?: unknown } }).message;
		if (message?.role !== "assistant") return;
		addUsage(usage, message.usage as never);
	});

	pi.on("turn_end", (_event, ctx) => {
		ctxAbort = () => ctx.abort();
		if (terminal) return;
		if (Date.now() >= spec.deadline) {
			finish("timeout", lastAssistantText || "Time limit reached before the goal was complete.");
			stopRun();
		}
	});

	// A child that keeps failing the same way is stuck, not exploring.
	pi.on("tool_result", (event, ctx) => {
		ctxAbort = () => ctx.abort();
		consecutiveErrors = (event as { isError?: boolean }).isError === true ? consecutiveErrors + 1 : 0;
		if (consecutiveErrors < 8 || terminal) return;
		const toolName = (event as { toolName?: string }).toolName;
		finish("no_progress", `No progress: ${consecutiveErrors} consecutive tool calls failed. Last tool: ${toolName ?? "?"}.`);
		stopRun();
	});

	// A goal loop can spin inside one turn: the same read, the same failing
	// command. Block the third identical call and stop the run at the sixth.
	pi.on("tool_call", (event, ctx) => {
		ctxAbort = () => ctx.abort();
		const call = event as { toolName?: string; input?: unknown };
		const signature = callSignature(call.toolName, call.input);
		toolCalls += 1;
		toolCallsThisTurn += 1;
		if (signature === lastSignature) repeatCount += 1;
		else {
			lastSignature = signature;
			repeatCount = 1;
		}
		if (terminal) return { block: true, reason: "The delegation has already ended." };
		if (repeatCount >= 6) {
			finish("no_progress", `No progress: the child repeated the same ${call.toolName ?? "tool"} call ${repeatCount} times.`);
			stopRun();
			return { block: true, reason: "Repeated identical call. The delegation is recorded as no_progress." };
		}
		if (repeatCount >= 3) {
			return {
				block: true,
				reason: "You already ran this exact call and it returned the same result. Change approach, or call delegate_blocked(reason, needs).",
			};
		}
		return undefined;
	});

	pi.on("agent_end", (event) => {
		const messages = (event as { messages?: unknown[] }).messages ?? [];
		const text = assistantTextOf(messages);
		if (text) lastAssistantText = text;
		lastError = errorOf(messages);
	});

	pi.on("agent_settled", (event, ctx) => {
		ctxAbort = () => ctx.abort();
		if (terminal) {
			writeResult();
			return;
		}
		if ((event as { aborted?: boolean }).aborted) {
			finish("error", lastAssistantText || "The run was aborted before the goal was complete.");
			return;
		}
		if (lastError) {
			finish("error", `The child run failed: ${lastError}`);
			return;
		}
		// Two identical answers with no tool call in between are a loop, not
		// progress. The first idle turn arms the counter, so the second one ends
		// the run; a changed answer disarms it.
		const idleTurn = Boolean(lastAssistantText) && toolCallsThisTurn === 0;
		if (!idleTurn) noProgressTurns = 0;
		else noProgressTurns = lastAssistantText === previousTurnText ? noProgressTurns + 1 : 1;
		previousTurnText = lastAssistantText;
		if (noProgressTurns >= 2) {
			finish("no_progress", "No progress: two consecutive turns produced the same answer without any tool calls.");
			return;
		}
		if (turns >= spec.maxTurns) {
			finish("limit", lastAssistantText || "Turn limit reached before the goal was complete.");
			return;
		}
		if (Date.now() >= spec.deadline) {
			finish("timeout", lastAssistantText || "Time limit reached before the goal was complete.");
			return;
		}
		// One more run of the goal loop, not a new goal: the child keeps its context.
		try {
			pi.sendUserMessage(buildContinuation(spec, turns + 1), { deliverAs: "followUp" });
		} catch (error) {
			finish("error", `Could not queue the next goal turn: ${String(error)}`);
		}
	});

	pi.on("session_shutdown", () => {
		if (!terminal) {
			terminal = { status: "error", summary: lastAssistantText || "The child session ended before the goal completed." };
		}
		writeResult();
	});
}
