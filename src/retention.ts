/**
 * retention.ts - reclaim disk from run records nobody will read again.
 *
 * Every delegation leaves a directory behind: two capped logs plus a handful of
 * JSON records. Nothing else deletes them, so an agent that delegates for months
 * accumulates gigabytes. Retention was bounded twice, by age and by count, and
 * neither bound was a size bound: 32 MiB of stdout and 32 MiB of stderr per run,
 * times a hundred kept runs, is 6.4 GB of headroom that no configuration
 * limited. It is now bounded three times, and bytes is the one that answers the
 * question the others only approximate.
 *
 * It is a background chore: it never reports a failure into a run outcome.
 *
 * A record is never removed while it can still produce a verdict:
 * - a run this process still follows (the registry knows it is not terminal),
 * - a record with no exit and no outcome whose supervisor is provably alive,
 * - a record with no exit, no outcome, and no identity: without an identity its
 *   liveness cannot be proven either way, so it is kept rather than guessed at,
 * - a record inside the minimum age, which is what protects a run that was
 *   admitted a moment ago and has not written its metadata yet.
 */

import { existsSync, lstatSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { identityAlive, type ProcessIdentity } from "./identity.ts";
import { delegateRoot, isRunId, readJson, value } from "./spawn.ts";
import { removeSealedWorktree, removeWorktree, type WorktreeIntegration, type WorktreeRef } from "./worktree.ts";
import { pruneCaptures } from "./exact.ts";

const KEEP_ENV = "PI_DELEGATE_MAX_RUNS";
const AGE_ENV = "PI_DELEGATE_RETENTION_DAYS";
const BYTES_ENV = "PI_DELEGATE_MAX_BYTES";

/** Keep the hundred most recent records: enough history to read, not enough to grow. */
export const DEFAULT_KEEP_RUNS = 100;
/** A week of sealed records answers "what did that delegation do" without hoarding. */
export const DEFAULT_RETENTION_DAYS = 7;
/** 512 MiB across every record: roughly eight capped runs' worth of worst case. */
export const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
/** Newer than this is never removed, whatever the count says. */
export const MIN_AGE_MS = 10 * 60_000;

const DAY_MS = 86_400_000;

export interface RetentionPolicy {
	/** Records kept once the age rule has run. 0 keeps only what is live. */
	keepRuns: number;
	/** Records older than this are removed. 0 disables the age rule. */
	maxAgeDays: number;
	/** Total bytes across every record. 0 disables the size rule. */
	maxBytes: number;
}

function nonNegativeInt(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value) || value < 0) return fallback;
	return Math.trunc(value);
}

/** Read the policy from the environment, falling back to the defaults. */
export function retentionPolicy(env: NodeJS.ProcessEnv = process.env): RetentionPolicy {
	return {
		keepRuns: nonNegativeInt(env[KEEP_ENV], DEFAULT_KEEP_RUNS),
		maxAgeDays: nonNegativeInt(env[AGE_ENV], DEFAULT_RETENTION_DAYS),
		maxBytes: nonNegativeInt(env[BYTES_ENV], DEFAULT_MAX_BYTES),
	};
}

export interface PruneOptions {
	/** Run-record root. Defaults to the delegate root. */
	root?: string;
	/** Overrides `retentionPolicy().keepRuns`. */
	keepRuns?: number;
	/** Overrides `retentionPolicy().maxAgeDays`. */
	maxAgeDays?: number;
	/** Overrides `retentionPolicy().maxBytes`. */
	maxBytes?: number;
	/** Clock, for tests. */
	now?: number;
	/** Runs this process is still following: never removed. */
	isLive?: (runId: string) => boolean;
	/** Entries one checkout may be walked for. Defaults to WORKTREE_ENTRY_BUDGET. */
	worktreeEntryBudget?: number;
}

export interface PruneResult {
	/** Run directories that belong to this extension. */
	scanned: number;
	/** Run ids whose directory was removed. */
	removed: string[];
	/** Records left in place. */
	kept: number;
	/** Run ids skipped because they can still produce a verdict. */
	live: string[];
	/** Bytes freed by this pass. */
	bytesFreed: number;
	/** Bytes held by every record and every checkout, before this pass. */
	bytesScanned: number;
	/** Branches kept because they hold commits the base does not. */
	keptBranches?: Array<{ runId: string; branch: string; tip: string }>;
	/** Request claims removed with the runs they named. */
	requestsRemoved?: number;
	/** Provider captures removed by the age rule. */
	capturesRemoved?: number;
}

interface Candidate {
	runId: string;
	dir: string;
	ageMs: number;
	bytes: number;
	/** The part of `bytes` held by the run's checkout under <root>/worktrees. */
	worktreeBytes: number;
	/** The checkout scan hit its entry budget, so its bytes are a floor. */
	worktreeTruncated: boolean;
}

interface MetaShape {
	startedAt?: number;
	identity?: ProcessIdentity;
}

interface OutcomeShape {
	worktree?: WorktreeRef;
}

/** True when the directory is a run record this extension may consider. */
function isRunRecord(root: string, name: string): { dir: string; mtimeMs: number } | undefined {
	// Run ids are `dl_<time36>_<random hex>`. Anything else is not ours to delete.
	if (!isRunId(name)) return undefined;
	const dir = join(root, name);
	try {
		const stats = lstatSync(dir);
		// A symlink is not a record this module created, so it is not one to delete.
		if (!stats.isDirectory()) return undefined;
		return { dir, mtimeMs: stats.mtimeMs };
	} catch {
		return undefined;
	}
}

/**
 * How many filesystem entries one checkout may be walked for.
 *
 * `node_modules` and `target` are exactly the directories a long delegation
 * creates, and walking all of one would stall `session_start` behind a scan whose
 * only purpose is a byte cap. A checkout past the budget is counted as "at least
 * this much", which is what the cap needs to decide anything.
 */
export const WORKTREE_ENTRY_BUDGET = 10_000;

export interface ByteScan {
	bytes: number;
	entries: number;
	truncated: boolean;
}

/** Bounded total size of a directory tree. */
export function boundedBytes(dir: string, budget: number = WORKTREE_ENTRY_BUDGET): ByteScan {
	let bytes = 0;
	let entries = 0;
	let truncated = false;
	const walk = (path: string): void => {
		if (truncated) return;
		let names: string[];
		try {
			names = readdirSync(path);
		} catch {
			return;
		}
		for (const name of names) {
			entries += 1;
			if (entries > budget) {
				truncated = true;
				return;
			}
			const child = join(path, name);
			try {
				const stats = lstatSync(child);
				if (stats.isFile()) bytes += stats.size;
				else if (stats.isDirectory()) walk(child);
			} catch {
				// a file that vanished mid-scan costs a few bytes of accuracy
			}
		}
	};
	walk(dir);
	return { bytes, entries, truncated };
}

/** Bytes held by every file inside one record. Directories are flat by design. */
function recordBytes(dir: string): number {
	let total = 0;
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return 0;
	}
	for (const name of names) {
		try {
			const stats = lstatSync(join(dir, name));
			if (stats.isFile()) total += stats.size;
			else if (stats.isDirectory()) total += recordBytes(join(dir, name));
		} catch {
			// a file that vanished mid-scan costs a few bytes of accuracy
		}
	}
	return total;
}

/** True when the run already produced a verdict, so nothing can be lost by pruning. */
function sealed(dir: string): boolean {
	if (existsSync(join(dir, "outcome.json"))) return true;
	const state = readJson<{ exit?: unknown }>(join(dir, "state.json"));
	if (state.kind === "ok" && state.value.exit) return true;
	// The three files state.json replaced.
	return existsSync(join(dir, "exit.json"));
}

/**
 * Sort one record into live or candidate.
 *
 * Live means "can still produce a verdict". Candidate means "no verdict, no
 * provable liveness, or already sealed": the only records a rule may pick.
 */
function classify(
	record: { dir: string; mtimeMs: number },
	runId: string,
	now: number,
	isLive: ((runId: string) => boolean) | undefined,
	worktrees: Map<string, ByteScan>,
): Candidate | "live" {
	if (isLive?.(runId)) return "live";
	const meta = value(readJson<MetaShape>(join(record.dir, "meta.json")));
	const done = sealed(record.dir);
	if (!done && (!meta?.identity || identityAlive(meta.identity))) return "live";
	const startedAt = typeof meta?.startedAt === "number" ? meta.startedAt : record.mtimeMs;
	const worktree = worktrees.get(runId);
	return {
		runId,
		dir: record.dir,
		ageMs: Math.max(0, now - startedAt),
		bytes: recordBytes(record.dir) + (worktree?.bytes ?? 0),
		worktreeBytes: worktree?.bytes ?? 0,
		worktreeTruncated: worktree?.truncated ?? false,
	};
}

/**
 * Bytes held by the checkouts under <root>/worktrees, by run id.
 *
 * A checkout is a full copy of a repository - `node_modules` included - so it is
 * usually hundreds of times larger than the record that points at it. Leaving it
 * out of the byte cap meant the cap described the text files and ignored the
 * gigabytes.
 */
export function worktreeBytes(root: string, budget: number = WORKTREE_ENTRY_BUDGET): Map<string, ByteScan> {
	const out = new Map<string, ByteScan>();
	const dir = join(root, "worktrees");
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return out;
	}
	for (const name of names) {
		if (!isRunId(name)) continue;
		out.set(name, boundedBytes(join(dir, name), budget));
	}
	return out;
}



/**
 * The age rule, the count cap and the size cap, over candidates ordered oldest
 * first.
 *
 * The three rules are independent, and the oldest record is always the first to
 * go: it is the one the age rule would remove next, and the one whose removal
 * gets the total closer to every budget at once.
 */
function planRemovals(candidates: Candidate[], policy: RetentionPolicy, liveBytes: number): Set<string> {
	const removable = new Set<string>();
	let total = liveBytes;
	for (const candidate of candidates) total += candidate.bytes;

	for (const candidate of candidates) {
		if (candidate.ageMs <= MIN_AGE_MS) continue;
		if (policy.maxAgeDays > 0 && candidate.ageMs > policy.maxAgeDays * DAY_MS) {
			removable.add(candidate.runId);
			total -= candidate.bytes;
		}
	}

	const surplus = candidates.length - policy.keepRuns;
	if (surplus > 0) {
		for (const candidate of candidates.slice(0, surplus)) {
			if (candidate.ageMs <= MIN_AGE_MS || removable.has(candidate.runId)) continue;
			removable.add(candidate.runId);
			total -= candidate.bytes;
		}
	}

	if (policy.maxBytes > 0) {
		for (const candidate of candidates) {
			if (total <= policy.maxBytes) break;
			if (candidate.ageMs <= MIN_AGE_MS || removable.has(candidate.runId)) continue;
			removable.add(candidate.runId);
			total -= candidate.bytes;
		}
	}
	return removable;
}

/** The plan one pass of the policy produces, before anything is deleted. */
interface Scan {
	root: string;
	policy: RetentionPolicy;
	candidates: Candidate[];
	live: string[];
	liveBytes: number;
	totalBytes: number;
	removable: Set<string>;
	/** Bytes of checkouts no candidate owns: counted, never attributed. */
	orphanWorktreeBytes: number;
	/** Bytes of every checkout under <root>/worktrees, live runs included. */
	worktreeTotalBytes: number;
	/** Checkouts whose walk hit the entry budget. */
	truncatedWorktrees: string[];
}

/**
 * Read the record root and compute what the policy would do.
 *
 * Shared by the prune and by the report, so "what the next prune removes" and
 * "what this prune removed" cannot disagree: a caller that only reports is
 * looking at the same computation the deleting pass runs.
 */
function scan(options: PruneOptions): Scan {
	const now = options.now ?? Date.now();
	const read = retentionPolicy();
	const policy: RetentionPolicy = {
		keepRuns: Math.max(0, options.keepRuns ?? read.keepRuns),
		maxAgeDays: Math.max(0, options.maxAgeDays ?? read.maxAgeDays),
		maxBytes: Math.max(0, options.maxBytes ?? read.maxBytes),
	};
	const root = options.root ?? delegateRoot();
	const budget = Math.max(1, options.worktreeEntryBudget ?? WORKTREE_ENTRY_BUDGET);
	const worktrees = worktreeBytes(root, budget);
	const candidates: Candidate[] = [];
	const live: string[] = [];
	let liveBytes = 0;
	let orphanWorktreeBytes = 0;
	let worktreeTotalBytes = 0;
	const truncatedWorktrees: string[] = [];
	for (const [runId, scan] of worktrees) {
		worktreeTotalBytes += scan.bytes;
		if (scan.truncated) truncatedWorktrees.push(runId);
	}

	let names: string[];
	try {
		names = readdirSync(root);
	} catch {
		// Even with no records, checkouts can be on disk: a record removed by hand
		// leaves its checkout behind, and that is real usage.
		for (const scan of worktrees.values()) orphanWorktreeBytes += scan.bytes;
		return {
			root,
			policy,
			candidates,
			live,
			liveBytes: 0,
			totalBytes: orphanWorktreeBytes,
			removable: new Set(),
			orphanWorktreeBytes,
			worktreeTotalBytes,
			truncatedWorktrees,
		};
	}

	const seen = new Set<string>();
	for (const name of names) {
		const record = isRunRecord(root, name);
		if (!record) continue;
		seen.add(name);
		const classified = classify(record, name, now, options.isLive, worktrees);
		if (classified === "live") {
			live.push(name);
			// A live record still occupies disk, so it counts toward the total even
			// though no rule may remove it.
			liveBytes += recordBytes(record.dir) + (worktrees.get(name)?.bytes ?? 0);
			continue;
		}
		candidates.push(classified);
	}
	for (const [runId, scan] of worktrees) {
		if (!seen.has(runId)) orphanWorktreeBytes += scan.bytes;
	}

	// Oldest first: the age rule, the count cap and the size cap all want that order.
	candidates.sort((left, right) => right.ageMs - left.ageMs);
	const removable = planRemovals(candidates, policy, liveBytes + orphanWorktreeBytes);
	const totalBytes =
		liveBytes + orphanWorktreeBytes + candidates.reduce((sum, candidate) => sum + candidate.bytes, 0);
	return { root, policy, candidates, live, liveBytes, totalBytes, removable, orphanWorktreeBytes, worktreeTotalBytes, truncatedWorktrees };
}

export interface RetentionScan {
	/** The record root that was read. */
	root: string;
	/** The policy the scan applied. */
	policy: RetentionPolicy;
	/** Run records this extension owns. */
	total: number;
	/** Run ids that can still produce a verdict, so no rule may remove them. */
	live: string[];
	/** Bytes held by every record and every checkout. */
	bytes: number;
	/** The part of `bytes` held by checkouts under <root>/worktrees. */
	worktreeBytes: number;
	/** Checkouts whose byte walk hit the entry budget, so their size is a floor. */
	truncatedWorktrees: string[];
	/** Run ids the next prune would remove. */
	removable: string[];
	/** Age of the oldest record, or undefined when there is none. */
	oldestAgeMs?: number;
}

/**
 * What the next prune would do, without doing it.
 *
 * Retention used to be observable only through its own deletions: a session
 * learned that a record was old enough by finding it gone. This answers the same
 * question before the answer is permanent.
 */
export function scanRetention(options: PruneOptions = {}): RetentionScan {
	const plan = scan(options);
	return {
		root: plan.root,
		policy: plan.policy,
		total: plan.candidates.length + plan.live.length,
		live: plan.live,
		bytes: plan.totalBytes,
		worktreeBytes: plan.worktreeTotalBytes,
		truncatedWorktrees: plan.truncatedWorktrees,
		removable: plan.candidates.filter((candidate) => plan.removable.has(candidate.runId)).map((candidate) => candidate.runId),
		// Candidates are ordered oldest first, so the head is the oldest.
		oldestAgeMs: plan.candidates[0]?.ageMs,
	};
}

/**
 * Remove expired and surplus run records. Best effort: a directory that cannot
 * be read or removed stays, and the next pass tries again.
 */
export function pruneRunRecords(options: PruneOptions = {}): PruneResult {
	const plan = scan(options);
	const result: PruneResult = {
		scanned: plan.candidates.length + plan.live.length,
		removed: [],
		live: plan.live,
		kept: 0,
		bytesFreed: 0,
		bytesScanned: plan.totalBytes,
	};
	for (const candidate of plan.candidates) {
		if (!plan.removable.has(candidate.runId)) {
			result.kept += 1;
			continue;
		}
		const released = releaseWorktree(plan.root, candidate.dir);
		if (!released.ok) {
			result.kept += 1;
			continue;
		}
		if (released.keptBranchTip) {
			const branch = released.branch ?? `delegate/${candidate.runId}`;
			result.keptBranches = [...(result.keptBranches ?? []), { runId: candidate.runId, branch, tip: released.keptBranchTip }];
		}
		try {
			rmSync(candidate.dir, { recursive: true, force: true });
			result.removed.push(candidate.runId);
			result.bytesFreed += candidate.bytes;
		} catch {
			result.kept += 1;
		}
	}
	const requestsRemoved = releaseRequestRecords(plan.root, result.removed, options.now ?? Date.now());
	if (requestsRemoved > 0) result.requestsRemoved = requestsRemoved;
	// Provider captures are delivery metadata with the same age rule as a record:
	// a capture older than the retention window names a conversation nothing keeps.
	const capturesRemoved = pruneCaptures(plan.policy.maxAgeDays * DAY_MS, options.now ?? Date.now());
	if (capturesRemoved > 0) result.capturesRemoved = capturesRemoved;
	return result;
}

/**
 * Remove the request claims of runs that no longer exist.
 *
 * A claim is the record that says "this key already started that run". Keeping
 * it after the run is gone answers a retry with a handle to nothing; keeping it
 * forever costs a file per delegation. The MIN_AGE guard is what keeps a claim
 * written a millisecond ago, before its spec exists, from being collected.
 */
function releaseRequestRecords(root: string, removed: readonly string[], now: number): number {
	const dir = join(root, "requests");
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return 0;
	}
	const gone = new Set(removed);
	let count = 0;
	for (const name of names) {
		if (!name.startsWith("start_") || !name.endsWith(".json")) continue;
		const path = join(dir, name);
		const record = value(readJson<{ runId?: unknown; createdAt?: unknown }>(path));
		const runId = typeof record?.runId === "string" ? record.runId : undefined;
		const createdAt = typeof record?.createdAt === "number" ? record.createdAt : 0;
		const stale = !runId || gone.has(runId) || (!existsSync(join(root, runId)) && now - createdAt > MIN_AGE_MS);
		if (!stale) continue;
		try {
			unlinkSync(path);
			count += 1;
		} catch {
			// a claim another prune already removed is not an error
		}
	}
	return count;
}

interface ReleaseResult {
	ok: boolean;
	keptBranchTip?: string;
	branch?: string;
}

/**
 * Remove the git worktree a record created, if it is inside our own root.
 *
 * The record is the only pointer to the checkout, so removing one without the
 * other leaves an orphan directory that `git worktree list` reports forever. A
 * path outside the record root is left alone: it is not ours to delete.
 *
 * Two tiers, decided by the record. A sealed run whose patch verified takes the
 * force tier and may keep its branch; an unsealed record, a failed integration,
 * or an uncaptured patch keeps the checkout unless it is clean.
 */
function releaseWorktree(root: string, dir: string): ReleaseResult {
	const worktree = recordWorktree(dir);
	const path = worktree?.path;
	if (!path) return { ok: true };
	const worktreeRoot = resolve(root, "worktrees");
	const resolved = resolve(path);
	if (!resolved.startsWith(worktreeRoot + "/") && resolved !== worktreeRoot) return { ok: true };
	if (!existsSync(resolved)) return { ok: true };
	if (worktreeReferencedElsewhere(root, resolved, dir)) return { ok: true };
	if (!worktree.repo || !worktree.branch) return { ok: false };
	const outcome = value(readJson<{ integration?: WorktreeIntegration }>(join(dir, "outcome.json")));
	const integration = outcome?.integration;
	if (outcome && integration?.captured && !integration.error) {
		const removal = removeSealedWorktree(worktree, integration);
		return { ok: removal.removed, keptBranchTip: removal.keptBranchTip, branch: worktree.branch };
	}
	// A dirty tree, a missing repository, or a git failure all preserve both the
	// checkout and its record: nothing recorded the work it holds.
	return { ok: removeWorktree(worktree) };
}

/**
 * The checkout a record points at, from whichever file still has it.
 *
 * A run killed before it settled never wrote outcome.json, so spec.json is the
 * only record of the checkout this process created. Reading outcome.json alone
 * deleted that record and orphaned the checkout in `git worktree list` forever,
 * taking the only pointer to any unmerged work with it.
 */
function recordWorktree(dir: string): WorktreeRef | undefined {
	const outcome = value(readJson<OutcomeShape>(join(dir, "outcome.json")));
	if (outcome?.worktree) return outcome.worktree;
	const spec = value(readJson<{ worktree?: WorktreeRef }>(join(dir, "spec.json")));
	return spec?.worktree;
}

function worktreeReferencedElsewhere(root: string, path: string, excludedDir: string): boolean {
	let names: string[];
	try {
		names = readdirSync(root);
	} catch {
		return true;
	}
	for (const name of names) {
		if (!isRunId(name)) continue;
		const dir = join(root, name);
		if (dir === excludedDir) continue;
		const worktree = recordWorktree(dir);
		if (worktree?.path && resolve(worktree.path) === path) return true;
	}
	return false;
}

/** Total bytes a record directory holds, for a caller that wants to report it. */
export function bytesOf(dir: string): number {
	try {
		return recordBytes(dir);
	} catch {
		return 0;
	}
}

/** Size of one file, or 0. Used by tests and by the byte cap. */
export function fileBytes(path: string): number {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}
