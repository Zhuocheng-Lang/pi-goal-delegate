/**
 * mutations.ts - what a delegation changed on the host, measured.
 *
 * A run that shares the parent's checkout used to record zero evidence of what
 * it did: the outcome carried the child's summary and nothing about the tree. A
 * child can lose work by committing to the index, or claim work it never did,
 * and both were invisible.
 *
 * Two measurements, both from git, both cheap:
 *
 *   head       the commit HEAD names, before and after
 *   index      the tree object of the index (git write-tree), before and after
 *   status     every path `git status --porcelain` names, split into tracked
 *              changes and untracked files
 *
 * Every probe runs with `-c core.fsmonitor=false`. A repository with a
 * filesystem monitor installed starts its daemon on the first status call, and a
 * delegation asks for status several times; the daemon would outlive the run
 * that spawned it. A directory that is not a Git repository is not an error:
 * the snapshot says it has no repository, and the report is empty.
 */

import { execFile } from "node:child_process";

/** One porcelain entry: the two status columns and the path they describe. */
export interface WorkspaceEntry {
	/** The two-character status code git wrote, e.g. " M", "M ", "??", "A ". */
	status: string;
	path: string;
}

/** What the workspace looked like at one moment. */
export interface WorkspaceSnapshot {
	/** The repository root, when the directory is inside one. */
	repo?: string;
	/** The commit HEAD pointed at. */
	head?: string;
	/** The tree object of the index: any staged change moves it. */
	indexTree?: string;
	/** Porcelain entries, bounded by the entry limit. */
	entries: WorkspaceEntry[];
	/** True when the report was cut at the entry limit. */
	truncated: boolean;
	/** Why the snapshot could not be taken, if it could not. */
	error?: string;
}

/** What changed between two snapshots. */
export interface MutationReport {
	headBefore?: string;
	headAfter?: string;
	headMoved: boolean;
	indexChanged: boolean;
	/** Tracked paths that changed (staged or unstaged). */
	changedFiles: string[];
	/** Paths git reports as untracked. */
	untrackedFiles: string[];
	/** The report was cut at its entry limit. */
	truncated: boolean;
}

/** How many porcelain entries a snapshot keeps before it says it truncated. */
export const DEFAULT_MUTATION_LIMIT = 200;

export interface GitProbe {
	ok: boolean;
	stdout: string;
	stderr: string;
}

/**
 * One git probe, awaited.
 *
 * `spawnSync` was the obvious way to read three values in a row, and it blocks
 * the parent's event loop for the whole of it: a `git status` on a large
 * repository is seconds, and the parent is the process a human is typing into.
 * The probes do not depend on each other, so they also run together.
 */
function runGit(args: readonly string[], cwd: string): Promise<GitProbe> {
	return new Promise<GitProbe>((resolveProbe) => {
		execFile(
			"git",
			["-c", "core.fsmonitor=false", ...args],
			{ cwd, encoding: "utf8", timeout: 60_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
			(error, stdout, stderr) => {
				resolveProbe({
					ok: !error,
					stdout: (stdout ?? "").replace(/\s+$/u, ""),
					stderr: (stderr ?? "").trim() || (error ? String(error) : ""),
				});
			},
		);
	});
}

/** One porcelain line as an entry, keeping the status columns exactly as git wrote them. */
export function porcelainEntry(line: string): WorkspaceEntry | undefined {
	if (line.length < 4) return undefined;
	const status = line.slice(0, 2);
	const body = line.slice(3);
	if (!body) return undefined;
	// A rename prints "old -> new"; the path that exists afterwards is the one a
	// later diff would name.
	const path = body.includes(" -> ") ? (body.split(" -> ").pop() ?? body) : body;
	return { status, path: path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path };
}

/** The porcelain entries of a status report. */
export function porcelainEntries(status: string): WorkspaceEntry[] {
	const out: WorkspaceEntry[] = [];
	for (const line of status.split("\n")) {
		if (!line.trim()) continue;
		const entry = porcelainEntry(line);
		if (entry) out.push(entry);
	}
	return out;
}

/**
 * Take one snapshot of a workspace.
 *
 * The order matters: HEAD identifies the base, `write-tree` hashes the index,
 * and status names the paths. All three come from the same repository, and a
 * directory outside one answers with no repository rather than an error.
 */
export async function snapshotWorkspace(cwd: string, options: { limit?: number } = {}): Promise<WorkspaceSnapshot> {
	const limit = Math.max(1, options.limit ?? DEFAULT_MUTATION_LIMIT);
	const root = await runGit(["rev-parse", "--show-toplevel"], cwd);
	if (!root.ok || !root.stdout) {
		return { entries: [], truncated: false };
	}
	const repo = root.stdout;
	// Three independent reads: issued together, so the seal waits for the slowest
	// one instead of for their sum.
	const [head, index, status] = await Promise.all([
		runGit(["rev-parse", "HEAD"], repo),
		runGit(["write-tree"], repo),
		runGit(["status", "--porcelain"], repo),
	]);
	if (!status.ok) {
		return {
			repo,
			...(head.ok ? { head: head.stdout } : {}),
			...(index.ok ? { indexTree: index.stdout } : {}),
			entries: [],
			truncated: false,
			error: status.stderr || "git status failed",
		};
	}
	const all = porcelainEntries(status.stdout);
	return {
		repo,
		...(head.ok ? { head: head.stdout } : {}),
		...(index.ok ? { indexTree: index.stdout } : {}),
		entries: all.slice(0, limit),
		truncated: all.length > limit,
	};
}

/** The paths a snapshot already reported, split the way a report splits them. */
function pathsOf(snapshot: WorkspaceSnapshot | undefined): { changed: Set<string>; untracked: Set<string> } {
	const changed = new Set<string>();
	const untracked = new Set<string>();
	for (const entry of snapshot?.entries ?? []) {
		if (entry.status === "??") untracked.add(entry.path);
		else if (entry.status.trim()) changed.add(entry.path);
	}
	return { changed, untracked };
}

/**
 * The mutation report between a snapshot taken at admission and one taken at seal.
 *
 * The report is a difference, not a listing: a checkout that was already dirty
 * when the run was admitted names those paths at the seal too, and counting them
 * as the run's work would let a run that did nothing pass `expectChanges` and be
 * credited with the caller's uncommitted edits.
 *
 * The comparison is by path, not by content. A file the caller had already
 * modified and the child modified again is indistinguishable from one the child
 * never touched, so it is left out. That is the honest direction for an error:
 * the report can under-credit a run, and it cannot attribute somebody else's
 * work to it.
 */
export function mutationReport(before: WorkspaceSnapshot | undefined, after: WorkspaceSnapshot): MutationReport {
	const headBefore = before?.head;
	const headAfter = after.head;
	const prior = pathsOf(before);
	const now = pathsOf(after);
	const changed = new Set([...now.changed].filter((path) => !prior.changed.has(path)));
	const untracked = new Set([...now.untracked].filter((path) => !prior.untracked.has(path)));
	return {
		...(headBefore ? { headBefore } : {}),
		...(headAfter ? { headAfter } : {}),
		headMoved: Boolean(headBefore && headAfter && headBefore !== headAfter),
		// A missing index tree on either side cannot be compared; only two readable
		// trees that differ are a changed index.
		indexChanged: Boolean(before?.indexTree && after.indexTree && before.indexTree !== after.indexTree),
		changedFiles: [...changed].slice(0, DEFAULT_MUTATION_LIMIT),
		untrackedFiles: [...untracked].slice(0, DEFAULT_MUTATION_LIMIT),
		truncated: Boolean(before?.truncated || after.truncated),
	};
}

/** Whether a report records any change at all. */
export function mutationsObserved(report: MutationReport | undefined): boolean {
	if (!report) return false;
	return report.headMoved || report.changedFiles.length > 0 || report.untrackedFiles.length > 0;
}
