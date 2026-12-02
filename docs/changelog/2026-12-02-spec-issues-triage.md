# 2026-12-02: triage of the spec issues

## Summary

The 43 open items of `docs/spec-issues.md` (S01 to S45, without S36 and S45) were sorted into three groups, using the author's principles to decide without asking:

- **A, 14 items:** an editorial error, a wrong example or a contradiction that an existing rule, RFC or principle already resolves: S01, S03, S05, S07, S10, S16, S18, S22, S27, S31, S34, S35, S37, S43.
- **B, 26 items:** the reading the implementation adopted follows from the principles and became text of the specs: S02, S04, S06, S09, S11, S13, S14, S15, S17, S19, S20, S21, S23, S24, S25, S26 (in part), S28, S29, S30, S32, S33, S38, S39, S40, S41, S44.
- **C, 3 items and part of S26:** real choices for the author, not written into the specs: S08 (sorting by a path through an array), S12 (the error of a Client `_id` that is not a Slug), S26 (Warning members whose names are not Structured Field keys) and S42 (typed values in HTTP patches). They are described, with options, outside the repository for the author.

Each item of `docs/spec-issues.md` now has a status with the commit and the rule.

## Specification changes

- New rules: Base `PATCH_RESULT`, `PATCH_QUERY_ALL`, `PAGINATION_VALUES`; HTTP `HTTP_HEAD`. No code was renamed; the specs have 330 rules (Base 115, HTTP 74, MCP 35).
- Base: the base64url ID example, the MCP error example and an example of object order; `SUB_JSON_PATCH` (`test` equality), `PATCH_NO_ID` (checked on the result), `RES_CLONE`, `FIELDS_RESERVED_UNSUPPORTED` (patches), `META_CRUD_RANGE_MATCH` (invalid ranges), `PAGINATION_LIMIT_MAX`, `SORTING_NULLS` and `SORTING_TYPES` (`undefined`, exact numeric value, `$binary`), `FIELD_LIST_TEXT`, `RES_EMPTY`, `WRITE_ATOMIC_STRICT`, `WRITE_STRICT_LATE_WARNINGS`, `META_UPSERTED`, `SUB_NO_ID`, `COLLECTION_CREATE_IMPLICIT` and the `INVALID_INPUT` row.
- HTTP: `HTTP_QUERY_METHOD`, `HTTP_SUCCESS_STATUS`, `HTTP_PARAM_VALUES`, `HTTP_CONDITIONS_BY_ID` (section 3.4 renamed), `HTTP_JSON5_INPUT`, `HTTP_WARNING`, `HTTP_WARNING_DATA`, `HTTP_LOCATION` and the error table (`NEGOTIATION`, `ACCESS_DENIED`, codes a Server defines).
- MCP: `MCP_EXTENSION_ID`, `MCP_RESULT_STRUCTURED` and its note, the `upserted` key, `MCP_META_TRACEPARENT`.

## Code changes

Three readings changed, because the RFCs or the specs decided differently from the implementation:

- `HEAD` routes as `GET` and the fetch handler answers it without content; `Allow` lists it (S27, RFC 9110 sections 9.1 and 9.3.2; D94).
- Every `201 Created` sends `Location`, so a single-object `create` with its body sends `Location` and `Content-Location`; `deleteById` sends neither (S34, S35, RFC 9110 section 15.3.2; D98).
- MCP results of the engine carry the Server's own `traceparent` when the request had no valid one, with the generated Correlation ID as trace-id (S40; D103).

The vectors and unit tests follow, and new vectors cite the new and changed rules (removing and re-adding `_id`, a clone patch that keeps the source's ID, `undefined` and `$binary` in sorting, exact numeric order, `limit` 0, `ID_IGNORED` with no match, late Warnings with an allow list, `HEAD`, the Server's `traceparent`).

## Learnings

- Most gaps were already answered by a definition (a Resource is an object, so a patch that produces anything else cannot be applied) or by a cited RFC; the implementation's notes made them easy to confirm.
- Where the implementation was more conservative than the new text (S21, S32), the text was written so that it still conforms: a Server that cannot tell the code of a late Warning fails, and a Server that chooses no status for its own codes sends `500`.

## Tests

- `bun run verify`: build, typecheck, Node 5042 tests, Bun 5042 tests, Deno 1977 tests (3282 steps), vectors and coverage checks.
- Conformance coverage: 330 rules, 169 with vectors, 5 not testable, 156 deferred, 0 missing.

## Next steps

- The author's choices on S08, S12, S26 (member names) and S42.
- The engine still cites `SUB_JSON_PATCH` and `PAGINATION_PAGE` in `error.rule` where `PATCH_QUERY_ALL` and `PAGINATION_VALUES` now apply; the vectors cite both.
