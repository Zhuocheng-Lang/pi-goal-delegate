/**
 * Regressions for the 0.4.0 code review.
 *
 * Each test here pins one defect that the review found by reading the code, and
 * that the suite did not catch because the unit-level path differed from the
 * path a caller takes:
 *
 * 1. The `blocked` recovery hint wrote the answer into `options.context`, which
 *    is the context mode; the recommended call threw.
 * 2. The active clock replaced the deadline timer and nothing else watched a
 *    silent run, so a child blocked in one call held its slot forever.
 * 3. The mutation report listed the workspace instead of diffing it, so a
 *    checkout that was already dirty let a run that did nothing pass
 *    `expectChanges`.
 * 4. Two `Promise.all` starts in one checkout both passed the writer guard,
 *    because neither had a handle yet.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { emptyAwakeClock, noteAwake } from "../src/contract.ts";
import { mutationReport, mutationsObserved, snapshotWorkspace } from "../src/mutations.ts";
import { RunRegistry } from "../src/registry.ts";
import { transitionHints } from "../src/run.ts";
import { delegateEnv, projectDir } from "./support.mjs";

const hasGit = (() => {
	try {
		execFileSync("git", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

/** A terminal outcome with just enough shape for the hint formatter. */
function outcome(overrides) {
	return {
		version: 1,
		runId: "dl_review_01",
		runDir: "/tmp/dl_review_01",
		goal: "g",
		status: "blocked",
		turns: 3,
		maxTurns: 150,
		toolCalls: 1,
		durationMs: 1000,
		summary: "s",
		needs: "the target Node version",
		model: undefined,
		modelSource: "default",
		verified: "not-run",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
		exitCode: null,
		signal: null,
		containment: "fence",
		...overrides,
	};
}

/** A repository that had a commit and then had a file edited by the caller. */
function repoWithCallerDirt(t, name) {
	const dir = projectDir(t, name);
	execFileSync("git", ["init", "-q"], { cwd: dir });
	writeFileSync(join(dir, "tracked.txt"), "base\n");
	execFileSync("git", ["add", "."], { cwd: dir });
	execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "init"], { cwd: dir });
	// Uncommitted, and not the run's: this is what the caller had in the tree when
	// the delegation was admitted.
	writeFileSync(join(dir, "tracked.txt"), "the caller's uncommitted edit\n");
	return dir;
}

test("hint: the blocked recovery writes the answer to the top-level context", () => {
	const hint = transitionHints(outcome({})).join("\n");
	// `context` inside `options` is the context mode, so the answer belongs at the
	// top level. The suggested call is the one a model will paste.
	assert.match(hint, /context: "<the answer>", options: \{ resumeFrom: "dl_review_01" \}/);
	assert.doesNotMatch(hint, /options: \{[^}]*context:/, "and never inside the option bag");
});

test("hint: the no_progress recovery writes the answer to the top-level context", () => {
	const hint = transitionHints(outcome({ status: "no_progress", summary: "the same call failed six times" })).join("\n");
	assert.match(hint, /context: "<what to change>", options: \{ resumeFrom: "dl_review_01" \}/);
});

test("hint: a budget recovery keeps its new limits in the option bag", () => {
	const hint = transitionHints(outcome({ status: "limit", maxTurns: 150, timeoutMinutes: 60 })).join("\n");
	assert.match(hint, /options: \{ resumeFrom: "dl_review_01", maxTurns: 300 \}/);
});

test("awake clock: a host suspend is not charged, a real gap is", () => {
	const clock = emptyAwakeClock(1_000, 10_000);
	// Two hours of wall clock, one tick of monotonic clock: the host slept.
	assert.equal(noteAwake(clock, 1_000 + 7_200_000, 10_000 + 50), 50);
	// Both clocks moved: the process was descheduled while the host was awake.
	assert.equal(noteAwake(clock, 1_000 + 7_210_000, 10_000 + 10_050), 50 + 10_000);
});

test("mutations: a checkout that was already dirty does not credit the run", { skip: !hasGit }, async (t) => {
	const cwd = repoWithCallerDirt(t, "mutations-dirty");
	const report = mutationReport(await snapshotWorkspace(cwd), await snapshotWorkspace(cwd));
	assert.equal(mutationsObserved(report), false, "a run that changed nothing is not credited with the dirt it found");
	assert.deepEqual(report.changedFiles, []);
});

test("mutations: a path the run added is still named", { skip: !hasGit }, async (t) => {
	const cwd = repoWithCallerDirt(t, "mutations-added");
	const before = await snapshotWorkspace(cwd);
	writeFileSync(join(cwd, "added.txt"), "new\n");
	const report = mutationReport(before, await snapshotWorkspace(cwd));
	assert.ok(report.untrackedFiles.includes("added.txt"), "the file the run wrote is its work");
	assert.equal(mutationsObserved(report), true);
});

test("admission: two writers in one checkout cannot both be admitted", async (t) => {
	const cwd = projectDir(t, "shared-writer");
	const registry = new RunRegistry({
		sessionId: "review-session",
		cwd,
		thinking: "off",
		activeTools: ["codemode"],
		deliver: () => {},
		refresh: () => {},
	});
	// Registered before delegateEnv so the runs are cancelled while their record
	// root still exists: the other order wrote the settle into a deleted home.
	t.after(() => registry.cancelAll("abort"));
	delegateEnv(t, { name: "review-shared-writer", fake: "nap" });
	const start = () =>
		registry.start({ goal: "write in the shared tree", maxTurns: 2, timeoutMinutes: 1, scope: "session", inlineSettleMs: 0 });
	// Both calls are issued together, which is what a fan-out does: neither has a
	// handle yet when the other checks.
	const results = await Promise.allSettled([start(), start()]);
	const admitted = results.filter((result) => result.status === "fulfilled");
	const refused = results.filter((result) => result.status === "rejected");
	assert.equal(admitted.length, 1, "exactly one writer is admitted");
	assert.equal(refused.length, 1, "the other is refused, not queued behind it");
	assert.match(String(refused[0].reason), /one checkout|interleave|worktree: true/i);
});
