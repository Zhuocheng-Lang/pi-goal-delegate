/**
 * Worktree seal and retention tests.
 *
 * The failure this file pins is a disk that never shrinks. A worktree run wrote
 * `changes.patch` but left the checkout dirty, cleanup refused every dirty
 * checkout, and so every prune kept both the record and the checkout: ~8 KB
 * counted against a limit that was actually holding ~300 MB.
 *
 * The rule that replaced it: a sealed run whose patch verified on disk is
 * captured, a captured checkout may be force-removed, and the branch survives
 * only while it holds a commit the base does not.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { startRun } from "../src/run.ts";
import { pruneRunRecords, scanRetention, worktreeBytes } from "../src/retention.ts";
import { runPaths } from "../src/spawn.ts";
import {
	createWorktree,
	exportWorktreeIntegration,
	gitAvailable,
	patchPaths,
	porcelainPaths,
	removeSealedWorktree,
	removeWorktree,
	worktreePath,
} from "../src/worktree.ts";
import { delegateEnv, projectDir, reapTagged, tempDir, waitFor } from "./support.mjs";

const hasGit = gitAvailable();

/** A repository with one commit on `main`. */
function repoWithCommit(t, name) {
	const repo = projectDir(t, name);
	assert.equal(spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo }).status, 0);
	writeFileSync(join(repo, "tracked.txt"), "base\n");
	spawnSync("git", ["add", "-A"], { cwd: repo });
	assert.equal(
		spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "base"], { cwd: repo }).status,
		0,
	);
	return repo;
}

function gitIn(cwd, ...args) {
	return spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
}

test("worktree: porcelain paths keep renames and quoted names readable", () => {
	assert.deepEqual(porcelainPaths(" M tracked.txt\n?? new.txt\n"), ["tracked.txt", "new.txt"]);
	assert.deepEqual(porcelainPaths("R  old.txt -> renamed.txt\n"), ["renamed.txt"]);
	assert.deepEqual(porcelainPaths(' M "with space.txt"\n'), ["with space.txt"]);
	assert.deepEqual(porcelainPaths(""), []);
});

test("worktree: a patch names the files it changes", () => {
	const patch = [
		"diff --git a/src/app.ts b/src/app.ts",
		"--- a/src/app.ts",
		"+++ b/src/app.ts",
		"@@ -1 +1 @@",
		"-old",
		"+new",
		"diff --git a/docs/new.md b/docs/new.md",
		"new file mode 100644",
		"--- /dev/null",
		"+++ b/docs/new.md",
	].join("\n");
	assert.deepEqual(patchPaths(patch).sort(), ["docs/new.md", "src/app.ts"]);
});

test("worktree: baseRef defaults to HEAD and is validated before the checkout exists", { skip: !hasGit }, (t) => {
	delegateEnv(t, { name: "wt-baseref" });
	const repo = repoWithCommit(t, "wt-baseref");
	const defaulted = createWorktree("dl_baseref_01", repo);
	t.after(() => gitIn(repo, "worktree", "prune"));
	assert.equal(defaulted.baseRef, "HEAD");
	assert.equal(defaulted.base, gitIn(repo, "rev-parse", "HEAD").stdout.trim());

	const first = gitIn(repo, "rev-parse", "HEAD").stdout.trim();
	writeFileSync(join(repo, "second.txt"), "second\n");
	gitIn(repo, "add", "-A");
	assert.equal(gitIn(repo, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "second").status, 0);
	const fromBase = createWorktree("dl_baseref_02", repo, { baseRef: first });
	assert.equal(fromBase.base, first, "the checkout starts where the caller asked");
	assert.equal(existsSync(join(fromBase.path, "second.txt")), false, "and not at HEAD");

	// A typo must fail admission, not leave a branch pointing somewhere else.
	assert.throws(() => createWorktree("dl_baseref_03", repo, { baseRef: "no-such-ref" }), /not a commit/);
	assert.equal(existsSync(worktreePath("dl_baseref_03")), false, "nothing was created");
});

test("worktree: the source tree's own dirty paths are recorded and the overlap is named", { skip: !hasGit }, (t) => {
	delegateEnv(t, { name: "wt-dirty-source" });
	const repo = repoWithCommit(t, "wt-dirty-source");
	// The caller already edited a tracked file, so a patch touching it applies on
	// top of edits the child never saw.
	writeFileSync(join(repo, "tracked.txt"), "edited by the caller\n");
	writeFileSync(join(repo, "loose.txt"), "untracked\n");
	const worktree = createWorktree("dl_dirtysrc_01", repo);
	t.after(() => gitIn(repo, "worktree", "prune"));
	assert.deepEqual([...(worktree.sourceDirtyPaths ?? [])].sort(), ["loose.txt", "tracked.txt"]);

	writeFileSync(join(worktree.path, "tracked.txt"), "edited by the child\n");
	const integration = exportWorktreeIntegration(worktree, projectDir(t, "wt-dirty-source-run"));
	assert.deepEqual(integration.overlappingDirtyPaths, ["tracked.txt"]);
	assert.equal(integration.captured, true, "the patch is the child's work, overlap or not");
});

test("worktree: a written patch is verified on disk and carries its bytes and hash", { skip: !hasGit }, (t) => {
	delegateEnv(t, { name: "wt-patch-facts" });
	const repo = repoWithCommit(t, "wt-patch-facts");
	const worktree = createWorktree("dl_patchfacts_01", repo);
	t.after(() => gitIn(repo, "worktree", "prune"));
	writeFileSync(join(worktree.path, "tracked.txt"), "changed\n");
	writeFileSync(join(worktree.path, "added.txt"), "new file\n");

	const integration = exportWorktreeIntegration(worktree, projectDir(t, "wt-patch-facts-run"));
	assert.equal(integration.clean, false, "the checkout is dirty");
	assert.equal(integration.captured, true, "but its work is on disk as a patch");
	assert.ok(integration.patchPath);
	const bytes = readFileSync(integration.patchPath);
	assert.equal(integration.patchBytes, bytes.length);
	assert.equal(integration.patchSha256, createHash("sha256").update(bytes).digest("hex"));
	assert.equal(integration.applyCheck?.ok, true, "the patch applies to the repository it came from");
	assert.equal(integration.unmergedCommits, 0, "nothing was committed");
	assert.equal(integration.error, undefined);
});

test("worktree: a clean checkout is captured without a patch", { skip: !hasGit }, (t) => {
	delegateEnv(t, { name: "wt-clean" });
	const repo = repoWithCommit(t, "wt-clean");
	const worktree = createWorktree("dl_cleanwt_01", repo);
	t.after(() => gitIn(repo, "worktree", "prune"));
	const integration = exportWorktreeIntegration(worktree, projectDir(t, "wt-clean-run"));
	assert.equal(integration.clean, true);
	assert.equal(integration.captured, true);
	assert.equal(integration.patchPath, undefined, "nothing to export");
	assert.equal(removeSealedWorktree(worktree, integration).removed, true);
	assert.equal(existsSync(worktree.path), false);
});

test("worktree: commits on the branch are counted, and the branch takes them with it", { skip: !hasGit }, (t) => {
	delegateEnv(t, { name: "wt-branch" });
	const repo = repoWithCommit(t, "wt-branch");
	const worktree = createWorktree("dl_branchwt_01", repo);
	t.after(() => gitIn(repo, "worktree", "prune"));
	writeFileSync(join(worktree.path, "committed.txt"), "committed\n");
	gitIn(worktree.path, "add", "-A");
	assert.equal(gitIn(worktree.path, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "child").status, 0);

	const integration = exportWorktreeIntegration(worktree, projectDir(t, "wt-branch-run"));
	assert.equal(integration.unmergedCommits, 1);
	assert.equal(integration.captured, true, "the tree is clean after the commit");

	const removal = removeSealedWorktree(worktree, integration);
	assert.equal(removal.removed, true);
	assert.equal(removal.keptBranchTip, integration.head, "the branch is kept, and its tip is reported");
	assert.equal(gitIn(repo, "rev-parse", "--verify", "refs/heads/delegate/dl_branchwt_01").status, 0, "the commit is still reachable");
});

test("worktree: a captured checkout is removed even when it is dirty", { skip: !hasGit }, (t) => {
	delegateEnv(t, { name: "wt-captured" });
	const repo = repoWithCommit(t, "wt-captured");
	const worktree = createWorktree("dl_captured_01", repo);
	t.after(() => gitIn(repo, "worktree", "prune"));
	writeFileSync(join(worktree.path, "tracked.txt"), "left uncommitted\n");

	// The conservative tier keeps it: nothing recorded the work.
	assert.equal(removeWorktree(worktree), false);
	const integration = exportWorktreeIntegration(worktree, projectDir(t, "wt-captured-run"));
	const removal = removeSealedWorktree(worktree, integration);
	assert.equal(removal.removed, true, "the patch holds the work, so the checkout may go");
	assert.equal(existsSync(worktree.path), false);
	// Nothing was committed, so the branch holds no unique commit: the patch is
	// the work, and a branch that names only the base is a name for nothing.
	assert.notEqual(gitIn(repo, "rev-parse", "--verify", "refs/heads/delegate/dl_captured_01").status, 0, "an empty branch is deleted");
});

test("worktree: an uncaptured run never has its checkout force-removed", { skip: !hasGit }, (t) => {
	delegateEnv(t, { name: "wt-uncaptured" });
	const repo = repoWithCommit(t, "wt-uncaptured");
	const worktree = createWorktree("dl_uncaptured_01", repo);
	t.after(() => gitIn(repo, "worktree", "prune"));
	writeFileSync(join(worktree.path, "tracked.txt"), "the only copy\n");
	const failed = { base: worktree.base, head: "0".repeat(40), clean: false, status: " M tracked.txt", diffStat: "", captured: false, unmergedCommits: 0, error: "git diff failed" };
	const removal = removeSealedWorktree(worktree, failed);
	assert.equal(removal.removed, false);
	assert.equal(existsSync(worktree.path), true, "an errored integration preserves the checkout");
	assert.match(removal.reason ?? "", /not clean|nothing recorded/);
});

test("worktree: retention counts the checkout, and prunes a sealed captured run", { skip: !hasGit }, (t) => {
	const root = tempDir(t, "delegate-wt-retention");
	delegateEnv(t, { home: root, name: "wt-retention" });
	const repo = repoWithCommit(t, "wt-retention-repo");
	const runId = "dl_wtretention_01";
	const worktree = createWorktree(runId, repo);
	t.after(() => gitIn(repo, "worktree", "prune"));
	// A file big enough that the byte cap can see the difference.
	writeFileSync(join(worktree.path, "tracked.txt"), "x".repeat(60_000));
	const paths = runPaths(runId);
	mkdirSync(paths.dir, { recursive: true });
	writeFileSync(paths.spec, JSON.stringify({ version: 1, runId, worktree }));
	writeFileSync(paths.meta, JSON.stringify({ version: 1, runId, startedAt: Date.now() - 30 * 86_400_000 }));
	const integration = exportWorktreeIntegration(worktree, paths.dir);
	writeFileSync(
		paths.outcome,
		JSON.stringify({ version: 1, runId, status: "complete", worktree, integration }),
	);

	const scan = scanRetention({ root, maxAgeDays: 7, keepRuns: 100 });
	assert.ok(scan.worktreeBytes >= 60_000, "the checkout's bytes are counted: " + scan.worktreeBytes);
	assert.ok(scan.bytes >= scan.worktreeBytes);
	assert.deepEqual([...worktreeBytes(root).keys()], [runId]);

	const result = pruneRunRecords({ root, maxAgeDays: 0, keepRuns: 0 });
	assert.deepEqual(result.removed, [runId]);
	assert.equal(existsSync(paths.dir), false);
	assert.equal(existsSync(worktree.path), false);
	assert.ok(result.bytesFreed >= 60_000, "the freed bytes include the checkout: " + result.bytesFreed);
});

test("worktree: retention reports a branch it had to keep", { skip: !hasGit }, (t) => {
	const root = tempDir(t, "delegate-wt-keep-branch");
	delegateEnv(t, { home: root, name: "wt-keep-branch" });
	const repo = repoWithCommit(t, "wt-keep-branch-repo");
	const runId = "dl_wtkeepbranch_01";
	const worktree = createWorktree(runId, repo);
	t.after(() => gitIn(repo, "worktree", "prune"));
	writeFileSync(join(worktree.path, "committed.txt"), "a commit nothing else holds\n");
	gitIn(worktree.path, "add", "-A");
	assert.equal(gitIn(worktree.path, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "child").status, 0);

	const paths = runPaths(runId);
	mkdirSync(paths.dir, { recursive: true });
	writeFileSync(paths.spec, JSON.stringify({ version: 1, runId, worktree }));
	writeFileSync(paths.meta, JSON.stringify({ version: 1, runId, startedAt: Date.now() - 30 * 86_400_000 }));
	const integration = exportWorktreeIntegration(worktree, paths.dir);
	writeFileSync(paths.outcome, JSON.stringify({ version: 1, runId, status: "complete", worktree, integration }));

	const result = pruneRunRecords({ root, maxAgeDays: 0, keepRuns: 0 });
	assert.deepEqual(result.removed, [runId], "the record and checkout are reclaimed");
	assert.equal(existsSync(worktree.path), false);
	assert.deepEqual(result.keptBranches, [{ runId, branch: worktree.branch, tip: integration.head }]);
	assert.equal(gitIn(repo, "rev-parse", "--verify", `refs/heads/${worktree.branch}`).status, 0, "the unmerged commit still has a ref");
});

test("worktree: a checkout past the entry budget is reported as a floor", { skip: !hasGit }, (t) => {
	const root = tempDir(t, "delegate-wt-budget");
	delegateEnv(t, { home: root, name: "wt-budget" });
	const repo = repoWithCommit(t, "wt-budget-repo");
	const runId = "dl_wtbudget_01";
	const worktree = createWorktree(runId, repo);
	t.after(() => gitIn(repo, "worktree", "prune"));
	const paths = runPaths(runId);
	mkdirSync(paths.dir, { recursive: true });
	writeFileSync(paths.spec, JSON.stringify({ version: 1, runId, worktree }));
	writeFileSync(paths.meta, JSON.stringify({ version: 1, runId, startedAt: Date.now() - 30 * 86_400_000 }));
	// A tree with more entries than the budget may walk.
	for (let index = 0; index < 60; index += 1) writeFileSync(join(worktree.path, `f${index}.txt`), "x");
	const scan = scanRetention({ root, worktreeEntryBudget: 10 });
	assert.deepEqual(scan.truncatedWorktrees, [runId], "the scan says it stopped early");
	assert.ok(scan.worktreeBytes > 0, "what it did count is still reported");
});

test("worktree: seal records the kept branch and removes the checkout under cleanup", { skip: !hasGit }, async (t) => {
	const home = delegateEnv(t, { name: "wt-seal", fake: "commit" });
	const repo = repoWithCommit(t, "wt-seal-repo");
	process.env.PI_DELEGATE_KEEP_WORKTREES = "0";
	const handle = await startRun({
		goal: "commit inside the checkout",
		maxTurns: 5,
		timeoutMinutes: 2,
		modelSource: "default",
		thinking: "off",
		cwd: repo,
		scope: "workspace",
		sessionId: "wt-seal-session",
		worktree: true,
		inlineSettleMs: 20_000,
	});
	reapTagged(t, handle.runId);
	t.after(() => gitIn(repo, "worktree", "prune"));
	const outcome = await waitFor(() => handle.outcome, { label: "the run to settle", timeoutMs: 20_000 });
	const paths = runPaths(handle.runId);
	const record = JSON.parse(readFileSync(paths.outcome, "utf8"));
	assert.equal(record.runId, handle.runId);
	assert.equal(outcome.worktree.path, worktreePath(handle.runId));
	assert.equal(record.integration.unmergedCommits, 1, "the child committed inside its checkout");
	assert.equal(record.integration.captured, true);
	assert.equal(record.integration.keptBranchTip, record.integration.head, "the outcome records where the branch points");
	assert.equal(existsSync(outcome.worktree.path), false, "a captured checkout is removed");
	assert.equal(
		gitIn(repo, "rev-parse", "--verify", `refs/heads/${outcome.worktree.branch}`).status,
		0,
		"the branch survives because it holds an unmerged commit",
	);
	assert.ok(home);
});
