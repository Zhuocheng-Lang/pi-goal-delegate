/**
 * Tests for the delegate lifecycle. No model and no network: the child is the
 * fake-pi fixture, which emits a real JSON event stream and seals a real verdict.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "fixtures", "fake-pi.mjs");

const { addUsage, emptyProgress, emptyUsage, formatDuration, formatUsage } = await import("../src/contract.ts");
const { foldText } = await import("../src/events.ts");
const { mergeTools, runPaths, ensureRunDir, writeJsonAtomic } = await import("../src/spawn.ts");
const { startRun } = await import("../src/run.ts");
const { RunRegistry, publishHandoff, claimHandoff } = await import("../src/registry.ts");

function freshHome(name) {
  const home = mkdtempSync(join(tmpdir(), "delegate-" + name + "-"));
  process.env.PI_DELEGATE_HOME = home;
  process.env.PI_DELEGATE_PI_COMMAND = fixture;
  process.env.PI_DELEGATE_FAKE = "complete";
  delete process.env.PI_SUBAGENT_PARENT_SESSION;
  return home;
}

const baseRequest = (overrides = {}) => ({
  goal: "fixture goal",
  doneWhen: "the fixture wrote a complete result",
  maxTurns: 10,
  timeoutMinutes: 5,
  model: "faux/faux-1",
  modelSource: "explicit",
  thinking: "off",
  cwd: tmpdir(),
  scope: "session",
  sessionId: "test-session",
  inlineSettleMs: 0,
  ...overrides,
});

function fakeRegistry(host = {}) {
  const deliveries = [];
  const registry = new RunRegistry({
    sessionId: "test-session",
    cwd: tmpdir(),
    thinking: "off",
    parentModel: "faux/faux-1",
    activeTools: ["codemode"],
    notify: () => {},
    deliver: (message) => deliveries.push(message),
    refresh: () => {},
    ...host,
  });
  return { registry, deliveries };
}

/** True while /proc still has a live (non-zombie) entry for this pid. */
function pidAlive(pid) {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z" && state !== "X";
  } catch {
    return false;
  }
}

/** Every live process whose command line names the nap marker. */
function napProcesses() {
  const found = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmdline = readFileSync("/proc/" + name + "/cmdline", "utf8");
      if (cmdline.includes("31337") && cmdline.includes("sleep")) found.push(Number(name));
    } catch {
      // the process exited between readdir and read
    }
  }
  return found;
}

test("events: real turns, usage and last text come from the child stream", () => {
  const progress = emptyProgress();
  const log = [
    JSON.stringify({ type: "session", id: "s1" }),
    JSON.stringify({ type: "agent_start" }),
    JSON.stringify({ type: "turn_start" }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first" }], usage: { input: 100, output: 10, cacheRead: 5, totalTokens: 115, cost: { total: 0.5 } } } }),
    JSON.stringify({ type: "turn_end" }),
    JSON.stringify({ type: "turn_start" }),
    JSON.stringify({ type: "tool_execution_start", toolName: "bash" }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "second" }], usage: { input: 200, output: 20, cacheRead: 0, totalTokens: 220, cost: { input: 1 } } } }),
    JSON.stringify({ type: "message_update", usage: { input: 9999, output: 9999, cost: { total: 99 } } }),
    JSON.stringify({ type: "compaction_end", result: { usage: { input: 50, output: 5, totalTokens: 55, cost: { total: 0.25 } } } }),
    "{ this is not json",
    JSON.stringify({ type: "agent_settled", aborted: false }),
  ].join("\n");
  const folded = foldText(log, progress);
  assert.equal(progress.turns, 2, "turn_start is the turn counter, not agent_start");
  assert.equal(progress.toolCalls, 1);
  assert.equal(progress.usage.input, 350);
  assert.equal(progress.usage.output, 35);
  assert.equal(progress.usage.totalTokens, 390);
  assert.equal(Number(progress.usage.cost.toFixed(4)), 0.75, "cost.total only, and message_update never double counts");
  assert.equal(progress.lastText, "second");
  assert.equal(progress.sessionId, "s1");
  assert.equal(progress.settledOnce, true);
  assert.equal(folded.malformed, 1);
});

test("usage: provider shape and normalised shape fold the same way", () => {
  const provider = emptyUsage();
  addUsage(provider, { input: 10, output: 2, cacheRead: 3, totalTokens: 15, cost: { total: 0.5 } });
  assert.equal(provider.cost, 0.5);
  const normalised = emptyUsage();
  addUsage(normalised, { input: 10, output: 2, cacheRead: 3, totalTokens: 15, cost: 0.5 });
  assert.equal(normalised.cost, 0.5, "a child result read back is already normalised");
  assert.equal(formatUsage({ input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 1500, cost: 0.25 }), "1.5k tokens · $0.25");
  assert.equal(formatDuration(1100_000), "18m20s");
});

test("tools: the protocol tools and codemode survive an absolute allowlist", () => {
  assert.equal(mergeTools(undefined, ["codemode"]), undefined);
  assert.equal(mergeTools("read,bash", ["codemode"]), "read,bash,delegate_complete,delegate_blocked,codemode");
  assert.equal(mergeTools("read,bash", []), "read,bash,delegate_complete,delegate_blocked");
  assert.equal(mergeTools("+bash", ["codemode"]), "+bash,+delegate_complete,+delegate_blocked");
});

test("lifecycle: start returns before the goal finishes, then the verdict lands", async () => {
  freshHome("complete");
  const started = Date.now();
  const handle = await startRun(baseRequest({ inlineSettleMs: 0 }));
  assert.ok(Date.now() - started < 1500, "admission is not the goal");
  assert.notEqual(handle.status, "complete");
  assert.equal(handle.maxTurns, 10);
  assert.equal(handle.model, "faux/faux-1");
  const outcome = await handle.done;
  assert.equal(outcome.status, "complete");
  assert.equal(outcome.turns, 3);
  assert.equal(outcome.toolCalls, 3);
  assert.equal(outcome.evidence, "fake-pi wrote a result with evidence");
  assert.equal(outcome.sessionFile, "/tmp/fake-pi-session.jsonl");
  assert.equal(outcome.usage.input, 3000);
  assert.equal(Number(outcome.usage.cost.toFixed(5)), 0.00375);
  assert.equal(outcome.containment, "fence");
  const paths = runPaths(outcome.runId);
  assert.ok(existsSync(paths.exit), "the supervisor seals an exit record");
  assert.ok(existsSync(paths.result), "the child seals a verdict");
  assert.ok(existsSync(paths.outcome), "the parent seals an outcome");
  const meta = JSON.parse(readFileSync(paths.meta, "utf8"));
  assert.equal(meta.status, "complete");
  assert.ok(meta.identity && meta.identity.bootId, "supervisor identity is recorded");
  const events = readFileSync(paths.events, "utf8").trim().split("\n");
  assert.ok(events.length > 5, "the child stream is durable");
  // No supervisor outlives its sealed outcome. A live one would hold the owner
  // descriptor and keep a print-mode parent from exiting.
  const supervisorPid = meta.identity.pid;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && pidAlive(supervisorPid)) await new Promise((r) => setTimeout(r, 50));
  assert.equal(pidAlive(supervisorPid), false, "the supervisor exited after sealing exit.json");
});

test("lifecycle: the inline window returns a settle without a second message", async () => {
  freshHome("inline");
  const handle = await startRun(baseRequest({ inlineSettleMs: 8000 }));
  assert.equal(handle.outcome?.settledInline, true);
  assert.equal(handle.outcome?.status, "complete");
});

test("lifecycle: a turn limit is a limit, and the verdict is authoritative", async () => {
  freshHome("limit");
  process.env.PI_DELEGATE_FAKE = "limit";
  const handle = await startRun(baseRequest());
  const outcome = await handle.done;
  assert.equal(outcome.status, "limit");
  assert.equal(outcome.turns, 5);
  assert.equal(outcome.evidence, undefined);
});

test("lifecycle: a crashed child is an error, never a success", async () => {
  freshHome("crash");
  process.env.PI_DELEGATE_FAKE = "crash";
  const handle = await startRun(baseRequest());
  const outcome = await handle.done;
  assert.equal(outcome.status, "error");
  assert.equal(outcome.exitCode, 3);
  assert.ok(outcome.summary.length > 0);
});

test("cancel: a grandchild that outlives its parent is fenced and verified gone", async () => {
  freshHome("cancel");
  process.env.PI_DELEGATE_FAKE = "nap";
  const handle = await startRun(baseRequest({ timeoutMinutes: 5 }));
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && napProcesses().length === 0) await new Promise((r) => setTimeout(r, 100));
  assert.equal(napProcesses().length, 1, "the grandchild is running before the cancel");
  const outcome = await handle.cancel("abort");
  assert.equal(outcome.status, "aborted");
  assert.deepEqual(outcome.leakedPids ?? [], [], "the fence proved absence");
  assert.deepEqual(napProcesses(), [], "no grandchild survived");
});

test("registry: shutdown reaps session runs and leaves workspace runs alone", async () => {
  freshHome("scope-reap");
  process.env.PI_DELEGATE_FAKE = "nap";
  const { registry } = fakeRegistry();
  const sessionRun = await registry.start({ goal: "session run", maxTurns: 5, timeoutMinutes: 5, inlineSettleMs: 0 });
  const workspaceRun = await registry.start({
    goal: "workspace run",
    maxTurns: 5,
    timeoutMinutes: 5,
    scope: "workspace",
    inlineSettleMs: 0,
  });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && napProcesses().length < 2) await new Promise((r) => setTimeout(r, 100));
  assert.equal(napProcesses().length, 2, "both children are running");

  await registry.cancelSessionRuns();
  assert.equal(sessionRun.outcome?.status, "aborted", "a session run dies with its session");
  assert.equal(workspaceRun.outcome, undefined, "a workspace run is not reaped by a session shutdown");
  assert.equal(napProcesses().length, 1, "the workspace child survived");

  await registry.cancelAll("abort");
  assert.equal(workspaceRun.outcome?.status, "aborted");
  process.env.PI_DELEGATE_FAKE = "complete";
});

test("registry: an awaited settle is not announced again", async () => {
  freshHome("claimed");
  const { registry, deliveries } = fakeRegistry();
  const handle = await registry.start({ goal: "g", maxTurns: 5, timeoutMinutes: 5, model: "faux/faux-1", inlineSettleMs: 0 });
  const result = await registry.awaitRuns({ runIds: [handle.runId], waitMs: 20_000 });
  assert.equal(result.outcomes.length, 1);
  assert.equal(result.outcomes[0].status, "complete");
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(deliveries.length, 0, "the await reported it, so nothing is queued");
  const again = await registry.awaitRuns({ runIds: [handle.runId], waitMs: 0 });
  assert.equal(again.outcomes.length, 1, "a terminal run stays readable");
});

test("registry: two settles coalesce into one message", async () => {
  freshHome("coalesce");
  const { registry, deliveries } = fakeRegistry();
  const a = await registry.start({ goal: "a", maxTurns: 5, timeoutMinutes: 5, model: "faux/faux-1", inlineSettleMs: 0 });
  const b = await registry.start({ goal: "b", maxTurns: 5, timeoutMinutes: 5, model: "faux/faux-1", inlineSettleMs: 0 });
  const snapshot = await registry.awaitRuns({ runIds: [a.runId, b.runId], waitMs: 0 });
  assert.equal(snapshot.stillRunning.length, 2, "waitMs 0 is a snapshot");
  await new Promise((r) => setTimeout(r, 4000));
  assert.equal(deliveries.length, 1, "one wake-up for two settles");
  assert.ok(deliveries[0].content.includes(a.runId));
  assert.ok(deliveries[0].content.includes(b.runId));
});

test("registry: a workspace record with unprovable liveness is lost, once", async () => {
  freshHome("adopt");
  const runId = "dl_testlost_0001";
  const paths = runPaths(runId);
  ensureRunDir(paths);
  writeJsonAtomic(paths.spec, {
    version: 1,
    runId,
    goal: "an abandoned workspace goal",
    maxTurns: 10,
    timeoutMinutes: 30,
    deadline: Date.now() + 1000,
    resultPath: paths.result,
    modelSource: "default",
    thinking: "off",
    cwd: tmpdir(),
    scope: "workspace",
    sessionId: "gone-session",
    createdAt: Date.now() - 60_000,
  });
  writeJsonAtomic(paths.meta, {
    version: 1,
    runId,
    scope: "workspace",
    status: "running",
    goal: "an abandoned workspace goal",
    cwd: tmpdir(),
    startedAt: Date.now() - 60_000,
    maxTurns: 10,
    timeoutMinutes: 30,
    modelSource: "default",
    containment: "fence",
    identity: { bootId: "not-this-boot", pid: 999_999, start: 1 },
    owner: { pid: 999_999, sessionId: "gone-session" },
  });
  const { registry, deliveries } = fakeRegistry();
  const adopted = await registry.adoptExisting();
  assert.deepEqual(adopted, [], "an unprovable run is not adopted");
  const outcome = JSON.parse(readFileSync(paths.outcome, "utf8"));
  assert.equal(outcome.status, "lost");
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(deliveries.length, 1);
  await registry.adoptExisting();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(deliveries.length, 1, "a settled record is surfaced once");
});

test("reload: the handoff returns the same registry and then forgets it", () => {
  freshHome("reload");
  const { registry, deliveries } = fakeRegistry();
  publishHandoff(registry, tmpdir());
  const claimed = claimHandoff("test-session", tmpdir());
  assert.equal(claimed, registry, "handles survive /reload");
  assert.equal(claimHandoff("test-session", tmpdir()), undefined, "the slot is claimed once");
  assert.equal(deliveries.length, 0);
});
