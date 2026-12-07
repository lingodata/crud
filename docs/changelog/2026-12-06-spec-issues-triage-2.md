# 2026-12-06: second triage of the spec issues

## Summary

The 52 open items of `docs/spec-issues.md` (S46 to S97, found in phases 7 to 11) were sorted into three groups, as in the [first triage](2026-12-02-spec-issues-triage.md), using the author's principles to decide without asking:

- **A, 4 items:** a contradiction that an existing rule, RFC or cited specification already resolves: S48 (RFC 9110 sections 13.1.1 and 13.2.2), S59 (`SCHEMA_ID_FIELD` makes a boolean schema impossible to write), S68 (a rationale that contradicts `SCHEMA_VALUE_CONVERSION`), S89 (MCP Tasks does not support progress notifications on tasks).
- **B, 43 items:** the reading the implementation adopted follows from the principles and became text of the specs: S46, S49 to S58, S60 to S67, S69 to S83, S85 to S87, S90 (its MCP part), S91 to S95.
- **C, 5 items and part of S90:** real choices for the author, not written into the specs: S47 (one strong `ETag` for every Representation), S84 (lists in an UnQuery SQL template), S88 (Standard Webhooks replaced `v1a` by `v2a` on 2026-11-18), S96 with the HTTP part of S90 (`Expect: 202-accepted` in common runtimes, and `417` without `Expect`), S97 (an operation that outlives its retention). They are described, with options, outside the repository for the author.

Each item of `docs/spec-issues.md` now has a status with the commit and the rule.

## Specification changes

- New rules: HTTP `HTTP_IF_MATCH_NO_TAGS`; Relationships `REL_EXPAND_REACH`, `REL_EXPAND_PROJECTION`; Schema `SCHEMA_DERIVE_COLLECTION`, `SCHEMA_JSON_TREE`; MCP `MCP_ASYNC_TASKS_GET_ERROR`, `MCP_ASYNC_TASKS_CANCEL_UPDATE`. No code was renamed; the specs have 343 rules (Base 120, HTTP 76, MCP 37, Async 15, Metadata 14, Relationships 13, Schema 43, Views 25).
- Metadata: `META_SERVER_MANAGED` (what "sent" means and which members are writable), `META_STATUS`, `META_DOC_VERSION`, `META_EVENT_UPDATED`, `META_DOC_CONDITIONAL` (writes by query), `META_ANCESTOR` (the `_meta` of a clone), `META_ORIGIN`.
- Relationships: `REL_INTERNAL`, `REL_VALIDATE` (introduced references, the Client's permissions), `REL_EXPAND` (no modifier, the Client's permissions), `REL_EXPAND_EXTERNAL`, `REL_EXPAND_NESTED` and the `EXPAND_DEPTH_LIMITED` row (size limits).
- Schema: `SCHEMA_RESOURCE_FIELDS`, `SCHEMA_ID_FIELD`, `SCHEMA_NULL`, `SCHEMA_LIST_ALL`, `SCHEMA_LENIENT`, `SCHEMA_REF_COLLECTION`, `SCHEMA_ESTYPE_VALIDATE`, `SCHEMA_VIOLATION_DETAILS`, the rationale of `SCHEMA_ESTYPE_TYPE`, `SCHEMA_COLLECTION_MISSING`; HTTP `HTTP_SCHEMA_DERIVE` and MCP `MCP_SCHEMA_DERIVE` refer to `SCHEMA_DERIVE_COLLECTION`.
- Views: `VIEW_TEMPLATE`, `VIEW_TEMPLATE_OBJECT`, `VIEW_TEMPLATE_ENCODING`, `VIEW_SORT_FIELDS`, `VIEW_QUERY_FORMAT`, `VIEW_COLLECTION`, `VIEW_COMBO_QUERY`, `VIEW_COMBO_SORT`, `VIEW_COMBO_UNSUPPORTED`, the notes of sections 1.3 and 1.4; HTTP `HTTP_VIEW_PARAM_VALUES`; MCP `MCP_VIEW_TOOLS`.
- Async: `ASYNC_OPERATION_ID`, `ASYNC_POLL_FAILURE`, `ASYNC_CALLBACK_URL`, `ASYNC_CALLBACK_ERROR_URL` and the Security caution; HTTP `HTTP_ASYNC_CALLBACK_PAYLOAD`, `HTTP_ASYNC_POLL_DONE`; MCP `MCP_ASYNC_PROGRESS`, `MCP_ASYNC_TASKS` and a new section 5.3 for the task methods.
- HTTP: the error table and the overview table name `HTTP_IF_MATCH_NO_TAGS`.

## Code changes

Two readings changed, because an RFC or a principle decided differently from the implementation:

- Without Metadata, the HTTP adapter fails a `PATCH`, `PUT` or `DELETE` whose `If-Match` is not `*` with `412 PRECONDITION_FAILED` once the request is read: with no entity tags, a list is false (S48, RFC 9110 sections 13.1.1 and 13.2.2; D125). Before, the tag was ignored and the write happened.
- `derive` sent with a Collection other than `@schema` fails with `INVALID_INPUT` in every Protocol, `false` included (S63; D146). Before, HTTP reported `PARAM_IGNORED` and MCP failed. The core passes the Collection to `ExtensionParameter.check`, so the check runs at step 6, also for a `replaceByQuery` that matches nothing.

Versions: `@crud-api/core`, `@crud-api/http` and `@crud-api/conformance` 0.7.1, `@crud-api/schema` 0.2.2, not published. The vectors and unit tests follow, and the vectors that exercise the new rules cite them; one new vector covers `tasks/cancel` and `tasks/update` with an unknown task, two cover `If-Match` without Metadata on `DELETE` by query and on `GET`, one covers `derive: false` on another Collection.

## Learnings

- Most items were already answered by the implementation's notes; writing them only needed care to keep the text at the level of the protocol, not of the reference (the template limits of S86 are a `MAY` with an example, not the reference's numbers).
- Two places where the issue text and the code differed were written as the code does, after checking that the code is the safer reading: S95 (a lookup failure carries the original request's Correlation ID only when the state is known, so a foreign task leaks nothing) and S85 (an exclude list rejects a path it names, or whose ancestor or descendant it names).
- The precondition of S48 is evaluated by the HTTP adapter, before the engine, so errors the engine finds (an unknown Collection, authorization) do not prevail over the `412`; the rule says the condition is evaluated once the request is read, which is what RFC 9110 section 13.2.1 leaves to the server.

## Tests

- `bun run verify`: build, typecheck, Node 8304 tests, Bun 8304 tests, Deno 4185 tests (4527 steps), vectors and coverage checks.
- Conformance coverage: 343 rules, 337 with vectors, 5 not testable, 1 optional and unsupported, 0 deferred, 0 missing.
- Rules checked with a script: no duplicate codes, every rule has `code`, `requirement` and `text`, every `rule-ref` exists, and no backticked code in the specs names a rule that does not exist.

## Next steps

- The author's choices on S47, S84, S88, S96 (with the HTTP part of S90) and S97.
- Small vectors for behaviours covered only by unit tests (S77, S79, S80, S81, S85, S86, and `ACCESS_DENIED` in expansion, which needs an `authorize` option in the conformance kit).
