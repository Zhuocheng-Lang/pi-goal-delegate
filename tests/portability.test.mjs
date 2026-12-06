/**
 * Portability, capability, and contained-gate tests.
 *
 * Three failures this file pins:
 *
 * 1. A Bun-compiled `pi` reported its entry as `/$bunfs/root/pi.js`, which does
 *    not end in .js the way a real path does, so the launcher fell through to
 *    "no entry" and started the Pi CLI where a runtime was expected.
 * 2. A Pi upgrade could drop a surface this package calls, and the tools were
 *    registered anyway: the model found out by calling one.
 * 3. A verify command that timed out killed its shell and nothing else, so the
 *    test server it started kept the port.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { checkCapabilities, disabledMessage, SURFACES, surfaceList } from "../src/capabilities.ts";
import { runDoctor } from "../src/doctor.ts";
import { isStandaloneBunHost, isVirtualBundleEntry, nodeCommand, piCommand, retryWinSharingSync, writeJsonAtomic } from "../src/spawn.ts";
import { parseCimTable, parsePsTable, psTimeToMs, taggedPids } from "../src/identity.ts";
import { runVerification, verificationPassed, verificationTag } from "../src/verify.ts";
import { pidAlive, waitFor } from "./support.mjs";

const dirs = [];
after(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workDir() {
	const dir = mkdtempSync(join(tmpdir(), "delegate-portability-"));
	dirs.push(dir);
	return dir;
}

/** Restore a process-level value after the test, whatever the test does. */
function withEnv(t, name, value) {
	const before = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
	t.after(() => {
		if (before === undefined) delete process.env[name];
		else process.env[name] = before;
	});
}

/** A file the gate fixtures write, so a grandchild's pid is observable. */
function fixtureScript(dir, name, body) {
	const path = join(dir, name);
	writeFileSync(path, body);
	return path;
}

test("portability: a virtual bundle entry is recognised on POSIX and Windows", () => {
	assert.equal(isVirtualBundleEntry("/$bunfs/root/pi.js"), true);
	assert.equal(isVirtualBundleEntry("B:/~BUN/root/pi.js"), true);
	assert.equal(isVirtualBundleEntry("C:\\~BUN\\root\\pi.js"), true);
	assert.equal(isVirtualBundleEntry("/usr/local/bin/pi"), false);
	assert.equal(isVirtualBundleEntry("C:/tools/pi/pi.js"), false);
	assert.equal(isVirtualBundleEntry("/home/user/$bunfsx/pi.js"), false);
});

test("portability: a standalone binary launches the runtime with no bundle path", (t) => {
	withEnv(t, "PI_DELEGATE_PI_ENTRY", undefined);
	withEnv(t, "PI_DELEGATE_PI_COMMAND", undefined);
	const before = process.argv[1];
	process.argv[1] = "/$bunfs/root/pi.js";
	t.after(() => {
		process.argv[1] = before;
	});
	const launched = piCommand();
	assert.deepEqual(launched.prefix, [], "a virtual entry is not passed as an argument");
	assert.equal(launched.command, nodeCommand());
});

test("portability: a real script entry is still passed through", (t) => {
	withEnv(t, "PI_DELEGATE_PI_ENTRY", undefined);
	withEnv(t, "PI_DELEGATE_PI_COMMAND", undefined);
	const before = process.argv[1];
	process.argv[1] = "/opt/pi/dist/cli.js";
	t.after(() => {
		process.argv[1] = before;
	});
	assert.deepEqual(piCommand(), { command: nodeCommand(), prefix: ["/opt/pi/dist/cli.js"] });
});

test("portability: a standalone Bun host asks the binary for Bun behaviour", (t) => {
	withEnv(t, "PI_DELEGATE_NODE_COMMAND", undefined);
	assert.equal(isStandaloneBunHost(process.env, { bun: "1.2.0" }), true);
	assert.equal(isStandaloneBunHost(process.env, { node: "22.19.0" }), false);
	// An explicit Node runtime means the flag is noise: the supervisor is already
	// run by a JavaScript runtime, not by the Pi binary.
	assert.equal(isStandaloneBunHost({ PI_DELEGATE_NODE_COMMAND: "/usr/bin/node" }, { bun: "1.2.0" }), false);
	withEnv(t, "PI_DELEGATE_NODE_COMMAND", "/custom/node");
	assert.equal(nodeCommand(), "/custom/node");
});

test("portability: a Windows sharing conflict is retried, and nothing else is", () => {
	const attempts = [];
	const shared = retryWinSharingSync(
		() => {
			attempts.push(1);
			if (attempts.length < 3) throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
			return "written";
		},
		{ platform: "win32", sleepSync: () => {} },
	);
	assert.equal(shared, "written");
	assert.equal(attempts.length, 3);

	// POSIX has no sharing conflicts: the first failure is a real failure.
	let posixAttempts = 0;
	assert.throws(
		() =>
			retryWinSharingSync(
				() => {
					posixAttempts += 1;
					throw Object.assign(new Error("denied"), { code: "EPERM" });
				},
				{ platform: "linux", sleepSync: () => {} },
			),
		/denied/,
	);
	assert.equal(posixAttempts, 1);

	// A Windows error that is not a sharing conflict propagates immediately too.
	let otherAttempts = 0;
	assert.throws(
		() =>
			retryWinSharingSync(
				() => {
					otherAttempts += 1;
					throw Object.assign(new Error("no space"), { code: "ENOSPC" });
				},
				{ platform: "win32", sleepSync: () => {} },
			),
		/no space/,
	);
	assert.equal(otherAttempts, 1);
});

test("portability: a failed record write leaves no temporary behind", () => {
	const dir = workDir();
	// The target is a directory, so the atomic rename cannot succeed.
	const target = join(dir, "record.json");
	assert.equal(spawnSync(process.execPath, ["-e", `require("node:fs").mkdirSync(${JSON.stringify(target)})`]).status, 0);
	const result = writeJsonAtomic(target, { version: 1 });
	assert.equal(result.ok, false);
	assert.equal(existsSync(`${target}.${process.pid}.tmp`), false, "the temporary file is removed");
});

test("portability: every tier 0 surface present enables registration", () => {
	const api = { on() {}, registerTool() {}, sendMessage() {}, setActiveTools() {} };
	const modules = {
		"@earendil-works/pi-coding-agent": { AssistantMessageComponent: class {}, ToolExecutionComponent: class {} },
	};
	const ui = { custom() {}, setWidget() {} };
	const report = checkCapabilities({ modules, api, ui });
	assert.deepEqual(report.missing, []);
	assert.equal(report.execution, true);
	assert.equal(report.ui, true);
	assert.deepEqual(report.messages, []);
});

test("portability: a missing execution surface refuses registration by name", () => {
	const api = { on() {}, sendMessage() {}, setActiveTools() {} };
	const report = checkCapabilities({ api });
	assert.equal(report.execution, false);
	assert.deepEqual(report.missingNames, ["ExtensionAPI.registerTool"]);
	const message = disabledMessage(report);
	assert.ok(message, "the refusal is a message, not a silent return");
	assert.match(message, /ExtensionAPI\.registerTool/);
	assert.match(message, /delegate disabled/);
});

test("portability: a missing UI surface degrades only the watch view", () => {
	const api = { on() {}, registerTool() {}, sendMessage() {}, setActiveTools() {} };
	const modules = { "@earendil-works/pi-coding-agent": { AssistantMessageComponent: class {} } };
	const ui = { custom() {}, setWidget() {} };
	const report = checkCapabilities({ modules, api, ui });
	assert.equal(report.execution, true, "the tools still work");
	assert.equal(report.ui, false, "the native watch view does not");
	assert.equal(disabledMessage(report), undefined, "no registration refusal");
	assert.match(report.messages[0] ?? "", /native watch view/);
	assert.match(report.messages[0] ?? "", /ToolExecutionComponent/);
});

test("portability: a surface that cannot be probed yet is not reported missing", () => {
	const api = { on() {}, registerTool() {}, sendMessage() {}, setActiveTools() {} };
	const report = checkCapabilities({ api });
	assert.deepEqual(report.missing, [], "no module or ui was offered to probe");
	assert.equal(report.execution, true);
	assert.equal(report.ui, true);
});

test("portability: the surface list is the documented set", () => {
	const tier0 = SURFACES.filter((surface) => surface.tier === 0).map((surface) => surface.name).sort();
	const tier2 = SURFACES.filter((surface) => surface.tier === 2).map((surface) => `${surface.where}.${surface.name}`).sort();
	assert.deepEqual(tier0, ["on", "registerTool", "sendMessage", "setActiveTools"].sort());
	assert.deepEqual(tier2, ["@earendil-works/pi-coding-agent.AssistantMessageComponent", "@earendil-works/pi-coding-agent.ToolExecutionComponent", "ui.custom", "ui.setWidget"]);
	assert.equal(surfaceList([{ tier: 0, where: "ui", name: "custom" }]), "ui.custom");
});

test("portability: the doctor names a standalone bundle instead of a missing file", (t) => {
	const before = process.argv[1];
	process.argv[1] = "/$bunfs/root/pi.js";
	t.after(() => {
		process.argv[1] = before;
	});
	const report = runDoctor({ root: workDir() });
	const launcher = report.checks.find((check) => check.name === "launcher");
	assert.ok(launcher);
	assert.equal(launcher.level, "ok", launcher.detail);
	assert.match(launcher.detail, /standalone bundle/);
});

test("portability: a macOS ps table gives identity, CPU time, and tags", () => {
	const table = [
		"  101   1 Thu Dec  4 12:25:00 2025 00:01.25 Ss   /sbin/launchd",
		"  202 101 Thu Dec  4 12:25:03 2025 00:00.10 S    /usr/bin/worker PI_DELEGATE_RUN=dl_abc_1 PATH=/bin",
		"  303 202 Thu Dec  4 12:25:04 2025 1-02:03:04 Z   <defunct>",
	].join("\n");
	const rows = parsePsTable(table);
	assert.equal(rows.length, 2, "a zombie cannot act and is not a survivor");
	assert.equal(rows[0].pid, 101);
	assert.equal(rows[0].ppid, 1);
	assert.equal(rows[1].tag, "dl_abc_1", "the environment ps appends is where a tag lives");
	assert.equal(rows[1].cpuMs, 100);
	assert.equal(rows[0].cpuMs, 1250);
	assert.equal(new Date(rows[0].start).getUTCFullYear(), 2025);
	assert.equal(psTimeToMs("1-02:03:04"), 93_784_000);
	assert.equal(psTimeToMs("garbage"), undefined);
});

test("portability: a Windows CIM table gives creation-time identities", () => {
	const stdout = [
		"4\t0\t133900000000000000\t",
		"900\t4\t133900000012345678\tC:\\Windows\\explorer.exe",
		"\t\t\t",
	].join("\r\n");
	const rows = parseCimTable(stdout);
	assert.equal(rows.length, 2);
	assert.equal(rows[1].pid, 900);
	assert.equal(rows[1].ppid, 4);
	// .NET ticks converted to milliseconds stay inside the safe integer range,
	// where a raw tick count would silently lose precision.
	assert.equal(rows[1].start, 13_390_000_001_234);
	assert.ok(Number.isSafeInteger(rows[1].start));
});

test("portability: a passing gate reports its tree gone", async () => {
	const dir = workDir();
	const record = await runVerification({ command: "exit 0", cwd: dir, timeoutMs: 10_000, runId: "dl_gate_ok" });
	assert.equal(verificationPassed(record), true);
	assert.equal(record.containment, "gone");
	assert.deepEqual(record.leakedPids, []);
	assert.equal(record.exitCode, 0);
});

test("portability: a gate whose shell dies does not leave its grandchild running", async (t) => {
	if (process.platform === "win32") {
		t.skip("the fixture is a POSIX shell script");
		return;
	}
	const dir = workDir();
	const pidFile = join(dir, "grandchild.pid");
	const script = fixtureScript(
		dir,
		"leaky.sh",
		[
			"#!/bin/sh",
			// A grandchild that holds a port and outlives its parent: exactly the
			// shape a killed shell leaves behind.
			`node -e 'setInterval(() => {}, 1000)' & echo $! > ${pidFile}`,
			"wait",
			"",
		].join("\n"),
	);
	const record = await runVerification({
		command: `sh ${script}`,
		cwd: dir,
		timeoutMs: 400,
		runId: "dl_gate_leak",
		side: "parent",
	});
	assert.equal(record.timedOut, true, "the gate hit its timeout");
	assert.equal(verificationPassed(record), false, "a timed-out gate is not a pass");
	const pid = Number(readFileSync(pidFile, "utf8").trim());
	assert.ok(pid > 0);
	await waitFor(() => !pidAlive(pid), { label: "the gate's grandchild to be fenced" });
	assert.deepEqual(record.leakedPids, [], "nothing survived the fence");
	assert.equal(record.containment, "gone");
	assert.deepEqual(taggedPids(verificationTag({ runId: "dl_gate_leak", side: "parent" })), []);
});

test("portability: the gate tree carries its own containment tag", async (t) => {
	if (process.platform === "win32") {
		t.skip("printenv is POSIX");
		return;
	}
	const record = await runVerification({
		command: "printenv PI_DELEGATE_RUN",
		cwd: workDir(),
		timeoutMs: 10_000,
		runId: "dl_gate_tag",
		side: "child",
		attempt: 2,
	});
	assert.equal(record.exitCode, 0);
	assert.equal(record.output, "dl_gate_tag:verify:child:2", "the tag names the run, the side and the attempt");
});

test("portability: a record that names a leak is not a pass", () => {
	const base = { command: "pnpm test", durationMs: 10, timedOut: false, signal: null, output: "" };
	assert.equal(verificationPassed({ ...base, exitCode: 0, leakedPids: [] }), true);
	assert.equal(verificationPassed({ ...base, exitCode: 0, leakedPids: [4242] }), false, "a green result from a machine that is still busy is not a pass");
	assert.equal(verificationPassed({ ...base, exitCode: 1 }), false);
	assert.equal(verificationPassed({ ...base, exitCode: null }), false);
	assert.equal(verificationPassed({ ...base, exitCode: 0, timedOut: true }), false);
	assert.equal(verificationPassed(undefined), false);
});
