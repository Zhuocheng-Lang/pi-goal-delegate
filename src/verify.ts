/**
 * verify.ts - run the parent's own check on a completion claim.
 *
 * The product premise is "evidence, not claims", but until this existed the
 * evidence was a string the child wrote about itself: `doneWhen` only ever
 * reached the child as prose. A spec may now carry one command, and a
 * `complete` verdict is only taken at face value when that command exits 0.
 *
 * The command runs in the parent, in the child's own working directory, with
 * the parent's environment. Its exit status is the verdict; its output is kept
 * as bounded context for the human and the model.
 *
 * The command is a shell command line, by contract: `pnpm test --filter x` is
 * what a caller writes, and a pipeline or a redirect is a legitimate gate. It is
 * therefore spawned through a shell, which is exactly as much authority as the
 * caller already has: `verify` is chosen by the same agent that could run the
 * same string with the `bash` tool. It is not an injection boundary, and the
 * only defence that would matter here - refusing shell syntax - would break the
 * feature it defends.
 *
 * The tree is contained. A gate is a test command, and a test command starts
 * servers: `pnpm test` leaves a grandchild holding port 3000 when the gate times
 * out. Sending SIGKILL to the shell alone ends nothing that shell started. The
 * gate therefore runs detached, in its own process group, carrying
 * PI_DELEGATE_RUN=<runId>:verify:<side>:<attempt> in its environment, and every
 * exit path - status, timeout, abort, spawn failure - runs the fence and records
 * what it proved. A gate whose descendants survive it did not pass: a green
 * result produced by a leak is a result about a machine that is still busy.
 */

import { spawn } from "node:child_process";
import { containmentVerdict, fence, killTree, processIdentity, type Observability, type ProcessGroupRef, type ProcessIdentity } from "./identity.ts";
import type { VerificationRecord } from "./contract.ts";

const OUTPUT_LIMIT = 4000;
/** stdout may hold a structured result, so it keeps more than the display tail. */
const STDOUT_LIMIT = 64_000;

export interface VerifyRequest {
	command: string;
	cwd: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Explicit environment, normally filtered with the same policy as the child. */
	env?: NodeJS.ProcessEnv;
	/** The run this gate belongs to: the first part of its containment tag. */
	runId?: string;
	/** Which side runs it. A child gate and the parent recheck are different tags. */
	side?: "child" | "parent";
	/** Which attempt of that side this is, so a retry does not inherit a dead tag. */
	attempt?: number;
	/** Test seam: the platform whose containment model applies. */
	platform?: NodeJS.Platform;
}

function tail(text: string): string {
	const trimmed = text.trim();
	return trimmed.length > OUTPUT_LIMIT ? trimmed.slice(-OUTPUT_LIMIT) : trimmed;
}

/** The tag a gate's whole tree carries, so a fence can find it after the shell dies. */
export function verificationTag(request: Pick<VerifyRequest, "runId" | "side" | "attempt">): string {
	return `${request.runId ?? "unscoped"}:verify:${request.side ?? "parent"}:${request.attempt ?? 1}`;
}

/**
 * Run the command and report what it proved.
 *
 * A spawn failure and a timeout both produce `exitCode: null`: neither of them
 * is a pass, and neither of them is an exit status the child's claim survived.
 */
export async function runVerification(request: VerifyRequest): Promise<VerificationRecord> {
	const startedAt = Date.now();
	const timeoutMs = Math.max(1, request.timeoutMs ?? 120_000);
	const platform = request.platform ?? process.platform;
	const tag = verificationTag(request);
	const base = request.env ?? process.env;
	const environment: NodeJS.ProcessEnv = { ...base, PI_DELEGATE_RUN: tag };

	let output = "";
	let stdout = "";
	let timedOut = false;
	let exitCode: number | null = null;
	let exitSignal: string | null = null;
	let spawnError: string | undefined;
	let groups: ProcessGroupRef[] = [];
	let identities: ProcessIdentity[] = [];

	const child = await new Promise<ReturnType<typeof spawn> | undefined>((resolve) => {
		let spawned: ReturnType<typeof spawn>;
		try {
			// The shell is the contract, not an accident: see the module header. The
			// command comes from the delegating agent, which already holds shell
			// authority in this session, and PI_DELEGATE_ENV_DROP is what bounds what
			// it can reach.
			// nosemgrep: javascript.lang.security.audit.spawn-shell-true.spawn-shell-true
			spawned = spawn(request.command, [], {
				cwd: request.cwd,
				shell: true,
				detached: platform !== "win32",
				stdio: ["ignore", "pipe", "pipe"],
				env: environment,
				windowsHide: true,
			});
		} catch (error) {
			spawnError = String(error);
			resolve(undefined);
			return;
		}
		resolve(spawned);
	});

	if (!child) {
		const verdict = containmentVerdict([], platform === "win32" ? "partial" : "full");
		return {
			command: request.command,
			output: tail(spawnError ?? "spawn failed"),
			stdout: "",
			durationMs: Date.now() - startedAt,
			timedOut: false,
			exitCode: null,
			signal: null,
			containment: verdict,
			leakedPids: [],
		};
	}

	const pid = child.pid;
	// The gate root's identity is read here, while the shell is certainly alive.
	// Read after `close`, the pid is already gone and the record proves nothing:
	// the group handle would be empty and the fence would have to guess, so a
	// grandchild that outlived its shell on a platform without a tag scan was
	// invisible. A one-shot read is enough - the fence re-reads starts before
	// every signal, so a recycled pid is still refused.
	if (pid) {
		const identity = processIdentity(pid);
		if (identity) {
			identities = [identity];
			if (platform !== "win32") groups = [{ pgid: pid, since: identity.start }];
		}
	}
	const settle = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
		const accumulate = (chunk: Buffer) => {
			if (output.length > OUTPUT_LIMIT * 4) return;
			output += chunk.toString("utf8");
		};
		child.stdout?.on("data", (chunk: Buffer) => {
			if (stdout.length < STDOUT_LIMIT) stdout += chunk.toString("utf8");
			accumulate(chunk);
		});
		child.stderr?.on("data", accumulate);

		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;

		const stop = (signal: NodeJS.Signals) => {
			if (!pid) return;
			// The group first: the shell's children are the ones that hold ports.
			if (platform !== "win32") {
				try {
					process.kill(-pid, signal);
					return;
				} catch {
					// the group is already gone, or was never created
				}
			}
			killTree(pid, signal, signal !== "SIGKILL");
		};
		const finish = (code: number | null, signal: string | null) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			request.signal?.removeEventListener("abort", onAbort);
			resolve({ code, signal });
		};
		const onAbort = () => {
			stop("SIGKILL");
			finish(null, null);
		};

		timer = setTimeout(() => {
			timedOut = true;
			stop("SIGKILL");
		}, timeoutMs);
		timer.unref?.();

		request.signal?.addEventListener("abort", onAbort, { once: true });

		child.once("error", (error) => {
			output += String(error);
			spawnError = String(error);
			finish(null, null);
		});
		child.once("close", (code, signal) => {
			finish(code, signal);
		});
	});

	exitCode = timedOut ? null : settle.code;
	exitSignal = settle.signal;

	// Escape the surviving tree before measuring it: a fence that kills nothing
	// still proves the tree is gone, and a fence that finds survivors reports them.
	const fenced = await fence({ tag, identities, groups, deadlineMs: 2000 });
	const verdict = containmentVerdict(fenced.remaining, observabilityForGate(platform));
	return {
		command: request.command,
		output: tail(spawnError ? `${output}\n${spawnError}` : output),
		stdout: stdout.slice(-STDOUT_LIMIT),
		durationMs: Date.now() - startedAt,
		timedOut,
		exitCode,
		signal: exitSignal,
		containment: verdict,
		leakedPids: fenced.remaining,
	};
}

/** What a platform can observe about a gate's tree, for the containment verdict. */
function observabilityForGate(platform: NodeJS.Platform): Observability {
	if (platform === "linux" || platform === "darwin") return "full";
	if (platform === "win32") return "partial";
	return "none";
}

/** Whether a verification record names a passing gate. */
export function verificationPassed(record: VerificationRecord | undefined): boolean {
	if (!record) return false;
	if (record.timedOut) return false;
	if (record.exitCode !== 0) return false;
	// A gate whose descendants survived it is not a pass: the check described a
	// machine that was still running the thing it was checking.
	return (record.leakedPids?.length ?? 0) === 0;
}
