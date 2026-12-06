/**
 * Failure tests: the paths where a run ends without a verdict.
 *
 * Three of them are invisible from the normal lifecycle. A wall-clock deadline
 * that the parent enforces, a supervisor killed from outside its own tree, and a
 * child that exits cleanly without ever answering the question. Each one must
 * produce a status that says what happened, and none may look like success.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";

import { startRun } from "../src/run.ts";
import { runPaths } from "../src/spawn.ts";
import { delegateEnv, napPids, pidAlive, waitFor } from "./support.mjs";

const baseRequest = (overrides = {}) => ({
	goal: "failure fixture goal",
	maxTurns: 10,
	timeoutMinutes: 5,
	model: "faux/faux-1",
	modelSource: "explicit",
	thinking: "off",
	cwd: tmpdir(),
	scope: "session",
	sessionId: "failure-session",
	inlineSettleMs: 0,
	...overrides,
});

/** A run that cannot outlive its test, even when an assertion fails first. */
async function startTracked(t, request) {
	const handle = await startRun(request);
	t.after(async () => {
		try {
			await handle.cancel("abort", 0);
		} catch {
			// the run already ended
		}
	});
	return handle;
}

test("timeout: the parent's backstop ends a silent run as timeout", async (t) => {
	// Active time is the budget, and a silent child spends none of it: the nap
	// grandchild produces no event, no log growth and no CPU progress, so the
	// active budget cannot fire no matter how long it sits there. The backstop is
	// the net that catches it, and its grace is the only thing standing between
	// this run and forever, so the test drives it directly.
	process.env.PI_DELEGATE_BACKSTOP_GRACE_MS = "0";
	delegateEnv(t, { name: "timeout", fake: "nap" });
	// The schema caps timeoutMinutes at 1, so the deadline is exercised directly.
	const handle = await startTracked(t, baseRequest({ timeoutMinutes: 1 / 60 }));
	await waitFor(() => napPids(handle.runId).length > 0, { label: "the grandchild to start" });

	// Bounded, so a regression fails here instead of hanging the suite: a run that
	// nobody ends is the defect this test exists to catch.
	const outcome = await waitFor(() => handle.outcome, { timeoutMs: 30_000, label: "the parent to end the run" });
	assert.equal(outcome.status, "timeout", "the backstop, not the child, ended the run");
	assert.deepEqual(outcome.leakedPids ?? [], [], "a timeout still fences the tree");
	assert.deepEqual(napPids(handle.runId), [], "and proves it gone");
});

test("timeout: the child's own deadline is enforced inside the child", async (t) => {
	delegateEnv(t, { name: "child-deadline" });
	// The worker test covers the worker's rule; this covers the spec it is given:
	// the deadline the parent writes is the one the child reads.
	const handle = await startTracked(t, baseRequest({ timeoutMinutes: 5 }));
	const outcome = await handle.done;
	assert.equal(outcome.status, "complete");
	const spec = JSON.parse(readFileSync(runPaths(handle.runId).spec, "utf8"));
	assert.ok(spec.deadline > Date.now(), "the deadline is absolute epoch milliseconds");
	assert.ok(Math.abs(spec.deadline - spec.createdAt - 5 * 60_000) < 5_000, "and it is the wall-clock budget");
});

test("failure: a supervisor killed from outside leaves an error, not a hang", { skip: process.platform !== "linux" }, async (t) => {
	delegateEnv(t, { name: "supervisor-killed", fake: "nap" });
	const handle = await startTracked(t, baseRequest({ timeoutMinutes: 5 }));
	await waitFor(() => napPids(handle.runId).length > 0, { label: "the grandchild to start" });
	const meta = JSON.parse(readFileSync(runPaths(handle.runId).meta, "utf8"));
	assert.ok(meta.identity, "the supervisor identity was recorded at admission");

	// Kill the supervisor alone: the child and its grandchild keep running and
	// nothing seals exit.json, which is exactly the case the liveness check is for.
	process.kill(meta.identity.pid, "SIGKILL");
	await waitFor(() => !pidAlive(meta.identity.pid), { label: "the supervisor to die" });

	const outcome = await handle.done;
	assert.equal(outcome.status, "error", "a run that lost its supervisor did not succeed");
	assert.ok(outcome.summary.length > 0, "the last thing the child said is still reported");
	await waitFor(() => napPids(handle.runId).length === 0, { label: "the tree to be fenced" });
});

test("failure: a clean exit with no verdict is an error, never a success", async (t) => {
	delegateEnv(t, { name: "noop", fake: "noop" });
	const handle = await startTracked(t, baseRequest());
	const outcome = await handle.done;
	assert.equal(outcome.exitCode, 0, "the child exited cleanly");
	assert.equal(outcome.status, "error", "and a clean exit is not a completed goal");
	assert.match(outcome.summary, /no summary/i);
});
