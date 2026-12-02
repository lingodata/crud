import { assert, harness } from "../../../test-support/harness.ts";
import { compareError, compareExpect, compareMeta, ConformanceMismatch, invalidWarningMembers, warningsMatch } from "@crud-api/conformance";

const { describe, test } = harness(import.meta.url);

class Failure extends Error {
  readonly code: string;
  readonly rule: string;
  readonly target: string;
  readonly data: Record<string, unknown>;
  constructor(code: string, rule: string, target: string, data: Record<string, unknown>) {
    super("message that is never compared");
    this.code = code;
    this.rule = rule;
    this.target = target;
    this.data = data;
  }
}

describe("compareExpect", () => {
  test("matches descriptions, matchers included", () => {
    compareExpect({ n: 1 }, { type: "object", value: { n: 1 } });
    compareExpect("018f4a52-7b3c-7abc-8def-0123456789ab", { type: "match", kind: "uuidv7" });
    assert.throws(() => compareExpect({ n: 2 }, { type: "object", value: { n: 1 } }), /expected/);
  });
});

describe("warningsMatch", () => {
  const actual = [
    { code: "LIMIT_REDUCED", message: "m1", parameter: "limit" },
    { code: "REPR_DOWNGRADE", message: "m2", path: ["a"] },
  ];
  test("multiset of listed members, message and unlisted members ignored", () => {
    assert.ok(warningsMatch(actual, [{ code: "REPR_DOWNGRADE" }, { code: "LIMIT_REDUCED", parameter: "limit" }]));
    assert.ok(warningsMatch([], []));
  });
  test("counts, codes and listed members must agree", () => {
    assert.equal(warningsMatch(actual, [{ code: "LIMIT_REDUCED" }]), false);
    assert.equal(warningsMatch(actual, [{ code: "LIMIT_REDUCED" }, { code: "LIMIT_REDUCED" }]), false);
    assert.equal(warningsMatch(actual, [{ code: "LIMIT_REDUCED", parameter: "offset" }, { code: "REPR_DOWNGRADE" }]), false);
  });
  test("a less specific expectation does not steal a more specific warning", () => {
    const two = [{ code: "X", a: 1 }, { code: "X", a: 2 }];
    assert.ok(warningsMatch(two, [{ code: "X" }, { code: "X", a: 1 }]));
  });
  test("a listed member must be present, even with a matcher (I3)", () => {
    const any = { type: "match", kind: "any" };
    assert.ok(warningsMatch(actual, [{ code: "LIMIT_REDUCED", parameter: any }, { code: "REPR_DOWNGRADE", path: any }]));
    assert.equal(warningsMatch(actual, [{ code: "LIMIT_REDUCED", field: any }, { code: "REPR_DOWNGRADE" }]), false);
    assert.equal(warningsMatch([{ code: "X", message: "m" }], [{ code: "X", id: any }]), false);
    // `message` is never compared, so listing it does not require it either.
    assert.ok(warningsMatch([{ code: "X" }], [{ code: "X", message: "anything" }]));
  });
});

describe("compareMeta", () => {
  test("subset, except warnings", () => {
    compareMeta({ matchedCount: 2, upserted: false, warnings: [] }, { matchedCount: 2 });
    assert.throws(() => compareMeta({ matchedCount: 2, warnings: [] }, { matchedCount: 3 }), /matchedCount/);
    assert.throws(() => compareMeta({ warnings: [{ code: "X", message: "m" }] }, {}), /warnings/);
    compareMeta({ warnings: [{ code: "X", message: "m" }] }, { warnings: [{ code: "X" }] });
    compareMeta({ correlationId: "abc" }, { correlationId: { type: "match", kind: "any" } });
  });
  test("reported Warnings must follow WARN_MEMBER_NAMES, listed or not", () => {
    compareMeta({ warnings: [{ code: "X", message: "m", doc_url: "u", "retry-after": "1" }] }, { warnings: [{ code: "X" }] });
    assert.throws(() => compareMeta({ warnings: [{ code: "X", message: "m", docUrl: "u" }] }, { warnings: [{ code: "X" }] }), /WARN_MEMBER_NAMES.*docUrl/);
  });
});

describe("invalidWarningMembers (WARN_MEMBER_NAMES)", () => {
  test("names other than code and message that are not lowercase letters, digits, _ and -, starting with a letter", () => {
    assert.deepEqual(invalidWarningMembers([{ code: "X", message: "m", docUrl: 1, Doc: 2, "1x": 3, doc_url: 4, "retry-after": 5, "doc.url": 6 }, "not an object"]), ["docUrl", "Doc", "1x", "doc.url"]);
    assert.deepEqual(invalidWarningMembers([]), []);
  });
});

describe("compareError", () => {
  test("code and rule are compared, target and data when listed", () => {
    const error = new Failure("NOT_FOUND", "RES_NOT_FOUND", "resource", { supported: ["0.2.0"], warnings: [{ code: "W", message: "m", x: 1 }] });
    compareError(error, { rule: "RES_NOT_FOUND", code: "NOT_FOUND" });
    compareError(error, { rule: "RES_NOT_FOUND", code: "NOT_FOUND", target: "resource", data: { supported: ["0.2.0"], warnings: [{ code: "W" }] } });
    assert.throws(() => compareError(error, { rule: "RES_NOT_FOUND", code: "CONFLICT" }));
    assert.throws(() => compareError(error, { rule: "OTHER", code: "NOT_FOUND" }));
    assert.throws(() => compareError(error, { rule: "RES_NOT_FOUND", code: "NOT_FOUND", target: "collection" }));
    assert.throws(() => compareError(error, { rule: "RES_NOT_FOUND", code: "NOT_FOUND", data: { supported: ["0.3.0"] } }));
    assert.throws(() => compareError(error, { rule: "RES_NOT_FOUND", code: "NOT_FOUND", data: { warnings: [] } }));
    assert.throws(() => compareError(error, { rule: "RES_NOT_FOUND", code: "NOT_FOUND", data: { missing: 1 } }));
  });
  test("Warnings in data.warnings must follow WARN_MEMBER_NAMES, listed or not", () => {
    const error = new Failure("STRICT_WARNINGS", "META_WARN_PREFERENCE", "", { warnings: [{ code: "W", message: "m", Doc: "u" }] });
    assert.throws(() => compareError(error, { rule: "META_WARN_PREFERENCE", code: "STRICT_WARNINGS" }), /WARN_MEMBER_NAMES/);
  });
  test("a failure without a code is not a CrudError", () => {
    assert.throws(() => compareError(new Error("x"), { rule: "R", code: "INTERNAL" }), /CrudError/);
    assert.throws(() => compareError("x", { rule: "R", code: "INTERNAL" }), /CrudError/);
  });
});

describe("ConformanceMismatch", () => {
  test("mismatches are ConformanceMismatch errors, with the runner's messages", () => {
    assert.throws(() => compareExpect(1, 2), (e: unknown) => e instanceof ConformanceMismatch && e.name === "ConformanceMismatch" && e.message === "expected 2\n   got 1");
    assert.throws(() => compareMeta({ matchedCount: 2 }, { matchedCount: 3 }), (e: unknown) => e instanceof ConformanceMismatch && e.message === "meta.matchedCount: expected 3, got 2");
    assert.throws(() => compareMeta(null, {}), (e: unknown) => e instanceof ConformanceMismatch && e.message === "expected meta to be an object, got null");
    const error = new Failure("NOT_FOUND", "RES_NOT_FOUND", "resource", {});
    assert.throws(() => compareError(error, { rule: "RES_NOT_FOUND", code: "CONFLICT" }), (e: unknown) => e instanceof ConformanceMismatch && e.message === "error code (rule RES_NOT_FOUND): message that is never compared");
    assert.throws(() => compareError(error, { rule: "OTHER", code: "NOT_FOUND" }), (e: unknown) => e instanceof ConformanceMismatch && e.message === "error rule for code NOT_FOUND: message that is never compared");
    assert.throws(() => compareError(error, { rule: "RES_NOT_FOUND", code: "NOT_FOUND", target: "collection" }), (e: unknown) => e instanceof ConformanceMismatch && e.message === "error target");
  });
});
