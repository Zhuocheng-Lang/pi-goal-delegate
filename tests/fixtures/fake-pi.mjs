#!/usr/bin/env node
/**
 * fake-pi.mjs - a stand-in for the child Pi process, for tests only.
 *
 * It reads the real spec the parent wrote, then behaves like a child that
 * emitted a JSON event stream and sealed a verdict. Behaviour comes from
 * PI_DELEGATE_FAKE so one fixture covers complete, limit, crash, and a child
 * whose grandchild must be contained after cancellation.
 */
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, renameSync } from "node:fs";

const spec = JSON.parse(readFileSync(process.env.PI_DELEGATE_SPEC, "utf8"));
const mode = process.env.PI_DELEGATE_FAKE || "complete";
const resultPath = spec.resultPath;
const startedAt = Date.now();
const NAP_SECONDS = "31337";

function emit(record) {
  process.stdout.write(JSON.stringify(record) + "\n");
}

const usage = (index) => ({
  input: 1000 + index,
  output: 10,
  cacheRead: 500,
  cacheWrite: 0,
  totalTokens: 1510 + index,
  cost: { input: 0.001, output: 0.0002, cacheRead: 0.00005, cacheWrite: 0, total: 0.00125 },
});

function writeResult(status, summary, evidence, turns) {
  const payload = {
    version: 1,
    runId: spec.runId,
    status,
    summary,
    evidence,
    turns,
    maxTurns: spec.maxTurns,
    toolCalls: turns,
    usage: { input: 1000 * turns, output: 10 * turns, cacheRead: 500 * turns, cacheWrite: 0, totalTokens: 1510 * turns, cost: 0.00125 * turns },
    sessionFile: "/tmp/fake-pi-session.jsonl",
    startedAt,
    finishedAt: Date.now(),
    durationMs: Date.now() - startedAt,
  };
  const temporary = resultPath + ".tmp";
  writeFileSync(temporary, JSON.stringify(payload, null, 2));
  renameSync(temporary, resultPath);
}

emit({ type: "session", version: 3, id: "fake-session", cwd: process.cwd(), timestamp: new Date().toISOString() });
emit({ type: "agent_start" });

if (mode === "crash") {
  process.stderr.write("fake-pi: provider exploded\n");
  process.exit(3);
}

if (mode === "nap") {
  emit({ type: "turn_start" });
  emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "sleep " + NAP_SECONDS } });
  // A grandchild that outlives its parent: the case the fence exists for.
  const grandchild = spawn("sleep", [NAP_SECONDS], { stdio: "ignore" });
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "napping" }], usage: usage(1) } });
  process.on("SIGTERM", () => process.exit(143));
  setInterval(() => {
    if (grandchild.exitCode !== null) return;
  }, 1000);
} else {
  const turns = mode === "limit" ? 5 : 3;
  for (let index = 0; index < turns; index += 1) {
    emit({ type: "turn_start" });
    emit({ type: "tool_execution_start", toolCallId: "t" + index, toolName: "bash", args: { command: "printf " + index } });
    emit({ type: "tool_execution_end", toolCallId: "t" + index, toolName: "bash", isError: false });
    emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "turn " + index + " working" }], usage: usage(index) } });
    emit({ type: "turn_end" });
  }
  emit({ type: "agent_end", messages: [], willRetry: false });
  emit({ type: "agent_settled", aborted: false });
  if (mode === "limit") {
    writeResult("limit", "Turn limit reached before the goal was complete.", undefined, turns);
  } else {
    writeResult("complete", "The fixture completed the goal.", "fake-pi wrote a result with evidence", turns);
  }
  process.exit(0);
}
