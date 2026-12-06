/**
 * watch.ts - the native watch view: one child's transcript, read from its log.
 *
 * The child's stdout is already a durable JSON event log, so a live view needs
 * no new stream: it needs a reader and Pi's own components. The overlay renders
 * assistant messages with `AssistantMessageComponent` and tool calls with
 * `ToolExecutionComponent`, which is what the main transcript uses - a delegated
 * child's output looks like any other turn instead of like a second product.
 *
 * Two surfaces can be missing, and each has its own degradation:
 *
 * - no native components: the same transcript as formatted text, from the
 *   compact control log and the child's stderr tail. The view still opens.
 * - no TUI at all (print, rpc, json): nothing to draw, so the caller prints the
 *   text form and does not pretend an overlay exists.
 *
 * The dock is the other half: one widget, installed once, redrawn only when the
 * rows it shows changed. Re-installing a widget per refresh reorders it against
 * other extensions' widgets, and a status line that jumps between the footer and
 * the powerline bar is worse than a stale one.
 */

import { readFileSync } from "node:fs";

/** One line of the child's event log, as the watch view needs it. */
export type TranscriptItem =
	| { kind: "assistant"; text: string; at?: string }
	| { kind: "tool"; toolName: string; toolCallId: string; args: unknown; result?: { content: Array<{ type: string; text?: string }>; isError: boolean } }
	| { kind: "note"; text: string };

/** The newest `limit` items of a child's JSONL log. */
export function transcriptOf(jsonl: string, limit = 40): TranscriptItem[] {
	const items: TranscriptItem[] = [];
	const results = new Map<string, { content: Array<{ type: string; text?: string }>; isError: boolean }>();
	const pending: TranscriptItem[] = [];
	for (const line of jsonl.split("\n")) {
		if (!line.trim()) continue;
		let record: Record<string, unknown>;
		try {
			record = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		const type = record.type;
		if (type === "message_end") {
			const message = record.message as { role?: string; content?: unknown } | undefined;
			if (message?.role !== "assistant") continue;
			const text = textOf(message.content);
			if (text) pending.push({ kind: "assistant", text });
			continue;
		}
		if (type === "tool_execution_start") {
			pending.push({
				kind: "tool",
				toolName: typeof record.toolName === "string" ? record.toolName : "tool",
				toolCallId: typeof record.toolCallId === "string" ? record.toolCallId : "",
				args: record.args,
			});
			continue;
		}
		if (type === "tool_execution_end") {
			const id = typeof record.toolCallId === "string" ? record.toolCallId : "";
			results.set(id, { content: [{ type: "text", text: typeof record.summary === "string" ? record.summary : "" }], isError: record.isError === true });
			continue;
		}
		if (type === "extension_error" && typeof record.error === "string") {
			pending.push({ kind: "note", text: record.error });
		}
	}
	for (const item of pending) {
		if (item.kind !== "tool") {
			items.push(item);
			continue;
		}
		items.push({ ...item, result: results.get(item.toolCallId) ?? { content: [], isError: false } });
	}
	return items.slice(-Math.max(1, limit));
}

/** The visible text of an assistant message content value. */
export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		const candidate = block as { type?: unknown; text?: unknown } | undefined;
		if (candidate?.type === "text" && typeof candidate.text === "string" && candidate.text.trim()) parts.push(candidate.text.trim());
	}
	return parts.join("\n");
}

/** The text form of a transcript: used where no native components exist. */
export function renderTranscriptText(items: readonly TranscriptItem[], width = 100): string[] {
	const out: string[] = [];
	for (const item of items) {
		if (item.kind === "assistant") {
			for (const line of item.text.split("\n")) out.push(clamp(line, width));
			out.push("");
			continue;
		}
		if (item.kind === "tool") {
			const args = item.args === undefined ? "" : ` ${clamp(JSON.stringify(item.args), Math.max(20, width - 20))}`;
			const failed = item.result?.isError ? " (error)" : "";
			out.push(`→ ${item.toolName}${failed}${args}`);
			continue;
		}
		out.push(`! ${clamp(item.text, width)}`);
	}
	return out;
}

function clamp(text: string, width: number): string {
	return text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text;
}

/** The native Pi components the overlay draws with, when this Pi exports them. */
export interface WatchComponents {
	AssistantMessageComponent?: new (message: unknown, hideThinking?: boolean, markdownTheme?: unknown) => {
		render(width: number): readonly string[];
		dispose?(): void;
	};
	ToolExecutionComponent?: new (
		toolName: string,
		toolCallId: string,
		args: unknown,
		options: unknown,
		toolDefinition: unknown,
		ui: unknown,
		cwd: string,
	) => { render(width: number): readonly string[]; updateResult?(result: unknown): void; dispose?(): void };
	getMarkdownTheme?: () => unknown;
}

export interface WatchOverlayOptions {
	runId: string;
	cwd: string;
	/** Read the child's log: called on every render, so the view is live. */
	readLog: () => string;
	/** Where a status line comes from, when the caller has one. */
	status?: () => string | undefined;
	components?: WatchComponents;
	tui?: unknown;
	/** Steering: the overlay collects the text itself, then hands it over. */
	onSteer: (text: string) => void;
	onCancel: () => void;
	done: (result?: unknown) => void;
	/** How many transcript items to render. */
	limit?: number;
}

/**
 * The full-screen watch view.
 *
 * Keys: `s` starts a steering message (Enter sends, Esc cancels the message),
 * `x` cancels the run, `q` or Esc closes the view. Steering is typed into the
 * overlay because the editor below it is not reachable while an overlay holds
 * the keyboard.
 */
export class WatchOverlay {
	private readonly options: WatchOverlayOptions;
	private steer: string | undefined;
	private message = "";
	private disposed = false;

	constructor(options: WatchOverlayOptions) {
		this.options = options;
	}

	/** Render the transcript, the status line, and whatever mode the view is in. */
	render(width: number): string[] {
		const items = transcriptOf(this.options.readLog(), this.options.limit ?? 40);
		const lines: string[] = [];
		const status = this.options.status?.();
		lines.push(clamp(`delegate watch · ${this.options.runId}${status ? ` · ${status}` : ""}`, width));
		lines.push(clamp("s steer · x cancel · q close", width));
		lines.push("");
		if (this.steer !== undefined) {
			lines.push(clamp(`steer> ${this.message}${this.message ? "" : "(type, Enter sends, Esc cancels)"}`, width));
			lines.push("");
		}
		const native = this.nativeLines(items, width);
		lines.push(...(native ?? renderTranscriptText(items, width)));
		return lines;
	}

	/** Native components when they exist, otherwise undefined: text is the fallback. */
	private nativeLines(items: readonly TranscriptItem[], width: number): string[] | undefined {
		const components = this.options.components;
		if (!components?.AssistantMessageComponent) return undefined;
		const lines: string[] = [];
		for (const item of items) {
			try {
				if (item.kind === "assistant") {
					const component = new components.AssistantMessageComponent(
						{ role: "assistant", content: [{ type: "text", text: item.text }] },
						true,
						components.getMarkdownTheme?.(),
					);
					lines.push(...component.render(width), "");
					continue;
				}
				if (item.kind === "tool" && components.ToolExecutionComponent) {
					const component = new components.ToolExecutionComponent(
						item.toolName,
						item.toolCallId || "call",
						item.args,
						undefined,
						undefined,
						this.options.tui,
						this.options.cwd,
					);
					component.updateResult?.({
						content: item.result?.content ?? [],
						isError: item.result?.isError ?? false,
					});
					lines.push(...component.render(width));
					continue;
				}
				if (item.kind === "note") lines.push(clamp(`! ${item.text}`, width));
			} catch {
				// One component that cannot draw must not take the whole view down.
				lines.push(...renderTranscriptText([item], width));
			}
		}
		return lines;
	}

	/** Keyboard: the view's own keys, and text entry while steering. */
	handleInput(data: string): void {
		if (this.steer !== undefined) {
			if (data === "\r" || data === "\n") {
				const text = this.message.trim();
				this.steer = undefined;
				this.message = "";
				if (text) this.options.onSteer(text);
				return;
			}
			if (data === "\u001b") {
				this.steer = undefined;
				this.message = "";
				return;
			}
			if (data === "\u007f" || data === "\b") {
				this.message = this.message.slice(0, -1);
				return;
			}
			this.message += data;
			return;
		}
		if (data === "s") {
			this.steer = "";
			this.message = "";
			return;
		}
		if (data === "x") {
			this.options.onCancel();
			return;
		}
		if (data === "q" || data === "\u001b") this.options.done();
	}

	invalidate(): void {
		// The view re-reads the log on every render: nothing to cache.
	}

	dispose(): void {
		this.disposed = true;
	}

	get isDisposed(): boolean {
		return this.disposed;
	}
}

/**
 * The editor dock: installed once, redrawn only when its rows change.
 *
 * A widget is a component factory, so installing it again on every refresh is
 * what reordered it; calling `requestRender` on the terminal the host hands the
 * factory keeps the installation and moves only the pixels.
 */
export class DelegateDock {
	private rows: string[] = [];
	private tui: { requestRender?: () => void } | undefined;
	private installed = false;

	get current(): readonly string[] {
		return this.rows;
	}

	/** The widget body, rendered from the rows the dock holds. */
	component(): { render(): string[]; invalidate(): void } {
		return {
			render: () => this.rows,
			invalidate: () => undefined,
		};
	}

	/** Install the widget once. A second call only updates the rows. */
	install(setWidget: (key: string, content: unknown, options?: unknown) => void, key: string, rows: readonly string[]): boolean {
		const changed = this.changed(rows);
		this.rows = [...rows];
		if (!this.installed) {
			// A component factory, not a string array: a string array replacement is a
			// new widget, and a new widget is a new position in the stack.
			setWidget(key, (tui: { requestRender?: () => void }) => {
				this.tui = tui;
				return this.component();
			}, { placement: "aboveEditor" });
			this.installed = true;
		}
		if (changed) this.requestRender();
		return changed;
	}

	/** Replace the rows, and redraw when they differ. */
	update(rows: readonly string[]): boolean {
		const changed = this.changed(rows);
		this.rows = [...rows];
		if (changed) this.requestRender();
		return changed;
	}

	/** Hide the widget and forget the installation. */
	clear(setWidget: (key: string, content: unknown) => void, key: string): void {
		this.rows = [];
		if (!this.installed) return;
		try {
			setWidget(key, undefined);
		} catch {
			// a closed UI is not an error
		}
		this.installed = false;
		this.tui = undefined;
	}

	private changed(rows: readonly string[]): boolean {
		if (rows.length !== this.rows.length) return true;
		return rows.some((row, index) => row !== this.rows[index]);
	}

	private requestRender(): void {
		try {
			this.tui?.requestRender?.();
		} catch {
			// the terminal is gone; the next install rebuilds the widget
		}
	}
}

/** The text form of a run for hosts without a TUI: control log and stderr tails. */
export function fallbackView(runDir: string, limit = 40): string {
	const read = (name: string, tailLines: number): string[] => {
		try {
			const text = readFileSync(`${runDir}/${name}`, "utf8");
			return text.split("\n").filter((line) => line.trim()).slice(-tailLines);
		} catch {
			return [];
		}
	};
	const control = read("control.jsonl", limit).map((line) => {
		try {
			const record = JSON.parse(line) as { type?: string; toolName?: string };
			return record.type === "tool_execution_start" ? `→ ${record.toolName ?? "tool"}` : (record.type ?? line);
		} catch {
			return line;
		}
	});
	const stderr = read("child.log", 20);
	return [...control, ...(stderr.length > 0 ? ["", "child.log (tail):", ...stderr] : [])].join("\n");
}
