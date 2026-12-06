/**
 * Containment tests: what a cancellation proved, and what it could not prove.
 *
 * The bug this suite pins: `verifyGone` returned `{ gone: true }` when nothing
 * was observable, so a platform without procfs reported "Process tree verified
 * gone" about a child it had never killed. Absence of an observation is not
 * proof of absence, and the verdict type now says so.
 *
 * Every case here runs on Linux, macOS and Windows. That is deliberate: the
 * macOS CI job runs this file alone, because the platform it exercises is the
 * one the old code lied about.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { test } from "node:test";

import { isFailure, isTerminal, verifiedStatus } from "../src/contract.ts";
import {
	containmentVerdict,
	observability,
	observabilityFor,
	procfsAvailable,
	probeGroup,
	probePid,
	verifyGone,
} from "../src/identity.ts";
import { readMetaFile, startRun, stateExit } from "../src/run.ts";
import { runPaths } from "../src/spawn.ts";
import { delegateEnv, projectDir, reapTagged, waitFor } from "./support.mjs";

const POSIX = process.platform !== "win32";

test("containment: an empty survivor set is only proof when an observation was possible", () => {
	assert.equal(containmentVerdict([], "full"), "gone");
	assert.equal(containmentVerdict([], "partial"), "gone", "signal 0 is a real observation");
	assert.equal(containmentVerdict([], "none"), "unproven", "no observation is not an absence");
	assert.equal(containmentVerdict([42], "full"), "leaked");
	assert.equal(containmentVerdict([42], "none"), "leaked", "a survivor outranks an unproven platform");
});

test("containment: how much of the tree a platform exposes", () => {
	// Windows reads one CIM Win32_Process snapshot: identity (pid, creation
	// time) and the descendant walk are real observations, while environment
	// blocks of other processes are unreadable, so it is partial and not full.
	assert.equal(observabilityFor("win32"), "partial");
	// macOS reads the whole table with ps -E, including environments: identity,
	// tag scan and descendant walk all work there.
	assert.equal(observabilityFor("darwin"), "full");
	// Linux reads procfs: identity, tags, the descendant walk and groups.
	assert.equal(observabilityFor("linux"), "full");
	assert.equal(observabilityFor(/** @type {NodeJS.Platform} */ ("aix")), "none", "an unknown platform claims nothing");
	// The host may claim less than its platform class: a Linux whose procfs
	// cannot be read reports "none" rather than a view it did not make. Every
	// other platform answers exactly as its class does, because only Linux has
	// a probe that can fail.
	assert.equal(observability(), process.platform === "linux" && !procfsAvailable() ? "none" : observabilityFor());
});

test("containment: a live pid reads alive and a reaped pid reads gone", async () => {
	assert.equal(probePid(process.pid), "alive", "the test process is alive by definition");
	const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
	const pid = child.pid;
	assert.ok(pid);
	await once(child, "close");
	await waitFor(() => probePid(pid) === "gone", { label: "the reaped child to read gone" });
	assert.equal(probePid(0), "unknown", "a pid that cannot exist names no process");
	assert.equal(probeGroup(undefined), "unknown", "an absent group is not an observation");
	assert.equal(probeGroup(1), "unknown", "pid 1 is refused, never probed");
});

test("containment: a tag nobody carries proves nothing is left", () => {
	const tag = "dl_containment_" + process.pid + "_" + Date.now().toString(36);
	const verdict = verifyGone(tag, [], []);
	assert.deepEqual(verdict.remaining, [], "no process carries a tag that was never used");
	// The tag was never used, so no process can carry it. Whether that is proof
	// depends on the platform, and the verdict says which one this is.
	if (verdict.observability === "none") assert.equal(verdict.verdict, "unproven");
	else assert.equal(verdict.verdict, "gone");
});

test("containment: cancel proves the tree gone when the platform can see it", async (t) => {
	delegateEnv(t, { name: "containment", fake: "nap" });
	const cwd = projectDir(t, "containment");
	const handle = await startRun({
		goal: "a child that must not outlive its cancel",
		maxTurns: 5,
		timeoutMinutes: 5,
		model: "faux/faux-1",
		modelSource: "explicit",
		thinking: "off",
		cwd,
		scope: "session",
		sessionId: "session-containment",
		inlineSettleMs: 0,
	});
	reapTagged(t, handle.runId);
	// The child announces itself with a turn_start record, so this waits for the
	// run to be really running rather than for a fixed delay.
	await waitFor(() => handle.progress.turns > 0, { label: "the child to start a turn" });

	const meta = readMetaFile(handle.runId);
	if (POSIX) {
		// The group handle comes from spawn(detached: true), not from procfs: this
		// is the whole reason a cancel works off Linux.
		assert.equal(typeof meta?.pgid, "number", "a detached supervisor leads its group");
		assert.equal(meta?.pgid, meta?.identity?.pid ?? meta?.pgid, "the supervisor's pid is its process group id");
	}

	const outcome = await handle.cancel("abort", 0);
	assert.equal(outcome.status, "aborted");
	assert.ok(existsSync(runPaths(handle.runId).state), "the supervisor sealed its record");
	assert.ok(stateExit(runPaths(handle.runId)), "and that record carries the exit");
	assert.ok(
		["gone", "unproven"].includes(outcome.containmentVerdict),
		"a cancel never reports a leak here: verdict=" +
			String(outcome.containmentVerdict) +
			" leaked=" +
			JSON.stringify(outcome.leakedPids ?? []) +
			" group=" +
			String(meta?.pgid) +
			" probe=" +
			String(meta?.pgid ? probeGroup(meta.pgid) : "no-group") +
			" exit=" +
			JSON.stringify(stateExit(runPaths(handle.runId)) ?? null),
	);
	if (outcome.containmentVerdict === "unproven") {
		assert.equal(process.platform, "win32", "only a platform with no process table may say unproven");
	}
	if (POSIX && meta?.pgid) {
		// The real question: is the tree actually gone? Ask the kernel directly.
		await waitFor(() => probeGroup(meta.pgid) !== "alive", { label: "the process group to disappear" });
		assert.equal(probeGroup(meta.pgid), "gone");
	}
	assert.equal(outcome.verified, "not-run", "no verify command was given");
	assert.deepEqual(outcome.leakedPids ?? [], [], "nothing survived");
});

test("containment: a turn limit and a no_progress verdict are failures, not successes", () => {
	// The bug: only error/aborted/timeout/lost counted, so an orchestrator that
	// branched on isError read a stalled run as a delivered delegation.
	/** @type {import("../src/contract.ts").RunStatus[]} */
	const failures = ["no_progress", "limit", "unverified", "timeout", "aborted", "error", "lost"];
	for (const status of failures) {
		assert.equal(isFailure(status), true, status + " is a failure");
	}
	/** @type {import("../src/contract.ts").RunStatus[]} */
	const outcomes = ["complete", "blocked"];
	for (const status of outcomes) {
		assert.equal(isFailure(status), false, status + " is an outcome the child chose");
	}
	assert.equal(isTerminal("unverified"), true, "an unverified completion ends the run");
	assert.equal(isTerminal("running"), false);
});

test("containment: a failed verify command downgrades a completion", () => {
	assert.equal(verifiedStatus("complete", false), "unverified");
	assert.equal(verifiedStatus("complete", true), "complete");
	assert.equal(verifiedStatus("complete", "not-run"), "complete", "unverified-by-default is still a completion");
	assert.equal(verifiedStatus("limit", false), "limit", "only a completion claim can be contradicted");
});
