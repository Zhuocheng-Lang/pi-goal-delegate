/**
 * Gate tests: admission limits, the spend cap, verified completion, the
 * adoption claim, steering, worktrees, and the record format.
 *
 * Each case here pins one thing the extension used to either not do or do
 * silently: it started fifty children, accepted a completion claim on the
 * child's word, let two sessions adopt one run, dropped a parent's message on
 * the floor, shared one working tree across parallel children, and interpreted a
 * record whose version it had never read.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import delegateExtension from "../src/index.ts";
import { buildGoalPrompt, emptyBreaker, noteIdleTurn, noteToolCall, noteToolResult, parentBudgetVerdict, childBudgetVerdict, formatCost } from "../src/contract.ts";
import {
	claimRun,
	holderAlive,
	maxCostUsd,
	maxLive,
	resetRegistries,
	RunRegistry,
} from "../src/registry.ts";
import { inboxCount, sendToRun, startRun, verificationLine } from "../src/run.ts";
import { readJson, runPaths, writeJsonOrThrow } from "../src/spawn.ts";
import {
	createWorktree,
	exportWorktreeIntegration,
	gitAvailable,
	removeWorktree,
	repositoryRoot,
	worktreePath,
} from "../src/worktree.ts";
import { delegateEnv, projectDir, reapTagged, waitFor } from "./support.mjs";

/** A registry that reports nothing and touches no UI. */
function registryFor(cwd, sessionId = "gates-session") {
	const deliveries = [];
	const registry = new RunRegistry({
		sessionId,
		cwd,
		thinking: "off",
		parentModel: "faux/faux-1",
		activeTools: ["codemode"],
		deliver: (message) => deliveries.push(message),
		refresh: () => {},
	});
	return { registry, deliveries };
}

/**
 * A start request with only the fields a gate test cares about.
 *
 * @param {string} cwd
 * @param {Partial<import("../src/run.ts").StartRequest>} [overrides]
 * @returns {import("../src/run.ts").StartRequest}
 */
const baseRequest = (cwd, overrides = {}) => ({
	goal: "a gated goal",
	maxTurns: 5,
	timeoutMinutes: 5,
	model: "faux/faux-1",
	modelSource: "explicit",
	thinking: "off",
	cwd,
	scope: "session",
	sessionId: "session-gates",
	inlineSettleMs: 0,
	...overrides,
});

test("gates: the live limit is read from the environment and bounded", () => {
	assert.equal(maxLive({}), 4, "the default is four live delegations");
	assert.equal(maxLive({ PI_DELEGATE_MAX_LIVE: "8" }), 8);
	assert.equal(maxLive({ PI_DELEGATE_MAX_LIVE: "0" }), 1, "zero would mean unlimited, so it clamps to one");
	assert.equal(maxLive({ PI_DELEGATE_MAX_LIVE: "999" }), 32, "the maximum is a maximum");
	assert.equal(maxLive({ PI_DELEGATE_MAX_LIVE: "many" }), 4, "a typo is not unlimited");
	assert.equal(maxCostUsd({}), 0, "the spend cap is off by default");
	assert.equal(maxCostUsd({ PI_DELEGATE_MAX_COST_USD: "2.5" }), 2.5);
	assert.equal(maxCostUsd({ PI_DELEGATE_MAX_COST_USD: "-1" }), 0);
});

test("gates: a start over the live limit is refused with the runs named", async (t) => {
	delegateEnv(t, { name: "gate-live", fake: "nap" });
	process.env.PI_DELEGATE_MAX_LIVE = "1";
	const cwd = projectDir(t, "gate-live");
	const { registry } = registryFor(cwd);
	t.after(() => registry.cancelAll("abort"));

	const first = await registry.start({ goal: "the only slot", maxTurns: 5, timeoutMinutes: 5, inlineSettleMs: 0 });
	reapTagged(t, first.runId);
	await waitFor(() => first.progress.turns > 0, { label: "the first child to start" });

	await assert.rejects(
		() => registry.start({ goal: "the second goal", maxTurns: 5, timeoutMinutes: 5, inlineSettleMs: 0 }),
		(/** @type {Error} */ error) => {
			assert.match(error.message, /Too many live delegations: 1 of 1/);
			assert.match(error.message, new RegExp(first.runId), "the refusal names what is running");
			assert.match(error.message, /PI_DELEGATE_MAX_LIVE/, "and how to raise the limit");
			return true;
		},
	);
	// The gate is a live count, not a lifetime count: cancelling frees the slot.
	await registry.cancelRuns({ runIds: [first.runId], graceMs: 0 });
	const second = await registry.start({ goal: "the slot is free", maxTurns: 5, timeoutMinutes: 5, inlineSettleMs: 0 });
	reapTagged(t, second.runId);
	assert.ok(registry.get(second.runId));
	await registry.cancelRuns({ runIds: [second.runId], graceMs: 0 });
});

test("gates: the spend cap ends a run that passes it", async (t) => {
	delegateEnv(t, { name: "gate-cost", fake: "nap" });
	const cwd = projectDir(t, "gate-cost");
	// fake-pi emits one message with cost 0.00125 and then keeps running, so a
	// 0.001 cap is crossed while the child is still alive.
	const handle = await startRun(baseRequest(cwd, { maxCostUsd: 0.001 }));
	reapTagged(t, handle.runId);
	const outcome = await handle.done;
	assert.equal(outcome.status, "limit", "a spend overrun is a limit, not a success");
	assert.match(outcome.summary, /Spend cap reached/);
	assert.match(outcome.summary, new RegExp(formatCost(0.001).replace("$", "\\$")));
	assert.ok(outcome.usage.cost >= 0.001);
});

test("gates: a verified completion keeps its status, a failed one loses it", async (t) => {
	delegateEnv(t, { name: "gate-verify-ok", fake: "complete" });
	const cwd = projectDir(t, "gate-verify-ok");
	const passing = await startRun(baseRequest(cwd, { verify: { command: "exit 0" }, inlineSettleMs: 8000 }));
	assert.equal(passing.outcome?.status, "complete");
	assert.equal(passing.outcome?.verified, true);
	assert.equal(passing.outcome?.verification?.exitCode, 0);
	assert.match(verificationLine(passing.outcome), /Verified/);

	delegateEnv(t, { name: "gate-verify-fail", fake: "complete" });
	const failing = await startRun(baseRequest(projectDir(t, "gate-verify-fail"), { verify: { command: "exit 7" }, inlineSettleMs: 8000 }));
	assert.equal(failing.outcome?.verified, false);
	assert.equal(
		failing.outcome?.status,
		"unverified",
		"the child claimed completion; the parent watched the check fail",
	);
	assert.equal(failing.outcome?.verification?.exitCode, 7);
	assert.match(verificationLine(failing.outcome), /UNVERIFIED/);
	assert.match(failing.outcome?.summary ?? "", /verify command failed/);
	// The child's own account survives: the parent contradicts the verdict, not
	// the history of what the child said.
	assert.equal(failing.outcome?.evidence, "fake-pi wrote a result with evidence");
});

test("gates: the parent's verify command uses the child's dropped-environment policy", async (t) => {
	delegateEnv(t, { name: "gate-verify-env", fake: "complete" });
	process.env.DELEGATE_TEST_SECRET = "must-not-leak";
	process.env.PI_DELEGATE_ENV_DROP = "DELEGATE_TEST_SECRET";
	const handle = await startRun(baseRequest(projectDir(t, "gate-verify-env"), {
		verify: { command: "test -z \"$DELEGATE_TEST_SECRET\"" },
		inlineSettleMs: 8000,
	}));
	assert.equal(handle.outcome?.status, "complete");
	assert.equal(handle.outcome?.verified, true, "verification must not regain a secret withheld from the child");
});

test("gates: concurrent starts reserve admission slots synchronously", async (t) => {
	delegateEnv(t, { name: "gate-admission-race", fake: "nap" });
	process.env.PI_DELEGATE_MAX_LIVE = "1";
	const cwd = projectDir(t, "gate-admission-race");
	const { registry } = registryFor(cwd);
	t.after(() => registry.cancelAll("abort"));
	const firstStart = registry.start({ goal: "reserve the only slot", maxTurns: 5, timeoutMinutes: 5, inlineSettleMs: 0 });
	await assert.rejects(
		() => registry.start({ goal: "must not pass during admission", maxTurns: 5, timeoutMinutes: 5, inlineSettleMs: 0 }),
		/Too many live delegations/,
	);
	const first = await firstStart;
	reapTagged(t, first.runId);
	assert.equal(registry.list().length, 1);
	await registry.cancelRuns({ runIds: [first.runId], graceMs: 0 });
});

test("gates: an admitted run does not hold its admission slot twice", async (t) => {
	delegateEnv(t, { name: "gate-admission-window", fake: "nap" });
	process.env.PI_DELEGATE_MAX_LIVE = "2";
	const cwd = projectDir(t, "gate-admission-window");
	const { registry } = registryFor(cwd);
	t.after(() => registry.cancelAll("abort"));

	// The first run is admitted but still inside its inline window: it is in
	// `handles` and counted by runningCount. Counting it as a reservation too
	// would spend both slots on one run and refuse the start the limit allows.
	const pending = registry.start({ goal: "hold the first slot", maxTurns: 5, timeoutMinutes: 5, inlineSettleMs: 6000 });
	const first = await waitFor(() => registry.list()[0], { label: "the first run to be admitted" });
	reapTagged(t, first.runId);

	const second = await registry.start({
		goal: "use the other slot",
		maxTurns: 5,
		timeoutMinutes: 5,
		inlineSettleMs: 0,
		allowSharedWrite: true,
	});
	reapTagged(t, second.runId);
	assert.equal(registry.list().length, 2, "two live runs fit a limit of two");
	await registry.cancelRuns({ runIds: [first.runId, second.runId], graceMs: 0 });
	await pending;
});

test("gates: a run with no verify command says so instead of implying proof", async (t) => {
	delegateEnv(t, { name: "gate-verify-none", fake: "complete" });
	const handle = await startRun(baseRequest(projectDir(t, "gate-verify-none"), { inlineSettleMs: 8000 }));
	assert.equal(handle.outcome?.verified, "not-run");
	assert.equal(handle.outcome?.verification, undefined);
	assert.match(verificationLine(handle.outcome), /no verify command was given/);
});

test("gates: a claim is atomic, and a dead holder's claim is taken over", async (t) => {
	delegateEnv(t, { name: "gate-claim" });
	const paths = runPaths("dl_claim_0001");
	mkdirSync(paths.dir, { recursive: true });
	const holder = { pid: process.pid, sessionId: "session-a", at: Date.now() };
	assert.equal(claimRun(paths, holder), "claimed", "the first claim wins");
	assert.equal(claimRun(paths, { ...holder, sessionId: "session-b" }), "held", "a live holder keeps it");
	const written = JSON.parse(readFileSync(paths.lock, "utf8"));
	assert.equal(written.sessionId, "session-a");
	assert.equal(holderAlive(written), true);

	// A claim left by a process that no longer exists is not a claim.
	writeFileSync(paths.lock, JSON.stringify({ pid: 999_999, sessionId: "gone", at: Date.now() }));
	assert.equal(holderAlive({ pid: 999_999, sessionId: "gone", at: 0 }), false);
	assert.equal(claimRun(paths, { ...holder, sessionId: "session-c" }), "claimed", "a stale claim is reclaimed");
});

test("gates: two registries never adopt the same run", async (t) => {
	delegateEnv(t, { name: "gate-adopt" });
	const cwd = projectDir(t, "gate-adopt");
	const runId = "dl_adoptclaim_01";
	const paths = runPaths(runId);
	mkdirSync(paths.dir, { recursive: true });
	// A workspace record whose owner is provably dead, so both sessions want it.
	writeJsonOrThrow(paths.spec, {
		version: 1,
		runId,
		goal: "an adoptable goal",
		maxTurns: 5,
		timeoutMinutes: 5,
		deadline: Date.now() + 300_000,
		resultPath: paths.result,
		inboxPath: paths.inbox,
		modelSource: "default",
		thinking: "off",
		cwd,
		sessionCwd: cwd,
		scope: "workspace",
		sessionId: "dead-session",
		createdAt: Date.now() - 60_000,
	});
	writeJsonOrThrow(paths.meta, {
		version: 1,
		runId,
		scope: "workspace",
		status: "running",
		goal: "an adoptable goal",
		cwd,
		sessionCwd: cwd,
		startedAt: Date.now() - 60_000,
		maxTurns: 5,
		timeoutMinutes: 5,
		modelSource: "default",
		containment: "group",
		owner: { pid: 999_999, sessionId: "dead-session" },
	});

	// A sealed verdict, so the record is provably finished rather than merely
	// unobservable: an unprovable record is deliberately never adopted.
	writeJsonOrThrow(paths.state, {
		version: 1,
		runId,
		exit: { exitCode: 0, signal: null, endedAt: Date.now() },
		sealedAt: Date.now(),
	});
	writeJsonOrThrow(paths.result, { version: 1, runId, status: "complete", summary: "done already" });

	const first = registryFor(cwd, "session-first");
	const second = registryFor(cwd, "session-second");
	assert.equal((await first.registry.adoptExisting()).length, 1, "the first session takes the run");
	assert.equal((await second.registry.adoptExisting()).length, 0, "the second does not take it again");
	assert.equal(existsSync(paths.lock), true, "the claim is on disk, so a third process sees it too");
	assert.equal(JSON.parse(readFileSync(paths.lock, "utf8")).sessionId, "session-first");
});

test("gates: a steer message reaches the run and the child reads it", async (t) => {
	delegateEnv(t, { name: "gate-steer", fake: "nap" });
	const cwd = projectDir(t, "gate-steer");
	const { registry } = registryFor(cwd);
	t.after(() => registry.cancelAll("abort"));
	const handle = await registry.start({ goal: "a run to redirect", maxTurns: 5, timeoutMinutes: 5, inlineSettleMs: 0 });
	reapTagged(t, handle.runId);
	await waitFor(() => handle.progress.turns > 0, { label: "the run to start" });

	const sent = await registry.send(handle.runId, "use the other parser", { request: "steer-1", ackMs: 0 });
	assert.equal(sent.ok, true);
	assert.equal(sent.delivery, "queued", "fake-pi writes no receipt, so the message is queued, not delivered");
	assert.equal(sent.seq, 1);
	assert.equal(inboxCount(handle.runId), 1);
	assert.match(readFileSync(runPaths(handle.runId).inbox, "utf8"), /use the other parser/);

	// The same request key with the same text is one message, not two.
	const repeated = await registry.send(handle.runId, "use the other parser", { request: "steer-1", ackMs: 0 });
	assert.equal(repeated.ok, true);
	assert.equal(repeated.seq, 1, "a retry names the line the first attempt wrote");
	assert.equal(inboxCount(handle.runId), 1, "and writes nothing new");
	// The same key for different text is a conflict: answering it with "ok" would
	// report somebody else's message as this one.
	const conflict = await registry.send(handle.runId, "use the third parser", { request: "steer-1", ackMs: 0 });
	assert.equal(conflict.ok, false);
	assert.match(String(conflict.error), /request-conflict/);

	// A settled run takes no more messages: the child is gone, so accepting one
	// would be a message nobody ever reads.
	await registry.cancelRuns({ runIds: [handle.runId], graceMs: 0 });
	const missed = await registry.send(handle.runId, "too late");
	assert.equal(missed.ok, true, "a message to a finished run is an answer, not a failure");
	assert.equal(missed.delivery, "missed");
	assert.equal(missed.seq, null, "nothing was written");
	const missedDirect = await sendToRun(handle.runId, "too late again");
	assert.equal(missedDirect.delivery, "missed");
	assert.equal((await sendToRun("dl_nosuchrun0001", "hello")).ok, false);
	assert.equal((await sendToRun(handle.runId, "   ")).ok, false, "an empty message is not a message");
});

test("gates: the child folds a parent's steer message into its next turn", async (t) => {
	delegateEnv(t, { name: "gate-steer-worker" });
	const dir = projectDir(t, "gate-steer-worker");
	const inbox = join(dir, "inbox.jsonl");
	writeFileSync(inbox, JSON.stringify({ text: "prefer the streaming parser", at: Date.now() }) + "\n");
	const scenario = join(dir, "scenario.json");
	writeFileSync(
		scenario,
		JSON.stringify({
			steps: [
				{ event: "turn_start" },
				{ event: "agent_end", payload: { messages: [{ role: "assistant", content: [{ type: "text", text: "working" }] }] } },
				{ event: "agent_settled", payload: { aborted: false } },
			],
		}),
	);
	const resultPath = join(dir, "result.json");
	const specPath = join(dir, "spec.json");
	writeFileSync(
		specPath,
		JSON.stringify({
			version: 1,
			runId: "dl_steer_worker",
			goal: "worker steer goal",
			maxTurns: 5,
			timeoutMinutes: 5,
			deadline: Date.now() + 300_000,
			resultPath,
			inboxPath: inbox,
			modelSource: "default",
			thinking: "off",
			cwd: dir,
			scope: "session",
			sessionId: "s",
			maxCostUsd: 0,
			createdAt: Date.now(),
		}),
	);
	const run = spawnSync(process.execPath, [join(import.meta.dirname, "fixtures", "worker-host.mjs")], {
		encoding: "utf8",
		timeout: 20_000,
		env: { ...process.env, PI_DELEGATE_SPEC: specPath, PI_DELEGATE_WORKER_SCENARIO: scenario },
	});
	assert.equal(run.status, 0, run.stderr);
	const summary = JSON.parse(run.stdout.trim().split("\n").filter(Boolean).at(-1));
	assert.equal(summary.sent, 2, "one steer delivery and one goal-loop continuation");
	assert.equal(summary.deliveries[0].options.deliverAs, "steer");
	assert.match(summary.deliveries[0].message, /prefer the streaming parser/);
	assert.match(summary.deliveries[0].message, /Message from the delegating agent/);
	assert.equal(summary.deliveries[1].options.deliverAs, "followUp");
	assert.match(summary.deliveries[1].message, /Continue working toward the goal/);
	assert.doesNotMatch(summary.deliveries[1].message, /prefer the streaming parser/);
});

test("gates: the parent's own breaker stops a repeated-call child", async (t) => {
	delegateEnv(t, { name: "gate-parent-breaker", fake: "loop" });
	const handle = await startRun(baseRequest(projectDir(t, "gate-parent-breaker"), { maxTurns: 50 }));
	reapTagged(t, handle.runId);
	t.after(() => handle.cancel("abort", 0));
	await waitFor(() => handle.outcome, { label: "the parent breaker to seal the run", timeoutMs: 8000 });
	assert.equal(handle.outcome?.status, "no_progress");
	assert.match(handle.outcome?.summary ?? "", /repeated the same bash call 6 times/);
});

test("gates: a nested run is told the budget it actually has", () => {
	// A nested run inherits its parent's deadline, which can cut its own
	// timeoutMinutes short. Telling it the number the parent asked for spends the
	// budget on a plan it cannot finish.
	const prompt = buildGoalPrompt({
		version: 1,
		runId: "dl_prompt_0001",
		goal: "a nested goal",
		maxTurns: 10,
		timeoutMinutes: 60,
		deadline: Date.now() + 2 * 60_000,
		resultPath: "/tmp/result.json",
		inboxPath: "/tmp/inbox.jsonl",
		modelSource: "default",
		thinking: "off",
		cwd: "/tmp",
		scope: "session",
		sessionId: "prompt-session",
		maxCostUsd: 0,
		createdAt: Date.now(),
	});
	assert.match(prompt, /at most 10 model turns and 2 minutes/);
});

test("gates: the parent's budget is a runaway net, never tighter than the child's", () => {
	const limits = { maxTurns: 10, deadline: Date.now() + 60_000, maxCostUsd: 1 };
	assert.equal(childBudgetVerdict(limits, { turns: 9, cost: 0, now: Date.now() }), "ok");
	assert.equal(childBudgetVerdict(limits, { turns: 10, cost: 0, now: Date.now() }), "limit", "the child stops exactly at the budget");
	assert.equal(parentBudgetVerdict(limits, { turns: 10, cost: 0, now: Date.now() }), "ok", "the parent still lets the last turn finish");
	assert.equal(parentBudgetVerdict(limits, { turns: 12, cost: 0, now: Date.now() }), "limit", "a runaway loop is stopped");
	assert.equal(parentBudgetVerdict(limits, { turns: 0, cost: 1.5, now: Date.now() }), "cost");
	assert.equal(childBudgetVerdict(limits, { turns: 0, cost: 1.5, now: Date.now() }), "cost");
	assert.equal(childBudgetVerdict(limits, { turns: 0, cost: 0, now: limits.deadline }), "timeout");
	const unlimited = { maxTurns: 0, deadline: 0, maxCostUsd: 0 };
	assert.equal(childBudgetVerdict(unlimited, { turns: 1_000, cost: 0, now: Date.now(), activeMs: 1e12 }), "ok");
	assert.equal(parentBudgetVerdict(unlimited, { turns: 1_000, cost: 0, now: Date.now(), activeMs: 1e12 }), "ok");
});

test("gates: the breakers are one state machine with one set of thresholds", () => {
	const state = emptyBreaker();
	assert.equal(noteToolResult(state, true).kind, "ok");
	assert.equal(noteToolResult(state, false).kind, "ok");
	assert.equal(state.consecutiveErrors, 0, "a success clears the streak");
	for (let index = 0; index < 7; index += 1) noteToolResult(state, true);
	const stop = noteToolResult(state, true);
	assert.equal(stop.kind, "stop");
	assert.equal(stop.status, "no_progress");
	assert.match(stop.reason, /8 consecutive tool calls failed/);

	const repeated = emptyBreaker();
	assert.equal(noteToolCall(repeated, "bash:{}", "bash").kind, "ok");
	assert.equal(noteToolCall(repeated, "bash:{}", "bash").kind, "ok");
	assert.equal(noteToolCall(repeated, "bash:{}", "bash").kind, "warn", "the third identical call is blocked");
	const halted = noteToolCall(repeated, "bash:{}", "bash");
	noteToolCall(repeated, "bash:{}", "bash");
	const sixth = noteToolCall(repeated, "bash:{}", "bash");
	assert.equal(sixth.kind, "stop");
	assert.equal(sixth.status, "no_progress");
	assert.match(sixth.reason, /repeated the same bash call 6 times/);
	assert.equal(halted.kind, "warn");

	const idle = emptyBreaker();
	assert.equal(noteIdleTurn(idle, "same answer", 0).kind, "ok");
	const second = noteIdleTurn(idle, "same answer", 0);
	assert.equal(second.kind, "stop");
	assert.match(second.reason, /two consecutive turns produced the same answer/);
	const talking = emptyBreaker();
	noteIdleTurn(talking, "one", 0);
	assert.equal(noteIdleTurn(talking, "two", 0).kind, "ok", "a changed answer is not a loop");
	assert.equal(noteIdleTurn(talking, "two", 2).kind, "ok", "a turn that used a tool is not idle");
});

test("gates: a record that cannot be parsed is a typed failure, not an undefined", (t) => {
	delegateEnv(t, { name: "gate-records" });
	const dir = projectDir(t, "gate-records");
	const path = join(dir, "record.json");
	assert.equal(readJson(path).kind, "missing");
	writeFileSync(path, "{ not json");
	assert.equal(readJson(path).kind, "malformed");
	writeFileSync(path, JSON.stringify({ version: 99, value: 1 }));
	assert.equal(readJson(path).kind, "version", "a format this code does not implement is refused");
	writeFileSync(path, JSON.stringify({ version: 1, value: 1 }));
	const ok = readJson(path);
	assert.equal(ok.kind, "ok");
	assert.equal(ok.kind === "ok" ? ok.value.value : undefined, 1);
	// A record written before the version field existed still reads.
	writeFileSync(path, JSON.stringify({ value: 2 }));
	assert.equal(readJson(path).kind, "ok");

	const unwritable = join(dir, "no-such-directory", "record.json");
	assert.throws(() => writeJsonOrThrow(unwritable, { version: 1 }), /cannot write/);
	assert.equal(existsSync(unwritable), false);
});

test("gates: delegate_status is a model-facing tool that claims nothing", async (t) => {
	if (!gitAvailable()) return;
	delegateEnv(t, { name: "gate-list", fake: "complete" });
	t.after(() => resetRegistries());
	const seen = { tools: [] };
	/** @type {any} */
	const pi = {
		registerTool(tool) {
			seen.tools.push(tool);
		},
		registerCommand() {},
		on() {},
		getThinkingLevel: () => "off",
		getActiveTools: () => ["codemode"],
		setActiveTools() {},
		sendMessage() {},
	};
	delegateExtension(pi);
	const listTool = seen.tools.find((tool) => tool.name === "delegate_status");
	assert.ok(listTool, "delegate_status is registered");
	const cwd = projectDir(t, "gate-list");
	const ctx = {
		cwd,
		model: undefined,
		sessionManager: { getSessionId: () => "gate-list-session", getSessionFile: () => undefined },
		ui: { setStatus() {}, setWidget() {}, notify() {} },
	};
	const emptiness = await listTool.execute("call-1", {}, undefined, undefined, ctx);
	assert.equal(emptiness.structuredContent.live, 0);
	assert.match(emptiness.content[0].text, /No delegations/);
	assert.match(emptiness.content[0].text, /Run root:/, "a session with no runs reports where records would go");

	const startTool = seen.tools.find((tool) => tool.name === "delegate_start");
	const started = await startTool.execute("call-2", { goal: "a listed goal", options: { maxTurns: 4 } }, undefined, undefined, ctx);
	const runId = started.structuredContent.runId;
	reapTagged(t, runId);
	// The default wait returned the outcome, so the listing has a settled run to
	// show without any second call.
	assert.equal(started.structuredContent.status, "complete");
	const listed = await listTool.execute("call-3", {}, undefined, undefined, ctx);
	assert.equal(listed.structuredContent.runs.length, 1);
	assert.equal(listed.structuredContent.runs[0].runId, runId);
	assert.equal(listed.structuredContent.runs[0].status, "complete");
	assert.equal(listed.structuredContent.runs[0].verified, "not-run");
	assert.equal(listed.structuredContent.outcomes.length, 0, "a listing reports rows, not claimed outcomes");
	assert.equal(existsSync(runPaths(runId).outcome), true);
});

test("gates: delegate_start with a worktree runs the child in its own checkout", { skip: !gitAvailable() }, async (t) => {
	delegateEnv(t, { name: "gate-worktree-run", fake: "complete" });
	const repo = projectDir(t, "gate-worktree-run");
	assert.equal(spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo, encoding: "utf8" }).status, 0);
	writeFileSync(join(repo, "readme.md"), "one\n");
	spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "add", "-A"], { cwd: repo });
	assert.equal(
		spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "one"], { cwd: repo }).status,
		0,
	);
	const handle = await startRun(baseRequest(repo, { worktree: true, inlineSettleMs: 8000 }));
	reapTagged(t, handle.runId);
	const outcome = handle.outcome;
	assert.equal(outcome?.status, "complete");
	assert.equal(outcome?.worktree?.branch, "delegate/" + handle.runId);
	// git reports the resolved repository root, and on macOS /var is a symlink to
	// /private/var, so the comparison goes through realpath on both sides.
	assert.equal(outcome?.worktree?.repo, realpathSync(repo));
	assert.equal(outcome?.worktree?.path, worktreePath(handle.runId));
	// The child ran in the checkout, not in the shared tree.
	const spec = JSON.parse(readFileSync(runPaths(handle.runId).spec, "utf8"));
	assert.equal(spec.cwd, worktreePath(handle.runId));
	assert.equal(spec.worktree.path, worktreePath(handle.runId));
	t.after(() => spawnSync("git", ["worktree", "prune"], { cwd: repo }));
});

test("gates: a worktree outcome exports an applicable patch and resume reuses the checkout", { skip: !gitAvailable() }, async (t) => {
	delegateEnv(t, { name: "gate-worktree-integration", fake: "worktree" });
	const repo = projectDir(t, "gate-worktree-integration");
	assert.equal(spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo }).status, 0);
	writeFileSync(join(repo, "readme.md"), "one\n");
	spawnSync("git", ["add", "-A"], { cwd: repo });
	assert.equal(spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "one"], { cwd: repo }).status, 0);

	const first = await startRun(baseRequest(repo, { worktree: true, inlineSettleMs: 8000 }));
	reapTagged(t, first.runId);
	assert.equal(first.outcome?.status, "complete");
	const integration = first.outcome?.integration;
	assert.equal(integration?.clean, false, "the child's uncommitted artifact is reported");
	assert.match(integration?.status ?? "", /artifact\.txt/);
	assert.ok(integration?.patchPath && existsSync(integration.patchPath), "a durable patch is exported");
	assert.equal(integration?.applyCheck?.ok, true, integration?.applyCheck?.output);
	const applied = spawnSync("git", ["apply", integration.patchPath], { cwd: repo, encoding: "utf8" });
	assert.equal(applied.status, 0, applied.stderr);
	assert.equal(readFileSync(join(repo, "artifact.txt"), "utf8"), "from the child\n");

	const second = await startRun(baseRequest(repo, { resumeFrom: first.runId, inlineSettleMs: 8000 }));
	reapTagged(t, second.runId);
	const resumedSpec = JSON.parse(readFileSync(runPaths(second.runId).spec, "utf8"));
	assert.equal(resumedSpec.resumedFrom, first.runId);
	assert.equal(resumedSpec.cwd, worktreePath(first.runId), "resume cannot silently move back to the shared tree");
	assert.equal(resumedSpec.worktree.path, worktreePath(first.runId));
	assert.equal(resumedSpec.resumeSession, "/tmp/fake-pi-session.jsonl");
	t.after(() => spawnSync("git", ["worktree", "prune"], { cwd: repo }));
});

test("gates: a worktree report keeps the status git wrote, leading space and all", { skip: !gitAvailable() }, (t) => {
	delegateEnv(t, { name: "gate-worktree-status" });
	const repo = projectDir(t, "gate-worktree-status");
	assert.equal(spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo }).status, 0);
	writeFileSync(join(repo, "tracked.txt"), "base\n");
	spawnSync("git", ["add", "-A"], { cwd: repo });
	assert.equal(
		spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "base"], { cwd: repo }).status,
		0,
	);
	const runId = "dl_statuskeep_1";
	const worktree = createWorktree(runId, repo);
	t.after(() => spawnSync("git", ["worktree", "prune"], { cwd: repo }));
	// An unstaged edit to a tracked file. Porcelain writes it as " M path": the
	// leading space is the index column, and "M  path" is a *staged* change. A
	// trim on the way out rewrote one into the other for whoever integrates.
	writeFileSync(join(worktree.path, "tracked.txt"), "edited\n");

	const integration = exportWorktreeIntegration(worktree, projectDir(t, "gate-worktree-status-run"));
	assert.equal(integration.clean, false);
	assert.equal(integration.status, " M tracked.txt", "the index/worktree columns survive the report");
	assert.match(integration.diffStat, /tracked\.txt/);
});

test("gates: a worktree gives the child its own checkout and records it", { skip: !gitAvailable() }, (t) => {
	delegateEnv(t, { name: "gate-worktree" });
	const repo = projectDir(t, "gate-worktree");
	const init = spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo, encoding: "utf8" });
	assert.equal(init.status, 0, init.stderr);
	writeFileSync(join(repo, "readme.md"), "one\n");
	assert.equal(
		spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "add", "-A"], { cwd: repo }).status,
		0,
	);
	assert.equal(
		spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "one"], { cwd: repo }).status,
		0,
	);
	assert.equal(repositoryRoot(repo), realpathSync(repo));

	const runId = "dl_worktree_01";
	const worktree = createWorktree(runId, repo);
	assert.equal(worktree.path, worktreePath(runId), "the checkout lives under the record root");
	assert.equal(worktree.branch, "delegate/" + runId);
	assert.equal(existsSync(join(worktree.path, "readme.md")), true, "the checkout has the tree");
	// Parallel children can now write without fighting over one working tree.
	writeFileSync(join(worktree.path, "child.txt"), "mine\n");
	assert.equal(existsSync(join(repo, "child.txt")), false, "the repository is untouched");

	assert.equal(removeWorktree(worktree), false, "a dirty checkout is not removed: it holds the child's work");
	spawnSync("git", ["checkout", "--", "."], { cwd: worktree.path });
	spawnSync("git", ["clean", "-qfd"], { cwd: worktree.path });
	assert.equal(removeWorktree(worktree), true, "a clean checkout is removed when cleanup is asked for");
	t.after(() => {
		spawnSync("git", ["worktree", "prune"], { cwd: repo });
	});

	// A directory that is not a repository cannot give a worktree, and the
	// failure is named rather than silently downgraded.
	assert.throws(() => createWorktree("dl_worktree_02", join(tmpdir(), "not-a-repo-" + process.pid)), /git repository/);
});
