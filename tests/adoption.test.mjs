/**
 * Workspace adoption with a real supervisor.
 *
 * The isolation suite covers records whose supervisor is gone. These cases use
 * a supervisor that is actually running, started the way production starts one,
 * so adoption is exercised against live pid identity, a live event log, and a
 * sealed verdict rather than against a hand-written fixture.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { processIdentity } from "../src/identity.ts";
import { RunRegistry } from "../src/registry.ts";
import { readMetaFile, stateExit } from "../src/run.ts";
import { ensureRunDir, runPaths, spawnSupervisor, writeJsonAtomic } from "../src/spawn.ts";
import { DEAD_IDENTITY, delegateEnv, FAKE_PI, napPids, pidAlive, projectDir, reapTagged, waitFor } from "./support.mjs";

const SESSION_ID = "session-owner";

/**
 * Start a supervisor for a run nobody is following, exactly as a workspace
 * delegation does: no owner watch, a spec on disk, and a real child process.
 */
function startDetachedRun(t, options) {
	const { runId, cwd } = options;
	const paths = runPaths(runId);
	ensureRunDir(paths);
	const spec = {
		version: 1,
		runId,
		goal: "a workspace goal nobody is watching",
		maxTurns: 10,
		timeoutMinutes: 30,
		deadline: Date.now() + 1_800_000,
		resultPath: paths.result,
		inboxPath: paths.inbox,
		modelSource: "default",
		thinking: "off",
		cwd,
		scope: "workspace",
		sessionId: SESSION_ID,
		createdAt: Date.now(),
		child: { command: process.execPath, args: [FAKE_PI] },
	};
	writeJsonAtomic(paths.spec, spec);
	const spawned = spawnSupervisor({ runId, paths, cwd, watch: false, sessionId: SESSION_ID });
	const pid = spawned.child.pid;
	assert.ok(pid, "the supervisor started");
	reapTagged(t, runId);
	t.after(() => {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// already gone
		}
	});
	return { paths, spec, pid, identity: processIdentity(pid) };
}

/** Write the meta record a later session reads to decide whether to adopt. */
function writeMeta(paths, spec, identity, owner) {
	writeJsonAtomic(paths.meta, {
		version: 1,
		runId: spec.runId,
		scope: "workspace",
		status: "running",
		goal: spec.goal,
		cwd: spec.cwd,
		sessionCwd: spec.cwd,
		startedAt: spec.createdAt,
		maxTurns: spec.maxTurns,
		timeoutMinutes: spec.timeoutMinutes,
		modelSource: "default",
		containment: "fence",
		identity,
		pgid: process.platform === "win32" ? undefined : owner.pid,
		owner: { pid: owner.pid, sessionId: SESSION_ID, identity: owner },
	});
}

function adopter(t, cwd, sessionId = "session-new") {
	const deliveries = [];
	const registry = new RunRegistry({
		sessionId,
		cwd,
		thinking: "off",
		parentModel: "faux/faux-1",
		activeTools: ["codemode"],
		deliver: (message) => deliveries.push(message),
		refresh: () => {},
	});
	t.after(() => registry.cancelAll("abort"));
	return { registry, deliveries };
}

test("adoption: a live run is taken over and its tree can still be reaped", { skip: process.platform !== "linux" }, async (t) => {
	delegateEnv(t, { name: "adopt-live", fake: "nap" });
	const cwd = projectDir(t, "project");
	const run = startDetachedRun(t, { runId: "dl_adoptlive_01", cwd });
	writeMeta(run.paths, run.spec, run.identity, DEAD_IDENTITY);
	await waitFor(() => napPids(run.spec.runId).length > 0, { label: "the child's grandchild to start" });

	const { registry } = adopter(t, cwd);
	const adopted = await registry.adoptExisting();
	assert.equal(adopted.length, 1, "a live run with a dead owner is adopted");
	assert.equal(adopted[0].status, "running");
	assert.equal(registry.get(run.spec.runId)?.status, "running");

	// Ownership moved, and the record says so: a second session opened here must
	// see a live owner instead of the one that died.
	const meta = readMetaFile(run.spec.runId);
	assert.equal(meta?.owner.pid, process.pid, "the record names this process as the owner");
	assert.equal(meta?.owner.sessionId, "session-new");
	const second = adopter(t, cwd, "session-three");
	assert.deepEqual(await second.registry.adoptExisting(), [], "a second session does not take the run again");

	const outcome = await adopted[0].cancel("abort", 0);
	assert.equal(outcome.status, "aborted");
	assert.deepEqual(outcome.leakedPids ?? [], [], "the adopted handle owns the fence");
	assert.deepEqual(napPids(run.spec.runId), [], "and the tree is gone");
});

test("adoption: a run whose owner is still alive is left alone", { skip: process.platform !== "linux" }, async (t) => {
	delegateEnv(t, { name: "adopt-owned", fake: "nap" });
	const cwd = projectDir(t, "project");
	const run = startDetachedRun(t, { runId: "dl_adoptown_01", cwd });
	const liveOwner = processIdentity(process.pid);
	assert.ok(liveOwner, "this process has an identity");
	writeMeta(run.paths, run.spec, run.identity, liveOwner);
	await waitFor(() => napPids(run.spec.runId).length > 0, { label: "the grandchild to start" });

	const { registry } = adopter(t, cwd);
	assert.deepEqual(await registry.adoptExisting(), [], "a run someone else owns is not taken over");
	assert.equal(existsSync(run.paths.outcome), false, "and no verdict is written for it");

	// The run is still live: end it here so the test leaves nothing behind.
	await waitFor(() => napPids(run.spec.runId).length === 1, { label: "the grandchild to stay alive" });
});

test("adoption: a sealed exit without an outcome becomes a verdict", async (t) => {
	delegateEnv(t, { name: "adopt-sealed" });
	const cwd = projectDir(t, "project");
	const run = startDetachedRun(t, { runId: "dl_adoptseal_01", cwd });
	writeMeta(run.paths, run.spec, run.identity, DEAD_IDENTITY);
	await waitFor(() => stateExit(run.paths), { label: "the supervisor to seal its exit record" });
	assert.equal(existsSync(run.paths.outcome), false, "no parent was watching, so no outcome exists yet");

	const { registry } = adopter(t, cwd);
	const adopted = await registry.adoptExisting();
	assert.equal(adopted.length, 1, "the record is recovered, not reported lost");
	const outcome = JSON.parse(readFileSync(run.paths.outcome, "utf8"));
	assert.equal(outcome.status, "complete");
	assert.equal(outcome.evidence, "fake-pi wrote a result with evidence");
	assert.equal(outcome.exitCode, 0);
	await waitFor(() => pidAlive(run.pid) === false, { label: "the supervisor to be gone" });
	assert.equal(outcome.verified, "not-run", "no verify command was given, so nothing was verified");
});

test("adoption: a supervisor that vanished without sealing is lost, never complete", { skip: process.platform !== "linux" }, async (t) => {
	delegateEnv(t, { name: "adopt-dead", fake: "nap" });
	const cwd = projectDir(t, "project");
	const run = startDetachedRun(t, { runId: "dl_adoptdead_01", cwd });
	writeMeta(run.paths, run.spec, run.identity, DEAD_IDENTITY);
	await waitFor(() => napPids(run.spec.runId).length > 0, { label: "the grandchild to start" });

	// An outside SIGKILL: no exit record, no verdict, a tree still running.
	process.kill(-run.pid, "SIGKILL");
	await waitFor(() => !pidAlive(run.pid), { label: "the supervisor to die" });

	const { registry, deliveries } = adopter(t, cwd);
	assert.deepEqual(await registry.adoptExisting(), [], "an unprovable run is not attached");
	const outcome = JSON.parse(readFileSync(run.paths.outcome, "utf8"));
	assert.equal(outcome.status, "lost");
	assert.match(outcome.summary, /lost, not complete/);
	await waitFor(() => deliveries.length === 1, { label: "the lost run to be reported once" });
});
