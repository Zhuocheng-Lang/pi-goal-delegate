/**
 * Chaos suite: real processes, injected faults, and the invariants that must
 * survive them.
 *
 * Everything here is offline. A real `pi` child runs the real worker extension
 * against @earendil-works/pi-ai's faux provider, the real supervisor owns its
 * output, and the parent side is this test process. No network, no credentials,
 * no model.
 *
 * The faults are the ones that produced silent failures in 0.3.2:
 *
 * - a parent killed between admission and settle, leaving a workspace run;
 * - a dropped stream, where the child outwrites its log cap;
 * - a soft-quota reply arriving as an ordinary assistant turn;
 * - a completion gate that times out while its grandchild keeps a port;
 * - a retried start racing itself;
 * - a dirty worktree that retention must not delete.
 *
 * When an invariant fails, the run home is copied to
 * `tests/.chaos-evidence/<time>-<test>` before the assertion propagates: the
 * records are the evidence, and a temporary directory is deleted with the test.
 *
 * Run: node --test tests/chaos.test.mjs
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { RunRegistry, resetRegistries } from "../src/registry.ts";
import { pruneRunRecords } from "../src/retention.ts";
import { progressOf, readOutcomeFile, startRun } from "../src/run.ts";
import { gitAvailable, worktreePath } from "../src/worktree.ts";
import { pidAlive, taggedRunPids, waitFor } from "./support.mjs";

const REPO = join(import.meta.dirname, "..");
const PI_BIN = join(REPO, "node_modules", ".bin", "pi");
const SUPERVISOR = join(REPO, "src", "supervisor.mjs");
const WORKER = join(REPO, "src", "worker.ts");
const FAUX = join(REPO, "tests", "fixtures", "faux-provider.mjs");
const PARENT_FIXTURE = join(REPO, "tests", "fixtures", "chaos-parent.mjs");
const EVIDENCE_ROOT = join(REPO, "tests", ".chaos-evidence");

/** A run home, an agent dir, and the environment a child needs, for one test. */
function chaosEnv(t, name) {
	// The name reaches a path and a shell script: a colon or a space in a
	// temporary directory would break the fixture's own redirection.
	const slug = name.replace(/[^a-z0-9]+/giu, "-").slice(0, 24);
	const home = mkdtempSync(join(tmpdir(), `chaos-${slug}-`));
	const agentDir = join(home, "agent");
	const work = join(home, "work");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(work, { recursive: true });
	writeFileSync(join(agentDir, "auth.json"), "{}");
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ quietStartup: true }));
	const owned = ["PI_DELEGATE_HOME", "PI_CODING_AGENT_DIR", "PI_DELEGATE_FAKE", "PI_DELEGATE_SPEC", "CHAOS_FAUX_MODE"];
	const before = owned.map((key) => [key, process.env[key]]);
	process.env.PI_DELEGATE_HOME = home;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const env = { ...process.env, PI_DELEGATE_HOME: home, PI_CODING_AGENT_DIR: agentDir };
	return {
		home,
		agentDir,
		work,
		env,
		restore() {
			for (const [key, value] of before) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		},
	};
}

/** Keep the records of a failed test, and say where they are. */
function keepEvidence(name, home) {
	const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
	const target = join(EVIDENCE_ROOT, `${stamp}-${name.replace(/[^a-z0-9]+/giu, "-")}`);
	try {
		mkdirSync(EVIDENCE_ROOT, { recursive: true });
		cpSync(home, target, { recursive: true });
		return target;
	} catch {
		return undefined;
	}
}

/**
 * One chaos test with its own run home.
 *
 * The home is removed when the test passes and kept when it fails: an invariant
 * that broke is worth a directory, and a suite that leaves one per passing case
 * is a suite that fills /tmp.
 */
function chaos(name, options, fn) {
	const run = typeof options === "function" ? options : fn;
	const settings = typeof options === "function" ? {} : options;
	test(name, settings, async (t) => {
		const env = chaosEnv(t, name.slice(0, 24));
		try {
			await run(t, env);
			env.restore();
			rmSync(env.home, { recursive: true, force: true });
		} catch (error) {
			const evidence = keepEvidence(name, env.home);
			env.restore();
			if (evidence) t.diagnostic("chaos evidence: " + evidence);
			rmSync(env.home, { recursive: true, force: true });
			throw error;
		}
	});
}

/** A spec and a child argv a real supervisor can run. */
function realSpec(env, runId, options = {}) {
	const dir = join(env.home, runId);
	mkdirSync(dir, { recursive: true });
	const spec = {
		version: 1,
		runId,
		goal: options.goal ?? "prove the real child chain offline",
		maxTurns: options.maxTurns ?? 5,
		timeoutMinutes: 2,
		deadline: Date.now() + 120_000,
		resultPath: join(dir, "result.json"),
		inboxPath: join(dir, "inbox.jsonl"),
		inboxAckPath: join(dir, "inbox.ack.json"),
		modelSource: "explicit",
		model: "faux/faux-1",
		thinking: "off",
		cwd: env.work,
		scope: "session",
		sessionId: "chaos-session",
		createdAt: Date.now(),
		child: {
			command: PI_BIN,
			args: [
				"--mode",
				"json",
				"--name",
				"chaos child",
				"--thinking",
				"off",
				"--model",
				"faux/faux-1",
				"-e",
				FAUX,
				"-e",
				WORKER,
				"--",
				options.goal ?? "prove the real child chain offline",
			],
		},
		...(options.verify ? { verify: options.verify } : {}),
	};
	writeFileSync(join(dir, "spec.json"), JSON.stringify(spec, null, 2));
	return { dir, spec };
}

/** Run one real supervisor over one real child, synchronously. */
function runSupervisor(env, dir, capBytes = 1 << 20) {
	const result = spawnSync(process.execPath, [SUPERVISOR, dir, String(capBytes), "0", env.work], {
		env: { ...env.env, PI_DELEGATE_SPEC: join(dir, "spec.json"), PI_DELEGATE_DIR: dir },
		encoding: "utf8",
		timeout: 90_000,
	});
	const read = (name) => {
		try {
			return JSON.parse(readFileSync(join(dir, name), "utf8"));
		} catch {
			return undefined;
		}
	};
	return {
		status: result.status,
		stderr: result.stderr,
		state: read("state.json"),
		result: read("result.json"),
		control: (() => {
			try {
				return readFileSync(join(dir, "control.jsonl"), "utf8");
			} catch {
				return "";
			}
		})(),
	};
}

chaos("chaos: a real pi child runs the real worker under the real supervisor", async (t, env) => {
	const { dir } = realSpec(env, "dl_chaos_real_01");
	const run = runSupervisor(env, dir);
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.state?.exit?.exitCode, 0, "the supervisor sealed a clean exit");
	assert.equal(run.result?.status, "complete", "the worker recorded the scripted verdict");
	assert.equal(run.result?.summary, "the chaos child finished");
	assert.match(run.control, /"type":"turn_start"/, "the compact control log has the turn");
});

chaos("chaos: the supervisor passes the pinned capture on and drops BUN_BE_BUN", async (t, env) => {
	const { dir, spec } = realSpec(env, "dl_chaos_env_01");
	const marker = join(env.work, "child-env.json");
	// A child that reports its own environment: the supervisor's job here is the
	// handoff, not the child.
	spec.child = {
		command: process.execPath,
		args: [
			"-e",
			`require("node:fs").writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ capture: process.env.PI_DELEGATE_EXACT_CAPTURE ?? null, bun: process.env.BUN_BE_BUN ?? null, tag: process.env.PI_DELEGATE_RUN ?? null }))`,
		],
	};
	writeFileSync(join(dir, "spec.json"), JSON.stringify(spec));
	const run = spawnSync(process.execPath, [SUPERVISOR, dir, "65536", "0", env.work], {
		env: {
			...env.env,
			PI_DELEGATE_SPEC: join(dir, "spec.json"),
			PI_DELEGATE_DIR: dir,
			PI_DELEGATE_RUN: "dl_chaos_env_01",
			PI_DELEGATE_EXACT_CAPTURE: "/pinned/capture.json",
			BUN_BE_BUN: "1",
		},
		encoding: "utf8",
		timeout: 30_000,
	});
	assert.equal(run.status, 0, run.stderr);
	const seen = JSON.parse(readFileSync(marker, "utf8"));
	assert.equal(seen.capture, "/pinned/capture.json", "the pinned capture reaches the child");
	assert.equal(seen.bun, null, "BUN_BE_BUN stops at the supervisor: the child must be a real Pi");
	assert.equal(seen.tag, "dl_chaos_env_01", "and the containment tag is inherited");
});

chaos("chaos: a soft-quota reply ends the run instead of becoming a turn", async (t, env) => {
	const { dir } = realSpec(env, "dl_chaos_quota_01");
	const run = withEnv(env, "CHAOS_FAUX_MODE", "quota", () => runSupervisor(env, dir));
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.result?.status, "error");
	assert.match(String(run.result?.summary), /quota-exhausted/);
});

chaos("chaos: a dropped stream is capped, and the verdict still arrives", async (t, env) => {
	// A cap of 512 bytes: the child writes far more than that, so the supervisor
	// drops the rest and keeps draining instead of blocking the child.
	const { dir } = realSpec(env, "dl_chaos_cap_01");
	const run = runSupervisor(env, dir, 512);
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.result?.status, "complete", "a capped stream does not lose the verdict");
	assert.deepEqual(run.state?.capped, ["stdout"], "the record says which stream was capped");
	const bytes = readFileSync(join(dir, "child.jsonl"));
	assert.ok(bytes.length <= 512 + 4096, "the log is capped, not truncated silently at a random point");
});

chaos("chaos: a torn log is read without failing the run", async (t, env) => {
	process.env.PI_DELEGATE_PI_COMMAND = join(REPO, "tests", "fixtures", "fake-pi.mjs");
	process.env.PI_DELEGATE_FAKE = "complete";
	const handle = await startRun({
		goal: "survive a torn log",
		maxTurns: 4,
		timeoutMinutes: 2,
		modelSource: "default",
		thinking: "off",
		cwd: env.work,
		scope: "workspace",
		sessionId: "chaos-torn",
		inlineSettleMs: 20_000,
	});
	const paths = handle.paths;
	await waitFor(() => handle.outcome, { label: "the run to settle", timeoutMs: 20_000 });
	// A half-written line and a huge line are what a killed writer leaves behind.
	writeFileSync(paths.events, readFileSync(paths.events, "utf8") + "{\"type\":\"turn_start\"\n" + "x".repeat(900_000) + "\n", { flag: "a" });
	const { progress, bytes } = await progressOf(paths);
	assert.ok(bytes > 0, "the log is still readable");
	assert.equal(handle.outcome?.status, "complete");
	assert.ok(progress.turns >= 1);
});

chaos("chaos: a gate that times out leaves no grandchild behind", async (t, env) => {
	if (process.platform === "win32") {
		t.skip("the fixture is a POSIX shell script");
		return;
	}
	process.env.PI_DELEGATE_PI_COMMAND = join(REPO, "tests", "fixtures", "fake-pi.mjs");
	process.env.PI_DELEGATE_FAKE = "complete";
	process.env.PI_DELEGATE_VERIFY_TIMEOUT_MS = "500";
	t.after(() => {
		delete process.env.PI_DELEGATE_VERIFY_TIMEOUT_MS;
	});
	const pidFile = join(env.work, "server.pid");
	writeFileSync(
		join(env.work, "gate.sh"),
		["#!/bin/sh", `node -e 'setInterval(() => {}, 1000)' & echo $! > ${pidFile}`, "wait", ""].join("\n"),
	);
	const handle = await startRun({
		goal: "a gate that starts a server and never finishes",
		maxTurns: 4,
		timeoutMinutes: 2,
		modelSource: "default",
		thinking: "off",
		cwd: env.work,
		scope: "workspace",
		sessionId: "chaos-gate",
		verify: { command: "sh gate.sh" },
		inlineSettleMs: 20_000,
	});
	const outcome = await waitFor(() => handle.outcome, { label: "the run to settle", timeoutMs: 20_000 });
	assert.equal(outcome.status, "unverified", "a timed-out gate does not verify a claim");
	assert.equal(outcome.verification?.timedOut, true);
	assert.deepEqual(outcome.verification?.leakedPids, [], "the fence proves the gate's tree gone");
	const pid = Number(readFileSync(pidFile, "utf8").trim());
	assert.ok(pid > 0);
	assert.equal(pidAlive(pid), false, "the server the gate started is gone");
});

chaos("chaos: a retried start races itself and starts one child", async (t, env) => {
	process.env.PI_DELEGATE_PI_COMMAND = join(REPO, "tests", "fixtures", "fake-pi.mjs");
	process.env.PI_DELEGATE_FAKE = "complete";
	/** @type {import("../src/run.ts").StartRequest} */
	const request = {
		goal: "one child for one request key",
		maxTurns: 4,
		timeoutMinutes: 2,
		modelSource: "default",
		thinking: "off",
		cwd: env.work,
		scope: "workspace",
		sessionId: "chaos-race",
		request: "chaos-race-1",
		inlineSettleMs: 20_000,
	};
	const handles = await Promise.all([startRun(request), startRun(request), startRun(request), startRun(request)]);
	const unique = new Set(handles.map((handle) => handle.runId));
	assert.equal(unique.size, 1, "four racing retries name one run");
	const runId = [...unique][0];
	const records = readdirSync(env.home).filter((name) => name.startsWith("dl_"));
	assert.equal(records.length, 1, "and one run record exists");
	await waitFor(() => readOutcomeFile(runId) !== undefined, { label: "the run to settle", timeoutMs: 20_000 });
	// Every racing handle either watched the run or reported it sealed; joining
	// them keeps their seals inside the run home that is about to be removed.
	await Promise.all(handles.map((handle) => Promise.race([handle.done, new Promise((resolve) => setTimeout(resolve, 5000))])));
	assert.deepEqual(taggedRunPids(runId), [], "the single child has already exited");
});

chaos(
	"chaos: a killed parent leaves a workspace run a new session adopts",
	{ skip: process.platform === "win32" },
	async (t, env) => {
		process.env.PI_DELEGATE_PI_COMMAND = join(REPO, "tests", "fixtures", "fake-pi.mjs");
		process.env.PI_DELEGATE_FAKE = "nap";
		const parent = spawn(process.execPath, [PARENT_FIXTURE, env.work, "chaos-parent-session"], {
			cwd: REPO,
			env: { ...env.env, PI_DELEGATE_PI_COMMAND: join(REPO, "tests", "fixtures", "fake-pi.mjs"), PI_DELEGATE_FAKE: "nap" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		const runId = await new Promise((resolve, reject) => {
			let buffer = "";
			const timer = setTimeout(() => reject(new Error("the parent never admitted a run: " + buffer)), 20_000);
			parent.stdout.on("data", (chunk) => {
				buffer += chunk.toString("utf8");
				const line = buffer.split("\n").find((entry) => entry.trim());
				if (!line) return;
				try {
					const parsed = JSON.parse(line);
					if (typeof parsed.runId === "string") {
						clearTimeout(timer);
						resolve(parsed.runId);
					}
				} catch {
					// a partial line: wait for the newline
				}
			});
			parent.once("exit", () => {
				clearTimeout(timer);
				reject(new Error("the parent exited before admitting a run"));
			});
		});
		t.after(() => {
			try {
				parent.kill("SIGKILL");
			} catch {
				// already gone
			}
			for (const pid of taggedRunPids(runId)) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		});
		await waitFor(() => taggedRunPids(runId).length > 0, { label: "the child to start", timeoutMs: 20_000 });
		parent.kill("SIGKILL");
		await waitFor(() => parent.exitCode !== null || parent.signalCode !== null, { label: "the parent to be gone" });

		// A new session in the same directory adopts what the dead parent left.
		resetRegistries();
		const registry = new RunRegistry({
			sessionId: "chaos-adopter",
			cwd: env.work,
			thinking: "off",
			activeTools: ["codemode"],
			deliver() {},
			refresh() {},
		});
		const adopted = await registry.adoptExisting();
		assert.ok(
			adopted.some((handle) => handle.runId === runId),
			"the new session adopted the run: " + JSON.stringify(adopted.map((handle) => handle.runId)),
		);
		const handle = registry.get(runId);
		assert.ok(handle, "the adopted run is a live handle");
		const outcome = await registry.cancelRuns({ runIds: [runId], graceMs: 0 });
		assert.equal(outcome.outcomes[0]?.status, "aborted");
		assert.equal(outcome.containment, "gone");
		// The parent seals the verdict. The supervisor's own exit record is not
		// guaranteed here: the fence killed its tree, which is the point of a
		// cancel - a supervisor that died before sealing is exactly what the
		// parent-side outcome exists for.
		assert.equal(readOutcomeFile(runId)?.status, "aborted", "the adopting session sealed the outcome");
		resetRegistries();
	},
);

chaos("chaos: a supervisor whose owner disappears ends the run", async (t, env) => {
	const { dir } = realSpec(env, "dl_chaos_watch_01");
	const child = spawn(process.execPath, [SUPERVISOR, dir, String(1 << 20), "1", env.work], {
		env: { ...env.env, PI_DELEGATE_SPEC: join(dir, "spec.json"), PI_DELEGATE_DIR: dir },
		stdio: ["ignore", "ignore", "ignore", "pipe"],
	});
	t.after(() => {
		try {
			child.kill("SIGKILL");
		} catch {
			// already gone
		}
	});
	// fd 3 is the owner watch: closing it means the owning Pi died.
	await waitFor(() => existsSync(join(dir, "state.json")), { label: "the supervisor to write its state" });
	child.stdio[3].destroy();
	await waitFor(() => existsSync(join(dir, "state.json")) && stateExitPaths(dir) !== undefined, {
		label: "the supervisor to seal an exit after the owner left",
		timeoutMs: 20_000,
	});
	const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
	assert.ok(state.exit, "an exit record was sealed");
});

chaos("chaos: retention reclaims a dirty worktree whose patch is sealed", { skip: !gitAvailable() }, async (t, env) => {
	process.env.PI_DELEGATE_PI_COMMAND = join(REPO, "tests", "fixtures", "fake-pi.mjs");
	process.env.PI_DELEGATE_FAKE = "worktree";
	const repo = join(env.work, "repo");
	mkdirSync(repo, { recursive: true });
	git(repo, "init", "-q", "-b", "main");
	writeFileSync(join(repo, "tracked.txt"), "base\n");
	git(repo, "add", "-A");
	git(repo, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "base");
	const handle = await startRun({
		goal: "leave the checkout dirty",
		maxTurns: 4,
		timeoutMinutes: 2,
		modelSource: "default",
		thinking: "off",
		cwd: repo,
		scope: "workspace",
		sessionId: "chaos-prune",
		worktree: true,
		inlineSettleMs: 20_000,
	});
	t.after(() => git(repo, "worktree", "prune"));
	const outcome = await waitFor(() => handle.outcome, { label: "the run to settle", timeoutMs: 20_000 });
	const worktree = worktreePath(handle.runId);
	assert.equal(outcome.integration?.captured, true, "the patch captured the child's work");
	assert.equal(existsSync(worktree), true, "cleanup is off by default: the checkout stays");
	// Age the record, then let retention do what the policy says.
	const metaPath = join(handle.paths.dir, "meta.json");
	const meta = JSON.parse(readFileSync(metaPath, "utf8"));
	writeFileSync(metaPath, JSON.stringify({ ...meta, startedAt: Date.now() - 30 * 86_400_000 }));
	const pruned = pruneRunRecords({ root: env.home, maxAgeDays: 0, keepRuns: 0 });
	assert.deepEqual(pruned.removed, [handle.runId]);
	assert.equal(existsSync(worktree), false, "the sealed checkout is reclaimed");
});

/** Set an environment variable for one call. */
function withEnv(env, key, value, run) {
	const before = process.env[key];
	process.env[key] = value;
	const childEnv = (env.env[key] = value);
	try {
		return run(childEnv);
	} finally {
		if (before === undefined) delete process.env[key];
		else process.env[key] = before;
		delete env.env[key];
	}
}

/** The supervisor's exit record, read from a directory rather than RunPaths. */
function stateExitPaths(dir) {
	try {
		const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
		return state.exit;
	} catch {
		return undefined;
	}
}

function git(cwd, ...args) {
	return spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
}
