/**
 * Tests for /delegate, the human path.
 *
 * The command is a second front end for the same registry the delegate_* tools
 * use, so these tests pin the parity the gaps list complained about: the same
 * option names, the same numeric limits, prefix resolution for every
 * subcommand, and --cwd resolved against the session directory.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "fixtures", "fake-pi.mjs");

const { registerDelegateCommand } = await import("../src/command.ts");
const { RunRegistry } = await import("../src/registry.ts");
const { runPaths } = await import("../src/spawn.ts");

function freshEnv(name) {
  const home = mkdtempSync(join(tmpdir(), "delegate-cmd-" + name + "-"));
  process.env.PI_DELEGATE_HOME = home;
  process.env.PI_DELEGATE_PI_COMMAND = fixture;
  process.env.PI_DELEGATE_FAKE = "complete";
  delete process.env.PI_SUBAGENT_PARENT_SESSION;
  return home;
}

function makeRegistry(cwd) {
  return new RunRegistry({
    sessionId: "cmd-session",
    cwd,
    thinking: "off",
    parentModel: "faux/faux-1",
    activeTools: ["codemode"],
    notify: () => {},
    deliver: () => {},
    refresh: () => {},
  });
}

/** A Pi command host: capture the handler and the notifications it emits. */
function harness(registry, cwd) {
  const notes = [];
  const commands = new Map();
  const pi = {
    registerCommand(name, definition) {
      commands.set(name, definition);
    },
    on: () => {},
  };
  const ctx = {
    mode: "rpc",
    cwd,
    ui: {
      notify: (text, level) => notes.push({ text, level: level ?? "info" }),
      setStatus: () => {},
      setWidget: () => {},
      select: async () => undefined,
    },
  };
  registerDelegateCommand(pi, {
    registryFor: () => registry,
    refreshStatus: () => {},
    defaults: { maxTurns: 150, timeoutMinutes: 60 },
  });
  const command = commands.get("delegate");
  return {
    run: (args) => command.handler(args, ctx),
    notes,
    text: () => notes.map((note) => note.text).join("\n"),
    lastLevel: () => notes.at(-1)?.level,
  };
}

/** Start one run through the command and return its record. */
async function startOne(h, args) {
  await h.run(args);
  const handle = h.registry.list().at(-1);
  assert.ok(handle, "the command started a run");
  return { handle, spec: JSON.parse(readFileSync(runPaths(handle.runId).spec, "utf8")) };
}

const cwdOf = () => mkdtempSync(join(tmpdir(), "delegate-cmd-cwd-"));

/** Wait for the first run the command admitted. */
async function waitForRun(registry, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const handle = registry.list().at(-1);
    if (handle) return handle;
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  throw new Error("the command admitted no run");
}

test("/delegate rejects budgets the tool schema would reject", async () => {
  freshEnv("bounds");
  const cwd = cwdOf();
  const registry = makeRegistry(cwd);
  const h = harness(registry, cwd);
  h.registry = registry;

  for (const [args, expected] of [
    ["a goal --turns 501", /--turns must be at most 500/],
    ["a goal --turns 0", /--turns must be a number of at least 1/],
    ["a goal --turns maybe", /--turns must be a number/],
    ["a goal --minutes 241", /--minutes must be at most 240/],
    ["a goal --minutes 0", /--minutes must be a number of at least 1/],
    ["a goal --scope universe", /--scope must be session or workspace/],
    ["a goal --isolated=sometimes", /--isolated takes true or false/],
    ["a goal --turns", /--turns needs a value/],
  ]) {
    await h.run(args);
    assert.match(h.text(), expected, args);
    assert.equal(h.lastLevel(), "error", args);
  }
  assert.equal(registry.list().length, 0, "a rejected invocation starts nothing");
});

test("/delegate accepts the documented boundary values", async () => {
  freshEnv("bounds-ok");
  const cwd = cwdOf();
  const registry = makeRegistry(cwd);
  const h = harness(registry, cwd);
  h.registry = registry;
  const { spec } = await startOne(h, "boundary goal --turns 500 --minutes 240");
  assert.equal(spec.maxTurns, 500);
  assert.equal(spec.timeoutMinutes, 240);
});

test("/delegate resolves a relative --cwd against the session directory", async () => {
  freshEnv("cwd");
  const cwd = cwdOf();
  mkdirSync(join(cwd, "packages", "app"), { recursive: true });
  const registry = makeRegistry(cwd);
  const h = harness(registry, cwd);
  h.registry = registry;
  const { spec } = await startOne(h, "cwd goal --cwd packages/app");
  assert.equal(spec.cwd, resolve(cwd, "packages", "app"));
  assert.notEqual(spec.cwd, resolve(process.cwd(), "packages/app"), "not this process working directory");
});

test("/delegate --isolated reaches the child command line", async () => {
  freshEnv("isolated");
  const cwd = cwdOf();
  const registry = makeRegistry(cwd);
  const h = harness(registry, cwd);
  h.registry = registry;
  const { handle, spec } = await startOne(h, "isolated goal --isolated");
  assert.equal(spec.isolated, true);
  const argv = JSON.parse(readFileSync(runPaths(handle.runId).argv, "utf8"));
  assert.ok(argv.args.includes("--no-extensions"), "--isolated drops ambient extensions");
  assert.ok(argv.args.includes("--no-skills"));
  assert.ok(argv.args.includes("--no-mcp"));
  assert.ok(argv.args.includes("--no-context-files"));

  const { spec: plain } = await startOne(h, "plain goal");
  assert.equal(plain.isolated, false, "the default is not isolated");
});

test("/delegate cancel resolves a run id prefix like read and log", async () => {
  freshEnv("cancel");
  process.env.PI_DELEGATE_FAKE = "nap";
  const cwd = cwdOf();
  const registry = makeRegistry(cwd);
  const h = harness(registry, cwd);
  h.registry = registry;
  // Outside the TUI the command waits for the outcome, so the start is not
  // awaited until the cancel gives it one.
  const starting = h.run("nap goal");
  const handle = await waitForRun(registry);
  const prefix = handle.runId.slice(0, 10);
  assert.notEqual(prefix, handle.runId, "the prefix is an abbreviation");

  await h.run("cancel " + prefix);
  await starting;
  assert.equal(registry.list().at(-1)?.outcome?.status, "aborted", "the prefix found the run");
  assert.match(h.text(), /delegate aborted/);
  process.env.PI_DELEGATE_FAKE = "complete";
});

test("/delegate read and log resolve the same prefix", async () => {
  freshEnv("readlog");
  process.env.PI_DELEGATE_FAKE = "crash";
  const cwd = cwdOf();
  const registry = makeRegistry(cwd);
  const h = harness(registry, cwd);
  h.registry = registry;
  await h.run("crash goal");
  const handle = registry.list().at(-1);
  assert.ok(handle);
  const prefix = handle.runId.slice(0, 10);

  await h.run("read " + prefix);
  assert.match(h.text(), new RegExp(handle.runId), "read resolved the prefix");

  await h.run("log " + prefix);
  assert.match(h.text(), /provider exploded/, "log printed the child stderr of the same run");

  await h.run("read zzzz");
  assert.match(h.text(), /No matching run/);
  process.env.PI_DELEGATE_FAKE = "complete";
});

test("/delegate cancel refuses an ambiguous or unknown prefix", async () => {
  freshEnv("cancel-unknown");
  process.env.PI_DELEGATE_FAKE = "nap";
  const cwd = cwdOf();
  const registry = makeRegistry(cwd);
  const h = harness(registry, cwd);
  h.registry = registry;
  const first = h.run("nap goal one");
  const second = h.run("nap goal two");
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && registry.list().length < 2) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  assert.equal(registry.list().length, 2, "two runs are available");

  await h.run("cancel dl_");
  assert.equal(h.lastLevel(), "error", "a prefix matching both runs is refused");
  assert.match(h.text(), /No matching run: dl_/);
  assert.equal(registry.list().filter((handle) => handle.outcome).length, 0, "nothing was cancelled");

  await h.run("cancel dl_zzzzzz");
  assert.equal(h.lastLevel(), "error", "a prefix matching nothing is refused");

  await registry.cancelRuns({ runIds: registry.list().map((handle) => handle.runId), graceMs: 1000 });
  await Promise.all([first, second]);
  process.env.PI_DELEGATE_FAKE = "complete";
});

test("/delegate -- ends option parsing so a goal may contain its own flags", async () => {
  freshEnv("dashdash");
  const cwd = cwdOf();
  const registry = makeRegistry(cwd);
  const h = harness(registry, cwd);
  h.registry = registry;
  const { spec } = await startOne(h, "-- fix the --turns parser");
  assert.equal(spec.goal, "fix the --turns parser");
  assert.equal(spec.maxTurns, 150, "the goal text is not an option");
});

test("/delegate usage documents every option the tool accepts", async () => {
  freshEnv("usage");
  const cwd = cwdOf();
  const h = harness(makeRegistry(cwd), cwd);
  await h.run("");
  const usage = h.text();
  for (const option of ["--model", "--turns", "--minutes", "--done", "--context", "--tools", "--scope", "--isolated", "--cwd"]) {
    assert.ok(usage.includes(option), "usage names " + option);
  }
  assert.match(usage, /1-500/, "the turn cap is stated");
  assert.match(usage, /1-240/, "the wall-clock cap is stated");
});

test("/delegate list reports an empty session with usage instead of failing", async () => {
  freshEnv("list");
  const cwd = cwdOf();
  const h = harness(makeRegistry(cwd), cwd);
  await h.run("list");
  assert.match(h.text(), /No delegations in this session/);
});
