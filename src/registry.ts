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

import { readdirSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
	formatDuration,
	formatUsage,
	isFailure,
	isTerminal,
	shortGoal,
	type RunProgress,
	type RunStatus,
} from "./contract.ts";
import {
	attachRun,
	formatOutcome,
	readMetaFile,
	readOutcomeFile,
	readSpecFile,
	startRun,
	type RunHandle,
	type RunOutcome,
	type StartRequest,
} from "./run.ts";
import { delegateRoot, runPaths, writeJsonAtomic } from "./spawn.ts";
import { identityAlive, processIdentity, type ProcessIdentity } from "./identity.ts";
import { pruneRunRecords, type PruneResult } from "./retention.ts";

export interface RegistryHost {
	sessionId: string;
	cwd: string;
	thinking: string;
	parentModel?: string;
	activeTools: readonly string[];
	/** Inject a message that participates in the model's context. */
	deliver: (message: { content: string; summary: string; runIds: string[] }) => void;
	/** Redraw the footer for one registry. Called on settle, so no status goes stale. */
	refresh: (registry: RunRegistry) => void;
}

export interface StartOptions {
	goal: string;
	doneWhen?: string;
	context?: string;
	maxTurns: number;
	timeoutMinutes: number;
	model?: string;
	thinking?: string;
	tools?: string;
	cwd?: string;
	scope?: "session" | "workspace";
	isolated?: boolean;
	inlineSettleMs?: number;
	/** TUI hook: called when live progress changes. */
	onProgress?: (progress: RunProgress, status: RunStatus) => void;
}

export interface AwaitOptions {
	runIds: string[];
	mode?: "all" | "any";
	waitMs?: number;
	signal?: AbortSignal;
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
	verifiedGone: boolean;
	unknown: string[];
	note?: string;
}

const DELIVERY_WINDOW_MS = 150;
const DEFAULT_WAIT_MS = 30_000;
const MAX_WAIT_MS = 50_000;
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
		usage: handle.progress.usage,
		exitCode: null,
		signal: null,
		containment: "fence",
	};
}

export class RunRegistry {
	private readonly handles = new Map<string, RunHandle>();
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

	/** Admit a run. Returns after admission plus the bounded inline window. */
	async start(options: StartOptions): Promise<RunHandle> {
		const onProgress = options.onProgress;
		const request: StartRequest = {
			goal: options.goal,
			doneWhen: options.doneWhen,
			context: options.context,
			maxTurns: options.maxTurns,
			timeoutMinutes: options.timeoutMinutes,
			model: options.model ?? this.host.parentModel,
			modelSource: options.model ? "explicit" : this.host.parentModel ? "inherited" : "default",
			thinking: options.thinking ?? this.host.thinking,
			tools: options.tools,
			cwd: options.cwd ?? this.host.cwd,
			sessionCwd: this.host.cwd,
			scope: options.scope ?? "session",
			sessionId: this.host.sessionId,
			isolated: options.isolated,
			inlineSettleMs: options.inlineSettleMs,
			parentActiveTools: this.host.activeTools,
			onProgress: (progress, status) => {
				onProgress?.(progress, status);
			},
			onSettle: (outcome) => this.onSettle(outcome),
			onAdmitted: (handle) => {
				// Admitted is not settled: register and claim now, so the run is
				// visible in the footer and cancelling it is possible while the
				// bounded inline window is still open.
				this.handles.set(handle.runId, handle);
				this.claim([handle.runId]);
			},
		};
		const handle = await startRun(request);
		this.handles.set(handle.runId, handle);
		if (handle.outcome?.settledInline) this.consume([handle.runId]);
		this.release([handle.runId]);
		return handle;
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
			if (identityAlive(meta.identity as ProcessIdentity | undefined)) {
				const ownerAlive = identityAlive(meta.owner?.identity as ProcessIdentity | undefined);
				if (ownerAlive) continue;
			}
			const spec = readSpecFile(name);
			if (!spec) continue;
			const handle = await attachRun(name, spec, {
				onSettle: (outcome) => this.onSettle(outcome),
			});
			if (!handle) {
				// No provable liveness: report lost once, never as completed.
				const lost: RunOutcome = {
					version: 1,
					runId: name,
					runDir: runPaths(name).dir,
					goal: meta.goal,
					status: "lost",
					turns: 0,
					maxTurns: meta.maxTurns,
					toolCalls: 0,
					durationMs: 0,
					summary: "No exit record and no provable liveness: the delegation is lost, not complete.",
					model: meta.model,
					modelSource: meta.modelSource,
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 },
					exitCode: null,
					signal: null,
					containment: meta.containment,
				};
				writeJsonAtomic(runPaths(name).outcome, lost);
				writeJsonAtomic(runPaths(name).meta, { ...meta, surfaced: true });
				this.enqueue(lost);
				continue;
			}
			this.handles.set(handle.runId, handle);
			// Ownership moved. Record it: leaving the dead owner in place would let
			// a second session opened in this directory adopt the same run again.
			writeJsonAtomic(runPaths(name).meta, {
				...meta,
				owner: { pid: process.pid, sessionId: this.host.sessionId, identity: processIdentity(process.pid) },
			});
			adopted.push(handle);
		}
		return adopted;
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
			if (outcome.summary) lines.push(`  result: ${shortGoal(outcome.summary, 400)}`);
			if (outcome.evidence) lines.push(`  evidence: ${shortGoal(outcome.evidence, 400)}`);
		}
		const content = [
			"# Delegation settled",
			"",
			...lines,
			"",
			`Call delegate_await({ runIds: [${pending.map((outcome) => JSON.stringify(outcome.runId)).join(", ")}] }) for the full outcome, or read the run record under ${delegateRoot()}.`,
		].join("\n");
		const summary = pending.map((outcome) => `${outcome.runId}:${outcome.status}`).join(", ");
		try {
			this.host.deliver({ content, summary, runIds: pending.map((outcome) => outcome.runId) });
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
			if (!options.signal?.aborted) this.consume(settledIds);
			const result: AwaitResult = {
				settled: mode === "any" ? outcomes.length > 0 : outcomes.length === known.length,
				timedOutWaiting,
				outcomes,
				stillRunning,
				unknown,
			};
			if (expired) {
				result.note =
					"The wait ended at waitMs; nothing was cancelled. A delegation takes minutes: end the turn and let the completion message wake you, or wait again.";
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
		let verifiedGone = true;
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
			if (outcome.leakedPids?.length) verifiedGone = false;
		}
		if (known.length > 0) this.consume(known);
		const result: CancelResult = { outcomes, verifiedGone, unknown };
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
		const turns = `${only.progress.turns}/${only.maxTurns}`;
		const preview = only.progress.lastText ? ` · ${shortGoal(only.progress.lastText, 40)}` : "";
		return `delegate ${turns} turns${preview}`;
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
			`${progress.turns}/${handle.maxTurns} turns`,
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
