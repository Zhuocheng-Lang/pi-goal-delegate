/**
 * Real installation checks against temporary filesystem layouts.
 * No child process and no model: these tests exercise the probe itself.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { runDoctor, startupWarning } from "../src/doctor.ts";
import { tempDir } from "./support.mjs";

const windows = process.platform === "win32";
const permissionsUnavailable = windows || (typeof process.geteuid === "function" && process.geteuid() === 0);

function runRootCheck(root) {
	const report = runDoctor({ root });
	const check = report.checks.find((entry) => entry.name === "run root");
	assert.ok(check, "the report contains its run-root check");
	return check;
}

test("doctor: a missing root with a creatable ancestor is only a warning", (t) => {
	const base = tempDir(t, "delegate-doctor-missing-ok");
	const root = join(base, "missing", "delegate");
	assert.equal(runRootCheck(root).level, "warn");
	assert.equal(startupWarning(root), undefined);
	assert.deepEqual(readdirSync(base), [], "the ancestor probe is removed");
});

test("doctor: a missing root below a read-only ancestor fails before the first start", { skip: permissionsUnavailable }, (t) => {
	const base = tempDir(t, "delegate-doctor-missing-denied");
	const parent = join(base, "parent");
	mkdirSync(parent);
	const root = join(parent, "missing", "delegate");
	chmodSync(parent, 0o500);
	try {
		assert.equal(runRootCheck(root).level, "fail");
		assert.match(startupWarning(root) ?? "", /not writable/);
		assert.throws(() => mkdirSync(root, { recursive: true }), /EACCES|EPERM/);
	} finally {
		chmodSync(parent, 0o700);
	}
});

test("doctor: a probe never truncates or removes an existing file", (t) => {
	const root = tempDir(t, "delegate-doctor-existing-probe");
	const existing = join(root, ".doctor-probe");
	writeFileSync(existing, "user-data");
	assert.equal(runRootCheck(root).level, "ok");
	assert.equal(readFileSync(existing, "utf8"), "user-data");
	assert.deepEqual(readdirSync(root), [".doctor-probe"], "the unique temporary probe is removed");
});

test("doctor: a stale probe cannot make a read-only root look writable", { skip: permissionsUnavailable }, (t) => {
	const root = tempDir(t, "delegate-doctor-stale-probe");
	const existing = join(root, ".doctor-probe");
	writeFileSync(existing, "user-data");
	chmodSync(root, 0o500);
	try {
		assert.equal(runRootCheck(root).level, "fail");
		assert.match(startupWarning(root) ?? "", /not writable/);
	} finally {
		chmodSync(root, 0o700);
	}
	assert.equal(readFileSync(existing, "utf8"), "user-data");
});

test("doctor: a symlink to a writable directory is a valid run root", { skip: windows }, (t) => {
	const base = tempDir(t, "delegate-doctor-symlink");
	const real = join(base, "real");
	const link = join(base, "link");
	mkdirSync(real);
	symlinkSync(real, link, "dir");
	assert.equal(runRootCheck(link).level, "ok");
	assert.equal(startupWarning(link), undefined);
	mkdirSync(join(link, "new-run"));
	writeFileSync(join(link, "new-run", "record.json"), "ok");
	assert.equal(readFileSync(join(real, "new-run", "record.json"), "utf8"), "ok");
});
