/**
 * Tests for the child worker's circuit breakers.
 *
 * Each case runs the real `src/worker.ts` inside a real Node subprocess with a
 * real spec and result file, driven by the minimal host in
 * `tests/fixtures/worker-host.mjs`. No model, no network, no Pi parent.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { WORKER_HOST } from "./support.mjs";

/** Every worker directory this file creates, removed once the file is done. */
const workdirs = [];
after(() => {
	for (const dir of workdirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workDir() {
	const dir = mkdtempSync(join(tmpdir(), "delegate-worker-"));
	workdirs.push(dir);
	return dir;
}

/**
 * One scripted worker run: a spec, a scenario, and the worker's own records.
 *
 * `writeSpec: false` starts the worker with no spec at all, which is the guard
 * against running as a child of nothing.
 */
function runWorker(scenario, overrides = {}, options = {}) {
	const dir = workDir();
	const specPath = join(dir, "spec.json");
	const scenarioPath = join(dir, "scenario.json");
	const spec = {
		version: 1,
		runId: "dl_worker_test",
		goal: "worker fixture goal",
		maxTurns: 10,
		timeoutMinutes: 5,
		deadline: Date.now() + 300_000,
		resultPath: join(dir, "result.json"),
		inboxPath: join(dir, "inbox.jsonl"),
		modelSource: "default",
		thinking: "off",
		cwd: dir,
		scope: "session",
		sessionId: "worker-session",
		createdAt: Date.now(),
		...overrides,
	};
	if (options.writeSpec !== false) writeFileSync(specPath, JSON.stringify(spec, null, 2));
	if (options.steering) {
		writeFileSync(spec.inboxPath, options.steering.map((text) => JSON.stringify({ text, at: Date.now() })).join("\n") + "\n");
	}
	writeFileSync(scenarioPath, JSON.stringify(scenario));

	const run = spawnSync(process.execPath, [WORKER_HOST], {
		encoding: "utf8",
		timeout: 20_000,
		cwd: dir,
		env: {
			...process.env,
			PI_DELEGATE_SPEC: specPath,
			PI_DELEGATE_WORKER_SCENARIO: scenarioPath,
		},
	});
	if (run.status !== 0) throw new Error("worker host failed: " + (run.stderr || run.stdout));
	const summaryLine = run.stdout.trim().split("\n").filter(Boolean).at(-1);
	const result = (() => {
		try {
			return JSON.parse(readFileSync(spec.resultPath, "utf8"));
		} catch {
			return undefined;
		}
	})();
	return { spec, summary: JSON.parse(summaryLine), result, stderr: run.stderr };
}

const answer = (text) => ({
	event: "agent_end",
	payload: { messages: [{ role: "assistant", content: [{ type: "text", text }] }] },
});
const settle = { event: "agent_settled", payload: { aborted: false } };
const failedCall = { event: "tool_result", payload: { toolName: "bash", isError: true } };
const okCall = { event: "tool_result", payload: { toolName: "bash", isError: false } };

test("worker: one goal protocol survives another goal extension", () => {
	const { summary } = runWorker({
		activeTools: ["bash", "read", "goal_complete", "goal_blocked", "goal_wait"],
		steps: [],
	});
	assert.deepEqual(summary.toolNames.sort(), ["delegate_blocked", "delegate_complete"]);
	assert.ok(!summary.activeTools.includes("goal_complete"), "the foreign goal tool is deactivated");
	assert.ok(!summary.activeTools.includes("goal_wait"));
	assert.ok(summary.activeTools.includes("delegate_complete"), "the protocol tools are always active");
	assert.ok(summary.activeTools.includes("bash"), "ordinary tools are kept");
});

test("worker: a session with no spec is not a delegation", () => {
	const { summary, result } = runWorker({ steps: [] }, {}, { writeSpec: false });
	assert.deepEqual(summary.toolNames, [], "no protocol tools outside a delegated child");
	assert.equal(result, undefined, "and no verdict file is invented");
});

test("worker: eight consecutive tool errors end the run as no_progress", () => {
	const steps = [{ event: "turn_start" }];
	for (let index = 0; index < 8; index += 1) steps.push(failedCall);
	const { result } = runWorker({ steps });
	assert.equal(result.status, "no_progress");
	assert.match(result.summary, /8 consecutive tool calls failed/);
	assert.match(result.summary, /bash/);
});

test("worker: a successful call disarms the consecutive-error rule", () => {
	const steps = [{ event: "turn_start" }];
	for (let index = 0; index < 7; index += 1) steps.push(failedCall);
	steps.push(okCall, failedCall, okCall);
	steps.push({ event: "call_tool", name: "delegate_complete", params: { summary: "done" } });
	const { result } = runWorker({ steps });
	assert.equal(result.status, "complete", "seven in a row is not eight, and a success clears the count");
});

test("worker: a success clears the error count across a turn boundary", () => {
	const steps = [{ event: "turn_start" }];
	for (let index = 0; index < 4; index += 1) steps.push(failedCall);
	steps.push({ event: "turn_start" }, okCall);
	for (let index = 0; index < 4; index += 1) steps.push(failedCall);
	steps.push({ event: "call_tool", name: "delegate_complete", params: { summary: "done" } });
	const { result } = runWorker({ steps });
	assert.equal(result.status, "complete", "four plus four is not eight consecutive failures");
});

test("worker: a repeated identical call is blocked at three and ends the run at six", () => {
	const call = { event: "tool_call", payload: { toolName: "bash", input: { command: "false" } } };
	const { summary, result } = runWorker({
		steps: [{ event: "turn_start" }, call, call, call, call, call, call],
	});
	const decisions = summary.transcript.filter((entry) => entry.event === "tool_call").map((entry) => entry.returned[0]);
	assert.equal(decisions[0], null, "the first call runs");
	assert.equal(decisions[1], null, "the second call runs");
	assert.equal(decisions[2].block, true, "the third identical call is blocked");
	assert.match(decisions[2].reason, /Change approach/);
	assert.equal(decisions[5].block, true, "the sixth identical call is blocked");
	assert.match(decisions[5].reason, /no_progress/);
	assert.equal(result.status, "no_progress");
	assert.equal(result.toolCalls, 6);
	assert.match(result.summary, /repeated the same bash call 6 times/);
});

test("worker: a different call resets the repetition counter", () => {
	const same = { event: "tool_call", payload: { toolName: "bash", input: { command: "false" } } };
	const other = { event: "tool_call", payload: { toolName: "bash", input: { command: "true" } } };
	const { summary, result } = runWorker({
		steps: [
			{ event: "turn_start" },
			same,
			same,
			same,
			other,
			same,
			same,
			{ event: "call_tool", name: "delegate_complete", params: { summary: "done" } },
		],
	});
	const decisions = summary.transcript.filter((entry) => entry.event === "tool_call").map((entry) => entry.returned[0]);
	assert.equal(decisions[2].block, true, "three identical calls is still the block");
	assert.equal(decisions[3], null, "a different call runs");
	assert.equal(decisions[4], null, "and restarts the count at one");
	assert.equal(decisions[5], null, "two in a row is below the block");
	assert.equal(result.status, "complete", "a retried call is not a no-progress run");
});

test("worker: consecutive failures are counted across turns", () => {
	const steps = [];
	for (let index = 0; index < 8; index += 1) steps.push({ event: "turn_start" }, failedCall);
	const { result } = runWorker({ steps });
	assert.equal(result.status, "no_progress", "one failing call per turn is still a loop");
	assert.match(result.summary, /8 consecutive tool calls failed/);
});

test("worker: one identical call per turn is still a repeated call", () => {
	const call = { event: "tool_call", payload: { toolName: "bash", input: { command: "false" } } };
	const { summary } = runWorker({
		steps: [{ event: "turn_start" }, call, { event: "turn_start" }, call, { event: "turn_start" }, call],
	});
	const decisions = summary.transcript.filter((entry) => entry.event === "tool_call").map((entry) => entry.returned[0]);
	assert.equal(decisions[0], null);
	assert.equal(decisions[1], null);
	assert.equal(decisions[2].block, true, "a turn boundary does not make it a new call");
});

test("worker: the same call with reordered keys is the same call", () => {
	const first = { event: "tool_call", payload: { toolName: "bash", input: { command: "false", timeout: 5 } } };
	const reordered = { event: "tool_call", payload: { toolName: "bash", input: { timeout: 5, command: "false" } } };
	const { summary } = runWorker({ steps: [{ event: "turn_start" }, first, reordered, first] });
	const decisions = summary.transcript.filter((entry) => entry.event === "tool_call").map((entry) => entry.returned[0]);
	assert.equal(decisions[1], null);
	assert.equal(decisions[2].block, true, "key order is not a new approach");
});

test("worker: two identical answers with no tool calls end the run", () => {
	const idle = { event: "agent_end", payload: { messages: [{ role: "assistant", content: [{ type: "text", text: "Nothing left to do." }] }] } };
	const { summary, result } = runWorker({
		steps: [{ event: "turn_start" }, idle, settle, { event: "turn_start" }, idle, settle],
	});
	assert.equal(result.status, "no_progress");
	assert.match(result.summary, /two consecutive turns produced the same answer/);
	assert.equal(result.turns, 2);
	assert.equal(summary.sent, 1, "the first idle turn asks for one more turn, the second ends the run");
});

test("worker: an answer delivered as a plain string still arms the idle breaker", () => {
	// The text of a message arrives as one string or as content blocks. Reading
	// only the block form left lastAssistantText empty, so the child never armed
	// the rule that ends a run which answers twice without acting.
	const idle = { event: "agent_end", payload: { messages: [{ role: "assistant", content: "Nothing left to do." }] } };
	const { result } = runWorker({
		steps: [{ event: "turn_start" }, idle, settle, { event: "turn_start" }, idle, settle],
	});
	assert.equal(result.status, "no_progress");
	assert.match(result.summary, /two consecutive turns produced the same answer/);
});

test("worker: a changed answer disarms the no-progress rule", () => {
	const { result } = runWorker(
		{
			steps: [
				{ event: "turn_start" },
				answer("First answer."),
				settle,
				{ event: "turn_start" },
				answer("Second answer."),
				settle,
				{ event: "turn_start" },
				answer("Third answer."),
				settle,
			],
		},
		{ maxTurns: 3 },
	);
	assert.equal(result.status, "limit", "three different answers run into the turn limit, not no_progress");
	assert.equal(result.turns, 3);
});

test("worker: an idle turn that did use a tool is not a no-progress turn", () => {
	const work = { event: "tool_call", payload: { toolName: "bash", input: { command: "ls" } } };
	const { result } = runWorker(
		{
			steps: [
				{ event: "turn_start" },
				work,
				answer("Same answer."),
				settle,
				{ event: "turn_start" },
				work,
				answer("Same answer."),
				settle,
			],
		},
		{ maxTurns: 2 },
	);
	assert.equal(result.status, "limit", "tool calls keep the turn productive even with the same text");
});

test("worker: the turn fence fires before the next request", () => {
	const { result } = runWorker(
		{ steps: [{ event: "turn_start" }, { event: "turn_start" }, { event: "turn_start" }] },
		{ maxTurns: 2 },
	);
	assert.equal(result.status, "limit");
	assert.equal(result.turns, 2, "the third turn is fenced before it counts");
});

test("worker: a deadline reached in a turn ends the run as timeout", () => {
	const { result } = runWorker(
		{ steps: [{ event: "turn_start" }, { event: "turn_end" }] },
		{ deadline: Date.now() - 1000 },
	);
	assert.equal(result.status, "timeout");
});

test("worker: a deadline reached at the idle boundary ends the run as timeout", () => {
	const { result } = runWorker(
		{ steps: [{ event: "turn_start" }, settle] },
		{ deadline: Date.now() - 1000 },
	);
	assert.equal(result.status, "timeout");
});

test("worker: an aborted child records an error, not a verdict", () => {
	const { result } = runWorker({
		steps: [{ event: "turn_start" }, answer("half done"), { event: "agent_settled", payload: { aborted: true } }],
	});
	assert.equal(result.status, "error");
	assert.equal(result.summary, "half done", "the last text is the summary");
});

test("worker: a provider error at the idle boundary is an error, not a retry", () => {
	const { result } = runWorker({
		steps: [
			{ event: "turn_start" },
			{
				event: "agent_end",
				payload: {
					messages: [{ role: "assistant", content: [], errorMessage: "provider exploded" }],
				},
			},
			settle,
		],
	});
	assert.equal(result.status, "error");
	assert.match(result.summary, /provider exploded/);
});

test("worker: a session that shuts down without a verdict seals an error", () => {
	const { result } = runWorker({
		steps: [{ event: "turn_start" }, answer("ran out of time"), { event: "session_shutdown" }],
	});
	assert.equal(result.status, "error");
	assert.equal(result.summary, "ran out of time");
});

test("worker: a tool call after the verdict is blocked, not executed", () => {
	const { summary, result } = runWorker({
		steps: [
			{ event: "turn_start" },
			{ event: "call_tool", name: "delegate_complete", params: { summary: "The goal is done." } },
			{ event: "tool_call", payload: { toolName: "bash", input: { command: "rm -rf /" } } },
		],
	});
	assert.equal(result.status, "complete");
	const late = summary.transcript.filter((entry) => entry.event === "tool_call").map((entry) => entry.returned[0]);
	assert.equal(late[0].block, true);
	assert.match(late[0].reason, /already ended/);
});

test("worker: usage from the child's messages lands in the verdict", () => {
	const { result } = runWorker({
		steps: [
			{ event: "turn_start" },
			{
				event: "message_end",
				payload: {
					message: { role: "assistant", usage: { input: 7, output: 3, cacheRead: 1, totalTokens: 10, cost: { total: 0.02 } } },
				},
			},
			{ event: "call_tool", name: "delegate_complete", params: { summary: "done" } },
		],
	});
	assert.equal(result.usage.input, 7);
	assert.equal(result.usage.output, 3);
	assert.equal(Number(result.usage.cost.toFixed(4)), 0.02);
});

test("worker: delegate_complete writes the verdict and terminates the loop", () => {
	const { summary, result } = runWorker({
		steps: [
			{ event: "turn_start" },
			{ event: "call_tool", name: "delegate_complete", params: { summary: "The goal is done.", evidence: "tests pass" } },
		],
	});
	assert.equal(result.status, "complete");
	assert.equal(result.summary, "The goal is done.");
	assert.equal(result.evidence, "tests pass");
	assert.equal(result.turns, 1);
	const call = summary.transcript.find((entry) => entry.event === "call_tool:delegate_complete");
	assert.equal(call.returned[0].terminate, true);
});

test("worker: delegate_blocked records what the parent must provide", () => {
	const { result } = runWorker({
		steps: [
			{ event: "turn_start" },
			{ event: "call_tool", name: "delegate_blocked", params: { reason: "No credentials.", needs: "A token." } },
		],
	});
	assert.equal(result.status, "blocked");
	assert.equal(result.summary, "No credentials.");
	// A blocked run has no evidence. Storing the request there made the parent
	// print "Evidence: A token." for a run that had proved nothing.
	assert.equal(result.evidence, undefined, "a blocked run claims nothing");
	assert.equal(result.needs, "A token.", "what the parent must provide is its own field");
});

test("worker: a failed completion gate returns the check to the child for repair", () => {
	const { summary, result } = runWorker(
		{
			steps: [
				{ event: "turn_start" },
				{ event: "call_tool", name: "delegate_complete", params: { summary: "first claim" } },
				{ event: "write_file", path: "ready", content: "yes\n" },
				{ event: "call_tool", name: "delegate_complete", params: { summary: "repaired claim", evidence: "ready exists" } },
			],
		},
		{ verify: { command: "test -f ready" } },
	);
	const claims = summary.transcript.filter((entry) => entry.event === "call_tool:delegate_complete");
	assert.equal(claims[0].returned[0].terminate, undefined, "a failed gate must not terminate the child");
	assert.equal(claims[0].returned[0].isError, true);
	assert.match(claims[0].returned[0].content[0].text, /verification failed/i);
	assert.equal(claims[1].returned[0].terminate, true, "the repaired claim may finish");
	assert.equal(result.status, "complete");
	assert.equal(result.summary, "repaired claim");
	assert.equal(result.childVerification.exitCode, 0);
});

test("worker: delegate_complete validates and preserves a structured result", () => {
	const resultSchema = {
		type: "object",
		required: ["files"],
		properties: { files: { type: "array", items: { type: "string" } } },
		additionalProperties: false,
	};
	const { summary, result } = runWorker(
		{
			steps: [
				{ event: "turn_start" },
				{ event: "call_tool", name: "delegate_complete", params: { summary: "wrong shape", result: { files: "one.ts" } } },
				{ event: "call_tool", name: "delegate_complete", params: { summary: "typed result", result: { files: ["one.ts"] } } },
			],
		},
		{ resultSchema },
	);
	const claims = summary.transcript.filter((entry) => entry.event === "call_tool:delegate_complete");
	assert.equal(claims[0].returned[0].terminate, undefined);
	assert.equal(claims[0].returned[0].isError, true);
	assert.match(claims[0].returned[0].content[0].text, /result.*schema/i);
	assert.equal(claims[1].returned[0].terminate, true);
	assert.deepEqual(result.result, { files: ["one.ts"] });
});

test("worker: a schema failure names the field the child must change", () => {
	const resultSchema = {
		type: "object",
		required: ["files"],
		properties: { files: { type: "array", items: { type: "string" } } },
		additionalProperties: false,
	};
	const { summary } = runWorker(
		{
			steps: [
				{ event: "turn_start" },
				{ event: "call_tool", name: "delegate_complete", params: { summary: "wrong shape", result: { files: "one.ts" } } },
			],
		},
		{ resultSchema },
	);
	const claim = summary.transcript.find((entry) => entry.event === "call_tool:delegate_complete");
	// "Does not satisfy the schema" alone leaves the child guessing; the path and
	// the reason turn the retry into a repair.
	assert.match(claim.returned[0].content[0].text, /\/files: must be array/);
});

test("worker: a cancelled run does not start the completion gate", () => {
	const { summary, result } = runWorker(
		{
			steps: [
				{ event: "turn_start" },
				{ event: "call_tool", name: "delegate_complete", params: { summary: "a claim" }, signal: "aborted" },
			],
		},
		{ verify: { command: "test -f never-created" } },
	);
	const claim = summary.transcript.find((entry) => entry.event === "call_tool:delegate_complete");
	assert.equal(claim.returned[0].isError, true);
	assert.equal(claim.returned[0].terminate, undefined, "a cancelled claim is not a completion");
	assert.match(claim.returned[0].content[0].text, /cancelled/i);
	assert.equal(result, undefined, "no verdict is recorded for a claim the run had already lost");
});

test("worker: a spent budget does not run the completion gate", () => {
	// `sleep 30` would hold the check for half a minute after the run had already
	// spent its budget; the gate is bounded by the budget it runs under.
	const started = Date.now();
	const { summary } = runWorker(
		{
			steps: [
				{ event: "turn_start" },
				{ event: "call_tool", name: "delegate_complete", params: { summary: "a late claim" } },
			],
		},
		// Admitted with a deadline already behind it: no active budget exists at
		// all, so the gate is refused instead of spending a check nobody can use.
		{ verify: { command: "sleep 30" }, createdAt: Date.now(), deadline: Date.now() - 1000 },
	);
	const claim = summary.transcript.find((entry) => entry.event === "call_tool:delegate_complete");
	assert.equal(claim.returned[0].isError, true);
	assert.match(claim.returned[0].content[0].text, /active budget is spent/i);
	assert.ok(Date.now() - started < 10_000, "the gate was not started at all");
});

test("worker: a wall-clock deadline that a suspend already passed still runs the gate", () => {
	// A host that slept for two hours left a healthy run whose absolute deadline
	// is in the past and whose active budget is untouched. The gate is spent
	// against the budget - the same number of minutes of work - so it runs.
	const { summary } = runWorker(
		{
			steps: [
				{ event: "turn_start" },
				{ event: "call_tool", name: "delegate_complete", params: { summary: "work that finished after a suspend" } },
			],
		},
		{ verify: { command: "true" }, createdAt: Date.now() - 7_200_000, deadline: Date.now() - 6_000_000, timeoutMinutes: 60 },
	);
	const claim = summary.transcript.find((entry) => entry.event === "call_tool:delegate_complete");
	assert.equal(claim.returned[0].isError, undefined, "the claim is not refused");
	assert.equal(claim.returned[0].terminate, true, "the completion is recorded");
});

test("worker: steering is queued as steer at turn_start, not deferred until settle", () => {
	const { summary } = runWorker(
		{
			steps: [
				{ event: "turn_start" },
				answer("working"),
				settle,
			],
		},
		{},
		{ steering: ["use the streaming parser"] },
	);
	assert.equal(summary.deliveries[0].options.deliverAs, "steer");
	assert.match(summary.deliveries[0].message, /use the streaming parser/);
	const continuation = summary.deliveries.at(-1);
	assert.equal(continuation.options.deliverAs, "followUp");
	assert.doesNotMatch(continuation.message, /use the streaming parser/, "the same steering is not delivered twice");
});


test("worker: zero turn and time budgets are unlimited", () => {
	const step = (command) => ({ event: "tool_call", payload: { toolName: "bash", input: { command } } });
	const { result } = runWorker(
		{
			steps: [
				{ event: "turn_start" },
				step("echo one"),
				{ event: "turn_start" },
				step("echo two"),
				{ event: "turn_start" },
				step("echo three"),
				{ event: "call_tool", name: "delegate_complete", params: { summary: "finished without a cap" } },
			],
		},
		{ maxTurns: 0, timeoutMinutes: 0, deadline: 0 },
	);
	assert.equal(result.status, "complete");
	assert.equal(result.turns, 3, "the third turn past the old default is allowed");
});

test("worker: an unlimited run still runs its completion gate", () => {
	const { result } = runWorker(
		{
			steps: [
				{ event: "turn_start" },
				{ event: "call_tool", name: "delegate_complete", params: { summary: "done without a time cap" } },
			],
		},
		{ maxTurns: 0, timeoutMinutes: 0, deadline: 0, verify: { command: "true" } },
	);
	assert.equal(result.status, "complete");
	assert.equal(result.childVerification?.exitCode, 0);
});
