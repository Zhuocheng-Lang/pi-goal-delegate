/**
 * Watch view, dock, and activity bus tests.
 *
 * The failures this file pins:
 *
 * 1. A widget re-installed on every refresh is a new widget: the delegate rows
 *    jumped between the footer and another extension's bar, depending on how
 *    often a child happened to emit an event.
 * 2. A status-bar extension had no way to know a background delegation was
 *    running, so "busy" was only ever the foreground turn.
 * 3. `/delegate inspect` did not exist: the child's own transcript was on disk
 *    and unreadable from the TUI.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { activitySnapshot } from "../src/index.ts";
import {
	DelegateDock,
	WatchOverlay,
	fallbackView,
	renderTranscriptText,
	transcriptOf,
} from "../src/watch.ts";

/** A child log with one assistant turn and one tool call. */
const LOG = [
	JSON.stringify({ type: "turn_start" }),
	JSON.stringify({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "ls" } }),
	JSON.stringify({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: false }),
	JSON.stringify({
		type: "message_end",
		message: { role: "assistant", content: [{ type: "text", text: "the parser now accepts nbsp" }] },
	}),
	JSON.stringify({ type: "extension_error", error: "a torn extension" }),
].join("\n");

function tempDir(t, prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix + "-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("watch: the transcript is the child's messages and tool calls", () => {
	const items = transcriptOf(LOG);
	assert.deepEqual(items.map((item) => item.kind), ["tool", "assistant", "note"]);
	const tool = items[0];
	assert.equal(tool.kind, "tool");
	if (tool.kind === "tool") {
		assert.equal(tool.toolName, "bash");
		assert.deepEqual(tool.args, { command: "ls" });
		assert.equal(tool.result?.isError, false);
	}
	const assistant = items[1];
	assert.equal(assistant.kind === "assistant" ? assistant.text : undefined, "the parser now accepts nbsp");
});

test("watch: a torn line is skipped instead of breaking the view", () => {
	const items = transcriptOf(['{"type":"turn_start"}', "{not json", "", "tail", JSON.stringify({ type: "message_end", message: { role: "assistant", content: "plain string" } })].join("\n"));
	assert.deepEqual(items.map((item) => item.kind), ["assistant"]);
});

test("watch: the transcript is bounded to its newest items", () => {
	const lines = Array.from({ length: 50 }, (_, index) =>
		JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "turn " + index }] } }),
	);
	const items = transcriptOf(lines.join("\n"), 5);
	assert.equal(items.length, 5);
	const last = items.at(-1);
	assert.equal(last?.kind === "assistant" ? last.text : undefined, "turn 49");
});

test("watch: the text form of a transcript is readable without any component", () => {
	const text = renderTranscriptText(transcriptOf(LOG), 40);
	assert.ok(text.some((line) => line.includes("→ bash")));
	assert.ok(text.some((line) => line.includes("the parser now accepts")));
	assert.ok(text.some((line) => line.includes("! a torn extension")));
	assert.ok(text.every((line) => line.length <= 41), "every line is clamped to the width");
});

test("watch: the dock installs once and redraws only when its rows change", () => {
	const dock = new DelegateDock();
	const installed = [];
	let renders = 0;
	const setWidget = (key, content) => installed.push({ key, content });
	assert.equal(dock.install(setWidget, "delegate", ["a"]), true, "the first install reports a change");
	assert.equal(dock.update(["a"]), false, "the same rows are not a redraw");
	assert.equal(dock.update(["a", "b"]), true, "new rows are");
	assert.equal(installed.length, 1, "the widget was installed exactly once");

	// The host hands the factory a terminal; a redraw asks that terminal to render.
	const component = installed[0].content({ requestRender: () => (renders += 1) });
	assert.deepEqual(component.render(), ["a", "b"]);
	assert.equal(renders, 0, "installing is not a render");
	dock.update(["a", "b", "c"]);
	assert.equal(renders, 1, "a changed row asks for a render");
	dock.clear(setWidget, "delegate");
	assert.equal(dock.current.length, 0);
	assert.equal(installed.at(-1)?.content, undefined, "clearing hides the widget");
});

test("watch: the overlay offers steering, cancel, and close", () => {
	const seen = { steer: [], cancelled: 0, closed: 0 };
	const overlay = new WatchOverlay({
		runId: "dl_watch_01",
		cwd: "/tmp",
		readLog: () => LOG,
		status: () => "running · 1/5 turns",
		onSteer: (text) => seen.steer.push(text),
		onCancel: () => (seen.cancelled += 1),
		done: () => (seen.closed += 1),
	});
	const rendered = overlay.render(80).join("\n");
	assert.match(rendered, /delegate watch · dl_watch_01 · running · 1\/5 turns/);
	assert.match(rendered, /the parser now accepts nbsp/);
	assert.match(rendered, /s steer · x cancel · q close/);

	overlay.handleInput("s");
	overlay.handleInput("use ");
	overlay.handleInput("node 22");
	assert.match(overlay.render(80).join("\n"), /steer> use node 22/);
	overlay.handleInput("\r");
	assert.deepEqual(seen.steer, ["use node 22"], "Enter sends the steering text");
	assert.match(overlay.render(80).join("\n"), /s steer · x cancel/, "and leaves steering mode");

	overlay.handleInput("s");
	overlay.handleInput("never mind");
	overlay.handleInput("\u001b");
	assert.deepEqual(seen.steer, ["use node 22"], "Esc drops the message");

	// Cancelling a live run is irreversible, so the first press arms it.
	overlay.handleInput("x");
	assert.equal(seen.cancelled, 0, "one press does not cancel");
	assert.match(overlay.render(80).join("\n"), /x again to cancel/);
	overlay.handleInput("t");
	assert.equal(seen.cancelled, 0, "another key disarms the cancel");

	overlay.handleInput("x");
	overlay.handleInput("x");
	assert.equal(seen.cancelled, 1, "the second press cancels");
	overlay.handleInput("q");
	assert.equal(seen.closed, 1);
});

test("watch: the overlay draws with the native components when they exist", () => {
	const drawn = [];
	class FakeAssistant {
		constructor(message) {
			this.message = message;
		}
		render(width) {
			drawn.push({ kind: "assistant", width });
			const text = this.message.content?.[0]?.text ?? "";
			return ["NATIVE " + text];
		}
	}
	class FakeTool {
		constructor(toolName, toolCallId, args) {
			this.toolName = toolName;
			this.toolCallId = toolCallId;
			this.args = args;
			this.result = undefined;
		}
		updateResult(result) {
			this.result = result;
		}
		render() {
			drawn.push({ kind: "tool" });
			return ["NATIVE TOOL " + this.toolName + (this.result?.isError ? " (error)" : "")];
		}
	}
	const overlay = new WatchOverlay({
		runId: "dl_watch_02",
		cwd: "/tmp",
		readLog: () => LOG,
		components: { AssistantMessageComponent: FakeAssistant, ToolExecutionComponent: FakeTool },
		onSteer() {},
		onCancel() {},
		done() {},
	});
	const rendered = overlay.render(80).join("\n");
	assert.match(rendered, /NATIVE the parser now accepts nbsp/);
	assert.match(rendered, /NATIVE TOOL bash/);
	assert.deepEqual(drawn.map((entry) => entry.kind), ["tool", "assistant"]);
});

test("watch: a component that cannot draw falls back to text instead of throwing", () => {
	class Broken {
		/** @returns {readonly string[]} */
		render() {
			throw new Error("this component cannot draw");
		}
	}
	const overlay = new WatchOverlay({
		runId: "dl_watch_03",
		cwd: "/tmp",
		readLog: () => LOG,
		// SAFETY: this component exists only to prove a throwing renderer is caught.
		components: /** @type {any} */ ({ AssistantMessageComponent: Broken, ToolExecutionComponent: Broken }),
		onSteer() {},
		onCancel() {},
		done() {},
	});
	const rendered = overlay.render(80).join("\n");
	assert.match(rendered, /the parser now accepts nbsp/, "the text fallback still shows the content");
});

test("watch: a host without a TUI gets the formatted logs", (t) => {
	const dir = tempDir(t, "watch-fallback");
	writeFileSync(join(dir, "control.jsonl"), [JSON.stringify({ type: "turn_start" }), JSON.stringify({ type: "tool_execution_start", toolName: "bash" })].join("\n"));
	writeFileSync(join(dir, "child.log"), "warning: a noisy child\n");
	const view = fallbackView(dir);
	assert.match(view, /turn_start/);
	assert.match(view, /→ bash/);
	assert.match(view, /child\.log \(tail\):/);
	assert.match(view, /warning: a noisy child/);
});

test("activity: a snapshot carries busy, live, and cumulative spend", () => {
	const registry = {
		sessionId: "activity-session",
		runningCount: 2,
		liveIds: () => ["dl_a", "dl_b"],
		list: () => [
			{ outcome: undefined, progress: { usage: { cost: 0.25 } } },
			{ outcome: { usage: { cost: 0.5 } }, progress: { usage: { cost: 0.1 } } },
		],
	};
	// SAFETY: the snapshot reads three members of the registry, which this stub
	// models exactly; a full registry would need live runs to exercise the rest.
	const snapshot = activitySnapshot(/** @type {any} */ (registry));
	assert.deepEqual(snapshot, { sessionId: "activity-session", busy: true, live: 2, costUsd: 0.75 });
	const idle = activitySnapshot(/** @type {any} */ ({ ...registry, runningCount: 0, liveIds: () => [] }));
	assert.equal(idle.busy, false);
	assert.equal(idle.costUsd, 0.75, "spend is cumulative, not only what is running");
});
