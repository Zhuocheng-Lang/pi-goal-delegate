/**
 * Supervisor tests: the detached owner of a child leaves under its own control.
 *
 * The supervisor used to end by signalling SIGKILL to itself. These tests pin
 * the contract that replaced it: a sealed exit record, then a normal process
 * exit with a status code, never a terminating signal.
 *
 * The owner watch is the other half of the contract. fd 3 is the only handle Pi
 * keeps on a run: EOF means the owning Pi died and the tree must go. Arbitrary
 * bytes are not a release protocol; reload keeps supervisor ownership unchanged.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { taggedPids } from "../src/identity.ts";
import { SUPERVISOR_PATH } from "../src/spawn.ts";
import { NAP_MARKER, pidAlive, reapTagged, tempDir, waitFor } from "./support.mjs";

/** A child that starts a grandchild and then does nothing, like a real child. */
const CHILD_WITH_GRANDCHILD = `
const { spawn } = require("node:child_process");
spawn("sleep", ["` + NAP_MARKER + `"], { stdio: "ignore" });
setInterval(() => {}, 1000);
`;

let nextTag = 0;

/**
 * Run one supervisor.
 *
 * A watched supervisor is spawned detached, exactly as production does it: the
 * kill(2) that the owner watch falls back to addresses a process group, and a
 * supervisor in the test's own group has no group of its own to kill.
 */
function startSupervisor(t, argv, options = {}) {
	const { watch = false, capBytes = 4096 } = options;
	const dir = tempDir(t, "delegate-supervisor");
	// The supervisor reads the child command out of the spec, which is the same
	// record the parent wrote at admission.
	writeFileSync(join(dir, "spec.json"), JSON.stringify({ version: 1, runId: "dl_supervisor_00", goal: "g", child: argv }));
	const tag = "dl_supervisor_" + process.pid + "_" + (nextTag += 1);
	reapTagged(t, tag);
	const child = spawn(process.execPath, [SUPERVISOR_PATH, dir, String(capBytes), watch ? "1" : "0", tmpdir()], {
		detached: watch,
		stdio: ["ignore", "ignore", "ignore", "pipe"],
		env: { ...process.env, PI_DELEGATE_RUN: tag },
	});
	t.after(() => {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			// already gone, or never had its own group
		}
		try {
			child.kill("SIGKILL");
		} catch {
			// already gone
		}
	});
	const exited = once(child, "close").then(([code, signal]) => ({ code, signal }));
	return {
		dir,
		child,
		tag,
		owner: /** @type {import("node:stream").Writable} */ (child.stdio[3]),
		exited,
		state() {
			try {
				return JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
			} catch {
				return undefined;
			}
		},
		exitRecord() {
			return this.state()?.exit;
		},
	};
}

/** Live pids in this supervisor's tag whose command line carries the marker. */
function grandchildren(tag) {
	const found = [];
	for (const pid of taggedPids(tag)) {
		try {
			if (readFileSync("/proc/" + pid + "/cmdline", "utf8").includes(NAP_MARKER)) found.push(pid);
		} catch {
			// exited between the scan and the read
		}
	}
	return found;
}

test("supervisor: a normal child leaves a sealed record and exit code 0", async (t) => {
	const run = startSupervisor(t, { command: process.execPath, args: ["-e", "process.exit(0)"] });
	const { code, signal } = await run.exited;
	assert.equal(signal, null, "the supervisor does not kill itself");
	assert.equal(code, 0);
	const exit = run.exitRecord();
	assert.equal(exit.exitCode, 0);
	assert.equal(exit.signal, null);
});

test("supervisor: a child that fails is still an orderly supervisor exit", async (t) => {
	const run = startSupervisor(t, { command: process.execPath, args: ["-e", "process.exit(3)"] });
	const { code, signal } = await run.exited;
	assert.equal(signal, null);
	assert.equal(code, 0, "the child failed; the supervisor did its job");
	assert.equal(run.exitRecord().exitCode, 3, "the child's code is recorded, not invented");
});

test("supervisor: a command that cannot start is recorded and reported", async (t) => {
	const run = startSupervisor(t, { command: "definitely-not-a-real-command-xyz", args: [] });
	const { code, signal } = await run.exited;
	assert.equal(signal, null);
	assert.equal(code, 1, "a supervisor that could not run the child says so");
	assert.match(String(run.exitRecord()?.error), /ENOENT|not found/i);
});

test("supervisor: a missing spec is recorded and reported", async (t) => {
	const dir = tempDir(t, "delegate-supervisor-bad");
	const child = spawn(process.execPath, [SUPERVISOR_PATH, dir, "4096", "0", tmpdir()], {
		stdio: ["ignore", "ignore", "ignore", "pipe"],
	});
	const [code, signal] = await once(child, "close");
	assert.equal(signal, null);
	assert.equal(code, 1);
	const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
	assert.match(String(state.exit.error), /cannot read the child command/);
});

test("supervisor: one record answers liveness and exit", async (t) => {
	const run = startSupervisor(t, { command: process.execPath, args: ["-e", "process.exit(0)"] });
	await run.exited;
	const state = run.state();
	assert.equal(state.version, 1, "the record carries the format version it was written in");
	assert.equal(state.supervisor.pid, run.child.pid, "the supervisor names itself");
	assert.equal(typeof state.sealedAt, "number", "the record says when it was sealed");
	assert.equal(state.exit.exitCode, 0);
	// The three files it replaced are gone, not written alongside it: two writers
	// of the same fact is how they disagree.
	for (const legacy of ["exit.json", "pid.json", "log-cap.json"]) {
		assert.throws(() => readFileSync(join(run.dir, legacy)), /ENOENT/, legacy + " is not written any more");
	}
});

test("supervisor: the log cap stops writing but keeps draining", async (t) => {
	const script = "process.stdout.write('x'.repeat(20000)); process.stderr.write('y'.repeat(5000));";
	const run = startSupervisor(t, { command: process.execPath, args: ["-e", script] }, { capBytes: 1024 });
	const { code } = await run.exited;
	assert.equal(code, 0, "a capped stream is not a failed run");
	assert.equal(run.exitRecord().exitCode, 0);
	assert.equal(readFileSync(join(run.dir, "child.jsonl")).length, 1024, "the log stops at the cap");
	assert.equal(readFileSync(join(run.dir, "child.log")).length, 1024, "the other stream is capped on its own account");
	const state = run.state();
	assert.deepEqual([...state.capped].sort(), ["stderr", "stdout"], "both capped streams are named in the one record");
	assert.equal(state.capBytes, 1024);
	assert.equal(typeof state.capReachedAt, "number");
});

test("supervisor: compact control events survive the raw stdout cap", async (t) => {
	const script = `
		console.log('x'.repeat(20000));
		for (let index = 0; index < 2; index += 1) {
			console.log(JSON.stringify({ type: 'turn_start' }));
			console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }], usage: { input: 5, output: 2, totalTokens: 7, cost: { total: 0.25 } } } }));
		}
	`;
	const run = startSupervisor(t, { command: process.execPath, args: ["-e", script] }, { capBytes: 64 });
	await run.exited;
	assert.equal(readFileSync(join(run.dir, "child.jsonl")).length, 64, "the payload log is capped");
	const control = readFileSync(join(run.dir, "control.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
	assert.equal(control.filter((event) => event.type === "turn_start").length, 2, "turn accounting continues after the raw cap");
	const usage = control.filter((event) => event.type === "message_end").map((event) => event.message.usage);
	assert.equal(usage.length, 2);
	assert.equal(usage[0].cost.total, 0.25);
	assert.ok(readFileSync(join(run.dir, "control.jsonl"), "utf8").length < 5000, "large payloads are not copied into the control stream");
});

test("supervisor: control events survive a split character, string content, and a missing final newline", async (t) => {
	// One pipe chunk can divide a multi-byte character in half. Decoding each
	// chunk on its own turns both halves into U+FFFD, which corrupts lastText and
	// the call signature the repetition breaker compares. The last record is
	// written without a newline, which is the record an unflushed buffer loses.
	const script = [
		"const line = (record) => Buffer.from(JSON.stringify(record) + '\\n', 'utf8');",
		"const message = line({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '中文 ok' }], usage: { input: 3, output: 2, totalTokens: 5, cost: { total: 0.125 } } } });",
		"const at = message.indexOf(Buffer.from('中', 'utf8'));",
		"process.stdout.write(message.subarray(0, at + 1));",
		"setTimeout(() => {",
		"  process.stdout.write(message.subarray(at + 1));",
		"  process.stdout.write(line({ type: 'message_end', message: { role: 'assistant', content: 'plain string answer' } }));",
		"  process.stdout.write(Buffer.from(JSON.stringify({ type: 'turn_start' }), 'utf8'));",
		"}, 50);",
	].join("\n");
	const run = startSupervisor(t, { command: process.execPath, args: ["-e", script] });
	const { code } = await run.exited;
	assert.equal(code, 0);
	const control = readFileSync(join(run.dir, "control.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((entry) => JSON.parse(entry));
	const messages = control.filter((event) => event.type === "message_end").map((event) => event.message);
	assert.equal(messages[0].content[0].text, "中文 ok", "a character split across chunks is decoded, not replaced");
	assert.equal(messages[0].usage.cost.total, 0.125, "the accounting that rides with it survives too");
	assert.deepEqual(messages[1].content, [{ type: "text", text: "plain string answer" }], "a string message is not dropped");
	assert.equal(control.at(-1)?.type, "turn_start", "the last record, written without a newline, is flushed");
});

test("supervisor: losing the owner takes the whole tree down", { skip: process.platform !== "linux" }, async (t) => {
	const script = join(tempDir(t, "delegate-supervisor-child"), "child.cjs");
	writeFileSync(script, CHILD_WITH_GRANDCHILD);
	const run = startSupervisor(t, { command: process.execPath, args: [script] }, { watch: true });
	const grandchild = await waitFor(() => grandchildren(run.tag)[0], { label: "the grandchild to start" });
	assert.ok(pidAlive(grandchild));

	// EOF on fd 3 is what an owning Pi leaves behind when it dies.
	run.owner.destroy();
	const { code, signal } = await run.exited;
	assert.equal(signal, null, "the supervisor still leaves by exit code, not by signal");
	assert.equal(code, 0);
	const exit = run.exitRecord();
	assert.match(String(exit.signal), /SIGTERM|SIGKILL/, "the child's death by signal is recorded");
	await waitFor(() => !pidAlive(grandchild), { label: "the grandchild to be killed" });
	assert.deepEqual(grandchildren(run.tag), [], "no descendant outlived the owner");
});

test("supervisor: owner bytes are not a protocol, only EOF is", { skip: process.platform !== "linux" }, async (t) => {
	const script = join(tempDir(t, "delegate-supervisor-child"), "child.cjs");
	writeFileSync(script, CHILD_WITH_GRANDCHILD);
	const run = startSupervisor(t, { command: process.execPath, args: [script] }, { watch: true });
	const grandchild = await waitFor(() => grandchildren(run.tag)[0], { label: "the grandchild to start" });

	run.owner.write("keep-alive\n");
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.ok(pidAlive(grandchild), "arbitrary bytes on fd 3 do not end the run");

	run.owner.destroy();
	const { code, signal } = await run.exited;
	assert.equal(signal, null);
	assert.equal(code, 0);
	assert.match(String(run.exitRecord().signal), /SIGTERM|SIGKILL/, "the tree ends when the owner goes away");
	await waitFor(() => !pidAlive(grandchild), { label: "the grandchild to be killed" });
});

test("supervisor: an EOF after the child finished does not rewrite its exit record", async (t) => {
	const run = startSupervisor(
		t,
		{ command: process.execPath, args: ["-e", "setTimeout(() => process.exit(0), 100)"] },
		{ watch: true },
	);
	// Let the child finish on its own before the owner disappears.
	await new Promise((resolve) => setTimeout(resolve, 400));
	run.owner.destroy();
	const { code, signal } = await run.exited;
	assert.equal(signal, null);
	assert.equal(code, 0);
	assert.equal(run.exitRecord().exitCode, 0, "the child's own exit is recorded, not a cancellation");
});
