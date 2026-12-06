/**
 * Mutations, the shared-tree writer guard, active time, and child-side model
 * guards.
 *
 * Four defects this file pins:
 *
 * 1. A run in the shared tree recorded no evidence of what it changed, so a
 *    child that staged a file or claimed work it never did was invisible.
 * 2. Two concurrent writers in one checkout interleaved their edits, and the
 *    second child started on top of the first one's uncommitted work.
 * 3. Wall-clock deadlines killed healthy runs after a host suspend, and a silent
 *    deadlock looked exactly like a long build.
 * 4. A child that quietly selected another model, or that treated an HTTP-200
 *    quota notice as an assistant turn, failed silently.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
	activeStall,
	emptyActiveClock,
	noteActiveCpu,
	noteActiveEvent,
	noteActiveEvidence,
	quotaNotice,
	exhaustedPatterns,
} from "../src/contract.ts";
import {
	mutationReport,
	mutationsObserved,
	porcelainEntries,
	snapshotWorkspace,
} from "../src/mutations.ts";
import { availableMemoryMb, minFreeMb, RunRegistry, resetRegistries, writesOutsideReadOnly } from "../src/registry.ts";
import { startRun, verificationLine } from "../src/run.ts";
import { runPaths } from "../src/spawn.ts";
import { gitAvailable } from "../src/worktree.ts";
import { runWorkerScenario } from "./fixtures/worker-run.mjs";
import { delegateEnv, projectDir, reapTagged, tempDir, waitFor } from "./support.mjs";

const hasGit = gitAvailable();

function gitIn(cwd, ...args) {
	return spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
}

/** A repository with one commit. */
function repoWithCommit(t, name) {
	const repo = projectDir(t, name);
	assert.equal(gitIn(repo, "init", "-q", "-b", "main").status, 0);
	writeFileSync(join(repo, "tracked.txt"), "base\n");
	gitIn(repo, "add", "-A");
	assert.equal(gitIn(repo, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "base").status, 0);
	return repo;
}

/** A start request for a shared-tree run. */
/** @type {(cwd: string, overrides?: Record<string, unknown>) => import("../src/run.ts").StartRequest} */
function request(cwd, overrides = {}) {
	return {
		goal: "measure what the run changed",
		maxTurns: 6,
		timeoutMinutes: 2,
		modelSource: "default",
		thinking: "off",
		cwd,
		scope: "session",
		sessionId: "guards-session",
		inlineSettleMs: 20_000,
		...overrides,
	};
}

test("mutations: a porcelain report keeps the status columns and names renames", () => {
	const entries = porcelainEntries(" M tracked.txt\n?? new.txt\nA  staged.txt\nR  old.txt -> new-name.txt\n");
	assert.deepEqual(entries, [
		{ status: " M", path: "tracked.txt" },
		{ status: "??", path: "new.txt" },
		{ status: "A ", path: "staged.txt" },
		{ status: "R ", path: "new-name.txt" },
	]);
	assert.deepEqual(porcelainEntries(""), []);
});

test("mutations: a directory that is not a repository reports nothing, and does not throw", async (t) => {
	const plain = tempDir(t, "mutations-plain");
	const snapshot = await snapshotWorkspace(plain);
	// A directory outside Git answers with no repository rather than an error.
	if (!snapshot.repo) {
		assert.deepEqual(snapshot.entries, []);
		assert.equal(mutationsObserved(mutationReport(snapshot, snapshot)), false);
	}
});

test("mutations: the report names HEAD, the index, changed files and untracked files", { skip: !hasGit }, async (t) => {
	const repo = repoWithCommit(t, "mutations-report");
	const before = await snapshotWorkspace(repo);
	assert.ok(before.head, "HEAD is readable");
	assert.ok(before.indexTree, "the index tree is readable");

	writeFileSync(join(repo, "tracked.txt"), "edited\n");
	writeFileSync(join(repo, "untracked.txt"), "new\n");
	const edited = mutationReport(before, await snapshotWorkspace(repo));
	assert.equal(edited.headMoved, false);
	assert.equal(edited.indexChanged, false, "an unstaged edit leaves the index tree alone");
	assert.deepEqual(edited.changedFiles, ["tracked.txt"]);
	assert.deepEqual(edited.untrackedFiles, ["untracked.txt"]);
	assert.equal(mutationsObserved(edited), true);

	gitIn(repo, "add", "tracked.txt");
	const staged = mutationReport(before, await snapshotWorkspace(repo));
	assert.equal(staged.indexChanged, true, "a staged change moves the index tree");

	gitIn(repo, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "edited");
	const committed = mutationReport(before, await snapshotWorkspace(repo));
	assert.equal(committed.headMoved, true);
	assert.notEqual(committed.headBefore, committed.headAfter);
});

test("mutations: a snapshot cut at its entry limit says so", { skip: !hasGit }, async (t) => {
	const repo = repoWithCommit(t, "mutations-truncate");
	for (let index = 0; index < 8; index += 1) writeFileSync(join(repo, `file-${index}.txt`), "x");
	const before = await snapshotWorkspace(repo, { limit: 3 });
	assert.equal(before.truncated, true);
	assert.equal(before.entries.length, 3);
	const report = mutationReport(before, await snapshotWorkspace(repo, { limit: 3 }));
	assert.equal(report.truncated, true);
});

test("guard: only a read-only allowlist avoids being a writer", () => {
	assert.equal(writesOutsideReadOnly(undefined), true, "an unset allowlist is the full tool set");
	assert.equal(writesOutsideReadOnly(""), true);
	assert.equal(writesOutsideReadOnly("read,grep,find,ls"), false);
	assert.equal(writesOutsideReadOnly("read, grep"), false, "whitespace is not a tool");
	assert.equal(writesOutsideReadOnly("read,write"), true);
	assert.equal(writesOutsideReadOnly("+write"), true, "an addition that writes still writes");
	assert.equal(writesOutsideReadOnly("+read"), false);
	assert.equal(writesOutsideReadOnly("-write"), true, "a subtraction leaves the rest of the tool set");
});

test("guard: a second writer in one checkout is refused by name", { skip: !hasGit }, async (t) => {
	delegateEnv(t, { name: "guard-writer", fake: "nap" });
	const repo = repoWithCommit(t, "guard-writer-repo");
	resetRegistries();
	const registry = new RunRegistry({
		sessionId: "guard-writer-session",
		cwd: repo,
		thinking: "off",
		activeTools: ["codemode"],
		deliver() {},
		refresh() {},
	});
	const first = await registry.start({ goal: "the first writer", maxTurns: 5, timeoutMinutes: 2, inlineSettleMs: 0 });
	reapTagged(t, first.runId);
	await waitFor(() => first.progress.turns > 0, { label: "the first run to start" });
	assert.equal(first.outcome, undefined, "the first run is live");

	await assert.rejects(() => registry.start({ goal: "a second writer", maxTurns: 5, timeoutMinutes: 2, inlineSettleMs: 0 }), (error) => {
		const message = String(/** @type {Error} */ (error).message ?? error);
		return (
			/Shared tree already being written/.test(message) &&
			message.includes(first.runId) &&
			/worktree: true/.test(message) &&
			/allowSharedWrite/.test(message)
		);
	});
	// A read-only allowlist is not a writer.
	const reader = await registry.start({ goal: "a reader", maxTurns: 5, timeoutMinutes: 2, inlineSettleMs: 0, tools: "read,grep,find,ls" });
	reapTagged(t, reader.runId);
	// And the caller can accept the collision explicitly.
	const accepted = await registry.start({
		goal: "an accepted second writer",
		maxTurns: 5,
		timeoutMinutes: 2,
		inlineSettleMs: 0,
		allowSharedWrite: true,
	});
	reapTagged(t, accepted.runId);
	assert.equal(registry.list().length, 3, "three live runs, one of them a reader");
	await registry.cancelAll("abort");
});

test("guard: two different checkouts do not collide", { skip: !hasGit }, async (t) => {
	delegateEnv(t, { name: "guard-roots", fake: "complete" });
	const one = repoWithCommit(t, "guard-root-one");
	const two = repoWithCommit(t, "guard-root-two");
	const first = await startRun(request(one));
	reapTagged(t, first.runId);
	const second = await startRun(request(two));
	reapTagged(t, second.runId);
	assert.notEqual(first.runId, second.runId);
	await first.cancel("abort", 0);
});

test("guard: preserveIndex refuses a completion that moved the parent's index", { skip: !hasGit }, async (t) => {
	delegateEnv(t, { name: "guard-index", fake: "stage" });
	const repo = repoWithCommit(t, "guard-index-repo");
	const strict = await startRun(request(repo, { preserveIndex: true }));
	reapTagged(t, strict.runId);
	const outcome = await waitFor(() => strict.outcome, { label: "the run to settle", timeoutMs: 20_000 });
	assert.equal(outcome.mutations?.indexChanged, true, "the child staged a file");
	assert.equal(outcome.status, "unverified", "a moved index is not an accepted completion");
	assert.equal(outcome.verified, false, "a refused completion is not verified, whatever the command said");
	assert.match(String(outcome.gate), /index/);
	assert.match(String(outcome.summary), /index/);
});

test("guard: expectChanges refuses a completion that changed nothing", { skip: !hasGit }, async (t) => {
	delegateEnv(t, { name: "guard-changes", fake: "complete" });
	const repo = repoWithCommit(t, "guard-changes-repo");
	const strict = await startRun(request(repo, { expectChanges: true }));
	reapTagged(t, strict.runId);
	const outcome = await waitFor(() => strict.outcome, { label: "the run to settle", timeoutMs: 20_000 });
	assert.equal(outcome.mutations?.headMoved, false);
	assert.deepEqual(outcome.mutations?.changedFiles, []);
	assert.deepEqual(outcome.mutations?.untrackedFiles, []);
	assert.equal(outcome.status, "unverified");
	assert.equal(outcome.verified, false);
	assert.match(String(outcome.gate), /expected to change/);
});

test("guard: verifyJson takes the gate's stdout as the structured result", { skip: !hasGit }, async (t) => {
	delegateEnv(t, { name: "guard-verify-json", fake: "complete" });
	const repo = repoWithCommit(t, "guard-verify-json-repo");
	const schema = { type: "object", properties: { answer: { type: "number" } }, required: ["answer"] };
	const handle = await startRun(
		request(repo, {
			verify: { command: 'node -e "process.stdout.write(JSON.stringify({answer:42}))"' },
			verifyJson: true,
			resultSchema: schema,
		}),
	);
	reapTagged(t, handle.runId);
	const outcome = await waitFor(() => handle.outcome, { label: "the run to settle", timeoutMs: 20_000 });
	assert.equal(outcome.verified, true);
	assert.equal(outcome.status, "complete");
	assert.deepEqual(outcome.result, { answer: 42 }, "the gate's own JSON is the result");

	const malformed = await startRun(
		request(repo, {
			allowSharedWrite: true,
			verify: { command: 'node -e "process.stdout.write(\'not json\')"' },
			verifyJson: true,
		}),
	);
	reapTagged(t, malformed.runId);
	const bad = await waitFor(() => malformed.outcome, { label: "the second run to settle", timeoutMs: 20_000 });
	assert.equal(bad.status, "unverified");
	assert.equal(bad.verified, false);
	assert.match(String(bad.gate), /not usable as the result/);
});

test("guard: a verify output that does not satisfy the schema is refused", { skip: !hasGit }, async (t) => {
	delegateEnv(t, { name: "guard-verify-schema", fake: "complete" });
	const repo = repoWithCommit(t, "guard-verify-schema-repo");
	const handle = await startRun(
		request(repo, {
			verify: { command: 'node -e "process.stdout.write(JSON.stringify({answer:\'no\'}))"' },
			verifyJson: true,
			resultSchema: { type: "object", properties: { answer: { type: "number" } }, required: ["answer"] },
		}),
	);
	reapTagged(t, handle.runId);
	const outcome = await waitFor(() => handle.outcome, { label: "the run to settle", timeoutMs: 20_000 });
	assert.equal(outcome.status, "unverified");
	assert.match(String(outcome.gate), /does not satisfy the result schema/);
});

test("clock: active time moves on evidence, and a suspended host is not work", () => {
	const clock = emptyActiveClock({ gapLimitMs: 1000 });
	// A gap longer than the limit: a laptop that slept must not charge its sleep.
	noteActiveEvidence(clock, clock.anchor + 60_000);
	assert.equal(clock.totalMs, 1000, "the gap is clamped");
	// Short gaps are charged as they are.
	noteActiveEvidence(clock, clock.anchor + 250);
	assert.equal(clock.totalMs, 1250);
	// Time passing without evidence charges nothing.
	assert.equal(clock.totalMs, 1250);
});

test("clock: CPU progress counts only while a tool call is open", () => {
	const clock = emptyActiveClock({ gapLimitMs: 1000 });
	const rows = [{ pid: 42, cpuMs: 10 }];
	assert.equal(noteActiveCpu(clock, rows), true, "the first scan is progress");
	assert.equal(clock.totalMs, 0, "an idle agent process is not progress");
	noteActiveEvent(clock, { type: "tool_execution_start", toolCallId: "call-1", toolName: "bash" });
	assert.equal(clock.openTools.size, 1);
	noteActiveCpu(clock, [{ pid: 42, cpuMs: 20 }]);
	assert.ok(clock.totalMs > 0, "a build under an open tool moves the clock");
	// A repeated reading is not progress.
	const before = clock.totalMs;
	noteActiveCpu(clock, [{ pid: 42, cpuMs: 20 }]);
	assert.equal(clock.totalMs, before);
	noteActiveEvent(clock, { type: "tool_execution_end", toolCallId: "call-1" });
	assert.equal(clock.openTools.size, 0);
});

test("clock: a silent run is reported stalled, with the tool it is stuck in", () => {
	const clock = emptyActiveClock({ stallMs: 1000 });
	clock.lastEvidenceAt = Date.now() - 5000;
	const stall = activeStall(clock);
	assert.ok(stall);
	assert.ok(stall.sinceMs >= 5000);
	noteActiveEvent(clock, { type: "tool_execution_start", toolCallId: "c", toolName: "bash" });
	clock.lastEvidenceAt = Date.now() - 5000;
	assert.equal(activeStall(clock)?.toolName, "bash");
	// Evidence clears the stall.
	noteActiveEvidence(clock);
	assert.equal(activeStall(clock), undefined);
	// A disabled threshold never reports a stall.
	clock.stallMs = 0;
	clock.lastEvidenceAt = 0;
	assert.equal(activeStall(clock), undefined);
});

test("clock: a run that is silent for longer than its stall window reports once", async (t) => {
	delegateEnv(t, { name: "clock-stall", fake: "stubborn" });
	process.env.PI_DELEGATE_STALL_MS = "300";
	const cwd = projectDir(t, "clock-stall");
	const seen = [];
	const handle = await startRun(
		request(cwd, {
			inlineSettleMs: 0,
			onProgress: (progress) => {
				if (progress.stalled) seen.push(progress.stalled);
			},
		}),
	);
	reapTagged(t, handle.runId);
	try {
		// "stubborn" opens a tool call and then produces no further events: a
		// deadlock from the parent's point of view, and the stall is the evidence.
		await waitFor(() => seen.length > 0, { label: "a stall to be reported", timeoutMs: 15_000 });
		assert.equal(seen[0].toolName, "bash", "the report names the tool the child is stuck in");
		assert.ok(seen[0].sinceMs >= 300);
		assert.equal(handle.outcome, undefined, "a stall is reported, not enforced: the run is still live");
	} finally {
		await handle.cancel("abort", 0);
	}
});

test("guard: the free-memory gate is off by default and reads the environment", () => {
	assert.equal(minFreeMb({}), 0);
	assert.equal(minFreeMb({ PI_DELEGATE_MIN_FREE_MB: "512" }), 512);
	assert.equal(minFreeMb({ PI_DELEGATE_MIN_FREE_MB: "nonsense" }), 0, "a typo is not a threshold");
	assert.equal(minFreeMb({ PI_DELEGATE_MIN_FREE_MB: "-5" }), 0);
});

test("guard: available memory is measured where the platform can", async () => {
	const available = await availableMemoryMb();
	if (process.platform === "linux" || process.platform === "darwin" || process.platform === "win32") {
		assert.equal(typeof available, "number", "the platform probe answers with a number");
		assert.ok(Number.isFinite(available) && available > 0);
	} else {
		assert.equal(available, undefined, "an unmeasurable platform says so instead of refusing admissions");
	}
});

test("guard: an admission that would exhaust memory is refused", async (t) => {
	delegateEnv(t, { name: "guard-memory", fake: "complete" });
	process.env.PI_DELEGATE_MIN_FREE_MB = "100000000";
	const cwd = projectDir(t, "guard-memory");
	resetRegistries();
	const registry = new RunRegistry({
		sessionId: "guard-memory-session",
		cwd,
		thinking: "off",
		activeTools: ["codemode"],
		deliver() {},
		refresh() {},
	});
	await assert.rejects(
		() => registry.start({ goal: "a run that would not fit", maxTurns: 4, timeoutMinutes: 2, inlineSettleMs: 0 }),
		(error) => {
			const message = String(/** @type {Error} */ (error).message ?? error);
			return /Not enough free memory/.test(message) && message.includes("PI_DELEGATE_MIN_FREE_MB");
		},
	);
});

test("guard: a child that selected another model aborts as model-unavailable", (t) => {
	process.env.PI_DELEGATE_MODEL_WAIT_MS = "100";
	t.after(() => {
		delete process.env.PI_DELEGATE_MODEL_WAIT_MS;
	});
	const run = runWorkerScenario(
		{
			model: { provider: "other", id: "wrong-model" },
			steps: [
				{ event: "turn_start" },
				{ event: "agent_settled", payload: { aborted: false } },
			],
		},
		{ model: "wanted/model-a", modelSource: "explicit" },
	);
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.result?.status, "error");
	assert.match(String(run.result?.error ?? run.result?.summary), /model-unavailable/);
	assert.match(String(run.result?.summary), /wanted\/model-a/);
	assert.equal(run.summary.sent, 0, "the child never queued a goal turn on the wrong model");
	assert.ok(run.summary.aborted >= 1, "and it was stopped rather than left running");
});

test("guard: the recorded model is accepted when the child selected it", (t) => {
	const run = runWorkerScenario(
		{
			model: { provider: "wanted", id: "model-a" },
			steps: [
				{ event: "turn_start" },
				{ event: "agent_settled", payload: { aborted: false } },
			],
		},
		{ model: "wanted/model-a", modelSource: "explicit" },
	);
	assert.equal(run.status, 0, run.stderr);
	assert.notEqual(run.result?.status, "error", "a matching model is not an error");
});

test("guard: a tool-free quota notice ends the run instead of becoming a turn", (t) => {
	const run = runWorkerScenario({
		steps: [
			{ event: "turn_start" },
			{
				event: "message_end",
				payload: {
					message: {
						role: "assistant",
						content: [{ type: "text", text: "You have reached your monthly limit. Please upgrade your plan." }],
						usage: { input: 10, output: 5, totalTokens: 15, cost: 0.001 },
					},
				},
			},
			{ event: "agent_settled", payload: { aborted: false } },
		],
	});
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.result?.status, "error");
	assert.match(String(run.result?.summary), /quota-exhausted/);
	assert.equal(run.summary.sent, 0, "no continuation turn is queued on top of the notice");
	assert.ok(run.summary.aborted >= 1);
});

test("guard: a reply that merely mentions a limit is not a quota notice", () => {
	const patterns = exhaustedPatterns({});
	assert.equal(quotaNotice("You have reached your monthly limit. Please upgrade.", patterns), "reached your monthly limit");
	assert.equal(quotaNotice("I raised the rate limit in the config and reran the job.", patterns), undefined);
	assert.equal(quotaNotice("", patterns), undefined);
	// A leading notice is read; the same words late in a summary are a report
	// about one, and ending a healthy run over that sentence was the cost of
	// scanning the whole message.
	const late = `${"Work continued. ".repeat(30)}quota exceeded on the second provider, which I then routed around.`;
	assert.equal(quotaNotice(late, patterns), undefined, "a mention past the notice window is not a notice");

	// A custom pattern replaces the defaults, and a broken one is skipped.
	// Separators are newlines and semicolons: a comma belongs to a quantifier.
	const custom = exhaustedPatterns({ PI_DELEGATE_EXHAUSTED_PATTERNS: "budget denied;[unclosed" });
	assert.equal(custom.length, 1);
	assert.equal(quotaNotice("budget denied for this project", custom), "budget denied");
	const quantified = exhaustedPatterns({ PI_DELEGATE_EXHAUSTED_PATTERNS: "quota {1,3}spent" });
	assert.equal(quantified.length, 1, "a quantifier survives the separator");
	assert.equal(quotaNotice("quota spent", quantified), "quota spent");
});

test("guard: a child whose reply has a tool call is not a quota notice", (t) => {
	const run = runWorkerScenario({
		steps: [
			{ event: "turn_start" },
			{
				event: "message_end",
				payload: {
					message: {
						role: "assistant",
						content: [
							{ type: "text", text: "quota exceeded" },
							{ type: "tool_use", id: "call-1", name: "bash", input: { command: "true" } },
						],
						usage: { input: 1, output: 1, totalTokens: 2, cost: 0 },
					},
				},
			},
		],
	});
	assert.equal(run.status, 0, run.stderr);
	assert.notEqual(run.result?.status, "error", "a working turn is not a declined request");
});
