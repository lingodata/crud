import { assert, harness } from "../../test-support/harness.ts";
import { computeCoverage, renderCoverage, type Exceptions } from "./report.ts";
import type { Rule } from "./rules.ts";

const { describe, test } = harness(import.meta.url);

const rules: Rule[] = [
  { code: "A", spec: "base", file: "01.md", requirement: "MUST" },
  { code: "B", spec: "base", file: "01.md", requirement: "MAY" },
  { code: "C", spec: "base", file: "02.md", requirement: "MUST" },
  { code: "D", spec: "http", file: "01.md", requirement: "MUST" },
  { code: "E", spec: "http", file: "01.md", requirement: "SHOULD" },
  { code: "F", spec: "async", file: "01.md", requirement: "MUST" },
];
const none: Exceptions = { notTestable: {}, unsupported: {}, deferred: {} };
const cases = (...list: object[]) => [{ cases: list as never[] }];
const statuses = (c: ReturnType<typeof computeCoverage>) => Object.fromEntries(c.rules.map((r) => [r.rule.code, r.status]));

describe("computeCoverage", () => {
  test("everything is missing without vectors and exceptions", () => {
    const c = computeCoverage(rules, [], none);
    assert.ok(c.rules.every((r) => r.status === "missing" && r.cases === 0));
    assert.deepEqual(c.problems, []);
  });

  test("a rule is covered by rule (string or array) and by error.rule", () => {
    const files = cases(
      { name: "1", rule: "A", op: "o", input: 1, expect: 1 },
      { name: "2", rule: ["A", "B"], op: "o", input: 1, expect: 1 },
      { name: "3", rule: "C", op: "o", input: 1, error: { rule: "D", code: "X" } },
    );
    const c = computeCoverage(rules, files, none);
    assert.deepEqual(statuses(c), { A: "covered", B: "covered", C: "covered", D: "covered", E: "missing", F: "missing" });
    assert.deepEqual(c.rules.map((r) => r.cases), [2, 1, 1, 1, 0, 0]);
  });

  test("exceptions give not testable, unsupported and deferred", () => {
    const c = computeCoverage(rules, [], { notTestable: { A: "process" }, unsupported: { B: "optional" }, deferred: { D: "phase 4: HTTP adapter" } });
    assert.deepEqual(statuses(c), { A: "not testable", B: "optional, unsupported", C: "missing", D: "deferred", E: "missing", F: "missing" });
    assert.equal(c.rules[3]?.note, "phase 4: HTTP adapter");
    assert.deepEqual(c.problems, []);
  });

  test("problems: unknown rules, empty reasons, stale and duplicated exceptions", () => {
    const files = cases({ name: "1", rule: "A", op: "o", input: 1, expect: 1 }, { name: "2", rule: "ZZ", op: "o", input: 1, expect: 1 });
    const c = computeCoverage(rules, files, { notTestable: { A: "x", NOPE: "y", C: " " }, unsupported: {}, deferred: { C: "phase 9" } });
    assert.deepEqual(c.problems, [
      "C is listed in both deferred and notTestable",
      "notTestable has no justification: C",
      "notTestable lists A, which has vectors: remove it",
      "notTestable references unknown rule: NOPE",
      "vector references unknown rule: ZZ",
    ]);
  });
});

describe("renderCoverage", () => {
  test("totals per spec and a list per spec", () => {
    const files = cases({ name: "1", rule: "A", op: "o", input: 1, expect: 1 });
    const text = renderCoverage(computeCoverage(rules, files, { notTestable: { C: "a | b" }, unsupported: {}, deferred: { D: "phase 4" } }));
    assert.ok(text.startsWith("# Conformance coverage\n"));
    assert.ok(text.endsWith("\n"));
    assert.ok(text.includes("| base | 3 | 1 | 1 | 0 | 0 | 1 |"));
    assert.ok(text.includes("| http | 2 | 0 | 0 | 0 | 1 | 1 |"));
    assert.ok(text.includes("| async | 1 | 0 | 0 | 0 | 0 | 1 |"));
    assert.ok(text.includes("| total | 6 | 1 | 1 | 0 | 1 | 3 |"));
    assert.ok(text.includes("| C | MUST | 02.md | not testable | 0 | a \\| b |"));
    assert.ok(text.indexOf("## base") < text.indexOf("## async") && text.indexOf("## async") < text.indexOf("## http"));
    assert.ok(!text.includes("## Problems"));
  });

  test("problems are listed at the end", () => {
    const text = renderCoverage(computeCoverage(rules, [], { notTestable: { NOPE: "x" }, unsupported: {}, deferred: {} }));
    assert.ok(text.includes("## Problems\n\n- notTestable references unknown rule: NOPE\n"));
  });
});
