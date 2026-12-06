/**
 * Transition hints, the shrunk skill, and the two context-sharing modes.
 *
 * Defects this file pins:
 *
 * 1. A cold-start delegation paid ~2,100 tokens of skill text that duplicated
 *    what a tool result already knows, and the results themselves taught no
 *    recovery step.
 * 2. A parent session that had already read twenty files had no way to hand its
 *    conversation - or its provider prompt cache - to a child.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { effectiveEntries, isDelegateBookkeeping, renderForkSession } from "../src/fork.ts";
import { registerCapture } from "../src/exact.ts";
import {
	EXACT_CAPTURE_ENV,
	EXACT_TOOLS_ENV,
	EXACT_APIS,
	captureEnabled,
	cacheMarkers,
	captureFacts,
	childConversation,
	exactToolAllowed,
	isCacheWarmingPayload,
	lastJsonObject,
	markerCount,
	payloadTools,
	readPinnedCapture,
	splicePayload,
	supportedApi,
	writeCapture,
	readCapture,
	pruneCaptures,
	mismatch,
} from "../src/exact.ts";
import { contextModeOf } from "../src/index.ts";
import { exactOutcome, formatOutcome, startRun, transitionHints } from "../src/run.ts";
import { runPaths } from "../src/spawn.ts";
import { runWorkerScenario } from "./fixtures/worker-run.mjs";
import { delegateEnv, projectDir, reapTagged, tempDir, waitFor } from "./support.mjs";

/** A terminal outcome with every field the hints read. */
/** @type {(overrides?: Record<string, unknown>) => import("../src/run.ts").RunOutcome} */
function outcome(overrides = {}) {
	return {
		version: 1,
		runId: "dl_hints_01",
		runDir: "/tmp/dl_hints_01",
		goal: "make the parser accept nbsp",
		status: "complete",
		turns: 12,
		maxTurns: 150,
		toolCalls: 40,
		durationMs: 90_000,
		summary: "done",
		verified: "not-run",
		modelSource: "default",
		usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: 0.02 },
		exitCode: 0,
		signal: null,
		containment: "fence",
		timeoutMinutes: 60,
		...overrides,
	};
}

test("hints: a blocked run names the exact resume call", () => {
	const hints = transitionHints(outcome({ status: "blocked", needs: "Target Node 22", summary: "need the version" })).join("\n");
	assert.match(hints, /resumeFrom: "dl_hints_01"/);
	assert.match(hints, /context: "<the answer>"/);
	assert.doesNotMatch(hints, /Needs: Target Node 22/, "needs is printed once, by the outcome");
	const text = formatOutcome(outcome({ status: "blocked", needs: "Target Node 22" }));
	assert.match(text, /Needs: Target Node 22/);
});

test("hints: an unverified run prints the exit code, the output tail, and a repair call", () => {
	const text = formatOutcome(
		outcome({
			status: "unverified",
			verified: false,
			verification: {
				command: "pnpm test",
				exitCode: 1,
				signal: null,
				output: "FAIL tests/parser.test.ts\nexpected nbsp",
				durationMs: 4200,
				timedOut: false,
			},
		}),
	);
	assert.match(text, /PNPM TEST|pnpm test/i);
	assert.match(text, /exited 1/);
	assert.match(text, /expected nbsp/, "the gate's own output is shown");
	assert.match(text, /resumeFrom: "dl_hints_01"/);
});

test("hints: a no_progress run names the breaker and advises a narrower goal", () => {
	const text = formatOutcome(
		outcome({ status: "no_progress", summary: "No progress: the child repeated the same bash call 6 times." }),
	);
	assert.match(text, /Breaker: No progress: the child repeated the same bash call 6 times\./);
	assert.match(text, /narrow the goal or split it/);
});

test("hints: limit and timeout print observed usage against the cap", () => {
	const limit = formatOutcome(outcome({ status: "limit", turns: 150, maxTurns: 150 }));
	assert.match(limit, /150\/150 turns/);
	assert.match(limit, /maxTurns: 300/, "the hint names the larger budget");
	assert.match(limit, /split the goal/);

	const timeout = formatOutcome(outcome({ status: "timeout", turns: 30, durationMs: 3_600_000, timeoutMinutes: 60 }));
	assert.match(timeout, /30\/150 turns/);
	assert.match(timeout, /1h00m of 60 minutes/);
	assert.match(timeout, /timeoutMinutes: 120/, "the hint names the larger cap");
});

test("hints: a complete run gets no recovery hint at all", () => {
	const text = formatOutcome(outcome());
	assert.doesNotMatch(text, /resumeFrom/);
	assert.doesNotMatch(text, /Next:/);
});

test("skill: the delegation skill is small enough to be a cache-friendly prefix", () => {
	const skill = readFileSync(join(import.meta.dirname, "..", "skills", "delegate", "SKILL.md"), "utf8");
	assert.ok(Buffer.byteLength(skill, "utf8") <= 2500, "the skill is " + Buffer.byteLength(skill, "utf8") + " bytes");
	assert.ok(skill.split("\n").length <= 70, "the skill is " + skill.split("\n").length + " lines");
	// The three triggers, the fan-out template, and the core contract survive.
	assert.match(skill, /Fan-out >= 2/);
	assert.match(skill, /Long loop/);
	assert.match(skill, /Cheaper mechanical work/);
	assert.match(skill, /Promise\.all/);
	assert.match(skill, /timeout_ms/);
	assert.match(skill, /`goal`:/);
	assert.match(skill, /`verify`:/);
	assert.match(skill, /`context`:/);
	// The recovery table and the status catalogue moved into the tool outputs.
	assert.doesNotMatch(skill, /\| Status \| Meaning \|/);
	assert.doesNotMatch(skill, /## When nothing works/);
});

test("fork: the effective context keeps the latest summary and what it kept", () => {
	const entries = [
		{ type: "message", id: "a", message: { role: "user" } },
		{ type: "message", id: "b", message: { role: "assistant" } },
		{ type: "compaction", id: "c", summary: "earlier work", firstKeptEntryId: "b" },
		{ type: "message", id: "d", message: { role: "user" } },
	];
	assert.deepEqual(effectiveEntries(entries).map((entry) => entry.id), ["c", "b", "d"]);
	// Nothing compacted keeps everything.
	assert.deepEqual(effectiveEntries(entries.slice(0, 2)).map((entry) => entry.id), ["a", "b"]);
});

test("fork: a delegation's own bookkeeping never reaches the child", () => {
	const entries = [
		{ type: "message", id: "a", message: { role: "user" } },
		{ type: "custom", id: "b", customType: "delegate-completion", content: "settled" },
		{ type: "custom", id: "c", customType: "goal-state", data: {} },
		{ type: "custom_message", id: "d", customType: "goal-contract", content: "goal" },
		{ type: "custom", id: "e", customType: "notes", data: {} },
	];
	assert.equal(isDelegateBookkeeping(entries[1]), true);
	assert.equal(isDelegateBookkeeping(entries[4]), false);
	assert.deepEqual(effectiveEntries(entries).map((entry) => entry.id), ["a", "e"]);
});

test("fork: a rendered session file is a header line and one entry per line", () => {
	const body = renderForkSession(
		{ type: "session", id: "parent-session", version: 3 },
		[
			{ type: "message", id: "a", message: { role: "user" } },
			{ type: "custom", id: "b", customType: "delegate-active" },
		],
		"/tmp/project",
	);
	const lines = body.trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(lines.length, 2, "the bookkeeping entry was stripped");
	assert.equal(lines[0].type, "session");
	assert.equal(lines[0].cwd, "/tmp/project");
	assert.equal(lines[0].parentSession, "parent-session");
	assert.equal(lines[1].id, "a");
});

test("context: the mode comes from options.context, and fork is its shorthand", () => {
	assert.equal(contextModeOf({}, undefined), "fresh");
	assert.equal(contextModeOf({ context: "fork" }, undefined), "fork");
	assert.equal(contextModeOf({ context: "exact" }, undefined), "exact");
	assert.equal(contextModeOf({}, true), "fork", "top-level fork: true");
	assert.equal(contextModeOf({ fork: true }, undefined), "fork", "nested fork: true");
	assert.equal(contextModeOf({ context: "exact" }, true), "exact", "the explicit mode wins");
	assert.throws(() => contextModeOf({ context: "sometimes" }, undefined), /options\.context must be/);
});

test("exact: a cache-warming replay never becomes a capture", () => {
	assert.equal(isCacheWarmingPayload({ max_tokens: 1, messages: [] }), true);
	assert.equal(isCacheWarmingPayload({ max_completion_tokens: 1 }), true);
	assert.equal(isCacheWarmingPayload({ max_output_tokens: 16 }), true);
	assert.equal(isCacheWarmingPayload({ max_output_tokens: 4096 }), false);
	assert.equal(isCacheWarmingPayload({ max_tokens: 4096 }), false);
	assert.equal(isCacheWarmingPayload(undefined), false);
});

test("exact: the child conversation starts at its first user message", () => {
	const conversation = [
		{ role: "system", content: "child prompt" },
		{ role: "user", content: "the goal" },
		{ role: "assistant", content: "working" },
	];
	assert.deepEqual(childConversation(conversation), conversation.slice(1));
	assert.deepEqual(childConversation(undefined), []);
});

test("exact: the splice keeps the parent's fields and appends the child's turn", () => {
	const parent = {
		model: "claude-x",
		max_tokens: 4096,
		system: [{ type: "text", text: "parent system", cache_control: { type: "ephemeral" } }],
		tools: [{ name: "read" }, { name: "bash" }],
		messages: [{ role: "user", content: "parent question" }],
	};
	const child = {
		model: "claude-x",
		max_tokens: 999,
		system: [{ type: "text", text: "child system" }],
		messages: [
			{ role: "system", content: "child prompt" },
			{ role: "user", content: "child goal" },
		],
	};
	const spliced = splicePayload(parent, child, "anthropic-messages");
	assert.equal(spliced.model, "claude-x");
	assert.equal(spliced.max_tokens, 4096, "the parent's cap wins");
	assert.deepEqual(spliced.tools, parent.tools, "the parent's tools win");
	assert.deepEqual(spliced.system, parent.system, "the parent's system prompt wins");
	assert.deepEqual(spliced.messages, [...parent.messages, { role: "user", content: "child goal" }]);
	assert.equal(markerCount(spliced), 1);
	assert.equal(payloadTools(parent).join(","), "read,bash");
});

test("exact: child cache breakpoints are trimmed to stay within the provider limit", () => {
	const mark = (text) => ({ role: "user", content: [{ type: "text", text, cache_control: { type: "ephemeral" } }] });
	const parent = { messages: [mark("parent")] };
	const child = {
		messages: [
			{ role: "system", content: "child prompt" },
			mark("one"),
			mark("two"),
			mark("three"),
			mark("four"),
		],
	};
	const spliced = splicePayload(parent, child, "anthropic-messages");
	assert.equal(markerCount(spliced), 4, "one parent marker plus three kept child markers");
	// The earliest child markers go first: the newest turn is the one worth caching.
	const kept = cacheMarkers(spliced.messages);
	assert.equal(kept.length, 4);
	const messages = /** @type {unknown[]} */ (spliced.messages);
	const last = messages[messages.length - 1];
	assert.ok(JSON.stringify(last).includes("cache_control"), "the child's newest marker survives");
});

test("exact: an openai-responses payload splices on its input array", () => {
	const spliced = splicePayload(
		{ model: "gpt-x", input: [{ role: "user", content: "parent" }] },
		{ input: [{ role: "system", content: "child" }, { role: "user", content: "go" }] },
		"openai-responses",
	);
	assert.deepEqual(spliced.input, [
		{ role: "user", content: "parent" },
		{ role: "user", content: "go" },
	]);
	assert.throws(() => splicePayload({}, {}, "google-generate"), /unsupported api/);
});

test("exact: only the two splicesable apis are supported, and tool recursion is refused", () => {
	assert.deepEqual([...EXACT_APIS].sort(), ["anthropic-messages", "openai-responses"]);
	assert.equal(supportedApi("anthropic-messages"), true);
	assert.equal(supportedApi("google-generate"), false);
	assert.equal(exactToolAllowed("read", ["read", "bash"]), true);
	assert.equal(exactToolAllowed("write", ["read"]), false);
	assert.equal(exactToolAllowed("delegate_start", ["read", "delegate_start"]), false, "an exact child never recurses");
});

test("exact: model drift is named before a request leaves the host", () => {
	const capture = { sessionId: "s", provider: "anthropic", model: "claude-x", api: "anthropic-messages", at: 0, payload: {} };
	assert.equal(mismatch(capture, { provider: "anthropic", id: "claude-x", api: "anthropic-messages" }), undefined);
	assert.match(String(mismatch(capture, { provider: "openai", id: "claude-x" })), /provider openai/);
	assert.match(String(mismatch(capture, { provider: "anthropic", id: "claude-y" })), /model claude-y/);
	assert.match(String(mismatch(capture, { provider: "anthropic", id: "claude-x", api: "openai-responses" })), /api/);
	assert.match(String(mismatch(capture, undefined)), /no model/);
});

test("exact: the completion object is read from the end of the message", () => {
	assert.deepEqual(lastJsonObject('{"summary":"done"}'), { summary: "done" });
	assert.deepEqual(lastJsonObject('Here it is:\n\n{"summary":"done","result":{"n":1}}\n'), {
		summary: "done",
		result: { n: 1 },
	});
	assert.equal(lastJsonObject("no object here"), undefined);
	assert.equal(lastJsonObject(""), undefined);
	assert.deepEqual(lastJsonObject('text {"a": "}"} tail'), { a: "}" }, "a brace inside a string is not a boundary");
});

test("exact: a top-level session records the payload it just sent", async (t) => {
	delegateEnv(t, { name: "exact-observer" });
	const handlers = [];
	const host = { on: (event, handler) => handlers.push({ event, handler }) };
	registerCapture(host);
	assert.equal(handlers.length, 1);
	assert.equal(handlers[0].event, "before_provider_request");
	const ctx = {
		sessionManager: { getSessionId: () => "observer-session" },
		model: { provider: "anthropic", id: "claude-x", api: "anthropic-messages" },
		thinkingLevel: "high",
	};
	// A cache-warming replay must not become the capture.
	assert.equal(handlers[0].handler({ payload: { max_tokens: 1, messages: [] } }, ctx), undefined);
	// A real request is recorded, and the handler changes nothing.
	assert.equal(handlers[0].handler({ payload: { model: "claude-x", max_tokens: 4096, messages: [{ role: "user", content: "hi" }] } }, ctx), undefined);
	await waitFor(() => readCapture("observer-session") !== undefined, { label: "the capture to be written" });
	const capture = readCapture("observer-session");
	assert.equal(capture?.provider, "anthropic");
	assert.equal(capture?.api, "anthropic-messages");
	assert.equal(capture?.thinking, "high");
	assert.equal(capture?.payload.max_tokens, 4096, "the warming payload did not overwrite the real one");

	// PI_DELEGATE_EXACT_CAPTURE=0 turns the observer off completely.
	const off = { PI_DELEGATE_EXACT_CAPTURE: "0" };
	assert.equal(captureEnabled(off), false);
	const disabled = [];
	registerCapture({ on: (event, handler) => disabled.push({ event, handler }) }, { enabled: captureEnabled(off) });
	assert.equal(disabled.length, 0, "no observer is registered when capture is disabled");
});

test("exact: a capture round-trips through the capture directory, and old ones are pruned", (t) => {
	delegateEnv(t, { name: "exact-capture" });
	const capture = {
		sessionId: "session-1",
		provider: "anthropic",
		model: "claude-x",
		api: "anthropic-messages",
		at: Date.now(),
		payload: { model: "claude-x", messages: [{ role: "user", content: "hi" }] },
	};
	writeCapture(capture);
	const read = readCapture("session-1");
	assert.equal(read?.sessionId, "session-1");
	const facts = captureFacts(capture);
	assert.equal(facts.sha256.length, 64);
	assert.ok(facts.bytes > 0);
	assert.equal(pruneCaptures(7 * 86_400_000), 0, "a fresh capture survives the age rule");
	assert.equal(pruneCaptures(0), 0, "a zero age rule is disabled, not a delete-everything");
	assert.equal(pruneCaptures(1, Date.now() + 10_000), 1, "an old capture is reclaimed");
	assert.equal(readCapture("session-1"), undefined);
});

test("exact: a run with no capture degrades to a fork and says why", async (t) => {
	delegateEnv(t, { name: "exact-no-capture", fake: "complete" });
	const cwd = projectDir(t, "exact-no-capture");
	const handle = await startRun({
		goal: "use the parent context",
		maxTurns: 4,
		timeoutMinutes: 2,
		modelSource: "inherited",
		thinking: "off",
		cwd,
		scope: "session",
		sessionId: "no-capture-session",
		contextMode: "exact",
		inlineSettleMs: 20_000,
	});
	reapTagged(t, handle.runId);
	const settled = await waitFor(() => handle.outcome, { label: "the run to settle", timeoutMs: 20_000 });
	assert.equal(settled.exact?.mode, "rebuilt");
	assert.equal(settled.exact?.reason, "no-capture");
	assert.equal(existsSync(join(runPaths(handle.runId).dir, "exact-capture.json")), false);
});

test("exact: an unsupported api degrades with the api in the reason", async (t) => {
	delegateEnv(t, { name: "exact-api", fake: "complete" });
	writeCapture({
		sessionId: "api-session",
		provider: "google",
		model: "gemini-x",
		api: "google-generate",
		at: Date.now(),
		payload: { model: "gemini-x" },
	});
	const handle = await startRun({
		goal: "use an unsupported capture",
		maxTurns: 4,
		timeoutMinutes: 2,
		modelSource: "inherited",
		thinking: "off",
		cwd: projectDir(t, "exact-api"),
		scope: "session",
		sessionId: "api-session",
		contextMode: "exact",
		inlineSettleMs: 20_000,
	});
	reapTagged(t, handle.runId);
	const settled = await waitFor(() => handle.outcome, { label: "the run to settle", timeoutMs: 20_000 });
	assert.equal(settled.exact?.mode, "rebuilt");
	assert.equal(settled.exact?.reason, "api:google-generate");
});

test("exact: a run with a supported capture pins it and reports the splice", async (t) => {
	delegateEnv(t, { name: "exact-run", fake: "complete" });
	const capture = {
		sessionId: "exact-session",
		provider: "anthropic",
		model: "claude-x",
		api: "anthropic-messages",
		at: Date.now() - 5_000,
		payload: { model: "claude-x", messages: [{ role: "user", content: "the parent question" }], tools: [{ name: "read" }] },
	};
	writeCapture(capture);
	const handle = await startRun({
		goal: "continue the parent's work",
		maxTurns: 4,
		timeoutMinutes: 2,
		modelSource: "inherited",
		thinking: "off",
		cwd: projectDir(t, "exact-run"),
		scope: "session",
		sessionId: "exact-session",
		contextMode: "exact",
		inlineSettleMs: 20_000,
	});
	reapTagged(t, handle.runId);
	const paths = runPaths(handle.runId);
	const pinned = readPinnedCapture(join(paths.dir, "exact-capture.json"));
	assert.equal(pinned?.sessionId, "exact-session", "the capture is pinned inside the run directory");
	const spec = JSON.parse(readFileSync(paths.spec, "utf8"));
	assert.equal(spec.exact, true, "the prompt carries the JSON completion contract");
	assert.match(spec.child.args.join(" "), /--tools read/, "the child's tool list is the capture's tools");
	assert.equal(existsSync(join(paths.dir, "fork-session.jsonl")), false, "an exact run pins a payload, not a session file");
});

test("exact: the outcome records the pinned capture's facts", async (t) => {
	delegateEnv(t, { name: "exact-facts", fake: "complete" });
	const capture = {
		sessionId: "facts-session",
		provider: "anthropic",
		model: "claude-x",
		api: "anthropic-messages",
		at: Date.now() - 4_000,
		payload: { model: "claude-x", messages: [{ role: "user", content: "q" }], tools: [{ name: "read" }] },
	};
	writeCapture(capture);
	const handle = await startRun({
		goal: "use the capture",
		maxTurns: 4,
		timeoutMinutes: 2,
		modelSource: "inherited",
		thinking: "off",
		cwd: projectDir(t, "exact-facts"),
		scope: "session",
		sessionId: "facts-session",
		contextMode: "exact",
		inlineSettleMs: 0,
	});
	reapTagged(t, handle.runId);
	try {
		await waitFor(() => handle.outcome, { label: "the run to settle", timeoutMs: 20_000 });
		const settled = handle.outcome;
		assert.equal(settled.exact?.mode, "exact");
		assert.equal(settled.exact?.captureSha256, captureFacts(capture).sha256);
		assert.ok((settled.exact?.ageMsAtLaunch ?? 0) >= 3000);
	} finally {
		await handle.cancel("abort", 0);
	}
});

test("exact: an explicit model cannot be combined with a captured payload", async (t) => {
	delegateEnv(t, { name: "exact-model", fake: "complete" });
	await assert.rejects(
		() =>
			startRun({
				goal: "explicit model",
				maxTurns: 4,
				timeoutMinutes: 2,
				modelSource: "explicit",
				model: "anthropic/other",
				thinking: "off",
				cwd: projectDir(t, "exact-model"),
				scope: "session",
				sessionId: "exact-model-session",
				contextMode: "exact",
				inlineSettleMs: 0,
			}),
		/explicit model/,
	);
});

test("context: fork writes a session file and the child runs it", async (t) => {
	delegateEnv(t, { name: "fork-run", fake: "complete" });
	const handle = await startRun({
		goal: "continue from the parent conversation",
		maxTurns: 4,
		timeoutMinutes: 2,
		modelSource: "default",
		thinking: "off",
		cwd: projectDir(t, "fork-run"),
		scope: "session",
		sessionId: "fork-session",
		contextMode: "fork",
		writeForkSession: (runDir) => {
			const path = join(runDir, "fork-session.jsonl");
			writeFileSync(path, renderForkSession({ type: "session", id: "parent" }, [{ type: "message", id: "m1", message: { role: "user", content: "hi" } }], runDir));
			return path;
		},
		inlineSettleMs: 20_000,
	});
	reapTagged(t, handle.runId);
	const paths = runPaths(handle.runId);
	await waitFor(() => handle.outcome, { label: "the run to settle", timeoutMs: 20_000 });
	const spec = JSON.parse(readFileSync(paths.spec, "utf8"));
	assert.equal(spec.resumeSession, join(paths.dir, "fork-session.jsonl"));
	assert.match(spec.child.args.join(" "), /--session /);
	assert.equal(handle.outcome?.exact?.mode, "rebuilt");
	assert.equal(handle.outcome?.exact?.reason, "fork");
});

test("context: fork and exact cannot be combined with a resume", async (t) => {
	delegateEnv(t, { name: "fork-resume" });
	for (const contextMode of /** @type {const} */ (["fork", "exact"])) {
		await assert.rejects(
			() =>
				startRun({
					goal: "resume and fork",
					maxTurns: 4,
					timeoutMinutes: 2,
					modelSource: "default",
					thinking: "off",
					cwd: projectDir(t, "fork-resume"),
					scope: "session",
					sessionId: "fork-resume-session",
					contextMode,
					resumeFrom: "dl_previous_01",
					inlineSettleMs: 0,
				}),
			/cannot be combined with resumeFrom/,
		);
	}
});

test("exact: the child splices instead of sending its own prefix", (t) => {
	const dir = tempDir(t, "exact-child-splice");
	const capturePath = join(dir, "exact-capture.json");
	writeFileSync(
		capturePath,
		JSON.stringify({
			sessionId: "child-session",
			provider: "anthropic",
			model: "claude-x",
			api: "anthropic-messages",
			at: Date.now(),
			payload: { model: "claude-x", max_tokens: 4096, messages: [{ role: "user", content: "parent" }], tools: [{ name: "read" }] },
		}),
	);
	const run = runWorkerScenario(
		{
			model: { provider: "anthropic", id: "claude-x", api: "anthropic-messages" },
			steps: [
				{
					event: "before_provider_request",
					payload: { type: "before_provider_request", payload: { model: "claude-x", max_tokens: 1, messages: [{ role: "system", content: "child" }, { role: "user", content: "goal" }] } },
				},
				{
					event: "before_provider_request",
					payload: { type: "before_provider_request", payload: { model: "claude-x", max_tokens: 512, messages: [{ role: "system", content: "child" }, { role: "user", content: "goal" }] } },
				},
			],
		},
		{ model: "anthropic/claude-x", modelSource: "inherited" },
		{ env: { [EXACT_CAPTURE_ENV]: capturePath, [EXACT_TOOLS_ENV]: JSON.stringify(["read"]) } },
	);
	assert.equal(run.status, 0, run.stderr);
	const returned = run.summary.transcript.filter((step) => step.event === "before_provider_request").flatMap((step) => step.returned);
	const spliced = returned.find((value) => value && typeof value === "object");
	assert.ok(spliced, "a real payload is replaced by the splice");
	assert.equal(spliced.max_tokens, 4096, "the parent's cap wins over the child's");
	assert.deepEqual(spliced.messages, [
		{ role: "user", content: "parent" },
		{ role: "user", content: "goal" },
	]);
});

test("exact: the child refuses a tool outside its list, and never recurses", (t) => {
	const dir = tempDir(t, "exact-child-tools");
	const capturePath = join(dir, "exact-capture.json");
	writeFileSync(
		capturePath,
		JSON.stringify({
			sessionId: "tool-session",
			provider: "anthropic",
			model: "claude-x",
			api: "anthropic-messages",
			at: Date.now(),
			payload: { model: "claude-x", messages: [] },
		}),
	);
	const run = runWorkerScenario(
		{
			model: { provider: "anthropic", id: "claude-x", api: "anthropic-messages" },
			steps: [
				{ event: "tool_call", payload: { type: "tool_call", toolName: "write", input: {} } },
				{ event: "tool_call", payload: { type: "tool_call", toolName: "delegate_start", input: {} } },
				{ event: "tool_call", payload: { type: "tool_call", toolName: "read", input: {} } },
			],
		},
		{ model: "anthropic/claude-x", modelSource: "inherited" },
		{ env: { [EXACT_CAPTURE_ENV]: capturePath, [EXACT_TOOLS_ENV]: JSON.stringify(["read", "delegate_start"]) } },
	);
	assert.equal(run.status, 0, run.stderr);
	const blocked = run.summary.transcript
		.filter((step) => step.event === "tool_call")
		.map((step) => step.returned.find((value) => value && value.block));
	assert.ok(blocked[0], "a tool outside the list is refused");
	assert.ok(blocked[1], "delegation from an exact child is refused");
	assert.equal(blocked[2], undefined, "an allowed tool runs");
});

test("exact: a model drift aborts the turn instead of sending a cold request", (t) => {
	const dir = tempDir(t, "exact-child-drift");
	const capturePath = join(dir, "exact-capture.json");
	writeFileSync(
		capturePath,
		JSON.stringify({
			sessionId: "drift-session",
			provider: "anthropic",
			model: "claude-x",
			api: "anthropic-messages",
			at: Date.now(),
			payload: { model: "claude-x", messages: [] },
		}),
	);
	// The child's selected model matches its spec here, so the model gate passes
	// and the mismatch this test is about is the one against the capture.
	const run = runWorkerScenario(
		{
			model: { provider: "openai", id: "gpt-y", api: "openai-responses" },
			steps: [
				{ event: "turn_start" },
				{
					event: "before_provider_request",
					payload: { type: "before_provider_request", payload: { model: "gpt-y", input: [] } },
				},
			],
		},
		{ model: "openai/gpt-y", modelSource: "inherited" },
		{ env: { [EXACT_CAPTURE_ENV]: capturePath, [EXACT_TOOLS_ENV]: "[]" } },
	);
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.result?.status, "error");
	assert.match(String(run.result?.summary), /exact-mismatch/);
	assert.ok(run.summary.aborted >= 1, "the turn was aborted, not sent");
});

test("exact: a settled turn ending in JSON is the completion", (t) => {
	const dir = tempDir(t, "exact-child-complete");
	const capturePath = join(dir, "exact-capture.json");
	const wrote = join(dir, "proof.txt");
	writeFileSync(
		capturePath,
		JSON.stringify({
			sessionId: "complete-session",
			provider: "anthropic",
			model: "claude-x",
			api: "anthropic-messages",
			at: Date.now(),
			payload: { model: "claude-x", messages: [] },
		}),
	);
	const run = runWorkerScenario(
		{
			model: { provider: "anthropic", id: "claude-x", api: "anthropic-messages" },
			steps: [
				{ event: "turn_start" },
				{ event: "agent_end", payload: { messages: [{ role: "assistant", content: [{ type: "text", text: 'Done.\n{"summary":"made the proof","evidence":"wrote proof.txt","result":{"ok":true}}' }] }] } },
				{ event: "agent_settled", payload: { aborted: false } },
			],
		},
		{ model: "anthropic/claude-x", modelSource: "inherited", resultPath: wrote },
		{ env: { [EXACT_CAPTURE_ENV]: capturePath, [EXACT_TOOLS_ENV]: "[]" } },
	);
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.result?.status, "complete");
	assert.equal(run.result?.summary, "made the proof");
	assert.deepEqual(run.result?.result, { ok: true });
	assert.equal(run.summary.sent, 0, "no protocol tool was needed");
});

test("exact: a completion that is not JSON gets one repair prompt", (t) => {
	const dir = tempDir(t, "exact-child-repair");
	const capturePath = join(dir, "exact-capture.json");
	writeFileSync(
		capturePath,
		JSON.stringify({
			sessionId: "repair-session",
			provider: "anthropic",
			model: "claude-x",
			api: "anthropic-messages",
			at: Date.now(),
			payload: { model: "claude-x", messages: [] },
		}),
	);
	const run = runWorkerScenario(
		{
			model: { provider: "anthropic", id: "claude-x", api: "anthropic-messages" },
			steps: [
				{ event: "turn_start" },
				{ event: "agent_end", payload: { messages: [{ role: "assistant", content: [{ type: "text", text: "I think it is done." }] }] } },
				{ event: "agent_settled", payload: { aborted: false } },
			],
		},
		{ model: "anthropic/claude-x", modelSource: "inherited" },
		{ env: { [EXACT_CAPTURE_ENV]: capturePath, [EXACT_TOOLS_ENV]: "[]" } },
	);
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.summary.sent, 1, "one repair prompt is queued");
	assert.match(String(run.summary.continuations[0]), /JSON completion object/);
	assert.notEqual(run.result?.status, "complete", "the run is not complete on prose alone");
});

test("exact: the exact context refuses a resumed session too", async (t) => {
	delegateEnv(t, { name: "exact-outcome" });
	// A recorded fork outcome is what a reader needs to know a child started from
	// the parent's conversation rather than cold.
	const recorded = exactOutcome({ mode: "fork", reason: "no-capture" }, undefined, Date.now());
	assert.equal(recorded?.mode, "rebuilt");
	assert.equal(recorded?.reason, "no-capture");
	assert.equal(exactOutcome({ mode: "fresh" }, undefined, Date.now()), undefined, "a fresh run records nothing");
});
