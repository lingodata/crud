import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, harness } from "../../test-support/harness.ts";
import { citedRules, loadVectorFiles, skipReason, validate, type VectorFile } from "./vectors.ts";

const { describe, test } = harness(import.meta.url);

const base = (cases: unknown[], extra: object = {}): VectorFile =>
  ({ format: 1, spec: "crud-base", specVersion: "0.2.0", title: "t", cases, ...extra }) as VectorFile;
const ok = { name: "a", rule: "R", op: "parseFieldList", input: "x", expect: [] };
const failing = { name: "e", rule: "R", op: "parseFieldList", input: "", error: { rule: "R", code: "INVALID_INPUT" } };

describe("validate", () => {
  test("a valid file passes", () => {
    validate("f", base([ok, { ...failing, rule: ["R", "S"] }]));
  });
  test("every CRUD spec id is accepted", () => {
    for (const spec of ["crud-base", "@crud-api/async", "@crud-api/metadata", "@crud-api/relationships", "@crud-api/schema", "@crud-api/views", "@crud-api/http", "@crud-api/mcp"]) {
      validate("f", base([ok], { spec }));
    }
  });
  test("format must be 1", () => assert.throws(() => validate("f", base([ok], { format: 2 })), /format/));
  test("spec must be a CRUD id", () => assert.throws(() => validate("f", base([ok], { spec: "unquery" })), /unknown spec/));
  test("exactly one of expect and error", () => {
    assert.throws(() => validate("f", base([{ name: "a", rule: "R", op: "o", input: 1 }])), /exactly one/);
    assert.throws(() => validate("f", base([{ ...ok, error: failing.error }])), /exactly one/);
  });
  test("expect may be null or false", () => {
    validate("f", base([{ ...ok, expect: null }, { ...ok, name: "c", expect: false }]));
  });
  test("input is required", () => assert.throws(() => validate("f", base([{ name: "a", rule: "R", op: "o", expect: 1 }])), /input/));
  test("op is a string", () => assert.throws(() => validate("f", base([{ ...ok, op: 3 }])), /op/));
  test("rule is a string or a non-empty array", () => {
    assert.throws(() => validate("f", base([{ ...ok, rule: [] }])), /rule/);
    assert.throws(() => validate("f", base([{ ...ok, rule: 1 }])), /rule/);
  });
  test("names are unique", () => assert.throws(() => validate("f", base([ok, ok])), /duplicate/));
  test("error needs rule and code strings", () => {
    assert.throws(() => validate("f", base([{ ...failing, error: { rule: "R" } }])), /invalid error/);
    assert.throws(() => validate("f", base([{ ...failing, error: { code: "INVALID_INPUT" } }])), /invalid error/);
    assert.throws(() => validate("f", base([{ ...failing, error: { rule: "R", code: "X", target: 1 } }])), /error.target/);
    assert.throws(() => validate("f", base([{ ...failing, error: { rule: "R", code: "X", data: [] } }])), /error.data/);
    validate("f", base([{ ...failing, error: { rule: "R", code: "NOT_FOUND", target: "collection", data: { x: 1 }, state: { orders: [] } } }]));
  });
  test("fixtures, requires and options have shapes", () => {
    assert.throws(() => validate("f", base([{ ...ok, fixtures: { orders: {} } }])), /fixtures/);
    assert.throws(() => validate("f", base([{ ...ok, requires: "x" }])), /requires/);
    assert.throws(() => validate("f", base([{ ...ok, options: [] }])), /options/);
    validate("f", base([{ ...ok, fixtures: { orders: [] }, requires: ["buffer"], options: { clock: 0 } }]));
  });
  test("rule codes must exist when rules are given", () => {
    const rules = new Set(["R", "S"]);
    validate("f", base([ok, { ...failing, rule: "S" }]), rules);
    assert.throws(() => validate("f", base([{ ...ok, rule: ["R", "NOPE"] }]), rules), /unknown rule NOPE/);
    assert.throws(() => validate("f", base([{ ...failing, error: { rule: "NOPE", code: "X" } }]), rules), /unknown rule NOPE/);
  });
});

describe("skipReason", () => {
  test("skip reasons", () => {
    const registry = { parseFieldList: {} };
    assert.equal(skipReason(base([]), ok, registry), undefined);
    assert.match(skipReason(base([]), { ...ok, op: "nope" }, registry) as string, /not registered/);
    assert.match(skipReason(base([]), { ...ok, requires: ["unknown-capability"] }, registry) as string, /requires/);
    assert.equal(skipReason(base([]), { ...ok, requires: ["x"] }, registry, { x: true }), undefined);
  });
  test("inherited names are not operations", () => {
    assert.match(skipReason(base([]), { ...ok, op: "toString" }, {}) as string, /not registered/);
  });
});

describe("validate: sequence cases (D176)", () => {
  const execute = { op: "execute", input: { operation: "list", collection: "items" }, expect: { result: [] } };
  const lookup = { op: "lookup", input: { id: "x" }, expect: { state: { status: "pending" } } };
  const seq = (input: unknown, extra: object = {}) => base([{ name: "s", rule: "R", op: "sequence", input, expect: { state: {} }, ...extra }]);
  test("a sequence of every step op passes", () => {
    validate("f", seq([execute, lookup, { op: "settle" }, { op: "settle", expect: {} }, { op: "clock", input: "2026-12-05T12:00:00.000Z" }, { op: "lookup", input: { id: "x" }, error: { rule: "R", code: "NOT_FOUND" } }, { op: "http", input: {}, expect: {} }, { op: "mcp", input: {}, expect: {} }]));
    validate("f", seq([execute], { expect: { state: { items: [] }, ordered: true } }));
  });
  test("input is a non-empty list of steps with a known op", () => {
    assert.throws(() => validate("f", seq([])), /non-empty list of steps/);
    assert.throws(() => validate("f", seq({})), /non-empty list of steps/);
    assert.throws(() => validate("f", seq([{ op: "wat" }])), /step 1 needs op, one of execute, lookup, settle, clock, http, mcp/);
    assert.throws(() => validate("f", seq([{ ...execute, extra: 1 }])), /step 1 has unknown members extra/);
  });
  test("the case's expect holds only state; errors belong to the steps", () => {
    assert.throws(() => validate("f", seq([execute], { expect: { result: [] } })), /holding only state/);
    assert.throws(() => validate("f", base([{ name: "s", rule: "R", op: "sequence", input: [execute], error: { rule: "R", code: "X" } }])), /errors belong to its steps/);
  });
  test("compared steps need input and exactly one of expect and error; settle and clock have no error", () => {
    assert.throws(() => validate("f", seq([{ op: "execute", input: {} }])), /step 1 needs exactly one of expect and error/);
    assert.throws(() => validate("f", seq([{ op: "execute", expect: {} }])), /step 1 needs input/);
    assert.throws(() => validate("f", seq([{ ...lookup, error: { rule: "R" } }])), /exactly one of expect and error/);
    assert.throws(() => validate("f", seq([{ op: "lookup", input: { id: "x" }, error: { rule: "R" } }])), /step 1 has an invalid error/);
    assert.throws(() => validate("f", seq([{ op: "settle", error: { rule: "R", code: "X" } }])), /a settle step has no error/);
  });
  test("expect.accepted of an execute case or step is { status, expiresAt?, id? }, never beside result (D176)", () => {
    const accepted = { op: "execute", input: {}, expect: { accepted: { status: "pending", expiresAt: "2026-12-05T12:00:00.000Z", id: "x" }, meta: {} } };
    validate("f", seq([accepted]));
    validate("f", base([{ name: "x", rule: "R", ...accepted }]));
    for (const [bad, pattern] of [
      [{ accepted: { status: "pending" }, result: [] }, /accepted together with result/],
      [{ accepted: { status: "pending", progress: {} } }, /accepted holds only status, expiresAt and id/],
      [{ accepted: { expiresAt: "2026-12-05T12:00:00.000Z" } }, /accepted\.status must be a string/],
      [{ accepted: "pending" }, /accepted must be an object/],
      [{ accepted: { status: "pending", expiresAt: 5 } }, /accepted\.expiresAt and id must be strings/],
    ] as const) {
      assert.throws(() => validate("f", seq([{ ...accepted, expect: bad }])), pattern, JSON.stringify(bad));
      assert.throws(() => validate("f", base([{ name: "x", rule: "R", op: "execute", input: {}, expect: bad }])), pattern, JSON.stringify(bad));
    }
  });
  test("lookup takes { id }, expect { state: { status } }; clock an ISO instant; settle no input", () => {
    assert.throws(() => validate("f", seq([{ ...lookup, input: "x" }])), /lookup step's input is \{ id, meta\? \}/);
    assert.throws(() => validate("f", seq([{ ...lookup, expect: { status: "pending" } }])), /lookup step's expect is \{ state/);
    assert.throws(() => validate("f", seq([{ op: "clock", input: "tomorrow" }])), /clock step has an ISO 8601 instant/);
    assert.throws(() => validate("f", seq([{ op: "clock", input: "2026-12-05T12:00:00Z", expect: {} }])), /clock step/);
    assert.throws(() => validate("f", seq([{ op: "settle", input: 1 }])), /settle step has no input/);
  });
  test("the error rules of the steps must be known rules", () => {
    const file = seq([{ op: "lookup", input: { id: "x" }, error: { rule: "NOPE", code: "NOT_FOUND" } }]);
    assert.throws(() => validate("f", file, new Set(["R"])), /step 1 error cites unknown rule NOPE/);
  });
});

describe("citedRules", () => {
  test("rule and error.rule, without duplicates", () => {
    assert.deepEqual(citedRules({ rule: "A" }), ["A"]);
    assert.deepEqual(citedRules({ rule: ["A", "B"], error: { rule: "C", code: "X" } }), ["A", "B", "C"]);
    assert.deepEqual(citedRules({ rule: "A", error: { rule: "A", code: "X" } }), ["A"]);
  });
  test("a sequence also cites the error rules of its steps (D176)", () => {
    const input = [{ op: "execute", input: {}, error: { rule: "B", code: "X" } }, { op: "settle" }, { op: "lookup", input: { id: "x" }, error: { rule: "A", code: "NOT_FOUND" } }];
    assert.deepEqual(citedRules({ rule: "A", op: "sequence", input }), ["A", "B"]);
    assert.deepEqual(citedRules({ rule: "A", op: "execute", input }), ["A"]);
  });
});

describe("loadVectorFiles", () => {
  test("loads sorted files, ignores third-party and returns no files without a vectors directory", () => {
    const root = mkdtempSync(join(tmpdir(), "crud-vectors-"));
    try {
      assert.deepEqual(loadVectorFiles(root), []);
      const dir = join(root, "conformance");
      mkdirSync(join(dir, "vectors", "base"), { recursive: true });
      mkdirSync(join(dir, "third-party", "x"), { recursive: true });
      writeFileSync(join(dir, "third-party", "x", "other.json"), "[1]");
      writeFileSync(join(dir, "vectors", "base", "b.json"), JSON.stringify(base([ok])));
      writeFileSync(join(dir, "vectors", "base", "a.json"), JSON.stringify(base([ok])));
      assert.deepEqual(loadVectorFiles(root).map((f) => f.file), ["vectors/base/a.json", "vectors/base/b.json"]);
      writeFileSync(join(dir, "vectors", "base", "c.json"), JSON.stringify(base([{ ...ok, rule: "NOPE" }])));
      assert.throws(() => loadVectorFiles(root, new Set(["R"])), /unknown rule NOPE/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
