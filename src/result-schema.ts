/**
 * result-schema.ts - the contract for a child's structured result.
 *
 * A `resultSchema` is enforced by the child at `delegate_complete`. Two failures
 * are worth separating there, because they need different repairs:
 *
 * - the value does not satisfy the schema: the child rewrites the value;
 * - the schema itself is unusable - a dangling `$ref`, a shape TypeBox cannot
 *   evaluate: no value can satisfy it. The child can never complete, and every
 *   retry spends budget on a dead end. That case is caught at admission, in the
 *   parent, where the caller can still fix the contract.
 */

import { Value } from "typebox/value";

/**
 * A local JSON pointer inside the schema document, or undefined when it misses.
 *
 * The fragment of `#/a/b` is `/a/b`, not `a/b`: the leading slash is part of
 * the pointer, and treating the fragment as the pointer resolves every ref to
 * the empty top-level key.
 */
function pointer(schema: unknown, fragment: string): unknown {
	if (fragment === "") return schema;
	if (!fragment.startsWith("/")) return undefined;
	let cursor: unknown = schema;
	for (const token of fragment.slice(1).split("/")) {
		let key: string;
		try {
			key = decodeURIComponent(token).replaceAll("~1", "/").replaceAll("~0", "~");
		} catch {
			// A malformed percent escape names no member of any document. It is an
			// unresolved pointer, not a crash inside the caller's argument check.
			return undefined;
		}
		if (typeof cursor !== "object" || cursor === null) return undefined;
		// Own properties only. A plain index read resolves `#/toString` through the
		// prototype chain, so the audit admitted a schema the validator rejects for
		// every value - the exact trap this audit exists to refuse.
		if (!Object.hasOwn(cursor, key)) return undefined;
		cursor = (cursor as Record<string, unknown>)[key];
		if (cursor === undefined) return undefined;
	}
	return cursor;
}

/** Every local `$ref` in the document that points at nothing. */
function danglingRefs(schema: unknown): string[] {
	const found = new Set<string>();
	const visit = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const item of node) visit(item);
			return;
		}
		if (typeof node !== "object" || node === null) return;
		for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
			if (key === "$ref" && typeof value === "string" && value.startsWith("#")) {
				// `#` is the whole document; `#name` is an anchor, not a pointer, and
				// is left to the validator rather than judged here.
				const fragment = value.slice(1);
				if (fragment !== "" && fragment.startsWith("/") && pointer(schema, fragment) === undefined) found.add(value);
				continue;
			}
			visit(value);
		}
	};
	visit(schema);
	return [...found];
}

/** Values every JSON document can be classified against, for a liveness probe. */
const SAMPLES: readonly unknown[] = [null, {}, [], "", 0, true];

/**
 * Why a schema cannot be used at all, or undefined when it is worth admitting.
 *
 * `Value.Check` answers false for a value that does not match, which is the
 * right answer. A dangling `$ref` makes it answer false for *every* value:
 * TypeBox fails closed, and a completion contract that fails closed on purpose
 * on nothing is a trap rather than a gate.
 */
export function auditResultSchema(schema: Record<string, unknown>): string | undefined {
	const dangling = danglingRefs(schema);
	if (dangling.length > 0) {
		return `resultSchema has an unresolved $ref (${dangling.slice(0, 3).join(", ")}), so no result could ever satisfy it.`;
	}
	try {
		for (const sample of SAMPLES) Value.Check(schema as never, sample);
	} catch (error) {
		return `resultSchema cannot be evaluated: ${String(error).slice(0, 300)}`;
	}
	return undefined;
}

/**
 * A bounded, actionable account of why a value failed its schema.
 *
 * "Does not satisfy the schema" is a dead end for a child that cannot see which
 * field is wrong. The instance path and the reason are both in the validator's
 * own error list, so the repair is one call away instead of a guess.
 */
export function describeSchemaErrors(schema: Record<string, unknown>, value: unknown, limit = 4): string {
	let errors: Array<{ instancePath?: string; message?: string }>;
	try {
		errors = Value.Errors(schema as never, value) as unknown as Array<{ instancePath?: string; message?: string }>;
	} catch (error) {
		return `The schema itself could not be evaluated: ${String(error).slice(0, 300)}`;
	}
	const lines = errors.slice(0, limit).map((error) => `${error.instancePath || "/"}: ${error.message ?? "invalid"}`);
	if (lines.length === 0) return "The value does not satisfy the result schema.";
	const more = errors.length > lines.length ? ` (and ${errors.length - lines.length} more)` : "";
	return `${lines.join("; ")}${more}`;
}
