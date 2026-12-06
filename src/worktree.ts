/**
 * worktree.ts - give a delegated child its own checkout.
 *
 * Two children editing the same working tree fight over every file they touch:
 * a build in one rewrites what the other is reading, and a `git status` in
 * either reports the other's work. A child that asks for `worktree: true` gets
 * `git worktree add` in a directory of its own, on a branch of its own, and the
 * parent records where it is.
 *
 * The checkout is kept by default. Removing a directory that holds the only copy
 * of a child's work is a decision for the human, so
 * `PI_DELEGATE_KEEP_WORKTREES=0` is what opts into cleanup - and cleanup has
 * two tiers, because two different things can be on disk:
 *
 *   uncaptured  the child's edits exist only in the checkout. Removal requires a
 *               clean `git status`, and the branch stays.
 *   sealed      `changes.patch` holds the child's work, verified on disk. The
 *               checkout is force-removed, and the branch is deleted only when
 *               it carries no commit the base does not already have.
 *
 * The old rule was the first tier only. A dirty checkout holding an exported
 * patch was therefore never removed, `PI_DELEGATE_KEEP_WORKTREES=0` skipped it,
 * and every prune kept it: one directory per run, forever.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { delegateRoot } from "./spawn.ts";

export interface WorktreeRef {
	/** Absolute path of the checkout. This is the child's cwd. */
	path: string;
	branch: string;
	/** The repository the worktree was added to. */
	repo: string;
	/** Commit from which the delegation started. */
	base?: string;
	/** The ref the caller asked for, before it was resolved to a commit. */
	baseRef?: string;
	/**
	 * Paths already modified in the source repository when this checkout was
	 * created. A patch that touches one of them applies on top of edits the
	 * caller did not make, which is the one integration failure a clean apply
	 * check cannot detect.
	 */
	sourceDirtyPaths?: string[];
}

export interface WorktreeIntegration {
	base?: string;
	head: string;
	clean: boolean;
	status: string;
	diffStat: string;
	patchPath?: string;
	applyCommand?: string;
	checkCommand?: string;
	applyCheck?: { ok: boolean; output: string };
	/**
	 * The child's work is durable outside the checkout: the tree was clean, or
	 * `changes.patch` was written and verified on disk. Only a captured run may
	 * have its checkout force-removed.
	 */
	captured: boolean;
	/** Size of `changes.patch`, when one was written. */
	patchBytes?: number;
	/** sha256 of `changes.patch`, so a later reader can prove it is the same bytes. */
	patchSha256?: string;
	/** Commits on the run's branch that the base does not contain. */
	unmergedCommits: number;
	/** Where a retained branch points, when cleanup kept it for its commits. */
	keptBranchTip?: string;
	/** Paths the patch touches that were already dirty in the source repository. */
	overlappingDirtyPaths?: string[];
	error?: string;
}

export interface GitResult {
	ok: boolean;
	stdout: string;
	stderr: string;
}

export function git(args: readonly string[], cwd: string): GitResult {
	const result = spawnSync("git", [...args], { cwd, encoding: "utf8", timeout: 60_000, windowsHide: true });
	return {
		ok: result.status === 0,
		stdout: (result.stdout ?? "").trim(),
		stderr: (result.stderr ?? "").trim() || (result.error ? String(result.error) : ""),
	};
}

/**
 * `git status --porcelain`, with its leading spaces intact.
 *
 * The porcelain format is positional: `" M path"` is an unstaged change and
 * `"M  path"` is a staged one. Trimming the output - which the ordinary helper
 * does, because a diff stat has no meaningful edge whitespace - rewrote the
 * first entry of every report into a different status than git wrote.
 *
 * `-c core.fsmonitor=false` is not about this process. A repository with a
 * filesystem monitor installed starts its daemon on the first status probe, and
 * a delegation asks for status several times per run; the daemon would outlive
 * the runs that spawned it.
 */
function gitStatus(cwd: string): GitResult {
	const result = spawnSync("git", ["-c", "core.fsmonitor=false", "status", "--porcelain"], {
		cwd,
		encoding: "utf8",
		timeout: 60_000,
		windowsHide: true,
	});
	return {
		ok: result.status === 0,
		stdout: (result.stdout ?? "").replace(/\s+$/u, ""),
		stderr: (result.stderr ?? "").trim() || (result.error ? String(result.error) : ""),
	};
}

/**
 * The paths of a porcelain report.
 *
 * A rename is written `R  old -> new`, and a path with special characters is
 * quoted; both are reduced to the path this module compares against, because the
 * comparison is "does the patch touch a file the caller already edited".
 */
export function porcelainPaths(status: string): string[] {
	const paths: string[] = [];
	for (const line of status.split("\n")) {
		if (!line.trim()) continue;
		// Two status columns, one space, then the path.
		const body = line.slice(3);
		if (!body) continue;
		const renamed = body.includes(" -> ") ? (body.split(" -> ").pop() ?? body) : body;
		const unquoted = renamed.startsWith('"') && renamed.endsWith('"') ? renamed.slice(1, -1) : renamed;
		paths.push(unquoted);
	}
	return paths;
}

/** True when `git` runs at all, which is what a worktree request needs. */
export function gitAvailable(): boolean {
	try {
		return git(["--version"], process.cwd()).ok;
	} catch {
		return false;
	}
}

/** The repository root that contains a directory, if any. */
export function repositoryRoot(cwd: string): string | undefined {
	const result = git(["rev-parse", "--show-toplevel"], cwd);
	return result.ok && result.stdout ? result.stdout : undefined;
}

/** Where a run's worktree lives. Inside the record root, one directory per run. */
export function worktreePath(runId: string): string {
	return join(delegateRoot(), "worktrees", runId);
}

export interface CreateWorktreeOptions {
	/** The commit or ref the checkout starts from. Defaults to HEAD. */
	baseRef?: string;
}

/**
 * Add a worktree for one run.
 *
 * Throws with git's own message: a repository with no commit, a missing git, a
 * base ref that is not a commit, or a path that already exists are all things
 * the caller must be told, not silently downgraded into "runs in the shared tree
 * after all".
 */
export function createWorktree(runId: string, cwd: string, options: CreateWorktreeOptions = {}): WorktreeRef {
	const repo = repositoryRoot(cwd);
	if (!repo) throw new Error(`worktree: ${cwd} is not inside a git repository.`);
	const requested = options.baseRef?.trim() || "HEAD";
	// Validated before the checkout exists: a typo in baseRef must fail admission,
	// not leave a branch pointing at the wrong commit.
	// `--end-of-options` so a ref that begins with a dash is read as a revision
	// rather than as an option to rev-parse.
	const resolved = git(["rev-parse", "--verify", "--end-of-options", `${requested}^{commit}`], repo);
	if (!resolved.ok || !resolved.stdout) {
		throw new Error(`worktree: baseRef ${requested} is not a commit in ${repo}: ${resolved.stderr || "unknown error"}`);
	}
	const base = resolved.stdout.split("\n")[0] ?? resolved.stdout;
	const path = worktreePath(runId);
	const branch = `delegate/${runId}`;
	const added = git(["worktree", "add", "--no-track", "-b", branch, path, base], repo);
	if (!added.ok) {
		throw new Error(`worktree: git worktree add failed: ${added.stderr || added.stdout || "unknown error"}`);
	}
	// What the source tree already had modified, recorded before the child can
	// add to it. A later integration report is compared against this.
	const source = gitStatus(repo);
	return {
		path,
		branch,
		repo,
		base,
		baseRef: requested,
		sourceDirtyPaths: source.ok ? porcelainPaths(source.stdout) : [],
	};
}

/**
 * Remove a worktree, but only a clean one.
 *
 * This is the conservative tier: the checkout may hold the only copy of the
 * child's work, and keeping it costs a directory while removing it costs the
 * work. The branch is never deleted here.
 */
export function removeWorktree(worktree: WorktreeRef): boolean {
	if (!existsSync(worktree.path)) return false;
	const status = gitStatus(worktree.path);
	if (!status.ok || status.stdout !== "") return false;
	return git(["worktree", "remove", "--force", worktree.path], worktree.repo).ok;
}

export interface RemoveSealedResult {
	/** The checkout is gone. */
	removed: boolean;
	/** The branch was kept, and this is the commit it points at. */
	keptBranchTip?: string;
	/** Why nothing was removed, for a caller that reports a plan. */
	reason?: string;
}

/** The commit a branch points at, if it exists. */
function branchTip(repo: string, branch: string): string | undefined {
	const result = git(["rev-parse", "--verify", `refs/heads/${branch}`], repo);
	return result.ok && result.stdout ? result.stdout.split("\n")[0] : undefined;
}

/**
 * Remove the checkout of a sealed, captured run.
 *
 * A sealed run's work is on disk as `changes.patch`, so the checkout is a copy
 * rather than the only copy, and `--force` is what lets cleanup delete a tree
 * that still shows the edits the patch already holds. The branch is a separate
 * question: commits the base does not contain are work nothing else holds, so
 * the branch stays and its tip is recorded.
 *
 * A run that is not captured takes the conservative tier instead: its edits
 * exist only inside the checkout.
 */
export function removeSealedWorktree(
	worktree: WorktreeRef,
	integration: WorktreeIntegration | undefined,
): RemoveSealedResult {
	const captured = Boolean(integration && integration.captured && !integration.error);
	if (!captured) {
		if (!existsSync(worktree.path)) return { removed: true, reason: "the checkout was already gone" };
		const removed = removeWorktree(worktree);
		return removed ? { removed } : { removed, reason: "the checkout is not clean and nothing recorded its work" };
	}
	const unmerged = integration?.unmergedCommits ?? 0;
	if (existsSync(worktree.path)) {
		const removed = git(["worktree", "remove", "--force", worktree.path], worktree.repo);
		if (!removed.ok) {
			return { removed: false, reason: removed.stderr || removed.stdout || "git worktree remove failed" };
		}
	}
	if (unmerged > 0) {
		const tip = integration?.head || branchTip(worktree.repo, worktree.branch);
		return { removed: true, keptBranchTip: tip };
	}
	// refs, not the checked-out name: the worktree that held the branch is gone,
	// and update-ref works without a working tree for the branch at all.
	git(["update-ref", "-d", `refs/heads/${worktree.branch}`], worktree.repo);
	return { removed: true };
}

function shellQuote(value: string): string {
	return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

/** The paths a patch touches, from its `diff --git` headers. */
export function patchPaths(patch: string): string[] {
	const paths = new Set<string>();
	for (const line of patch.split("\n")) {
		if (line.startsWith("+++ b/")) {
			paths.add(line.slice(6).trim());
			continue;
		}
		if (!line.startsWith("diff --git ")) continue;
		const match = /^diff --git a\/(.*) b\/(.*)$/u.exec(line);
		if (!match) continue;
		paths.add((match[2] ?? match[1] ?? "").trim());
	}
	return [...paths];
}

/**
 * Export the child's committed and uncommitted work without committing it.
 * Untracked files are appended as no-index patches, so a dirty checkout remains
 * a first-class deliverable rather than an invisible part of the result.
 */
export function exportWorktreeIntegration(worktree: WorktreeRef, runDir: string): WorktreeIntegration {
	const head = git(["rev-parse", "HEAD"], worktree.path).stdout;
	const status = gitStatus(worktree.path);
	const base = worktree.base;
	const unmerged = base && head ? Number(git(["rev-list", "--count", `${base}..HEAD`], worktree.path).stdout || 0) : 0;
	const integration: WorktreeIntegration = {
		base,
		head,
		clean: status.ok && status.stdout === "",
		status: status.stdout,
		diffStat: base ? git(["diff", "--stat", base], worktree.path).stdout : "",
		captured: false,
		unmergedCommits: Number.isFinite(unmerged) ? unmerged : 0,
	};
	if (!head || !status.ok) {
		integration.error = status.stderr || "cannot read the worktree HEAD";
		return integration;
	}
	try {
		let patch = "";
		if (base) {
			const tracked = spawnSync("git", ["diff", "--binary", "--full-index", base], {
				cwd: worktree.path,
				encoding: "utf8",
				timeout: 60_000,
				maxBuffer: 64 * 1024 * 1024,
				windowsHide: true,
			});
			if (tracked.status !== 0) throw new Error(tracked.stderr || "git diff failed");
			patch += tracked.stdout;
		}
		const untracked = spawnSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
			cwd: worktree.path,
			encoding: "utf8",
			timeout: 60_000,
			maxBuffer: 16 * 1024 * 1024,
			windowsHide: true,
		});
		if (untracked.status !== 0) throw new Error(untracked.stderr || "git ls-files failed");
		for (const file of untracked.stdout.split("\0").filter(Boolean)) {
			const addition = spawnSync("git", ["diff", "--binary", "--no-index", "--", "/dev/null", file], {
				cwd: worktree.path,
				encoding: "utf8",
				timeout: 60_000,
				maxBuffer: 64 * 1024 * 1024,
				windowsHide: true,
			});
			if (addition.status !== 0 && addition.status !== 1) throw new Error(addition.stderr || `cannot export ${file}`);
			patch += addition.stdout;
		}
		if (patch.trim()) {
			const patchPath = join(runDir, "changes.patch");
			writeFileSync(patchPath, patch, { mode: 0o600 });
			integration.patchPath = patchPath;
			integration.patchBytes = Buffer.byteLength(patch, "utf8");
			integration.patchSha256 = createHash("sha256").update(patch).digest("hex");
			integration.applyCommand = `git apply --3way ${shellQuote(patchPath)}`;
			integration.checkCommand = `git apply --check ${shellQuote(patchPath)}`;
			const check = git(["apply", "--check", patchPath], worktree.repo);
			integration.applyCheck = { ok: check.ok, output: check.stderr || check.stdout };
			// Verified on disk, not assumed: a short write or a full disk leaves a
			// patch that looks written and applies wrong. Only a patch whose bytes
			// come back identical makes the checkout removable.
			const written = readFileSync(patchPath);
			const sameBytes = written.length === integration.patchBytes;
			const sameHash = createHash("sha256").update(written).digest("hex") === integration.patchSha256;
			if (!sameBytes || !sameHash) throw new Error("changes.patch did not verify on disk");
			const overlapping = new Set(worktree.sourceDirtyPaths ?? []);
			const overlap = patchPaths(patch).filter((candidate) => overlapping.has(candidate));
			if (overlap.length > 0) integration.overlappingDirtyPaths = overlap;
		}
		integration.captured = integration.clean === true || integration.patchPath !== undefined;
	} catch (error) {
		integration.error = String(error);
		integration.captured = false;
	}
	return integration;
}

/** Whether cleanup is enabled for this process. */
export function worktreeCleanupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.PI_DELEGATE_KEEP_WORKTREES;
	return raw !== undefined && raw.trim() === "0";
}
