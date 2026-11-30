import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);
import { BASE_ERROR_CODES, CrudError, isNamespacedCode, toProblemDetails } from "../src/errors.ts";

describe("CrudError", () => {
  test("carries code, rule, target and extra data", () => {
    const error = new CrudError("NOT_FOUND", "order 1 not found", { rule: "RES_MATCHING_REQUIRED", target: "resource", data: { traceId: "t" } });
    assert.equal(error.code, "NOT_FOUND");
    assert.equal(error.rule, "RES_MATCHING_REQUIRED");
    assert.equal(error.target, "resource");
    assert.deepEqual(error.data, { traceId: "t" });
    assert.ok(error instanceof Error);
  });

  test("the Base table has eleven codes", () => assert.equal(BASE_ERROR_CODES.size, 11));
});

describe("toProblemDetails (ERROR_PROBLEM_DETAILS, RES_ERROR_DATA)", () => {
  test("code, detail and target, without status by default", () => {
    const problem = toProblemDetails(new CrudError("NOT_FOUND", "missing", { target: "collection" }));
    assert.deepEqual(problem, { type: "about:blank", title: "Not found", detail: "missing", code: "NOT_FOUND", target: "collection" });
  });

  test("status only when the protocol passes one", () => {
    assert.equal(toProblemDetails(new CrudError("CONFLICT", "x"), { status: 409 }).status, 409);
  });

  test("extra members never replace standard ones (RES_ERROR_MORE_DATA)", () => {
    const problem = toProblemDetails(new CrudError("UNSUPPORTED", "x", { data: { code: "OTHER", unqueryCode: "OPS_UNSUPPORTED_FAIL" } }));
    assert.equal(problem.code, "UNSUPPORTED");
    assert.equal(problem.unqueryCode, "OPS_UNSUPPORTED_FAIL");
  });

  test("ERROR_PROBLEM_DETAILS: a data member named __proto__ is an own member, never the prototype", () => {
    const data = JSON.parse('{"__proto__":{"polluted":true},"other":1}') as Record<string, unknown>;
    const problem = toProblemDetails(new CrudError("INVALID_INPUT", "x", { data }));
    assert.equal(Object.getPrototypeOf(problem), Object.prototype);
    assert.ok(Object.hasOwn(problem, "__proto__"));
    assert.deepEqual(Object.getOwnPropertyDescriptor(problem, "__proto__")?.value, { polluted: true });
    assert.equal((problem as Record<string, unknown>).polluted, undefined);
    assert.equal(problem.other, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(problem)).__proto__, { polluted: true });
  });
});

describe("isNamespacedCode (ERROR_CUSTOM_CODES)", () => {
  test("namespace and a dot", () => {
    assert.equal(isNamespacedCode("acme.QUOTA_EXCEEDED"), true);
    assert.equal(isNamespacedCode("com.acme.QUOTA"), true);
    assert.equal(isNamespacedCode("QUOTA_EXCEEDED"), false);
    assert.equal(isNamespacedCode(".QUOTA"), false);
    assert.equal(isNamespacedCode("acme."), false);
  });
});
