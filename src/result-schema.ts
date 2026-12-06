/**
 * result-schema.ts - the contract for a child's structured result.
 *
 * A `resultSchema` is enforced by the child at `delegate_complete`. Two failures
 * are worth separating there, because they need different repairs:
 *
 * - the value does not satisfy the schema: the child rewrites the value;
 * - the schema itself is unusable - a dangling `$ref`, a reference into a
 *   document this package cannot reach, a shape TypeBox cannot evaluate: no
 *   value can satisfy it. The child can never complete, and every
 *   retry spends budget on a dead end. That case is caught at admission, in the
 *   parent, where the caller can still fix the contract.
 */

import { Value } from "typebox/value";

/**
 * Whether a local JSON pointer inside the schema document resolves.
 *
 * The answer is a boolean because that is the only question the audit asks. The
 * value a pointer names is a schema fragment of no fixed type, and handing it
 * back would invite callers to interpret a document nothing has validated.
 *
 * The fragment of `#/a/b` is `/a/b`, not `a/b`: the leading slash is part of
 * the pointer, and treating the fragment as the pointer resolves every ref to
 * the empty top-level key.
 */
function resolves(schema: unknown, fragment: string): boolean {
	if (fragment === "") return true;
	if (!fragment.startsWith("/")) return false;
	let cursor: unknown = schema;
	for (const token of fragment.slice(1).split("/")) {
		let key: string;
		try {
			key = decodeURIComponent(token).replaceAll("~1", "/").replaceAll("~0", "~");
		} catch {
			// A malformed percent escape names no member of any document. It is an
			// unresolved pointer, not a crash inside the caller's argument check.
			return false;
		}
		if (typeof cursor !== "object" || cursor === null) return false;
		// Own properties only. A plain index read resolves `#/toString` through the
		// prototype chain, so the audit admitted a schema the validator rejects for
		// every value - the exact trap this audit exists to refuse.
		if (!Object.hasOwn(cursor, key)) return false;
		cursor = (cursor as Record<string, unknown>)[key];
		if (cursor === undefined) return false;
	}
	return true;
}

/** `$ref` values this package cannot resolve, split by the reason. */
interface RefAudit {
	/** Local pointers that name nothing in this document. */
	dangling: string[];
	/** References into another document, for which this package has no resolver. */
	external: string[];
}

function auditRefs(schema: unknown): RefAudit {
	const dangling = new Set<string>();
	const external = new Set<string>();
	const visit = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const item of node) visit(item);
			return;
		}
		if (typeof node !== "object" || node === null) return;
		for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
			if (key === "$ref" && typeof value === "string") {
				if (!value.startsWith("#")) {
					// `other.json#/t` and `https://.../t` name a document nothing here
					// loads. TypeBox answers false for every value rather than throwing,
					// so a sample could never expose it: the audit has to say the name.
					external.add(value);
					continue;
				}
				// `#` is the whole document; `#name` is an anchor, not a pointer, and
				// is left to the validator rather than judged here.
				const fragment = value.slice(1);
				if (fragment !== "" && fragment.startsWith("/") && !resolves(schema, fragment)) dangling.add(value);
				continue;
			}
			visit(value);
		}
	};
	visit(schema);
	return { dangling: [...dangling], external: [...external] };
}

/** Values every JSON document can be classified against, for a liveness probe. */
const SAMPLES: readonly unknown[] = [null, {}, [], "", 0, true];

/**
 * Why a schema cannot be used at all, or undefined when it is worth admitting.
 *
 * `Value.Check` answers false for a value that does not match, which is the
 * right answer. A `$ref` that resolves nowhere makes it answer false for *every*
 * value: TypeBox fails closed, and a completion contract that fails closed on
 * purpose on nothing is a trap rather than a gate.
 */
export function auditResultSchema(schema: Record<string, unknown>): string | undefined {
	const { dangling, external } = auditRefs(schema);
	if (dangling.length > 0) {
		return `resultSchema has an unresolved $ref (${dangling.slice(0, 3).join(", ")}), so no result could ever satisfy it.`;
	}
	if (external.length > 0) {
		return `resultSchema has a $ref into another document (${external.slice(0, 3).join(", ")}), which cannot be resolved here, so no result could ever satisfy it.`;
	}
	try {
		for (const sample of SAMPLES) Value.Check(schema as never, sample);
	} catch (error) {
		return `resultSchema cannot be evaluated: ${String(error).slice(0, 300)}`;
	}
	return undefined;
}

/** What a `verify` command's stdout proved, when it was asked for JSON. */
export type VerifyOutput =
	| { ok: true; value: unknown }
	| { ok: false; error: string };

/**
 * Read a verify command's stdout as the structured result.
 *
 * `verifyJson` exists because the best proof a gate produces is often the JSON
 * it prints: a count, a hash, a list of ids. Parsing that value is stronger than
 * a summary written by the child about it, and it costs one parse.
 *
 * Malformed JSON and a value that does not satisfy `resultSchema` are refused
 * here, so the caller can report `unverified` instead of passing an unchecked
 * value to an orchestrator.
 */
export function parseVerifyOutput(stdout: string | undefined, schema?: Record<string, unknown>): VerifyOutput {
	const text = (stdout ?? "").trim();
	if (!text) return { ok: false, error: "the verify command printed nothing on stdout, so no JSON result could be read" };
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		return { ok: false, error: `the verify command's stdout is not JSON: ${String(error).slice(0, 300)}` };
	}
	if (!schema) return { ok: true, value };
	let valid = false;
	try {
		valid = Value.Check(schema as never, value);
	} catch (error) {
		return { ok: false, error: `the result schema could not be evaluated against the verify output: ${String(error).slice(0, 300)}` };
	}
	if (!valid) return { ok: false, error: `the verify output does not satisfy the result schema. ${describeSchemaErrors(schema, value)}` };
	return { ok: true, value };
}

/**
 * A bounded, actionable account of why a value failed its schema.
 *
 * "Does not satisfy the schema" is a dead end for a child that cannot see which
 * field is wrong. The instance path and the reason are both in the validator's
 * own error list, so the repair is one call away instead of a guess.
 */
export function describeSchemaErrors(schema: Record<string, unknown>, value: unknown, limit = 4): string {
	interface SchemaError {
		instancePath?: string;
		message?: string;
	}
	let errors: SchemaError[];
	try {
		// SAFETY: the validator returns records described by its own public type;
		// this function reads exactly two documented fields from each of them, and
		// nothing else about the record is part of the contract here.
		errors = Value.Errors(schema as never, value) as unknown as SchemaError[];
	} catch (error) {
		return `The schema itself could not be evaluated: ${String(error).slice(0, 300)}`;
	}
	const lines = errors.slice(0, limit).map((error) => `${error.instancePath || "/"}: ${error.message ?? "invalid"}`);
	if (lines.length === 0) return "The value does not satisfy the result schema.";
	const more = errors.length > lines.length ? ` (and ${errors.length - lines.length} more)` : "";
	return `${lines.join("; ")}${more}`;
}
