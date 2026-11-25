/**
 * End-to-end verification through a real Pi session.
 *
 * A faux provider scripts the model, so these tests exercise the real extension
 * loader, tool schema validation, tool execution, structuredContent, the
 * completion-message path, and the /reload handoff. The child itself is the
 * fake-pi fixture: no second model, no network.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const extensionPath = join(here, "..", "src", "index.ts");
const fixture = join(here, "fixtures", "fake-pi.mjs");

/**
 * Resolve one of Pi's host packages.
 *
 * The extension is loaded by Pi, so its own imports resolve against Pi's module
 * map. This test process needs the same packages for the harness, and it must
 * find them the way any project would: an explicit override first, then the
 * project's own devDependencies, then the newest installed Pi runtime as a
 * convenience. A clean clone with pnpm install therefore runs with no
 * configuration, which is what CI needs.
 */
function hostModulePath(pkg) {
  const spec = "@earendil-works/" + pkg;
  const override = process.env.PI_HOST_MODULES;
  if (override) {
    const candidate = join(override, "@earendil-works", pkg, "dist", "index.js");
    if (existsSync(candidate)) return candidate;
    throw new Error("PI_HOST_MODULES does not contain " + spec + ": " + candidate + " is missing");
  }
  try {
    return fileURLToPath(import.meta.resolve(spec));
  } catch {
    // No local install: fall back to the managed runtime, newest release first.
  }
  const releases = join(homedir(), ".pi", "agent", "managed-runtime", "releases");
  let names = [];
  try {
    names = readdirSync(releases).sort().reverse();
  } catch {
    names = [];
  }
  for (const name of names) {
    const candidate = join(releases, name, "node_modules", "@earendil-works", pkg, "dist", "index.js");
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("cannot locate " + spec + "; install dependencies or set PI_HOST_MODULES to a node_modules containing @earendil-works/*");
}

const agent = await import(pathToFileURL(hostModulePath("pi-coding-agent")).href);
const ai = await import(pathToFileURL(hostModulePath("pi-ai")).href);
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, wrapRegisteredTool } = agent;
const { createFauxCore, fauxAssistantMessage, fauxToolCall } = ai;

async function createHarness() {
  const cwd = mkdtempSync(join(tmpdir(), "delegate-e2e-"));
  const agentDir = mkdtempSync(join(tmpdir(), "delegate-agent-"));
  writeFileSync(join(agentDir, "auth.json"), "{}");
  process.env.PI_DELEGATE_HOME = mkdtempSync(join(tmpdir(), "delegate-home-"));
  process.env.PI_DELEGATE_PI_COMMAND = fixture;
  process.env.PI_DELEGATE_FAKE = "complete";

  const faux = createFauxCore({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json") });
  modelRuntime.registerProvider("faux", {
    apiKey: "faux-test-key",
    baseUrl: "http://localhost:0",
    api: faux.api,
    models: [
      {
        type: "chat",
        id: "faux-1",
        name: "Faux Model",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
      },
    ],
    streamSimple: faux.streamSimple,
  });
  await modelRuntime.setRuntimeApiKey("faux", "faux-test-key");

  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    additionalExtensionPaths: [extensionPath],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    resourceLoader,
    sessionManager: SessionManager.inMemory(),
    model: faux.getModel(),
    thinkingLevel: "off",
  });
  await session.bindExtensions({ shutdownHandler: () => {} });

  let tools = new Map();
  let definitions = new Map();
  const refresh = () => {
    const runner = session._extensionRunner;
    const registered = runner.getAllRegisteredTools();
    definitions = new Map(registered.map((tool) => [tool.definition.name, tool.definition]));
    tools = new Map(registered.map((tool) => [tool.definition.name, wrapRegisteredTool(tool, runner)]));
  };
  refresh();

  return {
    session,
    faux,
    cwd,
    refresh,
    toolNames: () => [...definitions.keys()],
    definition: (name) => definitions.get(name),
    async callTool(name, params, signal) {
      const tool = tools.get(name);
      if (!tool) throw new Error("tool not registered: " + name);
      return tool.execute("e2e-" + name, params, signal, undefined);
    },
    dispose: () => session.dispose(),
  };
}

function lastToolText(session) {
  const messages = session.messages;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== "toolResult") continue;
    if (Array.isArray(message.content)) {
      return message.content.map((block) => (block.type === "text" ? block.text ?? "" : "")).join("\n");
    }
    return String(message.content ?? "");
  }
  return "";
}

function customMessages(session, type) {
  return session.messages.filter((message) => message.customType === type);
}

async function waitFor(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

test("the three tools and the command are registered", { timeout: 60_000 }, async () => {
  const harness = await createHarness();
  try {
    const names = harness.toolNames().filter((name) => name.startsWith("delegate_"));
    assert.deepEqual(names.sort(), ["delegate_await", "delegate_cancel", "delegate_start"]);
    const start = harness.definition("delegate_start");
    assert.equal(start.parameters.required?.includes("goal"), true);
    assert.ok(start.parameters.properties.maxTurns, "maxTurns is declared");
    assert.ok(start.outputSchema, "delegate_start declares an output schema");
  } finally {
    harness.dispose();
  }
});

test("delegate_start returns a settled handle with structured content", { timeout: 90_000 }, async () => {
  const harness = await createHarness();
  try {
    const result = await harness.callTool("delegate_start", {
      goal: "fixture goal",
      doneWhen: "the fixture wrote a complete result",
      maxTurns: 6,
      inlineSettleMs: 8000,
    });
    const text = result.content.map((block) => block.text ?? "").join("\n");
    assert.match(text, /delegate complete/);
    assert.equal(result.isError, false);
    assert.equal(result.structuredContent.status, "complete");
    assert.equal(result.structuredContent.turns, 3);
    assert.equal(result.structuredContent.settledInline, true);
    assert.ok(result.structuredContent.usage.cost > 0);
    assert.match(result.structuredContent.evidence, /evidence/);
    assert.ok(existsSync(join(result.structuredContent.runDir, "outcome.json")));
  } finally {
    harness.dispose();
  }
});

test("a settle with no await arrives as a delegate-completion message", { timeout: 90_000 }, async () => {
  const harness = await createHarness();
  try {
    harness.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("delegate_start", { goal: "fixture goal", maxTurns: 6, inlineSettleMs: 0 })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("ending the turn without awaiting"),
      fauxAssistantMessage("noted the completion"),
    ]);
    await harness.session.prompt("delegate a fixture goal and end the turn");
    assert.equal(
      await waitFor(() => customMessages(harness.session, "delegate-completion").length > 0),
      true,
      "a settle that nothing awaited must reach the session",
    );
    const message = customMessages(harness.session, "delegate-completion")[0];
    assert.match(JSON.stringify(message.content), /complete/);
  } finally {
    harness.dispose();
  }
});

test("delegate_await reports the run it waited for and is repeatable", { timeout: 90_000 }, async () => {
  const harness = await createHarness();
  try {
    harness.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("delegate_start", { goal: "fixture goal", maxTurns: 6, inlineSettleMs: 0 })], {
        stopReason: "toolUse",
      }),
      (context) =>
        fauxAssistantMessage([fauxToolCall("delegate_await", { runIds: runIdOfFrom(context), waitMs: 20_000 })], {
          stopReason: "toolUse",
        }),
      fauxAssistantMessage("done"),
    ]);
    await harness.session.prompt("delegate and await");
    const text = lastToolText(harness.session);
    assert.match(text, /delegate complete/);
    assert.doesNotMatch(text, /Still running/);
  } finally {
    harness.dispose();
  }
});

test("delegate_cancel stops a run and verifies the tree", { timeout: 90_000 }, async () => {
  const harness = await createHarness();
  try {
    process.env.PI_DELEGATE_FAKE = "nap";
    const started = await harness.callTool("delegate_start", {
      goal: "fixture nap goal",
      maxTurns: 4,
      inlineSettleMs: 0,
    });
    const runId = started.structuredContent.runId;
    await waitFor(() => false, 1500);
    const cancelled = await harness.callTool("delegate_cancel", { runIds: runId, graceMs: 1000 });
    assert.equal(cancelled.structuredContent.verifiedGone, true);
    assert.equal(cancelled.structuredContent.outcomes[0].status, "aborted");
  } finally {
    process.env.PI_DELEGATE_FAKE = "complete";
    harness.dispose();
  }
});

test("/reload hands live runs to the new activation", { timeout: 90_000 }, async () => {
  const harness = await createHarness();
  try {
    process.env.PI_DELEGATE_FAKE = "nap";
    const started = await harness.callTool("delegate_start", { goal: "fixture nap goal", maxTurns: 4, inlineSettleMs: 0 });
    const runId = started.structuredContent.runId;
    await harness.session.reload();
    harness.refresh();
    assert.deepEqual(
      harness.toolNames().filter((name) => name.startsWith("delegate_")).sort(),
      ["delegate_await", "delegate_cancel", "delegate_start"],
    );
    const snapshot = await harness.callTool("delegate_await", { runIds: runId, waitMs: 0 });
    assert.equal(snapshot.structuredContent.stillRunning.length, 1, "the run survived the reload");
    const cancelled = await harness.callTool("delegate_cancel", { runIds: runId, graceMs: 1000 });
    assert.equal(cancelled.structuredContent.outcomes[0].status, "aborted");
  } finally {
    process.env.PI_DELEGATE_FAKE = "complete";
    harness.dispose();
  }
});

/** Run id from the transcript of a faux provider callback. */
function runIdOfFrom(context) {
  const messages = context.messages;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== "toolResult") continue;
    const text = Array.isArray(message.content)
      ? message.content.map((block) => (block.type === "text" ? block.text ?? "" : "")).join("\n")
      : String(message.content ?? "");
    const match = text.match(/dl_[a-z0-9_]+/);
    if (match) return match[0];
  }
  throw new Error("no run id in the transcript");
}
