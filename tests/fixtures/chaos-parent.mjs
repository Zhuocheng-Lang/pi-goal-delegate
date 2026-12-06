/**
 * chaos-parent.mjs - a throwaway Pi-shaped parent, for the chaos suite.
 *
 * It admits one workspace run and then does nothing, so the suite can kill it
 * with SIGKILL and ask a fresh session whether it can adopt what it left behind.
 * The run id goes to stdout as one JSON line.
 */
import { startRun } from "../../src/run.ts";

const [cwd, sessionId] = process.argv.slice(2);
const handle = await startRun({
	goal: "a workspace run whose parent is about to die",
	maxTurns: 5,
	timeoutMinutes: 5,
	modelSource: "default",
	thinking: "off",
	cwd,
	sessionCwd: cwd,
	scope: "workspace",
	sessionId,
	inlineSettleMs: 0,
});
process.stdout.write(JSON.stringify({ runId: handle.runId }) + "\n");
setInterval(() => undefined, 1000);
