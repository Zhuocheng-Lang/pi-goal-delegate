/**
 * retention.ts - reclaim disk from run records nobody will read again.
 *
 * Every delegation leaves a directory behind: two capped logs plus a handful of
 * JSON records. Nothing else deletes them, so an agent that delegates for months
 * accumulates gigabytes. Retention is bounded twice, by age and by count, and it
 * is a background chore: it never reports a failure into a run outcome.
 *
 * A record is never removed while it can still produce a verdict:
 * - a run this process still follows (the registry knows it is not terminal),
 * - a record with no exit and no outcome whose supervisor is provably alive,
 * - a record with no exit, no outcome, and no identity: without an identity its
 *   liveness cannot be proven either way, so it is kept rather than guessed at.
 *   This is the non-procfs case, where identity is unavailable by design,
 * - a record inside the minimum age, which is what protects a run that was
 *   admitted a moment ago and has not written its metadata yet.
 */

import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { identityAlive, type ProcessIdentity } from "./identity.ts";
import { delegateRoot, readJson } from "./spawn.ts";

const KEEP_ENV = "PI_DELEGATE_MAX_RUNS";
const AGE_ENV = "PI_DELEGATE_RETENTION_DAYS";

/** Keep the hundred most recent records: enough history to read, not enough to grow. */
export const DEFAULT_KEEP_RUNS = 100;
/** A week of sealed records answers "what did that delegation do" without hoarding. */
export const DEFAULT_RETENTION_DAYS = 7;
/** Newer than this is never removed, whatever the count says. */
export const MIN_AGE_MS = 10 * 60_000;

/** Run ids are `dl_<time36>_<random hex>`. Anything else is not ours to delete. */
const RUN_ID = /^dl_[a-z0-9]+_[a-z0-9]+$/u;
const DAY_MS = 86_400_000;

export interface RetentionPolicy {
	/** Records kept once the age rule has run. 0 keeps only what is live. */
	keepRuns: number;
	/** Records older than this are removed. 0 disables the age rule. */
	maxAgeDays: number;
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
	};
}

export interface PruneOptions {
	/** Run-record root. Defaults to the delegate root. */
	root?: string;
	/** Overrides `retentionPolicy().keepRuns`. */
	keepRuns?: number;
	/** Overrides `retentionPolicy().maxAgeDays`. */
	maxAgeDays?: number;
	/** Clock, for tests. */
	now?: number;
	/** Runs this process is still following: never removed. */
	isLive?: (runId: string) => boolean;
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
}

interface Candidate {
	runId: string;
	dir: string;
	ageMs: number;
}

interface MetaShape {
	startedAt?: number;
	identity?: ProcessIdentity;
}

/** True when the directory is a run record this extension may consider. */
function isRunRecord(root: string, name: string): { dir: string; mtimeMs: number } | undefined {
	if (!RUN_ID.test(name)) return undefined;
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
 * Sort one record into live or candidate.
 *
 * Live means "can still produce a verdict". Candidate means "no verdict, no
 * provable liveness, or already sealed": the only records age and count may pick.
 */
function classify(
	record: { dir: string; mtimeMs: number },
	runId: string,
	now: number,
	isLive: ((runId: string) => boolean) | undefined,
): Candidate | "live" {
	if (isLive?.(runId)) return "live";
	const meta = readJson<MetaShape>(join(record.dir, "meta.json"));
	const sealed = existsSync(join(record.dir, "exit.json")) || existsSync(join(record.dir, "outcome.json"));
	if (!sealed && (!meta?.identity || identityAlive(meta.identity))) return "live";
	const startedAt = typeof meta?.startedAt === "number" ? meta.startedAt : record.mtimeMs;
	return { runId, dir: record.dir, ageMs: Math.max(0, now - startedAt) };
}

/** The age rule plus the count cap, over candidates ordered oldest first. */
function planRemovals(candidates: Candidate[], policy: RetentionPolicy): Set<string> {
	const removable = new Set<string>();
	for (const candidate of candidates) {
		if (candidate.ageMs <= MIN_AGE_MS) continue;
		if (policy.maxAgeDays > 0 && candidate.ageMs > policy.maxAgeDays * DAY_MS) removable.add(candidate.runId);
	}
	const surplus = candidates.length - policy.keepRuns;
	if (surplus > 0) {
		// Oldest first, so capacity trimming removes what the age rule would remove next.
		for (const candidate of candidates.slice(0, surplus)) {
			if (candidate.ageMs > MIN_AGE_MS) removable.add(candidate.runId);
		}
	}
	return removable;
}

/**
 * Remove expired and surplus run records. Best effort: a directory that cannot
 * be read or removed stays, and the next pass tries again.
 */
export function pruneRunRecords(options: PruneOptions = {}): PruneResult {
	const now = options.now ?? Date.now();
	const policy = retentionPolicy();
	const keepRuns = Math.max(0, options.keepRuns ?? policy.keepRuns);
	const maxAgeDays = Math.max(0, options.maxAgeDays ?? policy.maxAgeDays);
	const root = options.root ?? delegateRoot();
	const result: PruneResult = { scanned: 0, removed: [], kept: 0, live: [] };

	let names: string[];
	try {
		names = readdirSync(root);
	} catch {
		return result;
	}

	const candidates: Candidate[] = [];
	for (const name of names) {
		const record = isRunRecord(root, name);
		if (!record) continue;
		result.scanned += 1;
		const classified = classify(record, name, now, options.isLive);
		if (classified === "live") {
			result.live.push(name);
			continue;
		}
		candidates.push(classified);
	}

	// Oldest first: the age rule and the count cap both want that order.
	candidates.sort((left, right) => right.ageMs - left.ageMs);
	const removable = planRemovals(candidates, { keepRuns, maxAgeDays });

	for (const candidate of candidates) {
		if (!removable.has(candidate.runId)) {
			result.kept += 1;
			continue;
		}
		try {
			rmSync(candidate.dir, { recursive: true, force: true });
			result.removed.push(candidate.runId);
		} catch {
			result.kept += 1;
		}
	}
	return result;
}
