/**
 * Registration guards.
 *
 * The child Pi process discovers this same extension through normal extension
 * discovery, so the only thing standing between a delegated child and infinite
 * delegation is the spec it was started with. That guard, and the parameter
 * validation that runs before any process is spawned, are cheap to check and
 * expensive to get wrong.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";

import delegateExtension from "../src/index.ts";
import { resetRegistries } from "../src/registry.ts";
import { readMetaFile, readOutcomeFile, readSpecFile } from "../src/run.ts";
import { isRunId, runPaths } from "../src/spawn.ts";
import { delegateEnv } from "./support.mjs";

/**
 * A Pi API stub: records what the extension registers, touches nothing.
 *
 * @returns {any} an ExtensionAPI with only the members this extension calls
 */
function stubPi() {
	const seen = { tools: [], commands: [], handlers: [] };
	return {
		seen,
		registerTool(tool) {
			seen.tools.push(tool);
		},
		registerCommand(name) {
			seen.commands.push(name);
		},
		on(name) {
			seen.handlers.push(name);
		},
		getThinkingLevel: () => "off",
		getActiveTools: () => ["codemode"],
		sendMessage: () => {},
	};
}

/** The context a tool handler receives, with just what the extension reads. */
function stubContext() {
	return {
		cwd: tmpdir(),
		model: undefined,
		sessionManager: { getSessionId: () => "guard-session" },
		ui: { setStatus: () => {}, setWidget: () => {}, notify: () => {} },
	};
}

test("guard: a run id that is not ours names no path", (t) => {
	delegateEnv(t, { name: "guard-runid" });
	assert.equal(isRunId("dl_abc123_def456"), true);
	for (const bad of ["", "dl_", "dl_abc", "../../etc", "dl_a/b_c", "dl_A-B_c", "..", "/etc/passwd"]) {
		assert.equal(isRunId(bad), false, bad);
	}
	assert.throws(() => runPaths("../../etc"), /Not a run id/);
	assert.throws(() => runPaths("dl_a/b_c"), /Not a run id/);
	assert.equal(readOutcomeFile("../../etc"), undefined, "no traversal reaches a record");
	assert.equal(readMetaFile("../x"), undefined);
	assert.equal(readSpecFile("dl_a/b_c"), undefined);
	assert.equal(readOutcomeFile("dl_abc123_def456"), undefined, "a well-formed id with no record is unknown, not an error");
});

test("guard: a delegated child registers no second delegation layer", async (t) => {
	delegateEnv(t, { name: "guard-child" });
	process.env.PI_DELEGATE_SPEC = "/tmp/does-not-matter.json";
	const pi = stubPi();
	delegateExtension(pi);
	assert.deepEqual(pi.seen.tools, [], "no delegate_* tools inside a child");
	assert.deepEqual(pi.seen.commands, [], "and no /delegate either");
	assert.deepEqual(pi.seen.handlers, [], "and no session hooks");
});

test("guard: a parent registers the five tools, the command, and its hooks", async (t) => {
	delegateEnv(t, { name: "guard-parent" });
	t.after(() => resetRegistries());
	const pi = stubPi();
	delegateExtension(pi);
	assert.deepEqual(pi.seen.tools.map((tool) => tool.name).sort(), [
		"delegate_await",
		"delegate_cancel",
		"delegate_list",
		"delegate_send",
		"delegate_start",
	]);
	assert.deepEqual(pi.seen.commands, ["delegate"]);
	// Two shutdown hooks on purpose: the command clears the footer, the extension
	// reaps the session's children.
	assert.deepEqual(pi.seen.handlers.sort(), ["session_shutdown", "session_shutdown", "session_start"]);
});

test("guard: delegate_start validates its arguments before spawning anything", async (t) => {
	delegateEnv(t, { name: "guard-params" });
	t.after(() => resetRegistries());
	const pi = stubPi();
	delegateExtension(pi);
	const start = pi.seen.tools.find((tool) => tool.name === "delegate_start");
	const ctx = stubContext();

	await assert.rejects(() => start.execute("call-1", { goal: "   " }, undefined, undefined, ctx), /non-empty goal/);
	await assert.rejects(
		() => start.execute("call-2", { goal: "a goal", scope: "universe" }, undefined, undefined, ctx),
		/scope must be session or workspace/,
	);
});

test("guard: delegate_start declares the same bounds the command enforces", async (t) => {
	delegateEnv(t, { name: "guard-bounds" });
	t.after(() => resetRegistries());
	const pi = stubPi();
	delegateExtension(pi);
	const start = pi.seen.tools.find((tool) => tool.name === "delegate_start");
	const properties = start.parameters.properties;
	assert.equal(properties.maxTurns.maximum, 500);
	assert.equal(properties.maxTurns.minimum, 1);
	assert.equal(properties.timeoutMinutes.maximum, 240);
	assert.equal(properties.inlineSettleMs.maximum, 10_000);
	assert.equal(properties.goal.type, "string");
});
