// D326: the check of SCHEMA_RECURSION_BRANCHING on schemas, before the validator compiles them.
import { assert, harness } from "../../../test-support/harness.ts";
import { branchingRecursion } from "../src/recursion.ts";

const { describe, test } = harness(import.meta.url);

const node = (child: unknown) => ({ $defs: { n: { type: "object", properties: { c: child } } }, $ref: "#/$defs/n" });
const twice = (keyword: string) => node({ [keyword]: [{ $ref: "#/$defs/n" }, { $ref: "#/$defs/n" }] });

describe("branchingRecursion refuses recursion along two paths (SCHEMA_RECURSION_BRANCHING)", () => {
  for (const keyword of ["allOf", "anyOf", "oneOf"]) {
    test(`${keyword} with two references to the same recursive schema`, () => {
      assert.equal(branchingRecursion(twice(keyword))?.reason, "branching");
    });
  }

  test("a property and a pattern that both match its name, each recursing", () => {
    const schema = { $defs: { n: { type: "object", properties: { a: { $ref: "#/$defs/n" } }, patternProperties: { "^a": { $ref: "#/$defs/n" } } } }, $ref: "#/$defs/n" };
    assert.equal(branchingRecursion(schema)?.reason, "branching");
  });

  test("two paths that differ only by an extra reference in between", () => {
    const schema = { $defs: { n: { type: "object", properties: { c: { anyOf: [{ $ref: "#/$defs/n" }, { $ref: "#/$defs/m" }] } } }, m: { $ref: "#/$defs/n" } }, $ref: "#/$defs/n" };
    assert.equal(branchingRecursion(schema)?.reason, "branching");
  });

  test("a reference to itself with no step in between never ends", () => {
    assert.equal(branchingRecursion({ $defs: { loop: { allOf: [{ $ref: "#/$defs/loop" }] } }, $ref: "#/$defs/loop" })?.reason, "epsilon-cycle");
  });

  test("an $anchor reference is resolved", () => {
    const schema = { $defs: { n: { $anchor: "node", type: "object", properties: { c: { allOf: [{ $ref: "#node" }, { $ref: "#node" }] } } } }, $ref: "#node" };
    assert.equal(branchingRecursion(schema)?.reason, "branching");
  });

  test("the location is a JSON Pointer of a subschema on the cycle", () => {
    assert.match(branchingRecursion(twice("allOf"))?.location ?? "", /^(\/|$)/);
  });
});

describe("branchingRecursion accepts recursion along one path", () => {
  const accepted: [string, unknown][] = [
    ["no recursion", { type: "object", properties: { a: { allOf: [{ type: "string" }, { minLength: 1 }] } } }],
    ["a tree", { $defs: { n: { type: "object", properties: { children: { type: "array", items: { $ref: "#/$defs/n" } } } } }, $ref: "#/$defs/n" }],
    ["any JSON value", { $defs: { j: { anyOf: [{ type: "string" }, { type: "array", items: { $ref: "#/$defs/j" } }, { type: "object", additionalProperties: { $ref: "#/$defs/j" } }] } }, $ref: "#/$defs/j" }],
    ["properties and additionalProperties of the same schema", { $defs: { n: { type: "object", properties: { a: { $ref: "#/$defs/n" } }, additionalProperties: { $ref: "#/$defs/n" } } }, $ref: "#/$defs/n" }],
    ["a linked list", { $defs: { l: { type: "object", properties: { next: { $ref: "#/$defs/l" } } } }, $ref: "#/$defs/l" }],
    ["prefixItems and items", { $defs: { t: { type: "array", prefixItems: [{ $ref: "#/$defs/t" }], items: { $ref: "#/$defs/t" } } }, $ref: "#/$defs/t" }],
    ["two references that branch only at the root", { allOf: [{ $ref: "#/$defs/l" }, { $ref: "#/$defs/l" }], $defs: { l: { type: "object", properties: { next: { $ref: "#/$defs/l" } } } } }],
    ["a reference that cannot be resolved here", { allOf: [{ $ref: "https://example.com/other" }, { $ref: "https://example.com/other" }] }],
    ["boolean schemas", true],
  ];
  for (const [name, schema] of accepted) {
    test(name, () => assert.equal(branchingRecursion(schema), null));
  }
});

describe("branchingRecursion stays fast on large schemas", () => {
  test("500 properties, each with its own subschema", () => {
    const properties = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`p${i}`, { type: "object", properties: { x: { type: "string" } } }]));
    const start = performance.now();
    assert.equal(branchingRecursion({ type: "object", properties }), null);
    assert.ok(performance.now() - start < 1000);
  });
});
