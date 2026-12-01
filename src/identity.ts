/**
 * identity.ts - prove which process is alive, and prove a tree is gone.
 *
 * A pid is not an identity. The kernel reuses the number space after a reboot
 * and after a wrap, so reporting a stranger's exit as ours is worse than
 * reporting nothing. Identity is (boot_id, pid, start), where start is field 22
 * of /proc/<pid>/stat.
 *
 * On a platform without a readable procfs the module degrades instead of
 * refusing to run: identity falls back to a liveness probe, containment falls
 * back to the owned process group, and absence is reported as `unproven`
 * rather than as proof. supportsFence() says which mode is in effect, and the
 * run outcome records it.
 *
 * The distinction that matters: "no observation found a survivor" and "no
 * observation was possible" are different statements. Collapsing the second into
 * the first is how a cancel off Linux reported "Process tree verified gone"
 * while the child was still running.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import type { ContainmentVerdict } from "./contract.ts";

/** The answer a single liveness probe can give. */
export type Probe = "alive" | "gone" | "unknown";

/**
 * How much of the process tree this platform lets us observe.
 *
 * full: procfs — identity, tag scan, descendant walk, group membership.
 * partial: signal 0 — a pid and a process group can be probed, nothing else.
 * none: neither, which is the only case where absence cannot be claimed.
 */
export type Observability = "full" | "partial" | "none";

export function observabilityFor(platform: NodeJS.Platform = process.platform): Observability {
	if (platform === "linux" && procfsAvailable()) return "full";
	if (platform === "win32") return "none";
	return "partial";
}

export function observability(): Observability {
	return observabilityFor();
}

export interface ProcessIdentity {
	bootId: string;
	pid: number;
	start: number;
}

/** A process group an execution owns, and the earliest start time it may hold. */
export interface ProcessGroupRef {
	pgid: number;
	since: number;
}

let cachedBootId: string | null | undefined;

/** True when /proc gives us identity and tag scanning. */
export function procfsAvailable(): boolean {
	return process.platform === "linux" && readProcStat(process.pid) !== undefined;
}

export function supportsFence(): boolean {
	return procfsAvailable();
}

export function bootId(): string | undefined {
	if (cachedBootId !== undefined) return cachedBootId ?? undefined;
	try {
		cachedBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
	} catch {
		cachedBootId = null;
	}
	return cachedBootId ?? undefined;
}

export interface ProcStat {
	pid: number;
	state: string;
	ppid: number;
	pgid: number;
	start: number;
}

/**
 * Read /proc/<pid>/stat. The comm field may contain spaces and parentheses, so
 * parsing starts after the last ')'.
 */
export function readProcStat(pid: number): ProcStat | undefined {
	let raw: string;
	try {
		raw = readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch {
		return undefined;
	}
	const close = raw.lastIndexOf(")");
	if (close < 0) return undefined;
	const fields = raw.slice(close + 2).trim().split(/\s+/);
	if (fields.length < 20) return undefined;
	const state = fields[0] ?? "";
	const ppid = Number(fields[1]);
	const pgid = Number(fields[2]);
	const start = Number(fields[19]);
	if (!Number.isFinite(ppid) || !Number.isFinite(pgid) || !Number.isFinite(start)) return undefined;
	return { pid, state, ppid, pgid, start };
}

export function pgidOf(pid: number): number | undefined {
	return readProcStat(pid)?.pgid;
}

export function processIdentity(pid: number): ProcessIdentity | undefined {
	const boot = bootId();
	const stat = readProcStat(pid);
	if (!boot || !stat) return undefined;
	return { bootId: boot, pid, start: stat.start };
}

/** True when this identity still names the same live process. */
export function identityAlive(identity: ProcessIdentity | undefined): boolean {
	if (!identity) return false;
	const boot = bootId();
	if (!boot) {
		// No identity source: a bare liveness probe is the honest fallback.
		try {
			process.kill(identity.pid, 0);
			return true;
		} catch {
			return false;
		}
	}
	if (identity.bootId !== boot) return false;
	const stat = readProcStat(identity.pid);
	if (!stat) return false;
	if (stat.state === "Z" || stat.state === "X") return false;
	return stat.start === identity.start;
}

export interface ProcEntry {
	pid: number;
	ppid: number;
	pgid: number;
	start: number;
	state: string;
}

export function listProcesses(): ProcEntry[] {
	if (process.platform !== "linux") return [];
	let names: string[];
	try {
		names = readdirSync("/proc");
	} catch {
		return [];
	}
	const out: ProcEntry[] = [];
	for (const name of names) {
		if (!/^\d+$/.test(name)) continue;
		const stat = readProcStat(Number(name));
		if (!stat) continue;
		out.push({ pid: stat.pid, ppid: stat.ppid, pgid: stat.pgid, start: stat.start, state: stat.state });
	}
	return out;
}

/** Every live descendant of the given roots, by ppid walk. */
export function descendantsOf(roots: readonly ProcessIdentity[]): number[] {
	if (roots.length === 0) return [];
	const procs = listProcesses();
	if (procs.length === 0) return [];
	const byParent = new Map<number, ProcEntry[]>();
	for (const proc of procs) {
		const list = byParent.get(proc.ppid);
		if (list) list.push(proc);
		else byParent.set(proc.ppid, [proc]);
	}
	const seen = new Set<number>();
	const queue: number[] = [];
	for (const root of roots) {
		const stat = readProcStat(root.pid);
		if (!stat || stat.start !== root.start) continue;
		queue.push(root.pid);
	}
	while (queue.length > 0) {
		const pid = queue.shift() as number;
		if (seen.has(pid)) continue;
		seen.add(pid);
		for (const child of byParent.get(pid) ?? []) {
			if (child.state === "Z" || child.state === "X") continue;
			queue.push(child.pid);
		}
	}
	return [...seen];
}

/**
 * Live members of the given process groups.
 *
 * This closes the shape the tag and the ppid walk both miss: a child that runs
 * env -i and outlives its parent. The since bound keeps a reused group id from
 * matching a stranger that predates the run.
 */
export function groupMembers(groups: readonly ProcessGroupRef[]): number[] {
	const wanted = new Map<number, number>();
	const own = pgidOf(process.pid);
	for (const group of groups) {
		if (!Number.isFinite(group.pgid) || group.pgid <= 1) continue;
		if (own !== undefined && group.pgid === own) continue;
		const seen = wanted.get(group.pgid);
		if (seen === undefined || group.since < seen) wanted.set(group.pgid, group.since);
	}
	if (wanted.size === 0) return [];
	const out: number[] = [];
	for (const proc of listProcesses()) {
		if (proc.pid === process.pid) continue;
		if (proc.state === "Z" || proc.state === "X") continue;
		const since = wanted.get(proc.pgid);
		if (since === undefined) continue;
		if (proc.start < since) continue;
		out.push(proc.pid);
	}
	return out;
}

/** Processes whose environment carries PI_DELEGATE_RUN=<tag>. */
export function taggedPids(tag: string): number[] {
	if (process.platform !== "linux") return [];
	const needle = `PI_DELEGATE_RUN=${tag}`;
	let names: string[];
	try {
		names = readdirSync("/proc");
	} catch {
		return [];
	}
	const out: number[] = [];
	for (const name of names) {
		if (!/^\d+$/.test(name)) continue;
		let env: string;
		try {
			env = readFileSync(`/proc/${name}/environ`, "utf8");
		} catch {
			continue;
		}
		if (env.split("\u0000").includes(needle)) out.push(Number(name));
	}
	return out;
}

/** Signal a process group, refusing the values that would hit our own group. */
export function signalGroup(pgid: number | undefined, signal: NodeJS.Signals): boolean {
	if (!pgid || pgid <= 1) return false;
	if (pgid === process.pid) return false;
	if (pgid === pgidOf(process.pid)) return false;
	try {
		process.kill(-pgid, signal);
		return true;
	} catch {
		return false;
	}
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

export interface FenceOptions {
	tag: string;
	identities: readonly ProcessIdentity[];
	groups?: readonly ProcessGroupRef[];
	deadlineMs?: number;
	pollMs?: number;
	signal?: NodeJS.Signals;
}

export interface FenceResult {
	ok: boolean;
	remaining: number[];
	rounds: number;
}

/**
 * The fence is the containment guarantee.
 *
 * A process group is escapable: setsid(2) moves a child into a new session and
 * a new group, after which kill(-pgid) reaches nothing. The tag survives a
 * reparented child, the ppid walk survives env -i, and the owned group survives
 * both. The loop unions the three views, re-reads each start time immediately
 * before signalling so a reused pid is never killed, and repeats until the set
 * is empty or the deadline expires.
 */
export async function fence(options: FenceOptions): Promise<FenceResult> {
	const deadline = Date.now() + (options.deadlineMs ?? 5000);
	const pollMs = options.pollMs ?? 50;
	const signal = options.signal ?? "SIGKILL";
	let rounds = 0;
	let remaining: number[] = [];
	while (true) {
		rounds += 1;
		const candidates = new Map<number, ProcessIdentity | undefined>();
		for (const pid of taggedPids(options.tag)) candidates.set(pid, processIdentity(pid));
		const roots = [...options.identities];
		for (const pid of descendantsOf(roots)) {
			if (!candidates.has(pid)) candidates.set(pid, processIdentity(pid));
		}
		for (const pid of groupMembers(options.groups ?? [])) {
			if (!candidates.has(pid)) candidates.set(pid, processIdentity(pid));
		}
		const taggedIdentities = [...candidates.values()].filter((identity): identity is ProcessIdentity => Boolean(identity));
		for (const pid of descendantsOf(taggedIdentities)) {
			if (!candidates.has(pid)) candidates.set(pid, processIdentity(pid));
		}
		remaining = [];
		for (const [pid, captured] of candidates) {
			if (pid === process.pid) continue;
			const current = readProcStat(pid);
			if (!current) continue;
			if (current.state === "Z" || current.state === "X") continue;
			if (captured && current.start !== captured.start) continue;
			try {
				process.kill(pid, signal);
				remaining.push(pid);
			} catch {
				continue;
			}
		}
		if (remaining.length === 0) return { ok: true, remaining: [], rounds };
		if (Date.now() >= deadline) break;
		await sleep(pollMs);
	}
	return { ok: remaining.length === 0, remaining, rounds };
}

/**
 * Probe one pid.
 *
 * /proc is authoritative when it exists. Otherwise signal 0 is a real
 * observation: ESRCH (no such process) proves the pid is gone, and EPERM proves
 * it exists and belongs to someone else. Anything else is unknown, and unknown
 * is reported as unknown.
 */
export function probePid(pid: number): Probe {
	if (!Number.isFinite(pid) || pid <= 0) return "unknown";
	if (process.platform === "linux") {
		const stat = readProcStat(pid);
		if (!stat) return "gone";
		return stat.state === "Z" || stat.state === "X" ? "gone" : "alive";
	}
	if (process.platform === "win32") return "unknown";
	try {
		process.kill(pid, 0);
		return "alive";
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return "gone";
		if (code === "EPERM") return "alive";
		return "unknown";
	}
}

/** Probe a process group, which is the only tree view a non-procfs platform has. */
export function probeGroup(pgid: number | undefined): Probe {
	if (!pgid || pgid <= 1) return "unknown";
	if (pgid === process.pid || pgid === pgidOf(process.pid)) return "unknown";
	if (process.platform === "win32") return "unknown";
	try {
		process.kill(-pgid, 0);
		return "alive";
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return "gone";
		if (code === "EPERM") return "alive";
		return "unknown";
	}
}

/**
 * Turn the observations into a verdict.
 *
 * An empty survivor set proves absence only when an observation was possible.
 * With no observation at all the answer is `unproven`, which the caller must
 * report instead of "verified gone".
 */
export function containmentVerdict(alive: readonly number[], observed: Observability): ContainmentVerdict {
	if (alive.length > 0) return "leaked";
	return observed === "none" ? "unproven" : "gone";
}

export interface VerifyResult {
	verdict: ContainmentVerdict;
	remaining: number[];
	observability: Observability;
}

/**
 * Prove absence rather than assume it: a signal is not a containment guarantee.
 *
 * Every view that the platform supports is unioned. On Linux that is the tag
 * scan, the descendant walk, and the owned group. Elsewhere it is the group and
 * the supervisor pid, or nothing — and nothing is reported as `unproven`.
 */
export function verifyGone(
	tag: string,
	identities: readonly ProcessIdentity[],
	groups: readonly ProcessGroupRef[] = [],
): VerifyResult {
	const alive = new Set<number>();
	for (const pid of taggedPids(tag)) {
		const stat = readProcStat(pid);
		if (stat && stat.state !== "Z" && stat.state !== "X") alive.add(pid);
	}
	for (const pid of descendantsOf(identities)) {
		const stat = readProcStat(pid);
		if (stat && stat.state !== "Z" && stat.state !== "X") alive.add(pid);
	}
	for (const pid of groupMembers(groups)) {
		const stat = readProcStat(pid);
		if (stat && stat.state !== "Z" && stat.state !== "X") alive.add(pid);
	}
	for (const identity of identities) {
		if (identityAlive(identity)) alive.add(identity.pid);
	}
	// The group probe is the fallback that still works off Linux: an ESRCH here
	// is a real observation, so it turns a guess into a result.
	let observed = false;
	for (const group of groups) {
		const probe = probeGroup(group.pgid);
		if (probe === "alive") alive.add(group.pgid);
		if (probe !== "unknown") observed = true;
	}
	for (const identity of identities) {
		const probe = probePid(identity.pid);
		if (probe === "alive") alive.add(identity.pid);
		if (probe !== "unknown") observed = true;
	}
	alive.delete(process.pid);
	const base = observability();
	// Without procfs, a successful probe of the group or the supervisor is the
	// whole observation: no tag scan, no descendant walk.
	const effective: Observability = base === "full" ? "full" : observed ? "partial" : "none";
	return {
		verdict: containmentVerdict([...alive], effective),
		remaining: [...alive],
		observability: effective,
	};
}

/**
 * Stop a whole tree, on the platforms that have one.
 *
 * POSIX gets a group signal; the process group is the only tree handle that
 * exists without procfs, and spawn(detached: true) makes the supervisor its
 * leader. Windows has no negative-pid signal, so taskkill /T walks the tree.
 */
export function killTree(pid: number | undefined, signal: NodeJS.Signals, graceful: boolean): boolean {
	if (!pid || pid <= 1) return false;
	if (process.platform === "win32") {
		const args = graceful ? ["/PID", String(pid), "/T"] : ["/PID", String(pid), "/T", "/F"];
		try {
			const result = spawnSync("taskkill", args, { windowsHide: true, timeout: 15_000 });
			return result.status === 0;
		} catch {
			return false;
		}
	}
	if (signalGroup(pid, signal)) return true;
	try {
		process.kill(pid, signal);
		return true;
	} catch {
		return false;
	}
}
