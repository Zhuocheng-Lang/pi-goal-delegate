#!/usr/bin/env node
/**
 * worker-host.mjs - a minimal Pi host for worker.ts, for tests only.
 *
 * The worker is the child half of a delegation: it registers two protocol tools
 * and a set of lifecycle hooks. This fixture imports the real worker and replays
 * a scripted sequence into those hooks, so a circuit-breaker branch runs in a
 * real subprocess with a real spec and a real result file, without a model and
 * without a network.
 *
 * Input: PI_DELEGATE_SPEC (written by the test) and PI_DELEGATE_WORKER_SCENARIO,
 * a JSON file of `{ activeTools?, sessionFile?, steps }` where each step is
 * `{ event, payload? }` or `{ event: "call_tool", name, params }`.
 * Output: one JSON summary line on stdout.
 */
import { readFileSync } from "node:fs";
import worker from "../../src/worker.ts";

const scenario = JSON.parse(readFileSync(process.env.PI_DELEGATE_WORKER_SCENARIO, "utf8"));

const hooks = new Map();
const tools = new Map();
const sent = [];
const aborted = [];
let activeTools = scenario.activeTools ?? ["bash", "read", "write", "goal_complete"];

const pi = {
	registerTool(tool) {
		tools.set(tool.name, tool);
	},
	on(name, handler) {
		const list = hooks.get(name) ?? [];
		list.push(handler);
		hooks.set(name, list);
	},
	getActiveTools() {
		return [...activeTools];
	},
	setActiveTools(next) {
		activeTools = [...next];
	},
	getThinkingLevel() {
		return "off";
	},
	sendUserMessage(message, options) {
		sent.push({ message, options });
	},
};

const ctx = {
	abort() {
		aborted.push(Date.now());
	},
	sessionManager: {
		getSessionFile() {
			return scenario.sessionFile;
		},
	},
};

worker(/** @type {any} */ (pi));

const transcript = [];

async function dispatch(event, payload) {
	const returned = [];
	for (const handler of hooks.get(event) ?? []) returned.push(await handler(payload ?? {}, ctx));
	transcript.push({ event, returned });
	return returned;
}

await dispatch("session_start", { type: "session_start", reason: "startup" });

for (const step of scenario.steps ?? []) {
	if (!step || typeof step.event !== "string") throw new Error("bad step: " + JSON.stringify(step));
	if (step.event === "call_tool") {
		const tool = tools.get(step.name);
		if (!tool) throw new Error("tool not registered: " + step.name);
		const result = await tool.execute("worker-call", step.params ?? {}, undefined, undefined, ctx);
		transcript.push({ event: "call_tool:" + step.name, returned: [result] });
		continue;
	}
	await dispatch(step.event, step.payload);
}

process.stdout.write(
	JSON.stringify({
		toolNames: [...tools.keys()],
		activeTools,
		sent: sent.length,
		continuations: sent.map((entry) => entry.message),
		aborted: aborted.length,
		transcript,
	}) + "\n",
);
