/**
 * registry.ts - the parent's view of every delegation in this session.
 *
 * Three policies live here, and nowhere else:
 *
 * 1. A completion is an event, not a poll. When a run settles and nothing is
 *    awaiting it, a coalesced message wakes the agent.
 * 2. One report, never two. An await that reports a settle claims it before it
 *    waits, so the same settle cannot also arrive as a message.
 * 3. One owner. A workspace run is adopted only when its owner is gone; a live
 *    owner elsewhere means this process only reads.
 */

import { execFile } from "node:child_process";
import { closeSync, openSync, readdirSync, realpathSync, unlinkSync, writeSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
	attenuationRefusal,
	COMPLETION_MESSAGE_LIMIT,
	DEFAULT_MAX_COST_USD,
	DEFAULT_MAX_LIVE,
	DEFAULT_MAX_TURNS,
	DEFAULT_TIMEOUT_MINUTES,
	formatDuration,
	formatTurns,
	formatUsage,
	isFailure,
	isTerminal,
	MAX_MAX_LIVE,
	MAX_WAIT_MS,
	normalizeThinkingLevel,
	shortGoal,
	type ContainmentVerdict,
	type RunProgress,
	type RunStatus,
} from "./contract.ts";
import {
	attachRun,
	formatOutcome,
	readMetaFile,
	readOutcomeFile,
	readSpecFile,
	sendToRun,
	startRun,
	type RunHandle,
	type RunOutcome,
	type SendOptions,
	type SendResult,
	type StartRequest,
} from "./run.ts";
import { delegateRoot, readJson, runPaths, value, writeJsonAtomic, type RunPaths } from "./spawn.ts";
import { identityAlive, probePid, processIdentity, type ProcessIdentity } from "./identity.ts";
import { pruneRunRecords, type PruneResult } from "./retention.ts";
import { repositoryRoot } from "./worktree.ts";

/**
 * Read a bounded positive integer from the environment.
 *
 * A malformed value falls back to the default instead of disabling the limit:
 * a typo in `PI_DELEGATE_MAX_LIVE` must not become "unlimited".
 */
function boundedEnv(raw: string | undefined, fallback: number, min: number, max: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

/** How many delegations this session may keep live at once. */
export function maxLive(env: NodeJS.ProcessEnv = process.env): number {
	return boundedEnv(env.PI_DELEGATE_MAX_LIVE, DEFAULT_MAX_LIVE, 1, MAX_MAX_LIVE);
}

/**
 * Free memory an admission must leave available, in MB. 0 disables the gate.
 *
 * A child is another Pi process with another model stream; starting one on a
 * machine with 40 MB free does not fail, it swaps everything else out. Off by
 * default, because a threshold that is wrong for a host kills healthy work.
 */
export function minFreeMb(env: NodeJS.ProcessEnv = process.env): number {
	return boundedEnv(env.PI_DELEGATE_MIN_FREE_MB, 0, 0, 1_000_000);
}

/**
 * Available memory in MB, measured by the platform that is running.
 *
 * Linux reads MemAvailable from /proc/meminfo; macOS sums the free, inactive and
 * speculative pages of vm_stat; Windows reports FreeVirtualMemory through CIM,
 * which is commit headroom rather than the standby page cache `os.freemem()`
 * sees. A platform that cannot answer returns undefined, and an undefined answer
 * never refuses an admission: an unmeasured gate is not a failed gate.
 */
export async function availableMemoryMb(): Promise<number | undefined> {
	try {
		if (process.platform === "linux") {
			const info = await readFile("/proc/meminfo", "utf8");
			const match = /^MemAvailable:\s+(\d+)\s+kB$/mu.exec(info);
			return match ? Number(match[1]) / 1024 : undefined;
		}
		if (process.platform === "darwin") {
			const stdout: string = await runCommand("vm_stat", [], 5000);
			const page = Number(/page size of (\d+) bytes/u.exec(stdout)?.[1] ?? 0);
			if (!(page > 0)) return undefined;
			const pages = ["free", "inactive", "speculative"].reduce((sum, name) => {
				const value = Number(new RegExp(`Pages ${name}:\\s+(\\d+)`, "u").exec(stdout)?.[1] ?? 0);
				return sum + (Number.isFinite(value) ? value : 0);
			}, 0);
			return (pages * page) / 1024 / 1024;
		}
		if (process.platform === "win32") {
			const script =
				"(Get-CimInstance Win32_OperatingSystem | Select-Object -ExpandProperty FreeVirtualMemory)";
			const stdout = await runCommand("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], 8000);
			const kb = Number(stdout.trim());
			return Number.isFinite(kb) && kb > 0 ? kb / 1024 : undefined;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

/** Run one command and return its stdout as text. */
function runCommand(command: string, args: readonly string[], timeout: number): Promise<string> {
	return new Promise<string>((resolveCommand, rejectCommand) => {
		execFile(command, [...args], { timeout, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
			if (error) rejectCommand(error);
			else resolveCommand(typeof stdout === "string" ? stdout : String(stdout ?? ""));
		});
	});
}

/** The default cumulative spend cap, in USD. 0 disables it. */
export function maxCostUsd(env: NodeJS.ProcessEnv = process.env): number {
	if (env.PI_DELEGATE_MAX_COST_USD === undefined || env.PI_DELEGATE_MAX_COST_USD.trim() === "") {
		return DEFAULT_MAX_COST_USD;
	}
	const parsed = Number(env.PI_DELEGATE_MAX_COST_USD);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_COST_USD;
}

export interface RegistryHost {
	sessionId: string;
	cwd: string;
	thinking: string;
	parentModel?: string;
	activeTools: readonly string[];
	/** Ambient delegation-tree limits when this registry lives inside a child. */
	depth?: number;
	maxDepth?: number;
	deadline?: number;
	maxCostUsd?: number;
	/** Inject a message that participates in the model's context. */
	deliver: (message: { content: string; summary: string; runIds: string[] }) => void;
	/** Redraw the footer for one registry. Called on settle, so no status goes stale. */
	refresh: (registry: RunRegistry) => void;
}

export interface StartOptions {
	goal: string;
	doneWhen?: string;
	context?: string;
	maxTurns?: number;
	timeoutMinutes?: number;
	model?: string;
	thinking?: string;
	tools?: string;
	cwd?: string;
	scope?: "session" | "workspace";
	isolated?: boolean;
	inlineSettleMs?: number;
	/** Aborts only the inline wait; the admitted run continues in the background. */
	signal?: AbortSignal;
	/** A command the parent runs to prove a `complete` verdict. */
	verify?: { command: string };
	/** A run id or child session to continue instead of starting cold. */
	resumeFrom?: string;
	/** Give the child its own git worktree. */
	worktree?: boolean;
	/** The ref the worktree starts from. Defaults to HEAD. */
	baseRef?: string;
	/** A shared-tree run must leave the parent's git index as it found it. */
	preserveIndex?: boolean;
	/** A shared-tree run must be shown to have changed something. */
	expectChanges?: boolean;
	/** The verify command's stdout is the structured result. */
	verifyJson?: boolean;
	/** Accept a second writer in the same checkout. */
	allowSharedWrite?: boolean;
	/** A caller-chosen idempotency key for this start. */
	request?: string;
	/** How the child shares this session's context. */
	contextMode?: "fresh" | "fork" | "exact";
	/** Writes the parent's effective context into a run directory. */
	writeForkSession?: (runDir: string) => string | undefined;
	/** Cumulative spend cap in USD. Defaults to PI_DELEGATE_MAX_COST_USD. */
	maxCostUsd?: number;
	resultSchema?: Record<string, unknown>;
	/** Maximum absolute delegation depth for the new run tree. */
	maxDepth?: number;
	/** TUI hook: called when live progress changes. */
	onProgress?: (progress: RunProgress, status: RunStatus, runId: string) => void;
}

export interface AwaitOptions {
	runIds: string[];
	mode?: "all" | "any";
	waitMs?: number;
	signal?: AbortSignal;
	/**
	 * Whether this call reports the settles it returns.
	 *
	 * Reporting a settle and announcing it are one event or the other, never
	 * both, so the caller that is told is the caller that claims. Default true.
	 */
	claim?: boolean;
}

export interface AwaitResult {
	settled: boolean;
	timedOutWaiting: boolean;
	outcomes: RunOutcome[];
	stillRunning: RunOutcome[];
	unknown: string[];
	note?: string;
}

export interface CancelOptions {
	runIds: string[];
	graceMs?: number;
}

export interface CancelResult {
	outcomes: RunOutcome[];
	/**
	 * What was proven about the process trees.
	 *
	 * `verifiedGone: boolean` used to sit here, and on a platform without procfs
	 * it was `true` for a tree nobody had looked at. Three states are the honest
	 * shape: gone, leaked, unproven.
	 */
	containment: ContainmentVerdict | "not-run";
	unknown: string[];
	note?: string;
}

/** Fold per-run verdicts into one answer for a cancel call. */
function combineContainment(outcomes: readonly RunOutcome[]): ContainmentVerdict | "not-run" {
	const verdicts = outcomes.map((outcome) => outcome.containmentVerdict).filter(Boolean);
	if (verdicts.length === 0) return "not-run";
	if (verdicts.includes("leaked")) return "leaked";
	if (verdicts.includes("unproven")) return "unproven";
	return "gone";
}

/** Tools that cannot change a checkout. A run restricted to these is not a writer. */
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);

/**
 * Whether a tool allowlist may write.
 *
 * An unset allowlist is the full tool set, which writes. An additive list
 * (`+write`) names a tool the child gains, so it writes unless the addition is
 * itself read-only. A subtractive list (`-write`) takes a tool away from an
 * otherwise full set, which still writes.
 */
export function writesOutsideReadOnly(tools: string | undefined): boolean {
	const trimmed = tools?.trim();
	if (!trimmed) return true;
	const entries = trimmed.split(",").map((entry) => entry.trim()).filter(Boolean);
	if (entries.length === 0) return true;
	if (entries.every((entry) => entry.startsWith("-"))) return true;
	if (entries.every((entry) => entry.startsWith("+"))) {
		return entries.some((entry) => !READ_ONLY_TOOLS.has(entry.slice(1)));
	}
	if (entries.some((entry) => entry.startsWith("+") || entry.startsWith("-"))) return true;
	return entries.some((entry) => !READ_ONLY_TOOLS.has(entry));
}

/** The refusal a second shared-tree writer reads, whichever run holds the tree. */
function writerRefusal(holder: string, root: string): string {
	return [
		`Shared tree already being written by ${holder} in ${root}.`,
		"Two children editing one checkout interleave their edits, and the second starts on top of the first child's uncommitted work.",
		'Start this run with worktree: true, give it a read-only allowlist (tools: "read,grep,find,ls"), or pass options.allowSharedWrite: true to accept interleaved edits.',
	].join("\n");
}

/** The checkout a directory belongs to: its Git root, or the directory itself. */
function checkoutRoot(cwd: string): string {
	const root = repositoryRoot(cwd);
	return canonicalDirectory(root ?? cwd);
}

const DELIVERY_WINDOW_MS = 150;
const DEFAULT_WAIT_MS = 30_000;
/** Retention runs at most this often, so a burst of settles is one scan. */
const PRUNE_INTERVAL_MS = 5 * 60_000;

/** Directory identity: \`/p/a\`, \`/p/a/\` and a symlink to it are one directory. */
function canonicalDirectory(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		// A directory that no longer exists still has to compare predictably.
		return resolve(path);
	}
}

function sameDirectory(left: string | undefined, right: string | undefined): boolean {
	if (!left || !right) return false;
	return canonicalDirectory(left) === canonicalDirectory(right);
}

function liveOutcome(handle: RunHandle): RunOutcome {
	if (handle.outcome) return handle.outcome;
	return {
		version: 1,
		runId: handle.runId,
		runDir: handle.runDir,
		goal: handle.goal,
		status: handle.status,
		turns: handle.progress.turns,
		maxTurns: handle.maxTurns,
		toolCalls: handle.progress.toolCalls,
		durationMs: Date.now() - handle.startedAt,
		summary: handle.progress.lastText,
		model: handle.model,
		modelSource: handle.model ? "explicit" : "default",
		thinking: handle.thinking,
		usage: handle.progress.usage,
		exitCode: null,
		signal: null,
		containment: "fence",
		verified: "not-run",
	};
}

/** The owner record a claim file holds. */
interface ClaimHolder {
	pid: number;
	sessionId: string;
	identity?: ProcessIdentity;
	at: number;
}

export type ClaimResult = "claimed" | "held" | "unavailable";

/**
 * Claim a record for this process, atomically.
 *
 * Reading the owner from meta.json and then writing a new one is not a claim:
 * two sessions starting at the same moment both read "no live owner" and both
 * write themselves as the owner. `open(..., 'wx')` is the atomic step the
 * filesystem provides, and a holder that is provably dead is taken over.
 */
export function claimRun(paths: RunPaths, holder: ClaimHolder): ClaimResult {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		let fd: number | undefined;
		try {
			fd = openSync(paths.lock, "wx", 0o600);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST") return "unavailable";
			const existing = value(readJson<ClaimHolder>(paths.lock));
			// A lock nobody can read is not a claim either: an empty or torn file is
			// what a process killed mid-write leaves behind.
			if (existing && holderAlive(existing)) return "held";
			try {
				unlinkSync(paths.lock);
			} catch {
				return "held";
			}
			continue;
		}
		try {
			writeSync(fd, JSON.stringify(holder));
		} finally {
			closeSync(fd);
		}
		return "claimed";
	}
	return "held";
}

/** The claim file's contents, if it is readable. */
export function readClaim(paths: RunPaths): ClaimHolder | undefined {
	return value(readJson<ClaimHolder>(paths.lock));
}

/** Run paths for an id that came from a directory listing. */
function pathsFor(runId: string): RunPaths {
	return runPaths(runId);
}

/** Whether the process named by a claim file still exists. */
export function holderAlive(holder: ClaimHolder): boolean {
	if (holder.pid === process.pid) return true;
	if (holder.identity) return identityAlive(holder.identity);
	// No identity (a platform without procfs): a liveness probe is the honest
	// answer, and an unknown answer keeps the claim rather than stealing it.
	const probe = probePid(holder.pid);
	return probe !== "gone";
}

export class RunRegistry {
	private readonly handles = new Map<string, RunHandle>();
	/** Starts admitted synchronously but not yet registered as handles. */
	private reserved = 0;
	/**
	 * Checkout roots a start has claimed but whose handle does not exist yet.
	 *
	 * The writer guard reads `handles` and the records behind them, which is the
	 * truth for a run that is already admitted. It says nothing about the two
	 * starts that are in the middle of admitting right now, and those are the
	 * ones a `Promise.all` fan-out produces.
	 */
	private readonly reservedWriters = new Set<string>();
	private readonly claims = new Map<string, number>();
	private readonly held = new Map<string, RunOutcome>();
	private queue: RunOutcome[] = [];
	/** Settles that arrived while another session was the active one. */
	private deferred: RunOutcome[] = [];
	private readonly waiters = new Set<() => void>();
	private delivered = new Set<string>();
	private flushTimer?: ReturnType<typeof setTimeout>;
	private lastPrunedAt = 0;
	private host: RegistryHost;

	constructor(host: RegistryHost) {
		this.host = host;
	}

	/** The reload handoff keeps every handle; only the Pi-facing callbacks change. */
	rebind(host: RegistryHost): void {
		this.host = host;
	}

	get sessionId(): string {
		return this.host.sessionId;
	}

	list(): RunHandle[] {
		return [...this.handles.values()];
	}

	get(runId: string): RunHandle | undefined {
		return this.handles.get(runId);
	}

	progressOf(runId: string): RunProgress | undefined {
		return this.handles.get(runId)?.progress;
	}

	get runningCount(): number {
		let count = 0;
		for (const handle of this.handles.values()) if (!isTerminal(handle.status)) count += 1;
		return count;
	}

	/**
	 * Admit a run. Returns after admission plus the bounded inline window.
	 *
	 * The admission gate comes first. `Promise.all` over fifty goals used to start
	 * fifty children before anything noticed; the limit is read from the
	 * environment per call, so a host can raise it without a reload.
	 */
	async start(options: StartOptions): Promise<RunHandle> {
		const inheritedMaxDepth = this.host.maxDepth ?? 0;
		const requestedMaxDepth = options.maxDepth ?? inheritedMaxDepth;
		const spendCap = options.maxCostUsd ?? (this.host.depth !== undefined ? (this.host.maxCostUsd ?? 0) : maxCostUsd());
		const refusal = attenuationRefusal(this.host, { maxDepth: requestedMaxDepth, maxCostUsd: spendCap });
		if (refusal) throw new Error(refusal);
		const thinking = normalizeThinkingLevel(options.thinking);
		options = {
			...options,
			maxTurns: options.maxTurns ?? DEFAULT_MAX_TURNS,
			timeoutMinutes: options.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES,
			maxDepth: requestedMaxDepth,
			maxCostUsd: spendCap,
			thinking,
		};
		const live = maxLive();
		if (this.runningCount + this.reserved >= live) {
			throw new Error(this.admissionRefusal(live));
		}
		// Two writers in one checkout do not conflict loudly: they interleave, and
		// the second child starts on top of the first one's uncommitted edits. The
		// refusal costs no tokens; the collision costs the work.
		const writerRoot = this.writerRootOf(options);
		const sharedWriter = this.sharedWriterRefusal(writerRoot);
		if (sharedWriter) throw new Error(sharedWriter);
		this.reserved += 1;
		// The root is held for the window between this gate and the handle
		// appearing in `handles`. Without it, two `Promise.all` starts that arrive
		// together both pass the check, and the two writers it exists to refuse
		// begin on the same checkout - the exact fan-out the guard is for.
		if (writerRoot) this.reservedWriters.add(writerRoot);
		// The reservation covers the window between the gate and the handle
		// appearing in `handles`. Once it appears, `runningCount` counts the run:
		// holding both would charge one run two slots for its whole inline window
		// and refuse a start the limit still allows.
		let reserved = true;
		const releaseReservation = () => {
			if (!reserved) return;
			reserved = false;
			this.reserved -= 1;
			if (writerRoot) this.reservedWriters.delete(writerRoot);
		};
		try {
			// The memory probe awaits, so it runs after the slot is taken: before
			// that, every start in a burst reads the same free memory and passes.
			const freeMb = minFreeMb();
			if (freeMb > 0) {
				const available = await availableMemoryMb();
				if (available !== undefined && available < freeMb) {
					throw new Error(
						[
							`Not enough free memory to admit a delegation: ${Math.round(available)} MB available, ${freeMb} MB required (PI_DELEGATE_MIN_FREE_MB).`,
							"Wait for a run to settle, or lower PI_DELEGATE_MIN_FREE_MB.",
						].join("\n"),
					);
				}
			}
			return await this.startReserved(options, releaseReservation);
		} finally {
			releaseReservation();
		}
	}

	/**
	 * The checkout a start would write to, or undefined when it is not a writer.
	 *
	 * A run is a writer unless its tool allowlist is read-only. The comparison is
	 * by Git root, not by string: `/p`, `/p/` and a subdirectory of the same
	 * repository are the same checkout.
	 */
	private writerRootOf(options: StartOptions): string | undefined {
		if (options.worktree || options.allowSharedWrite) return undefined;
		if (!writesOutsideReadOnly(options.tools)) return undefined;
		return checkoutRoot(options.cwd ?? this.host.cwd);
	}

	/**
	 * The refusal a shared-tree writer reads.
	 */
	private sharedWriterRefusal(root: string | undefined): string | undefined {
		if (!root) return undefined;
		// A start that has not produced a handle yet is the same refusal as one
		// that has: the caller's remedy does not depend on which of the two it hit.
		if (this.reservedWriters.has(root)) return writerRefusal("a delegation admitted moments ago", root);
		for (const handle of this.handles.values()) {
			if (isTerminal(handle.status)) continue;
			const spec = readSpecFile(handle.runId);
			if (!spec) continue;
			if (spec.worktree) continue;
			if (!writesOutsideReadOnly(spec.tools)) continue;
			if (checkoutRoot(spec.cwd) !== root) continue;
			return writerRefusal(handle.runId, root);
		}
		return undefined;
	}

	private async startReserved(options: StartOptions, releaseReservation: () => void): Promise<RunHandle> {
		const onProgress = options.onProgress;
		const request: StartRequest = {
			goal: options.goal,
			doneWhen: options.doneWhen,
			context: options.context,
			maxTurns: options.maxTurns ?? DEFAULT_MAX_TURNS,
			timeoutMinutes: options.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES,
			maxCostUsd: options.maxCostUsd ?? maxCostUsd(),
			resultSchema: options.resultSchema,
			depth: (this.host.depth ?? -1) + 1,
			maxDepth: options.maxDepth ?? 0,
			parentDeadline: this.host.deadline,
			verify: options.verify,
			resumeFrom: options.resumeFrom,
			worktree: options.worktree,
			baseRef: options.baseRef,
			preserveIndex: options.preserveIndex,
			expectChanges: options.expectChanges,
			verifyJson: options.verifyJson,
			request: options.request,
			contextMode: options.contextMode,
			writeForkSession: options.writeForkSession,
			// The session's model is a fallback, not a choice: it travels beside the
			// caller's value so a resume can inherit the previous run's model first.
			model: options.model,
			parentModel: this.host.parentModel,
			modelSource: options.model ? "explicit" : "default",
			// Omitted means omitted: a resume inherits the previous run's thinking
			// level and cwd rather than silently taking this session's.
			thinking: options.thinking,
			defaultThinking: this.host.thinking,
			tools: options.tools,
			cwd: options.cwd,
			sessionCwd: this.host.cwd,
			scope: options.scope ?? "session",
			sessionId: this.host.sessionId,
			isolated: options.isolated,
			inlineSettleMs: options.inlineSettleMs,
			signal: options.signal,
			parentActiveTools: this.host.activeTools,
			onProgress: (progress, status, runId) => {
				onProgress?.(progress, status, runId);
			},
			onSettle: (outcome) => this.onSettle(outcome),
			onAdmitted: (handle) => {
				// Admitted is not settled: register and claim now, so the run is
				// visible in the footer and cancelling it is possible while the
				// bounded inline window is still open.
				this.handles.set(handle.runId, handle);
				this.claim([handle.runId]);
				// Admitted is now counted by `runningCount`.
				releaseReservation();
			},
		};
		const handle = await startRun(request);
		this.handles.set(handle.runId, handle);
		// A codemode deadline can discard this nested return value even when the
		// child settled while the wait was aborting. Leave that settle for the
		// completion channel: a possible redelivery is recoverable, a lost one is not.
		if (handle.outcome && !options.signal?.aborted) this.consume([handle.runId]);
		this.release([handle.runId]);
		return handle;
	}

	/**
	 * The refusal a caller reads when the gate is closed.
	 *
	 * It names what is running and how long it has been running, because the
	 * decision a caller has to make is "wait, cancel, or raise the limit", and
	 * each of those needs different information.
	 */
	private admissionRefusal(limit: number): string {
		const live = this.list()
			.filter((handle) => !isTerminal(handle.status))
			.map((handle) => `${handle.runId} (${formatDuration(Date.now() - handle.startedAt)}, ${formatTurns(handle.progress.turns, handle.maxTurns)})`);
		return [
			`Too many live delegations: ${live.length} of ${limit} already running.`,
			...live.map((line) => `  - ${line}`),
			`Wait for one to settle, cancel one with delegate_cancel, or raise PI_DELEGATE_MAX_LIVE (currently ${limit}, maximum ${MAX_MAX_LIVE}).`,
		].join("\n");
	}

	/** Attach a run that survived a previous Pi process. */
	async adoptExisting(): Promise<RunHandle[]> {
		let names: string[] = [];
		try {
			names = readdirSync(delegateRoot());
		} catch {
			return [];
		}
		const adopted: RunHandle[] = [];
		for (const name of names) {
			if (this.handles.has(name)) continue;
			const meta = readMetaFile(name);
			if (!meta || meta.scope !== "workspace") continue;
			// A workspace run belongs to the session directory that started it. A
			// session opened somewhere else never adopts it: two projects can each
			// own their delegations, and a stranger's run is not this session's to
			// report. `cwd` is the fallback for records written before the session
			// directory was recorded.
			if (!sameDirectory(meta.sessionCwd ?? meta.cwd, this.host.cwd)) continue;
			const done = readOutcomeFile(name);
			if (done) {
				// A verdict reached while no Pi was watching is surfaced once.
				if (!(meta as { surfaced?: boolean }).surfaced) {
					this.enqueue(done);
					writeJsonAtomic(runPaths(name).meta, { ...meta, surfaced: true });
				}
				continue;
			}
			// A live owner elsewhere means this process only reads. On a platform
			// without procfs identity is absent, so the claim file is what carries
			// ownership across processes — and it is taken atomically.
			// Ownership is the *parent's* liveness, not the supervisor's: a live
			// supervisor whose owner is gone is exactly what adoption is for. The
			// claim file is the second half of the question, because a platform
			// without procfs has no owner identity to compare.
			const existingClaim = readClaim(pathsFor(name));
			const ownerAlive =
				identityAlive(meta.owner?.identity as ProcessIdentity | undefined) ||
				(existingClaim !== undefined && holderAlive(existingClaim));
			if (ownerAlive) continue;
			const spec = readSpecFile(name);
			if (!spec) continue;
			const paths = pathsFor(name);
			const claim = claimRun(paths, {
				pid: process.pid,
				sessionId: this.host.sessionId,
				identity: processIdentity(process.pid),
				at: Date.now(),
			});
			if (claim === "held") continue;
			const attached = await attachRun(
				name,
				spec,
				{ onSettle: (outcome) => this.onSettle(outcome) },
				meta,
			);
			if (attached.kind === "unproven") {
				// Nothing observable either way. `lost` is a claim, and this platform
				// cannot support it: a live workspace child used to be declared lost
				// here on every start off Linux.
				continue;
			}
			if (attached.kind === "gone") {
				// No provable liveness: report lost once, never as completed.
				const lost: RunOutcome = {
					version: 1,
					runId: name,
					runDir: paths.dir,
					goal: meta.goal,
					status: "lost",
					turns: 0,
					maxTurns: meta.maxTurns,
					toolCalls: 0,
					durationMs: 0,
					summary: "No exit record and no provable liveness: the delegation is lost, not complete.",
					model: meta.model,
					modelSource: meta.modelSource,
					verified: "not-run",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 },
					exitCode: null,
					signal: null,
					containment: meta.containment,
				};
				writeJsonAtomic(paths.outcome, lost);
				writeJsonAtomic(paths.meta, { ...meta, surfaced: true });
				this.enqueue(lost);
				continue;
			}
			const handle = attached.handle;
			this.handles.set(handle.runId, handle);
			// Ownership moved. Record it: leaving the dead owner in place would let
			// a second session opened in this directory adopt the same run again.
			writeJsonAtomic(paths.meta, {
				...meta,
				owner: { pid: process.pid, sessionId: this.host.sessionId, identity: processIdentity(process.pid) },
			});
			// A record that was already sealed is reported too: the caller's job is
			// to surface the verdict, and the handle carries it either way.
			adopted.push(handle);
		}
		return adopted;
	}

	/**
	 * Hand a live run a message.
	 *
	 * The parent writes the run's inbox; the child reads it at its next turn
	 * start. There is no pipe in either direction, which is why this works across
	 * a /reload and across processes without any of them holding a handle.
	 */
	async send(runId: string, text: string, options: SendOptions = {}): Promise<SendResult> {
		const handle = this.handles.get(runId);
		if (handle && isTerminal(handle.status)) {
			// A settled run will never read another line; saying so is the answer,
			// and it is not an error: the caller asked the right question.
			return { ok: true, runId, delivery: "missed", seq: null };
		}
		return sendToRun(runId, text, options);
	}

	/** Reclaim disk from records this session has finished with. */
	pruneRecords(): PruneResult {
		return pruneRunRecords({
			isLive: (runId) => {
				const handle = this.handles.get(runId);
				return handle !== undefined && !isTerminal(handle.status);
			},
		});
	}

	/** Retention is a background chore, rate-limited so a burst is one scan. */
	private maybePrune(): void {
		const now = Date.now();
		if (now - this.lastPrunedAt < PRUNE_INTERVAL_MS) return;
		this.lastPrunedAt = now;
		try {
			this.pruneRecords();
		} catch {
			// A record that cannot be reclaimed is not a run failure.
		}
	}

	private onSettle(outcome: RunOutcome): void {
		try {
			this.host.refresh(this);
		} catch {
			// a footer is not worth failing a settle for
		}
		this.notifyWaiters();
		this.maybePrune();
		if ((this.claims.get(outcome.runId) ?? 0) > 0) {
			this.held.set(outcome.runId, outcome);
			return;
		}
		this.enqueue(outcome);
	}

	private enqueue(outcome: RunOutcome): void {
		if (this.delivered.has(outcome.runId)) return;
		this.queue.push(outcome);
		if (this.flushTimer) return;
		this.flushTimer = setTimeout(() => {
			this.flushTimer = undefined;
			this.flush();
		}, DELIVERY_WINDOW_MS);
		this.flushTimer.unref?.();
	}

	/**
	 * Deliver every queued settle as one message.
	 *
	 * Coalescing collapses messages, never records: twelve runs that settle
	 * together cost one wake-up and one decision.
	 */
	private flush(): void {
		const pending = this.queue.filter((outcome) => !this.delivered.has(outcome.runId));
		this.queue = [];
		if (pending.length === 0) return;
		// A settle belongs to the session that started it. When another session is
		// the active one, injecting it there would wake the wrong conversation:
		// hold it until its own session is active again.
		if (!this.isActive()) {
			this.deferred.push(...pending);
			return;
		}
		for (const outcome of pending) this.delivered.add(outcome.runId);
		const runIds = pending.map((outcome) => outcome.runId);
		const detailed = [
			"# Delegation settled",
			"",
			...pending.map((outcome) => `## ${outcome.runId}\n${formatOutcome(outcome)}`),
		].join("\n\n");
		let content = detailed;
		if (detailed.length > COMPLETION_MESSAGE_LIMIT) {
			const lines: string[] = [];
			for (const outcome of pending) {
				const usage = formatUsage(outcome.usage);
				const head = [
					outcome.runId,
					outcome.status,
					`${outcome.turns} turns`,
					formatDuration(outcome.durationMs),
					usage,
				].filter(Boolean).join(" · ");
				lines.push(`- ${head}`);
				lines.push(`  goal: ${shortGoal(outcome.goal, 100)}`);
				// `summary` and `result` are different fields: a structured result
				// exists when the run carried a schema, and labelling the child's
				// prose as `result` made the two look interchangeable.
				if (outcome.summary) lines.push(`  summary: ${shortGoal(outcome.summary, 400)}`);
				if (outcome.evidence) lines.push(`  evidence: ${shortGoal(outcome.evidence, 400)}`);
				if (outcome.needs) lines.push(`  needs: ${shortGoal(outcome.needs, 400)}`);
			}
			content = [
				"# Delegation settled",
				"",
				...lines,
				"",
				`Call delegate_status({ runIds: [${runIds.map((runId) => JSON.stringify(runId)).join(", ")}] }) for the full outcome, or read the run record under ${delegateRoot()}.`,
			].join("\n");
		}
		const summary = pending.map((outcome) => `${outcome.runId}:${outcome.status}`).join(", ");
		try {
			this.host.deliver({ content, summary, runIds });
		} catch {
			// The session may be shutting down; the record stays on disk.
		}
	}

	/**
	 * Whether a message from this registry belongs in the session that is active
	 * right now.
	 *
	 * "No active session" counts as yes: a process that never acquired a
	 * registry (a test, a headless caller) still has exactly one place to deliver.
	 */
	private isActive(): boolean {
		const active = currentRegistry();
		return active === undefined || active === this;
	}

	/** Deliver what arrived while another session was active. */
	flushDeferred(): void {
		if (this.deferred.length === 0) return;
		this.queue.push(...this.deferred);
		this.deferred = [];
		this.flush();
	}

	private notifyWaiters(): void {
		for (const waiter of [...this.waiters]) waiter();
	}

	/** Mark a settle as already reported, so it is not announced twice. */
	private consume(runIds: readonly string[]): void {
		for (const runId of runIds) {
			this.held.delete(runId);
			this.delivered.add(runId);
		}
		this.queue = this.queue.filter((outcome) => !runIds.includes(outcome.runId));
	}

	private claim(runIds: readonly string[]): void {
		for (const runId of runIds) this.claims.set(runId, (this.claims.get(runId) ?? 0) + 1);
	}

	private release(runIds: readonly string[]): void {
		for (const runId of runIds) {
			const next = (this.claims.get(runId) ?? 1) - 1;
			if (next > 0) {
				this.claims.set(runId, next);
				continue;
			}
			this.claims.delete(runId);
			const held = this.held.get(runId);
			if (held && !this.delivered.has(runId)) {
				this.held.delete(runId);
				this.enqueue(held);
			}
		}
	}

	/** The run ids that are still live, in start order. */
	liveIds(): string[] {
		return this.list()
			.filter((handle) => !isTerminal(handle.status))
			.map((handle) => handle.runId);
	}

	/**
	 * Wait for runs, bounded by waitMs. A wait never cancels a run.
	 *
	 * waitMs: 0 is a snapshot. Claims are taken before the wait and released
	 * after it, so a settle that lands during the wait is reported exactly once.
	 */
	async awaitRuns(options: AwaitOptions): Promise<AwaitResult> {
		const ids = [...new Set(options.runIds.filter(Boolean))];
		const unknown = ids.filter((id) => !this.handles.has(id) && !readOutcomeFile(id));
		const known = ids.filter((id) => !unknown.includes(id));
		if (known.length === 0) {
			return { settled: false, timedOutWaiting: false, outcomes: [], stillRunning: [], unknown };
		}
		this.claim(known);
		try {
			const waitMs = Math.min(Math.max(0, options.waitMs ?? DEFAULT_WAIT_MS), MAX_WAIT_MS);
			const mode = options.mode ?? "all";
			const terminal = () => known.filter((id) => {
				const handle = this.handles.get(id);
				if (!handle) return readOutcomeFile(id) !== undefined;
				return isTerminal(handle.status);
			});
			const satisfied = () => (mode === "any" ? terminal().length > 0 : terminal().length === known.length);
			let expired = false;
			let aborted = false;
			if (!satisfied() && waitMs > 0) {
				const reason = await this.waitFor(satisfied, waitMs, options.signal);
				expired = reason === "expired";
				aborted = reason === "aborted";
			}
			const timedOutWaiting = expired;
			const settledIds = terminal();
			const outcomes: RunOutcome[] = [];
			for (const id of settledIds) {
				const handle = this.handles.get(id);
				const outcome = handle?.outcome ?? readOutcomeFile(id);
				if (outcome) outcomes.push(outcome);
			}
			const stillRunning: RunOutcome[] = [];
			for (const id of known) {
				if (settledIds.includes(id)) continue;
				const handle = this.handles.get(id);
				if (handle) stillRunning.push(liveOutcome(handle));
			}
			// Consume exactly what an active caller receives. An aborted codemode
			// script discards nested return values, so its outcomes must go back to
			// the completion channel even when the abort raced the settle.
			if (options.claim !== false && !options.signal?.aborted) this.consume(settledIds);
			const result: AwaitResult = {
				settled: mode === "any" ? outcomes.length > 0 : outcomes.length === known.length,
				timedOutWaiting,
				outcomes,
				stillRunning,
				unknown,
			};
			if (expired) {
				result.note =
					"The wait ended at waitMs; nothing was cancelled. Call delegate_status again with a larger waitMs (and a codemode timeout_ms above it), or yield the turn (via goal_wait if Goal mode is active) so the delegate-completion message wakes you.";
			} else if (aborted) {
				result.note = "The wait was cancelled; the delegation itself is untouched and still running.";
			}
			return result;
		} finally {
			this.release(known);
		}
	}

	/**
	 * Why a bounded wait ended. Only `expired` is a deadline.
	 *
	 * Event-driven: a settle notifies the wait directly, so a run that ends in
	 * 20ms is reported in 20ms instead of at the next poll. The timeout and the
	 * abort signal are the only timers involved, and both are torn down on exit.
	 */
	private waitFor(
		predicate: () => boolean,
		waitMs: number,
		signal?: AbortSignal,
	): Promise<"satisfied" | "expired" | "aborted"> {
		if (predicate()) return Promise.resolve("satisfied");
		if (signal?.aborted) return Promise.resolve("aborted");
		return new Promise((resolve) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (reason: "satisfied" | "expired" | "aborted") => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				this.waiters.delete(listener);
				signal?.removeEventListener("abort", onAbort);
				resolve(reason);
			};
			const listener = () => {
				if (predicate()) finish("satisfied");
			};
			const onAbort = () => finish("aborted");
			timer = setTimeout(() => finish(predicate() ? "satisfied" : "expired"), waitMs);
			this.waiters.add(listener);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	async cancelRuns(options: CancelOptions): Promise<CancelResult> {
		const ids = [...new Set(options.runIds.filter(Boolean))];
		const unknown = ids.filter((id) => !this.handles.has(id) && !readOutcomeFile(id));
		const known = ids.filter((id) => !unknown.includes(id));
		const outcomes: RunOutcome[] = [];
		for (const id of known) {
			const handle = this.handles.get(id);
			if (!handle) {
				const done = readOutcomeFile(id);
				if (done) outcomes.push(done);
				continue;
			}
			if (isTerminal(handle.status) && handle.outcome) {
				outcomes.push(handle.outcome);
				continue;
			}
			const outcome = await handle.cancel("abort", options.graceMs);
			outcomes.push(outcome);
		}
		if (known.length > 0) this.consume(known);
		const result: CancelResult = { outcomes, containment: combineContainment(outcomes), unknown };
		if (unknown.length > 0) result.note = `Unknown runs were ignored: ${unknown.join(", ")}`;
		return result;
	}

	/** Cancel everything this process owns. Used on shutdown and on a lost handoff. */
	async cancelAll(reason: "abort" | "timeout" = "abort"): Promise<void> {
		for (const handle of this.handles.values()) {
			if (isTerminal(handle.status)) continue;
			try {
				await handle.cancel(reason);
			} catch {
				// keep reaping the rest
			}
		}
	}

	/** Cancel only the runs whose scope is this session. */
	async cancelSessionRuns(): Promise<void> {
		for (const handle of this.handles.values()) {
			if (isTerminal(handle.status)) continue;
			const meta = readMetaFile(handle.runId);
			if (meta?.scope === "workspace") continue;
			try {
				await handle.cancel("abort");
			} catch {
				// keep reaping the rest
			}
		}
	}

	/** Footer and widget text: one line, or undefined when nothing runs. */
	statusLine(): string | undefined {
		const live = this.list().filter((handle) => !isTerminal(handle.status));
		if (live.length === 0) return undefined;
		// One run gets its own turns and preview; several would be a chatty footer,
		// so they collapse to a count.
		if (live.length > 1) return `delegate: ${live.length} running`;
		const only = live[0];
		if (!only) return undefined;
		const turns = formatTurns(only.progress.turns, only.maxTurns);
		const preview = only.progress.lastText ? ` · ${shortGoal(only.progress.lastText, 40)}` : "";
		return `delegate ${turns}${preview}`;
	}

	lines(): string[] {
		return this.list().map((handle) => {
			const outcome = handle.outcome;
			const usage = outcome ? formatUsage(outcome.usage) : formatUsage(handle.progress.usage);
			const status = outcome?.status ?? handle.status;
			const turns = outcome ? outcome.turns : handle.progress.turns;
			// From the handle, not the record: rendering the footer must not read a
			// file per run on every redraw.
			const scope = handle.scope;
			return [
				handle.runId,
				status,
				`${turns} turns`,
				formatDuration((outcome?.durationMs ?? Date.now() - handle.startedAt)),
				scope,
				usage,
				shortGoal(outcome?.goal ?? handle.goal, 70),
			].filter(Boolean).join(" · ");
		});
	}

	/** Formatted detail for one run, live or terminal. */
	describe(runId: string): string | undefined {
		const handle = this.handles.get(runId);
		const outcome = handle?.outcome ?? readOutcomeFile(runId);
		if (outcome) return formatOutcome(outcome);
		if (!handle) return undefined;
		const progress = handle.progress;
		return [
			`delegate ${handle.status}`,
			formatTurns(progress.turns, handle.maxTurns),
			formatDuration(Date.now() - handle.startedAt),
			formatUsage(progress.usage),
		"",
			`Goal: ${shortGoal(handle.goal, 100)}`,
			progress.lastText ? `Last text: ${shortGoal(progress.lastText, 300)}` : "",
			`Record: ${handle.runDir}`,
		].filter(Boolean).join("\n");
	}
}

/**
 * Same-process /reload handoff.
 *
 * The extension is reloaded; the runs are not. A process-global slot carries
 * the registry across the reload. A slot nobody claims expires, and expiry
 * cancels what it held so nothing is left unowned.
 */
const HUB_SYMBOL = Symbol.for("pi-delegate.reload-hub.v1");
const HANDOFF_TTL_MS = 30_000;

interface HandoffSlot {
	key: string;
	registry: RunRegistry;
	deadline: number;
	timer?: ReturnType<typeof setTimeout>;
}

interface Hub {
	slots: Map<string, HandoffSlot>;
}

function hub(): Hub {
	// SAFETY: the symbol key is private to this module, and a Symbol.for() global is
	// the only storage that survives an extension reload inside the same process.
	const globalObject = globalThis as unknown as Record<symbol, Hub | undefined>;
	let existing = globalObject[HUB_SYMBOL];
	if (!existing) {
		existing = { slots: new Map() };
		globalObject[HUB_SYMBOL] = existing;
	}
	return existing;
}

function handoffKey(sessionId: string, cwd: string): string {
	let real = cwd;
	try {
		real = realpathSync(cwd);
	} catch {
		// an unresolvable cwd is still a distinguishable key
	}
	return `${process.pid}|${sessionId}|${real}`;
}

export function publishHandoff(registry: RunRegistry, cwd: string, ttlMs: number = HANDOFF_TTL_MS): void {
	const slots = hub().slots;
	const key = handoffKey(registry.sessionId, cwd);
	const ttl = Math.max(0, ttlMs);
	// The slot owns the registry from here. A claim puts it back in the map; a
	// slot nobody claims expires into cancellation, so no entry goes stale.
	forgetRegistry(registry.sessionId);
	const previous = slots.get(key);
	if (previous?.timer) clearTimeout(previous.timer);
	const slot: HandoffSlot = { key, registry, deadline: Date.now() + ttl };
	slot.timer = setTimeout(() => {
		const current = slots.get(key);
		if (current !== slot) return;
		slots.delete(key);
		void slot.registry.cancelAll("abort");
	}, ttl);
	slot.timer.unref?.();
	slots.set(key, slot);
}

export function claimHandoff(sessionId: string, cwd: string): RunRegistry | undefined {
	const slots = hub().slots;
	const key = handoffKey(sessionId, cwd);
	const slot = slots.get(key);
	if (!slot) return undefined;
	if (slot.deadline < Date.now()) {
		if (slot.timer) clearTimeout(slot.timer);
		slots.delete(key);
		return undefined;
	}
	if (slot.timer) clearTimeout(slot.timer);
	slots.delete(key);
	return slot.registry;
}

export function discardHandoff(sessionId: string, cwd: string): void {
	const slots = hub().slots;
	const key = handoffKey(sessionId, cwd);
	const slot = slots.get(key);
	if (!slot) return;
	if (slot.timer) clearTimeout(slot.timer);
	slots.delete(key);
}

/**
 * One registry per session, resumed across /reload.
 *
 * The map is keyed by session id on purpose. A process can hold more than one
 * session (a session switch, a headless caller, a test), and a single
 * process-wide registry would carry one session's handles, claims and delivered
 * set into the next: a delegation started in session A would be announced in
 * session B, and a cancel there would kill A's child.
 */
const registries = new Map<string, RunRegistry>();
let active: RunRegistry | undefined;

function remember(registry: RunRegistry): RunRegistry {
	registries.set(registry.sessionId, registry);
	active = registry;
	return registry;
}

export function acquireRegistry(host: RegistryHost): { registry: RunRegistry; resumed: boolean } {
	const handed = claimHandoff(host.sessionId, host.cwd);
	const registry = handed ?? registries.get(host.sessionId) ?? new RunRegistry(host);
	registry.rebind(host);
	remember(registry);
	// This session is active again: report what settled while another one was.
	registry.flushDeferred();
	return { registry, resumed: handed !== undefined };
}

/** The registry of the most recently active session, for UI refresh. */
export function currentRegistry(): RunRegistry | undefined {
	return active;
}

/** Forget a session that has shut down and handed its runs off. */
export function forgetRegistry(sessionId: string): void {
	const registry = registries.get(sessionId);
	if (!registry) return;
	registries.delete(sessionId);
	if (active === registry) active = undefined;
}

/** Drop every registry. Tests use this between sessions in one process. */
export function resetRegistries(): void {
	registries.clear();
	active = undefined;
}

export function isRunFailure(status: RunStatus): boolean {
	return isFailure(status);
}

export { isTerminal };
