// Pure operations: Pagination Parameters (Base 4.2.4).
import { normalizePagination } from "@crud-api/core";
import type { PaginationCaps, PaginationInput, Warning } from "@crud-api/core";
import { assert } from "../../../test-support/harness.ts";
import { warningsMatch } from "@crud-api/conformance";
import type { OperationHandler } from "../registry.ts";
import { compareJson, inputOf, isRecord } from "./util.ts";

/**
 * `normalizePagination`: input `{ params: { page?, offset?, cursor?, limit? }, caps: { offset, cursor, maxLimit?,
 * defaultLimit? } }` (`caps` are what the Server and the provider can do together); expect `{ page, warnings }`: `page` (JSON)
 * is what the provider is asked for, `{ kind: "offset", offset, limit }` or `{ kind: "cursor", cursor, limit }` (`limit`
 * `null` for no limit), and `warnings` the reported Warnings as `{ code, ...members }` (a multiset; the `message` is never
 * compared; omitted means none). Errors: `INVALID_INPUT`, `UNSUPPORTED`.
 */
const normalizePaginationOp: OperationHandler = {
  run(input) {
    const i = inputOf(input, "normalizePagination");
    const warnings: Warning[] = [];
    const page = normalizePagination((i.params ?? {}) as PaginationInput, i.caps as PaginationCaps, (w) => warnings.push(w));
    return { page: { ...page }, warnings };
  },
  compare(actual, expected) {
    const want = isRecord(expected) ? expected : {};
    const got = actual as { page: unknown; warnings: unknown[] };
    compareJson(got.page, want.page);
    const listed = Array.isArray(want.warnings) ? want.warnings : [];
    assert.ok(warningsMatch(got.warnings, listed), `warnings: expected ${JSON.stringify(listed)}\n   got ${JSON.stringify(got.warnings)}`);
  },
};

export const paginationOps: Record<string, OperationHandler> = { normalizePagination: normalizePaginationOp };
