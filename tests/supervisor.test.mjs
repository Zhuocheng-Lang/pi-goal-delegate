/**
 * Supervisor tests: the detached owner of a child leaves under its own control.
 *
 * The supervisor used to end by signalling SIGKILL to itself. These tests pin
 * the contract that replaced it: a sealed exit record, then a normal process
 * exit with a status code, never a terminating signal.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const { SUPERVISOR_PATH } = await import("../src/spawn.ts");

/** Run one supervisor to completion and report how it ended. */
async function runSupervisor(argv, { watch = false, capBytes = 4096 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "delegate-supervisor-"));
  writeFileSync(join(dir, "argv.json"), JSON.stringify(argv));
  const child = spawn(
    process.execPath,
    [SUPERVISOR_PATH, dir, String(capBytes), watch ? "1" : "0", tmpdir()],
    { stdio: ["ignore", "ignore", "ignore", "pipe"] },
  );
  if (watch) child.stdio[3].end();
  const [code, signal] = await once(child, "close");
  let exit;
  try {
    exit = JSON.parse(readFileSync(join(dir, "exit.json"), "utf8"));
  } catch {
    exit = undefined;
  }
  return { dir, code, signal, exit };
}

test("supervisor: a normal child leaves a sealed record and exit code 0", async () => {
  const run = await runSupervisor({ command: process.execPath, args: ["-e", "process.exit(0)"] });
  assert.equal(run.signal, null, "the supervisor does not kill itself");
  assert.equal(run.code, 0);
  assert.equal(run.exit.exitCode, 0);
  assert.equal(run.exit.signal, null);
});

test("supervisor: a child that fails is still an orderly supervisor exit", async () => {
  const run = await runSupervisor({ command: process.execPath, args: ["-e", "process.exit(3)"] });
  assert.equal(run.signal, null);
  assert.equal(run.code, 0, "the child failed; the supervisor did its job");
  assert.equal(run.exit.exitCode, 3, "the child's code is recorded, not invented");
});

test("supervisor: a command that cannot start is recorded and reported", async () => {
  const run = await runSupervisor({ command: "definitely-not-a-real-command-xyz", args: [] });
  assert.equal(run.signal, null);
  assert.equal(run.code, 1, "a supervisor that could not run the child says so");
  assert.match(String(run.exit?.error), /ENOENT|not found/i);
});

test("supervisor: a missing argv record is recorded and reported", async () => {
  const dir = mkdtempSync(join(tmpdir(), "delegate-supervisor-bad-"));
  const child = spawn(process.execPath, [SUPERVISOR_PATH, dir, "4096", "0", tmpdir()], {
    stdio: ["ignore", "ignore", "ignore", "pipe"],
  });
  const [code, signal] = await once(child, "close");
  assert.equal(signal, null);
  assert.equal(code, 1);
  const exit = JSON.parse(readFileSync(join(dir, "exit.json"), "utf8"));
  assert.match(String(exit.error), /cannot read argv\.json/);
});

test("supervisor: the log cap stops writing but keeps draining", async () => {
  const script = "process.stdout.write('x'.repeat(20000)); process.stderr.write('y'.repeat(5000));";
  const run = await runSupervisor({ command: process.execPath, args: ["-e", script] }, { capBytes: 1024 });
  assert.equal(run.code, 0, "a capped stream is not a failed run");
  assert.equal(run.exit.exitCode, 0);
  const events = readFileSync(join(run.dir, "child.jsonl"));
  assert.equal(events.length, 1024, "the log stops at the cap");
  const stderrBytes = readFileSync(join(run.dir, "child.log")).length;
  assert.equal(stderrBytes, 1024, "the other stream is capped on its own account");
  const cap = JSON.parse(readFileSync(join(run.dir, "log-cap.json"), "utf8"));
  assert.deepEqual(cap.streams.sort(), ["stderr", "stdout"], "both capped streams are named");
  assert.equal(cap.capBytes, 1024);
});
