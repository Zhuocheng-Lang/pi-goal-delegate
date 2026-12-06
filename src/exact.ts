/**
 * exact.ts - reuse the parent's provider payload instead of rebuilding its prompt.
 *
 * A forked child pays for its own prefix: a different system prompt, a different
 * tool list, a different message history. Even when it starts from the parent's
 * conversation, the request it sends is not the request the parent sent, so the
 * provider's prompt cache misses and the child pays full price for a context it
 * inherited.
 *
 * The exact mode removes the difference. A top-level session records the last
 * payload it sent to the provider; a child launched with `context: "exact"`
 * splices its own conversation onto that payload, so every field the parent paid
 * to cache - system prompt, tools, model, thinking, max tokens - arrives byte for
 * byte, and only the conversation differs.
 *
 * Three refusals keep that from becoming a lie:
 *
 * - a capture from another api (a payload shape this code cannot splice) is not
 *   used; the run degrades to a rebuilt fork and says why;
 * - a child whose model, provider, or api drifted sends nothing at all: the turn
 *   is aborted before the request, because a request the runtime would send
 *   unchanged is a cold request with a cache-key collision;
 * - a 1-token or 16-token cache-warming replay never overwrites a capture. It is
 *   the same conversation with a different max-token cap, and a child that
 *   inherited it would answer in one token.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { delegateRoot } from "./spawn.ts";

/** The apis an exact splice supports: the two shapes with a conversation array. */
export const EXACT_APIS: readonly string[] = ["anthropic-messages", "openai-responses"];

/** The conversation field of an api: the array the parent and child meet in. */
export const CONVERSATION: Record<string, string> = {
	"anthropic-messages": "messages",
	"openai-responses": "input",
};

/** The provider limit of anthropic cache breakpoints per request. */
export const CACHE_BREAKPOINT_LIMIT = 4;

/** The provider payload of one request, as Pi serialized it. */
export type ProviderPayload = Record<string, unknown>;

/** What a capture holds: the payload and the request's identity. */
export interface Capture {
	sessionId: string;
	/** The provider that served it ("anthropic"). */
	provider: string;
	/** The model that answered it. */
	model: string;
	/** The api the payload was serialized for ("anthropic-messages"). */
	api: string;
	thinking?: string;
	/** Wall-clock milliseconds of the request. */
	at: number;
	payload: ProviderPayload;
}

/** The facts a pinned copy records beside its bytes. */
export interface CaptureFacts {
	sha256: string;
	bytes: number;
	at: number;
	provider: string;
	model: string;
	api: string;
	thinking?: string;
}

/** A session id is a file name: bounded, and unable to climb out of the directory. */
export const SESSION_FILE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export function exactDir(): string {
	return join(delegateRoot(), "exact");
}

export function exactPath(sessionId: string): string {
	return join(exactDir(), `${sessionId}.json`);
}

/** The sha256 of a capture's serialized payload. */
export function payloadSha(payload: ProviderPayload): string {
	return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

export function captureFacts(capture: Capture): CaptureFacts {
	const bytes = Buffer.from(JSON.stringify(capture.payload), "utf8");
	return {
		sha256: createHash("sha256").update(bytes).digest("hex"),
		bytes: bytes.byteLength,
		at: capture.at,
		provider: capture.provider,
		model: capture.model,
		api: capture.api,
		...(capture.thinking !== undefined ? { thinking: capture.thinking } : {}),
	};
}

/** Whether a capture's api can be spliced. */
export function supportedApi(api: string): boolean {
	return EXACT_APIS.includes(api);
}

/**
 * Whether a provider payload is a cache-warming replay.
 *
 * Pi's CacheWarmer re-sends the last request with a one-token cap (sixteen on
 * OpenAI Responses). Every other field is the real conversation, so a capture
 * taken from one looks valid and caps the child's answer at one token.
 */
export function isCacheWarmingPayload(payload: unknown): boolean {
	if (!payload || typeof payload !== "object") return false;
	const record = payload as Record<string, unknown>;
	if (record.max_tokens === 1 || record.max_completion_tokens === 1 || record.maxTokens === 1) return true;
	if (record.max_output_tokens === 1 || record.max_output_tokens === 16) return true;
	const generation = record.generationConfig as Record<string, unknown> | undefined;
	if (generation && typeof generation === "object" && generation.maxOutputTokens === 1) return true;
	const inference = record.inferenceConfig as Record<string, unknown> | undefined;
	if (inference && typeof inference === "object" && inference.maxTokens === 1) return true;
	return false;
}

/** Write a capture for a session: 0600, atomic replace, latest wins. */
export function writeCapture(capture: Capture): void {
	if (!SESSION_FILE.test(capture.sessionId)) return;
	mkdirSync(exactDir(), { recursive: true, mode: 0o700 });
	const target = exactPath(capture.sessionId);
	const temporary = `${target}.${process.pid}.tmp`;
	try {
		writeFileSync(temporary, JSON.stringify(capture), { mode: 0o600 });
		renameSync(temporary, target);
	} catch {
		try {
			unlinkSync(temporary);
		} catch {
			// never created, or already gone
		}
		// A capture that cannot be written costs the exact mode, never the request.
	}
}

/** Read a session's capture, or undefined when there is none or it is unusable. */
export function readCapture(sessionId: string): Capture | undefined {
	if (!SESSION_FILE.test(sessionId)) return undefined;
	let raw: string;
	try {
		raw = readFileSync(exactPath(sessionId), "utf8");
	} catch {
		return undefined;
	}
	try {
		const parsed = JSON.parse(raw) as Capture;
		if (!parsed || typeof parsed !== "object") return undefined;
		if (!parsed.payload || typeof parsed.payload !== "object") return undefined;
		return parsed;
	} catch {
		return undefined;
	}
}

/** Read a pinned capture file, which is a copy outside the capture directory. */
export function readPinnedCapture(path: string): Capture | undefined {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Capture;
		if (!parsed || typeof parsed !== "object" || !parsed.payload || typeof parsed.payload !== "object") return undefined;
		return parsed;
	} catch {
		return undefined;
	}
}

/**
 * Write a capture without blocking the request that produced it.
 *
 * The payload is a snapshot in memory; the file is a copy of it. The request
 * has already been handed to the provider when this runs, and every failure is
 * swallowed: a capture that cannot be written costs the exact mode of a future
 * run, never the answer this one is waiting for.
 */
export async function writeCaptureAsync(capture: Capture): Promise<void> {
	if (!SESSION_FILE.test(capture.sessionId)) return;
	mkdirSync(exactDir(), { recursive: true, mode: 0o700 });
	const target = exactPath(capture.sessionId);
	const temporary = `${target}.${process.pid}.${Date.now().toString(36)}.tmp`;
	try {
		await mkdir(exactDir(), { recursive: true });
		await writeFile(temporary, JSON.stringify(capture), { mode: 0o600 });
		await rename(temporary, target);
	} catch {
		await unlink(temporary).catch(() => undefined);
	}
}

/** The observer a top-level session registers: it records, it never changes a request. */
export interface CaptureHost {
	on(
		event: "before_provider_request",
		handler: (
			event: { payload?: unknown },
			ctx: {
				sessionManager?: { getSessionId?: () => string };
				model?: { provider?: string; id?: string; api?: string };
				thinkingLevel?: unknown;
			},
		) => void,
	): unknown;
}

export interface CaptureOptions {
	/** False disables capture writes completely (PI_DELEGATE_EXACT_CAPTURE=0). */
	enabled?: boolean;
}

/**
 * Register the capture observer of a top-level session.
 *
 * The handler returns nothing: the payload is not modified. The write is queued
 * behind the previous one so a burst of requests leaves the latest payload on
 * disk, undamaged by interleaved writes.
 */
export function registerCapture(host: CaptureHost, options: CaptureOptions = {}): void {
	if (options.enabled === false) return;
	let writing: Promise<void> = Promise.resolve();
	host.on("before_provider_request", (event, ctx) => {
		const payload = event?.payload;
		if (!payload || typeof payload !== "object" || isCacheWarmingPayload(payload)) return;
		const sessionId = ctx?.sessionManager?.getSessionId?.();
		if (!sessionId || !SESSION_FILE.test(sessionId)) return;
		const capture: Capture = {
			sessionId,
			provider: ctx.model?.provider ?? "",
			model: ctx.model?.id ?? "",
			api: (ctx.model as { api?: string } | undefined)?.api ?? "",
			...(ctx.thinkingLevel !== undefined && ctx.thinkingLevel !== null ? { thinking: String(ctx.thinkingLevel) } : {}),
			at: Date.now(),
			payload: clone(payload as ProviderPayload),
		};
		writing = writing
			.then(() => writeCaptureAsync(capture))
			.catch(() => undefined);
	});
}

/** Whether capture writes are enabled in this environment. */
export function captureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PI_DELEGATE_EXACT_CAPTURE?.trim() !== "0";
}

/** Remove the captures and half-written temporaries older than `maxAgeMs`. */
export function pruneCaptures(maxAgeMs: number, now: number = Date.now()): number {
	if (maxAgeMs <= 0) return 0;
	let names: string[];
	try {
		names = readdirSync(exactDir());
	} catch {
		return 0;
	}
	let removed = 0;
	for (const name of names) {
		if (!name.endsWith(".json") && !name.endsWith(".tmp")) continue;
		const path = join(exactDir(), name);
		try {
			if (now - statSync(path).mtimeMs < maxAgeMs) continue;
			rmSync(path, { force: true });
			removed += 1;
		} catch {
			// a file another process just removed is not a failure
		}
	}
	return removed;
}

/* ------------------------------------------------------------- splicing --- */

/** A deep copy of a JSON value. */
export function clone<T>(value: T): T {
	if (Array.isArray(value)) return value.map(clone) as unknown as T;
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) out[key] = clone(entry);
		return out as T;
	}
	return value;
}

/** The role of a conversation item, when it has one. */
function roleOf(item: unknown): string | undefined {
	if (!item || typeof item !== "object") return undefined;
	const record = item as Record<string, unknown>;
	if (typeof record.role === "string") return record.role;
	if (record.type === "message" && record.message && typeof record.message === "object") {
		const role = (record.message as Record<string, unknown>).role;
		return typeof role === "string" ? role : undefined;
	}
	return undefined;
}

/**
 * The child's own conversation: from its first user message on.
 *
 * Everything before that message is the child's own system prompt and the
 * provider's instruction blocks, which the parent's payload replaces.
 */
export function childConversation(conversation: unknown): unknown[] {
	if (!Array.isArray(conversation)) return [];
	const first = conversation.findIndex((item) => roleOf(item) === "user");
	return first < 0 ? [] : conversation.slice(first);
}

/** Every `cache_control` marker of a value, as the path to the object carrying it. */
export function cacheMarkers(value: unknown, path: (string | number)[] = []): (string | number)[][] {
	const found: (string | number)[][] = [];
	const walk = (node: unknown, at: (string | number)[]) => {
		if (Array.isArray(node)) {
			node.forEach((item, index) => walk(item, [...at, index]));
			return;
		}
		if (!node || typeof node !== "object") return;
		const record = node as Record<string, unknown>;
		if (Object.hasOwn(record, "cache_control")) found.push(at);
		for (const [key, child] of Object.entries(record)) {
			if (key === "cache_control") continue;
			walk(child, [...at, key]);
		}
	};
	walk(value, path);
	return found;
}

/** The number of cache breakpoints a value carries. */
export function markerCount(value: unknown): number {
	return cacheMarkers(value).length;
}

function dropMarker(root: unknown, path: (string | number)[]): void {
	let node = root as Record<string | number, unknown> | undefined;
	for (const step of path) {
		if (node === undefined || node === null) return;
		node = node[step] as Record<string | number, unknown> | undefined;
	}
	if (node && typeof node === "object") delete (node as Record<string, unknown>).cache_control;
}

/**
 * The spliced payload: the parent's fields byte for byte, with the conversation
 * replaced by the parent's conversation followed by the child's own.
 *
 * The parent's cache breakpoints stay where the provider cached them. The
 * child's are kept only while the total stays within the provider's limit; the
 * earliest child markers are dropped first, because the last one is the one that
 * caches the child's newest turn.
 */
export function splicePayload(parent: ProviderPayload, child: ProviderPayload, api: string): ProviderPayload {
	const field = CONVERSATION[api];
	if (!field) throw new Error(`unsupported api: ${api}`);
	const parentConversation = Array.isArray(parent[field]) ? (parent[field] as unknown[]) : [];
	const own = childConversation(child[field]);
	const result: ProviderPayload = { ...parent };
	if (api === "anthropic-messages") {
		const budget = CACHE_BREAKPOINT_LIMIT - markerCount(parent);
		const conversation = clone(own);
		const markers = cacheMarkers(conversation);
		if (budget < 0) {
			for (const path of markers) dropMarker(conversation, path);
		} else if (markers.length > budget) {
			for (const path of markers.slice(0, markers.length - budget)) dropMarker(conversation, path);
		}
		result[field] = [...parentConversation, ...conversation];
	} else {
		result[field] = [...parentConversation, ...clone(own)];
	}
	return result;
}

/** The tool names a payload declares. */
export function payloadTools(payload: ProviderPayload): string[] {
	const tools = payload.tools;
	if (!Array.isArray(tools)) return [];
	const names: string[] = [];
	for (const tool of tools) {
		if (!tool || typeof tool !== "object") continue;
		const record = tool as Record<string, unknown>;
		if (typeof record.name === "string") names.push(record.name);
		else {
			const fn = record.function as Record<string, unknown> | undefined;
			if (fn && typeof fn.name === "string") names.push(fn.name);
		}
	}
	return names;
}

/**
 * Why the child's request does not match its capture, or undefined when it does.
 *
 * A provider or model drift is not a degraded cache hit: the payload is
 * serialized for one model's schema, and sending it to another is at best
 * rejected and at worst answered with a different tokenizer's accounting.
 */
export function mismatch(
	capture: Capture,
	model: { provider?: string; id?: string; api?: string } | undefined,
): string | undefined {
	if (!model) return "the child has no model";
	if (capture.provider && model.provider && capture.provider !== model.provider) {
		return `provider ${model.provider} is not the captured provider ${capture.provider}`;
	}
	if (capture.model && model.id && capture.model !== model.id) {
		return `model ${model.id} is not the captured model ${capture.model}`;
	}
	if (capture.api && model.api && capture.api !== model.api) {
		return `api ${model.api} is not the captured api ${capture.api}`;
	}
	return undefined;
}

/** Everything the child needs to know about its pinned capture. */
export interface ExactChild {
	capture: Capture;
	/** The tool names the child may run. */
	allow: string[];
}

/** The environment variable naming the pinned capture. */
export const EXACT_CAPTURE_ENV = "PI_DELEGATE_EXACT_CAPTURE";
/** The environment variable carrying the tool allowlist, as JSON. */
export const EXACT_TOOLS_ENV = "PI_DELEGATE_EXACT_TOOLS";

/** Read the exact child configuration from the environment, when this is one. */
export function exactChildFromEnv(env: NodeJS.ProcessEnv = process.env): ExactChild | undefined {
	const path = env[EXACT_CAPTURE_ENV]?.trim();
	if (!path) return undefined;
	const capture = readPinnedCapture(path);
	if (!capture) return undefined;
	let allow: string[] = [];
	try {
		const parsed = JSON.parse(env[EXACT_TOOLS_ENV] ?? "[]");
		if (Array.isArray(parsed)) allow = parsed.filter((name): name is string => typeof name === "string");
	} catch {
		allow = [];
	}
	return { capture, allow };
}

/**
 * The last JSON object in a message, when there is one.
 *
 * An exact child ends with a JSON completion instead of calling a tool, and a
 * model will put that object beside prose, inside a code fence, or after a line
 * that explains it. Scanning back from the last closing brace finds the object
 * the message actually ends with, which is the one that counts.
 */
export function lastJsonObject(text: string): Record<string, unknown> | undefined {
	const trimmed = (text ?? "").trim();
	if (!trimmed) return undefined;
	for (let end = trimmed.lastIndexOf("}"); end >= 0; end = trimmed.lastIndexOf("}", end - 1)) {
		let depth = 0;
		let inString = false;
		let escaped = false;
		for (let index = end; index >= 0; index -= 1) {
			const char = trimmed[index];
			if (inString) {
				if (escaped) escaped = false;
				else if (char === "\\") escaped = true;
				else if (char === '"') inString = false;
				continue;
			}
			if (char === '"') {
				inString = true;
				continue;
			}
			if (char === "}") depth += 1;
			else if (char === "{") {
				depth -= 1;
				if (depth === 0) {
					try {
						const parsed = JSON.parse(trimmed.slice(index, end + 1));
						if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
					} catch {
						// not the object boundary: keep looking further left
					}
					break;
				}
			}
		}
	}
	return undefined;
}

/** The refusal an exact child prints for a tool it may not run. */
export const EXACT_REFUSAL = "tool refused in exact fork:";

/** Tools an exact child never runs: the protocol tools are the parent's, and delegation is a loop. */
export function exactToolAllowed(name: string, allow: readonly string[]): boolean {
	if (name === "delegate_start" || name === "delegate_status" || name === "delegate_send" || name === "delegate_cancel") return false;
	return allow.includes(name);
}
