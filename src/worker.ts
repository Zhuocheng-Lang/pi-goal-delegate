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

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	activeBudgetMs,
	addUsage,
	budgetStatus,
	budgetSummary,
	buildContinuation,
	buildSteeringMessage,
	canonicalCallSignature,
	childBudgetVerdict,
	DEFAULT_VERIFY_TIMEOUT_MS,
	emptyActiveClock,
	emptyBreaker,
	emptyUsage,
	exhaustedPatterns,
	FOREIGN_GOAL_TOOLS,
	noteActiveEvent,
	quotaNotice,
	stallMsFromEnv,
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
import { EXACT_REFUSAL, exactChildFromEnv, exactToolAllowed, isCacheWarmingPayload, lastJsonObject, mismatch, splicePayload } from "./exact.ts";
import type { ChildResult } from "./run.ts";
import { runVerification, verificationPassed } from "./verify.ts";
import { writeJsonAtomic } from "./spawn.ts";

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
/**
 * Where the child records what it has queued.
 *
 * The spec carries the path, and a record written before the field existed gets
 * the file beside its inbox: the receipt is a fact about this child, and losing
 * it on an older record would make every message look unread.
 */
function ackPathOf(spec: RunSpec): string | undefined {
	if (spec.inboxAckPath) return spec.inboxAckPath;
	if (!spec.inboxPath) return undefined;
	return join(spec.inboxPath, "..", "inbox.ack.json");
}

/** The highest inbox line a previous process of this child already queued. */
function readAckSeq(path: string | undefined): number {
	if (!path) return 0;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { seq?: unknown };
		return typeof parsed.seq === "number" && Number.isFinite(parsed.seq) ? Math.max(0, Math.trunc(parsed.seq)) : 0;
	} catch {
		return 0;
	}
}

/**
 * Record what this child has queued.
 *
 * This file is written by the child alone, which is why it is a file of its own
 * rather than a line in control.jsonl: the supervisor owns that log, and a
 * second writer would interleave with it.
 */
function writeAck(path: string | undefined, seq: number): void {
	if (!path) return;
	writeJsonAtomic(path, { version: RECORD_VERSION, seq, at: Date.now() });
}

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

	/** The pinned parent payload, when this child is an exact one. */
	const exact = exactChildFromEnv();
	let exactSpliced = false;
	let exactRefusal: string | undefined;
	let exactFirstCacheRatio: number | undefined;
	let exactRepairs = 0;

	/** Steering messages the parent wrote, and how many lines were already read. */
	const inboxPath = spec.inboxPath;
	const inboxAckPath = ackPathOf(spec);
	const inboxSeen = { count: readAckSeq(inboxAckPath) };

	/**
	 * Active time, not wall clock: a host that suspends for an hour is not an
	 * hour of work, and a child blocked on one call is not a long build.
	 */
	const clock = emptyActiveClock({ stallMs: stallMsFromEnv() });
	const plannedActiveMs = activeBudgetMs(spec.deadline, spec.createdAt);
	const limits = (): BudgetLimits => ({
		maxTurns: spec.maxTurns ?? 0,
		deadline: spec.deadline,
		maxCostUsd: spec.maxCostUsd ?? 0,
		...(plannedActiveMs !== undefined ? { maxActiveMs: plannedActiveMs } : {}),
	});
	const observed = () => ({ turns, cost: usage.cost, now: Date.now(), activeMs: clock.totalMs });
	/** Every hook the worker receives is evidence, and tool records open or close a call. */
	const evidence = (event: unknown) => noteActiveEvent(clock, event as { type?: unknown; toolCallId?: unknown; toolName?: unknown });
	/** A reply the provider used to decline the work, rather than to answer it. */
	const quotaPatterns = exhaustedPatterns();
	let modelProblem: string | undefined;

	/**
	 * Prove the child runs the model the parent recorded.
	 *
	 * A child that quietly selected another model is a different premise: the
	 * prompt cache, the price and the capability the parent chose are all gone,
	 * and nothing in the run says so. An extension provider may still be
	 * registering its catalogue when the first turn starts, so the check polls for
	 * up to five seconds and refreshes the registry once, offline.
	 */
	async function ensureSelectedModel(ctx: {
		model?: { provider?: string; id?: string };
		modelRegistry?: { refresh?: () => Promise<unknown> };
	}): Promise<string | undefined> {
		if (!spec.model) return undefined;
		const current = () => (ctx.model ? `${ctx.model.provider ?? "?"}/${ctx.model.id ?? "?"}` : undefined);
		if (current() === spec.model) return undefined;
		// Five seconds covers an extension provider still registering its catalogue;
		// PI_DELEGATE_MODEL_WAIT_MS exists so a test does not spend them.
		const waitMs = Number(process.env.PI_DELEGATE_MODEL_WAIT_MS ?? 5000);
		const deadline = Date.now() + (Number.isFinite(waitMs) && waitMs >= 0 ? waitMs : 5000);
		let refreshed = false;
		while (Date.now() < deadline) {
			if (current() === spec.model) return undefined;
			if (!refreshed && Date.now() > deadline - 2500) {
				refreshed = true;
				try {
					await ctx.modelRegistry?.refresh?.();
				} catch {
					// offline: the poll continues, and the verdict still reports the model
				}
			}
			await new Promise((resolveSleep) => setTimeout(resolveSleep, 250));
		}
		return current() ?? "no model selected";
	}
	const budgetText = (verdict: "limit" | "timeout" | "cost") => budgetSummary(verdict, limits(), observed());

	function writeResult(): void {
		if (resultWritten) return;
		resultWritten = true;
		const exactReport =
			exact === undefined
				? undefined
				: {
						spliced: exactSpliced,
						...(exactRefusal
							? { reason: exactRefusal }
							: exactSpliced
								? {}
								: { reason: "no-payload-hook" }),
						...(exactFirstCacheRatio !== undefined ? { firstCacheRatio: exactFirstCacheRatio } : {}),
					};
		const payload: ChildResult = {
			version: 1,
			runId: spec.runId,
			...(exactReport ? { exact: exactReport } : {}),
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
		// writeJsonAtomic retries a transient Windows sharing conflict and removes
		// its temporary file on failure: the verdict is one record, written once.
		const written = writeJsonAtomic(spec.resultPath, payload);
		if (!written.ok) {
			process.stderr.write(`[delegate worker] cannot write result: ${written.error}\n`);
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

	/**
	 * The child-side completion gate.
	 *
	 * One gate, used by the protocol tool and by the exact-mode completion: two
	 * copies of "run verify, decide whether the claim survives" would eventually
	 * disagree about what a pass is.
	 */
	async function childGate(
		signal: AbortSignal | undefined,
	): Promise<{ ok: true; record?: VerificationRecord } | { ok: false; message: string }> {
		if (!spec.verify) return { ok: true };
		// The gate is a command, so it can outlive the budget it is running under:
		// an aborted or expired run must not spend two more minutes in a check whose
		// answer can no longer be recorded.
		if (signal?.aborted) return { ok: false, message: "The delegation was cancelled before its completion gate ran; no verdict was recorded." };
		// The budget this compares against is the one the run is actually spent
		// on: active time. The absolute deadline is a wall-clock instant, so a host
		// that suspended for two hours left a healthy run whose remaining time was
		// negative, and its completion was refused for a deadline that had already
		// been paid for. `maxActiveMs` is the same number of minutes of work.
		const planned = activeBudgetMs(spec.deadline, spec.createdAt);
		const remaining = planned === undefined ? Number.POSITIVE_INFINITY : planned - clock.totalMs;
		if (remaining <= 0) {
			return { ok: false, message: "The run's active budget is spent, so its completion gate was not run." };
		}
		const configured = Number(process.env.PI_DELEGATE_VERIFY_TIMEOUT_MS ?? DEFAULT_VERIFY_TIMEOUT_MS);
		const limitMs = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_VERIFY_TIMEOUT_MS;
		const timeoutMs = Number.isFinite(remaining) ? Math.max(1000, Math.min(limitMs, remaining)) : limitMs;
		const record = await runVerification({
			command: spec.verify.command,
			cwd: spec.cwd,
			timeoutMs,
			signal,
			// The gate carries its own containment tag, so a test command that
			// starts a server is fenced like a run is. A gate the fence cannot
			// clear is not a pass.
			runId: spec.runId,
			side: "child",
		});
		if (!verificationPassed(record)) {
			const outcome = record.timedOut
				? `timed out after ${record.durationMs}ms`
				: record.leakedPids?.length
					? `left ${record.leakedPids.length} descendant process(es) running (pids ${record.leakedPids.join(", ")})`
					: `exited ${record.exitCode === null ? "without a status" : record.exitCode}`;
			return {
				ok: false,
				message: `Completion verification failed: \`${spec.verify.command}\` ${outcome}. Fix the cause and call delegate_complete again.\n${record.output}`,
			};
		}
		return { ok: true, record };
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
			const gate = await childGate(signal);
			if (gate.ok === false) return toolError(gate.message);
			const childVerification = gate.record;
			if (terminal) {
				return toolError("The delegation ended while its completion gate ran; this claim was not recorded.");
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

	if (exact) registerExactChild();

	/**
	 * The exact child: splice the parent payload, refuse drift, bound the tools.
	 *
	 * A refusal here aborts the turn rather than throwing: Pi's runner catches a
	 * handler's error and sends the request unchanged, which is a cold request
	 * with the parent's cache key.
	 */
	function registerExactChild(): void {
		const pinned = exact;
		if (!pinned) return;
		const refuse = (reason: string) => {
			exactRefusal = reason;
			if (!terminal) finish("error", `exact-mismatch: ${reason}`);
			stopRun();
		};
		pi.on("before_provider_request", (event, ctx) => {
			evidence(event);
			const payload = (event as { payload?: unknown }).payload;
			if (!payload || typeof payload !== "object" || isCacheWarmingPayload(payload)) return undefined;
			const problem = mismatch(pinned.capture, ctx.model ? { provider: ctx.model.provider, id: ctx.model.id, api: ctx.model.api } : undefined);
			if (problem) {
				refuse(problem);
				return undefined;
			}
			const wireModel = typeof (payload as Record<string, unknown>).model === "string" ? String((payload as Record<string, unknown>).model) : undefined;
			const capturedWire = typeof pinned.capture.payload.model === "string" ? String(pinned.capture.payload.model) : pinned.capture.model;
			if (capturedWire && wireModel && wireModel !== capturedWire) {
				refuse(`the request names model ${wireModel}, the capture names ${capturedWire}`);
				return undefined;
			}
			exactSpliced = true;
			return splicePayload(pinned.capture.payload, payload as Record<string, unknown>, pinned.capture.api);
		});
		pi.on("context", (_event, ctx) => {
			evidence(_event);
			const problem = mismatch(pinned.capture, ctx.model ? { provider: ctx.model.provider, id: ctx.model.id, api: ctx.model.api } : undefined);
			if (problem) refuse(problem);
			return undefined;
		});
		pi.on("tool_call", (event) => {
			const name = (event as { toolName?: string }).toolName ?? "";
			if (exactToolAllowed(name, pinned.allow)) return undefined;
			return {
				block: true,
				reason: `${EXACT_REFUSAL} ${name} is not in this run's tool list`,
			};
		});
	}

	/**
	 * The exact completion: the final message is the verdict.
	 *
	 * An exact child has no delegate_complete: the parent's tool list is part of
	 * the payload that makes the cache hit. So a settled turn whose last message
	 * ends in a JSON object is the completion candidate, and it goes through the
	 * same gate and schema checks the tool would have run.
	 */
	async function exactCompletion(): Promise<void> {
		const parsed = lastJsonObject(lastAssistantText);
		if (!parsed) {
			await exactRepair("Your last message did not end with a JSON completion object.");
			return;
		}
		const needs = typeof parsed.needs === "string" ? parsed.needs.trim() : "";
		const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
		if (needs) {
			finish("blocked", summary || needs, { needs });
			return;
		}
		if (!summary) {
			await exactRepair('The completion object needs a non-empty "summary" string.');
			return;
		}
		const result = parsed.result as JsonValue | undefined;
		if (spec.resultSchema) {
			if (result === undefined) {
				await exactRepair('The completion object must include "result" satisfying the run\'s result schema.');
				return;
			}
			let valid = false;
			try {
				valid = Value.Check(spec.resultSchema as never, result);
			} catch (error) {
				finish("error", `The run's result schema could not be evaluated: ${String(error).slice(0, 300)}`);
				stopRun();
				return;
			}
			if (!valid) {
				await exactRepair(`The "result" does not satisfy the run's result schema. ${describeSchemaErrors(spec.resultSchema, result)}`);
				return;
			}
		}
		const gate = await childGate(undefined);
		if (gate.ok === false) {
			await exactRepair(gate.message);
			return;
		}
		const evidenceText = typeof parsed.evidence === "string" ? parsed.evidence : undefined;
		finish("complete", summary, { evidence: evidenceText, result, childVerification: gate.record });
	}

	/** Ask for one corrected completion, bounded: a repair loop is a stuck run. */
	async function exactRepair(message: string): Promise<void> {
		if (exactRepairs >= 2) {
			finish("unverified", `The exact completion was not usable after two repairs: ${message}`);
			stopRun();
			return;
		}
		exactRepairs += 1;
		try {
			pi.sendUserMessage(
				[
					"# Completion could not be read",
					message,
					"",
					'End your final message with one JSON object: {"summary": string, "evidence"?: string, "result"?: <the requested structure>}.',
				].join("\n"),
				{ deliverAs: "followUp" },
			);
		} catch (error) {
			finish("error", `Could not queue the completion repair: ${String(error)}`);
			stopRun();
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		evidence({ type: "session_start" });
		try {
			sessionFile = ctx.sessionManager.getSessionFile();
		} catch {
			sessionFile = undefined;
		}
		// The model verdict is settled here and enforced at turn_start, which runs
		// before the first provider request: a mismatch must not send a cold request
		// on a model the parent did not choose.
		modelProblem = await ensureSelectedModel(ctx as never);
		if (modelProblem !== undefined && !terminal) {
			finish("error", `model-unavailable: the run requires ${spec.model}, but this child selected ${modelProblem}.`);
			try {
				ctx.abort();
			} catch {
				// the recorded verdict still ends the run
			}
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
	pi.on("turn_start", (event, ctx) => {
		ctxAbort = () => ctx.abort();
		evidence(event);
		if (terminal) return;
		if (modelProblem !== undefined) {
			stopRun();
			return;
		}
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
			// Only after the message was queued: a receipt written before the queue
			// would tell the parent "delivered" about a message this child dropped.
			writeAck(inboxAckPath, inboxSeen.count);
		}
		turns += 1;
		// Only the per-turn counter resets here. The breaker state survives a turn
		// boundary on purpose: the usual way a goal loop gets stuck is one
		// identical failing call per turn, and a reset at every turn_start would
		// exempt exactly that case.
		toolCallsThisTurn = 0;
	});

	pi.on("message_end", (event) => {
		evidence(event);
		const message = (event as {
			message?: { role?: string; usage?: unknown; content?: unknown; stopReason?: unknown };
		}).message;
		if (message?.role !== "assistant") return;
		addUsage(usage, message.usage as never);
		if (exact && exactFirstCacheRatio === undefined) {
			// What the splice bought: the first request's cache reads over its input.
			// A high ratio means the parent's prefix was reused; zero means it was
			// rebuilt, which is what a reader needs to know about the numbers.
			const raw = (message.usage ?? {}) as { input?: unknown; cacheRead?: unknown };
			const input = typeof raw.input === "number" && Number.isFinite(raw.input) ? raw.input : 0;
			const cacheRead = typeof raw.cacheRead === "number" && Number.isFinite(raw.cacheRead) ? raw.cacheRead : 0;
			if (input + cacheRead > 0) exactFirstCacheRatio = cacheRead / (input + cacheRead);
		}
		if (terminal || message.stopReason === "aborted") return;
		// A soft quota arrives as a normal, tool-free assistant turn. Queueing a
		// continuation on top of it puts a notice about billing into the goal
		// context, and the run spends its budget collecting the same notice again.
		const content = message.content;
		const toolFree =
			typeof content === "string"
				? true
				: Array.isArray(content)
					? !content.some((block) => {
							const type = (block as { type?: unknown } | null)?.type;
							return type === "tool_use" || type === "tool_call" || type === "toolCall";
						})
					: true;
		if (!toolFree) return;
		const text = typeof content === "string" ? content : assistantTextOf([message]);
		// An exact child's answer IS a JSON object, and a completion that mentions
		// a quota is a report about one, not a notice. Everything else is scanned
		// only for a leading notice: a provider that declines leads with it, while
		// "fixed the insufficient_quota handling" is a sentence about the work.
		const notice = lastJsonObject(text) ? undefined : quotaNotice(text, quotaPatterns);
		if (!notice) return;
		finish("error", `quota-exhausted: the provider declined the work (matched "${notice}") instead of answering.`);
		stopRun();
	});

	pi.on("turn_end", (event, ctx) => {
		ctxAbort = () => ctx.abort();
		evidence(event);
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
		evidence(event);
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
		evidence(event);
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

	pi.on("agent_settled", async (event, ctx) => {
		ctxAbort = () => ctx.abort();
		evidence(event);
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
		if (exact) {
			// An exact child has no delegate_complete: the settled turn is the claim.
			await exactCompletion();
			return;
		}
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
