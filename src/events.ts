/**
 * events.ts - read the child's JSON event stream.
 *
 * The child runs in JSON mode, so its stdout is a durable, ordered event log:
 * one record per line. Turn counting, usage accounting and the last assistant
 * text all come from that log. Nothing polls a status file, and the parent
 * never holds the child's pipe.
 *
 * Every function here tolerates unknown record types. A newer Pi may add
 * events; an unknown record is skipped, never fatal.
 */

import { open } from "node:fs/promises";
import {
	addUsage,
	canonicalCallSignature,
	noteActiveEvent,
	noteIdleTurn,
	noteToolCall,
	noteToolResult,
	type ActiveClock,
	type BreakerVerdict,
	type RunProgress,
} from "./contract.ts";

function noteBreaker(progress: RunProgress, verdict: BreakerVerdict): void {
	if (verdict.kind === "stop") progress.noProgressReason = verdict.reason;
}

const MAX_TEXT = 4000;
const MAX_LINE = 4 * 1024 * 1024;

interface JsonRecord {
	type?: unknown;
	[id: string]: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** Extract the visible text of one assistant message, bounded to its tail. */
function assistantText(message: Record<string, unknown>): string {
	const content = message.content;
	if (typeof content === "string") return content.slice(-MAX_TEXT);
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		const candidate = asRecord(block);
		if (!candidate || candidate.type !== "text") continue;
		if (typeof candidate.text === "string" && candidate.text.trim()) parts.push(candidate.text.trim());
	}
	return parts.join("\n").slice(-MAX_TEXT);
}

/**
 * Fold one parsed record into the running progress.
 *
 * The rules, and why each one exists:
 * - turn_start counts model turns. Counting agent_start counted user messages,
 *   which reported 1 turn for a session that ran 265 inference turns.
 * - message_end is the authoritative message, so its usage is the one to sum.
 *   message_update carries cumulative partial usage and would double count.
 * - compaction_end.result.usage is real spend, so it counts too.
 */
export function foldEvent(progress: RunProgress, record: unknown, clock?: ActiveClock): void {
	const event = asRecord(record);
	if (!event) return;
	// Every record is evidence that the child is alive and working, and the two
	// tool records are what tell the clock whether a tool call is open.
	if (clock) noteActiveEvent(clock, event as { type?: unknown; toolCallId?: unknown; toolName?: unknown });
	switch (event.type) {
		case "session": {
			progress.started = true;
			if (typeof event.id === "string") progress.sessionId = event.id;
			return;
		}
		case "turn_start": {
			progress.turns += 1;
			progress.toolCallsThisTurn = 0;
			return;
		}
		case "tool_execution_start": {
			progress.toolCalls += 1;
			progress.toolCallsThisTurn += 1;
			const toolName = typeof event.toolName === "string" ? event.toolName : "";
			const signature = typeof event.signature === "string"
				? event.signature
				: canonicalCallSignature(toolName, event.args);
			noteBreaker(progress, noteToolCall(progress.breaker, signature, toolName));
			return;
		}
		case "tool_execution_end": {
			if (event.isError === true) progress.toolErrors += 1;
			noteBreaker(progress, noteToolResult(progress.breaker, event.isError === true));
			return;
		}
		case "message_end": {
			const message = asRecord(event.message);
			if (!message) return;
			if (message.role === "assistant") {
				addUsage(progress.usage, asRecord(message.usage) ?? null);
				const text = assistantText(message);
				if (text) progress.lastText = text;
				if (typeof message.errorMessage === "string" && message.errorMessage) {
					progress.lastError = message.errorMessage;
				} else if (message.stopReason === "error") {
					progress.lastError = progress.lastError ?? "provider error";
				}
			}
			return;
		}
		case "compaction_end": {
			const result = asRecord(event.result);
			if (result) addUsage(progress.usage, asRecord(result.usage) ?? null);
			if (!result && typeof event.errorMessage === "string") progress.lastError = event.errorMessage;
			return;
		}
		case "auto_retry_end": {
			if (event.success === false && typeof event.finalError === "string") progress.lastError = event.finalError;
			return;
		}
		case "extension_error": {
			if (typeof event.error === "string") progress.lastError = event.error;
			return;
		}
		case "agent_settled": {
			progress.settledOnce = true;
			noteBreaker(progress, noteIdleTurn(progress.breaker, progress.lastText, progress.toolCallsThisTurn));
			return;
		}
		default:
			return;
	}
}

/** Fold a complete record line. Returns false when the line is not JSON. */
export function foldLine(progress: RunProgress, line: string, clock?: ActiveClock): boolean {
	const trimmed = line.trim();
	if (!trimmed) return true;
	try {
		foldEvent(progress, JSON.parse(trimmed) as JsonRecord, clock);
		return true;
	} catch {
		return false;
	}
}

export interface FoldResult {
	progress: RunProgress;
	/** Complete lines read. */
	lines: number;
	/** Lines that were not valid JSON: a torn tail, or a non-JSON write. */
	malformed: number;
}

/** Fold a whole event log, for a re-adopted run with no live tailer. */
export function foldText(text: string, progress: RunProgress, clock?: ActiveClock): FoldResult {
	let lines = 0;
	let malformed = 0;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		lines += 1;
		if (!foldLine(progress, line, clock)) malformed += 1;
	}
	return { progress, lines, malformed };
}

export interface LiveTailResult {
	progress: RunProgress;
	changed: boolean;
	bytes: number;
}

/**
 * Incremental reader for a file another process appends to.
 *
 * The supervisor is the only writer, so a byte offset is a safe checkpoint.
 * A partial line is kept in the buffer until its newline arrives.
 */
export class LiveTail {
	private offset = 0;
	private buffer = "";
	private readonly path: string;
	private readonly readChunk: (path: string, start: number, end: number) => Promise<Buffer>;
	readonly progress: RunProgress;
	private readonly clock?: ActiveClock;

	constructor(
		path: string,
		progress: RunProgress,
		readChunk: (path: string, start: number, end: number) => Promise<Buffer>,
		startOffset = 0,
		clock?: ActiveClock,
	) {
		this.path = path;
		this.progress = progress;
		this.readChunk = readChunk;
		this.offset = Math.max(0, startOffset);
		this.clock = clock;
	}

	/** Read what arrived since the last call. */
	async poll(): Promise<LiveTailResult> {
		let data: Buffer;
		try {
			data = await this.readChunk(this.path, this.offset, Number.MAX_SAFE_INTEGER);
		} catch {
			return { progress: this.progress, changed: false, bytes: this.offset };
		}
		if (data.length === 0) return { progress: this.progress, changed: false, bytes: this.offset };
		this.offset += data.length;
		this.buffer += data.toString("utf8");
		const parts = this.buffer.split("\n");
		this.buffer = parts.pop() ?? "";
		if (this.buffer.length > MAX_LINE) this.buffer = "";
		for (const line of parts) foldLine(this.progress, line, this.clock);
		return { progress: this.progress, changed: true, bytes: this.offset };
	}

	/** Fold the file from byte zero. Used when a tailer starts late. */
	async restart(): Promise<void> {
		this.offset = 0;
		this.buffer = "";
		await this.drain();
	}

	/** Read to end of file in bounded chunks. */
	async drain(): Promise<void> {
		for (let guard = 0; guard < 10_000; guard += 1) {
			const result = await this.poll();
			if (!result.changed) return;
		}
	}
}

/**
 * Read the last bytes of a file another process appends to.
 *
 * A capped child log is 32 MiB. Reading it whole to show forty lines allocates
 * the whole log and blocks the event loop for the duration, which is exactly the
 * wrong thing to do while a run is live.
 */
export async function readTail(path: string, maxBytes: number): Promise<string> {
	const handle = await open(path, "r");
	try {
		const stat = await handle.stat();
		const length = Math.min(stat.size, Math.max(0, maxBytes));
		if (length <= 0) return "";
		const buffer = Buffer.alloc(length);
		const { bytesRead } = await handle.read(buffer, 0, length, stat.size - length);
		return buffer.subarray(0, bytesRead).toString("utf8");
	} finally {
		await handle.close();
	}
}

/** Read a file range; returns an empty buffer when the file is shorter. */
export async function readRange(path: string, start: number, end: number): Promise<Buffer> {
	const handle = await open(path, "r");
	try {
		const stat = await handle.stat();
		if (stat.size <= start) return Buffer.alloc(0);
		const length = Math.min(stat.size - start, Math.max(0, end - start), 8 * 1024 * 1024);
		const buffer = Buffer.alloc(length);
		const { bytesRead } = await handle.read(buffer, 0, length, start);
		return buffer.subarray(0, bytesRead);
	} finally {
		await handle.close();
	}
}
