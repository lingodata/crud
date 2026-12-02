import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);
import { allows, CodeRegistry, isWarningMemberName, strictPolicy, WarningSink, type Warning } from "../src/warnings.ts";

const w = (code: string, extra: Partial<Warning> = {}): Warning => ({ code, message: code, ...extra });

describe("strictPolicy (META_WARN_PREFERENCE, META_WARN_PREFERENCE_EXCEPT)", () => {
  test("without the strict preference nothing fails", () => {
    assert.deepEqual(strictPolicy([w("DEPRECATED")], { strict: false }), { fail: false, failing: [] });
  });

  test("strict fails on any Warning", () => {
    const result = strictPolicy([w("DEPRECATED")], { strict: true });
    assert.equal(result.fail, true);
    assert.deepEqual(result.failing.map((x) => x.code), ["DEPRECATED"]);
  });

  test("strict without Warnings does not fail", () => assert.equal(strictPolicy([], { strict: true }).fail, false));

  test("listed codes remain Warnings", () => {
    const result = strictPolicy([w("LIMIT_REDUCED", { parameter: "limit" }), w("DEPRECATED")], { strict: true, allow: ["LIMIT_REDUCED"] });
    assert.deepEqual(result.failing.map((x) => x.code), ["DEPRECATED"]);
    assert.equal(strictPolicy([w("LIMIT_REDUCED", { parameter: "limit" })], { strict: true, allow: ["LIMIT_REDUCED"] }).fail, false);
  });

  test("allows", () => {
    assert.equal(allows({ strict: false }, "WRITE_FAILED"), true);
    assert.equal(allows({ strict: true }, "WRITE_FAILED"), false);
    assert.equal(allows({ strict: true, allow: ["WRITE_FAILED"] }, "WRITE_FAILED"), true);
  });
});

describe("CodeRegistry (ERROR_EXTENSION_CODES, WARN_EXTENSION_CODES)", () => {
  test("extensions cannot reuse Base codes", () => {
    const registry = new CodeRegistry();
    assert.throws(() => registry.registerErrorCodes("metadata", ["NOT_FOUND"]), /Base code/);
    assert.throws(() => registry.registerWarningCodes("metadata", ["PARAM_IGNORED"]), /Base code/);
  });

  test("two owners cannot register the same code", () => {
    const registry = new CodeRegistry();
    registry.registerErrorCodes("metadata", ["PRECONDITION_FAILED"]);
    assert.throws(() => registry.registerErrorCodes("views", ["PRECONDITION_FAILED"]), /already registered/);
    assert.equal(registry.isKnownError("PRECONDITION_FAILED"), true);
  });

  test("namespaced custom codes are always known (WARN_CUSTOM_CODES)", () => {
    const registry = new CodeRegistry();
    assert.equal(registry.isKnownWarning("acme.QUOTA_LOW"), true);
    assert.equal(registry.isKnownWarning("QUOTA_LOW"), false);
  });
});

describe("WarningSink (WARN_STANDARD_CODES)", () => {
  test("collects known Warnings", () => {
    const sink = new WarningSink(new CodeRegistry());
    sink.warn(w("PARAM_IGNORED", { parameter: "foo" }));
    sink.warn(w("acme.QUOTA_LOW"));
    assert.equal(sink.list.length, 2);
  });

  test("rejects unknown codes, empty messages and missing members", () => {
    const sink = new WarningSink(new CodeRegistry());
    assert.throws(() => sink.warn(w("QUOTA_LOW")), /unknown Warning code/);
    assert.throws(() => sink.warn({ code: "DEPRECATED", message: "" }), /message/);
    assert.throws(() => sink.warn(w("PARAM_IGNORED")), /parameter/);
    assert.throws(() => sink.warn(w("TYPE_DOWNGRADED")), /field/);
    assert.throws(() => sink.warn(w("SORT_ARRAY_PATH")), /field/);
  });

  test("SORTING_ARRAY_PATH: SORT_ARRAY_PATH is kept once for each field (D112)", () => {
    const sink = new WarningSink(new CodeRegistry());
    sink.warn(w("SORT_ARRAY_PATH", { field: "items.price" }));
    sink.warn(w("SORT_ARRAY_PATH", { field: "tags.x" }));
    sink.warn(w("SORT_ARRAY_PATH", { field: "items.price" }));
    sink.warn(w("TYPE_DOWNGRADED", { field: "a" }));
    sink.warn(w("TYPE_DOWNGRADED", { field: "a" }));
    assert.deepEqual(sink.list.map((x) => `${x.code}:${x.field}`), ["SORT_ARRAY_PATH:items.price", "SORT_ARRAY_PATH:tags.x", "TYPE_DOWNGRADED:a", "TYPE_DOWNGRADED:a"]);
  });

  test("truncate drops Warnings of an undone step", () => {
    const sink = new WarningSink(new CodeRegistry());
    sink.warn(w("DEPRECATED"));
    const size = sink.size;
    sink.warn(w("TYPE_DOWNGRADED", { field: "a" }));
    sink.truncate(size);
    assert.deepEqual(sink.list.map((x) => x.code), ["DEPRECATED"]);
  });
});

describe("Warning member names (WARN_MEMBER_NAMES, D114)", () => {
  test("isWarningMemberName: lowercase ASCII letters, digits, _ and -, starting with a letter", () => {
    for (const name of ["parameter", "field", "id", "error", "doc_url", "retry-after", "a", "x1", "a-_9"]) assert.equal(isWarningMemberName(name), true, name);
    for (const name of ["docUrl", "Doc", "1x", "_x", "-x", "", "doc.url", "*x", "doc url", "café", "x\n", "DOC"]) assert.equal(isWarningMemberName(name), false, name);
  });

  test("the sink keeps the members with valid names, in their order, and leaves out the others", () => {
    const sink = new WarningSink(new CodeRegistry());
    sink.warn({ code: "acme.DOC", message: "see the docs", docUrl: "u1", Doc: "u2", "1x": "u3", doc_url: "u4", "retry-after": 30 });
    assert.deepEqual(sink.list, [{ code: "acme.DOC", message: "see the docs", doc_url: "u4", "retry-after": 30 }]);
    assert.deepEqual(Object.keys(sink.list[0]!), ["code", "message", "doc_url", "retry-after"]);
  });

  test("the Warning reported is not changed, and values are not restricted", () => {
    const sink = new WarningSink(new CodeRegistry());
    const reported: Warning = { code: "DEPRECATED", message: "m", parameter: "skip", docUrl: "u", range: { from: 1 } };
    sink.warn(reported);
    assert.deepEqual(reported, { code: "DEPRECATED", message: "m", parameter: "skip", docUrl: "u", range: { from: 1 } });
    assert.deepEqual(sink.list, [{ code: "DEPRECATED", message: "m", parameter: "skip", range: { from: 1 } }]);
  });

  test("a required member is still checked by its name (WARN_STANDARD_CODES)", () => {
    const sink = new WarningSink(new CodeRegistry());
    assert.throws(() => sink.warn(w("FIELD_IGNORED", { Field: "a" })), /field/);
  });
});
