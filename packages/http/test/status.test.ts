import { CrudError } from "@crud-api/core";
import * as root from "@crud-api/http";
import { errorStatus } from "../src/status.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const error = (code: string, rule?: string, data?: Record<string, unknown>): CrudError =>
  new CrudError(code, "m", { ...(rule === undefined ? {} : { rule }), ...(data === undefined ? {} : { data }) });

describe("errorStatus (HTTP_ERROR_STATUS, ERROR_PROTOCOL_MAPPING)", () => {
  test("is exported by the package", () => {
    assert.equal(root.errorStatus, errorStatus);
  });

  test("one status per Base code", () => {
    const table: Record<string, number> = {
      INVALID_INPUT: 400,
      NOT_FOUND: 404,
      CONFLICT: 409,
      EXPECT_MISMATCH: 412,
      UPSERT_DENIED: 412,
      UNSUPPORTED: 501,
      STRICT_WARNINGS: 422,
      ACCESS_DENIED: 403,
      INTERNAL: 500,
    };
    for (const [code, status] of Object.entries(table)) assert.equal(errorStatus(error(code)), status, code);
  });

  test("INVALID_PATCH: 400 when the adapter found the patch malformed, 422 when the engine cannot apply it", () => {
    assert.equal(errorStatus(error("INVALID_PATCH"), { adapter: true }), 400);
    assert.equal(errorStatus(error("INVALID_PATCH")), 422);
    assert.equal(errorStatus(error("INVALID_PATCH"), { adapter: false }), 422);
  });

  test("NEGOTIATION: 406 for Representations, 415 for request formats, 400 for versions and the rest", () => {
    assert.equal(errorStatus(error("NEGOTIATION", "META_RES_PREFERENCE", { supported: ["ecson", "json"] })), 406);
    assert.equal(errorStatus(error("NEGOTIATION", "META_RES_PREFERENCE", { supported: ["json"] })), 406);
    assert.equal(errorStatus(error("NEGOTIATION", "META_RES_PREFERENCE", { supported: ["application/vnd.unquery+json"] })), 415);
    assert.equal(errorStatus(error("NEGOTIATION", "META_RES_PREFERENCE", { supported: [] })), 415);
    assert.equal(errorStatus(error("NEGOTIATION", "META_RES_PREFERENCE")), 415);
    assert.equal(errorStatus(error("NEGOTIATION", "HTTP_CONTENT_TYPE")), 415);
    assert.equal(errorStatus(error("NEGOTIATION", "SEARCH_QUERY_FORMATS", { supported: ["x"] })), 415);
    assert.equal(errorStatus(error("NEGOTIATION", "META_CRUD_RANGE_MATCH")), 400);
    assert.equal(errorStatus(error("NEGOTIATION", "RES_NO_IDS")), 400);
    assert.equal(errorStatus(error("NEGOTIATION")), 400);
  });

  test("INTERNAL with a retryAfter of whole seconds is 503; any other retryAfter keeps 500", () => {
    assert.equal(errorStatus(error("INTERNAL", undefined, { retryAfter: 30 })), 503);
    assert.equal(errorStatus(error("INTERNAL", undefined, { retryAfter: 0 })), 503);
    for (const retryAfter of [-1, 1.5, "30", Number.NaN, Number.POSITIVE_INFINITY, null]) {
      assert.equal(errorStatus(error("INTERNAL", undefined, { retryAfter })), 500, String(retryAfter));
    }
  });

  test("extension codes of the table; other codes 500", () => {
    assert.equal(errorStatus(error("PRECONDITION_FAILED")), 412);
    assert.equal(errorStatus(error("SCHEMA_INCOMPATIBLE")), 409);
    assert.equal(errorStatus(error("acme.QUOTA_EXCEEDED")), 500);
    assert.equal(errorStatus(error("ASYNC_SOMETHING")), 500);
  });

  test("codes named like members of Object.prototype are not in the table (M1)", () => {
    for (const code of ["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf"]) {
      assert.equal(errorStatus(error(code)), 500, code);
    }
  });
});
