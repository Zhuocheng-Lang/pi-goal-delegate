/**
 * Isolation tests: a delegation belongs to one directory and one session.
 *
 * Two failures motivated this suite. A workspace record was adopted by any Pi
 * session that happened to start, whatever project it belonged to, and the
 * in-process registry was a singleton, so a session switch carried another
 * session's handles and completion messages into the new one.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { acquireRegistry, currentRegistry, forgetRegistry, publishHandoff, resetRegistries } from "../src/registry.ts";
import { runPaths } from "../src/spawn.ts";
import { delegateEnv, projectDir, tempDir, waitFor, writeWorkspaceRun } from "./support.mjs";

function host(t, overrides = {}) {
	const deliveries = [];
	t.after(() => resetRegistries());
	return {
		deliveries,
		host: {
			sessionId: "session-a",
			cwd: projectDir(t, "host"),
			thinking: "off",
			parentModel: "faux/faux-1",
			activeTools: ["codemode"],
			notify: () => {},
			deliver: (message) => deliveries.push(message),
			refresh: () => {},
			...overrides,
		},
	};
}

test("workspace adoption: a run from another directory is not adopted", async (t) => {
	delegateEnv(t, { name: "other-dir" });
	const projectA = projectDir(t, "a");
	const projectB = projectDir(t, "b");
	const runId = "dl_othera_0001";
	const paths = writeWorkspaceRun({ runId, cwd: projectA });

	const { registry } = acquireRegistry(host(t, { cwd: projectB }).host);
	const adopted = await registry.adoptExisting();

	assert.deepEqual(adopted, [], "another project's run is not this session's to adopt");
	assert.deepEqual(registry.list(), []);
	assert.equal(existsSync(paths.outcome), false, "nothing was claimed and nothing was sealed");
});

test("workspace adoption: the same directory, reached through a symlink, is adopted", async (t) => {
	delegateEnv(t, { name: "same-dir" });
	const projectA = projectDir(t, "a");
	const link = join(tempDir(t, "delegate-link"), "link");
	symlinkSync(projectA, link);
	const runId = "dl_samedir_0001";
	const paths = writeWorkspaceRun({ runId, cwd: projectA });

	const { host: registryHost, deliveries } = host(t, { cwd: link });
	const { registry } = acquireRegistry(registryHost);
	await registry.adoptExisting();
	await waitFor(() => deliveries.length === 1, { label: "the lost run to be reported" });

	assert.deepEqual(JSON.parse(JSON.stringify(deliveries[0].runIds)), [runId]);
	assert.equal(existsSync(paths.outcome), true);
});

test("workspace adoption: the session directory owns the run, not the child cwd", async (t) => {
	delegateEnv(t, { name: "session-cwd" });
	const project = projectDir(t, "project");
	const subdirectory = join(project, "packages", "app");
	const runId = "dl_subcwd_0001";
	writeWorkspaceRun({ runId, cwd: subdirectory, sessionCwd: project });

	const elsewhere = host(t, { cwd: projectDir(t, "elsewhere") });
	const { registry: otherRegistry } = acquireRegistry(elsewhere.host);
	await otherRegistry.adoptExisting();
	assert.equal(existsSync(runPaths(runId).outcome), false, "another project does not adopt it");

	const own = host(t, { sessionId: "session-owner", cwd: project });
	const { registry } = acquireRegistry(own.host);
	await registry.adoptExisting();
	await waitFor(() => existsSync(runPaths(runId).outcome), { label: "the owning project to adopt it" });
	await waitFor(() => own.deliveries.length === 1, { label: "one report" });
});

test("a session switch keeps each session's registry separate", async (t) => {
	delegateEnv(t, { name: "sessions" });
	resetRegistries();
	const dirA = projectDir(t, "a");
	const dirB = projectDir(t, "b");
	const a = host(t, { sessionId: "session-a", cwd: dirA });
	const b = host(t, { sessionId: "session-b", cwd: dirB });

	const first = acquireRegistry(a.host);
	assert.equal(first.resumed, false);
	assert.equal(first.registry.sessionId, "session-a");
	assert.equal(currentRegistry(), first.registry);

	const second = acquireRegistry(b.host);
	assert.notEqual(second.registry, first.registry, "session B gets its own registry");
	assert.equal(second.registry.sessionId, "session-b");
	assert.equal(currentRegistry(), second.registry);

	const again = acquireRegistry(a.host);
	assert.equal(again.registry, first.registry, "session A keeps its own registry");
	assert.equal(again.resumed, false, "a session switch is not a reload");
	assert.equal(currentRegistry(), first.registry);

	forgetRegistry("session-a");
	const replaced = acquireRegistry(a.host);
	assert.notEqual(replaced.registry, first.registry, "a forgotten session starts empty");
});

test("a settle reaches the session that started the run and no other", async (t) => {
	delegateEnv(t, { name: "settle" });
	resetRegistries();
	const a = host(t, { sessionId: "session-a", cwd: projectDir(t, "a") });
	const b = host(t, { sessionId: "session-b", cwd: projectDir(t, "b") });
	const registryA = acquireRegistry(a.host).registry;
	const registryB = acquireRegistry(b.host).registry;
	t.after(() => registryA.cancelAll("abort"));

	// Session B is the active one while A's run settles.
	const handle = await registryA.start({
		goal: "a goal owned by session A",
		maxTurns: 5,
		timeoutMinutes: 5,
		model: "faux/faux-1",
		inlineSettleMs: 0,
	});
	const outcome = await handle.done;
	assert.equal(outcome.status, "complete");
	assert.equal(registryB.get(handle.runId), undefined, "session B never sees the handle");
	assert.deepEqual(registryB.list(), []);

	await new Promise((resolve) => setTimeout(resolve, 400));
	assert.equal(b.deliveries.length, 0, "a settle is never injected into another session");
	assert.equal(a.deliveries.length, 0, "and it waits while its own session is inactive");

	// Switching back delivers what waited, once.
	acquireRegistry(a.host);
	assert.equal(a.deliveries.length, 1, "the owning session is told when it is active again");
	assert.equal(b.deliveries.length, 0);
	acquireRegistry(a.host);
	assert.equal(a.deliveries.length, 1, "and only once");
});

test("the reload handoff moves a registry from the map to the claim", async (t) => {
	delegateEnv(t, { name: "handoff" });
	resetRegistries();
	const a = host(t, { sessionId: "session-a", cwd: projectDir(t, "a") });
	const original = acquireRegistry(a.host).registry;
	publishHandoff(original, a.host.cwd);
	assert.equal(currentRegistry(), undefined, "the slot owns the registry until it is claimed");

	const claimed = acquireRegistry(a.host);
	assert.equal(claimed.resumed, true);
	assert.equal(claimed.registry, original, "the same registry, with every handle");
});
