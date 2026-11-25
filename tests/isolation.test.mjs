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
import { existsSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "fixtures", "fake-pi.mjs");

const { acquireRegistry, currentRegistry, forgetRegistry, publishHandoff, resetRegistries } = await import(
  "../src/registry.ts"
);
const { runPaths, ensureRunDir, writeJsonAtomic } = await import("../src/spawn.ts");

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function freshEnv(name) {
  const home = mkdtempSync(join(tmpdir(), "delegate-iso-" + name + "-"));
  process.env.PI_DELEGATE_HOME = home;
  process.env.PI_DELEGATE_PI_COMMAND = fixture;
  process.env.PI_DELEGATE_FAKE = "complete";
  delete process.env.PI_SUBAGENT_PARENT_SESSION;
  return home;
}

function projectDir(name) {
  return mkdtempSync(join(tmpdir(), "delegate-project-" + name + "-"));
}

/** A workspace record whose owner is provably gone. */
function writeAbandonedWorkspaceRun(runId, cwd, { sealExit = false, sessionCwd } = {}) {
  const paths = runPaths(runId);
  ensureRunDir(paths);
  writeJsonAtomic(paths.spec, {
    version: 1,
    runId,
    goal: "an abandoned workspace goal in " + cwd,
    maxTurns: 10,
    timeoutMinutes: 30,
    deadline: Date.now() + 1000,
    resultPath: paths.result,
    modelSource: "default",
    thinking: "off",
    cwd,
    ...(sessionCwd ? { sessionCwd } : {}),
    scope: "workspace",
    sessionId: "gone-session",
    createdAt: Date.now() - 60_000,
  });
  writeJsonAtomic(paths.meta, {
    version: 1,
    runId,
    scope: "workspace",
    status: "running",
    goal: "an abandoned workspace goal in " + cwd,
    cwd,
    ...(sessionCwd ? { sessionCwd } : {}),
    startedAt: Date.now() - 60_000,
    maxTurns: 10,
    timeoutMinutes: 30,
    modelSource: "default",
    containment: "fence",
    identity: { bootId: "not-this-boot", pid: 999_999, start: 1 },
    owner: { pid: 999_999, sessionId: "gone-session" },
  });
  if (sealExit) writeJsonAtomic(paths.exit, { exitCode: 0, signal: null, endedAt: Date.now() });
  return paths;
}

function host(overrides = {}) {
  const deliveries = [];
  return {
    deliveries,
    host: {
      sessionId: "session-a",
      cwd: projectDir("host"),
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

test("workspace adoption: a run from another directory is not adopted", async () => {
  freshEnv("other-dir");
  const projectA = projectDir("a");
  const projectB = projectDir("b");
  const runId = "dl_othera_0001";
  const paths = writeAbandonedWorkspaceRun(runId, projectA);

  const { host: registryHost } = host({ cwd: projectB });
  const { registry } = acquireRegistry(registryHost);
  const adopted = await registry.adoptExisting();

  assert.deepEqual(adopted, [], "another project's run is not this session's to adopt");
  assert.deepEqual(registry.list(), []);
  assert.equal(existsSync(paths.outcome), false, "nothing was claimed and nothing was sealed");
});

test("workspace adoption: the same directory, reached through a symlink, is adopted", async () => {
  freshEnv("same-dir");
  const projectA = projectDir("a");
  const link = join(tmpdir(), "delegate-link-" + process.pid + "-" + Date.now());
  symlinkSync(projectA, link);
  const runId = "dl_samedir_0001";
  const paths = writeAbandonedWorkspaceRun(runId, projectA);

  const { host: registryHost, deliveries } = host({ cwd: link });
  const { registry } = acquireRegistry(registryHost);
  await registry.adoptExisting();
  await sleep(400);

  assert.equal(deliveries.length, 1, "the lost run is reported once");
  const outcome = JSON.parse(JSON.stringify(deliveries[0].runIds));
  assert.deepEqual(outcome, [runId]);
  assert.equal(existsSync(paths.outcome), true);
});

test("workspace adoption: the session directory owns the run, not the child cwd", async () => {
  freshEnv("session-cwd");
  const project = projectDir("project");
  const subdirectory = join(project, "packages", "app");
  mkdirSync(subdirectory, { recursive: true });
  const runId = "dl_subcwd_0001";
  writeAbandonedWorkspaceRun(runId, subdirectory, { sessionCwd: project });

  const elsewhere = host({ cwd: projectDir("elsewhere") });
  const { registry: otherRegistry } = acquireRegistry(elsewhere.host);
  await otherRegistry.adoptExisting();
  assert.equal(existsSync(runPaths(runId).outcome), false, "another project does not adopt it");

  const own = host({ sessionId: "session-owner", cwd: project });
  const { registry } = acquireRegistry(own.host);
  await registry.adoptExisting();
  await sleep(400);
  assert.equal(existsSync(runPaths(runId).outcome), true, "the owning project adopts it");
  assert.equal(own.deliveries.length, 1);
});

test("a session switch keeps each session's registry separate", async () => {
  freshEnv("sessions");
  resetRegistries();
  const dirA = projectDir("a");
  const dirB = projectDir("b");
  const a = host({ sessionId: "session-a", cwd: dirA });
  const b = host({ sessionId: "session-b", cwd: dirB });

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
  resetRegistries();
});

test("a settle reaches the session that started the run and no other", async () => {
  freshEnv("settle");
  resetRegistries();
  const a = host({ sessionId: "session-a", cwd: projectDir("a") });
  const b = host({ sessionId: "session-b", cwd: projectDir("b") });
  const registryA = acquireRegistry(a.host).registry;
  const registryB = acquireRegistry(b.host).registry;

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
  await sleep(400);
  assert.equal(a.deliveries.length, 1, "the settle is announced to its own session");
  assert.equal(b.deliveries.length, 0, "and not to the other one");
  resetRegistries();
});

test("the reload handoff moves a registry from the map to the claim", () => {
  freshEnv("handoff");
  resetRegistries();
  const a = host({ sessionId: "session-a", cwd: projectDir("a") });
  const original = acquireRegistry(a.host).registry;
  publishHandoff(original, a.host.cwd);
  assert.equal(currentRegistry(), undefined, "the slot owns the registry until it is claimed");

  const claimed = acquireRegistry(a.host);
  assert.equal(claimed.resumed, true);
  assert.equal(claimed.registry, original, "the same registry, with every handle");
  resetRegistries();
});
