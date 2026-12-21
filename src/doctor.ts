/**
 * doctor.ts - the installation and health self-check.
 *
 * Three failures motivated this module, and all three were silent:
 *
 * 1. The extension was installed through a symlink whose target moved. Pi
 *    dropped the extension, no tool existed, and nothing said so for six days.
 * 2. The run-record root became unwritable. A start would fail, but only when
 *    somebody tried one, and the message was about a path rather than a cause.
 * 3. Records were removed by retention, which is observable only after the fact:
 *    a run was "gone" and nobody knew whether it had ever existed.
 *
 * Every check answers one question with `ok`, `warn` or `fail`. A `fail` is an
 * installation that will not work; a `warn` is a working installation with
 * something to know. The same checks run at `session_start` for the one failure
 * that has to be announced before it costs anything.
 */

import { randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatDuration, isTerminal, MAX_MAX_LIVE, MAX_MAX_TURNS, MAX_TIMEOUT_MINUTES, SPEC_ENV } from "./contract.ts";
import { observability, supportsFence } from "./identity.ts";
import { maxCostUsd, maxLive, type RunRegistry } from "./registry.ts";
import { scanRetention } from "./retention.ts";
import { isStandaloneBunHost, isVirtualBundleEntry, delegateRoot, piCommand } from "./spawn.ts";
import { gitAvailable } from "./worktree.ts";

export type CheckLevel = "ok" | "warn" | "fail";

export interface DoctorCheck {
	/** Stable short name, padded into the report. */
	name: string;
	level: CheckLevel;
	/** What was measured, on one line. */
	detail: string;
	/** What to do about a warn or a fail. */
	hint?: string;
}

export interface DoctorReport {
	checks: DoctorCheck[];
	/** No check failed. A warning is a working installation. */
	ok: boolean;
}

export interface DoctorInput {
	/** The session registry, when this runs inside a session. */
	registry?: RunRegistry;
	sessionId?: string;
	cwd?: string;
	/** This process is a delegated child rather than a session. */
	isChild?: boolean;
	/** The run root to check. Defaults to the environment's delegate root. */
	root?: string;
}

/** Where this module lives, and therefore where the package it belongs to lives. */
function packageRoot(): string {
	return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

/**
 * Whether a directory accepts the same create, write and unlink a start needs.
 *
 * The name is unique and opened exclusively: a health check must never truncate
 * or remove an existing file, including a probe left by another process.
 */
function probeWritable(root: string): { ok: boolean; detail: string } {
	try {
		// Follow a symlink to a directory: the start path follows it too.
		const stats = statSync(root);
		if (!stats.isDirectory()) return { ok: false, detail: root + " is not a directory" };
	} catch (error) {
		return { ok: false, detail: "cannot inspect " + root + ": " + (error as Error).message };
	}
	const probe = join(root, ".doctor-probe-" + process.pid + "-" + randomUUID());
	let fd: number | undefined;
	let created = false;
	let problem: string | undefined;
	try {
		fd = openSync(probe, "wx", 0o600);
		created = true;
		writeFileSync(fd, "probe");
	} catch (error) {
		problem = "cannot create and write a record: " + (error as Error).message;
	}
	if (fd !== undefined) {
		try {
			closeSync(fd);
		} catch (error) {
			problem ??= "cannot close the probe: " + (error as Error).message;
		}
	}
	if (created) {
		try {
			unlinkSync(probe);
		} catch (error) {
			problem ??= "cannot remove the probe: " + (error as Error).message;
		}
	}
	if (problem) return { ok: false, detail: problem };
	return { ok: true, detail: "probed with an exclusive create and an unlink" };
}

/** Probe the nearest existing path entry when the run root itself is missing. */
function probeCreatable(root: string): { ok: boolean; detail: string } {
	let candidate = resolve(root);
	while (true) {
		try {
			// lstat detects a broken symlink as an existing but unusable path entry.
			lstatSync(candidate);
			return probeWritable(candidate);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT") {
				return { ok: false, detail: "cannot inspect " + candidate + ": " + (error as Error).message };
			}
			const parent = dirname(candidate);
			if (parent === candidate) return { ok: false, detail: "no existing ancestor of " + root + " can be inspected" };
			candidate = parent;
		}
	}
}

function probeRunRoot(root: string): { ok: boolean; detail: string } {
	return existsSync(root) ? probeWritable(root) : probeCreatable(root);
}

/** The package manifest, and whether the entries it declares still resolve. */
function checkManifest(): DoctorCheck {
	const root = packageRoot();
	const path = join(root, "package.json");
	let manifest: {
		name?: unknown;
		version?: unknown;
		pi?: { extensions?: unknown; skills?: unknown };
	};
	try {
		manifest = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		return { name: "manifest", level: "fail", detail: "package.json is unreadable: " + (error as Error).message };
	}
	const name = typeof manifest.name === "string" ? manifest.name : "(unnamed)";
	const version = typeof manifest.version === "string" ? manifest.version : "(no version)";
	const extensions = Array.isArray(manifest.pi?.extensions) ? manifest.pi.extensions : [];
	const skills = Array.isArray(manifest.pi?.skills) ? manifest.pi.skills : [];
	const missing = [...extensions, ...skills]
		.filter((entry): entry is string => typeof entry === "string")
		.map((entry) => resolve(root, entry))
		.filter((entry) => !existsSync(entry));
	if (missing.length > 0) {
		return {
			name: "manifest",
			level: "fail",
			detail: name + " " + version + " declares " + missing.map((entry) => resolve(root, entry)).join(", ") + " which do not exist",
			hint: "reinstall the package; this is the shape of a symlinked checkout whose target moved",
		};
	}
	return { name: "manifest", level: "ok", detail: name + " " + version + " · " + extensions.length + " extension, " + skills.length + " skill path" };
}

/** The command that starts a child, and the file it runs. */
function checkLauncher(): DoctorCheck {
	const { command, prefix } = piCommand();
	const entry = prefix[0];
	// A bare name is resolved through PATH by the spawn, so nothing here can
	// answer for it; a path is a file, and a file that is not there is the bug.
	const isPath = command.includes("/") || command.includes("\\");
	if (isPath && !existsSync(command)) {
		return {
			name: "launcher",
			level: "fail",
			detail: "the child launcher does not exist: " + command,
			hint: "set PI_DELEGATE_PI_COMMAND (or PI_DELEGATE_PI_ENTRY) to the command that starts Pi",
		};
	}
	// A standalone binary is its own entry: argv[1] is a virtual bundle path that
	// no filesystem check can resolve. Reporting it as a missing file was the
	// complaint; it is named as what it is instead.
	const virtualEntry = process.argv[1] ? isVirtualBundleEntry(process.argv[1]) : false;
	if (entry && !existsSync(entry) && !isVirtualBundleEntry(entry)) {
		return {
			name: "launcher",
			level: "fail",
			detail: "the Pi entry point does not exist: " + entry,
			hint: "set PI_DELEGATE_PI_ENTRY to the JavaScript entry of this Pi install, or PI_DELEGATE_NODE_COMMAND to a Node.js runtime",
		};
	}
	const shape = virtualEntry ? "standalone bundle (virtual entry)" : entry ? "script entry" : "packaged binary";
	const bun = isStandaloneBunHost() ? " · BUN_BE_BUN=1 for the supervisor" : "";
	return {
		name: "launcher",
		level: "ok",
		detail: command + (entry ? " " + entry : "") + " · " + shape + bun + " · child runs in --mode json",
	};
}

function checkRunRoot(root: string): DoctorCheck {
	const exists = existsSync(root);
	const writable = probeRunRoot(root);
	if (!writable.ok) {
		return {
			name: "run root",
			level: "fail",
			detail: root + " is not writable: " + writable.detail,
			hint: "PI_DELEGATE_HOME selects another root",
		};
	}
	if (!exists) {
		return {
			name: "run root",
			level: "warn",
			detail: root + " does not exist yet · no delegation has run",
			hint: "it is created with the first delegate_start",
		};
	}
	const scan = scanRetention({ root });
	const size = formatBytes(scan.bytes);
	return { name: "run root", level: "ok", detail: root + " · " + scan.total + " records · " + size };
}

function checkRetention(root: string, registry: RunRegistry | undefined): DoctorCheck {
	const scan = scanRetention({ root, isLive: (runId) => Boolean(registry?.get(runId) && !registry.get(runId)?.outcome) });
	if (scan.total === 0) return { name: "retention", level: "ok", detail: "no records to reclaim" };
	if (scan.removable.length === 0) {
		const policy = scan.policy;
		const bytes = policy.maxBytes > 0 ? formatBytes(policy.maxBytes) : "no byte cap";
		const age = policy.maxAgeDays > 0 ? policy.maxAgeDays + " days" : "no age rule";
		return {
			name: "retention",
			level: "ok",
			detail: scan.total + " records, " + formatBytes(scan.bytes) + " · keep " + policy.keepRuns + " / " + age + " / " + bytes + " · nothing to remove",
		};
	}
	return {
		name: "retention",
		level: "warn",
		detail: scan.removable.length + " of " + scan.total + " records would be removed by the next prune: " + scan.removable.slice(0, 5).join(", "),
		hint: "PI_DELEGATE_MAX_RUNS, PI_DELEGATE_RETENTION_DAYS and PI_DELEGATE_MAX_BYTES set the policy",
	};
}

function checkLive(registry: RunRegistry | undefined): DoctorCheck {
	if (!registry) return { name: "live", level: "ok", detail: "no session registry (a child or a headless check)" };
	// The predicate that decides what "live" means lives in contract.ts, so this
	// check and the admission gate cannot disagree about a run that is not done.
	const live = registry
		.list()
		.filter((handle) => !isTerminal(handle.status))
		.map((handle) => handle.runId);
	const limit = maxLive();
	if (live.length === 0) return { name: "live", level: "ok", detail: "nothing running · limit " + limit };
	const detail = live.length + " live of " + limit + " · " + live.slice(0, 3).join(", ");
	return { name: "live", level: live.length >= limit ? "warn" : "ok", detail, hint: live.length >= limit ? "a new start is refused until one settles" : undefined };
}

function checkGit(): DoctorCheck {
	if (!gitAvailable()) {
		return { name: "git", level: "warn", detail: "git did not run · worktree: true is unavailable", hint: "install git to give parallel children their own checkout" };
	}
	return { name: "git", level: "ok", detail: "available · worktree: true usable" };
}

function checkLimits(): DoctorCheck {
	const spend = maxCostUsd();
	const verifyTimeout = Number(process.env.PI_DELEGATE_VERIFY_TIMEOUT_MS ?? 120_000);
	return {
		name: "limits",
		level: "ok",
		detail:
			"max live " + maxLive() + " of " + MAX_MAX_LIVE + " · " +
			(spend > 0 ? "$" + spend + " per run" : "spend cap off") +
			" · verify timeout " + (Number.isFinite(verifyTimeout) ? Math.round(verifyTimeout / 1000) + "s" : "default") +
			" · budget unlimited by default (caps up to " + MAX_MAX_TURNS + " turns / " + MAX_TIMEOUT_MINUTES + " minutes)",
	};
}

function checkSession(input: DoctorInput): DoctorCheck {
	const where = input.cwd ?? process.cwd();
	const session = input.sessionId ? input.sessionId : "(no session id)";
	const mode = input.isChild ? "delegated child" : "top-level session";
	if (input.isChild && !process.env[SPEC_ENV]) {
		return { name: "session", level: "warn", detail: session + " in " + where + " · " + mode + " with no spec path" };
	}
	return { name: "session", level: "ok", detail: session + " in " + where + " · " + mode };
}

function checkContainment(): DoctorCheck {
	const level = observability();
	if (supportsFence()) {
		return { name: "containment", level: "ok", detail: "linux: procfs identity, tag scan, group fence" };
	}
	if (level === "partial") {
		return { name: "containment", level: "ok", detail: "process group only: cancellation works, absence is proven by signal 0" };
	}
	return {
		name: "containment",
		level: "warn",
		detail: "no process table: a cancel reports unproven, never gone",
		hint: "expected on Windows; the tree is asked to die and the verdict says so",
	};
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return bytes + " B";
	if (bytes < 1024 * 1024) return Math.round(bytes / 102.4) / 10 + " KiB";
	if (bytes < 1024 * 1024 * 1024) return Math.round(bytes / 1024 / 102.4) / 10 + " MiB";
	return Math.round(bytes / 1024 / 1024 / 102.4) / 10 + " GiB";
}

/** Run every check. Nothing here throws: a check that cannot answer says so. */
export function runDoctor(input: DoctorInput = {}): DoctorReport {
	const root = input.root ?? delegateRoot();
	const checks: DoctorCheck[] = [];
	const guarded = (name: string, run: () => DoctorCheck) => {
		try {
			checks.push(run());
		} catch (error) {
			checks.push({ name, level: "fail", detail: "the check itself failed: " + (error as Error).message });
		}
	};
	guarded("manifest", () => checkManifest());
	guarded("run root", () => checkRunRoot(root));
	guarded("git", () => checkGit());
	guarded("launcher", () => checkLauncher());
	guarded("live", () => checkLive(input.registry));
	guarded("retention", () => checkRetention(root, input.registry));
	guarded("limits", () => checkLimits());
	guarded("session", () => checkSession(input));
	guarded("containment", () => checkContainment());
	return { checks, ok: checks.every((check) => check.level !== "fail") };
}

/** The report as a human reads it: one line per check, aligned. */
export function formatDoctor(report: DoctorReport): string {
	const width = Math.max(...report.checks.map((check) => check.name.length));
	const lines = ["delegate doctor"];
	for (const check of report.checks) {
		lines.push("  " + check.name.padEnd(width) + "  " + check.level.padEnd(4) + "  " + check.detail);
		if (check.hint) lines.push("  " + " ".repeat(width) + "        " + check.hint);
	}
	lines.push("");
	lines.push(report.ok ? "Every check passed." : "At least one check failed; delegations will not work until it does.");
	return lines.join("\n");
}

/**
 * The one problem worth announcing at `session_start`.
 *
 * A run root that cannot be written is the failure mode that used to surface
 * days later as a start that failed for an unrelated-looking reason. Every other
 * check is on demand, because a warning on every session is a warning nobody
 * reads.
 */
export function startupWarning(root: string = delegateRoot()): string | undefined {
	const probe = probeRunRoot(root);
	if (probe.ok) return undefined;
	return "delegate: the run-record root " + root + " is not writable (" + probe.detail + "). Delegations will fail; run /delegate doctor.";
}

/** Age of the oldest record, for a caller that wants it without the full scan. */
export function oldestRecordAge(root: string = delegateRoot()): string | undefined {
	const scan = scanRetention({ root });
	return scan.oldestAgeMs === undefined ? undefined : formatDuration(scan.oldestAgeMs);
}

/** The paths a support request needs, in one string. */
export function describePaths(root: string = delegateRoot()): string {
	const real = (() => {
		try {
			return realpathSync(root);
		} catch {
			return root;
		}
	})();
	let entries = 0;
	try {
		entries = readdirSync(root).length;
	} catch {
		entries = 0;
	}
	let mode = "missing";
	try {
		mode = "0" + (statSync(root).mode & 0o777).toString(8);
	} catch {
		// a root that does not exist has no mode
	}
	return "root " + real + " (" + mode + ", " + entries + " entries) · extension " + packageRoot();
}
