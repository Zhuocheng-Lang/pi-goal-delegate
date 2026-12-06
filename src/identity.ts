/**
 * identity.ts - prove which process is alive, and prove a tree is gone.
 *
 * A pid is not an identity. The kernel reuses the number space after a reboot
 * and after a wrap, so reporting a stranger's exit as ours is worse than
 * reporting nothing. Identity is a platform token:
 *
 *   linux   (boot_id, pid, start) from field 22 of /proc/<pid>/stat
 *   darwin  (pid, lstart) from ps, with a boot id from kern.boottime
 *   win32   (pid, creation time) from a CIM Win32_Process snapshot
 *
 * On a platform without any process table the module degrades instead of
 * refusing to run: identity falls back to a liveness probe, containment falls
 * back to the owned process group, and absence is reported as `unproven` rather
 * than as proof. supportsFence() says which mode is in effect, and the run
 * outcome records it.
 *
 * The distinction that matters: "no observation found a survivor" and "no
 * observation was possible" are different statements. Collapsing the second into
 * the first is how a cancel off Linux reported "Process tree verified gone"
 * while the child was still running. macOS now reads its whole process table
 * with ps (identity, tags, descendants) and Windows reads one CIM snapshot
 * (identity and descendants), so both can observe; only a platform where every
 * table call fails is `none`.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import type { ContainmentVerdict } from "./contract.ts";

/** The answer a single liveness probe can give. */
export type Probe = "alive" | "gone" | "unknown";

/**
 * How much of the process tree this platform lets us observe.
 *
 * full: identity, tag scan, descendant walk, group membership.
 * partial: identity and a live table, but no tag scan or no process groups
 *          (Windows: environment blocks of other processes are unreadable).
 * none: neither, which is the only case where absence cannot be claimed.
 */
export type Observability = "full" | "partial" | "none";

/**
 * What a platform offers, before this host is asked.
 *
 * The answer is a property of the platform, not of the machine running the
 * caller: asking about Linux from macOS returned "none" because the probe read
 * this host's /proc, which says that macOS cannot observe a Linux tree. The
 * host probe belongs in `observability()`, which is what a run records.
 */
export function observabilityFor(platform: NodeJS.Platform = process.platform): Observability {
	if (platform === "linux" || platform === "darwin") return "full";
	if (platform === "win32") return "partial";
	return "none";
}

/**
 * What this host can actually observe: its platform's view, minus a failed
 * probe. Only Linux has a probe that can fail, and a Linux without a readable
 * procfs has no table at all - claiming the view anyway is how "no observation
 * found a survivor" gets confused with "no observation was possible".
 */
export function observability(): Observability {
	if (process.platform === "linux" && !procfsAvailable()) return "none";
	return observabilityFor();
}

export interface ProcessIdentity {
	bootId: string;
	pid: number;
	/** The platform's start token: stat jiffies, epoch ms, or creation ms. */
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

/**
 * Whether a fence can prove a tree gone on this platform.
 *
 * Linux needs a readable procfs. macOS always has ps, and Windows always has
 * PowerShell and CIM; both get identity, a live table and a descendant walk. A
 * platform where the table call fails at runtime reports `unproven` from
 * verifyGone instead, which is the honest answer.
 */
export function supportsFence(platform: NodeJS.Platform = process.platform): boolean {
	if (platform === "linux") return procfsAvailable();
	return platform === "darwin" || platform === "win32";
}

export function bootId(): string | undefined {
	if (cachedBootId !== undefined) return cachedBootId ?? undefined;
	if (process.platform === "linux") {
		try {
			cachedBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
		} catch {
			cachedBootId = null;
		}
	} else if (process.platform === "darwin") {
		// kern.boottime prints "{ sec = 1730000000, usec = 0 } Thu Oct 31 ...".
		// The seconds are the boot identity: an identity recorded before a reboot
		// carries the previous value and is therefore provably stale.
		try {
			const raw = spawnSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], { encoding: "utf8", timeout: 3000 }).stdout ?? "";
			const seconds = /sec\s*=\s*(\d+)/u.exec(raw)?.[1];
			cachedBootId = seconds ? `darwin:${seconds}` : "darwin";
		} catch {
			cachedBootId = "darwin";
		}
	} else if (process.platform === "win32") {
		// A CIM snapshot needs one PowerShell start, and identity is already
		// creation time, which no reboot reproduces. The constant says only which
		// kind of token the start field holds.
		cachedBootId = "win32";
	} else {
		cachedBootId = null;
	}
	return cachedBootId ?? undefined;
}

/* ---------------------------------------------------------------- linux --- */

export interface ProcStat {
	pid: number;
	state: string;
	ppid: number;
	pgid: number;
	start: number;
	/** Cumulative user+system CPU time in milliseconds, when the table reports it. */
	cpuMs?: number;
}

let cachedTicks: number | undefined;

/** USER_HZ for the CPU-time fields of /proc/<pid>/stat. */
function clockTicks(): number {
	if (cachedTicks !== undefined) return cachedTicks;
	let ticks = 100;
	try {
		const raw = spawnSync("getconf", ["CLK_TCK"], { encoding: "utf8", timeout: 2000 }).stdout ?? "";
		const parsed = Number(raw.trim());
		if (Number.isFinite(parsed) && parsed > 0) ticks = parsed;
	} catch {
		// 100 is the value every Linux ABI in use reports
	}
	cachedTicks = ticks;
	return ticks;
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
	const fields = raw.slice(close + 2).trim().split(/\s+/u);
	if (fields.length < 20) return undefined;
	const state = fields[0] ?? "";
	const ppid = Number(fields[1]);
	const pgid = Number(fields[2]);
	const start = Number(fields[19]);
	if (!Number.isFinite(ppid) || !Number.isFinite(pgid) || !Number.isFinite(start)) return undefined;
	const user = Number(fields[11]);
	const system = Number(fields[12]);
	const cpuMs = Number.isFinite(user) && Number.isFinite(system) ? ((user + system) * 1000) / clockTicks() : undefined;
	return { pid, state, ppid, pgid, start, cpuMs };
}

export function pgidOf(pid: number): number | undefined {
	if (process.platform === "linux") return readProcStat(pid)?.pgid;
	if (process.platform === "darwin") return procOf(pid)?.pgid || undefined;
	return undefined;
}

/* ----------------------------------------------------- process tables --- */

export interface ProcEntry {
	pid: number;
	ppid: number;
	pgid: number;
	start: number;
	state: string;
	/** Cumulative CPU time in milliseconds, when the platform reports it. */
	cpuMs?: number;
	/** The PI_DELEGATE_RUN value this process carries, when the platform exposes it. */
	tag?: string;
}

/** The environment value a tag scan looks for, and the variable it lives in. */
export const TAG_VARIABLE = "PI_DELEGATE_RUN";

/**
 * Parse one `ps -axEww -o pid=,ppid=,lstart=,time=,stat=,command=` table.
 *
 * lstart is five whitespace-separated tokens (`Thu Dec  4 12:25:00 2025`) and
 * -E appends the environment to the command text, which is where a tag is read
 * from. A line whose state begins with Z is a zombie: it cannot act, and on a
 * non-reaping init it can stay forever.
 */
export function parsePsTable(stdout: string, tagName: string = TAG_VARIABLE): ProcEntry[] {
	const rows: ProcEntry[] = [];
	for (const line of stdout.split("\n")) {
		if (!line.trim()) continue;
		const match = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+([\d:.-]+)\s+(\S+)\s+(.*)$/u.exec(line);
		if (!match) continue;
		const state = match[5] ?? "";
		if (state.startsWith("Z")) continue;
		const parsed = Date.parse(match[3] ?? "");
		const start = Number.isFinite(parsed) ? parsed : hashStart(match[3] ?? "");
		const tag = new RegExp(`(?:^|\\s)${tagName}=([^\\s]+)`, "u").exec(match[6] ?? "")?.[1];
		rows.push({
			pid: Number(match[1]),
			ppid: Number(match[2]),
			// ps does not report a group id in this field set; the group probe is
			// what answers a group question on macOS.
			pgid: 0,
			start,
			state: state.slice(0, 1),
			cpuMs: psTimeToMs(match[4] ?? ""),
			...(tag ? { tag } : {}),
		});
	}
	return rows;
}

/**
 * `[[dd-]hh:]mm:ss[.cc]` as milliseconds.
 *
 * ps prints TIME with centiseconds ("00:00.10"), which is the format a macOS
 * table is read in; dropping the fraction made a live process look like it had
 * spent no CPU at all, which disabled the CPU-progress evidence.
 */
export function psTimeToMs(value: string): number | undefined {
	const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/u.exec(value.trim());
	if (!match) return undefined;
	const days = Number(match[1] ?? 0);
	const hours = Number(match[2] ?? 0);
	const minutes = Number(match[3]);
	const seconds = Number(match[4]);
	if (![days, hours, minutes, seconds].every(Number.isFinite)) return undefined;
	return Math.round((days * 86_400 + hours * 3600 + minutes * 60 + seconds) * 1000);
}

/** A stable number for a start string the runtime cannot parse. */
function hashStart(value: string): number {
	let hash = 0;
	for (let index = 0; index < value.length; index += 1) hash = (hash * 31 + value.charCodeAt(index)) | 0;
	return Math.abs(hash);
}

/**
 * Parse one PowerShell Win32_Process table: pid, ppid, creation .NET ticks and
 * the command line, one row per line, tab-separated.
 *
 * Creation time is the identity token: a recycled pid is created later, so the
 * token differs. Ticks are divided to milliseconds, which stay inside the safe
 * integer range where raw ticks would not.
 */
export function parseCimTable(stdout: string): ProcEntry[] {
	const rows: ProcEntry[] = [];
	for (const line of stdout.split(/\r?\n/u)) {
		if (!line.trim()) continue;
		const parts = line.split("\t");
		if (parts.length < 3) continue;
		const pid = Number(parts[0]);
		const ppid = Number(parts[1]);
		const ticks = Number(parts[2]);
		if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) continue;
		if (!Number.isFinite(ticks) || ticks <= 0) continue;
		rows.push({ pid, ppid, pgid: 0, start: Math.floor(ticks / 10_000), state: "R" });
	}
	return rows;
}

const CIM_SCRIPT = [
	"$out = @()",
	"foreach ($p in Get-CimInstance Win32_Process) {",
	"  $c = $p.CreationDate",
	"  if ($c -is [datetime]) { $t = $c.Ticks } else { $t = [System.Management.ManagementDateTimeConverter]::ToDateTime($c).Ticks }",
	"  $out += \"$($p.ProcessId)`t$($p.ParentProcessId)`t$t\"",
	"}",
	"$out -join \"`n\"",
].join("\n");

function powershellCommand(): string {
	return process.env.PI_DELEGATE_POWERSHELL?.trim() || "powershell";
}

/** One full ps table on macOS. Expensive enough that 250 ms of staleness is free. */
function darwinTable(): ProcEntry[] {
	const result = spawnSync(
		"/bin/ps",
		["-axEww", "-o", "pid=,ppid=,lstart=,time=,stat=,command="],
		{ encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, timeout: 10_000, maxBuffer: 32 * 1024 * 1024 },
	);
	if (result.status !== 0) return [];
	return parsePsTable(result.stdout ?? "");
}

/** One full CIM table on Windows (about 0.5 s: one PowerShell start). */
function windowsTable(): ProcEntry[] {
	const result = spawnSync(
		powershellCommand(),
		["-NoProfile", "-NonInteractive", "-Command", CIM_SCRIPT],
		{ encoding: "utf8", timeout: 15_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
	);
	if (result.status !== 0) return [];
	return parseCimTable(result.stdout ?? "");
}

let tableCache: { at: number; rows: ProcEntry[] } | undefined;
/**
 * How long one table read is reused.
 *
 * The read is a process start on macOS and about half a second of PowerShell on
 * Windows, and the callers that accept staleness are the ones watching a run:
 * a two-second-old table is inside a ten-minute stall window. Windows gets the
 * longer window because its read is the expensive one. Every liveness and fence
 * decision asks for a fresh table and is unaffected.
 */
const TABLE_CACHE_MS = process.platform === "win32" ? 2000 : 250;

/** Clear the short-lived table cache. Tests use it; a fence does not need to. */
export function resetProcessTableCache(): void {
	tableCache = undefined;
}

/**
 * The live process table of this machine, or an empty list when the platform
 * cannot produce one.
 *
 * /proc is read fresh every time: it is a kernel snapshot and costs one small
 * read per pid. ps and CIM cost a process start, so their result is reused for
 * 250 ms; a fence that runs longer than that re-reads anyway.
 */
export function listProcesses(options: { fresh?: boolean } = {}): ProcEntry[] {
	if (process.platform === "linux") return listProcessesLinux();
	if (process.platform === "darwin") return cachedTable(darwinTable, options.fresh);
	if (process.platform === "win32") return cachedTable(windowsTable, options.fresh);
	return [];
}

function cachedTable(read: () => ProcEntry[], fresh: boolean | undefined): ProcEntry[] {
	const now = Date.now();
	if (!fresh && tableCache && now - tableCache.at < TABLE_CACHE_MS) return tableCache.rows;
	const rows = read();
	tableCache = { at: now, rows };
	return rows;
}

function listProcessesLinux(): ProcEntry[] {
	let names: string[];
	try {
		names = readdirSync("/proc");
	} catch {
		return [];
	}
	const out: ProcEntry[] = [];
	for (const name of names) {
		if (!/^\d+$/u.test(name)) continue;
		const stat = readProcStat(Number(name));
		if (!stat) continue;
		out.push({
			pid: stat.pid,
			ppid: stat.ppid,
			pgid: stat.pgid,
			start: stat.start,
			state: stat.state,
			...(stat.cpuMs !== undefined ? { cpuMs: stat.cpuMs } : {}),
		});
	}
	return out;
}

/** One live row of the table, or undefined when it is gone (or unobservable). */
export function procOf(pid: number): ProcEntry | undefined {
	if (!Number.isFinite(pid) || pid <= 0) return undefined;
	if (process.platform === "linux") {
		const stat = readProcStat(pid);
		if (!stat) return undefined;
		return {
			pid: stat.pid,
			ppid: stat.ppid,
			pgid: stat.pgid,
			start: stat.start,
			state: stat.state,
			...(stat.cpuMs !== undefined ? { cpuMs: stat.cpuMs } : {}),
		};
	}
	return listProcesses().find((row) => row.pid === pid);
}

/** True when a row names the same process instance as a recorded identity. */
function sameProcess(row: ProcEntry | undefined, identity: ProcessIdentity): boolean {
	if (!row) return false;
	return row.start === identity.start;
}

/* ----------------------------------------------------------- identity --- */

export function processIdentity(pid: number): ProcessIdentity | undefined {
	const boot = bootId();
	if (!boot) return undefined;
	if (process.platform === "linux") {
		const stat = readProcStat(pid);
		if (!stat) return undefined;
		return { bootId: boot, pid, start: stat.start };
	}
	const row = procOf(pid);
	if (!row) return undefined;
	return { bootId: boot, pid, start: row.start };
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
	const row = procOf(identity.pid);
	if (!row) return false;
	if (row.state === "Z" || row.state === "X") return false;
	return row.start === identity.start;
}

/** Every live descendant of the given roots, by ppid walk. */
export function descendantsOf(roots: readonly ProcessIdentity[], options: { fresh?: boolean } = {}): number[] {
	if (roots.length === 0) return [];
	const procs = listProcesses(options);
	if (procs.length === 0) return [];
	const byParent = new Map<number, ProcEntry[]>();
	for (const proc of procs) {
		const list = byParent.get(proc.ppid);
		if (list) list.push(proc);
		else byParent.set(proc.ppid, [proc]);
	}
	const byPid = new Map<number, ProcEntry>();
	for (const proc of procs) byPid.set(proc.pid, proc);
	const seen = new Set<number>();
	const queue: number[] = [];
	for (const root of roots) {
		const row = byPid.get(root.pid);
		// A recorded identity that the table no longer matches cannot expand a
		// ppid edge: its numeric pid may have been recycled by a stranger.
		if (!sameProcess(row, root)) continue;
		queue.push(root.pid);
	}
	while (queue.length > 0) {
		const pid = queue.shift() as number;
		if (seen.has(pid)) continue;
		seen.add(pid);
		const parentStart = byPid.get(pid)?.start;
		for (const child of byParent.get(pid) ?? []) {
			if (child.state === "Z" || child.state === "X") continue;
			// A ppid edge is a claim about the past, and the start times are the only
			// proof of it. Windows keeps ParentProcessId pointing at a pid after that
			// process dies, so once the number is reused a stranger created before
			// the parent appears as its child - and would be killed by the fence.
			if (parentStart !== undefined && child.start < parentStart) continue;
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
 * matching a stranger that predates the run. Only POSIX has process groups;
 * Windows answers through the descendant walk and the creation guard instead.
 */
export function groupMembers(groups: readonly ProcessGroupRef[]): number[] {
	if (process.platform === "win32") return [];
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

/**
 * Processes whose environment carries PI_DELEGATE_RUN=<tag>.
 *
 * Linux reads /proc/<pid>/environ; macOS reads the environment ps prints after
 * the command with -E. Windows cannot read another process's environment at all,
 * so a tag scan there returns nothing and containment rests on the creation-
 * guarded descendant walk.
 */
export function taggedPids(tag: string): number[] {
	if (process.platform === "linux") {
		const needle = `${TAG_VARIABLE}=${tag}`;
		let names: string[];
		try {
			names = readdirSync("/proc");
		} catch {
			return [];
		}
		const out: number[] = [];
		for (const name of names) {
			if (!/^\d+$/u.test(name)) continue;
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
	if (process.platform === "darwin") {
		return listProcesses({ fresh: true })
			.filter((row) => row.tag === tag)
			.map((row) => row.pid);
	}
	return [];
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

/* -------------------------------------------------------------- fence --- */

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
 * both. The loop unions the views the platform offers, re-reads each start time
 * immediately before signalling so a reused pid is never killed, and repeats
 * until the set is empty or the deadline expires.
 */
export async function fence(options: FenceOptions): Promise<FenceResult> {
	const deadline = Date.now() + (options.deadlineMs ?? 5000);
	const pollMs = options.pollMs ?? 50;
	const signal = options.signal ?? "SIGKILL";
	let rounds = 0;
	let remaining: number[] = [];
	while (true) {
		rounds += 1;
		const captured = new Map<number, number | undefined>();
		for (const pid of taggedPids(options.tag)) captured.set(pid, procOf(pid)?.start);
		const roots = [...options.identities];
		for (const pid of descendantsOf(roots, { fresh: true })) {
			if (!captured.has(pid)) captured.set(pid, procOf(pid)?.start);
		}
		for (const pid of groupMembers(options.groups ?? [])) {
			if (!captured.has(pid)) captured.set(pid, procOf(pid)?.start);
		}
		const taggedIdentities = [...captured.entries()]
			.map(([pid, start]) => (start === undefined ? undefined : { bootId: bootId() ?? "", pid, start }))
			.filter((identity): identity is ProcessIdentity => Boolean(identity));
		for (const pid of descendantsOf(taggedIdentities, { fresh: true })) {
			if (!captured.has(pid)) captured.set(pid, procOf(pid)?.start);
		}
		remaining = [];
		for (const [pid, start] of captured) {
			if (pid === process.pid) continue;
			const current = procOf(pid);
			if (!current) continue;
			if (current.state === "Z" || current.state === "X") continue;
			if (start !== undefined && current.start !== start) continue;
			try {
				// Windows has no negative-pid signal: taskkill walks the tree by
				// parent edge, and the creation guard above already proved the root is
				// the process this run started.
				if (process.platform === "win32") {
					const killed = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 15_000 });
					if (killed.status !== 0) continue;
				} else {
					process.kill(pid, signal);
				}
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
 * The platform table is authoritative when it exists. Otherwise signal 0 is a
 * real observation: ESRCH (no such process) proves the pid is gone, and EPERM
 * proves it exists and belongs to someone else. Anything else is unknown, and
 * unknown is reported as unknown.
 */
export function probePid(pid: number): Probe {
	if (!Number.isFinite(pid) || pid <= 0) return "unknown";
	if (process.platform === "linux") {
		const stat = readProcStat(pid);
		if (!stat) return "gone";
		return stat.state === "Z" || stat.state === "X" ? "gone" : "alive";
	}
	// Windows reads the CIM table instead of signal 0: a protected process the
	// table cannot open is not a dead one, so an empty table is not proof here.
	if (process.platform === "win32") {
		const rows = listProcesses({ fresh: true });
		if (rows.length === 0) return "unknown";
		return rows.some((row) => row.pid === pid) ? "alive" : "gone";
	}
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

/** Probe a process group, which is the only tree view a non-procfs POSIX platform has. */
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

/** Whether a live row exists for a pid, ignoring zombies. */
function aliveRow(pid: number): boolean {
	const row = procOf(pid);
	return Boolean(row && row.state !== "Z" && row.state !== "X");
}

/**
 * Prove absence rather than assume it: a signal is not a containment guarantee.
 *
 * Every view that the platform supports is unioned. On Linux that is the tag
 * scan, the descendant walk, and the owned group; on macOS the tag scan and the
 * descendant walk; on Windows the creation-guarded descendant walk. Where a view
 * is unavailable it contributes nothing and does not pretend to have looked.
 */
export function verifyGone(
	tag: string,
	identities: readonly ProcessIdentity[],
	groups: readonly ProcessGroupRef[] = [],
): VerifyResult {
	const alive = new Set<number>();
	for (const pid of taggedPids(tag)) {
		if (aliveRow(pid)) alive.add(pid);
	}
	for (const pid of descendantsOf(identities, { fresh: true })) {
		if (aliveRow(pid)) alive.add(pid);
	}
	for (const pid of groupMembers(groups)) {
		if (aliveRow(pid)) alive.add(pid);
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
	// A partial platform proves absence only from an observation it could make:
	// a successful probe of the group or the supervisor, or a table it could read.
	const effective: Observability =
		base === "full" ? "full" : observed || (base === "partial" && listProcesses().length > 0) ? "partial" : "none";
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
 * leader. Windows has no negative-pid signal, so taskkill /T walks the tree and
 * the creation guard in fence() is what keeps a recycled pid out of it.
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
