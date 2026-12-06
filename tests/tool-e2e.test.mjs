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

import { delegateEnv, napPids, tempDir, waitFor } from "./support.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const extensionPath = join(here, "..", "src", "index.ts");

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

async function createHarness(t) {
	const cwd = tempDir(t, "delegate-e2e");
	const agentDir = tempDir(t, "delegate-agent");
	writeFileSync(join(agentDir, "auth.json"), "{}");
	delegateEnv(t, { name: "e2e" });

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

/** Start a run and return its id. */
async function startRun(harness, goal, options = {}) {
	const started = await harness.callTool("delegate_start", { goal, options: { maxTurns: 6 }, wait: false, ...options });
	return started.structuredContent.runId;
}

test("the five tools and the command are registered", { timeout: 60_000 }, async (t) => {
	const harness = await createHarness(t);
	try {
		const names = harness.toolNames().filter((name) => name.startsWith("delegate_"));
		assert.deepEqual(names.sort(), ["delegate_cancel", "delegate_send", "delegate_start", "delegate_status"]);
		const start = harness.definition("delegate_start");
		assert.equal(start.parameters.required?.includes("goal"), true);
		assert.ok(start.parameters.properties.options.properties.maxTurns, "maxTurns is declared inside options");
		assert.ok(start.outputSchema, "delegate_start declares an output schema");
	} finally {
		harness.dispose();
	}
});

test("delegate_start returns a settled handle with structured content", { timeout: 90_000 }, async (t) => {
	const harness = await createHarness(t);
	try {
		const result = await harness.callTool("delegate_start", {
			goal: "fixture goal",
			doneWhen: "the fixture wrote a complete result",
			options: { maxTurns: 6 },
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

test("delegate_start marks a failed delegation as an error", { timeout: 90_000 }, async (t) => {
	const harness = await createHarness(t);
	try {
		process.env.PI_DELEGATE_FAKE = "crash";
		const result = await harness.callTool("delegate_start", { goal: "fixture crash", options: { maxTurns: 4 } });
		assert.equal(result.isError, true, "a crashed child is a failed tool call");
		assert.equal(result.structuredContent.status, "error");
		const text = result.content.map((block) => block.text ?? "").join("\n");
		assert.match(text, /delegate error/);
	} finally {
		harness.dispose();
	}
});

test("a settle with no await arrives as a delegate-completion message", { timeout: 90_000 }, async (t) => {
	const harness = await createHarness(t);
	try {
		harness.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate_start", { goal: "fixture goal", options: { maxTurns: 6 }, wait: false })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("ending the turn without awaiting"),
			fauxAssistantMessage("noted the completion"),
		]);
		await harness.session.prompt("delegate a fixture goal and end the turn");
		await waitFor(() => customMessages(harness.session, "delegate-completion").length > 0, {
			label: "the completion message to reach the session",
		});
		const message = customMessages(harness.session, "delegate-completion")[0];
		assert.match(JSON.stringify(message.content), /complete/);
	} finally {
		harness.dispose();
	}
});

test("delegate_status reports the run it waited for and is repeatable", { timeout: 90_000 }, async (t) => {
	const harness = await createHarness(t);
	try {
		harness.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate_start", { goal: "fixture goal", options: { maxTurns: 6 }, wait: false })], {
				stopReason: "toolUse",
			}),
			(context) =>
				fauxAssistantMessage([fauxToolCall("delegate_status", { runIds: runIdOfFrom(context), waitMs: 20_000 })], {
					stopReason: "toolUse",
				}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("delegate and await");
		const text = lastToolText(harness.session);
		assert.match(text, /delegate complete/);
		assert.doesNotMatch(text, /Still running/);

		// The same run stays readable: a settle is claimed, not consumed.
		const again = await harness.callTool("delegate_status", { runIds: runIdOfFrom({ messages: harness.session.messages }), waitMs: 0 });
		assert.equal(again.structuredContent.outcomes.length, 1);
		assert.equal(again.structuredContent.outcomes[0].status, "complete");
	} finally {
		harness.dispose();
	}
});

test("delegate_status with waitMs 0 is a snapshot that cancels nothing", { timeout: 90_000 }, async (t) => {
	const harness = await createHarness(t);
	try {
		process.env.PI_DELEGATE_FAKE = "nap";
		const runId = await startRun(harness, "fixture nap goal");
		await waitFor(() => napPids(runId).length > 0, { label: "the child's grandchild to start" });
		const snapshot = await harness.callTool("delegate_status", { runIds: runId, waitMs: 0 });
		assert.equal(snapshot.structuredContent.settled, false);
		assert.equal(snapshot.structuredContent.stillRunning.length, 1);
		assert.equal(snapshot.structuredContent.outcomes.length, 0);
		assert.equal(napPids(runId).length, 1, "a snapshot does not touch the child");
		await harness.callTool("delegate_cancel", { runIds: runId, graceMs: 0 });
	} finally {
		harness.dispose();
	}
});

test("delegate_status mode any returns at the first settle", { timeout: 90_000 }, async (t) => {
	const harness = await createHarness(t);
	try {
		const soon = await startRun(harness, "fixture goal that finishes");
		process.env.PI_DELEGATE_FAKE = "nap";
		// Two live writers in one checkout: this case is about the wait mode, so it
		// accepts the shared tree explicitly.
		const later = await startRun(harness, "fixture goal that naps", { allowSharedWrite: true });
		await waitFor(() => napPids(later).length > 0, { label: "the napping child to start" });

		const result = await harness.callTool("delegate_status", { runIds: [soon, later], mode: "any", waitMs: 20_000 });
		assert.equal(result.structuredContent.settled, true);
		assert.equal(result.structuredContent.timedOutWaiting, false, "any returns as soon as one settles");
		assert.deepEqual(result.structuredContent.outcomes.map((outcome) => outcome.runId), [soon]);
		assert.deepEqual(result.structuredContent.stillRunning.map((outcome) => outcome.runId), [later]);
		await harness.callTool("delegate_cancel", { runIds: later, graceMs: 0 });
	} finally {
		harness.dispose();
	}
});

test("delegate_status expiry reports the deadline and cancels nothing", { timeout: 90_000 }, async (t) => {
	const harness = await createHarness(t);
	try {
		process.env.PI_DELEGATE_FAKE = "nap";
		const runId = await startRun(harness, "fixture nap goal");
		await waitFor(() => napPids(runId).length > 0, { label: "the child's grandchild to start" });

		const result = await harness.callTool("delegate_status", { runIds: runId, waitMs: 300 });
		assert.equal(result.structuredContent.settled, false);
		assert.equal(result.structuredContent.timedOutWaiting, true);
		assert.match(result.structuredContent.note, /nothing was cancelled/);
		assert.equal(napPids(runId).length, 1, "the child is still running after the wait expired");
		await harness.callTool("delegate_cancel", { runIds: runId, graceMs: 0 });
	} finally {
		harness.dispose();
	}
});

test("delegate_status reports ids it does not know", { timeout: 90_000 }, async (t) => {
	const harness = await createHarness(t);
	try {
		const result = await harness.callTool("delegate_status", { runIds: "dl_nosuchrun", waitMs: 0 });
		assert.deepEqual(result.structuredContent.unknown, ["dl_nosuchrun"]);
		assert.equal(result.structuredContent.outcomes.length, 0);
		const text = result.content.map((block) => block.text ?? "").join("\n");
		assert.match(text, /Unknown runs: dl_nosuchrun/);
	} finally {
		harness.dispose();
	}
});

test("delegate_cancel stops a run and verifies the tree", { timeout: 90_000 }, async (t) => {
	const harness = await createHarness(t);
	try {
		process.env.PI_DELEGATE_FAKE = "nap";
		const runId = await startRun(harness, "fixture nap goal", { maxTurns: 4 });
		await waitFor(() => napPids(runId).length > 0, { label: "the child's grandchild to start" });
		const cancelled = await harness.callTool("delegate_cancel", { runIds: runId, graceMs: 0 });
		assert.equal(cancelled.structuredContent.containment, "gone", "the fence proved absence");
		assert.equal(cancelled.structuredContent.outcomes[0].status, "aborted");
		assert.deepEqual(napPids(runId), [], "no grandchild survived");
	} finally {
		harness.dispose();
	}
});

test("delegate_cancel all stops every live run", { timeout: 90_000 }, async (t) => {
	const harness = await createHarness(t);
	try {
		process.env.PI_DELEGATE_FAKE = "nap";
		const first = await startRun(harness, "fixture nap goal one");
		const second = await startRun(harness, "fixture nap goal two", { allowSharedWrite: true });
		await waitFor(() => napPids(first).length > 0 && napPids(second).length > 0, { label: "both children" });

		const cancelled = await harness.callTool("delegate_cancel", { runIds: "all", graceMs: 0 });
		assert.equal(cancelled.structuredContent.containment, "gone");
		assert.deepEqual(
			cancelled.structuredContent.outcomes.map((outcome) => outcome.status),
			["aborted", "aborted"],
		);
	} finally {
		harness.dispose();
	}
});

test("delegate_cancel reports an unknown id instead of guessing", { timeout: 90_000 }, async (t) => {
	const harness = await createHarness(t);
	try {
		const result = await harness.callTool("delegate_cancel", { runIds: "dl_nosuchrun" });
		assert.deepEqual(result.structuredContent.unknown, ["dl_nosuchrun"]);
		assert.equal(result.structuredContent.outcomes.length, 0);
		assert.match(String(result.structuredContent.note), /Unknown runs were ignored/);
	} finally {
		harness.dispose();
	}
});

test("/reload hands live runs to the new activation", { timeout: 90_000 }, async (t) => {
	const harness = await createHarness(t);
	try {
		process.env.PI_DELEGATE_FAKE = "nap";
		const runId = await startRun(harness, "fixture nap goal", { maxTurns: 4 });
		await harness.session.reload();
		harness.refresh();
		assert.deepEqual(
			harness.toolNames().filter((name) => name.startsWith("delegate_")).sort(),
			["delegate_cancel", "delegate_send", "delegate_start", "delegate_status"],
		);
		const snapshot = await harness.callTool("delegate_status", { runIds: runId, waitMs: 0 });
		assert.equal(snapshot.structuredContent.stillRunning.length, 1, "the run survived the reload");
		const cancelled = await harness.callTool("delegate_cancel", { runIds: runId, graceMs: 0 });
		assert.equal(cancelled.structuredContent.outcomes[0].status, "aborted");
	} finally {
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
