/**
 * Tests for /delegate, the human path.
 *
 * The command is a second front end for the same registry the delegate_* tools
 * use, so these tests pin the parity the gaps list complained about: the same
 * option names, the same numeric limits, prefix resolution for every
 * subcommand, and --cwd resolved against the session directory.
 *
 * The command has three output modes and each one is exercised: rpc goes
 * through ui.notify, tui also draws the footer and asks the user to pick a run,
 * and a plain print session writes to stdout.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

import { registerDelegateCommand } from "../src/command.ts";
import { RunRegistry } from "../src/registry.ts";
import { runPaths } from "../src/spawn.ts";
import { delegateEnv, projectDir, waitFor } from "./support.mjs";

function makeRegistry(t, cwd) {
	const registry = new RunRegistry({
		sessionId: "cmd-session",
		cwd,
		thinking: "off",
		parentModel: "faux/faux-1",
		activeTools: ["codemode"],
		deliver: () => {},
		refresh: () => {},
	});
	t.after(() => registry.cancelAll("abort"));
	return registry;
}

/**
 * A Pi command host: capture the handler, the notifications, and the footer.
 *
 * The non-interactive output sink is injected rather than taken from the process:
 * replacing `process.stdout.write` also replaces the channel the test runner
 * speaks on, which silently swallowed every result reported while the patch was
 * installed. A test harness must not be able to do that.
 */
function harness(registry, cwd, options = {}) {
	const notes = [];
	const printed = [];
	const commands = new Map();
	const hooks = new Map();
	const statuses = [];
	const widgets = [];
	const pi = {
		registerCommand(name, definition) {
			commands.set(name, definition);
		},
		on(name, handler) {
			const list = hooks.get(name) ?? [];
			list.push(handler);
			hooks.set(name, list);
		},
	};
	const ctx = {
		mode: options.mode ?? "rpc",
		cwd,
		ui: {
			notify: (text, level) => notes.push({ text, level: level ?? "info" }),
			setStatus: (_key, value) => statuses.push(value),
			setWidget: (_key, value) => widgets.push(value),
			select: options.select ?? (async () => undefined),
			async custom(factory) {
				const component = await factory({ requestRender() {} }, undefined, undefined, (result) => overlays.push({ done: result }));
				overlays.push({ component });
				return undefined;
			},
		},
	};
	const overlays = [];
	registerDelegateCommand(/** @type {any} */ (pi), {
		registryFor: () => registry,
		defaults: options.defaults ?? { maxTurns: 150, timeoutMinutes: 60 },
		...(options.doctor ? { doctor: options.doctor } : {}),
		...(options.uiAvailable !== undefined ? { uiAvailable: options.uiAvailable } : {}),
		...(options.watchComponents ? { watchComponents: options.watchComponents } : {}),
		write: (line) => printed.push(line),
	});
	const command = commands.get("delegate");
	assert.ok(command, "the command is registered");
	return {
		registry,
		run: (args) => command.handler(args, ctx),
		completions: (prefix) => command.getArgumentCompletions(prefix),
		async shutdown(event) {
			for (const handler of hooks.get("session_shutdown") ?? []) await handler(event, ctx);
		},
		notes,
		statuses,
		widgets,
		overlays,
		printed: () => printed.join("\n"),
		text: () => notes.map((note) => note.text).join("\n"),
		lastLevel: () => notes.at(-1)?.level,
	};
}

/** Start one run through the command and return its record. */
async function startOne(h, args) {
	await h.run(args);
	const handle = h.registry.list().at(-1);
	assert.ok(handle, "the command started a run");
	return { handle, spec: JSON.parse(readFileSync(runPaths(handle.runId).spec, "utf8")) };
}


test("/delegate rejects budgets the tool schema would reject", async (t) => {
	delegateEnv(t, { name: "bounds" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const h = harness(registry, cwd);

	for (const [args, expected] of /** @type {Array<[string, RegExp]>} */ ([
		["a goal --turns 501", /--turns must be at most 500/],
		["a goal --turns 0", /--turns must be a number of at least 1/],
		["a goal --turns maybe", /--turns must be a number/],
		["a goal --minutes 241", /--minutes must be at most 240/],
		["a goal --minutes 0", /--minutes must be a number of at least 1/],
		["a goal --scope universe", /--scope must be session or workspace/],
		["a goal --isolated=sometimes", /--isolated takes true or false/],
		["a goal --turns", /--turns needs a value/],
	])) {
		await h.run(args);
		assert.match(h.text(), expected, args);
		assert.equal(h.lastLevel(), "error", args);
	}
	assert.equal(registry.list().length, 0, "a rejected invocation starts nothing");
});

test("/delegate accepts the documented boundary values", async (t) => {
	delegateEnv(t, { name: "bounds-ok" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd);
	const { spec } = await startOne(h, "boundary goal --turns 500 --minutes 240");
	assert.equal(spec.maxTurns, 500);
	assert.equal(spec.timeoutMinutes, 240);
});

test("/delegate resolves a relative --cwd against the session directory", async (t) => {
	delegateEnv(t, { name: "cwd" });
	const cwd = projectDir(t, "cwd");
	mkdirSync(resolve(cwd, "packages", "app"), { recursive: true });
	const h = harness(makeRegistry(t, cwd), cwd);
	const { spec } = await startOne(h, "cwd goal --cwd packages/app");
	assert.equal(spec.cwd, resolve(cwd, "packages", "app"));
	assert.notEqual(spec.cwd, resolve(process.cwd(), "packages/app"), "not this process working directory");
});

test("/delegate --isolated reaches the child command line", async (t) => {
	delegateEnv(t, { name: "isolated" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd);
	const { spec } = await startOne(h, "isolated goal --isolated");
	assert.equal(spec.isolated, true);
	const argv = spec.child;
	assert.ok(argv.args.includes("--no-extensions"), "--isolated drops ambient extensions");
	assert.ok(argv.args.includes("--no-skills"));
	assert.ok(argv.args.includes("--no-mcp"));
	assert.ok(argv.args.includes("--no-context-files"));

	const { spec: plain } = await startOne(h, "plain goal");
	assert.equal(plain.isolated, false, "the default is not isolated");

	const { spec: off } = await startOne(h, "explicitly on --isolated=false");
	assert.equal(off.isolated, false, "the flag can be stated and denied");
});

test("/delegate passes the model, tools, done and context options through", async (t) => {
	delegateEnv(t, { name: "options" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd);
	const { spec } = await startOne(
		h,
		'ship it --model faux/cheap --tools read,grep --done "npm test exits 0" --context "the API is stable"',
	);
	assert.equal(spec.model, "faux/cheap");
	assert.equal(spec.tools, "read,grep");
	assert.equal(spec.doneWhen, "npm test exits 0", "a quoted value is one argument, not three");
	assert.equal(spec.context, "the API is stable");
	assert.equal(spec.goal, "ship it", "quoted options do not leak into the goal");
});

test("/delegate passes a structured-result schema and depth budget", async (t) => {
	delegateEnv(t, { name: "schema-depth" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd);
	const { spec } = await startOne(h, "typed goal --depth 1 --schema '{\"type\":\"object\",\"required\":[\"files\"]}'");
	assert.equal(spec.maxDepth, 1);
	assert.equal(spec.depth, 0);
	assert.deepEqual(spec.resultSchema, { type: "object", required: ["files"] });
});

test("/delegate keeps an unknown option in the goal instead of guessing", async (t) => {
	delegateEnv(t, { name: "unknown-flag" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd);
	const { spec } = await startOne(h, "explain --nope the parser");
	assert.equal(spec.goal, "explain --nope the parser");
});

test("/delegate asks for a goal when only options are given", async (t) => {
	delegateEnv(t, { name: "no-goal" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const h = harness(registry, cwd);
	await h.run("--turns 5");
	assert.equal(h.lastLevel(), "error");
	assert.match(h.text(), /Usage: \/delegate/);
	assert.equal(registry.list().length, 0);
});

test("/delegate cancel resolves a run id prefix like read and log", async (t) => {
	delegateEnv(t, { name: "cancel", fake: "nap" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const h = harness(registry, cwd);
	// Outside the TUI the command waits for the outcome, so the start is not
	// awaited until the cancel gives it one.
	const starting = h.run("nap goal");
	const handle = await waitFor(() => registry.list().at(-1), { label: "the command to admit a run" });
	const prefix = handle.runId.slice(0, 10);
	assert.notEqual(prefix, handle.runId, "the prefix is an abbreviation");

	await h.run("cancel " + prefix);
	await starting;
	assert.equal(registry.list().at(-1)?.outcome?.status, "aborted", "the prefix found the run");
	assert.match(h.text(), /delegate aborted/);
});

test("/delegate read and log resolve the same prefix", async (t) => {
	delegateEnv(t, { name: "readlog", fake: "crash" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const h = harness(registry, cwd);
	await h.run("crash goal");
	const handle = registry.list().at(-1);
	assert.ok(handle);
	const prefix = handle.runId.slice(0, 10);

	await h.run("read " + prefix);
	assert.match(h.text(), new RegExp(handle.runId), "read resolved the prefix");

	await h.run("log " + prefix);
	assert.match(h.text(), /provider exploded/, "log printed the child stderr of the same run");

	await h.run("read zzzz");
	assert.match(h.text(), /No matching run/);
});

test("/delegate read and log default to the most recent run", async (t) => {
	delegateEnv(t, { name: "defaults" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const h = harness(registry, cwd);
	const { handle } = await startOne(h, "a completed goal");

	await h.run("read");
	assert.match(h.text(), new RegExp(handle.runId), "read with no argument picks the newest run");

	await h.run("log");
	assert.match(h.text(), /no child stderr/, "a quiet child has an empty stderr log");
});

test("/delegate log shows the end of a large child log without reading all of it", async (t) => {
	delegateEnv(t, { name: "log-tail" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const h = harness(registry, cwd);
	const { handle } = await startOne(h, "a completed goal");
	const logPath = runPaths(handle.runId).log;
	const filler = "x".repeat(200_000);
	writeFileSync(logPath, "FIRST-LINE\n" + filler + "\n" + Array.from({ length: 5 }, (_, index) => "LINE " + index).join("\n") + "\nLAST-LINE\n");

	await h.run("log");
	const text = h.text();
	assert.match(text, /LAST-LINE/, "the tail is shown");
	assert.doesNotMatch(text, /FIRST-LINE/, "the head of a large log is not read");
	assert.ok(text.length < 70_000, "and the output stays inside the tail window (" + text.length + " bytes)");
});

test("/delegate log says so when the child log is gone", async (t) => {
	delegateEnv(t, { name: "loggone" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const h = harness(registry, cwd);
	const { handle } = await startOne(h, "a completed goal");
	const logPath = runPaths(handle.runId).log;
	if (existsSync(logPath)) unlinkSync(logPath);
	await h.run("log " + handle.runId);
	assert.match(h.text(), /no child log yet/);
});

test("/delegate cancel refuses an ambiguous or unknown prefix", async (t) => {
	delegateEnv(t, { name: "cancel-unknown", fake: "nap" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const h = harness(registry, cwd);
	// A second live writer in one checkout is refused, so the second run works
	// elsewhere: this case is about prefix resolution.
	const elsewhere = projectDir(t, "cwd-two");
	const first = h.run("nap goal one");
	const second = h.run("nap goal two --cwd " + elsewhere);
	await waitFor(() => registry.list().length === 2, { label: "both runs to be admitted" });

	// The two starts were not awaited, so their own "delegate started" notes can
	// land after these: assert on the refusal itself, not on note order.
	const refusals = () => h.notes.filter((note) => note.level === "error").map((note) => note.text);
	await h.run("cancel dl_");
	assert.ok(
		refusals().some((text) => /No matching run: dl_$/.test(text)),
		"a prefix matching both runs is refused",
	);
	assert.equal(registry.list().filter((handle) => handle.outcome).length, 0, "nothing was cancelled");

	await h.run("cancel dl_zzzzzz");
	assert.ok(
		refusals().some((text) => /No matching run: dl_zzzzzz/.test(text)),
		"a prefix matching nothing is refused",
	);

	await registry.cancelRuns({ runIds: registry.list().map((handle) => handle.runId), graceMs: 0 });
	await Promise.all([first, second]);
});

test("/delegate cancel with no argument stops the newest run, all stops every run", async (t) => {
	delegateEnv(t, { name: "cancel-forms", fake: "nap" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const h = harness(registry, cwd);
	const elsewhere = projectDir(t, "cwd-two");
	const first = h.run("nap goal one");
	const second = h.run("nap goal two --cwd " + elsewhere);
	await waitFor(() => registry.list().length === 2, { label: "both runs to be admitted" });
	const [a, b] = registry.list();

	await h.run("cancel");
	assert.equal(b.outcome?.status, "aborted", "no argument means the newest run");
	assert.equal(a.outcome, undefined, "and leaves the older one alone");

	await h.run("cancel all");
	assert.equal(a.outcome?.status, "aborted", "all means every running run");
	await Promise.all([first, second]);

	await h.run("cancel");
	assert.match(h.text(), /No running delegations to cancel/, "a session with nothing live says so");
});

test("/delegate -- ends option parsing so a goal may contain its own flags", async (t) => {
	delegateEnv(t, { name: "dashdash" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd);
	const { spec } = await startOne(h, "-- fix the --turns parser");
	assert.equal(spec.goal, "fix the --turns parser");
	assert.equal(spec.maxTurns, 150, "the goal text is not an option");
});

test("/delegate usage documents every option the tool accepts", async (t) => {
	delegateEnv(t, { name: "usage" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd);
	await h.run("");
	const usage = h.text();
	for (const option of ["--model", "--turns", "--minutes", "--done", "--context", "--tools", "--scope", "--isolated", "--cwd", "--depth", "--schema"]) {
		assert.ok(usage.includes(option), "usage names " + option);
	}
	assert.match(usage, /1-500/, "the turn cap is stated");
	assert.match(usage, /1-240/, "the wall-clock cap is stated");
});

test("/delegate offers completions for its subcommands", async (t) => {
	delegateEnv(t, { name: "completions" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd);
	assert.deepEqual(h.completions("c").map((item) => item.value), ["cancel"]);
	assert.deepEqual(h.completions("l").map((item) => item.value), ["list", "log"]);
	assert.equal(h.completions("z"), null, "no match offers no list");
});

test("/delegate list reports an empty session with usage instead of failing", async (t) => {
	delegateEnv(t, { name: "list" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd);
	await h.run("list");
	assert.match(h.text(), /No delegations in this session/);
	await h.run("status");
	assert.match(h.text(), /No delegations in this session/, "status is list");
});

test("/delegate list in a TUI offers the runs and describes the chosen one", async (t) => {
	delegateEnv(t, { name: "list-tui" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const h = harness(registry, cwd, { mode: "tui", select: async (_title, items) => items[1] });
	await h.run("a completed goal");
	await h.run("list");
	assert.match(h.text(), new RegExp(registry.list()[0].runId), "the chosen run is described");
	// The dock is a component factory installed once, not a string array replaced
	// per refresh: a replaced widget is a new widget, and a new position.
	const factories = h.widgets.filter((widget) => typeof widget === "function");
	assert.ok(factories.length > 0, "the dock is installed");
	const rows = factories[0]({ requestRender() {} }).render();
	assert.ok(rows.length > 0, "the dock renders the registry's rows");
	assert.match(rows.join("\n"), new RegExp(registry.list()[0].runId));
});

test("/delegate list in a TUI closes without describing anything", async (t) => {
	delegateEnv(t, { name: "list-close" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const h = harness(registry, cwd, { mode: "tui", select: async (_title, items) => items[0] });
	await h.run("a completed goal");
	const before = h.notes.length;
	await h.run("list");
	assert.equal(h.notes.length, before, "choosing (close) reports nothing");
});

test("/delegate in a TUI returns before the run settles", async (t) => {
	delegateEnv(t, { name: "tui-start", fake: "nap" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const h = harness(registry, cwd, { mode: "tui" });
	const started = Date.now();
	await h.run("a long goal");
	assert.ok(Date.now() - started < 3000, "the interactive path does not block on the child");
	assert.match(h.text(), /The result is posted into this session/);
	assert.equal(registry.list().length, 1);
	await registry.cancelAll("abort");
});

test("/delegate writes to stdout when the session has no UI", async (t) => {
	delegateEnv(t, { name: "print" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const h = harness(registry, cwd, { mode: "print" });
	await h.run("a completed goal");
	assert.match(h.printed(), /delegate started/, "a print session gets the line, not a notification");
	assert.equal(h.notes.length, 0, "and no UI notification");
});

test("/delegate clears its footer when the session shuts down", async (t) => {
	delegateEnv(t, { name: "shutdown" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd);
	await h.run("a completed goal");
	await h.shutdown({ reason: "quit" });
	assert.equal(h.statuses.at(-1), undefined, "the status is cleared, not left stale");
	assert.equal(h.widgets.at(-1), undefined, "the widget is cleared too");

});

test("/delegate doctor reports every level and never starts a run", async (t) => {
	delegateEnv(t, { name: "doctor" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const h = harness(registry, cwd, {
		doctor: () => ({
			ok: false,
			checks: [
				{ name: "manifest", level: "ok", detail: "pi-goal-delegate 0.3.0" },
				{ name: "run root", level: "warn", detail: "/tmp/home · 0 records", hint: "created with the first start" },
				{ name: "launcher", level: "fail", detail: "the child launcher does not exist: /nope" },
			],
		}),
	});
	await h.run("doctor");
	const text = h.text();
	assert.match(text, /^delegate doctor/);
	assert.match(text, /manifest\s+ok/);
	assert.match(text, /run root\s+warn/);
	assert.match(text, /launcher\s+fail/);
	assert.match(text, /created with the first start/, "a hint is printed under its check");
	assert.match(text, /At least one check failed/);
	assert.equal(h.lastLevel(), "error", "a failing installation is an error, not a note");
	assert.equal(registry.list().length, 0, "doctor starts nothing");
});

test("/delegate doctor says so when the host registered no doctor", async (t) => {
	delegateEnv(t, { name: "doctor-absent" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd);
	await h.run("doctor");
	assert.match(h.text(), /did not register the delegate tools/);
	assert.equal(h.lastLevel(), "error");
});

test("/delegate doctor reports a check that throws instead of throwing", async (t) => {
	delegateEnv(t, { name: "doctor-throws" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd, {
		doctor: () => {
			throw new Error("the registry is on fire");
		},
	});
	await h.run("doctor");
	assert.match(h.text(), /failed before it could check anything: the registry is on fire/);
	assert.equal(h.lastLevel(), "error");
});

test("/delegate doctor is offered in the completion list", async (t) => {
	delegateEnv(t, { name: "doctor-complete" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd);
	assert.deepEqual(h.completions("d").map((item) => item.value), ["doctor"]);
});

test("/delegate --background returns in a print session, --wait holds a TUI", async (t) => {
	delegateEnv(t, { name: "wait-flags", fake: "nap" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const print = harness(registry, cwd, { mode: "print" });
	await print.run("a long goal --background");
	assert.match(print.printed(), /delegate started/, "the print path returned at admission");
	assert.equal(registry.list().length, 1);
	assert.equal(registry.list()[0].outcome, undefined, "the child is still running");

	// A second writer in the same checkout is refused now, so the second run
	// gets a directory of its own: this case is about the wait flags.
	const elsewhere = projectDir(t, "cwd-two");
	const tui = harness(registry, cwd, { mode: "tui" });
	const waiting = tui.run("another long goal --wait --cwd " + elsewhere);
	await waitFor(() => registry.list().length === 2, { label: "the second run to be admitted" });
	let settled = false;
	void waiting.then(() => {
		settled = true;
	});
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal(settled, false, "--wait keeps the TUI call open");
	await registry.cancelAll("abort");
	await waiting;
});

test("/delegate usage documents the mode flags", async (t) => {
	delegateEnv(t, { name: "usage-wait" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd);
	await h.run("");
	for (const option of ["--wait", "--background", "--verify", "--cost", "--resume", "--worktree"]) {
		assert.ok(h.text().includes(option), "usage names " + option);
	}
	assert.match(h.text(), /doctor/, "usage points at the self-check");
});

test("/delegate inspect opens the watch overlay when the TUI provides one", async (t) => {
	delegateEnv(t, { name: "inspect-tui", fake: "nap" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const { handle } = await startOne(harness(registry, cwd), "a goal to watch --background");
	// Give the child a log to read.
	await waitFor(() => existsSync(runPaths(handle.runId).events), { label: "the child log" });
	const h = harness(registry, cwd, { mode: "tui", uiAvailable: () => true });
	await h.run("inspect " + handle.runId);
	const overlay = h.overlays.find((entry) => entry.component);
	assert.ok(overlay, "the overlay was opened");
	const rendered = overlay.component.render(90).join("\n");
	assert.match(rendered, new RegExp(handle.runId));
	assert.match(rendered, /s steer · x cancel · q close/);
	// x arms the cancel and the second x performs it: one keystroke must not end
	// a run that took twenty minutes.
	overlay.component.handleInput("x");
	assert.equal(registry.get(handle.runId)?.outcome, undefined, "the first press only arms the cancel");
	overlay.component.handleInput("x");
	await waitFor(() => registry.get(handle.runId)?.outcome !== undefined, { label: "the cancel from the view" });
	assert.equal(registry.get(handle.runId)?.outcome?.status, "aborted");
});

test("/delegate inspect degrades to text when the TUI cannot draw a component", async (t) => {
	delegateEnv(t, { name: "inspect-text", fake: "complete" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const { handle } = await startOne(harness(registry, cwd), "a completed goal");
	const h = harness(registry, cwd, { mode: "tui", uiAvailable: () => false });
	await h.run("inspect " + handle.runId);
	assert.equal(h.overlays.length, 0, "no overlay without the surfaces");
	assert.match(h.text(), /turn_start|→ bash/, "the formatted control log is shown instead: " + h.text());
});

test("/delegate inspect reports an unknown run instead of opening anything", async (t) => {
	delegateEnv(t, { name: "inspect-unknown" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd, { mode: "tui", uiAvailable: () => true });
	await h.run("inspect dl_nosuchrun");
	assert.equal(h.overlays.length, 0);
	assert.match(h.text(), /No matching run/);
});

test("/delegate inspect is offered in the completion list", async (t) => {
	delegateEnv(t, { name: "inspect-completion" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd);
	assert.deepEqual(h.completions("i").map((item) => item.value), ["inspect"]);
});


test("/delegate accepts Pi's provider/model:thinking model shorthand", async (t) => {
	delegateEnv(t, { name: "model-thinking" });
	const cwd = projectDir(t, "cwd");
	const h = harness(makeRegistry(t, cwd), cwd);
	const { spec } = await startOne(h, "use shorthand --model faux/cheap:max");
	assert.equal(spec.model, "faux/cheap");
	assert.equal(spec.thinking, "max");
});

test("/delegate accepts --thinking and defaults budgets to unlimited", async (t) => {
	delegateEnv(t, { name: "thinking" });
	const cwd = projectDir(t, "cwd");
	const registry = makeRegistry(t, cwd);
	const h = harness(registry, cwd, { defaults: { maxTurns: 0, timeoutMinutes: 0 } });
	const { spec } = await startOne(h, "think hard --thinking high");
	assert.equal(spec.thinking, "high");
	const at = spec.child.args.indexOf("--thinking");
	assert.ok(at >= 0);
	assert.equal(spec.child.args[at + 1], "high");
	assert.equal(spec.maxTurns, 0);
	assert.equal(spec.timeoutMinutes, 0);
	assert.equal(spec.deadline, 0);

	await h.run("bad thinking --thinking extreme");
	assert.match(h.text(), /thinking must be one of/);
	assert.equal(h.lastLevel(), "error");
});
