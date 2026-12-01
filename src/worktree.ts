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
 * `PI_DELEGATE_KEEP_WORKTREES=0` is what opts into cleanup, and even then only
 * a clean tree is removed.
 */

import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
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
 */
function gitStatus(cwd: string): GitResult {
	const result = spawnSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8", timeout: 60_000, windowsHide: true });
	return {
		ok: result.status === 0,
		stdout: (result.stdout ?? "").replace(/\s+$/u, ""),
		stderr: (result.stderr ?? "").trim() || (result.error ? String(result.error) : ""),
	};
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

/**
 * Add a worktree for one run.
 *
 * Throws with git's own message: a repository with no commit, a missing git, or
 * a path that already exists are all things the caller must be told, not
 * silently downgraded into "runs in the shared tree after all".
 */
export function createWorktree(runId: string, cwd: string): WorktreeRef {
	const repo = repositoryRoot(cwd);
	if (!repo) throw new Error(`worktree: ${cwd} is not inside a git repository.`);
	const path = worktreePath(runId);
	const branch = `delegate/${runId}`;
	const added = git(["worktree", "add", "--no-track", "-b", branch, path, "HEAD"], repo);
	if (!added.ok) {
		throw new Error(`worktree: git worktree add failed: ${added.stderr || added.stdout || "unknown error"}`);
	}
	const base = git(["rev-parse", "HEAD"], path).stdout || undefined;
	return { path, branch, repo, base };
}

/**
 * Remove a worktree, but only a clean one.
 *
 * A dirty tree is the child's work, and the record is the only pointer to it.
 * Keeping it costs a directory; removing it costs the work.
 */
export function removeWorktree(worktree: WorktreeRef): boolean {
	if (!existsSync(worktree.path)) return false;
	const status = gitStatus(worktree.path);
	if (!status.ok || status.stdout !== "") return false;
	return git(["worktree", "remove", "--force", worktree.path], worktree.repo).ok;
}

function shellQuote(value: string): string {
	return "'" + value.replaceAll("'", "'\"'\"'") + "'";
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
	const integration: WorktreeIntegration = {
		base,
		head,
		clean: status.ok && status.stdout === "",
		status: status.stdout,
		diffStat: base ? git(["diff", "--stat", base], worktree.path).stdout : "",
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
			integration.applyCommand = `git apply --3way ${shellQuote(patchPath)}`;
			integration.checkCommand = `git apply --check ${shellQuote(patchPath)}`;
			const check = git(["apply", "--check", patchPath], worktree.repo);
			integration.applyCheck = { ok: check.ok, output: check.stderr || check.stdout };
		}
	} catch (error) {
		integration.error = String(error);
	}
	return integration;
}

/** Whether cleanup is enabled for this process. */
export function worktreeCleanupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.PI_DELEGATE_KEEP_WORKTREES;
	return raw !== undefined && raw.trim() === "0";
}
