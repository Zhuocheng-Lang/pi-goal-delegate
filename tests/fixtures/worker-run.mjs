/**
 * worker-run.mjs - drive the real worker.ts in a subprocess, for tests.
 *
 * The fixture `worker-host.mjs` replays a scripted scenario into the worker's
 * hooks; this module is the part every suite needs: a temporary directory, a
 * spec, a scenario file, and the parsed summary the host prints.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WORKER_HOST } from "../support.mjs";

/** One scripted worker run. Returns the exit status and the parsed host summary. */
export function runWorkerScenario(scenario, specOverrides = {}, options = {}) {
	const dir = options.dir ?? mkdtempSync(join(tmpdir(), "delegate-worker-"));
	if (!options.dir) options.cleanup?.push?.(dir);
	const specPath = join(dir, "spec.json");
	const scenarioPath = join(dir, "scenario.json");
	const spec = {
		version: 1,
		runId: "dl_worker_test",
		goal: "worker fixture goal",
		maxTurns: 10,
		timeoutMinutes: 5,
		deadline: Date.now() + 300_000,
		resultPath: join(dir, "result.json"),
		inboxPath: join(dir, "inbox.jsonl"),
		inboxAckPath: join(dir, "inbox.ack.json"),
		modelSource: "default",
		thinking: "off",
		cwd: dir,
		scope: "session",
		sessionId: "worker-session",
		createdAt: Date.now(),
		...specOverrides,
	};
	if (options.writeSpec !== false) writeFileSync(specPath, JSON.stringify(spec, null, 2));
	writeFileSync(scenarioPath, JSON.stringify(scenario));

	const run = spawnSync(process.execPath, [WORKER_HOST], {
		encoding: "utf8",
		timeout: 20_000,
		cwd: dir,
		env: {
			...process.env,
			...options.env,
			PI_DELEGATE_SPEC: specPath,
			PI_DELEGATE_WORKER_SCENARIO: scenarioPath,
		},
	});
	const summary = (() => {
		try {
			return JSON.parse(run.stdout.trim().split("\n").pop() ?? "{}");
		} catch {
			return {};
		}
	})();
	let result;
	try {
		result = JSON.parse(readFileSync(spec.resultPath, "utf8"));
	} catch {
		result = undefined;
	}
	return { status: run.status, stdout: run.stdout, stderr: run.stderr, summary, spec, dir, result };
}

/** Remove a directory a suite created. */
export function removeDir(dir) {
	rmSync(dir, { recursive: true, force: true });
}
