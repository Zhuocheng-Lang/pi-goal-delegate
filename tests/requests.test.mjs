/**
 * Idempotent requests, steering receipts, and contract-preserving resume tests.
 *
 * Defects this file pins:
 *
 * 1. A retried codemode script started a duplicate child, because neither
 *    delegate_start nor delegate_send accepted a caller idempotency key.
 * 2. delegate_send appended to the inbox of a dead run and returned { ok: true }.
 * 3. inboxCount counted lines the inbox had ever held, so twelve read messages
 *    still showed as twelve waiting.
 * 4. A resume inherited the worktree and nothing else, dropping verify, the
 *    result schema, the model, the tool allowlist and isolated - which is also
 *    what invalidates the child session prompt cache.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { runWorkerScenario } from "./fixtures/worker-run.mjs";
import { inheritFromResume, inboxAck, inboxCount, runEnded, sendToRun, startRun, startSpecDigest } from "../src/run.ts";
import { pruneRunRecords } from "../src/retention.ts";
import { claimStartRequest, requestsDir, runPaths, isRequestKey } from "../src/spawn.ts";
import { delegateEnv, projectDir, reapTagged, tempDir, waitFor } from "./support.mjs";

/** A start request with every inherited field named, for a resume test. */
/** @type {(cwd: string, overrides?: Record<string, unknown>) => import("../src/run.ts").StartRequest} */
function baseRequest(cwd, overrides = {}) {
	return {
		goal: "carry the contract across a resume",
		maxTurns: 6,
		timeoutMinutes: 2,
		modelSource: "explicit",
		model: "provider/model-a",
		thinking: "low",
		tools: "read,grep",
		isolated: true,
		verify: { command: "exit 0" },
		resultSchema: { type: "object", properties: { answer: { type: "number" } }, required: ["answer"] },
		cwd,
		scope: "session",
		sessionId: "requests-session",
		inlineSettleMs: 20_000,
		...overrides,
	};
}

function readSpec(runId) {
	return JSON.parse(readFileSync(runPaths(runId).spec, "utf8"));
}

test("requests: a request key is a bounded, safe file name", () => {
	assert.equal(isRequestKey("build-1"), true);
	assert.equal(isRequestKey("a"), true);
	assert.equal(isRequestKey("a".repeat(124)), true);
	assert.equal(isRequestKey("a".repeat(125)), false);
	assert.equal(isRequestKey("-leading"), false, "the first character is alphanumeric");
	assert.equal(isRequestKey("has space"), false);
	assert.equal(isRequestKey("../escape"), false);
	assert.equal(isRequestKey(undefined), false);
});

test("requests: the spec digest ignores the request key and the wait, and nothing else", () => {
	const base = baseRequest("/tmp/place");
	const first = startSpecDigest(base);
	assert.equal(startSpecDigest({ ...base, request: "one" }), first, "the key is not part of what the run is");
	assert.equal(startSpecDigest({ ...base, inlineSettleMs: 5 }), first, "the wait is not part of it either");
	assert.notEqual(startSpecDigest({ ...base, goal: "another goal" }), first);
	assert.notEqual(startSpecDigest({ ...base, verify: { command: "exit 1" } }), first);
	assert.notEqual(startSpecDigest({ ...base, context: "a note" }), first);
});

test("requests: a claimed key names one run, and different inputs are a conflict", (t) => {
	const home = tempDir(t, "requests-claim");
	const previous = process.env.PI_DELEGATE_HOME;
	process.env.PI_DELEGATE_HOME = home;
	try {
		const first = claimStartRequest("build-1", "digest-a", "dl_claim_one");
		assert.equal(first.kind, "claimed");
		const path = join(requestsDir(), "start_" + sha256("build-1") + ".json");
		const stored = JSON.parse(readFileSync(path, "utf8"));
		assert.deepEqual(
			{ version: stored.version, key: stored.key, specDigest: stored.specDigest, runId: stored.runId },
			{ version: 1, key: "build-1", specDigest: "digest-a", runId: "dl_claim_one" },
		);
		if (process.platform !== "win32") {
			assert.equal(statSync(path).mode & 0o777, 0o600, "the claim is private to this user");
		}
		const same = claimStartRequest("build-1", "digest-a", "dl_claim_two");
		assert.equal(same.kind, "existing");
		assert.equal(same.record.runId, "dl_claim_one", "a retry gets the run it already started");
		const conflict = claimStartRequest("build-1", "digest-b", "dl_claim_three");
		assert.equal(conflict.kind, "conflict");
		assert.match(conflict.detail, /build-1/);
	} finally {
		if (previous === undefined) delete process.env.PI_DELEGATE_HOME;
		else process.env.PI_DELEGATE_HOME = previous;
	}
});

/** sha256 of a key, as the claim file name uses it. */
function sha256(value) {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

test("requests: a retried start returns the first run instead of starting a second", async (t) => {
	delegateEnv(t, { name: "requests-start", fake: "complete" });
	const cwd = projectDir(t, "requests-start");
	const first = await startRun(baseRequest(cwd, { request: "idem-1" }));
	reapTagged(t, first.runId);
	const second = await startRun(baseRequest(cwd, { request: "idem-1" }));
	assert.equal(second.runId, first.runId, "the retry names the run that already exists");
	assert.equal(existsSync(runPaths(second.runId).spec), true);
	// A second admission would have created a second record; only one exists.
	const outcome = await waitFor(() => first.outcome ?? second.outcome, { label: "the run to settle", timeoutMs: 20_000 });
	assert.equal(outcome.runId, first.runId);
	assert.equal(second.outcome?.runId, first.runId);

	// The same key with a different goal is a caller bug, and it is named.
	await assert.rejects(() => startRun(baseRequest(cwd, { request: "idem-1", goal: "a different goal" })), /request-conflict/);
	await assert.rejects(() => startRun(baseRequest(cwd, { request: "bad key" })), /request/);
});

test("requests: the claim of a pruned run is pruned with it", async (t) => {
	const home = delegateEnv(t, { name: "requests-prune", fake: "complete" });
	const cwd = projectDir(t, "requests-prune");
	const handle = await startRun(baseRequest(cwd, { request: "idem-prune" }));
	reapTagged(t, handle.runId);
	await waitFor(() => handle.outcome, { label: "the run to settle", timeoutMs: 20_000 });
	// Age the record so the policy may collect it.
	const paths = runPaths(handle.runId);
	const meta = JSON.parse(readFileSync(paths.meta, "utf8"));
	writeFileSync(paths.meta, JSON.stringify({ ...meta, startedAt: Date.now() - 30 * 86_400_000 }));
	const claims = readdirCount(requestsDir());
	assert.equal(claims, 1, "the claim exists while the run does");

	const result = pruneRunRecords({ root: home, maxAgeDays: 0, keepRuns: 0 });
	assert.deepEqual(result.removed, [handle.runId]);
	assert.equal(result.requestsRemoved, 1, "the claim goes with the run it names");
	assert.equal(readdirCount(requestsDir()), 0);
});

function readdirCount(dir) {
	try {
		return readdirSync(dir).filter((name) => name.endsWith(".json")).length;
	} catch {
		return 0;
	}
}

test("requests: a receipt settles a message as delivered, and status stops counting it", async (t) => {
	delegateEnv(t, { name: "requests-ack", fake: "nap" });
	const cwd = projectDir(t, "requests-ack");
	const handle = await startRun(baseRequest(cwd, { inlineSettleMs: 0 }));
	reapTagged(t, handle.runId);
	await waitFor(() => handle.progress.turns > 0, { label: "the run to start" });
	const paths = runPaths(handle.runId);

	const queued = await sendToRun(handle.runId, "first", { ackMs: 0 });
	assert.equal(queued.delivery, "queued");
	assert.equal(inboxCount(handle.runId), 1);

	// The receipt is the child's own record: writing it is the child claiming it
	// queued the line, and the parent's count has to follow.
	writeFileSync(paths.inboxAck, JSON.stringify({ version: 1, seq: 1, at: Date.now() }));
	assert.deepEqual(inboxAck(paths), { seq: 1, at: JSON.parse(readFileSync(paths.inboxAck, "utf8")).at });
	assert.equal(inboxCount(handle.runId), 0, "a message the child queued is not waiting");

	const second = await sendToRun(handle.runId, "second", { ackMs: 0 });
	assert.equal(second.seq, 2);
	assert.equal(inboxCount(handle.runId), 1, "only the unacknowledged line waits");
	await handle.cancel("abort", 0);
});

test("requests: a running child writes the receipt itself", async (t) => {
	const dir = projectDir(t, "requests-worker-ack");
	const inbox = join(dir, "inbox.jsonl");
	const ack = join(dir, "inbox.ack.json");
	writeFileSync(inbox, JSON.stringify({ text: "use the other parser", at: Date.now() }) + "\n");
	const run = runWorkerScenario(
		{
			steps: [
				{ event: "turn_start" },
				{ event: "agent_settled", payload: { aborted: false } },
			],
		},
		{ inboxPath: inbox, inboxAckPath: ack },
	);
	assert.equal(run.status, 0, run.stderr);
	assert.equal(
		run.summary.deliveries.some(
			(entry) => JSON.stringify(entry).includes("use the other parser") && entry.options?.deliverAs === "steer",
		),
		true,
		"the message is queued as steering, not as a new goal",
	);
	const receipt = JSON.parse(readFileSync(ack, "utf8"));
	assert.equal(receipt.version, 1);
	assert.equal(receipt.seq, 1, "the child acknowledges the line it queued");
	assert.equal(typeof receipt.at, "number");
});

test("requests: a resumed child does not replay messages it already acknowledged", async (t) => {
	const dir = projectDir(t, "requests-worker-replay");
	const inbox = join(dir, "inbox.jsonl");
	const ack = join(dir, "inbox.ack.json");
	writeFileSync(inbox, JSON.stringify({ text: "already read", at: Date.now() }) + "\n");
	writeFileSync(ack, JSON.stringify({ version: 1, seq: 1, at: Date.now() }));
	const run = runWorkerScenario(
		{ steps: [{ event: "turn_start" }, { event: "agent_settled", payload: { aborted: false } }] },
		{ inboxPath: inbox, inboxAckPath: ack },
	);
	assert.equal(run.status, 0, run.stderr);
	assert.equal(
		run.summary.deliveries.some((entry) => JSON.stringify(entry).includes("already read")),
		false,
		"an acknowledged line is not queued again",
	);
});

test("requests: a resume inherits the contract the first run had", async (t) => {
	delegateEnv(t, { name: "requests-resume", fake: "complete" });
	const cwd = projectDir(t, "requests-resume");
	const first = await startRun(baseRequest(cwd));
	reapTagged(t, first.runId);
	await waitFor(() => first.outcome, { label: "the first run to settle", timeoutMs: 20_000 });
	const firstSpec = readSpec(first.runId);

	// Only resumeFrom: every other field must come from the record.
	const second = await startRun({
		goal: "continue the work",
		maxTurns: 6,
		timeoutMinutes: 2,
		modelSource: "default",
		resumeFrom: first.runId,
		scope: "session",
		sessionId: "requests-session",
		inlineSettleMs: 20_000,
	});
	reapTagged(t, second.runId);
	const secondSpec = readSpec(second.runId);
	assert.equal(secondSpec.model, firstSpec.model, "the model is inherited");
	assert.equal(secondSpec.modelSource, "inherited");
	assert.equal(secondSpec.thinking, firstSpec.thinking, "so the child prompt cache prefix is unchanged");
	assert.equal(secondSpec.tools, firstSpec.tools);
	assert.equal(secondSpec.isolated, firstSpec.isolated);
	assert.deepEqual(secondSpec.verify, firstSpec.verify);
	assert.deepEqual(secondSpec.resultSchema, firstSpec.resultSchema);
	assert.equal(secondSpec.cwd, firstSpec.cwd);
	assert.equal(secondSpec.resumedFrom, first.runId);
});

test("requests: an explicit value always wins over the inherited one", () => {
	const request = baseRequest("/tmp/place", { resumeFrom: "dl_notanextractedrun" });
	const inherited = inheritFromResume(request);
	assert.deepEqual(inherited, request, "a run id with no readable spec inherits nothing");

	const explicit = inheritFromResume({ ...request, model: "provider/model-b", tools: "read" });
	assert.equal(explicit.model, "provider/model-b");
	assert.equal(explicit.modelSource, "explicit");
	assert.equal(explicit.tools, "read");
});

test("requests: a message to a finished run is answered as missed, not written", async (t) => {
	delegateEnv(t, { name: "requests-missed", fake: "complete" });
	const cwd = projectDir(t, "requests-missed");
	const handle = await startRun(baseRequest(cwd));
	reapTagged(t, handle.runId);
	await waitFor(() => handle.outcome, { label: "the run to settle", timeoutMs: 20_000 });
	const paths = runPaths(handle.runId);
	assert.equal(runEnded(paths), true);
	const result = await sendToRun(handle.runId, "too late");
	assert.equal(result.ok, true);
	assert.equal(result.delivery, "missed");
	assert.equal(result.seq, null);
	assert.equal(existsSync(paths.inbox), false, "nothing was written to a run that already ended");
});
