/**
 * Tests for the child worker's circuit breakers.
 *
 * Each case runs the real `src/worker.ts` inside a real Node subprocess with a
 * real spec and result file, driven by the minimal host in
 * `tests/fixtures/worker-host.mjs`. No model, no network, no Pi parent.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const host = join(here, "fixtures", "worker-host.mjs");

/** One scripted worker run: a spec, a scenario, and the worker's own records. */
function runWorker(scenario, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "delegate-worker-"));
  const specPath = join(dir, "spec.json");
  const scenarioPath = join(dir, "scenario.json");
  const spec = {
    version: 1,
    runId: "dl_worker_test",
    goal: "worker fixture goal",
    maxTurns: 10,
    timeoutMinutes: 5,
    deadline: Date.now() + 300_000,
    resultPath: join(dir, "result.json"),
    modelSource: "default",
    thinking: "off",
    cwd: dir,
    scope: "session",
    sessionId: "worker-session",
    createdAt: Date.now(),
    ...overrides,
  };
  writeFileSync(specPath, JSON.stringify(spec, null, 2));
  writeFileSync(scenarioPath, JSON.stringify(scenario));

  const run = spawnSync(process.execPath, [host], {
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...process.env,
      PI_DELEGATE_SPEC: specPath,
      PI_DELEGATE_WORKER_SCENARIO: scenarioPath,
    },
  });
  if (run.status !== 0) throw new Error("worker host failed: " + (run.stderr || run.stdout));
  const summaryLine = run.stdout.trim().split("\n").filter(Boolean).at(-1);
  const result = (() => {
    try {
      return JSON.parse(readFileSync(spec.resultPath, "utf8"));
    } catch {
      return undefined;
    }
  })();
  return { spec, summary: JSON.parse(summaryLine), result, stderr: run.stderr };
}

test("worker: one goal protocol survives another goal extension", () => {
  const { summary } = runWorker({
    activeTools: ["bash", "read", "goal_complete", "goal_blocked", "goal_wait"],
    steps: [],
  });
  assert.deepEqual(summary.toolNames.sort(), ["delegate_blocked", "delegate_complete"]);
  assert.ok(!summary.activeTools.includes("goal_complete"), "the foreign goal tool is deactivated");
  assert.ok(!summary.activeTools.includes("goal_wait"));
  assert.ok(summary.activeTools.includes("delegate_complete"), "the protocol tools are always active");
  assert.ok(summary.activeTools.includes("bash"), "ordinary tools are kept");
});

test("worker: eight consecutive tool errors end the run as no_progress", () => {
  const steps = [{ event: "turn_start" }];
  for (let index = 0; index < 8; index += 1) {
    steps.push({ event: "tool_result", payload: { toolName: "bash", isError: true } });
  }
  const { result } = runWorker({ steps });
  assert.equal(result.status, "no_progress");
  assert.match(result.summary, /8 consecutive tool calls failed/);
  assert.match(result.summary, /bash/);
});

test("worker: a repeated identical call is blocked at three and ends the run at six", () => {
  const call = { event: "tool_call", payload: { toolName: "bash", input: { command: "false" } } };
  const { summary, result } = runWorker({
    steps: [{ event: "turn_start" }, call, call, call, call, call, call],
  });
  const decisions = summary.transcript.filter((entry) => entry.event === "tool_call").map((entry) => entry.returned[0]);
  assert.equal(decisions[0], null, "the first call runs");
  assert.equal(decisions[1], null, "the second call runs");
  assert.equal(decisions[2].block, true, "the third identical call is blocked");
  assert.match(decisions[2].reason, /Change approach/);
  assert.equal(decisions[5].block, true, "the sixth identical call is blocked");
  assert.match(decisions[5].reason, /no_progress/);
  assert.equal(result.status, "no_progress");
  assert.equal(result.toolCalls, 6);
  assert.match(result.summary, /repeated the same bash call 6 times/);
});

test("worker: two identical answers with no tool calls end the run", () => {
  const answer = {
    event: "agent_end",
    payload: { messages: [{ role: "assistant", content: [{ type: "text", text: "Nothing left to do." }] }] },
  };
  const settle = { event: "agent_settled", payload: { aborted: false } };
  const { summary, result } = runWorker({
    steps: [{ event: "turn_start" }, answer, settle, { event: "turn_start" }, answer, settle],
  });
  assert.equal(result.status, "no_progress");
  assert.match(result.summary, /two consecutive turns produced the same answer/);
  assert.equal(result.turns, 2);
  assert.equal(summary.sent, 1, "the first idle turn asks for one more turn, the second ends the run");
});

test("worker: a changed answer disarms the no-progress rule", () => {
  const say = (text) => ({
    event: "agent_end",
    payload: { messages: [{ role: "assistant", content: [{ type: "text", text }] }] },
  });
  const settle = { event: "agent_settled", payload: { aborted: false } };
  const { result } = runWorker(
    {
      steps: [
        { event: "turn_start" },
        say("First answer."),
        settle,
        { event: "turn_start" },
        say("Second answer."),
        settle,
        { event: "turn_start" },
        say("Third answer."),
        settle,
      ],
    },
    { maxTurns: 3 },
  );
  assert.equal(result.status, "limit", "three different answers run into the turn limit, not no_progress");
  assert.equal(result.turns, 3);
});

test("worker: the turn fence fires before the next request", () => {
  const { result } = runWorker(
    { steps: [{ event: "turn_start" }, { event: "turn_start" }, { event: "turn_start" }] },
    { maxTurns: 2 },
  );
  assert.equal(result.status, "limit");
  assert.equal(result.turns, 2, "the third turn is fenced before it counts");
});

test("worker: delegate_complete writes the verdict and terminates the loop", () => {
  const { summary, result } = runWorker({
    steps: [
      { event: "turn_start" },
      { event: "call_tool", name: "delegate_complete", params: { summary: "The goal is done.", evidence: "tests pass" } },
    ],
  });
  assert.equal(result.status, "complete");
  assert.equal(result.summary, "The goal is done.");
  assert.equal(result.evidence, "tests pass");
  assert.equal(result.turns, 1);
  const call = summary.transcript.find((entry) => entry.event === "call_tool:delegate_complete");
  assert.equal(call.returned[0].terminate, true);
});

test("worker: delegate_blocked records what the parent must provide", () => {
  const { result } = runWorker({
    steps: [
      { event: "turn_start" },
      { event: "call_tool", name: "delegate_blocked", params: { reason: "No credentials.", needs: "A token." } },
    ],
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.summary, "No credentials.");
  assert.equal(result.evidence, "A token.");
});
