/**
 * support.mjs - shared plumbing for the delegate test suite.
 *
 * Three jobs, because every suite needs them and each one has a failure mode
 * that only shows up later:
 *
 * 1. Temporary directories removed when the test ends. A suite that leaves one
 *    directory behind per case fills /tmp and nothing ever cleans it up.
 * 2. An environment the suite owns. These modules read PI_DELEGATE_* at call
 *    time, so a test that sets a variable and forgets to clear it changes the
 *    behaviour of every test after it in the same file.
 * 3. Waiting for a condition instead of sleeping for a guessed duration. A
 *    fixed sleep is both slower than necessary and the first thing to flake on
 *    a loaded machine.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readProcStat, taggedPids } from "../src/identity.ts";
import { ensureRunDir, runPaths, writeJsonAtomic } from "../src/spawn.ts";

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
/** The child Pi stand-in: a real JSON event stream and a real sealed verdict. */
export const FAKE_PI = join(FIXTURES, "fake-pi.mjs");
/** The minimal Pi host that drives worker.ts in a real subprocess. */
export const WORKER_HOST = join(FIXTURES, "worker-host.mjs");

/**
 * The marker fake-pi's grandchild sleeps on, so a test can find that process.
 *
 * It is also the grandchild's lifetime in seconds. It has to outlive the test
 * that watches it, and it has to die on its own: a runner killed mid-suite never
 * runs the cleanup hook, and an orphan that sleeps for nine hours is a bug in
 * the suite, not a finding in the code under test.
 */
export const NAP_MARKER = "600";

/** Identity of a process that cannot be alive: another boot, a recycled pid. */
export const DEAD_IDENTITY = Object.freeze({ bootId: "not-this-boot", pid: 999_999, start: 1 });

/** Every variable this suite reads or writes. Restored after each test. */
const OWNED_ENV = [
	"PI_DELEGATE_HOME",
	"PI_DELEGATE_PI_COMMAND",
	"PI_DELEGATE_PI_ENTRY",
	"PI_DELEGATE_FAKE",
	"PI_DELEGATE_SPEC",
	"PI_DELEGATE_MAX_RUNS",
	"PI_DELEGATE_RETENTION_DAYS",
	"PI_DELEGATE_MAX_BYTES",
	"PI_DELEGATE_MAX_LIVE",
	"PI_DELEGATE_MAX_COST_USD",
	"PI_DELEGATE_VERIFY_TIMEOUT_MS",
	"PI_DELEGATE_BACKSTOP_GRACE_MS",
	"PI_DELEGATE_KEEP_WORKTREES",
	"PI_DELEGATE_WORKER_SCENARIO",
	"PI_DELEGATE_ENV_DROP",
	"DELEGATE_TEST_SECRET",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_CODING_AGENT_DIR",
];

/** A temporary directory that is removed when the test ends. */
export function tempDir(t, prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix.endsWith("-") ? prefix : prefix + "-"));
	t.after(() => removeTree(dir));
	return dir;
}

/**
 * Remove a directory, retrying briefly.
 *
 * A supervisor that was just killed can still be sealing exit.json while the
 * cleanup runs; a retry keeps "the run ended" and "the record is readable"
 * from being the same instant.
 */
function removeTree(dir) {
	for (let attempt = 0; attempt < 20; attempt += 1) {
		try {
			rmSync(dir, { recursive: true, force: true });
			return;
		} catch {
			// a writer is mid-rename; try again
		}
	}
}

/**
 * Take ownership of the delegate environment for one test.
 *
 * Returns the run-record root. Every owned variable is restored on the way out,
 * including to "unset": deleting the variable is part of the state.
 */
export function delegateEnv(t, options = {}) {
	const snapshot = OWNED_ENV.map((name) => [name, process.env[name]]);
	t.after(() => {
		for (const [name, value] of snapshot) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
	const home = options.home ?? tempDir(t, "delegate-home-" + (options.name ?? "run"));
	process.env.PI_DELEGATE_HOME = home;
	process.env.PI_DELEGATE_PI_COMMAND = options.piCommand ?? FAKE_PI;
	delete process.env.PI_DELEGATE_PI_ENTRY;
	delete process.env.PI_DELEGATE_SPEC;
	delete process.env.PI_SUBAGENT_PARENT_SESSION;
	const fake = options.fake ?? "complete";
	if (fake === null) delete process.env.PI_DELEGATE_FAKE;
	else process.env.PI_DELEGATE_FAKE = fake;
	return home;
}

/** A directory to act as a session cwd. */
export function projectDir(t, name) {
	return tempDir(t, "delegate-project-" + name);
}

/**
 * Wait until the predicate returns a truthy value.
 *
 * Returns that value, so a test can wait for the handle it needs. Throws with
 * the label on timeout instead of failing an assertion in an unrelated place.
 */
export async function waitFor(predicate, options = {}) {
	const { timeoutMs = 15_000, intervalMs = 10, label = "condition" } = options;
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() >= deadline) throw new Error("timed out after " + timeoutMs + "ms waiting for " + label);
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
}

/** True while /proc has a live (non-zombie) entry for this pid. */
export function pidAlive(pid) {
	const stat = readProcStat(pid);
	if (!stat) return false;
	return stat.state !== "Z" && stat.state !== "X";
}

/**
 * Guarantee that nothing carrying this run tag outlives the test.
 *
 * The production cleanup is the fence, and the fence has its own tests. This is
 * the test's own safety net: a run that a failed assertion left live would hold
 * the process for the rest of the suite.
 */
export function reapTagged(t, tag) {
	t.after(() => {
		for (const pid of taggedRunPids(tag)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// already gone
			}
		}
	});
}

/** Live pids whose environment carries PI_DELEGATE_RUN=<runId>. */
export function taggedRunPids(runId) {
	return taggedPids(runId).filter((pid) => pid !== process.pid);
}

/**
 * Live processes carrying this run's PI_DELEGATE_RUN tag and the nap marker.
 *
 * Scoped by tag rather than by "any sleep on the machine": an orphan from an
 * earlier aborted run, or a second suite running at the same time, must not be
 * counted as this run's grandchild.
 */
export function napPids(runId) {
	const found = [];
	for (const pid of taggedRunPids(runId)) {
		try {
			if (readFileSync("/proc/" + pid + "/cmdline", "utf8").includes(NAP_MARKER)) found.push(pid);
		} catch {
			// the process exited between the scan and this read
		}
	}
	return found;
}

/**
 * Write a workspace run record that no live owner is following.
 *
 * `identity` decides what a later session proves about it: DEAD_IDENTITY is a
 * record that can only be reported lost, while this process's own identity is a
 * supervisor that is still alive and can be re-adopted.
 */
export function writeWorkspaceRun(options) {
	const {
		runId,
		cwd,
		sessionCwd,
		identity = DEAD_IDENTITY,
		ownerIdentity = identity,
		ownerPid = ownerIdentity.pid,
		ownerSession = "gone-session",
		exit,
		result,
		surface = false,
	} = options;
	const paths = runPaths(runId);
	ensureRunDir(paths);
	const goal = "an abandoned workspace goal in " + cwd;
	const startedAt = Date.now() - 60_000;
	writeJsonAtomic(paths.spec, {
		version: 1,
		runId,
		goal,
		maxTurns: 10,
		timeoutMinutes: 30,
		deadline: Date.now() + 1_800_000,
		resultPath: paths.result,
		inboxPath: paths.inbox,
		modelSource: "default",
		thinking: "off",
		cwd,
		...(sessionCwd ? { sessionCwd } : {}),
		scope: "workspace",
		sessionId: ownerSession,
		createdAt: startedAt,
	});
	writeJsonAtomic(paths.meta, {
		version: 1,
		runId,
		scope: "workspace",
		status: exit ? "complete" : "running",
		goal,
		cwd,
		...(sessionCwd ? { sessionCwd } : {}),
		startedAt,
		maxTurns: 10,
		timeoutMinutes: 30,
		modelSource: "default",
		containment: "fence",
		identity,
		owner: { pid: ownerPid, sessionId: ownerSession, identity: ownerIdentity },
		...(surface ? { surfaced: true } : {}),
	});
	if (result) writeJsonAtomic(paths.result, { version: 1, runId, ...result });
	if (exit) {
		// The supervisor's record, in the shape it writes: one file for the pid,
		// the group, the exit and the log cap.
		writeJsonAtomic(paths.state, {
			version: 1,
			runId,
			supervisor: identity ? { pid: identity.pid, start: identity.start } : undefined,
			capped: [],
			exit: { exitCode: 0, signal: null, endedAt: Date.now(), ...exit },
			sealedAt: Date.now(),
		});
	}
	return paths;
}
