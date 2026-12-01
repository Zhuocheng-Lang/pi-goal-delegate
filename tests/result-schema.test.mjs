/**
 * Result-schema tests: the contract for a child's structured result.
 *
 * A schema the child can never satisfy is worse than no schema at all: the child
 * retries a shape it has no way to guess, and the budget ends the run instead of
 * the goal. These tests pin the two answers apart - "your value is wrong" and
 * "this schema is unusable" - and pin the detail the child needs to repair.
 *
 * Run: node --test tests/
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { auditResultSchema, describeSchemaErrors } from "../src/result-schema.ts";

const files = {
	type: "object",
	required: ["files"],
	properties: { files: { type: "array", items: { type: "string" } } },
	additionalProperties: false,
};

test("result schema: a satisfiable schema is admitted", () => {
	assert.equal(auditResultSchema(files), undefined);
	assert.equal(
		auditResultSchema({ $defs: { t: { type: "string" } }, type: "object", properties: { a: { $ref: "#/$defs/t" } } }),
		undefined,
		"a local $ref that resolves is not a reason to refuse the contract",
	);
});

test("result schema: a dangling $ref is refused before a child is started", () => {
	const problem = auditResultSchema({ type: "object", properties: { a: { $ref: "#/$defs/missing" } } });
	assert.match(String(problem), /unresolved \$ref \(#\/\$defs\/missing\)/);
});

test("result schema: a $ref that only resolves through the prototype is refused", () => {
	// A plain property read on a schema object also finds `toString`,
	// `constructor` and `__proto__` on Object.prototype. The audit then admitted
	// a $ref the validator cannot resolve, and every completion claim failed on a
	// schema the caller was told was fine.
	for (const ref of ["#/toString", "#/constructor", "#/valueOf", "#/__proto__"]) {
		const problem = auditResultSchema({ $ref: ref });
		assert.match(String(problem), /unresolved \$ref/, ref + " names no member of the schema document");
	}
});

test("result schema: a malformed pointer is a refusal, not a thrown decode error", () => {
	// The percent escape is invalid, so it cannot name a member. An argument
	// check that throws URIError instead of returning a reason reports a crash
	// where the caller needs a sentence it can act on.
	const problem = auditResultSchema({ $defs: {}, $ref: "#/$defs/100%" });
	assert.match(String(problem), /unresolved \$ref \(#\/\$defs\/100%\)/);
});

test("result schema: a $ref into another document is refused by name", () => {
	// Nothing here loads an external document, and TypeBox answers false for
	// every value instead of throwing. Such a $ref passed every sample probe and
	// then failed every completion claim the child made, so the audit says the
	// name instead of admitting a contract that cannot pass.
	for (const ref of ["other.json#/$defs/t", "https://example.com/schema.json", "/abs/schema.json#/t"]) {
		const problem = String(auditResultSchema({ type: "object", properties: { a: { $ref: ref } } }));
		assert.match(problem, /into another document/, ref);
		assert.ok(problem.includes(ref), "the refusal names the reference it cannot resolve");
	}
});

test("result schema: a failure names the path and the reason", () => {
	const detail = describeSchemaErrors(files, { files: "one.ts" });
	assert.match(detail, /\/files: must be array/, "the child is told which field is wrong, not just that one is");
	assert.match(describeSchemaErrors(files, {}), /must have required properties files/);
});

test("result schema: a longer error list is bounded, not truncated silently", () => {
	const detail = describeSchemaErrors(files, { files: [1, 2, 3, 4, 5] }, 2);
	assert.match(detail, /and \d+ more/);
});
