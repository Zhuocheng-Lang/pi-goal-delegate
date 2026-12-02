/**
 * Retention tests: run records are reclaimed, live runs never are.
 *
 * Every delegation leaves a directory behind, and nothing else deletes it. The
 * policy is bounded by age and by count, and a record that can still produce a
 * verdict is untouchable.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { identityAlive, processIdentity } from "../src/identity.ts";
import {
	DEFAULT_KEEP_RUNS,
	DEFAULT_MAX_BYTES,
	DEFAULT_RETENTION_DAYS,
	MIN_AGE_MS,
	pruneRunRecords,
	retentionPolicy,
	scanRetention,
} from "../src/retention.ts";
import { createWorktree, gitAvailable } from "../src/worktree.ts";
import { delegateEnv, tempDir } from "./support.mjs";

const DAY = 86_400_000;

/**
 * One record. `ageMs` is written into meta.startedAt, which is the age the
 * policy reads; `sealed` writes the exit record a finished run leaves.
 *
 * @param {string} root
 * @param {string} runId
 * @param {{ ageMs?: number, sealed?: boolean, identity?: import("../src/identity.ts").ProcessIdentity }} [options]
 */
function makeRecord(root, runId, { ageMs = DAY, sealed = true, identity } = {}) {
	const dir = join(root, runId);
	mkdirSync(dir, { recursive: true });
	const meta = {
		version: 1,
		runId,
		scope: "workspace",
		status: sealed ? "complete" : "running",
		goal: "a record",
		cwd: "/tmp",
		startedAt: Date.now() - ageMs,
		maxTurns: 1,
		timeoutMinutes: 1,
		modelSource: "default",
		containment: "fence",
		owner: { pid: 1, sessionId: "s" },
	};
	if (identity) meta.identity = identity;
	writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
	// The supervisor's record, in the shape it writes: no exit means the run is
	// still in flight, which is what the liveness rules read.
	writeFileSync(
		join(dir, "state.json"),
		JSON.stringify(sealed ? { version: 1, runId, exit: { exitCode: 0, signal: null, endedAt: Date.now() }, sealedAt: Date.now() } : { version: 1, runId }),
	);
	return dir;
}

test("retention: a record older than the window is removed", (t) => {
	const root = tempDir(t, "delegate-retention-age");
	makeRecord(root, "dl_old_0001", { ageMs: 30 * DAY });
	makeRecord(root, "dl_edge_0002", { ageMs: 8 * DAY });
	makeRecord(root, "dl_recent_0003", { ageMs: 1 * DAY });

	const result = pruneRunRecords({ root, maxAgeDays: 7, keepRuns: 100 });
	assert.deepEqual(result.removed.sort(), ["dl_edge_0002", "dl_old_0001"]);
	assert.equal(existsSync(join(root, "dl_recent_0003")), true, "a fresh record stays");
	assert.equal(result.kept, 1);
});

test("retention: the scan reports the plan and removes nothing", (t) => {
	const root = tempDir(t, "delegate-retention-scan");
	makeRecord(root, "dl_scan_0001", { ageMs: 30 * DAY });
	makeRecord(root, "dl_scan_0002", { ageMs: 1 * DAY });
	makeRecord(root, "dl_scan_0003", { ageMs: 90 * DAY, sealed: false, identity: processIdentity(process.pid) });

	const scan = scanRetention({ root, maxAgeDays: 7, keepRuns: 100 });
	assert.deepEqual(scan.removable, ["dl_scan_0001"], "one record is past the age window");
	assert.deepEqual(scan.live, ["dl_scan_0003"], "and a live record is never a candidate");
	assert.equal(scan.total, 3);
	assert.equal(scan.policy.maxAgeDays, 7, "the scan reports the policy it applied");
	assert.ok(scan.bytes > 0);
	assert.ok(scan.oldestAgeMs >= 30 * DAY, "the age the rules read is reported");
	for (const name of ["dl_scan_0001", "dl_scan_0002", "dl_scan_0003"]) {
		assert.equal(existsSync(join(root, name)), true, "a scan deletes nothing");
	}

	// The plan is the same computation the prune runs, so the two agree.
	const pruned = pruneRunRecords({ root, maxAgeDays: 7, keepRuns: 100 });
	assert.deepEqual(pruned.removed, scan.removable);
});

test("retention: a root that does not exist scans as empty instead of throwing", (t) => {
	const root = join(tempDir(t, "delegate-retention-none"), "no-such-root");
	const scan = scanRetention({ root, maxAgeDays: 7, keepRuns: 10 });
	assert.equal(scan.total, 0);
	assert.deepEqual(scan.removable, []);
	assert.equal(scan.bytes, 0);
	assert.equal(scan.oldestAgeMs, undefined);
});

test("retention: the count cap keeps the newest records", (t) => {
	const root = tempDir(t, "delegate-retention-count");
	for (let index = 0; index < 5; index += 1) {
		makeRecord(root, "dl_run_000" + index, { ageMs: (20 - index) * DAY });
	}
	const result = pruneRunRecords({ root, maxAgeDays: 0, keepRuns: 2 });
	assert.equal(result.removed.length, 3);
	assert.deepEqual(result.removed.sort(), ["dl_run_0000", "dl_run_0001", "dl_run_0002"]);
	assert.equal(existsSync(join(root, "dl_run_0003")), true);
	assert.equal(existsSync(join(root, "dl_run_0004")), true, "the newest record is kept");
});

test("retention: a record whose supervisor is alive is never removed", (t) => {
	const root = tempDir(t, "delegate-retention-live");
	makeRecord(root, "dl_live_0001", { ageMs: 90 * DAY, sealed: false, identity: processIdentity(process.pid) });
	const result = pruneRunRecords({ root, maxAgeDays: 1, keepRuns: 0 });
	assert.deepEqual(result.removed, [], "an unsealed record with a live supervisor is in flight");
	assert.deepEqual(result.live, ["dl_live_0001"]);
	assert.equal(existsSync(join(root, "dl_live_0001")), true);
});

test("retention: a record whose supervisor died is removable", (t) => {
	const root = tempDir(t, "delegate-retention-dead");
	const dead = { bootId: "not-this-boot", pid: 999_999, start: 1 };
	assert.equal(identityAlive(dead), false);
	makeRecord(root, "dl_dead_0001", { ageMs: 90 * DAY, sealed: false, identity: dead });
	const result = pruneRunRecords({ root, maxAgeDays: 1, keepRuns: 0 });
	assert.deepEqual(result.removed, ["dl_dead_0001"], "an unsealed record with a dead supervisor is a leak");
});

test("retention: an unsealed record with no provable identity is kept", (t) => {
	const root = tempDir(t, "delegate-retention-unproven");
	makeRecord(root, "dl_unprov_0001", { ageMs: 90 * DAY, sealed: false });
	const result = pruneRunRecords({ root, maxAgeDays: 1, keepRuns: 0 });
	assert.deepEqual(result.removed, [], "liveness that cannot be proven is not a reason to delete");
	assert.deepEqual(result.live, ["dl_unprov_0001"]);
});

test("retention: a run this process still follows is never removed", (t) => {
	const root = tempDir(t, "delegate-retention-followed");
	makeRecord(root, "dl_watched_0001", { ageMs: 90 * DAY, sealed: true });
	const result = pruneRunRecords({
		root,
		maxAgeDays: 1,
		keepRuns: 0,
		isLive: (runId) => runId === "dl_watched_0001",
	});
	assert.deepEqual(result.removed, []);
	assert.deepEqual(result.live, ["dl_watched_0001"]);
});

test("retention: a record younger than the minimum age survives the count cap", (t) => {
	const root = tempDir(t, "delegate-retention-minimum");
	makeRecord(root, "dl_brandne_0001", { ageMs: MIN_AGE_MS - 1000 });
	const result = pruneRunRecords({ root, maxAgeDays: 0, keepRuns: 0 });
	assert.deepEqual(result.removed, [], "a start that has not written its verdict is not a leak");
	assert.equal(result.kept, 1);
});

test("retention: only run directories are considered", (t) => {
	const root = tempDir(t, "delegate-retention-foreign");
	makeRecord(root, "dl_mine_0001", { ageMs: 30 * DAY });
	mkdirSync(join(root, "not-a-run"), { recursive: true });
	writeFileSync(join(root, "dl_file_0001"), "not a directory");
	const result = pruneRunRecords({ root, maxAgeDays: 1, keepRuns: 100 });
	assert.equal(result.scanned, 1);
	assert.deepEqual(result.removed, ["dl_mine_0001"]);
	assert.equal(existsSync(join(root, "not-a-run")), true, "an unrelated directory is not ours to delete");
	assert.equal(existsSync(join(root, "dl_file_0001")), true, "a file with a run-like name is not a record");
});

test("retention: the total byte cap removes the oldest records first", (t) => {
	const root = tempDir(t, "delegate-retention-bytes");
	// Three sealed records of about 4400 bytes each, oldest first. A 5000-byte cap
	// has to drop two of them: count and age are both satisfied, only size is not.
	for (let index = 0; index < 3; index += 1) {
		const dir = makeRecord(root, "dl_bytes_000" + index, { ageMs: (30 - index) * DAY });
		writeFileSync(join(dir, "child.jsonl"), "x".repeat(4000));
	}
	const result = pruneRunRecords({ root, maxAgeDays: 0, keepRuns: 100, maxBytes: 5000 });
	assert.deepEqual(result.removed, ["dl_bytes_0000", "dl_bytes_0001"], "the oldest go first");
	assert.equal(existsSync(join(root, "dl_bytes_0002")), true, "the newest record stays");
	assert.ok(result.bytesFreed >= 8000, "the freed bytes are reported: " + result.bytesFreed);
	assert.ok(result.bytesScanned >= 12_000, "the scanned bytes are reported: " + result.bytesScanned);
});

test("retention: the byte cap never removes a live record", (t) => {
	const root = tempDir(t, "delegate-retention-bytes-live");
	const live = makeRecord(root, "dl_bytelive_01", {
		ageMs: 30 * DAY,
		sealed: false,
		identity: processIdentity(process.pid),
	});
	writeFileSync(join(live, "child.jsonl"), "x".repeat(50_000));
	const sealed = makeRecord(root, "dl_byteold_01", { ageMs: 20 * DAY });
	writeFileSync(join(sealed, "child.jsonl"), "x".repeat(1000));

	const result = pruneRunRecords({ root, maxAgeDays: 0, keepRuns: 100, maxBytes: 1000 });
	assert.deepEqual(result.removed, ["dl_byteold_01"], "only the removable record pays for the cap");
	assert.equal(existsSync(live), true, "a live record is not a candidate, whatever it costs");
	assert.deepEqual(result.live, ["dl_bytelive_01"]);
});

test("retention: a dirty worktree survives, and a clean one is removed through git", { skip: !gitAvailable() }, (t) => {
	const root = tempDir(t, "delegate-retention-worktree");
	delegateEnv(t, { home: root, name: "retention-worktree" });
	const repo = tempDir(t, "delegate-retention-repo");
	assert.equal(spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo }).status, 0);
	writeFileSync(join(repo, "tracked.txt"), "base\n");
	spawnSync("git", ["add", "-A"], { cwd: repo });
	assert.equal(spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "base"], { cwd: repo }).status, 0);
	const runId = "dl_dirtytree_01";
	const worktree = createWorktree(runId, repo);
	const dir = makeRecord(root, runId, { ageMs: 30 * DAY });
	writeFileSync(join(dir, "outcome.json"), JSON.stringify({ version: 1, runId, worktree }));
	writeFileSync(join(worktree.path, "keep.txt"), "unmerged work\n");

	const dirty = pruneRunRecords({ root, maxAgeDays: 1, keepRuns: 0 });
	assert.deepEqual(dirty.removed, [], "retention must not destroy unmerged work");
	assert.equal(readFileSync(join(worktree.path, "keep.txt"), "utf8"), "unmerged work\n");
	assert.equal(existsSync(join(dir, "outcome.json")), true, "the pointer to dirty work is retained too");

	assert.equal(spawnSync("git", ["clean", "-qfd"], { cwd: worktree.path }).status, 0);
	const clean = pruneRunRecords({ root, maxAgeDays: 1, keepRuns: 0 });
	assert.deepEqual(clean.removed, [runId]);
	assert.equal(existsSync(worktree.path), false);
	const registered = spawnSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf8" });
	assert.doesNotMatch(registered.stdout, new RegExp(worktree.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "git metadata is removed with the checkout");
});

test("retention: a worktree run that never sealed still cleans up its checkout", { skip: !gitAvailable() }, (t) => {
	const root = tempDir(t, "delegate-retention-unsealed-worktree");
	delegateEnv(t, { home: root, name: "retention-unsealed-worktree" });
	const repo = tempDir(t, "delegate-retention-unsealed-repo");
	assert.equal(spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo }).status, 0);
	writeFileSync(join(repo, "tracked.txt"), "base\n");
	spawnSync("git", ["add", "-A"], { cwd: repo });
	assert.equal(
		spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "base"], { cwd: repo }).status,
		0,
	);
	const runId = "dl_unsealed_01";
	const worktree = createWorktree(runId, repo);
	const dir = makeRecord(root, runId, { ageMs: 30 * DAY });
	// A run killed before it settled has no outcome.json. spec.json is the only
	// record of the checkout, and deleting the record without the checkout
	// orphans it in `git worktree list` with nothing left pointing at it.
	writeFileSync(join(dir, "spec.json"), JSON.stringify({ version: 1, runId, worktree }));

	const result = pruneRunRecords({ root, maxAgeDays: 1, keepRuns: 0 });
	assert.deepEqual(result.removed, [runId]);
	assert.equal(existsSync(worktree.path), false, "the checkout goes with its record");
	assert.equal(existsSync(dir), false);
	const registered = spawnSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf8" });
	assert.doesNotMatch(
		registered.stdout,
		new RegExp(worktree.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
		"git metadata is removed with the checkout",
	);
});

test("retention: a missing root is not an error", () => {
	const result = pruneRunRecords({ root: join(tmpdir(), "delegate-no-such-root-" + process.pid) });
	assert.deepEqual(result, { scanned: 0, removed: [], kept: 0, live: [], bytesFreed: 0, bytesScanned: 0 });
});

test("retention: the policy reads the environment and ignores nonsense", () => {
	const defaults = retentionPolicy({});
	assert.equal(defaults.keepRuns, DEFAULT_KEEP_RUNS);
	assert.equal(defaults.maxAgeDays, DEFAULT_RETENTION_DAYS);
	assert.equal(defaults.maxBytes, DEFAULT_MAX_BYTES);
	assert.deepEqual(retentionPolicy({ PI_DELEGATE_MAX_RUNS: "3", PI_DELEGATE_RETENTION_DAYS: "0" }), {
		keepRuns: 3,
		maxAgeDays: 0,
		maxBytes: DEFAULT_MAX_BYTES,
	});
	assert.deepEqual(retentionPolicy({ PI_DELEGATE_MAX_RUNS: "many", PI_DELEGATE_RETENTION_DAYS: "-2" }), defaults);
	assert.deepEqual(retentionPolicy({ PI_DELEGATE_MAX_RUNS: "", PI_DELEGATE_RETENTION_DAYS: "  " }), defaults);
});
