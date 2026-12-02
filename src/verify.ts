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
 */

import { spawn } from "node:child_process";
import type { VerificationRecord } from "./contract.ts";

const OUTPUT_LIMIT = 4000;

export interface VerifyRequest {
	command: string;
	cwd: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Explicit environment, normally filtered with the same policy as the child. */
	env?: NodeJS.ProcessEnv;
}

function tail(text: string): string {
	const trimmed = text.trim();
	return trimmed.length > OUTPUT_LIMIT ? trimmed.slice(-OUTPUT_LIMIT) : trimmed;
}

/**
 * Run the command and report what it proved.
 *
 * A spawn failure and a timeout both produce `exitCode: null`: neither of them
 * is a pass, and neither of them is an exit status the child's claim survived.
 */
export function runVerification(request: VerifyRequest): Promise<VerificationRecord> {
	const startedAt = Date.now();
	const timeoutMs = Math.max(1, request.timeoutMs ?? 120_000);
	return new Promise<VerificationRecord>((resolve) => {
		let output = "";
		let settled = false;
		let timedOut = false;
		let timer: ReturnType<typeof setTimeout> | undefined;

		const finish = (record: Omit<VerificationRecord, "command" | "output" | "durationMs" | "timedOut">) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			request.signal?.removeEventListener("abort", onAbort);
			resolve({
				command: request.command,
				output: tail(output),
				durationMs: Date.now() - startedAt,
				timedOut,
				...record,
			});
		};

		let child;
		try {
			// The shell is the contract, not an accident: see the module header. The
			// command comes from the delegating agent, which already holds shell
			// authority in this session, and `PI_DELEGATE_ENV_DROP` is what bounds
			// what it can reach.
			// nosemgrep: javascript.lang.security.audit.spawn-shell-true.spawn-shell-true
			child = spawn(request.command, [], {
				cwd: request.cwd,
				shell: true,
				stdio: ["ignore", "pipe", "pipe"],
				env: request.env ?? process.env,
				windowsHide: true,
			});
		} catch (error) {
			output += String(error);
			finish({ exitCode: null, signal: null });
			return;
		}

		const accumulate = (chunk: Buffer) => {
			if (output.length > OUTPUT_LIMIT * 4) return;
			output += chunk.toString("utf8");
		};
		child.stdout?.on("data", accumulate);
		child.stderr?.on("data", accumulate);

		const kill = () => {
			try {
				child.kill("SIGKILL");
			} catch {
				// already gone
			}
		};
		const onAbort = () => {
			kill();
			finish({ exitCode: null, signal: null });
		};

		timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, timeoutMs);
		timer.unref?.();

		request.signal?.addEventListener("abort", onAbort, { once: true });

		child.once("error", (error) => {
			output += String(error);
			finish({ exitCode: null, signal: null });
		});
		child.once("close", (code, signal) => {
			if (settled) return;
			finish({ exitCode: timedOut ? null : code, signal });
		});
	});
}
