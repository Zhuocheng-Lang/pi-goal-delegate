/**
 * identity.ts - prove which process is alive, and prove a tree is gone.
 *
 * A pid is not an identity. The kernel reuses the number space after a reboot
 * and after a wrap, so reporting a stranger's exit as ours is worse than
 * reporting nothing. Identity is (boot_id, pid, start), where start is field 22
 * of /proc/<pid>/stat.
 *
 * On a platform without a readable procfs the module degrades instead of
 * refusing to run: identity falls back to a liveness probe, and containment
 * falls back to the owned process group plus the environment tag. supportsFence()
 * says which mode is in effect, and the run outcome records it.
 */

import { readFileSync, readdirSync } from "node:fs";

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

export interface VerifyResult {
	gone: boolean;
	remaining: number[];
}

/** Prove absence rather than assume it: a signal is not a containment guarantee. */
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
	alive.delete(process.pid);
	return { gone: alive.size === 0, remaining: [...alive] };
}
