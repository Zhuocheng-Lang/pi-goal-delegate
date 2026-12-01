/**
 * worker.ts - the child half of a delegation.
 *
 * Loaded only inside a child Pi process that delegate_start spawned. It turns
 * that session into a bounded goal loop and writes one verdict file. It owns no
 * status file: the parent reads the child's JSON event stream for live progress,
 * and this file for the answer.
 *
 * Two channels exist between the parent and the child, and neither is a pipe:
 * the spec on disk is the goal, and the run's inbox file is the parent's only
 * way to say something after the run started.
 *
 * Not discovered as an extension: Pi discovers extensions/<name>/index.ts and
 * extensions/*.ts, not extensions/<name>/worker.ts.
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	addUsage,
	budgetStatus,
	budgetSummary,
	buildContinuation,
	buildSteeringMessage,
	canonicalCallSignature,
	childBudgetVerdict,
	DEFAULT_VERIFY_TIMEOUT_MS,
	emptyBreaker,
	emptyUsage,
	FOREIGN_GOAL_TOOLS,
	MAX_STRUCTURED_RESULT_CHARS,
	noteIdleTurn,
	noteToolCall,
	noteToolResult,
	PROTOCOL_TOOLS,
	RECORD_VERSION,
	SPEC_ENV,
	type BreakerState,
	type BudgetLimits,
	type JsonValue,
	type RunSpec,
	type RunStatus,
	type Usage,
	type VerificationRecord,
} from "./contract.ts";
import { describeSchemaErrors } from "./result-schema.ts";
import type { ChildResult } from "./run.ts";
import { runVerification } from "./verify.ts";

/** One tool-shaped refusal: the child sees why, and the run keeps going. */
function toolError(text: string): { content: Array<{ type: "text"; text: string }>; details: Record<string, never>; isError: true } {
	return { content: [{ type: "text", text }], details: {}, isError: true };
}

interface Terminal {
	status: RunStatus;
	summary: string;
	evidence?: string;
	/** What the parent must provide. Only a blocked verdict carries one. */
	needs?: string;
	result?: JsonValue;
	childVerification?: VerificationRecord;
}

/** One steering message the parent wrote into this run's inbox. */
interface InboxMessage {
	text?: unknown;
	at?: unknown;
}

function readSpec(): RunSpec | undefined {
	const path = process.env[SPEC_ENV];
	if (!path) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown };
		// A spec this worker does not implement is refused rather than guessed at:
		// the budget fields are the difference between bounded and unbounded work.
		if (typeof parsed === "object" && parsed !== null && parsed.version !== undefined && parsed.version !== RECORD_VERSION) {
			process.stderr.write(`[delegate worker] unsupported spec version: ${String(parsed.version)}\n`);
			return undefined;
		}
		return parsed as RunSpec;
	} catch (error) {
		process.stderr.write(`[delegate worker] cannot read spec: ${String(error)}\n`);
		return undefined;
	}
}

/**
 * Read the messages the parent has written into this run's inbox.
 *
 * There is no pipe from the parent to the child, and after a /reload there is no
 * live parent process at all. A file the parent appends to is the one channel
 * that survives both; a consumed-line counter makes it an incremental read
 * rather than a re-read.
 */
function readInbox(path: string | undefined, consumed: { count: number }): string[] {
	if (!path) return [];
	let lines: string[];
	try {
		lines = readFileSync(path, "utf8").split("\n");
	} catch {
		return [];
	}
	const complete = lines.filter((line) => line.trim());
	const fresh = complete.slice(consumed.count);
	consumed.count = complete.length;
	const messages: string[] = [];
	for (const line of fresh) {
		try {
			const parsed = JSON.parse(line) as InboxMessage;
			if (typeof parsed.text === "string" && parsed.text.trim()) messages.push(parsed.text.trim());
		} catch {
			// a torn line is a lost message, not a failed run
		}
	}
	return messages;
}

function assistantTextOf(messages: unknown[]): string {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index] as { role?: string; content?: unknown };
		if (message?.role !== "assistant") continue;
		// The text arrives as one string or as content blocks. Reading only the
		// block form left lastAssistantText empty for a host that sends a string,
		// which silently disabled the idle-answer breaker on those runs.
		if (typeof message.content === "string") {
			const text = message.content.trim();
			if (text) return text;
			continue;
		}
		if (!Array.isArray(message.content)) continue;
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

	/**
	 * The circuit breakers. They live in contract.ts because the parent reads the
	 * same rules from the child's event stream, and two copies of a threshold is
	 * two answers to "was this run stuck".
	 */
	const breaker: BreakerState = emptyBreaker();
	let toolCallsThisTurn = 0;

	/** Steering messages the parent wrote, and how many lines were already read. */
	const inboxPath = spec.inboxPath;
	const inboxSeen = { count: 0 };

	const limits = (): BudgetLimits => ({
		maxTurns: spec.maxTurns,
		deadline: spec.deadline,
		maxCostUsd: spec.maxCostUsd ?? 0,
	});
	const observed = () => ({ turns, cost: usage.cost, now: Date.now() });
	const budgetText = (verdict: "limit" | "timeout" | "cost") => budgetSummary(verdict, limits(), observed());

	function writeResult(): void {
		if (resultWritten) return;
		resultWritten = true;
		const payload: ChildResult = {
			version: 1,
			runId: spec.runId,
			status: terminal?.status ?? "stopped",
			summary: (terminal?.summary ?? lastAssistantText).slice(-4000),
			evidence: terminal?.evidence,
			needs: terminal?.needs,
			result: terminal?.result,
			childVerification: terminal?.childVerification,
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

	function finish(
		status: RunStatus,
		summary: string,
		extra?: { evidence?: string; needs?: string; result?: JsonValue; childVerification?: VerificationRecord },
	): void {
		if (terminal) {
			writeResult();
			return;
		}
		terminal = {
			status,
			summary,
			evidence: extra?.evidence,
			needs: extra?.needs,
			result: extra?.result,
			childVerification: extra?.childVerification,
		};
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
			"Declare the delegated goal complete. Include concrete evidence and the requested structured result. Any configured verification command gates this call: on failure, repair the work and retry.",
		parameters: Type.Object({
			summary: Type.String({ description: "What was achieved, in 1-3 sentences." }),
			evidence: Type.Optional(
				Type.String({ description: "Concrete proof: commands and results, files changed, tests or checks that pass." }),
			),
			result: Type.Optional(Type.Any({ description: "Structured JSON result for the parent or a codemode orchestrator." })),
		}),
		async execute(_toolCallId, params, signal) {
			let structured: JsonValue | undefined;
			if (params.result !== undefined) {
				try {
					const serialized = JSON.stringify(params.result);
					if (serialized === undefined) throw new Error("the result is not JSON");
					if (serialized.length > MAX_STRUCTURED_RESULT_CHARS) {
						return toolError(
							`The structured result exceeds ${MAX_STRUCTURED_RESULT_CHARS} characters. Return a bounded result and put large artifacts in files.`,
						);
					}
					structured = JSON.parse(serialized) as JsonValue;
				} catch (error) {
					return toolError(`The structured result is not valid JSON: ${String(error)}`);
				}
			}
			if (spec.resultSchema) {
				let valid = false;
				try {
					valid = structured !== undefined && Value.Check(spec.resultSchema as never, structured);
				} catch (error) {
					// A schema that cannot be evaluated rejects every value, so no
					// repair of the value can pass it. Say which failure this is.
					return toolError(
						`The run's result schema could not be evaluated: ${String(error).slice(0, 300)}. No result can satisfy it; report this with delegate_blocked instead of retrying.`,
					);
				}
				if (!valid) {
					return toolError(
						`The structured result does not satisfy the run's result schema. ${describeSchemaErrors(spec.resultSchema, structured)} Correct the \`result\` value and call delegate_complete again.`,
					);
				}
			}
			let childVerification: VerificationRecord | undefined;
			if (spec.verify) {
				// The gate is a command, so it can outlive the budget it is running
				// under: an aborted or expired run must not spend two more minutes
				// in a check whose answer can no longer be recorded.
				if (signal?.aborted) {
					return toolError("The delegation was cancelled before its completion gate ran; no verdict was recorded.");
				}
				const remaining = spec.deadline - Date.now();
				if (Number.isFinite(remaining) && remaining <= 0) {
					return toolError("The run's deadline has already passed, so its completion gate was not run.");
				}
				const configured = Number(process.env.PI_DELEGATE_VERIFY_TIMEOUT_MS ?? DEFAULT_VERIFY_TIMEOUT_MS);
				const limitMs = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_VERIFY_TIMEOUT_MS;
				const timeoutMs = Number.isFinite(remaining) ? Math.max(1000, Math.min(limitMs, remaining)) : limitMs;
				childVerification = await runVerification({
					command: spec.verify.command,
					cwd: spec.cwd,
					timeoutMs,
					signal,
				});
				if (terminal) {
					return toolError("The delegation ended while its completion gate ran; this claim was not recorded.");
				}
				if (childVerification.timedOut || childVerification.exitCode !== 0) {
					const outcome = childVerification.timedOut
						? `timed out after ${childVerification.durationMs}ms`
						: `exited ${childVerification.exitCode === null ? "without a status" : childVerification.exitCode}`;
					return toolError(
						`Completion verification failed: \`${spec.verify.command}\` ${outcome}. Fix the cause and call delegate_complete again.\n${childVerification.output}`,
					);
				}
			}
			finish("complete", params.summary, { evidence: params.evidence, result: structured, childVerification });
			// A run with no gate has nothing for the parent to re-run: claiming an
			// independent recheck would overstate what this run proved.
			const closing = spec.verify
				? "Goal recorded as complete after the child-side completion gate. Stop working now; the parent independently re-checks the claim."
				: "Goal recorded as complete. Stop working now; the parent receives your summary and evidence.";
			return {
				content: [{ type: "text" as const, text: closing }],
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
			// A blocked run has no evidence: it has a request. Storing the request in
			// the evidence field made the parent print "Evidence: a token" for a run
			// that had proved nothing at all.
			finish("blocked", params.reason, { needs: params.needs });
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
		const verdict = childBudgetVerdict(limits(), observed());
		if (verdict !== "ok") {
			finish(budgetStatus(verdict), lastAssistantText || budgetText(verdict as "limit" | "timeout" | "cost"));
			stopRun();
			return;
		}
		const steering = readInbox(inboxPath, inboxSeen);
		if (steering.length > 0) {
			try {
				pi.sendUserMessage(buildSteeringMessage(steering), { deliverAs: "steer" });
			} catch (error) {
				finish("error", `Could not queue parent steering: ${String(error)}`);
				stopRun();
				return;
			}
		}
		turns += 1;
		// Only the per-turn counter resets here. The breaker state survives a turn
		// boundary on purpose: the usual way a goal loop gets stuck is one
		// identical failing call per turn, and a reset at every turn_start would
		// exempt exactly that case.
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
		const verdict = childBudgetVerdict(limits(), observed());
		if (verdict !== "ok") {
			finish(budgetStatus(verdict), lastAssistantText || budgetText(verdict as "limit" | "timeout" | "cost"));
			stopRun();
		}
	});

	// A child that keeps failing the same way is stuck, not exploring.
	pi.on("tool_result", (event, ctx) => {
		ctxAbort = () => ctx.abort();
		const verdict = noteToolResult(breaker, (event as { isError?: boolean }).isError === true);
		if (verdict.kind !== "stop" || terminal) return;
		const toolName = (event as { toolName?: string }).toolName;
		finish(verdict.status, `${verdict.reason} Last tool: ${toolName ?? "?"}.`);
		stopRun();
	});

	// A goal loop can spin inside one turn: the same read, the same failing
	// command. Block the third identical call and stop the run at the sixth.
	pi.on("tool_call", (event, ctx) => {
		ctxAbort = () => ctx.abort();
		const call = event as { toolName?: string; input?: unknown };
		const signature = canonicalCallSignature(call.toolName, call.input);
		toolCalls += 1;
		toolCallsThisTurn += 1;
		const verdict = noteToolCall(breaker, signature, call.toolName ?? "");
		if (terminal) return { block: true, reason: "The delegation has already ended." };
		if (verdict.kind === "stop") {
			finish(verdict.status, verdict.reason);
			stopRun();
			return { block: true, reason: "Repeated identical call. The delegation is recorded as no_progress." };
		}
		if (verdict.kind === "warn") return { block: true, reason: verdict.reason };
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
		const idle = noteIdleTurn(breaker, lastAssistantText, toolCallsThisTurn);
		if (idle.kind === "stop") {
			finish(idle.status, idle.reason);
			return;
		}
		const verdict = childBudgetVerdict(limits(), observed());
		if (verdict !== "ok") {
			finish(budgetStatus(verdict), lastAssistantText || budgetText(verdict as "limit" | "timeout" | "cost"));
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
