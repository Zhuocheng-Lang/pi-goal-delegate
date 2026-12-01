/**
 * Tests for the child event stream.
 *
 * The parent learns turn counts, cost and the last text by reading a file the
 * supervisor appends to. Two failure modes matter: a record shape newer than
 * this reader, and a line that arrives in pieces. Neither may lose the stream.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { emptyProgress } from "../src/contract.ts";
import { LiveTail, foldLine, foldText, readRange, readTail } from "../src/events.ts";
import { tempDir } from "./support.mjs";

const line = (value) => JSON.stringify(value) + "\n";

test("events: an unknown record type is skipped, not fatal", () => {
	const progress = emptyProgress();
	const result = foldText(
		[
			line({ type: "some_future_event", payload: { a: 1 } }),
			line({ type: "turn_start" }),
			line({ noType: true }),
			line("a bare string"),
			line(null),
			line({ type: "turn_start" }),
		].join(""),
		progress,
	);
	assert.equal(progress.turns, 2, "only the records this reader knows are counted");
	assert.equal(result.lines, 6);
	assert.equal(result.malformed, 0, "valid JSON of the wrong shape is not malformed");
});

test("events: a blank line is not a line and not a parse failure", () => {
	const progress = emptyProgress();
	assert.equal(foldLine(progress, ""), true);
	assert.equal(foldLine(progress, "   \n"), true);
	assert.equal(foldLine(progress, "not json"), false);
	assert.equal(progress.turns, 0);
});

test("events: every error carrier in the stream reaches lastError", () => {
	const cases = [
		[{ type: "auto_retry_end", success: false, finalError: "retries exhausted" }, "retries exhausted"],
		[{ type: "extension_error", error: "an extension threw" }, "an extension threw"],
		[{ type: "compaction_end", errorMessage: "compaction failed" }, "compaction failed"],
		[
			{ type: "message_end", message: { role: "assistant", content: [], errorMessage: "provider said no" } },
			"provider said no",
		],
		[
			{ type: "message_end", message: { role: "assistant", content: [], stopReason: "error" } },
			"provider error",
		],
	];
	for (const [record, expected] of cases) {
		const progress = emptyProgress();
		foldLine(progress, JSON.stringify(record));
		assert.equal(progress.lastError, expected, JSON.stringify(record));
	}
});

test("events: a retry that succeeded records no error", () => {
	const progress = emptyProgress();
	foldLine(progress, JSON.stringify({ type: "auto_retry_end", success: true, finalError: "ignored" }));
	assert.equal(progress.lastError, undefined);
});

test("events: a failed tool call counts as an error, a successful one does not", () => {
	const progress = emptyProgress();
	foldLine(progress, JSON.stringify({ type: "tool_execution_end", isError: true }));
	foldLine(progress, JSON.stringify({ type: "tool_execution_end", isError: false }));
	foldLine(progress, JSON.stringify({ type: "tool_execution_end" }));
	assert.equal(progress.toolErrors, 1);
});

test("events: a user message contributes no usage and no last text", () => {
	const progress = emptyProgress();
	foldLine(
		progress,
		JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "do it" }] } }),
	);
	assert.equal(progress.lastText, "");
	assert.equal(progress.usage.input, 0);
});

test("events: the parent runs the shared repeated-call and failure breakers", () => {
	const repeated = emptyProgress();
	for (let index = 0; index < 6; index += 1) {
		foldLine(repeated, JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: "false" } }));
	}
	assert.match(repeated.noProgressReason ?? "", /repeated the same bash call 6 times/);

	const failures = emptyProgress();
	for (let index = 0; index < 8; index += 1) {
		foldLine(failures, JSON.stringify({ type: "tool_execution_end", toolName: "bash", isError: true }));
	}
	assert.match(failures.noProgressReason ?? "", /8 consecutive tool calls failed/);
});

test("events: the parent observes the same idle-answer breaker as the child", () => {
	const progress = emptyProgress();
	for (let index = 0; index < 2; index += 1) {
		foldLine(progress, JSON.stringify({ type: "turn_start" }));
		foldLine(progress, JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "same answer" }] } }));
		foldLine(progress, JSON.stringify({ type: "agent_settled" }));
	}
	assert.match(progress.noProgressReason ?? "", /two consecutive turns produced the same answer/);
});

test("tail: a line split across two reads is folded once, whole", async (t) => {
	const dir = tempDir(t, "delegate-tail-split");
	const path = join(dir, "child.jsonl");
	const progress = emptyProgress();
	const tailer = new LiveTail(path, progress, readRange);

	writeFileSync(path, '{"type":"turn_st');
	assert.equal((await tailer.poll()).changed, true);
	assert.equal(progress.turns, 0, "half a line is not a record");

	appendFileSync(path, 'art"}\n');
	assert.equal((await tailer.poll()).changed, true);
	assert.equal(progress.turns, 1, "the completed line folds exactly once");

	appendFileSync(path, line({ type: "turn_start" }) + '{"type":"turn_start"}');
	assert.equal((await tailer.poll()).changed, true);
	assert.equal(progress.turns, 2, "the second line folds now and the unterminated third waits");

	appendFileSync(path, "\n");
	assert.equal((await tailer.poll()).changed, true);
	assert.equal(progress.turns, 3, "the newline completes the third line");
});

test("tail: an oversized line is dropped instead of growing without bound", async (t) => {
	const dir = tempDir(t, "delegate-tail-huge");
	const path = join(dir, "child.jsonl");
	writeFileSync(path, "x".repeat(5 * 1024 * 1024) + "\n");
	const progress = emptyProgress();
	const tailer = new LiveTail(path, progress, readRange);
	await tailer.poll();
	assert.equal(progress.turns, 0);

	appendFileSync(path, line({ type: "turn_start" }));
	await tailer.poll();
	assert.equal(progress.turns, 1, "the tailer recovers after the oversized line");
});

test("tail: a poll with nothing new reports no change and no byte movement", async (t) => {
	const dir = tempDir(t, "delegate-tail-idle");
	const path = join(dir, "child.jsonl");
	writeFileSync(path, line({ type: "turn_start" }));
	const progress = emptyProgress();
	const tailer = new LiveTail(path, progress, readRange);
	await tailer.poll();
	const idle = await tailer.poll();
	assert.equal(idle.changed, false);
	assert.equal(idle.bytes, line({ type: "turn_start" }).length);
});

test("tail: a missing event file is not an error", async (t) => {
	const dir = tempDir(t, "delegate-tail-missing");
	const progress = emptyProgress();
	const tailer = new LiveTail(join(dir, "absent.jsonl"), progress, readRange);
	const result = await tailer.poll();
	assert.equal(result.changed, false);
	assert.equal(result.bytes, 0);
});

test("tail: restart folds the file from byte zero for a late reader", async (t) => {
	const dir = tempDir(t, "delegate-tail-restart");
	const path = join(dir, "child.jsonl");
	writeFileSync(path, line({ type: "turn_start" }) + line({ type: "turn_start" }));
	const progress = emptyProgress();
	const tailer = new LiveTail(path, progress, readRange, 10_000);
	await tailer.poll();
	assert.equal(progress.turns, 0, "a late reader at a stale offset sees nothing");

	await tailer.restart();
	assert.equal(progress.turns, 2, "restart re-reads what it skipped");
});

test("tail read: only the end of a large file is returned", async (t) => {
	const dir = tempDir(t, "delegate-tail-read");
	const path = join(dir, "child.log");
	writeFileSync(path, "x".repeat(200_000) + "\nLAST\n");
	const tail = await readTail(path, 16);
	assert.equal(tail.length, 16, "the read is bounded by the requested window");
	assert.ok(tail.endsWith("\nLAST\n"), "and it is the end, not the start");
	assert.equal(await readTail(path, 0), "", "a zero window reads nothing");
});

test("tail read: an empty file reads as empty, a missing one rejects", async (t) => {
	const dir = tempDir(t, "delegate-tail-read2");
	const path = join(dir, "child.log");
	writeFileSync(path, "");
	assert.equal(await readTail(path, 1024), "");
	await assert.rejects(() => readTail(join(dir, "absent.log"), 1024), /ENOENT/);
});

test("range: a read past the end of the file is empty, not an error", async (t) => {
	const dir = tempDir(t, "delegate-range");
	const path = join(dir, "child.jsonl");
	writeFileSync(path, "abc");
	assert.equal((await readRange(path, 0, Number.MAX_SAFE_INTEGER)).toString(), "abc");
	assert.deepEqual(await readRange(path, 3, Number.MAX_SAFE_INTEGER), Buffer.alloc(0));
	assert.deepEqual(await readRange(path, 99, Number.MAX_SAFE_INTEGER), Buffer.alloc(0));
});
