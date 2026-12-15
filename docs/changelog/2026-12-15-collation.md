# 2026-12-15: text collations

## Summary

A schema can now declare how the text of a Field compares and sorts: `collation`, at the root of a `schema` (the default of every Field) or on a Field. Without it nothing changes: text compares as UnQuery's `exact`, code point by code point. The value is a UnQuery named collation (`exact`, `case-insensitive`, `case-accent-insensitive`, UnQuery 0.2.0) or a native name of the Data source (`postgres:<name>`, `mongodb:<locale>[/<strength>]`, `notion`). A provider honours a collation exactly or the schema write fails with `UNSUPPORTED`; nothing approximates. Design approved by the author on 2026-12-15; done on branch `spec/collation` in both repositories, together with UnQuery's side (its session summary of the same date), not pushed, not published.

## Decisions (D270 to D274)

1. **D270** The design: Schema 0.3.0 with four rules (`SCHEMA_COLLATION`, `SCHEMA_COLLATION_RESOLVE`, `SCHEMA_COLLATION_SOURCE`, `SCHEMA_COLLATION_DERIVE`); in the core, `Provider.acceptsCollation(name)`, the extension hook `collation` returning a `CollationResolver`, `find.collation` and `SortKey.collation`, and named collations in `compareResources` (a native one throws `UNSUPPORTED`); in `@crud-api/schema`, the keyword, `resolveCollation`, `checkCollations` on every schema write and the hook answered from the registered schema. Base 0.3.1, HTTP 0.3.1, MCP 0.3.1 and Views 0.2.1 change notes only.
2. **D271** MongoDB: native `mongodb:` collations only (no MongoDB collation compares as Unicode case folding: `en/2` makes full-width letters equal); one collation per query, the filter's when it compares text, and the sort keys' must agree; no in-memory sort under a native collation; the root collation is the default of the collection the schema creates, a Field must equal it; derivation states a non-simple default.
3. **D272** PostgreSQL: named collations as expressions over the stored text (`textKey`), native ones as the column's `COLLATE` written by `applySchema`; the name is checked in `pg_collation` (deterministic, visible) before any DDL; derivation states `postgres:<name>` except for code point collations and `default`.
4. **D273** `@crud-api/memory` honours the named collations and simulates a container collation (`schema.collation`); the conformance requirement `collationsIncluding` skips a case for a provider that does not accept a collation it needs.
5. **D274** Versions: `core` 0.12.0, `schema` 0.4.0, `memory` 0.12.0, `mongodb` 0.5.0, `postgres` 0.4.0, `conformance` 0.15.0, the others a patch version; `@unquery/core` ^0.3.0, `@unquery/mongodb` ^0.4.0, `@unquery/postgres` ^0.3.0.

## What changed

- Specs: Schema 0.3.0 (section 1.4.1 Collation, vocabulary table, Changes); notes in Base (`SEARCH_QUERY_UNQUERY`, `SORTING_SAME_TYPE`), HTTP and MCP (Schema sections), Views (Changes) with their patch versions.
- Vectors: `conformance/vectors/schema/engine-collation.json`, 19 cases (keyword, resolution in filters, `like` and sorts, Field over root, a condition's own `@collate`, refusal by the Data source, derivation).
- Packages: the core hooks and sorting, the Schema extension, memory, MongoDB (filter, find, own schema) and PostgreSQL (filter, sort, own schema DDL, catalog, derivation), with tests; READMEs of each, `docs/building-a-provider.md` section 4.7.1, the `crud-provider` skill checklist, `conformance/README.md` section 6.

## Verification

- `bun run verify` (vectors, notebooks check and memory run, coverage, then every package's build, tests and conformance): exit 0, 8713 tests passed, 0 failed, 167 skipped.
- MongoDB 8 (`scripts/test-db.sh mongodb`): package tests pass on a standalone server and on a replica set (1295 on the replica set), kit 977 passed, 0 failed, 160 skipped (standalone) and 986, 0, 151 (replica set); `notebooks:mongodb` (standalone) 1797 tests, 0 failures, 46 skipped.
- PostgreSQL 18 (`scripts/test-db.sh postgres`): 1277 package tests pass, kit 902 passed, 0 failed, 235 skipped; `notebooks:postgres` passes: 1794 tests, the 18 failures all in the 14 cases `EXPECTED_OUTCOMES` lists for postgres.
- UnQuery's MongoDB and PostgreSQL integration suites against the same servers: 7 of 7.
- `bun install --frozen-lockfile` fails until `@unquery/core` 0.3.0, `@unquery/mongodb` 0.4.0 and `@unquery/postgres` 0.3.0 are on npm: `bun.lock` has the new ranges, written by hand, and still resolves the published 0.2.0, 0.3.0 and 0.2.0. During the session `node_modules/@unquery/*` linked to the UnQuery worktree.

## Next steps

- Publish UnQuery first (`@unquery/core` 0.3.0, `@unquery/mongodb` 0.4.0, `@unquery/postgres` 0.3.0), then `bun install` here to resolve the lockfile, `bun install --frozen-lockfile && bun run verify`, and release the CRUD packages.
- A Notion provider would declare `notion` as its native collation (not built).
