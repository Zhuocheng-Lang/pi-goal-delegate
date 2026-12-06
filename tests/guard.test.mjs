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
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import delegateExtension from "../src/index.ts";
import { resetRegistries } from "../src/registry.ts";
import { readMetaFile, readOutcomeFile, readSpecFile } from "../src/run.ts";
import { isRunId, runPaths } from "../src/spawn.ts";
import { delegateEnv, writeWorkspaceRun } from "./support.mjs";

/**
 * A Pi API stub: records what the extension registers, touches nothing.
 *
 * @returns {any} an ExtensionAPI with only the members this extension calls
 */
function stubPi() {
	const seen = { tools: [], commands: [], handlers: [], hookFns: new Map() };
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
		setActiveTools: () => {},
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

test("guard: an explicit depth budget permits only an attenuated nested layer", async (t) => {
	const home = delegateEnv(t, { name: "guard-nested" });
	t.after(() => resetRegistries());
	const specPath = home + "/nested-spec.json";
	writeFileSync(specPath, JSON.stringify({
		version: 1,
		runId: "dl_nested_0001",
		goal: "parent delegation",
		maxTurns: 10,
		timeoutMinutes: 5,
		deadline: Date.now() + 60_000,
		resultPath: home + "/result.json",
		inboxPath: home + "/inbox.jsonl",
		modelSource: "default",
		thinking: "off",
		cwd: tmpdir(),
		scope: "session",
		sessionId: "nested-parent",
		maxCostUsd: 1,
		depth: 0,
		maxDepth: 1,
		createdAt: Date.now(),
	}));
	process.env.PI_DELEGATE_SPEC = specPath;
	const pi = stubPi();
	delegateExtension(pi);
	assert.equal(pi.seen.tools.length, 4, "a child below maxDepth may decompose its goal");
	const start = pi.seen.tools.find((tool) => tool.name === "delegate_start");
	await assert.rejects(
		() => start.execute("call-depth", { goal: "too deep", maxDepth: 2 }, undefined, undefined, stubContext()),
		/maxDepth.*at most 1/i,
	);
	await assert.rejects(
		() => start.execute("call-cost", { goal: "uncapped child", maxCostUsd: 0 }, undefined, undefined, stubContext()),
		/maxCostUsd.*at most 1/i,
	);
});

/**
 * A spec that lets an activation register a nested delegation layer: depth 0
 * with one level left, which is what a delegated child of a real run receives.
 */
function nestedSpecPath(home, name) {
	const path = join(home, name + ".json");
	writeFileSync(path, JSON.stringify({
		version: 1,
		runId: "dl_parent_0001",
		goal: "parent delegation",
		maxTurns: 10,
		timeoutMinutes: 5,
		deadline: Date.now() + 60_000,
		resultPath: join(home, "result.json"),
		inboxPath: join(home, "inbox.jsonl"),
		modelSource: "default",
		thinking: "off",
		cwd: tmpdir(),
		scope: "session",
		sessionId: "nested-parent",
		maxCostUsd: 1,
		depth: 0,
		maxDepth: 1,
		createdAt: Date.now(),
	}));
	return path;
}

test("guard: a nested child neither adopts nor prunes the parent's records", async (t) => {
	const home = delegateEnv(t, { name: "guard-nested-records" });
	t.after(() => resetRegistries());
	const sessionCwd = tmpdir();

	// A workspace verdict that reached disk while no Pi was watching. Reporting it
	// is the job of the session that owns the directory, and a child that consumed
	// it would leave the real session waiting for a message that already arrived
	// somewhere it will never be read.
	const verdictRun = "dl_verdict_0001";
	const verdict = writeWorkspaceRun({ runId: verdictRun, cwd: sessionCwd, sessionCwd });
	writeFileSync(
		join(verdict.dir, "outcome.json"),
		JSON.stringify({ version: 1, runId: verdictRun, status: "complete", summary: "done in the background" }),
	);

	// A sealed, already-reported record past the retention window: nothing left to
	// surface, so any session that owns the directory reclaims it.
	const staleRun = "dl_stale_00001";
	const stale = writeWorkspaceRun({ runId: staleRun, cwd: sessionCwd, sessionCwd, exit: {} });
	writeFileSync(
		join(stale.dir, "outcome.json"),
		JSON.stringify({ version: 1, runId: staleRun, status: "complete", summary: "reported long ago" }),
	);
	const staleMeta = JSON.parse(readFileSync(stale.meta, "utf8"));
	writeFileSync(
		stale.meta,
		JSON.stringify({ ...staleMeta, surfaced: true, startedAt: Date.now() - 30 * 86_400_000 }),
	);

	process.env.PI_DELEGATE_SPEC = nestedSpecPath(home, "nested-records");
	const child = stubPi();
	delegateExtension(child);
	for (const handler of child.seen.hookFns.get("session_start") ?? []) {
		await handler({ type: "session_start", reason: "startup" }, stubContext());
	}
	assert.equal(
		JSON.parse(readFileSync(verdict.meta, "utf8")).surfaced,
		undefined,
		"a child does not mark the parent's verdict as reported",
	);
	assert.equal(existsSync(join(verdict.dir, "owner.lock")), false, "and takes no ownership claim on it");
	assert.equal(existsSync(stale.dir), true, "and reclaims no record it does not own");

	// Control: the same two records, activated by a top-level session.
	resetRegistries();
	delete process.env.PI_DELEGATE_SPEC;
	const parent = stubPi();
	delegateExtension(parent);
	for (const handler of parent.seen.hookFns.get("session_start") ?? []) {
		await handler({ type: "session_start", reason: "startup" }, stubContext());
	}
	assert.equal(JSON.parse(readFileSync(verdict.meta, "utf8")).surfaced, true, "the owning session reports it");
	assert.equal(existsSync(stale.dir), false, "and reclaims the stale record");
});

test("guard: a parent registers the four tools, the command, and its hooks", async (t) => {
	delegateEnv(t, { name: "guard-parent" });
	t.after(() => resetRegistries());
	const pi = stubPi();
	delegateExtension(pi);
	assert.deepEqual(pi.seen.tools.map((tool) => tool.name).sort(), [
		"delegate_cancel",
		"delegate_send",
		"delegate_start",
		"delegate_status",
	]);
	assert.deepEqual(pi.seen.commands, ["delegate"]);
	// Two shutdown hooks on purpose: the command clears the footer, the extension
	// reaps the session's children. The provider-request observer is the exact
	// mode's capture: it records the payload and changes nothing.
	assert.deepEqual(pi.seen.handlers.sort(), [
		"before_provider_request",
		"session_shutdown",
		"session_shutdown",
		"session_start",
		"session_start",
	]);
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

test("guard: delegate_start refuses a result schema no value could satisfy", async (t) => {
	delegateEnv(t, { name: "guard-schema" });
	t.after(() => resetRegistries());
	const pi = stubPi();
	delegateExtension(pi);
	const start = pi.seen.tools.find((tool) => tool.name === "delegate_start");
	const ctx = stubContext();
	// TypeBox fails closed on an unresolved $ref: every result would be invalid,
	// so the child could never complete and no retry could fix it. Refuse the
	// contract while the caller can still change it.
	await assert.rejects(
		() =>
			start.execute(
				"call-schema",
				{ goal: "a goal", resultSchema: { type: "object", properties: { a: { $ref: "#/$defs/missing" } } } },
				undefined,
				undefined,
				ctx,
			),
		/unresolved \$ref/,
	);
});

test("guard: delegate_start declares the same bounds the command enforces", async (t) => {
	delegateEnv(t, { name: "guard-bounds" });
	t.after(() => resetRegistries());
	const pi = stubPi();
	delegateExtension(pi);
	const start = pi.seen.tools.find((tool) => tool.name === "delegate_start");
	const status = pi.seen.tools.find((tool) => tool.name === "delegate_status");
	const properties = start.parameters.properties;
	const options = properties.options.properties;
	assert.equal(options.maxTurns.maximum, 500);
	assert.equal(options.maxTurns.minimum, 1);
	assert.equal(options.timeoutMinutes.maximum, 240);
	assert.equal(status.parameters.properties.waitMs.maximum, 240 * 60_000);
	assert.equal(properties.wait.type, "boolean");
	assert.equal(options.maxDepth.minimum, 0);
	assert.equal(options.maxDepth.maximum, 3);
	assert.equal(properties.goal.type, "string");
	assert.equal(properties.inlineSettleMs, undefined, "the second wait knob is gone");
});
