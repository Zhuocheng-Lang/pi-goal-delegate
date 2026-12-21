/**
 * command.ts - /delegate, the human path.
 *
 *   /delegate <goal> [options]     start a delegation
 *   /delegate                      list runs, then act on the chosen one
 *   /delegate read <id|prefix>     one run in full
 *   /delegate log <id|prefix>      the tail of the child output
 *   /delegate cancel <id|prefix|all>  stop runs
 *   /delegate doctor               check this installation
 *
 * The command is a second front end for the same registry the delegate_* tools
 * use, so it accepts the same options and enforces the same limits. Anything the
 * tool schema rejects is rejected here too, and a relative --cwd resolves
 * against the session directory rather than this process's working directory.
 */

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { formatBudget, formatTurns, MAX_MAX_DEPTH, MAX_MAX_TURNS, MAX_TIMEOUT_MINUTES, normalizeThinkingLevel, shortGoal } from "./contract.ts";
import { formatDoctor, type DoctorReport } from "./doctor.ts";
import { readTail } from "./events.ts";
import { auditResultSchema } from "./result-schema.ts";
import type { RunRegistry } from "./registry.ts";
import { formatOutcome, type RunHandle } from "./run.ts";
import { DelegateDock, WatchOverlay, fallbackView, type WatchComponents } from "./watch.ts";

const STATUS_KEY = "delegate";
const WIDGET_KEY = "delegate";

/**
 * The tail of the child's raw event log, read from the end.
 *
 * The view re-reads on every render, and a capped `child.jsonl` is 32 MiB: reading
 * it whole to draw forty lines would allocate the whole log on every keystroke of
 * the overlay.
 */
function readTailSync(path: string, bytes: number): string {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const size = fstatSync(fd).size;
		const length = Math.min(size, Math.max(0, bytes));
		if (length <= 0) return "";
		const buffer = Buffer.alloc(length);
		const read = readSync(fd, buffer, 0, length, size - length);
		return buffer.subarray(0, read).toString("utf8");
	} catch {
		return "";
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}
/** Enough of the child stderr to show the last forty lines from the end. */
const LOG_TAIL_BYTES = 64 * 1024;

export interface DelegateCommandOptions {
	/** The registry of the session this command runs in. */
	registryFor: (ctx: ExtensionCommandContext) => RunRegistry;
	defaults: { maxTurns: number; timeoutMinutes: number; maxCostUsd?: number; maxDepth?: number };
	/** The installation self-check, supplied by the extension that owns the tools. */
	doctor?: (ctx: ExtensionCommandContext) => DoctorReport;
	/**
	 * Whether this Pi provides the native watch surfaces.
	 *
	 * A missing component costs the overlay, not the view: the command falls back
	 * to the formatted text of the same log.
	 */
	uiAvailable?: () => boolean;
	/** The native components the watch view renders with, when they exist. */
	watchComponents?: () => WatchComponents | undefined;
	/**
	 * Where a session without a UI writes.
	 *
	 * A dependency rather than `process.stdout.write`: a test that replaces the
	 * process stream also replaces whatever protocol the host is speaking on it,
	 * and a test that silently eats the runner's own events is a test that never
	 * reports whether it passed.
	 */
	write?: (line: string) => void;
}

const USAGE = [
	"Usage: /delegate <goal> [options]",
	"",
	"Options:",
	"  --model <provider/id[:thinking]>  child model (default: this session model, passed explicitly)",
	"  --thinking <level>     child thinking level: off, minimal, low, medium, high, xhigh, max",
	"  --turns <n>            max model turns, 1-500 (default unlimited)",
	"  --minutes <n>          active-time cap, 1-240 (default unlimited)",
	"  --done <criteria>      explicit completion criteria",
	"  --context <facts>      only what the child cannot discover itself",
	"  --tools <list>         child tool allowlist, e.g. read,grep",
	"  --verify <command>     gates delegate_complete, then the parent re-runs it",
	"  --cost <usd>           per-run spend cap in USD, 0 disables it",
	"  --depth <n>            maximum delegation-tree depth, 0-3 (default 0)",
	"  --schema <json>        JSON Schema for the child's structured result",
	"  --scope <session|workspace>  workspace survives Pi exiting",
	"  --isolated             no ambient extensions, skills, MCP servers, or context files",
	"  --worktree             give the child its own git worktree and branch",
	"  --resume <id|session>  continue a previous child session",
	"  --cwd <dir>            child working directory, relative to the session directory",
	"  --wait                 hold the turn open until the run settles (the default in print mode)",
	"  --background           return as soon as the run is admitted (the default in the TUI)",
	"",
	"Put -- on its own to end options when the goal itself contains --words.",
	"",
	"Other: /delegate list · /delegate read <id> · /delegate inspect <id|prefix> · /delegate log <id> · /delegate send <id> <text> · /delegate cancel <id|prefix|all> · /delegate doctor",
].join("\n");

const KNOWN_FLAGS = new Set([
	"model",
	"turns",
	"minutes",
	"cost",
	"depth",
	"schema",
	"done",
	"context",
	"verify",
	"tools",
	"scope",
	"isolated",
	"worktree",
	"resume",
	"cwd",
	"thinking",
	"wait",
	"background",
]);

/** Flags that stand alone; their value is their presence. */
const BOOLEAN_FLAGS = new Set(["isolated", "worktree", "wait", "background"]);

/** Split on whitespace, honouring single and double quotes. */
function tokenize(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: string | undefined;
	let started = false;
	for (const char of input) {
		if (quote) {
			if (char === quote) quote = undefined;
			else current += char;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			started = true;
			continue;
		}
		if (/\s/u.test(char)) {
			if (started || current) {
				tokens.push(current);
				current = "";
				started = false;
			}
			continue;
		}
		current += char;
		started = true;
	}
	if (started || current) tokens.push(current);
	return tokens;
}

/** Parse one invocation: the goal, plus every option it carries. */
function parseInvocation(raw: string): { goal: string; flags: Record<string, string> } {
	const tokens = tokenize(raw);
	const flags: Record<string, string> = {};
	const rest: string[] = [];
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token === undefined) continue;
		// A bare -- ends option parsing, so a goal may carry its own --words.
		if (token === "--") {
			rest.push(...tokens.slice(index + 1));
			break;
		}
		const inline = /^--([a-z]+)=(.*)$/u.exec(token);
		if (inline?.[1] !== undefined && inline[2] !== undefined && KNOWN_FLAGS.has(inline[1])) {
			flags[inline[1]] = inline[2];
			continue;
		}
		const named = /^--([a-z]+)$/u.exec(token);
		const name = named?.[1];
		if (name !== undefined && BOOLEAN_FLAGS.has(name)) {
			flags[name] = "true";
			continue;
		}
		if (name !== undefined && KNOWN_FLAGS.has(name)) {
			const value = tokens[index + 1];
			if (value === undefined) throw new Error(`--${name} needs a value.`);
			flags[name] = value;
			index += 1;
			continue;
		}
		rest.push(token);
	}
	return { goal: rest.join(" ").trim(), flags };
}

interface NumberBounds {
	min: number;
	max: number;
	integer?: boolean;
}

/**
 * One numeric option, bounded the way the tool schema bounds it.
 *
 * The schema is the machine contract; a human typing /delegate gets the same
 * answer from the command instead of a start that fails validation later.
 */
function boundedNumber(
	value: string | undefined,
	fallback: number,
	name: string,
	bounds: NumberBounds,
): number {
	if (value === undefined) return fallback;
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed < bounds.min) {
		throw new Error(`--${name} must be a number of at least ${bounds.min}.`);
	}
	if (parsed > bounds.max) {
		throw new Error(`--${name} must be at most ${bounds.max}.`);
	}
	return bounds.integer ? Math.round(parsed) : parsed;
}

function booleanFlag(value: string | undefined, fallback: boolean, name: string): boolean {
	if (value === undefined) return fallback;
	if (value === "true") return true;
	if (value === "false") return false;
	throw new Error(`--${name} takes true or false.`);
}

function emit(
	ctx: ExtensionCommandContext,
	text: string,
	level: "info" | "warning" | "error" = "info",
	write: (line: string) => void = (line) => {
		process.stdout.write(`${line}\n`);
	},
) {
	if (ctx.mode === "tui" || ctx.mode === "rpc") {
		try {
			ctx.ui.notify(text, level);
		} catch {
			// UI is optional
		}
		return;
	}
	write(text);
}

export function registerDelegateCommand(pi: ExtensionAPI, options: DelegateCommandOptions) {
	/** Every line this command prints, through the sink the host supplied. */
	const emitTo = (ctx: ExtensionCommandContext, text: string, level: "info" | "warning" | "error" = "info"): void =>
		emit(ctx, text, level, options.write);
	/**
	 * The dock: installed once, redrawn when its rows change.
	 *
	 * A widget installed again on every refresh is a new widget, and a new widget
	 * is a new position: the delegate rows used to jump above and below another
	 * extension's bar depending on how often a child happened to emit an event.
	 */
	const dock = new DelegateDock();
	const pane = (ctx: ExtensionCommandContext) => {
		try {
			const registry = options.registryFor(ctx);
			const lines = registry.lines();
			ctx.ui.setStatus(STATUS_KEY, registry.statusLine());
			dock.install((key, content, widgetOptions) => ctx.ui.setWidget(key, content as never, widgetOptions as never), WIDGET_KEY, lines);
			if (lines.length === 0) dock.clear((key, content) => ctx.ui.setWidget(key, content as never), WIDGET_KEY);
		} catch {
			// status and widgets are TUI-only
		}
	};

	/** Resolve a run id from a full id or an unambiguous prefix. */
	const resolveId = (registry: RunRegistry, target: string): string | undefined => {
		const trimmed = target.trim();
		if (!trimmed) return undefined;
		const runs = registry.list();
		const exact = runs.find((handle) => handle.runId === trimmed);
		if (exact) return exact.runId;
		const matches = runs.filter((handle) => handle.runId.startsWith(trimmed));
		return matches.length === 1 ? matches[0]?.runId : undefined;
	};

	/** The run a subcommand applies to: the named one, or the most recent. */
	const targetRun = (registry: RunRegistry, target: string): string | undefined => {
		if (target) return resolveId(registry, target);
		return registry.list().at(-1)?.runId;
	};

	const list = async (ctx: ExtensionCommandContext) => {
		const registry = options.registryFor(ctx);
		const lines = registry.lines();
		if (lines.length === 0) {
			emitTo(ctx, `No delegations in this session.\n\n${USAGE}`);
			return;
		}
		if (ctx.mode !== "tui") {
			emitTo(ctx, ["Delegations:", ...lines].join("\n"));
			return;
		}
		const choice = await ctx.ui.select("Delegations", ["(close)", ...lines]);
		if (!choice || choice === "(close)") return;
		const runId = choice.split(" · ")[0];
		emitTo(ctx, (runId ? registry.describe(runId) : undefined) ?? "No such run.");
	};

	/** /delegate read: one run in full. */
	const describeTarget = (ctx: ExtensionCommandContext, target: string) => {
		const registry = options.registryFor(ctx);
		const runId = targetRun(registry, target);
		emitTo(ctx, runId ? (registry.describe(runId) ?? "No such run.") : "No matching run.");
	};

	/**
	 * /delegate inspect: the child's own transcript, live.
	 *
	 * A full-screen overlay on a TUI, the formatted log everywhere else. Both read
	 * the same files: the child's JSON event log, its compact control log and its
	 * stderr. Nothing here writes to the run.
	 */
	const inspectTarget = async (ctx: ExtensionCommandContext, target: string) => {
		const registry = options.registryFor(ctx);
		const runId = targetRun(registry, target);
		const handle: RunHandle | undefined = runId ? registry.get(runId) : undefined;
		if (!handle || !runId) {
			emitTo(ctx, "No matching run.", "error");
			return;
		}
		const tuiAvailable = ctx.mode === "tui" && (options.uiAvailable?.() ?? false) && typeof ctx.ui.custom === "function";
		if (!tuiAvailable) {
			emitTo(ctx, fallbackView(handle.runDir));
			return;
		}
		const components = options.watchComponents?.();
		await ctx.ui.custom<unknown>(
			(tui, _theme, _keybindings, done) =>
				new WatchOverlay({
					runId,
					cwd: handle.runDir,
					tui,
					components,
					readLog: () => readTailSync(join(handle.runDir, "child.jsonl"), LOG_TAIL_BYTES),
					status: () => {
						const current = registry.get(runId);
						return current ? `${current.status} · ${formatTurns(current.progress.turns, current.maxTurns)}` : undefined;
					},
					onSteer: (text) => {
						void registry.send(runId, text).catch(() => undefined);
					},
					onCancel: () => {
						void registry.cancelRuns({ runIds: [runId], graceMs: 3000 }).catch(() => undefined);
					},
					done: (result) => done(result),
				}),
			{ overlay: true },
		);
		pane(ctx);
	};

	/** /delegate log: the tail of the child stderr, read from the end. */
	const tailLog = async (ctx: ExtensionCommandContext, target: string) => {
		const registry = options.registryFor(ctx);
		const runId = targetRun(registry, target);
		const handle: RunHandle | undefined = runId ? registry.get(runId) : undefined;
		if (!handle) {
			emitTo(ctx, "No matching run.", "error");
			return;
		}
		try {
			const log = (await readTail(join(handle.runDir, "child.log"), LOG_TAIL_BYTES)).trim();
			emitTo(ctx, log ? log.split("\n").slice(-40).join("\n") : "(no child stderr)");
		} catch {
			emitTo(ctx, "(no child log yet)");
		}
	};

	/**
	 * /delegate cancel: a full id, an unambiguous prefix, `all`, or nothing.
	 *
	 * The prefix rule is the same one read and log use. A prefix that matches
	 * two runs is refused instead of cancelling a guess.
	 */
	const cancelTarget = async (ctx: ExtensionCommandContext, target: string) => {
		const registry = options.registryFor(ctx);
		const running = registry.list().filter((handle) => !handle.outcome);
		if (running.length === 0) {
			emitTo(ctx, "No running delegations to cancel.");
			return;
		}
		let runIds: string[];
		if (!target) {
			const last = running.at(-1)?.runId;
			runIds = last ? [last] : [];
		} else if (target === "all") {
			runIds = running.map((handle) => handle.runId);
		} else {
			const runId = resolveId(registry, target);
			if (!runId) {
				emitTo(ctx, `No matching run: ${target}`, "error");
				return;
			}
			runIds = [runId];
		}
		const result = await registry.cancelRuns({ runIds });
		pane(ctx);
		for (const outcome of result.outcomes) {
			emitTo(ctx, formatOutcome(outcome), outcome.status === "aborted" ? "warning" : "info");
		}
		if (result.containment === "leaked") emitTo(ctx, "WARNING: some descendants survived the fence.", "error");
		if (result.containment === "unproven") {
			emitTo(ctx, "Containment unproven: this platform exposes no process table, so absence could not be verified.", "warning");
		}
		if (result.unknown.length > 0) emitTo(ctx, `Unknown runs: ${result.unknown.join(", ")}`, "error");
	};

	/** /delegate send <id|prefix> <text>: hand a running child one message. */
	const sendTarget = async (ctx: ExtensionCommandContext, raw: string) => {
		const registry = options.registryFor(ctx);
		const [target = "", ...rest] = raw.split(/\s+/u);
		const text = rest.join(" ").trim();
		if (!target || !text) {
			emitTo(ctx, "Usage: /delegate send <id|prefix> <text>", "error");
			return;
		}
		const runId = resolveId(registry, target);
		if (!runId) {
			emitTo(ctx, `No matching run: ${target}`, "error");
			return;
		}
		const result = await registry.send(runId, text);
		pane(ctx);
		// "Sent" is a claim about delivery, so a missed message is not announced
		// with it: the run had already ended and nothing was written.
		const delivery =
			result.delivery === "delivered"
				? `Sent to ${runId}. The child has already queued it.`
				: result.delivery === "queued"
					? `Sent to ${runId}. The child reads it at its next turn start.`
					: `Not sent to ${runId}: the run had already ended, so nothing was written.`;
		emitTo(
			ctx,
			result.ok ? delivery : `Could not send to ${runId}: ${result.error ?? "unknown error"}.`,
			result.ok && result.delivery !== "missed" ? "info" : result.ok ? "warning" : "error",
		);
	};

	/**
	 * /delegate doctor: the installation self-check.
	 *
	 * A check that cannot run is reported as the failure it is, not as a crash:
	 * the command a user runs when nothing works must not be the command that
	 * throws.
	 */
	const report = (ctx: ExtensionCommandContext) => {
		if (!options.doctor) {
			emitTo(ctx, "This host did not register the delegate tools, so there is nothing to check.", "error");
			return;
		}
		let text: string;
		let ok = false;
		try {
			const result = options.doctor(ctx);
			text = formatDoctor(result);
			ok = result.ok;
		} catch (error) {
			text = "delegate doctor failed before it could check anything: " + (error as Error).message;
		}
		emitTo(ctx, text, ok ? "info" : "error");
	};

	/** /delegate <goal> [options]: parse, bound, admit, then report. */
	const start = async (ctx: ExtensionCommandContext, raw: string) => {
		const registry = options.registryFor(ctx);
		let parsed: { goal: string; flags: Record<string, string> };
		try {
			parsed = parseInvocation(raw);
		} catch (error) {
			emitTo(ctx, `${(error as Error).message}\n\n${USAGE}`, "error");
			return;
		}
		if (!parsed.goal) {
			emitTo(ctx, USAGE, "error");
			return;
		}

		let maxTurns: number;
		let timeoutMinutes: number;
		let maxCostUsd: number;
		let maxDepth: number;
		let resultSchema: Record<string, unknown> | undefined;
		let scope: "session" | "workspace";
		let isolated: boolean;
		let worktree: boolean;
		let thinking: string | undefined;
		// Undefined means "whatever the session mode implies": a TUI keeps working
		// and takes the completion message, print mode has nothing else to live for.
		let waitMode: boolean | undefined;
		try {
			if (parsed.flags.background === "true") waitMode = false;
			else if (parsed.flags.wait === "true") waitMode = true;
			maxCostUsd = parsed.flags.cost === undefined
				? (options.defaults.maxCostUsd ?? 0)
				: boundedNumber(parsed.flags.cost, 0, "cost", { min: 0, max: 10_000 });
			maxDepth = boundedNumber(parsed.flags.depth, options.defaults.maxDepth ?? 0, "depth", {
				min: 0,
				max: MAX_MAX_DEPTH,
				integer: true,
			});
			if (parsed.flags.schema === undefined) {
				resultSchema = undefined;
			} else {
				let decoded: unknown;
				try {
					decoded = JSON.parse(parsed.flags.schema);
				} catch (error) {
					throw new Error(`--schema must be valid JSON: ${String(error)}`);
				}
				if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
					throw new Error("--schema must be a JSON Schema object.");
				}
				const schema = decoded as Record<string, unknown>;
				const problem = auditResultSchema(schema);
				if (problem) throw new Error(problem.startsWith("resultSchema") ? problem.replace("resultSchema", "--schema") : problem);
				resultSchema = schema;
			}
			worktree = booleanFlag(parsed.flags.worktree, false, "worktree");
			maxTurns = boundedNumber(parsed.flags.turns, options.defaults.maxTurns, "turns", {
				min: 1,
				max: MAX_MAX_TURNS,
				integer: true,
			});
			timeoutMinutes = boundedNumber(parsed.flags.minutes, options.defaults.timeoutMinutes, "minutes", {
				min: 1,
				max: MAX_TIMEOUT_MINUTES,
			});
			const requestedScope = parsed.flags.scope;
			if (requestedScope !== undefined && requestedScope !== "workspace" && requestedScope !== "session") {
				throw new Error("--scope must be session or workspace.");
			}
			scope = requestedScope === "workspace" ? "workspace" : "session";
			isolated = booleanFlag(parsed.flags.isolated, false, "isolated");
			thinking = normalizeThinkingLevel(parsed.flags.thinking);
		} catch (error) {
			emitTo(ctx, (error as Error).message, "error");
			return;
		}

		// A relative --cwd belongs to the session, not to this process: the same
		// answer the tool gives when it resolves ctx.cwd.
		const requestedCwd = parsed.flags.cwd;
		const runCwd = requestedCwd ? resolve(ctx.cwd, requestedCwd) : ctx.cwd;
		const handle = await registry.start({
			goal: parsed.goal,
			doneWhen: parsed.flags.done,
			context: parsed.flags.context,
			verify: parsed.flags.verify ? { command: parsed.flags.verify } : undefined,
			maxTurns,
			timeoutMinutes,
			maxCostUsd,
			maxDepth,
			resultSchema,
			model: parsed.flags.model,
			thinking,
			tools: parsed.flags.tools,
			cwd: runCwd,
			scope,
			isolated,
			worktree,
			resumeFrom: parsed.flags.resume,
			// The command waits on `handle.done` when it waits at all, so the
			// registry's own admission window would only delay the first draw.
			inlineSettleMs: 0,
			onProgress: () => pane(ctx),
		});
		pane(ctx);
		emitTo(
			ctx,
			[
				`delegate started · ${handle.runId}`,
				`Goal: ${shortGoal(parsed.goal, 90)}`,
				`Budget: ${formatBudget(maxTurns, timeoutMinutes)}, depth ${maxDepth}, scope ${scope}${isolated ? ", isolated" : ""}${worktree ? ", own worktree" : ""}${maxCostUsd > 0 ? `, \$${maxCostUsd} cap` : ""}`,
				"The result is posted into this session when the child settles.",
			].join("\n"),
		);

		if (!(waitMode ?? ctx.mode !== "tui")) {
			// Nothing keeps a print-mode process alive for a session-scoped run, so
			// only the interactive path returns immediately by default.
			void handle.done.then(() => pane(ctx));
			return;
		}
		const outcome = await handle.done;
		pane(ctx);
		emitTo(ctx, formatOutcome(outcome), outcome.status === "complete" ? "info" : "warning");
	};

	pi.registerCommand("delegate", {
		description: "Delegate a goal to a fresh child agent and report back when it settles",
		getArgumentCompletions: (prefix: string) => {
			const items = [
				{ value: "list", label: "list", description: "Show delegations in this session" },
				{ value: "read", label: "read", description: "Describe one run" },
				{ value: "inspect", label: "inspect", description: "Watch one run's transcript live" },
				{ value: "log", label: "log", description: "Tail the child output of one run" },
				{ value: "send", label: "send", description: "Send a message to a running run" },
				{ value: "cancel", label: "cancel", description: "Cancel runs" },
				{ value: "doctor", label: "doctor", description: "Check this installation and report what is wrong" },
			];
			const filtered = items.filter((item) => item.value.startsWith(prefix));
			return filtered.length > 0 ? filtered : null;
		},
		async handler(args, ctx) {
			const raw = args.trim();
			// The first token selects the subcommand; everything after it is its
			// argument, so a goal may start with any word that is not a subcommand.
			const [first = ""] = raw.split(/\s+/u);
			if (!raw || first === "list" || first === "status") {
				await list(ctx);
				pane(ctx);
				return;
			}
			if (first === "read") return describeTarget(ctx, raw.slice("read".length).trim());
			if (first === "inspect") return inspectTarget(ctx, raw.slice("inspect".length).trim());
			if (first === "log") return tailLog(ctx, raw.slice("log".length).trim());
			if (first === "cancel") return cancelTarget(ctx, raw.slice("cancel".length).trim());
			if (first === "send") return sendTarget(ctx, raw.slice("send".length).trim());
			if (first === "doctor") return report(ctx);
			return start(ctx, raw);
		},
	});

	// The dock is installed once per session, not once per refresh: the widget
	// keeps its position in the stack, which is what "above the powerline bar"
	// means in practice.
	pi.on("session_start", (_event, ctx) => {
		try {
			const registry = options.registryFor(ctx as ExtensionCommandContext);
			ctx.ui.setStatus(STATUS_KEY, registry.statusLine());
			dock.install(
				(key, content, widgetOptions) => ctx.ui.setWidget(key, content as never, widgetOptions as never),
				WIDGET_KEY,
				registry.lines(),
			);
		} catch {
			// a session without a UI has no dock to install
		}
	});

	// A footer that outlives the command: nothing else refreshes it while a child
	// runs, so the widget is cleared on shutdown rather than left stale.
	pi.on("session_shutdown", (_event, ctx) => {
		try {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			dock.clear((key, content) => ctx.ui.setWidget(key, content as never), WIDGET_KEY);
		} catch {
			// TUI-only
		}
	});
}
