# 2026-12-11: fourth triage of the spec issues

## Summary

The author ruled on S105 to S112, the spec issues the PostgreSQL provider raised (Data sources with a fixed set of Fields and their own schema, `_meta` storage, native View formats, the Metadata hash, and vector assumptions). S105 to S111 are now text of the specs, with two new rules (346 in all, every one covered or classified); S112 is resolved in the vector format. Decisions D251 to D256.

## Specification changes

- **S105, Base `FIELDS_MISSING_AS_NULL` (new, MAY):** on a Data source whose Collections have a fixed set of Fields, a Field without a value may read as `null`, consistently for every Resource of the Collection; `exists`, Merge Patch removal, JSON Patch `remove` and strict schemas then see `null`. No capability declaration: Clients see it in the Resources and the schema (HATEOAS).
- **S106, Base `REPR_NATIVE_STORAGE`:** on a Data source with its own schema, a Field without a place or a value its place cannot hold exactly fails `UNSUPPORTED` before writing; a constraint of the Data source fails `INVALID_INPUT` naming the Resource; an existing Resource ID stays `CONFLICT`.
- **S107, Base `REPR_DOWNGRADE`:** the native type is the one at the value's position; the plain JSON form is stored only where any plain JSON value fits (a JSON column); the Notion example is corrected.
- **S108, Schema `SCHEMA_SOURCE_APPLY`:** removing a property removes its native field, values included (the Data source's behaviour, the user's responsibility); fields the API cannot read stay.
- **S109, Metadata `META_FIELD`:** `_meta` lives outside the Collection's schema, wherever the Data source allows; native members (creation, last edit) are mapped; without a place the extension is not offered. Notes under `META_FIELD` and Schema `SCHEMA_NO_META_FIELD`.
- **S110, Views `VIEW_QUERY_READ_ONLY` (new):** a native View query must not change data, and the Server refuses with `UNSUPPORTED`, when the View is written, what it cannot guarantee to be read-only; a note leaves cross-Collection reads to the Data source's access control. Determinism stays out of the specs.
- **S111, Metadata `META_DOC_HASH`:** the hash covers the Resource a read returns.

## Code changes

- `@crud-api/core` 0.10.0: optional `Provider.checkViewQuery(format, query)` (D252).
- `@crud-api/views` 0.4.0: calls it for native formats when a View is written (configuration Views included), on placeholder renderings with no section and with every section once.
- `@crud-api/mongodb` 0.3.0 and `@crud-api/postgres` 0.2.0: write-time refusal of writing stages (`$out`, `$merge`) and of writing or locking SQL, functions that change data or are not known to be read-only; execution keeps every check.
- `@crud-api/memory` 0.10.0: `schema.fixedFields` simulates tables (D253); the pipeline member `out` stands for a writing stage (D252).
- `@crud-api/conformance` 0.13.0: `options.provider.ownSchema: false` and `collections.<slug>.atomic: false` declare a case's assumptions (D255); 13 new vectors; the notebook runtime seeds versions without a marker Field (D254).
- Patch versions on core `^0.10.0`: `async` 0.2.3, `http` 0.8.3, `mcp` 0.7.3, `metadata` 0.1.8, `relationships` 0.1.6, `schema` 0.2.5 (D256). Nothing published.

## Decisions

- D251: how S105 to S109 and S111 were written (one new rule, amended rules, notes).
- D252: `checkViewQuery` and the write-time read-only check per provider.
- D253: the fixed-fields simulation of `@crud-api/memory`.
- D254: notebook seeding without a marker Field.
- D255: declared assumptions in vectors.
- D256: versions.

## Learnings

- A rule whose behaviour is a Data source's choice (null versus missing) can stay free of capability declarations: what a Client needs is visible in the Resources and the schema, which keeps the HATEOAS principle.
- A write-time check of a template must look at more than one rendering: a writing clause can hide in a section. Two renderings (no section, every section once) cover what a section adds without enumerating combinations.
- A vector assumption inferred from content (the PostgreSQL factory's heuristics) is fragile; declaring it in the vector makes the skip reason exact and lets every provider read the same intent.
- Background subagents died when the session's turn ended (Paseo): the three side branches were left as unverified WIP and finished sequentially in the session.

## Tests

- `bun install --frozen-lockfile && bun run verify`: build, typecheck, Node 8628 tests passed of 8784 (the others are the MongoDB and PostgreSQL tests, skipped without their URLs), Bun 8628 passed of 8784, Deno 4392 passed (4667 steps), vectors, notebooks (1797 checks, 0 failures) and coverage checks; exit 0.
- Coverage: 346 rules, 340 with vectors, 5 not testable, 1 optional and unsupported, 0 missing.
- PostgreSQL 18 (`scripts/test-db.sh postgres`): package tests 1239 passed, 0 failed; kit 888 passed, 0 failed, 225 skipped; notebooks 1794 checks, only the 14 expected outcomes.
- MongoDB 8 (`scripts/test-db.sh mongodb`, both topologies): package tests 1238 passed (standalone) and 1257 (replica set), 0 failed; kit standalone 970 passed and 143 skipped, replica set 979 passed and 134 skipped, 0 failed; notebooks 1797 checks, 0 failures, on both topologies.
- Memory notebooks: 1797 checks, 0 failures.

## Next steps

- PostgreSQL could raise `VIEW_QUERY_READ_ONLY` at execution too for the writing constructs it refuses there with `VIEW_QUERY`, and MongoDB for `$out` and `$merge`, so both paths cite the same rule.
- A memory simulation of removed columns (S108) and of constraint refusals (S106) would let vectors cover them without `failWrites`.
