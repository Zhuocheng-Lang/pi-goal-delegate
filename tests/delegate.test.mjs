/**
 * Tests for the delegate lifecycle. No model and no network: the child is the
 * fake-pi fixture, which emits a real JSON event stream and seals a real verdict.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";

import { addUsage, emptyProgress, emptyUsage, formatDuration, formatUsage } from "../src/contract.ts";
import { foldText } from "../src/events.ts";
import { claimHandoff, publishHandoff, RunRegistry } from "../src/registry.ts";
import { readMetaFile, startRun, stateExit } from "../src/run.ts";
import { mergeTools, runPaths } from "../src/spawn.ts";
import { delegateEnv, napPids, pidAlive, waitFor, writeWorkspaceRun } from "./support.mjs";

/**
 * Longer than the registry's 150ms coalescing window, so "nothing arrived" is
 * a real observation rather than a race with delivery.
 */
const QUIET_MS = 400;

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/** The record the fake child emits about the environment it was started with. */
function readProbe(runId) {
	const events = readFileSync(runPaths(runId).events, "utf8").split("\n").filter(Boolean);
	for (const line of events) {
		const record = JSON.parse(line);
		if (record.type === "env_probe") return record;
	}
	throw new Error("the child emitted no environment probe");
}

/**
 * The request every lifecycle test starts from.
 *
 * @param {Partial<import("../src/run.ts").StartRequest>} overrides
 * @returns {import("../src/run.ts").StartRequest}
 */
const baseRequest = (overrides = {}) => ({
	goal: "fixture goal",
	doneWhen: "the fixture wrote a complete result",
	maxTurns: 10,
	timeoutMinutes: 5,
	model: "faux/faux-1",
	modelSource: "explicit",
	thinking: "off",
	cwd: tmpdir(),
	scope: "session",
	sessionId: "test-session",
	inlineSettleMs: 0,
	...overrides,
});

/**
 * A registry whose runs cannot outlive the test.
 *
 * Without the cleanup a failing assertion leaves a live child and its watch
 * timer behind, and the test file never exits.
 */
function fakeRegistry(t, host = {}) {
	const deliveries = [];
	const registry = new RunRegistry({
		sessionId: "test-session",
		cwd: tmpdir(),
		thinking: "off",
		parentModel: "faux/faux-1",
		activeTools: ["codemode"],
		deliver: (message) => deliveries.push(message),
		refresh: () => {},
		...host,
	});
	t.after(() => registry.cancelAll("abort"));
	return { registry, deliveries };
}

test("events: real turns, usage and last text come from the child stream", () => {
	const progress = emptyProgress();
	const log = [
		JSON.stringify({ type: "session", id: "s1" }),
		JSON.stringify({ type: "agent_start" }),
		JSON.stringify({ type: "turn_start" }),
		JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first" }], usage: { input: 100, output: 10, cacheRead: 5, totalTokens: 115, cost: { total: 0.5 } } } }),
		JSON.stringify({ type: "turn_end" }),
		JSON.stringify({ type: "turn_start" }),
		JSON.stringify({ type: "tool_execution_start", toolName: "bash" }),
		JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "second" }], usage: { input: 200, output: 20, cacheRead: 0, totalTokens: 220, cost: { input: 1 } } } }),
		JSON.stringify({ type: "message_update", usage: { input: 9999, output: 9999, cost: { total: 99 } } }),
		JSON.stringify({ type: "compaction_end", result: { usage: { input: 50, output: 5, totalTokens: 55, cost: { total: 0.25 } } } }),
		"{ this is not json",
		JSON.stringify({ type: "agent_settled", aborted: false }),
	].join("\n");
	const folded = foldText(log, progress);
	assert.equal(progress.turns, 2, "turn_start is the turn counter, not agent_start");
	assert.equal(progress.toolCalls, 1);
	assert.equal(progress.usage.input, 350);
	assert.equal(progress.usage.output, 35);
	assert.equal(progress.usage.totalTokens, 390);
	assert.equal(Number(progress.usage.cost.toFixed(4)), 0.75, "cost.total only, and message_update never double counts");
	assert.equal(progress.lastText, "second");
	assert.equal(progress.sessionId, "s1");
	assert.equal(progress.settledOnce, true);
	assert.equal(folded.malformed, 1);
});

test("usage: provider shape and normalised shape fold the same way", () => {
	const provider = emptyUsage();
	addUsage(provider, { input: 10, output: 2, cacheRead: 3, totalTokens: 15, cost: { total: 0.5 } });
	assert.equal(provider.cost, 0.5);
	const normalised = emptyUsage();
	addUsage(normalised, { input: 10, output: 2, cacheRead: 3, totalTokens: 15, cost: 0.5 });
	assert.equal(normalised.cost, 0.5, "a child result read back is already normalised");
	assert.equal(formatUsage({ input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 1500, cost: 0.25 }), "1.5k tokens · $0.25");
	assert.equal(formatDuration(1100_000), "18m20s");
});

test("tools: the protocol tools and codemode survive an absolute allowlist", () => {
	assert.equal(mergeTools(undefined, ["codemode"]), undefined);
	assert.equal(mergeTools("read,bash", ["codemode"]), "read,bash,delegate_complete,delegate_blocked,codemode");
	assert.equal(mergeTools("read,bash", []), "read,bash,delegate_complete,delegate_blocked");
	assert.equal(mergeTools("+bash", ["codemode"]), "+bash,+delegate_complete,+delegate_blocked");
});

test("lifecycle: start returns before the goal finishes, then the verdict lands", async (t) => {
	delegateEnv(t, { name: "complete" });
	const started = Date.now();
	const handle = await startRun(baseRequest({ inlineSettleMs: 0 }));
	assert.ok(Date.now() - started < 1500, "admission is not the goal");
	assert.notEqual(handle.status, "complete");
	assert.equal(handle.maxTurns, 10);
	assert.equal(handle.model, "faux/faux-1");
	const outcome = await handle.done;
	assert.equal(outcome.status, "complete");
	assert.equal(outcome.turns, 3);
	assert.equal(outcome.toolCalls, 3);
	assert.equal(outcome.evidence, "fake-pi wrote a result with evidence");
	assert.equal(outcome.sessionFile, "/tmp/fake-pi-session.jsonl");
	assert.equal(outcome.usage.input, 3000);
	assert.equal(Number(outcome.usage.cost.toFixed(5)), 0.00375);
	assert.equal(outcome.containment, "fence");
	const paths = runPaths(outcome.runId);
	assert.ok(existsSync(paths.state), "the supervisor seals one state record");
	assert.ok(stateExit(paths)?.exitCode === 0, "and that record carries the exit");
	assert.ok(existsSync(paths.result), "the child seals a verdict");
	assert.ok(existsSync(paths.outcome), "the parent seals an outcome");
	const meta = JSON.parse(readFileSync(paths.meta, "utf8"));
	assert.equal(meta.status, "complete");
	assert.ok(meta.identity && meta.identity.bootId, "supervisor identity is recorded");
	const events = readFileSync(paths.events, "utf8").trim().split("\n");
	assert.ok(events.length > 5, "the child stream is durable");
	// No supervisor outlives its sealed outcome. A live one would hold the owner
	// descriptor and keep a print-mode parent from exiting.
	const supervisorPid = meta.identity.pid;
	await waitFor(() => !pidAlive(supervisorPid), { label: "the supervisor to exit after sealing exit.json" });
});

test("lifecycle: the inline window returns a settle without a second message", async (t) => {
	delegateEnv(t, { name: "inline" });
	const handle = await startRun(baseRequest({ inlineSettleMs: 8000 }));
	assert.equal(handle.outcome?.settledInline, true);
	assert.equal(handle.outcome?.status, "complete");
});

test("lifecycle: a turn limit is a limit, and the verdict is authoritative", async (t) => {
	delegateEnv(t, { name: "limit", fake: "limit" });
	const handle = await startRun(baseRequest());
	const outcome = await handle.done;
	assert.equal(outcome.status, "limit");
	assert.equal(outcome.turns, 5);
	assert.equal(outcome.evidence, undefined);
});

test("lifecycle: a crashed child is an error, never a success", async (t) => {
	delegateEnv(t, { name: "crash", fake: "crash" });
	const handle = await startRun(baseRequest());
	const outcome = await handle.done;
	assert.equal(outcome.status, "error");
	assert.equal(outcome.exitCode, 3);
	assert.ok(outcome.summary.length > 0);
});

test("cancel: a grandchild that outlives its parent is fenced and verified gone", async (t) => {
	delegateEnv(t, { name: "cancel", fake: "nap" });
	const handle = await startRun(baseRequest({ timeoutMinutes: 5 }));
	await waitFor(() => napPids(handle.runId).length > 0, { label: "the grandchild to start" });
	const outcome = await handle.cancel("abort");
	assert.equal(outcome.status, "aborted");
	// A cancel owns its own settle. When the watcher won that race the outcome was
	// sealed before the ladder measured anything, and the verdict was undefined.
	assert.ok(outcome.containmentVerdict, "a cancel always measures containment: " + String(outcome.containmentVerdict));
	assert.deepEqual(outcome.leakedPids ?? [], [], "the fence proved absence");
	assert.deepEqual(napPids(handle.runId), [], "no grandchild survived");
});

test("cancel: the grace period is the caller's, not a constant", async (t) => {
	delegateEnv(t, { name: "grace", fake: "stubborn" });
	const { registry } = fakeRegistry(t);
	const runs = [];
	for (const goal of ["grace zero", "grace long"]) {
		runs.push(
			await registry.start({ goal, maxTurns: 5, timeoutMinutes: 5, model: "faux/faux-1", inlineSettleMs: 0, allowSharedWrite: true }),
		);
	}
	await waitFor(() => runs.every((handle) => napPids(handle.runId).length > 0), { label: "both grandchildren" });
	const [quick, slow] = runs;

	// stubborning ignores SIGTERM, so exit.json never appears during the grace
	// period: the elapsed time is the grace period, and nothing else.
	const startedQuick = Date.now();
	const quickResult = await registry.cancelRuns({ runIds: [quick.runId], graceMs: 0 });
	const quickMs = Date.now() - startedQuick;
	assert.equal(quickResult.outcomes[0].status, "aborted");
	assert.deepEqual(quickResult.outcomes[0].leakedPids ?? [], [], "the fence still proves absence");
	assert.equal(quickResult.containment, "gone", "the fence proved absence and said so");

	const startedSlow = Date.now();
	const slowResult = await registry.cancelRuns({ runIds: [slow.runId], graceMs: 600 });
	const slowMs = Date.now() - startedSlow;
	assert.equal(slowResult.outcomes[0].status, "aborted");
	assert.ok(quickMs < 600, "a zero grace must not wait out the grace period (" + quickMs + "ms)");
	assert.ok(slowMs >= 600, "graceMs must reach the cancellation ladder (" + slowMs + "ms)");
});

test("registry: shutdown reaps session runs and leaves workspace runs alone", async (t) => {
	delegateEnv(t, { name: "scope-reap", fake: "nap" });
	const { registry } = fakeRegistry(t);
	const sessionRun = await registry.start({ goal: "session run", maxTurns: 5, timeoutMinutes: 5, inlineSettleMs: 0 });
	const workspaceRun = await registry.start({
		goal: "workspace run",
		maxTurns: 5,
		timeoutMinutes: 5,
		scope: "workspace",
		inlineSettleMs: 0,
		allowSharedWrite: true,
	});
	await waitFor(() => napPids(sessionRun.runId).length > 0 && napPids(workspaceRun.runId).length > 0, {
		label: "both children to start",
	});

	await registry.cancelSessionRuns();
	assert.equal(sessionRun.outcome?.status, "aborted", "a session run dies with its session");
	assert.equal(workspaceRun.outcome, undefined, "a workspace run is not reaped by a session shutdown");
	// The invariant is "the workspace tree is still alive", not "exactly one
	// process still matches the fixture's marker": a count pins the fixture, and a
	// second matching pid is not the failure this test exists to catch. The
	// supervisor's own pid is the precise question, so ask it.
	const workspaceSupervisor = readMetaFile(workspaceRun.runId)?.identity?.pid;
	if (workspaceSupervisor) {
		assert.ok(pidAlive(workspaceSupervisor), "the workspace supervisor is still alive after a session shutdown");
	}
	const surviving = napPids(workspaceRun.runId);
	assert.ok(surviving.length >= 1, "the workspace child survived, pids=" + JSON.stringify(surviving));

	await registry.cancelAll("abort");
	assert.equal(workspaceRun.outcome?.status, "aborted");
});

test("registry: an awaited settle is not announced again", async (t) => {
	delegateEnv(t, { name: "claimed" });
	const { registry, deliveries } = fakeRegistry(t);
	const handle = await registry.start({ goal: "g", maxTurns: 5, timeoutMinutes: 5, model: "faux/faux-1", inlineSettleMs: 0 });
	const result = await registry.awaitRuns({ runIds: [handle.runId], waitMs: 20_000 });
	assert.equal(result.outcomes.length, 1);
	assert.equal(result.outcomes[0].status, "complete");
	await sleep(QUIET_MS);
	assert.equal(deliveries.length, 0, "the await reported it, so nothing is queued");
	const again = await registry.awaitRuns({ runIds: [handle.runId], waitMs: 0 });
	assert.equal(again.outcomes.length, 1, "a terminal run stays readable");
});

test("registry: an aborted wait leaves the run and its record alone", async (t) => {
	delegateEnv(t, { name: "aborted-wait", fake: "nap" });
	const { registry, deliveries } = fakeRegistry(t);
	const handle = await registry.start({ goal: "abort the waiter", maxTurns: 5, timeoutMinutes: 5, inlineSettleMs: 0 });
	await waitFor(() => napPids(handle.runId).length > 0, { label: "the grandchild to start" });

	const controller = new AbortController();
	const waiting = registry.awaitRuns({ runIds: [handle.runId], waitMs: 20_000, signal: controller.signal });
	setTimeout(() => controller.abort(), 50);
	const result = await waiting;
	assert.equal(result.timedOutWaiting, false, "a cancelled wait is not a deadline");
	assert.match(String(result.note), /cancelled/, "the caller is told the wait ended, not the run");
	assert.equal(result.stillRunning.length, 1, "the run is untouched");
	assert.equal(handle.outcome, undefined, "no verdict was invented for a cancelled wait");

	const cancelled = await registry.cancelRuns({ runIds: [handle.runId], graceMs: 0 });
	assert.equal(cancelled.outcomes[0].status, "aborted");
	await sleep(QUIET_MS);
	assert.equal(deliveries.length, 0, "a cancel reports itself; it does not also queue a message");
});

test("registry: an aborted inline wait still delivers the completion", async (t) => {
	delegateEnv(t, { name: "aborted-inline" });
	const { registry, deliveries } = fakeRegistry(t);
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 50);
	// The window is open long enough for the fake child to settle inside it; the
	// abort ends the wait first, which is the case that used to lose the message.
	const handle = await registry.start({
		goal: "settles after the abort",
		maxTurns: 5,
		timeoutMinutes: 5,
		model: "faux/faux-1",
		inlineSettleMs: 8000,
		signal: controller.signal,
	});
	assert.equal(handle.outcome, undefined, "the wait ended before the child did");
	await handle.done;
	assert.equal(handle.outcome?.status, "complete", "the child finished on its own");
	await waitFor(() => deliveries.length === 1, { label: "the completion the aborted wait did not swallow" });
	assert.match(deliveries[0].content, /complete/);
});

test("registry: a settle racing an aborted inline wait is still delivered", async (t) => {
	delegateEnv(t, { name: "aborted-inline-race" });
	const controller = new AbortController();
	// onSettle refreshes the host before it resolves done. Aborting there puts
	// the signal and the outcome in the same start() continuation deterministically.
	const { registry, deliveries } = fakeRegistry(t, { refresh: () => controller.abort() });
	const handle = await registry.start({
		goal: "settles as the wait aborts",
		maxTurns: 5,
		timeoutMinutes: 5,
		inlineSettleMs: 8000,
		signal: controller.signal,
	});
	assert.equal(controller.signal.aborted, true);
	assert.equal(handle.outcome?.status, "complete");
	await waitFor(() => deliveries.length === 1, { label: "the completion the aborted caller could not receive" });
});

test("registry: a settle racing an aborted status wait is still delivered", async (t) => {
	delegateEnv(t, { name: "aborted-status-race" });
	const controller = new AbortController();
	let armed = false;
	const { registry, deliveries } = fakeRegistry(t, {
		refresh: () => {
			if (armed) controller.abort();
		},
	});
	const handle = await registry.start({ goal: "abort the status waiter at settle", maxTurns: 5, timeoutMinutes: 5, inlineSettleMs: 0 });
	assert.equal(handle.outcome, undefined, "the waiter is installed before the fixture settles");
	armed = true;
	const result = await registry.awaitRuns({ runIds: [handle.runId], waitMs: 20_000, signal: controller.signal });
	assert.match(String(result.note), /cancelled/);
	assert.equal(result.outcomes.length, 1, "the settle raced the abort");
	await waitFor(() => deliveries.length === 1, { label: "the completion the aborted status caller could not receive" });
});

test("registry: two settles coalesce into one message", async (t) => {
	delegateEnv(t, { name: "coalesce" });
	const { registry, deliveries } = fakeRegistry(t);
	// Two writers in one checkout: this case is about coalescing, so it opts into
	// the shared tree explicitly instead of taking a worktree per run.
	const a = await registry.start({ goal: "a", maxTurns: 5, timeoutMinutes: 5, model: "faux/faux-1", inlineSettleMs: 0, allowSharedWrite: true });
	const b = await registry.start({ goal: "b", maxTurns: 5, timeoutMinutes: 5, model: "faux/faux-1", inlineSettleMs: 0, allowSharedWrite: true });
	const snapshot = await registry.awaitRuns({ runIds: [a.runId, b.runId], waitMs: 0 });
	assert.equal(snapshot.stillRunning.length, 2, "waitMs 0 is a snapshot");
	await waitFor(() => deliveries.length >= 1, { label: "the coalesced completion message" });
	assert.equal(deliveries.length, 1, "one wake-up for two settles");
	assert.ok(deliveries[0].content.includes(a.runId));
	assert.ok(deliveries[0].content.includes(b.runId));
});

test("registry: one ordinary completion is delivered in full without an await hint", async (t) => {
	delegateEnv(t, { name: "full-completion" });
	const { registry, deliveries } = fakeRegistry(t);
	const handle = await registry.start({ goal: "complete inline", maxTurns: 5, timeoutMinutes: 5, inlineSettleMs: 0 });
	await handle.done;
	await waitFor(() => deliveries.length === 1, { label: "the completion message" });
	assert.match(deliveries[0].content, /fake-pi wrote a result with evidence/);
	assert.match(deliveries[0].content, /Verified|Not verified/);
	assert.doesNotMatch(deliveries[0].content, /Call delegate_await/, "a complete small verdict needs no follow-up read");
});

test("registry: the status line counts runs instead of showing one of them", async (t) => {
	delegateEnv(t, { name: "status", fake: "nap" });
	const { registry } = fakeRegistry(t);
	assert.equal(registry.statusLine(), undefined, "an idle session has no footer");

	const first = await registry.start({ goal: "first", maxTurns: 5, timeoutMinutes: 5, inlineSettleMs: 0 });
	await waitFor(() => napPids(first.runId).length > 0, { label: "the first child" });
	assert.match(registry.statusLine() ?? "", /^delegate 0\/5 turns/, "one run shows its own progress");

	const second = await registry.start({ goal: "second", maxTurns: 5, timeoutMinutes: 5, inlineSettleMs: 0, allowSharedWrite: true });
	await waitFor(() => napPids(second.runId).length > 0, { label: "the second child" });
	assert.equal(registry.statusLine(), "delegate: 2 running", "several runs collapse to a count");

	await registry.cancelAll("abort");
	assert.equal(registry.statusLine(), undefined, "the footer clears when nothing runs");
});

test("registry: a workspace record with unprovable liveness is lost, once", async (t) => {
	delegateEnv(t, { name: "adopt" });
	const runId = "dl_testlost_0001";
	const paths = writeWorkspaceRun({ runId, cwd: tmpdir() });
	const { registry, deliveries } = fakeRegistry(t);
	const adopted = await registry.adoptExisting();
	assert.deepEqual(adopted, [], "an unprovable run is not adopted");
	const outcome = JSON.parse(readFileSync(paths.outcome, "utf8"));
	assert.equal(outcome.status, "lost");
	await waitFor(() => deliveries.length === 1, { label: "the lost record to be surfaced" });
	await registry.adoptExisting();
	await sleep(QUIET_MS);
	assert.equal(deliveries.length, 1, "a settled record is surfaced once");
});

test("registry: a run is admitted before the inline window closes", async (t) => {
	delegateEnv(t, { name: "inline-visible", fake: "nap" });
	const { registry } = fakeRegistry(t);
	let returned = false;
	const pending = registry.start({ goal: "still starting", maxTurns: 5, timeoutMinutes: 5, inlineSettleMs: 8000 });
	void pending.then(() => {
		returned = true;
	});

	await waitFor(() => registry.list().length === 1, { label: "the handle to be registered", timeoutMs: 5000 });
	assert.equal(returned, false, "the inline window is still open");
	assert.match(String(registry.statusLine()), /^delegate 0\/5 turns/, "and the footer already counts it");

	// Cancel is possible during the window too: the handle is claimable.
	await registry.cancelRuns({ runIds: registry.list().map((handle) => handle.runId), graceMs: 0 });
	const handle = await pending;
	assert.equal(handle.outcome?.status, "aborted");
});

test("registry: an inline settle is reported once, in the return value", async (t) => {
	delegateEnv(t, { name: "inline-settle" });
	const { registry, deliveries } = fakeRegistry(t);
	const handle = await registry.start({
		goal: "settles immediately",
		maxTurns: 5,
		timeoutMinutes: 5,
		model: "faux/faux-1",
		inlineSettleMs: 8000,
	});
	assert.equal(handle.outcome?.settledInline, true);
	await sleep(QUIET_MS);
	assert.equal(deliveries.length, 0, "the caller was told inline, so nothing is also queued");
});

test("records: a run directory and its files are private to this user", async (t) => {
	delegateEnv(t, { name: "modes" });
	const handle = await startRun(baseRequest());
	await handle.done;
	const paths = runPaths(handle.runId);
	assert.equal(statSync(paths.dir).mode & 0o777, 0o700, "the run directory is 0700");
	assert.equal(statSync(paths.meta).mode & 0o777, 0o600, "records are written 0600");
	assert.equal(statSync(paths.events).mode & 0o777, 0o600, "the child event log is 0600 too");
});

test("env: a variable named in PI_DELEGATE_ENV_DROP never reaches the child", async (t) => {
	delegateEnv(t, { name: "env-dropped" });
	process.env.DELEGATE_TEST_SECRET = "leaked";
	process.env.PI_DELEGATE_ENV_DROP = " DELEGATE_TEST_SECRET , ";
	const handle = await startRun(baseRequest());
	await handle.done;
	assert.equal(readProbe(handle.runId).secret, null, "the named variable was withheld");
});

test("env: an unnamed variable is inherited, which is how the child authenticates", async (t) => {
	delegateEnv(t, { name: "env-kept" });
	process.env.DELEGATE_TEST_SECRET = "inherited";
	const handle = await startRun(baseRequest());
	await handle.done;
	assert.equal(readProbe(handle.runId).secret, "inherited");
});

test("reload: the handoff returns the same registry and then forgets it", async (t) => {
	delegateEnv(t, { name: "reload" });
	const { registry, deliveries } = fakeRegistry(t);
	const cwd = tmpdir();
	publishHandoff(registry, cwd);
	const claimed = claimHandoff("test-session", cwd);
	assert.equal(claimed, registry, "handles survive /reload");
	assert.equal(claimHandoff("test-session", cwd), undefined, "the slot is claimed once");
	assert.equal(deliveries.length, 0);
});

test("reload: a slot nobody claims expires into cancellation", async (t) => {
	delegateEnv(t, { name: "handoff-ttl", fake: "nap" });
	const { registry } = fakeRegistry(t);
	const cwd = tmpdir();
	const handle = await registry.start({ goal: "orphaned by a lost reload", maxTurns: 5, timeoutMinutes: 5, inlineSettleMs: 0 });
	await waitFor(() => napPids(handle.runId).length > 0, { label: "the grandchild to start" });

	publishHandoff(registry, cwd, 100);
	await waitFor(() => handle.outcome !== undefined, { label: "the orphaned run to be cancelled" });
	assert.equal(handle.outcome?.status, "aborted", "an unclaimed run is not left unowned");
	assert.equal(claimHandoff("test-session", cwd), undefined, "an expired slot is not claimable");
});
