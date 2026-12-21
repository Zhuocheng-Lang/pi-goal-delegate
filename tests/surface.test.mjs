/**
 * The model-facing surface, and the two waiting modes behind it.
 *
 * A delegation is decided in the second before the first call, so the surface is
 * the product: four tools, one required argument, and a default that returns a
 * verified outcome instead of a handle the caller has to chase. These tests pin
 * the surface itself (arity, declared budget, option hoisting) and each way a
 * call can end: inline settle, live handle, aborted wait, and the pi-goal
 * interaction that turns a bare turn end into a continuation loop.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { emptyProgress } from "../src/contract.ts";
import delegateExtension from "../src/index.ts";
import { currentRegistry, resetRegistries } from "../src/registry.ts";
import { runPaths } from "../src/spawn.ts";
import { delegateEnv, napPids, reapTagged, waitFor } from "./support.mjs";

/**
 * The declaration budget for all four tools, in characters of description,
 * prompt snippet, guidelines, parameter schema and declared output schema.
 *
 * The five-tool surface this replaced measured 20,257 on the same metric. A
 * budget that only ratchets down is the point: a new parameter has to earn its
 * place against this number.
 */
/**
 * The budget moved from 8,500 to 9,200 when the surface gained the gates that
 * keep a shared checkout honest: an idempotency key, a base ref, an index
 * promise, an expected-change promise, verify-as-JSON, and the opt-out from the
 * one-writer rule. They are six optional inputs on a bag the model already
 * knows, and each one replaces a failure that used to be silent.
 */
const DECLARATION_BUDGET = 9200;

/** Longer than the registry's 150ms coalescing window. */
const QUIET_MS = 400;
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/** The option bag `delegate_start` accepts, in declaration order. */
const OPTION_KEYS = [
	"allowSharedWrite",
	"baseRef",
	"context",
	"cwd",
	"expectChanges",
	"isolated",
	"maxCostUsd",
	"maxDepth",
	"maxTurns",
	"model",
	"preserveIndex",
	"request",
	"resultSchema",
	"resumeFrom",
	"scope",
	"thinking",
	"timeoutMinutes",
	"tools",
	"verifyJson",
];

/**
 * A Pi API stub: records what the extension registers, and every delivered message.
 *
 * @returns {any} an ExtensionAPI with only the members this extension calls
 */
function stubPi() {
	const seen = { tools: [], commands: [], handlers: [], hookFns: new Map(), messages: [] };
	return {
		seen,
		registerTool(tool) {
			seen.tools.push(tool);
		},
		registerCommand(name) {
			seen.commands.push(name);
		},
		on(name, handler) {
			seen.handlers.push(name);
			seen.hookFns.set(name, [...(seen.hookFns.get(name) ?? []), handler]);
		},
		getThinkingLevel: () => "off",
		getActiveTools: () => ["codemode"],
		setActiveTools() {},
		sendMessage(message) {
			seen.messages.push(message);
		},
	};
}

/**
 * The context a tool handler receives, with just what the extension reads.
 *
 * @returns {any} the subset of ExtensionContext this extension reads
 */
function stubContext(sessionId = "surface-session") {
	return {
		cwd: tmpdir(),
		model: undefined,
		sessionManager: { getSessionId: () => sessionId },
		ui: { setStatus: () => {}, setWidget: () => {}, notify: () => {} },
	};
}

/**
 * A context carrying an active pi-goal contract, as pi-goal writes it.
 *
 * @returns {any} the same stub with a session branch that has a live goal
 */
function goalContext(goalId, sessionId = "surface-goal-session") {
	return {
		...stubContext(sessionId),
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => [{ type: "custom", customType: "goal-state", data: { goal: { id: goalId, status: "active" } } }],
		},
	};
}

/** Register the extension and hand back the tools by name. */
function surface(t) {
	const pi = stubPi();
	delegateExtension(pi);
	t.after(() => resetRegistries());
	const tools = new Map(pi.seen.tools.map((tool) => [tool.name, tool]));
	const tool = (name) => {
		const found = tools.get(name);
		assert.ok(found, "tool is registered: " + name);
		return found;
	};
	return { pi, tool };
}

/** The characters one tool declaration costs the model. */
function declarationSize(tool) {
	return (
		tool.name.length +
		(tool.description?.length ?? 0) +
		(tool.promptSnippet?.length ?? 0) +
		(tool.promptGuidelines ?? []).join("").length +
		JSON.stringify(tool.parameters).length +
		JSON.stringify(tool.outputSchema ?? {}).length
	);
}

/** The text a tool returned, joined. */
function textOf(result) {
	return result.content.map((block) => block.text ?? "").join("\n");
}

test("surface: four tools and one command cover the whole lifecycle", async (t) => {
	delegateEnv(t, { name: "surface-tools" });
	const { pi } = surface(t);
	assert.deepEqual(pi.seen.tools.map((tool) => tool.name).sort(), [
		"delegate_cancel",
		"delegate_send",
		"delegate_start",
		"delegate_status",
	]);
	assert.deepEqual(pi.seen.commands, ["delegate"]);
	assert.equal(pi.seen.tools.some((tool) => tool.name === "delegate_list"), false, "listing folded into status");
	assert.equal(pi.seen.tools.some((tool) => tool.name === "delegate_await"), false, "awaiting folded into status");
});

test("surface: delegate_start has one required argument and a bounded option bag", async (t) => {
	delegateEnv(t, { name: "surface-arity" });
	const { tool } = surface(t);
	const start = tool("delegate_start");
	assert.deepEqual(start.parameters.required, ["goal"]);
	assert.deepEqual(Object.keys(start.parameters.properties).sort(), [
		"context",
		"doneWhen",
		"fork",
		"goal",
		"options",
		"verify",
		"wait",
		"worktree",
	]);
	assert.deepEqual(Object.keys(start.parameters.properties.options.properties).sort(), OPTION_KEYS);
	assert.equal(start.parameters.properties.wait.type, "boolean", "wait is the only mode switch");
	assert.equal(start.parameters.properties.inlineSettleMs, undefined, "the second wait knob is gone");
	const options = start.parameters.properties.options.properties;
	assert.equal(options.maxTurns.maximum, 500);
	assert.equal(options.maxTurns.minimum, 1);
	assert.equal(options.timeoutMinutes.maximum, 240);
	assert.equal(options.maxDepth.minimum, 0);
	assert.equal(options.maxDepth.maximum, 3);
});

test("surface: delegate_status carries both the listing and the wait", async (t) => {
	delegateEnv(t, { name: "surface-status" });
	const { tool } = surface(t);
	const status = tool("delegate_status");
	const properties = status.parameters.properties;
	assert.deepEqual(Object.keys(properties), ["runIds", "mode", "waitMs"]);
	assert.equal(properties.waitMs.maximum, 240 * 60_000, "the wait ceiling is the delegation ceiling");
	assert.equal(properties.waitMs.minimum, 0);
	assert.equal(status.parameters.required, undefined, "every status argument is optional");
	assert.match(JSON.stringify(properties.runIds), /"string"/, "runIds accepts a single run id");
});

test("surface: the declared budget stays lean", async (t) => {
	delegateEnv(t, { name: "surface-budget" });
	const { pi } = surface(t);
	const sizes = pi.seen.tools.map((tool) => [tool.name, declarationSize(tool)]);
	const total = sizes.reduce((sum, entry) => sum + entry[1], 0);
	assert.ok(
		total <= DECLARATION_BUDGET,
		"the four declarations cost " + total + " characters, budget " + DECLARATION_BUDGET + ": " + JSON.stringify(sizes),
	);
	// Every tool answers one question. A declaration that costs more than the
	// start call is a declaration the caller has to study before using it.
	for (const [name, size] of sizes) {
		assert.ok(size <= 4000, name + " costs " + size + " characters");
	}
});

test("surface: a known option written at the top level is lifted into options", async (t) => {
	delegateEnv(t, { name: "surface-hoist" });
	const { tool } = surface(t);
	const start = tool("delegate_start");
	const prepared = start.prepareArguments({
		goal: "a goal",
		maxTurns: 7,
		timeoutMinutes: 5,
		model: "faux/faux-1",
		thinking: "low",
		worktree: false,
		options: { maxDepth: 1 },
	});
	assert.deepEqual(prepared.options, {
		maxDepth: 1,
		maxTurns: 7,
		thinking: "low",
		timeoutMinutes: 5,
		model: "faux/faux-1",
	});
	assert.equal(prepared.maxTurns, undefined, "the lifted key does not stay at the top level");
	assert.equal(prepared.goal, "a goal");
	assert.equal(prepared.worktree, false, "a real top-level parameter is left alone");

	// The declared location wins on a conflict, so one run has one answer.
	const explicit = start.prepareArguments({ goal: "g", maxTurns: 3, options: { maxTurns: 9 } });
	assert.equal(explicit.options.maxTurns, 9);

	// A prepared argument list is a new object: the caller's is untouched.
	const original = { goal: "g", maxTurns: 4 };
	start.prepareArguments(original);
	assert.equal(original.maxTurns, 4);
	assert.equal(original.options, undefined);

	// Nothing to lift returns the input unchanged, which is the common case.
	const plain = { goal: "g", options: { maxTurns: 2 } };
	assert.equal(start.prepareArguments(plain), plain);
});

test("surface: the default start waits for the outcome instead of returning a handle", async (t) => {
	delegateEnv(t, { name: "surface-inline" });
	const { tool } = surface(t);
	const started = await tool("delegate_start").execute("call", { goal: "settle inline" }, undefined, undefined, stubContext());
	assert.equal(started.structuredContent.status, "complete");
	assert.equal(started.structuredContent.settledInline, true);
	assert.equal(started.isError, false);
	assert.match(textOf(started), /delegate complete/);
	assert.match(textOf(started), /Verified|Not verified/);
});

test("surface: wait false returns a live handle and the settle becomes a message", async (t) => {
	delegateEnv(t, { name: "surface-background" });
	const { pi, tool } = surface(t);
	const start = tool("delegate_start");
	const cancel = tool("delegate_cancel");
	const started = await start.execute("call", { goal: "background goal", wait: false }, undefined, undefined, stubContext());
	assert.equal(started.structuredContent.status, "running", "a handle comes back before the goal is done");
	assert.equal(started.structuredContent.settledInline, false);
	assert.match(textOf(started), /delegate-completion/, "the caller is told how the settle arrives");

	await waitFor(() => pi.seen.messages.length > 0, { label: "the delegate-completion message" });
	assert.equal(pi.seen.messages[0].customType, "delegate-completion");
	assert.match(JSON.stringify(pi.seen.messages[0].content), /complete/);

	const stopped = await cancel.execute("call", { runIds: started.structuredContent.runId, graceMs: 0 }, undefined, undefined, stubContext());
	assert.equal(stopped.structuredContent.outcomes[0].status, "complete", "a settled run is reported as it ended");
});

test("surface: an aborted inline wait leaves the child running", async (t) => {
	delegateEnv(t, { name: "surface-abort", fake: "nap" });
	const { tool } = surface(t);
	const start = tool("delegate_start");
	const cancel = tool("delegate_cancel");
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 120);
	const started = await start.execute("call", { goal: "nap under the default wait" }, controller.signal, undefined, stubContext());
	assert.equal(started.structuredContent.settledInline, false, "the wait ended, not the run");
	assert.equal(started.structuredContent.status, "running");
	const runId = started.structuredContent.runId;
	// Admission is snapshot-gated now: the workspace is measured before the child
	// starts, so the grandchild appears a moment after the wait ends. The
	// assertion is that the run was left alive, not that the process was up
	// within a fixed 120 ms, and a fixed window on a loaded runner tested the
	// runner. The reaper turns a later failure into a failure instead of a
	// six-hundred-second grandchild holding the test file open.
	reapTagged(t, runId);
	await waitFor(() => napPids(runId).length === 1, { label: "the grandchild to start after the wait ended" });
	assert.equal(napPids(runId).length, 1, "the grandchild survived the aborted wait");

	const stopped = await cancel.execute("call", { runIds: runId, graceMs: 0 }, undefined, undefined, stubContext());
	assert.equal(stopped.structuredContent.outcomes[0].status, "aborted");
});

test("surface: a live handle under Goal mode names the goal_wait call that pauses it", async (t) => {
	delegateEnv(t, { name: "surface-goal", fake: "nap" });
	const { tool } = surface(t);
	const start = tool("delegate_start");
	const cancel = tool("delegate_cancel");
	const ctx = goalContext("goal-abc-123");
	const started = await start.execute("call", { goal: "background goal", wait: false }, undefined, undefined, ctx);
	const text = textOf(started);
	assert.match(text, /goal-abc-123/, "the exact goal id");
	assert.match(text, /goal_wait/, "the call that pauses Goal mode");
	assert.doesNotMatch(text, /end the turn so its delegate-completion/i, "bare turn ends are not offered under Goal mode");
	await cancel.execute("call", { runIds: started.structuredContent.runId, graceMs: 0 }, undefined, undefined, ctx);
});

test("surface: an inline settle under Goal mode needs no goal_wait at all", async (t) => {
	delegateEnv(t, { name: "surface-goal-inline" });
	const { tool } = surface(t);
	const started = await tool("delegate_start").execute("call", { goal: "settle inline" }, undefined, undefined, goalContext("goal-inline-1"));
	assert.equal(started.structuredContent.status, "complete");
	assert.doesNotMatch(textOf(started), /goal_wait/, "nothing has to be paused when the child is already done");
});

test("surface: progress cannot read a handle that start() has not returned yet", async (t) => {
	delegateEnv(t, { name: "surface-tdz" });
	const { tool } = surface(t);
	const start = tool("delegate_start");
	// A registry is created by the first call that needs one.
	await tool("delegate_status").execute("call", {}, undefined, undefined, stubContext());
	const registry = currentRegistry();
	assert.ok(registry, "the session registry exists");

	const realStart = registry.start.bind(registry);
	const updates = [];
	registry.start = async (options) => {
		// The real watch() can report progress before `await start()` assigns its
		// local, so the callback has to work with nothing assigned yet.
		options.onProgress?.({ ...emptyProgress(), turns: 1, lastText: "first turn" }, "running", "dl_probe_0001");
		throw new Error("probe");
	};
	try {
		await assert.rejects(
			() => start.execute("call", { goal: "go" }, undefined, (update) => updates.push(update), stubContext()),
			/probe/,
			"a callback that reads the unassigned handle would fail with a temporal-dead-zone error instead",
		);
		assert.equal(updates.length, 1, "the progress update reached the caller");
		assert.equal(updates[0].details.runId, "dl_probe_0001", "the run id comes from the callback, not from the handle");
	} finally {
		registry.start = realStart;
	}
});

test("surface: delegate_status with no runIds lists and claims nothing", async (t) => {
	delegateEnv(t, { name: "surface-list" });
	const { pi, tool } = surface(t);
	const started = await tool("delegate_start").execute("call", { goal: "list me", wait: false }, undefined, undefined, stubContext());
	const runId = started.structuredContent.runId;

	const listed = await tool("delegate_status").execute("call", {}, undefined, undefined, stubContext());
	assert.equal(listed.structuredContent.total, 1);
	assert.match(textOf(listed), new RegExp(runId));
	await waitFor(() => pi.seen.messages.length === 1, { label: "the completion message the listing did not claim" });
	assert.equal(pi.seen.messages.length, 1, "a listing claims nothing, so the settle is still delivered");
});

test("surface: delegate_status waits for a named run and claims its settle", async (t) => {
	delegateEnv(t, { name: "surface-wait" });
	const { pi, tool } = surface(t);
	const started = await tool("delegate_start").execute("call", { goal: "wait for me", wait: false }, undefined, undefined, stubContext());
	const runId = started.structuredContent.runId;

	const waited = await tool("delegate_status").execute("call", { runIds: runId, waitMs: 20_000 }, undefined, undefined, stubContext());
	assert.equal(waited.structuredContent.settled, true);
	assert.equal(waited.structuredContent.timedOutWaiting, false);
	assert.equal(waited.structuredContent.outcomes[0].runId, runId);
	assert.equal(waited.structuredContent.outcomes[0].status, "complete");
	await sleep(QUIET_MS);
	assert.equal(pi.seen.messages.length, 0, "the awaiting call reported it, so nothing is announced twice");
});

test('surface: delegate_status "all" with nothing live says so', async (t) => {
	delegateEnv(t, { name: "surface-all-empty" });
	const { tool } = surface(t);
	const waited = await tool("delegate_status").execute("call", { runIds: "all", waitMs: 5000 }, undefined, undefined, stubContext());
	assert.equal(waited.structuredContent.settled, false);
	assert.match(textOf(waited), /No live delegations to wait for/);
});

test("surface: delegate_status reports an id it does not know", async (t) => {
	delegateEnv(t, { name: "surface-unknown" });
	const { tool } = surface(t);
	const waited = await tool("delegate_status").execute("call", { runIds: "dl_nosuchrun", waitMs: 0 }, undefined, undefined, stubContext());
	assert.deepEqual(waited.structuredContent.unknown, ["dl_nosuchrun"]);
	assert.match(textOf(waited), /Unknown runs: dl_nosuchrun/);
});

test("surface: a fan-out settles every child in the one call that started them", async (t) => {
	delegateEnv(t, { name: "surface-fanout" });
	const { tool } = surface(t);
	const start = tool("delegate_start");
	// Three writers in one checkout are refused, which is the point of the guard:
	// they would interleave their edits. The fan-out is admitted once each run
	// takes its own checkout, or once the caller accepts the collision.
	const shared = await Promise.allSettled(
		["alpha", "bravo", "charlie"].map((goal) => start.execute("call", { goal }, undefined, undefined, stubContext())),
	);
	const refusals = shared.filter((entry) => entry.status === "rejected");
	assert.equal(refusals.length, 2, "only the first shared-tree writer is admitted");
	assert.match(String(refusals[0].reason), /Shared tree already being written/);

	const goals = ["alpha", "bravo", "charlie"].map((name) => ({ goal: name, options: { allowSharedWrite: true } }));
	const startedAt = Date.now();
	const outcomes = await Promise.all(goals.map((goal) => start.execute("call", goal, undefined, undefined, stubContext())));
	const results = outcomes.map((outcome) => outcome.structuredContent);
	assert.deepEqual(results.map((outcome) => outcome.status), ["complete", "complete", "complete"]);
	assert.equal(new Set(results.map((outcome) => outcome.runId)).size, 3, "three distinct runs");
	assert.ok(results.every((outcome) => outcome.settledInline === true));
	assert.ok(Date.now() - startedAt < 60_000, "the children ran concurrently, not one after another");
});

test("surface: a run state change reaches the shared event bus", async (t) => {
	delegateEnv(t, { name: "surface-activity", fake: "complete" });
	const pi = stubPi();
	const events = [];
	pi.events = { emit: (channel, data) => events.push({ channel, data }), on: () => () => undefined };
	delegateExtension(pi);
	const start = pi.seen.tools.find((tool) => tool.name === "delegate_start");
	await start.execute("call", { goal: "a run that reports activity", options: { maxTurns: 4 } }, undefined, undefined, stubContext());
	await pi.seen.hookFns.get("session_shutdown").at(-1)({ type: "session_shutdown", reason: "quit" }, stubContext());
	const activity = events.filter((entry) => entry.channel === "delegate:activity");
	assert.ok(activity.length >= 2, "a start and a settle are both published");
	const snapshot = activity[0].data;
	assert.equal(snapshot.sessionId, "surface-session");
	assert.equal(typeof snapshot.busy, "boolean");
	assert.equal(typeof snapshot.live, "number");
	assert.equal(typeof snapshot.costUsd, "number");
	assert.equal(activity.at(-1).data.busy, false, "the shutdown snapshot clears busy");
	assert.ok(activity.at(-1).data.costUsd > 0, "and carries the session's cumulative spend");
});

test("surface: the skill names the tools the extension declares", async (t) => {
	delegateEnv(t, { name: "surface-skill" });
	surface(t);
	const skill = readFileSync(join(import.meta.dirname, "..", "skills", "delegate", "SKILL.md"), "utf8");
	for (const name of ["delegate_start", "delegate_status", "delegate_send", "delegate_cancel"]) {
		assert.ok(skill.includes(name), "the skill names " + name);
	}
	assert.equal(skill.includes("delegate_list"), false, "the skill does not name a tool that no longer exists");
	assert.equal(skill.includes("delegate_await"), false, "nor the await tool that folded into status");
	assert.equal(skill.includes("inlineSettleMs"), false, "nor the second wait knob");
	assert.match(skill, /wait: false/, "the skill documents the background mode");
});


test("surface: thinking reaches the child and the budget is unlimited by default", async (t) => {
	delegateEnv(t, { name: "surface-thinking" });
	const { tool } = surface(t);
	const started = await tool("delegate_start").execute(
		"call",
		{ goal: "think harder", options: { thinking: "high" } },
		undefined,
		undefined,
		stubContext(),
	);
	assert.equal(started.structuredContent.status, "complete");
	const spec = JSON.parse(readFileSync(runPaths(started.structuredContent.runId).spec, "utf8"));
	assert.equal(spec.thinking, "high");
	assert.equal(started.structuredContent.thinking, "high", "the outcome reports the level that ran");
	const at = spec.child.args.indexOf("--thinking");
	assert.ok(at >= 0, "the child receives --thinking");
	assert.equal(spec.child.args[at + 1], "high");
	assert.equal(spec.maxTurns, 0, "turns are unlimited by default");
	assert.equal(spec.timeoutMinutes, 0, "active time is unlimited by default");
	assert.equal(spec.deadline, 0, "an unlimited run carries no deadline");
});

test("surface: an invalid thinking level is refused before anything starts", async (t) => {
	delegateEnv(t, { name: "surface-thinking-invalid" });
	const { tool } = surface(t);
	await assert.rejects(
		() => tool("delegate_start").execute("call", { goal: "bad thinking", options: { thinking: "extreme" } }, undefined, undefined, stubContext()),
		/thinking must be one of/,
	);
});

test("surface: exact context refuses an explicit thinking level", async (t) => {
	delegateEnv(t, { name: "surface-thinking-exact" });
	const { tool } = surface(t);
	await assert.rejects(
		() =>
			tool("delegate_start").execute(
				"call",
				{ goal: "exact thinking", options: { context: "exact", thinking: "high" } },
				undefined,
				undefined,
				stubContext(),
			),
		/explicit thinking level/,
	);
});


test("surface: model accepts Pi's provider/model:thinking shorthand as the thinking level", async (t) => {
	delegateEnv(t, { name: "surface-model-thinking" });
	const { tool } = surface(t);
	const started = await tool("delegate_start").execute(
		"call",
		{ goal: "think via model", options: { model: "faux/faux-1:high" } },
		undefined,
		undefined,
		stubContext(),
	);
	assert.equal(started.structuredContent.status, "complete");
	const spec = JSON.parse(readFileSync(runPaths(started.structuredContent.runId).spec, "utf8"));
	assert.equal(spec.model, "faux/faux-1", "the base model is what reaches the child and worker check");
	assert.equal(spec.thinking, "high", "the suffix sets the child's thinking level");
	assert.equal(started.structuredContent.model, "faux/faux-1");
	assert.equal(started.structuredContent.thinking, "high");
	const modelAt = spec.child.args.indexOf("--model");
	const thinkingAt = spec.child.args.indexOf("--thinking");
	assert.equal(spec.child.args[modelAt + 1], "faux/faux-1");
	assert.equal(spec.child.args[thinkingAt + 1], "high");

	const explicit = await tool("delegate_start").execute(
		"call",
		{ goal: "explicit wins", options: { model: "faux/faux-1:high", thinking: "low" } },
		undefined,
		undefined,
		stubContext(),
	);
	const explicitSpec = JSON.parse(readFileSync(runPaths(explicit.structuredContent.runId).spec, "utf8"));
	assert.equal(explicitSpec.model, "faux/faux-1");
	assert.equal(explicitSpec.thinking, "low", "an explicit thinking level takes precedence over the model suffix");
});
