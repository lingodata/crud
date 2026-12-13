# 2026-12-13: provider cleanup

## Summary

Leftovers of the PostgreSQL plan and of the fourth triage, in `@crud-api/postgres`, `@crud-api/mongodb` and `@crud-api/memory`: one rule for Views that may change data, written or run; the memory simulation of tables gains dropped columns and constraints, with five vectors that PostgreSQL now runs for real; PostgreSQL's catalog drift inside a caller's transaction, its column and parameter limits, an option check, and a ruling on unknown `_meta` members. No spec text changed. Decisions D260 to D267.

## Code changes

- **Views (D260).** PostgreSQL and MongoDB cite `VIEW_QUERY_READ_ONLY` when a View that may change data runs, as when it is written (a View stored before the check failed with `VIEW_QUERY`). PostgreSQL runs the write-time walk first in `prepareView`: statements other than `SELECT` (also among several, or in `WITH`), `SELECT INTO`, locking clauses, functions that write or are not known to be read-only, operators and casts of other schemas; SQLSTATE `25006` (a write in the View's `READ ONLY` transaction) maps to the same rule. MongoDB refuses `$out` and `$merge` with it before the allow-list, in sub-pipelines too. Other refusals keep `VIEW_QUERY`.
- **Fixed-fields simulation (D261).** `@crud-api/memory`: under `schema.fixedFields`, a column `applySchema` removes is dropped with its values (S108); `schema.constraints` declares `notNull`, `unique` and `check` constraints per Collection, refused in `execute` before any write as `INVALID_INPUT` naming the Resource, rule `REPR_NATIVE_STORAGE` (S106); an existing ID stays `CONFLICT`. PostgreSQL and MongoDB cite the same rule for their constraint refusals, and MongoDB maps a duplicate on a unique index other than `_id`'s to that error instead of `INTERNAL`.
- **Vectors.** Four in `base/engine-fixed-fields.json` (NOT NULL, unique on a Merge Patch, check on a replace, an existing ID) and one in `schema/engine-fixed-fields.json` (a removed property drops its values). The PostgreSQL kit now provisions the declared tables and constraints (`NOT NULL`, `UNIQUE`, `CHECK (COALESCE(..., false))`) and runs the twelve base fixed-fields cases; the Schema ones stay skipped (`schema`). MongoDB skips the fifteen with their own reason, `fixedFields`.
- **PostgreSQL catalog drift (D262).** Inside `transaction(fn)`, besides the locked table's row description, a catalog row the snapshot sees whose `xmax` is a transaction committed since fails the write (NOT NULL, collation, generation, identity, primary key). Aborted changes, the transaction's own DDL, `GRANT`, `ANALYZE` and new indexes are not changes.
- **`_meta.x` (D263).** Checked against the Metadata spec and MongoDB: a member the extension does not define is missing in every PostgreSQL Resource (the composite type has no other member), so reading it as missing is exact and stays; MongoDB compares what is stored. Both tested against the evaluator.
- **Options and limits (D264 to D266).** PostgreSQL: `defaultLimit` above `maxLimit` is a `RangeError`; a schema past 1600 column numbers (dropped columns included) is `SCHEMA_INCOMPATIBLE` before any DDL; a `find` past 65 535 bound parameters (a long `in` list) is `UNSUPPORTED` in `prepare` instead of `INTERNAL`; a row always fits one statement, checked anyway.

## Versions

`@crud-api/memory` 0.11.0, `@crud-api/mongodb` 0.4.0, `@crud-api/postgres` 0.3.0, `@crud-api/conformance` 0.14.0; `bun.lock` set by hand (D267). Nothing published.

## Decisions

- D260: one rule, `VIEW_QUERY_READ_ONLY`, for a View that may change data, written or run.
- D261: dropped columns and constraints in the fixed-fields simulation; `REPR_NATIVE_STORAGE` on constraint refusals everywhere; PostgreSQL runs the fixed-table vectors.
- D262: PostgreSQL catalog drift inside a caller's transaction through committed `xmax` on the snapshot's catalog rows.
- D263: a filter on an unknown `_meta` member reads as missing, exactly.
- D264: `defaultLimit` at most `maxLimit`.
- D265: the 1600 columns of a table, `SCHEMA_INCOMPATIBLE` (not `UNSUPPORTED`, since `SCHEMA_SOURCE_INCOMPATIBLE` names this error).
- D266: the 65 535 bound parameters of a statement.
- D267: versions.

## Tests

`bun run verify` (Node, Bun, Deno, vectors, notebooks, coverage) green without a database URL. With the containers of `scripts/test-db.sh`: PostgreSQL package tests 1250 passed (kit 900 passed, 0 failed, 218 skipped; 888 and 225 before); MongoDB standalone 1245 passed (kit 970, 0, 148) and replica set 1264 passed (kit 979, 0, 139). Notebooks: PostgreSQL 1794 tests, the 14 cases of `EXPECTED_OUTCOMES.postgres` only, 0 unexpected failures or skips; MongoDB 1797 tests, 0 failures, on both topologies.
