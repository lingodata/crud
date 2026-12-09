# 2026-12-09: third triage of the spec issues

## Summary

The author approved the proposals of six open items of `docs/spec-issues.md`, all found while building `@crud-api/mongodb`: S98 to S103. Each proposal became text of the existing rules; no rule was added or renamed, so the specs keep 344 rules. S104 stays open (handled apart).

## Specification changes

- **S98, Base `REPR_DOWNGRADE`:** when neither a native type nor the plain JSON form holds a value exactly, the write fails with `UNSUPPORTED` before anything is written; a Provider never stores an approximation. The example names a `$bigint` above int64 in MongoDB.
- **S99, Relationships `REL_FIELD`:** a reference without a native form (or a form of it without one) is stored in a form of the Provider's own, made of native values, read back as the same reference and never confused with other stored values. That form is not the ECSON serialization `REPR_NATIVE_STORAGE` forbids. A tip gives MongoDB's DBRef and the `{ $rel }` document.
- **S100, Schema `SCHEMA_SOURCE_APPLY`:** making both changes in one operation of the Data source meets the rule; a write between the compatibility check (`SCHEMA_SOURCE_INCOMPATIBLE`) and the change does not make it fail, provided the Data source enforces the new schema on every later write. A note gives the MongoDB validator example and says that the Resource written in between stays stored.
- **S101, Views `VIEW_TEMPLATE_ENCODING`, `VIEW_TEMPLATE_OBJECT`, `VIEW_QUERY`:** the definition of a native format may exclude object queries (strings in it can be code, such as field paths); a View with an object query in such a format fails with `UNSUPPORTED` before the query runs. `query` is a string or an object: any other value, an array included, is `INVALID_INPUT`, as the implementation already did (D200). A note says that a pipeline, whose JSON form is an array, is written as a string template.
- **S102, Views `VIEW_QUERY_FORMAT`, `VIEW_QUERY`; HTTP `HTTP_ACCEPT_QUERY`:** a Server may support native formats for Views only. They are not Search Query formats: a Search Query in one fails as in an unsupported format, and they are listed neither in `Accept-Query` nor in the `Accept` field of a `415` to a `QUERY` request (RFC 9110 section 15.5.16 makes that field the list of formats the request could have used).
- **S103, Base `REPR_NATIVE_STORAGE`:** a write whose Resources exceed a limit of the Data source (size, depth, number of Fields) fails with `UNSUPPORTED` before anything is written. The Server's own depth limit is checked first and stays `INVALID_INPUT` (`REPR_DEPTH_LIMIT`).

## Code changes

- `@crud-api/memory` 0.9.0: the option `integers: "unbounded" | "int64"` (D218). With `int64`, a write with a `bigint` outside int64, native or downgraded, fails with `UNSUPPORTED` (rule `REPR_NATIVE_STORAGE`, `data.field`) in `prepare`, as `@crud-api/mongodb` does. It exists so that the S98 vector has a Data source that cannot hold some value exactly.
- `@crud-api/conformance` 0.11.0: `integers` is a member of `options.provider` only the factory can honour, as `failWrites`; the three new vectors are bundled (D219).
- `@crud-api/mongodb` (test factory only): `integers: "int64"` is honoured by doing nothing, `unbounded` is skipped (`SKIP_REASONS.integers`). The provider itself did not change: its behaviour already matched every amended rule (D192, D193, D199, D200, D203, D213).

## Decisions

- D218: the `integers` option of the memory simulation and its place in the kit.
- D219: versions (memory 0.9.0, conformance 0.11.0), not published.

## Learnings

- The S98 proposal asked for a vector, and the reference provider holds every integer exactly, so the vector needed a simulation option. Making it a factory-honoured member keeps the kit's rule "an unknown member is never ignored" and lets the MongoDB kit run the same cases instead of skipping them.
- The MongoDB provider attributes the S98 and S103 failures to `REPR_NATIVE_STORAGE`, so the vectors' `error.rule` is that rule, while their `rule` also cites `REPR_DOWNGRADE`, where the requirement is written.
- The S101 refusal is written in `VIEW_TEMPLATE_ENCODING`, the rule the MongoDB provider cites (D200), and `VIEW_TEMPLATE_OBJECT` points to it instead of saying "in any format".

## Tests

- `bun install --frozen-lockfile && bun run verify`: build, typecheck, Node 8510 tests passed of 8589 (the others are the MongoDB tests, skipped without `CRUD_MONGODB_URL`), Bun 8510 passed of 8589, Deno 4305 passed (4630 steps), vectors, notebooks (1797 checks, 0 failures) and coverage checks; exit 0.
- Conformance coverage: 344 rules, 338 with vectors, 5 not testable, 1 optional and unsupported, 0 deferred, 0 missing.
- The MongoDB kit on MongoDB 8.3.17 (`mongo:8` in Docker): 1100 cases, standalone 970 passed and 130 skipped, single-node replica set 979 passed and 121 skipped, 0 failed; the three new cases pass on both.
- Rules checked with a script: 344 unique codes, each with `code`, a valid `requirement` and `text`; every backticked rule code the changes introduced exists.

## Next steps

- S104 (filters whose exactness depends on the stored data), handled apart.
- A vector for S103 needs a simulated size or depth limit in `@crud-api/memory`; the MongoDB provider's own tests cover its limits.
