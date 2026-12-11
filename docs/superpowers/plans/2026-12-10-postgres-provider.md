# `@crud-api/postgres` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Read `docs/building-a-provider.md` and `.claude/skills/crud-provider/SKILL.md` first.

**Execution notes (2026-12-10):** Tasks 0 to 15 are done (Task 0 on unquery's branch, `@unquery/postgres` 0.2.0 not published yet); Task 16 is split between the records (README, decisions, spec issues, changelog, this file) and the provider guide and skill, and Task 17 is the coordinator's. The author's rulings on the open questions are applied (Q1 (b), Q2 (a), Q3 (b), Q4). Where the code departs from this plan, the code is recorded: see `## \`@crud-api/postgres\` (2026-12-10)` in `docs/decisions.md` (D228 to D250, the main departures listed in `docs/changelog/2026-12-10-postgres.md`) and S105 to S112 in `docs/spec-issues.md`. Notably: no `views.relations` option (ruling Q3), provisioning DDL in the provider's testing harness (`testing.provision`), D248 to D250 added during execution.

**Goal:** the second real provider of the CRUD API, `@crud-api/postgres` 0.1.0, and its filter translator `@unquery/postgres` 0.2.0 (unquery repository): the whole provider contract of `@crud-api/core` on PostgreSQL 18 (Base, Metadata, Relationships, Schema with the Data source's own schema, Views with native SQL, Async, system Collections), storing every Resource in **real typed columns only**, exact or failing explicitly, passing the provider conformance kit and the HTTP notebooks.

**Architecture:** one package `packages/postgres` mirrors `@crud-api/memory` (the model of every contract detail) and `@crud-api/mongodb` (how a real Data source maps onto it), one concern per file. A Collection is a table of one PostgreSQL schema; a Field is a column of the same name; the table's catalog (columns, types, primary key) is the Collection's schema, owned by the user through the Schema extension (`SCHEMA_SOURCE_APPLY`) or plain DDL. The provider never adds a column for data and never coerces: a Field without a column, or a value its column cannot hold exactly, fails `UNSUPPORTED` in `prepare`. `prepare` stays pure: it works on a catalog snapshot loaded by the asynchronous `collection()` call that always precedes it; `execute` locks the table, checks that the catalog did not change since (fingerprint), and runs bound SQL. Filters go through `@unquery/postgres` (exact by construction: each column holds one model type). Sorting is native per column type when PostgreSQL's order equals `SORTING_SAME_TYPE`, otherwise in memory under a bound. Every `find` that reads more than once runs in one `REPEATABLE READ READ ONLY` transaction; write transactions are `REPEATABLE READ`; DDL (implicit creation, own schema, system tables) runs inside them. Native SQL Views (`application/sql`) are parsed by the real PostgreSQL parser (`libpg-query`), allow-listed, bound by position and run read-only with a timeout.

**Tech Stack:** TypeScript 7 (erasable syntax), Bun workspaces, `node:test` through `test-support/harness.ts` (`timedTest` for I/O), `pg` 8.23 (peer; the host passes a `Pool`), `libpg-query` 18.3 (WASM parser, PostgreSQL 18 grammar), `@ecson/core` 0.2.0, `@unquery/core` 0.2.0, `@unquery/postgres` 0.2.0 (sibling checkout through `scripts/link-local.sh` until published), Docker `postgres:18` through `scripts/test-db.sh`. Translator tests: `@electric-sql/pglite` 0.5.x (PostgreSQL 18, fast tests only) and a real server.

**Spec:** `docs/superpowers/specs/2026-11-30-crud-reference-implementation-design.md` (sections 6, 6.10, 7.4, 7.5, 10.4) and the rules quoted below. Base: `COLLECTION_CREATE_IMPLICIT`, `ID_KEY`, `ID_STRING`, `ID_COMP_KEY`, `ID_COMP_KEY_URLENCODED`, `REPR_NATIVE_STORAGE`, `REPR_DOWNGRADE`, `REPR_NO_CONVERSION`, `SORTING_NULLS`, `SORTING_TYPES`, `SORTING_SAME_TYPE`, `SORTING_ARRAY_PATH`, `WRITE_ATOMIC_TRANSACTIONAL`, `WRITE_ATOMIC_STRICT`. Schema: `SCHEMA_SOURCE_APPLY`, `SCHEMA_SOURCE_INCOMPATIBLE`, `SCHEMA_SOURCE_DELETE`, `SCHEMA_DB_TYPE_INFER`, `SCHEMA_DB_TYPE_CLIENT`, `SCHEMA_VALUE_NO_ESTYPE`, `SCHEMA_FORCED_STRICT`, `SCHEMA_NO_META_FIELD`, `SCHEMA_COLLECTION_CREATE`, `SCHEMA_NO_REVALIDATION`. Views: `VIEW_QUERY`, `VIEW_QUERY_FORMAT`, `VIEW_TEMPLATE_ENCODING`, `VIEW_TEMPLATE_OBJECT`, `VIEW_AGGREGATED`, `VIEW_COMBO_QUERY`, `VIEW_COMBO_SORT`. Relationships: `REL_FIELD`. Metadata: `META_FIELD`, events (`timestamp` `$date`). UnQuery (unquery `spec/sections/01-query-model.md`): `NULL_EQ`, `NULL_EXISTS`, `NULL_UNDEFINED_OPERAND`, `NULL_NE`, `NULL_RANGE`, `NO_COERCION`, `PROVIDER_EXACT_OR_FAIL`, `EQUALITY_NUMBERS`, `EQUALITY_DECIMAL`, `ORDER_STRINGS`, `LIKE_ESCAPE`, `REGEX_DIALECT`, `REGEX_FLAGS`, `SEC_BOUND_PARAMETERS`, `SEC_QUOTE_FIELDS`; unquery D53.

## Global Constraints

- Work in the worktrees `~/repos/lingodata/.worktrees/crud-postgres` (branch `feat/postgres` of crud) and `~/repos/lingodata/.worktrees/unquery-postgres` (branch `feat/postgres` of unquery). Never push, publish or tag; rebase both branches on their `main` before reporting.
- Binding author decisions (2026-12-10, not reopened): (1) the translator returns to the unquery repository from tag `translators-0.1.2`, first version 0.2.0 (0.1.0 to 0.1.2 are in unquery's `DENIED_VERSIONS`); (2) real columns only, no JSONB document mode; the CRUD API passes on what the Client sent and the Data source refuses what it cannot hold, never coercing, approximating or dropping; (3) native SQL Views in the first version, read-only and safe by construction; (4) filters exact by construction and refusals never depending on stored data.
- `prepare` is pure, synchronous, deterministic and does no I/O; it reads only the request, the options and the catalog snapshot of the Collection (D229). Every input-dependent failure and Warning happens there (`UNSUPPORTED`, `TYPE_DOWNGRADED`); `lateWarnings` stays false.
- No SQL text ever contains a value: every value is a bound parameter with an explicit cast (`$n::type`, `SEC_BOUND_PARAMETERS`); every identifier goes through `quoteIdentifier` (`SEC_QUOTE_FIELDS`). String comparisons and orderings always use `COLLATE "C"` (`ORDER_STRINGS`), whatever the column or database collation.
- Reads are exact: values are decoded from PostgreSQL's text output by the result's type OIDs (never the driver's default parsers, which lose precision: `JSON.parse` for `jsonb`, `parseFloat` for `numeric[]`, milliseconds for `timestamptz`); a stored value without an exact host form fails `UNSUPPORTED`, it is never rounded.
- Integration tests run only with `CRUD_POSTGRES_URL` set (`scripts/test-db.sh postgres up` prints it: `postgresql://postgres:crud@localhost:25432/crud`); without it they are skipped with the reason `CRUD_POSTGRES_URL not set`. Each test file uses its own PostgreSQL schemas named `crud_test_<random>` and drops them (`DROP SCHEMA ... CASCADE`).
- Code, comments, commits and docs in English. Small Conventional Commits (`feat(postgres): ...`, `test(postgres): ...`, `docs: ...`, the same scopes in both repositories), each ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Comment density and naming as `packages/memory/src/memory.ts`: rule codes in comments, `Decision:` comments, `Dnnn` references to `docs/decisions.md`.
- crud decisions go to `docs/decisions.md` under `## \`@crud-api/postgres\` (2026-12-10)`, numbered from **D228**; spec gaps to `docs/spec-issues.md` from **S105**. unquery decisions from **D54**, spec issues from **S39**.
- Spec questions this plan does not settle are listed in "Open questions"; the code follows the conservative interpretation written there until the author answers, and the matching `Snn` records it.

## Review Focus

1. **Silent coercions of PostgreSQL.** `varchar(n)` truncates over-long strings whose excess is spaces; `numeric(p,s)` rounds to `s` digits; `timestamptz(p)` with `p < 3` rounds milliseconds; `float4` rounds doubles; `int2`/`int4` assignment from `float8` rounds; an `ALTER COLUMN TYPE` made by another session between `prepare` and `execute` turns an exact bound value into an assignment cast. Each must fail `UNSUPPORTED` before writing (Task 3 `values.test.ts`, Task 4 "catalog changed" test).
2. **NULL versus missing.** A typed column cannot tell `{ a: null }` from `{}`. Under D231, SQL `NULL` is missing, `null` is storable only in `jsonb`; `exists`, `eq null`, `ne`, `eq undefined` must agree with `createMatcher` on every column kind (Task 0 `exact-types.test.ts`, Task 6 `filter.test.ts`).
3. **Native SQL Views cannot write, escape or see more than allowed.** Writing CTEs, `SELECT INTO`, `FOR UPDATE`, `set_config`, `pg_sleep`, `dblink`, advisory locks, `lo_*`, catalog relations, a second statement, a value inside a string literal, comment or dollar quote, a `$n` written by the author, `now()` not pinned: each refused with the right code; a slow View stops at `statement_timeout` (Task 12 `views.test.ts`).
4. **Sort order equals `compareResources`.** Text under the server's default `en_US.utf8` versus `"C"`, `NaN` first within numbers, `NULLS FIRST`/`LAST`, `-0` tied with `0`, `bytea` and `jsonb` keys falling back to memory (Task 7 `sort.test.ts`, mixed fixtures).
5. **`@schema` and DDL atomic.** A failing system write after `ALTER TABLE` rolls both back; a write racing `applySchema` waits on the table lock and then meets the new columns; `DROP COLUMN` and type changes never lose a stored value (Task 11 `schema.test.ts`).

## Open questions (author)

**Ruled on 2026-12-10** (relayed by the coordinator): Q1 option (b), SQL `NULL` reads as `null` and every Resource carries every column of its table; Q2 as suggested; Q3 (here question 4) option (b), Views may read other tables, access control is PostgreSQL's (GRANTs, row-level security), `42501` maps to `ACCESS_DENIED`; Q4 (here question 5) as suggested, `sortInMemoryLimit` is a resource limit; the kit change (question 3) approved by the coordinator. The decisions below follow the rulings; the original questions stay for the record.

1. **NULL versus missing in typed columns (S105; Client-visible).** Suggested: SQL `NULL` reads as a missing Field; `null` is storable only in a `jsonb` column (as JSON `null`; SQL `NULL` there is still missing); a `null` sent for a typed column fails `UNSUPPORTED` (rule REPR_NATIVE_STORAGE), and a schema whose property allows `null` with a non-`jsonb` `dbType` fails `SCHEMA_INCOMPATIBLE`. Merge Patch `null` (removal) maps naturally to `NULL`. Alternative rejected: reading `NULL` as `null` makes `{}` read back as `{ a: null }`, a result other providers never give.
2. **Error code for a Field without a column, or a value its column cannot hold (S106).** Suggested: `UNSUPPORTED`, rule REPR_NATIVE_STORAGE, `data.field`, in `prepare` (a limit of the Data source, decided from the request and the catalog, never from stored data). Constraint violations only PostgreSQL can check (`NOT NULL`, `CHECK`, foreign keys, unique indexes other than the key) are `INVALID_INPUT` with `data.id`, as MongoDB's validator refusals (D213); a duplicate key stays `CONFLICT`. Downgrade (`TYPE_DOWNGRADED`, REPR_DOWNGRADE) happens only inside `jsonb`, the one position without native ECSON types; a typed column never receives a plain JSON form of another type (S107).
3. **Conformance kit and notebooks for a typed Data source (D244, D245).** The kit's ~1 100 cases write arbitrary Fields into fresh Collections. Suggested: a kit change (conformance minor version) giving the factory the case (`createProvider(config, testCase)`) and a helper `caseResources(testCase)`; the PostgreSQL factory creates the tables and columns each case needs before it runs (the test harness plays the user's Schema API role), and returns `null` with a closed list of content reasons (a Field holding several types, a key inside an `_id` object, a nested value `jsonb` cannot hold natively). Notebooks start on tables created from a checked-in DDL fixture.
4. **Relations a native SQL View may read (D243).** The Server's `authorize` hook authorizes the View's Collection only. Suggested: by default a View reads only its own Collection's table (and its own CTEs); the host option `views.relations: "collections"` widens it to every data Collection of the schema (joins), never system tables or other schemas.
5. **In-memory sort bound versus "refusals never depend on stored data".** The guide (4.7, D195) refuses a sort above `sortInMemoryLimit` matched Resources, which depends on the number of stored matches. Suggested: keep D195's bound for keys PostgreSQL cannot order natively (`jsonb`, arrays, `bytea`), as a resource limit rather than an exactness refusal, and say so in the README; typed scalar columns never need it.

## Decisions taken by this plan

Recorded in `docs/decisions.md` under `## \`@crud-api/postgres\` (2026-12-10)` (Task 16); unquery's in its own file (Task 0).

- **D228 Package, driver and dependencies.** `@crud-api/postgres` 0.1.0 in the monorepo (D202 holds: public image, minutes of CI). The host passes a `pg.Pool` (owned by the caller, never ended by the provider); `pg ^8.23` is a peer dependency and a devDependency of the workspace (D217). Why `pg`: per-query type parsers (the provider asks for raw text and decodes by OID), an explicit client checkout for transactions, no native dependency, tested on Node 24, Bun 1.2 and Deno 2.7. Rejected: `postgres` 4 (released 2026-10-29, too recent to depend on), `Bun.sql` (Bun only, no custom parsers, `±Infinity` read as `NaN` on 1.2.19), PGlite (one connection, no `statement_timeout`, `C` default collation hides missing `COLLATE "C"`). `libpg-query` 18.3 is a dependency (Views only, D243), loaded once by the asynchronous `createPostgresProvider` so `prepare` can call `parseSync`. `@unquery/postgres ^0.2.0` is a dependency, published first (D226).
- **D229 Real columns and the catalog snapshot (REPR_NATIVE_STORAGE).** A Collection is a table (`relkind` `r` or `p`) of the configured PostgreSQL schema (`schema` option, default `public`), named as its Slug; a Field is a column named as the Field. `collection(slug)` loads the catalog (columns with type OID, typmod, collation and nullability; primary key; a fingerprint) into the provider's per-Collection cache; `prepare` uses that snapshot only. `execute` takes the table lock its statement needs first (`ROW EXCLUSIVE` for writes, `ACCESS SHARE` for reads) and compares the fingerprint; a change since `prepare` aborts with a plain `Error` (`INTERNAL`, as D197 for concurrent changes), never with a write through a stale cast. Tables of other tools are Collections too; their columns of unsupported types read only when projected out (D230).
- **D230 Value mapping (REPR_NATIVE_STORAGE, REPR_DOWNGRADE; S98, S103).** Each supported column type reads back as exactly one model type, and a value is written only into a column of its own model type; anything else is `UNSUPPORTED` (rule REPR_NATIVE_STORAGE, `data.field`):
  - string: `text`, `varchar`, `varchar(n)` (at most `n` code points, checked in `prepare`), `uuid` (only lowercase canonical hex, the form PostgreSQL returns); no U+0000, no lone surrogate (UTF-8 only; the database encoding is checked at creation). Columns with a nondeterministic collation, `char(n)`, `citext`, `name` are unsupported (they pad, fold or compare loosely).
  - number: `float8` (every number, `-0`, `NaN`, `±Infinity`), `float4` (when `Math.fround(v) === v`), `int2`, `int4` (integers in range).
  - bigint: `int8` (int64 range).
  - decimal (`$numberDecimal`, an `UnknownTag`): `numeric` and `numeric(p,s)`, only when the payload is already PostgreSQL's text form of the stored value (no exponent, scale kept, `s` digits exactly for `numeric(p,s)`, no `-0`; `NaN` and `±Infinity` allowed), so the read payload and the Metadata hash do not change.
  - boolean: `boolean`. `$bytes`: `bytea`. `$date`: `timestamptz(p)` with `p >= 3` (valid dates within PostgreSQL's range; reading microseconds that are not whole milliseconds, or `±infinity`, fails). `$plaindate`: `date`; `$plaindatetime`: `timestamp`; `$plaintime`: `time` (whole microseconds; `24:00:00` and infinities fail on read).
  - arrays: one-dimensional `T[]` of the types above, elements of the column's model type or `null` (an array element is a value, so `null` is kept); `undefined` elements fail. Reading a multidimensional array or a lower bound other than 1 fails.
  - `jsonb`: plain JSON trees (D233) and references (D234).
  - native tags: `$number`, `$bigint`, `$numberDecimal`, `$date`, `$bytes`, `$plaindate`, `$plaindatetime`, `$plaintime`, `$rel` (exported `POSTGRES_NATIVE_TAGS`). `$instant`, `$zoneddatetime`, `$plainyearmonth`, `$plainmonthday`, `$duration` (`interval` folds weeks into days), `$set`, `$map`, `$regexp`, `$oid`, `$undefined`, `$symbol` have no column type: only their plain JSON form inside `jsonb` (D233).
  - limits checked in `prepare` from PostgreSQL's documented values: identifiers at most 63 bytes (longer names are truncated silently by PostgreSQL), 1 600 columns, 1 GB per value, 65 535 bound parameters per statement (larger inserts are split inside one transaction).
- **D231 NULL reads as `null` (S105; author ruling Q1 (b)).** Every Resource read carries every column of its table (subject to projection), a SQL `NULL` as `null`; a `null` written to any column stores `NULL`, and so do a Field the Resource omits and a Merge Patch `null` (which removes the member: on a column, `NULL`). In `jsonb` both SQL `NULL` and JSON `null` read as `null` (top-level `null` is written as SQL `NULL`; `null` inside a tree stays JSON `null`). Filters use the translator's `nullAs: "null"`: a column always exists, so `exists true` is `TRUE` on a column, `exists false` is `FALSE`, `eq null` is `IS NULL` (plus `= 'null'` in `jsonb`); a Field without a column stays missing in every row (`unmapped: "missing"`). Consequences recorded as spec issues: a Resource written without a Field reads back with it as `null` (S105); `exists` and `NULL_EQ` treat a column as always present (S105); Merge Patch removal reads back as `null` (S105); the Metadata hash must cover the Resource as the provider stores and returns it, nulls included (S111); vectors expecting an absent Field (S105, kit comparison per D244). Isolated in `src/nulls.ts` with its own tests.
- **D232 Unstorable writes (S106; author ruling Q2 (a)).** `UNSUPPORTED` (rule REPR_NATIVE_STORAGE, `data.field`) in `prepare` for a Field without a column or a value its column cannot hold exactly; database constraint violations are `INVALID_INPUT`, with the SQLSTATE mapping in `src/errors.ts`: `23505` on the key `CONFLICT` (rule RES_CONFLICT, `data.id`); `23502`, `23514`, `23503`, `23505` on another index `INVALID_INPUT` (`data.id`, PostgreSQL's constraint name, never its message); `40001`/`40P01` a plain `Error` (D240); anything else rethrown (`INTERNAL`).
- **D233 `jsonb` columns.** A `jsonb` column holds a plain JSON tree exactly: strings (no U+0000, no lone surrogate), finite numbers other than `-0` (written as JavaScript's shortest text, so PostgreSQL's `numeric` order and equality are the doubles' own), booleans, `null`, arrays, objects. Member names starting with `$` are escaped with one more `$` (as D204), so `{ "$rel": ... }` (D234) cannot collide with data. A value of another type inside `jsonb` is stored in its plain JSON form with `TYPE_DOWNGRADED` (core `downgrade`) when that form reads back as the same plain value (a `bigint` within ±2^53, a valid `Date`), else `UNSUPPORTED` (`-0`, `NaN`, a larger `bigint`). Reads parse the text with a strict parser that refuses a number literal no double holds exactly and an unescaped `$` member other than D234's form. These invariants are what make the translator's `json` mapping exact (unquery D56).
- **D234 References (REL_FIELD; S99).** PostgreSQL has no reference type: a `$rel` is stored in a `jsonb` column (top level or nested) as `{ "$rel": <plain payload> }` (collection object with `id` or `ids`, URI, Link header, link object), the form of `@crud-api/mongodb`'s non-DBRef references (D193); `data` is never stored (REL_WRITE_REFERENCE). The translator receives the same mapping as its `nativeValue` hook.
- **D235 `_meta` in a managed composite type (META_FIELD; S109).** Users cannot declare `_meta` (SCHEMA_NO_META_FIELD), and `jsonb` cannot hold the event `timestamp` natively, so the provider owns two composite types in its schema, created idempotently at creation (option `setup`, default true): `crud_meta_event (name text, "timestamp" timestamptz(3), author text, reason text, comments text)` and `crud_meta (version float8, hash text, status text, events crud_meta_event[], ancestor jsonb, origin jsonb)`. Tables the provider creates get a nullable `_meta crud_meta` column (option `metaColumn`, default true); for other tables the README gives the `ALTER TABLE` line, and a `_meta` write without the column is `UNSUPPORTED` like any Field (D232). A `_meta` member outside this shape is `UNSUPPORTED`. The translator maps `_meta.version`, `_meta.hash`, `_meta.status` as composite field expressions; filters below `_meta.events` are `UNSUPPORTED`.
- **D236 Resource IDs and keys (ID_KEY, ID_COMP_KEY).** The key is the table's primary key: one column `_id` gives `{ kind: "id" }` (a `text` column; implicit and system tables use `_id text COLLATE "C" PRIMARY KEY`); one or more other columns give a top-level composite key in primary-key order (ID_COMP_KEY, no `_id`). Keys inside an `_id` object are `UNSUPPORTED` (rule ID_COMP_KEY): PostgreSQL keys are columns. A table without a primary key is `UNSUPPORTED` on every operation (the message says why), never silently keyed. Key columns follow D230 (typed key members compare exactly; no twins, unlike D205, since a column has one type). `generator: "core"` only.
- **D237 Collections.** `listCollections`: the schema's tables, leaving out system tables (names with `@`) and nothing else. `createCollection` (explicit, used by `SCHEMA_COLLECTION_CREATE`) and implicit creation create `_id text COLLATE "C" PRIMARY KEY` plus `_meta` and nothing else, under `pg_advisory_xact_lock` on the name, inside the transaction when one is open (`ProviderTx.createCollection`, so a failed `create` creates nothing, D51). `implicitCollections` defaults to **false** (the Base note: relational Data sources cannot create Collections on first insert); with `true`, the first `create` succeeds only for Resources holding no Field but `_id`, which is what the rule's "with `_id` as its key" allows without inventing columns. `dropEmptyCollection` locks the table `ACCESS EXCLUSIVE`, checks emptiness and drops it in one transaction (exact, unlike MongoDB's D197).
- **D238 Exact sorting (SORTING_TYPES, SORTING_SAME_TYPE).** A typed column has one type, so ranks never mix. Native `ORDER BY` for `text`/`varchar`/`uuid` (`COLLATE "C"`: UTF-8 byte order is code point order), numbers and decimals (`NaN` first within the type through a leading `(c = 'NaN') DESC` key, `-0` tied with `0`), `int8`, `boolean`, `timestamptz`, `date`, `timestamp`, `time`; missing first ascending and last descending (`NULLS FIRST`/`LAST`). `bytea` (ordered by canonical serialization, not bytes), arrays (PostgreSQL puts `NULL` elements last), `jsonb` paths and `_meta.events` sort in memory with `compareResources` up to `sortInMemoryLimit` (default 10 000), else `UNSUPPORTED` (D195; author ruling Q4: a resource limit on volume, like a timeout, not a refusal depending on stored content). `SORT_ARRAY_PATH` comes from one aggregate over the matched rows (`bool_or` of "the prefix is an array") in the same snapshot.
- **D239 Cursors and snapshot reads (D196, D210).** Cursors are memory's opaque base64url offset. A `find` that needs the Matched Count, an in-memory sort or `SORT_ARRAY_PATH` runs `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`, so every read sees one snapshot; a plain page reads once (`LIMIT n + 1` for `nextCursor`).
- **D240 Transactions (WRITE_ATOMIC_TRANSACTIONAL; D197).** `transactions: true` always (option `false` honoured for the kit). `transaction(fn)` checks out one client, `BEGIN ISOLATION LEVEL REPEATABLE READ`, runs `fn` once, commits; a serialization failure or deadlock rolls back and surfaces a plain `Error` (`INTERNAL`), as D197 and memory's D179; DDL of the transaction (implicit creation, `applySchema`, system tables) commits or rolls back with it. `conditionalWrite: false` (the core's read-compare-write inside the transaction is exact under `REPEATABLE READ`, which refuses the lost update).
- **D241 System Collections (D6, D198).** `@schema`, `@operations` and `<slug>/@views` are tables of the same name in the same schema (names checked against the 63-byte limit), created on first write under the advisory lock, read as empty before; their columns are fixed by the provider from each extension's stored shape: `@schema` (`_id`, `validation text`, `schema jsonb`, `_meta`), `<slug>/@views` (`_id`, `description text`, `query jsonb`, `"queryFormat" text`, `sort jsonb`, `fields jsonb`, `params jsonb`, `schema jsonb`, `_meta`), `@operations` (`OperationDocument` of `packages/async/src/store.ts`: dates and `pollInterval` as `float8`, `progress` and `context` `jsonb`, `meta` and `output` `text`). A member outside these columns is `UNSUPPORTED` like any Field, so a shape change in an extension fails loudly. The JSON trees (`schema`, `query`, `params`) are plain, so `jsonb` holds them exactly.
- **D242 Own schema (SCHEMA_SOURCE_APPLY; S100, S108).** Every table has its own schema (`ownSchema` true for data Collections). `dbType` vocabulary: PostgreSQL type names of D230 as written in DDL (`text`, `varchar(n)`, `uuid`, `float8`/`double precision`, `float4`/`real`, `int2`/`smallint`, `int4`/`integer`, `int8`/`bigint`, `numeric[(p[,s])]`, `boolean`, `bytea`, `timestamptz[(p)]`, `date`, `timestamp[(p)]`, `time[(p)]`, `jsonb`, and `T[]`), parsed purely; anything else, or one contradicting the Field's `type`/`estype`, is not accepted (SCHEMA_INCOMPATIBLE). Inference: `estype` date and `string`+`date-time` give `timestamptz(3)`, `bigint` gives `int8`, `plaindate`/`plaindatetime`/`plaintime` give `date`/`timestamp`/`time`, decimal gives `numeric`, `string` gives `text`, `number` and `integer` give `float8` (every JavaScript number; `int8` would read back as `bigint`), `boolean` gives `boolean`, `rel`, `object` and untyped give `jsonb`, an array of an inferable scalar gives `T[]`, other arrays `jsonb`; the inferred value is stored and returned (SCHEMA_DB_TYPE_INFER), so nothing is chosen silently. `required` maps to `NOT NULL`. `applySchema` (inside the transaction D148 requires, the `@schema` row written in the same transaction) locks the table `ACCESS EXCLUSIVE`, reads the catalog and applies the difference: `ADD COLUMN`; `SET`/`DROP NOT NULL` (`SET` fails `SCHEMA_INCOMPATIBLE` with `data.id` when a row has `NULL`); a type change only when the column holds no value or the change is an exact widening (`int2`→`int4`, `float4`→`float8`, `varchar(n)`→`varchar(m>n)`/`text`, `numeric(p,s)`→`numeric`); a property removed drops its column only when the column holds no value (S108; superseded by the author's ruling of 2026-12-11: the column is dropped with its values, see D242 in `docs/decisions.md`). Nothing is checked outside the lock, so MongoDB's documented race (D199) does not exist here. `deriveSchema` reads the catalog. `SCHEMA_SOURCE_DELETE`: deleting is `UNSUPPORTED`. DDL used, all transactional in PostgreSQL: `CREATE TABLE`, `ALTER TABLE ... ADD/DROP COLUMN, ALTER COLUMN TYPE, SET/DROP NOT NULL`, `DROP TABLE`, `LOCK TABLE`, `CREATE TYPE`; never `CREATE INDEX CONCURRENTLY`, `VACUUM` or `CREATE DATABASE`.
- **D243 Native SQL View format (VIEW_QUERY, VIEW_TEMPLATE_ENCODING, VIEW_AGGREGATED; open question 4).** `viewFormats: ["application/sql"]` (RFC 6922), a View-only format (D203); object queries fail `UNSUPPORTED` (a native format may exclude them, VIEW_TEMPLATE_ENCODING; S101). `prepare`: render the text template with one placeholder `$k` per value segment, parse with `libpg-query` (`parseSync`), and accept only: exactly one statement; a `SelectStmt` (set operations and `VALUES` included) without `intoClause` or `lockingClause`, whose CTEs are `SelectStmt`s; `RangeVar`s naming any table or view PostgreSQL resolves, joins included (author ruling Q3 (b): access control is PostgreSQL's, through the View role's GRANTs and row-level security; a refusal, SQLSTATE `42501`, is `ACCESS_DENIED`), qualified with the configured schema when unqualified; system tables (`@...`) are still refused statically, since the Server's own extensions own them; functions, `FROM` functions, operators and cast target types from closed allow-lists of `pg_catalog` built-ins (aggregates, window functions, string, math, date and `jsonb` functions that are immutable or stable; widened by `views.functions`), so `random`, `clock_timestamp`, `set_config`, `pg_sleep`, `pg_advisory_*`, `lo_*`, `pg_read_file`, `dblink`, `nextval` and `TABLESAMPLE` are refused; `ParamRef` nodes exactly `$1..$k`, one each, so a value inside a string literal, comment, dollar quote or identifier, or a `$n` written by the author, fails `INVALID_INPUT` (rule VIEW_TEMPLATE_ENCODING); `now()`, `current_timestamp`, `current_date`, `localtimestamp` are replaced, at the parser's reported locations, by one bound `$k::timestamptz` per `find` (as D211), relation names are qualified with the schema the same way, and the spliced text is parsed and checked again. Values bind by model type (`text`, `float8`, `int8`, `numeric`, `boolean`, `timestamptz`, `date`, `timestamp`, `time`, `bytea`, arrays of one type as `T[]`; objects and mixed arrays fail `INVALID_INPUT`). `execute`: inside the `find`'s `REPEATABLE READ READ ONLY` transaction, `SET LOCAL search_path = pg_catalog`, `SET LOCAL statement_timeout` (option `views.timeoutMs`, default 5 000), then `SELECT * FROM (<view>) AS v LIMIT 0` validates the View on the server (a server error is `INVALID_INPUT`, rule VIEW_QUERY, as D212) and describes its columns; duplicate or `$`-prefixed column names fail `INVALID_INPUT`; the Client's filter and sort are then translated against those column types and applied around the subquery (`nativeCombination: { filter: true, sort: true }`), items returned as rows (VIEW_AGGREGATED). Host side: `views.pool`, a `pg.Pool` whose role has `SELECT` only on what the host wants exposed (one role per connection, not per API user; the Server's `authorize` still checks the View's Collection per user); creation fails when that role is a superuser or bypasses row-level security, unless `views.allowSuperuser` (tests). Residual risks (README): CPU and memory inside the timeout (`work_mem`, temporary files); joins read every row the View role may read, past the Server's per-Collection `authorize` (the host's GRANTs decide); parser (PostgreSQL 18 grammar) and server (18 or 19) may disagree, which fails safe as a refusal; allow-listed functions depending on session settings (`to_char` and `lc_time`) are deterministic within one `find` only.
- **D244 Kit provisioning for typed Data sources (D214; open question 3).** `@crud-api/conformance` (minor): `createProvider(config, testCase)` receives the case, and `caseResources(testCase)` returns every Resource the case seeds, writes or expects per Collection (fixtures, input bodies, JSON Patch values with their paths, expected state). `packages/postgres/test/kit-config.ts` creates each table with a column per top-level Field whose type is the one D230 picks for every stored form of its values (after the case's `nativeTypes` downgrade; `jsonb` for objects, references, `null`-holding Fields and mixed arrays) and the case's key, then the provider; it returns `null` for content it cannot honour with a reason from `SKIP_REASONS`. Memory runs unchanged (it ignores the second argument).
- **D245 Notebooks provisioning.** `packages/postgres/test/notebooks.sql` creates the tables and columns the notebooks write, in the fresh schema `notebooks-provider.ts` creates; implicit creation off. A Collection a notebook creates on purpose is listed in the notebook runner's expected outcomes for PostgreSQL with its reason.
- **D246 Test database and CI (D227).** `scripts/test-db.sh postgres up` starts `postgres:18` as `crud-test-postgres-standalone` on host port 25432 with `CRUD_POSTGRES_URL=postgresql://postgres:crud@localhost:25432/crud`; `ready` waits for `pg_isready` and creates, once, the login role `crud_views` (no superuser, no `BYPASSRLS`) used by the View tests. `.github/workflows/postgres.yml` mirrors `mongodb.yml`: one job (one topology), Node, Bun and Deno, both notebook runs, 30 minutes, path-filtered. `postgres:18` because the parser's grammar is 18; PostgreSQL 19 (released 2026-11-19) is a later topology once `libpg-query` ships it.
- **D247 Versions.** `@crud-api/postgres` 0.1.0 (new); `@crud-api/conformance` minor (D244); no core change (the `TestHarness` and `Provider` types are unchanged). `@unquery/postgres` 0.2.0 published before the provider; `bun.lock` resolved and checked with `--frozen-lockfile`. Whether `@crud-api/postgres` was ever published cannot be read from npm (a 404 either way): the coordinator checks before the first publication and adds burned versions to `DENIED_VERSIONS`.

### unquery decisions (Task 0, `docs/decisions.md` of unquery)

- **D54 `@unquery/postgres` returns (overrides D48 for PostgreSQL; Notion stays out).** As D50 for MongoDB: the CRUD provider depends on it from npm and owns the connection; restored from `translators-0.1.2`, `packages/postgres` with its vectors and the `translatePostgres` runner operation.
- **D55 Column mappings only.** The document column mode (`documentColumn`, default `"doc"`) is removed: every path resolves through `fields` (longest prefix), and `json` columns cover subtrees. New: `ColumnType` `bytes`; `nullAs: "missing" | "null"` per mapping (`"missing"`: `NULL` is a missing Field, so `exists` is `IS NOT NULL`; `"null"`: the 0.1 behaviour, a column always exists); `column` may be a composite field expression (`["_meta", "version"]` gives `("_meta")."version"`); `unmapped: "missing" | "fail"` (a path no mapping covers is missing in every row, evaluated with the evaluator at translation time, or fails `PROVIDER_EXACT_OR_FAIL`); `ecson` and `nativeValue` options as `@unquery/mongodb` (D51). `@ecson/core ^0.2.0`.
- **D56 Exactness by construction on PostgreSQL (D53; NO_COERCION, PROVIDER_EXACT_OR_FAIL).** A typed column holds one model type, so a comparison whose operand has another type is `FALSE` (and its complement `TRUE`), never a refusal and never a cast; numbers bind as `float8` text (shortest form, `-0`, `NaN`, `±Infinity`), `bigint` as `int8`, decimals as `numeric`; ranges exclude `NaN`; strings compare `COLLATE "C"`; `like` and `regex` apply to `string` columns only; `ne`, `nin` and `nor` are built from the exact positive forms with `COALESCE(..., false)` (two-valued logic). Inside a `json` column the translation relies on the storage invariant the caller states (D233 of crud): only plain JSON values, `$` names escaped by the caller's `escapeName`, references in the caller's `nativeValue` form; so a `bigint`, decimal, date or Temporal operand matches no stored value there, and a number operand meets `jsonb_typeof = 'number'` values only. The old `{"$number": ...}` and `{"$undefined": true}` handling goes (never stored). Regex flags: `i` (`~*`), `d` and `g` ignored, `m`, `s`, `u`, `v`, `y` fail REGEX_UNSUPPORTED_FAIL; PostgreSQL's ARE dialect applies (REGEX_DIALECT).
- **D57 Tests.** `exact-types.test.ts` (as `@unquery/mongodb`'s): a mixed dataset over every column kind (typed scalars with `NULL`, arrays with `null` elements, `json` trees, composite fields), hand-written filters plus a seeded sweep with negations, each compared with `evaluate`, none refused; on PGlite 0.5.x (PostgreSQL 18) in the default run and on a real server with `UNQUERY_POSTGRES_URL` (`UNQUERY_POSTGRES_REQUIRED=1` in CI). The differential suite of 0.1 is kept for the `evaluate.json` vectors.
- **D58 Release and CI.** `@unquery/postgres` 0.2.0 (0.1.x stay denied, D52); `.github/workflows/postgres.yml` like `mongodb.yml` (service `postgres:18`, path filter `packages/postgres/**`, `packages/core/**`, `spec/**`, `conformance/**`, manifests, the workflow); `pg ^8.23` and `@electric-sql/pglite ~0.5` root devDependencies.

## File Structure

```
unquery: packages/postgres/
  package.json, tsconfig.json, tsconfig.build.json, LICENSE, README.md
  src/index.ts            exports: toPostgresWhere, supportedOperators, quoteIdentifier, conformance, types
  src/translate.ts        Filter -> { text, params } (D55, D56)
  src/columns.ts          typed and array columns, composite field expressions
  src/json.ts             json columns (renamed from jsonb.ts; document mode removed)
  src/sql-builder.ts      quoteIdentifier, ParamList ($n::cast)
  test/translate.test.ts, test/exact-types.test.ts, test/differential.ts, test/pglite.test.ts, test/integration.test.ts
unquery: conformance/vectors/postgres/*.json, conformance/runner/operations.ts (translatePostgres)
unquery: .github/workflows/postgres.yml, docs/decisions.md (D54-D58), docs/spec-issues.md (S39), CHANGELOG.md, docs/changelog/

crud: packages/postgres/
  package.json, tsconfig.json, tsconfig.build.json, LICENSE, README.md
  src/index.ts            public exports
  src/conformance.ts      conformance declaration (as memory's)
  src/options.ts          PostgresProviderOptions, defaults, validation, capabilities
  src/sql.ts              quoteIdentifier re-export, statement helpers, parameter batching (65 535)
  src/catalog.ts          table catalog loading, fingerprint, lock-and-check (D229)
  src/types.ts            column type <-> model type table, dbType parser (D230, D242)
  src/values.ts           host -> bound text per column type, per-value checks, limits (D230)
  src/decode.ts           PostgreSQL text output -> host values by OID; array literal parser; strict JSON parser (D230, D233)
  src/json.ts             jsonb trees: $ escaping, downgrade, references (D233, D234)
  src/meta.ts             crud_meta composite types, setup, _meta encode/decode (D235)
  src/keys.ts             primary key -> KeySpec, ID lookups (D236)
  src/names.ts            system names, table names, 63-byte checks (D237, D241)
  src/collections.ts      collection/listCollections/createCollection/dropEmptyCollection (D237)
  src/errors.ts           SQLSTATE -> CrudError (D232, D240)
  src/filter.ts           UnQuery Filter -> WHERE through @unquery/postgres (D56)
  src/sort.ts             native ORDER BY vs in-memory plan, SORT_ARRAY_PATH aggregate (D238)
  src/find.ts             find / findByIds: projection push-down, page, cursor, count, snapshot (D239)
  src/write.ts            insert / replace / remove statements
  src/transaction.ts      transaction(fn), ProviderTx, REPEATABLE READ (D240)
  src/system.ts           system tables DDL and creation (D241)
  src/schema.ts           ProviderSchemaHooks, applySchema DDL diff, deriveSchema (D242)
  src/views.ts            application/sql: render, parse, allow-lists, splice, describe (D243)
  src/testing.ts          seed / snapshot / inspectNative / provision (D244)
  src/provider.ts         createPostgresProvider: prepare/execute assembly
  test/support.ts         postgresUrl(), freshSchema(), dropSchemas(), viewsUrl()
  test/*.test.ts          unit tests (no server) and integration tests (CRUD_POSTGRES_URL)
  test/kit-config.ts      options.provider + case -> provider | null, SKIP_REASONS (D244)
  test/conformance.test.ts
  test/notebooks-provider.ts, test/notebooks.sql (D245)
crud: packages/conformance/src/kit.ts, engine.ts (case-aware factory, caseResources; D244)
crud: scripts/test-db.sh, scripts/notebooks-server.ts, scripts/run-notebooks.ts, scripts/http-notebooks.test.ts
crud: package.json (build list, notebooks:postgres), tsconfig.json (paths), README.md, .github/workflows/postgres.yml
```

---

### Task 0: `@unquery/postgres` 0.2.0 (unquery repository; blocks Task 6)

**Files:** `packages/postgres/**` restored with `git -C ~/repos/lingodata/.worktrees/unquery-postgres checkout translators-0.1.2 -- packages/postgres conformance/vectors/postgres`, then edited; `conformance/runner/operations.ts`; root `package.json` (devDependencies `pg`, `@electric-sql/pglite`); `scripts/release.ts` (nothing: the deny list already holds 0.1.x); `.github/workflows/postgres.yml`; docs.

**Interfaces:**

```ts
export type ColumnType = "string" | "number" | "bigint" | "decimal" | "boolean" | "bytes"
  | "date" | "instant" | "plaindate" | "plaindatetime" | "plaintime" | "json";
export interface FieldMapping {
  readonly column: string | readonly string[];   // composite field expression when an array
  readonly type: ColumnType;
  readonly array?: boolean;                      // PostgreSQL T[]; not with json
  readonly nullAs?: "missing" | "null";          // default "null" (0.1 behaviour)
}
export interface PostgresOptions {
  readonly fields: Readonly<Record<string, FieldMapping>>;   // dot paths, longest prefix wins
  readonly unmapped?: "missing" | "fail";                    // default "fail"
  readonly tableAlias?: string;
  readonly firstParam?: number;
  readonly ecson?: Codec;
  readonly nativeValue?: (ctx: NativeContext) => unknown;    // json operands (references)
  readonly escapeName?: (name: string) => string;            // json member names
}
export function toPostgresWhere(filter: Filter, options: PostgresOptions): { text: string; params: unknown[] };
```

- [x] **Step 1:** restore the files; port imports to `@unquery/core` 0.2.0 (`assertBuiltinDepth`, `assertSupported`, `checkCondition(c, codec)`, `forEachCondition`, `parsePath`, `typeOf`, `UnQueryError`) and `@ecson/core ^0.2.0`; delete the document column mode (D55); run the old `translate.test.ts` reduced to column cases: PASS.
- [x] **Step 2: failing tests** for D55/D56 in `translate.test.ts`: `nullAs: "missing"` gives `exists` → `"f" IS NOT NULL`; number operand on a `bigint` column → `FALSE`, `ne` → `TRUE`; `bytes` equality; composite field `("_meta")."version"`; `unmapped: "missing"` folds `eq null` to `TRUE` and `exists` to `FALSE`; `json` path with a `bigint` operand → `FALSE` without `NO_COERCION`; regex `y` flag → REGEX_UNSUPPORTED_FAIL.
- [x] **Step 3: `exact-types.test.ts`** (D57) on PGlite: dataset and sweep; expected FAIL until Step 4.
- [x] **Step 4:** implement; `bun run verify` of unquery green; integration on `postgres:18` (`docker run` or a service container) green on Node and Bun.
- [x] **Step 5:** vectors `conformance/vectors/postgres` updated to the 0.2 shapes; README (storage contract the caller must keep: D233-like invariant for `json`, `nullAs`); D54-D58, S39 (UnQuery's SQL provider note says `exists false` "matches nothing" on a column; with `nullAs: "missing"` it is `IS NULL`; proposal: make the note conditional on the storage convention), changelog, `CHANGELOG.md`.
- [x] **Step 6:** commits `feat(postgres): ...` in unquery; report to the coordinator for publication (0.2.0). Until published, the crud side links it with `scripts/link-local.sh` (`UNQUERY_DIR`, `ECSON_DIR`, `ESTYPE_DIR` together; guide 5.9).

### Task 1: Case-aware kit factory (D244)

**Files:** Modify `packages/conformance/src/kit.ts`, `packages/conformance/src/engine.ts`, `packages/conformance/src/index.ts`, `packages/conformance/package.json` (minor); Test `packages/conformance/test/kit.test.ts`.

**Interfaces:** `createProvider(config: ProviderConfig, testCase: VectorCase): Provider | null | Promise<...>` (the second argument optional for existing factories); `caseResources(testCase: VectorCase): ReadonlyMap<string, readonly Resource[]>` (fixtures, `input` Resources of `create`/`replace`/`patch` Merge bodies, JSON Patch `add`/`replace` values placed at their paths on the target Resource, `expect.state`), decoded with the case's codec.

- [x] **Step 1: failing test:** a factory recording its second argument gets every engine case; `caseResources` of a `create` case holds the body, of a JSON Patch case the patched Resource; memory's run keeps the same counts.
- [x] **Step 2:** implement; `bun run test:node -- packages/conformance`: PASS.
- [x] **Step 3:** commit `feat(conformance): give provider factories the case (D244)`.

### Task 2: Scaffold and test database

**Files:** Create `packages/postgres/{package.json,tsconfig.json,tsconfig.build.json,LICENSE,README.md}`, `src/index.ts`, `src/conformance.ts`, `test/support.ts`, `test/smoke.test.ts`; Modify `scripts/test-db.sh`, root `package.json` (`build` list, devDependency `pg`), `tsconfig.json` (`paths`), `README.md` (package list).

- [x] **Step 1:** `test-db.sh` branch `postgres)` (guide section 6 sketch with the names of D246; `ready`: `wait_for in_container pg_isready -U postgres -d crud`, then `psql` creating `crud_views` only when `pg_roles` lacks it); usage text and header list. Check: `scripts/test-db.sh postgres up` twice (idempotent), `url`, `down`.
- [x] **Step 2: failing smoke test:** `conformance` declaration frozen; with the URL, `SELECT 1` through a `pg.Pool` and `server_encoding = 'UTF8'`.
- [x] **Step 3:** files from memory's (ESM only, `engines.node >= 24`, `sideEffects: false`, `@crud-api/source` condition); peers `pg`, `@ecson/core`; `bun install`; `bun run build && bun run typecheck`; smoke PASS.
- [x] **Step 4:** commit `feat(postgres): package scaffold and test database`.

### Task 3: Value mapping (D230, D233, D234)

**Files:** Create `src/types.ts`, `src/values.ts`, `src/decode.ts`, `src/json.ts`, `test/values.test.ts` (pure), `test/values-roundtrip.test.ts` (integration).

**Interfaces:** `columnKind(typeOid, typmod, collationDeterministic): ColumnKind | Unsupported` (`{ model, sqlType, array, precision }`); `encodeValue(value, kind, path, codec): { text: string | null; warnings }` (throws `CrudError("UNSUPPORTED", ..., { rule: "REPR_NATIVE_STORAGE", data: { field } })`); `decodeValue(text, oid, typmod): unknown` (throws `UNSUPPORTED` on a value without host form); `encodeJson(tree, path, native, codec)` / `decodeJson(text)`; `POSTGRES_NATIVE_TAGS`.

- [x] **Step 1: failing tests** (pure): each line of D230 per value, not per type: `"ab  "` into `varchar(3)` fails (PostgreSQL would truncate); `1.005` decimal into `numeric(10,2)` fails, `"1.50"` passes; `"1E+3"` decimal fails; `Math.fround`-inexact number into `float4` fails; `1.5` into `int4` fails; `2n**63n` fails; `Date` at `275760-09-13` passes the JavaScript range check but fails PostgreSQL's; invalid `Date` fails; `"A0EEBC99-..."` into `uuid` fails; `"\u0000"` and `"\uD800"` fail; `null` into `text` stores `NULL` and reads back as `null` (D231); `-0` and `NaN` inside `jsonb` fail, a `Date` inside `jsonb` downgrades with one Warning, `{ "$x": 1 }` is stored as `{ "$$x": 1 }`; a `Rel` stores `{ "$rel": ... }`; a 64-byte Field name fails.
- [x] **Step 2: decoder tests** (pure): `timestamptz` text with `.123456` fails, `.123000` reads; `float8` `-0`, `NaN`, `Infinity`; `int8` max; array literals with quotes, escapes and `NULL`; `[0:1]={1,2}` fails; strict JSON parser refuses `1e400` and `0.1000000000000000000001`.
- [x] **Step 3:** implement; PASS.
- [x] **Step 4: integration round trip:** a table with one column per kind; insert through `encodeValue`, read through `decodeValue`; equal to the input; `pg_typeof` matches.
- [x] **Step 5:** commit `feat(postgres): exact value mapping`.

### Task 4: Catalog, Collections, keys, writes and reads by ID (D229, D232, D236, D237)

**Files:** Create `src/options.ts`, `src/catalog.ts`, `src/keys.ts`, `src/names.ts`, `src/collections.ts`, `src/errors.ts`, `src/sql.ts`, `src/write.ts`, `src/provider.ts`, `test/provider.test.ts`; Modify `src/index.ts`.

**Interfaces:**

```ts
export interface PostgresProviderOptions {
  readonly pool: Pool;                         // owned by the caller
  readonly schema?: string;                    // default "public"
  readonly name?: string;                      // default "postgres"
  readonly transactions?: boolean;             // default true (D240)
  readonly count?: boolean; readonly offset?: boolean; readonly cursor?: boolean;
  readonly maxLimit?: number; readonly defaultLimit?: number;
  readonly clientIds?: boolean;                // default true
  readonly idKinds?: readonly IdKind[];
  readonly nativeTypes?: Iterable<string>;     // subset of POSTGRES_NATIVE_TAGS
  readonly implicitCollections?: boolean;      // default false (D237)
  readonly systemCollections?: boolean;        // default true
  readonly projection?: boolean; readonly sortFields?: boolean; readonly sortNullsLowest?: boolean;
  readonly operators?: Iterable<Operator>;     // subset of @unquery/postgres supportedOperators
  readonly sortInMemoryLimit?: number;         // default 10_000 (D238)
  readonly setup?: boolean;                    // create the crud_meta types (D235)
  readonly metaColumn?: boolean;               // default true (D235)
  readonly views?: { readonly pool?: Pool; readonly timeoutMs?: number; readonly relations?: "collection" | "collections";
                     readonly functions?: readonly string[]; readonly allowSuperuser?: boolean } | false;
  readonly testing?: boolean;
  readonly failWrites?: (request: WriteRequest, resource: Resource) => CrudError | undefined;
}
export function createPostgresProvider(options: PostgresProviderOptions): Promise<PostgresProvider>;
```

- [x] **Step 1: failing integration tests:** create/insert/findByIds/replace/remove on an `_id` table; composite primary key `(store, number)` (`int4`, `text`) gives `store=12&number="345"` IDs; a table without a primary key fails `UNSUPPORTED` with the reason; duplicate insert → `CONFLICT` `data.id`; replace missing → `NOT_FOUND`; a Field without a column → `UNSUPPORTED` `data.field` from `prepare` (no statement sent: a pool spy); `NOT NULL` violation → `INVALID_INPUT` `data.id`; implicit creation off → `NOT_FOUND`, on → `_id`-only table, and a `create` with another Field creates nothing; `dropEmptyCollection` races an insert and never loses it; `listCollections` hides `@schema`; another session's `ALTER COLUMN TYPE` between `collection()` and `execute` gives `INTERNAL` and writes nothing; 70 000 values in one insert split and stay atomic.
- [x] **Step 2:** implement; PASS with and without the URL (skipped).
- [x] **Step 3:** commit `feat(postgres): collections, keys and writes`.

### Task 5: `_meta` composite type (D235)

**Files:** Create `src/meta.ts`, `test/meta.test.ts`; Modify `src/values.ts`, `src/decode.ts`, `src/provider.ts`.

- [x] **Step 1: failing tests:** setup twice is idempotent (a concurrent second provider too); a Resource with the Metadata example's `_meta` round-trips (events order kept, `timestamp` as `Date`, `ancestor` and `origin` as `Rel`); an unknown `_meta` member → `UNSUPPORTED`; a table without `_meta` refuses a `_meta` write with the README's `ALTER TABLE` hint.
- [x] **Step 2:** implement; PASS. **Step 3:** commit `feat(postgres): managed _meta storage`.

### Task 6: Filters through `@unquery/postgres` (blocked until Task 0 is on unquery's `main`; stub fails `UNSUPPORTED` before)

**Files:** Create `src/filter.ts`, `test/filter.test.ts`; Modify `package.json` (`"@unquery/postgres": "^0.2.0"`), `src/find.ts`, `src/options.ts`, `bun.lock`.

**Interfaces:** `translateFilter(filter, catalog, codec, operators, firstParam): { text; params }` building `fields` from the catalog (`nullAs: "missing"`, `unmapped: "missing"`, `json` for `jsonb`, composite fields for `_meta`), `nativeValue` and `escapeName` from `src/json.ts` (D233, D234). Order in `prepare` (D207): declared `operators`, core operand checks, translation.

- [x] **Step 1: failing tests:** every operator against `createMatcher` on a table mixing kinds with `NULL`s (the D231 cases: `exists`, `eq null`, `ne`, `eq undefined`); a `bigint` operand on a `float8` column matches nothing and its `ne` everything; `like` with `\%`; regex `i`; a `Rel` operand on a `jsonb` column; a filter on a Field without a column behaves as missing.
- [x] **Step 2:** implement; PASS. **Step 3:** commit `feat(postgres): exact filters`.

### Task 7: `find`: exact sorting, pagination, count, projection (D238, D239)

**Files:** Create `src/sort.ts`, `src/find.ts`, `test/find.test.ts`, `test/sort.test.ts`; Modify `src/provider.ts`.

- [x] **Step 1: failing tests:** sorted results equal `compareResources` over the same Resources for each column kind, including `"\u{1F600}"` vs `"�"`, `["a", "B", "ä"]` on a server whose default collation is `en_US.utf8`, `NaN`/`-0`/`Infinity`, missing values both directions; `bytea` and `jsonb` keys in memory and `UNSUPPORTED` above `sortInMemoryLimit`; `items[0].price` vs `items.price` on a `jsonb` column with `SORT_ARRAY_PATH` from a Resource outside the page; Matched Count equals the page under a concurrent insert between the reads (snapshot); cursor and offset pages; projection push-down selects only the projected columns, so a column of an unsupported type is readable when projected out.
- [x] **Step 2:** implement; PASS. **Step 3:** commit `feat(postgres): exact sorting and pages`.

### Task 8: Transactions (D240)

**Files:** Create `src/transaction.ts`, `test/transaction.test.ts`; Modify `src/provider.ts`, `src/errors.ts`, `src/collections.ts`.

- [x] **Step 1: failing tests:** a failing second insert rolls back the first; `fn` runs once on a serialization failure, which surfaces as `INTERNAL`; implicit creation inside the transaction rolls back; a `ProviderTx` used after the end throws `TypeError`; `transactions: false` removes `transaction`.
- [x] **Step 2:** implement; PASS. **Step 3:** commit `feat(postgres): transactions`.

### Task 9: Testing harness (D244)

**Files:** Create `src/testing.ts`, `test/testing.test.ts`; Modify `src/provider.ts`.

**Interfaces** (only with `testing: true`): `seed(collection, resources, info?)` writes through `encodeValue` into an existing table (the key from `info` must match the table's); `snapshot(collection)` in key order; `inspectNative(collection, id, path)` → `{ ecsonTag, nativeType }` (`pg_typeof` of the column, `jsonb_typeof` below it; a downgraded value gives `ecsonTag: null`); `provision(collection, resources, info?)` creates the table and columns D244 describes (test-only DDL), returning the content skip reason when it cannot.

- [x] **Step 1: failing tests:** provision then seed then `findByIds`; a Field with a number and a string → reason `mixedTypes`; inspectNative on `timestamptz`, on a downgraded `Date` inside `jsonb`, on a `$rel`.
- [x] **Step 2:** implement; PASS. **Step 3:** commit `feat(postgres): testing harness`.

### Task 10: System Collections (D241)

**Files:** Create `src/system.ts`, `test/system.test.ts`; Modify `src/collections.ts`, `src/provider.ts`.

- [x] **Step 1: failing tests:** reads of never-created `@schema`, `orders/@views`, `@operations` are empty; first writes create them (two concurrent first writes both succeed); a View Resource with an object `query` holding `{ "$date": ... }` in its JSON tree round-trips; an `@operations` document round-trips; an unknown member fails `UNSUPPORTED`; `orders/@views` for a 57-byte Slug fails (63-byte limit).
- [x] **Step 2:** implement; PASS. **Step 3:** commit `feat(postgres): system collections`.

### Task 11: Own schema (D242)

**Files:** Create `src/schema.ts`, `test/schema.test.ts`; Modify `src/provider.ts`, `src/transaction.ts`.

- [x] **Step 1: failing tests** through `createCrudServer` with `schema()` and `metadata()`: writing a schema adds columns and `GET @schema/<slug>` returns it with inferred `dbType`s; `type: ["string", "null"]` with `dbType: "text"` is accepted (D231); changing `float8` to `int4` on a filled column → `SCHEMA_INCOMPATIBLE` `data.id`, nothing changed; `int2` → `int4` passes; removing a filled property → `SCHEMA_INCOMPATIBLE`, an empty one drops its column; `required` sets `NOT NULL`; a failure of the `@schema` write after the DDL rolls back the DDL; a concurrent insert waits for the lock and then meets the new column; deleting the schema → `UNSUPPORTED`; `deriveSchema` from a hand-made table.
- [x] **Step 2:** implement; PASS. **Step 3:** commit `feat(postgres): own schema through DDL`.

### Task 12: Native SQL Views (D243)

**Files:** Create `src/views.ts`, `test/views.test.ts`, `test/views-allowlist.test.ts` (pure); Modify `src/find.ts`, `src/options.ts`, `package.json` (`libpg-query`).

- [x] **Step 1: failing pure tests** (parser loaded once): accepted: `SELECT * FROM orders WHERE status = {{status}}`, a `WITH` of selects, `GROUP BY` with `count(*)`, window functions, `{{#month}} AND month = {{month}}{{/month}}`; refused: two statements, `WITH x AS (DELETE ...)`, `SELECT ... INTO`, `FOR UPDATE`, `set_config(...)`, `pg_sleep(1)`, `random()`, `TABLESAMPLE`, `pg_catalog.pg_authid`, `other_schema.t`, `"@schema"`, another Collection (default relations), `'{{x}}'`, `/* {{x}} */`, `$$ {{x}} $$`, `$1` written by the author, an object `query`; `now()` spliced to a parameter and re-parsed.
- [x] **Step 2: failing integration tests** (role `crud_views`): rows of a grouping View filtered `n > 1` and sorted `-n` by the Client (VIEW_COMBO_QUERY, VIEW_COMBO_SORT); a parameterized View lists the matching Resources; a View with a server error → `INVALID_INPUT` VIEW_QUERY; `pg_sleep` reached through an allowed path is impossible, and a heavy `generate_series` stops at `views.timeoutMs`; creation with a superuser pool fails without `allowSuperuser`.
- [x] **Step 3:** implement; PASS. **Step 4:** commit `feat(postgres): native SQL Views`.

### Task 13: Conformance kit against PostgreSQL (D244)

**Files:** Create `test/kit-config.ts`, `test/conformance.test.ts`; Modify whatever the run shows wrong in `src/*` (each fix with a regression test in the owning file).

- [x] **Step 1:** `kit-config.ts`: `postgresProviderFor(config, testCase, env)` (fresh schema, `provision` for each Collection of `caseResources`, `testing: true`, implicit creation as the case says) and `SKIP_REASONS`, a closed list; expected configuration keys: `lateWarnings`, `pipeline`, `schema` (memory's `dbType` vocabulary, D149), `nativeTypes`, `nativeTypesIncluding`, `integers` (`unbounded`); expected content keys: `mixedTypes`, `nestedKey`, `nestedNonJson`, each with its rule. `conformance.test.ts` as MongoDB's (one test per case, `timedTest`, report test failing on any skip outside `SKIP_REASONS`, schema dropped after each case).
- [x] **Step 2:** fix loop; a failure revealing a kit or vector assumption is fixed in the kit with its own decision (D214), never by widening `SKIP_REASONS`.
- [x] **Step 3:** `failed === 0`; commit `test(postgres): provider conformance kit`.

### Task 14: HTTP notebooks against PostgreSQL (D245)

**Files:** Create `test/notebooks-provider.ts`, `test/notebooks.sql`; Modify `scripts/notebooks-server.ts` (`REFERENCE_PROVIDERS` gains `"postgres"`, `postgresStorage()` importing the helper lazily, `CRUD_POSTGRES_URL` error text), `scripts/run-notebooks.ts`, `scripts/http-notebooks.test.ts` (the invalid-provider example becomes `"notion"`; the expected `--provider` text lists `memory, mongodb or postgres`), root `package.json` (`notebooks:postgres`).

- [x] **Step 1:** `bun run notebooks:postgres` and `-- --clock`: exit 0, no failure, no unexpected skip.
- [x] **Step 2:** fix loop as Task 13. **Step 3:** commit `feat(scripts): HTTP notebooks against the PostgreSQL provider`.

### Task 15: Path-filtered CI (D246)

**Files:** Create `.github/workflows/postgres.yml` (paths: `packages/postgres/**`, `packages/core/**`, `packages/conformance/**`, `conformance/**`, `specs/**`, `scripts/notebooks-server.ts`, `scripts/run-notebooks.ts`, `scripts/test-db.sh`, `test-support/**`, `package.json`, `bun.lock`, the workflow; same runner as `mongodb.yml`).

- [x] **Step 1:** run the job's commands locally against `scripts/test-db.sh postgres up`. **Step 2:** commit `ci: PostgreSQL provider job, selective by path`.

### Task 16: Documentation records

**Files:** `packages/postgres/README.md` (install, usage with a `Pool`, options, capabilities, the D230 mapping as a list, NULL convention, IDs, sorting, filters, transactions, system tables, `_meta` and its `ALTER TABLE` line, own schema and DDL, native SQL Views with role setup and residual risks, conformance pass/fail/skip and skip reasons, limitations); `docs/decisions.md` (D228 to D247 as decided, plus any added during execution); `docs/spec-issues.md`: **S105** NULL vs missing in Data sources that cannot tell them apart; **S106** the error for a Field or value an own-schema Data source has no place for; **S107** REPR_DOWNGRADE per position (the Notion example downgrades per property; is a typed column's "native type" the column's or the Data source's?); **S108** removing a property from an own schema (`SCHEMA_SOURCE_APPLY` "accordingly" vs `SCHEMA_NO_REVALIDATION`); **S109** `_meta` storage where users cannot declare it (`SCHEMA_NO_META_FIELD`); **S110** read-only and determinism requirements of native View formats (only D209/D211 say it; proposal: a Views rule that a native View query is read-only and deterministic within one operation); session changelog `docs/changelog/2026-12-10-postgres.md`; `CHANGELOG.md` entry; `scripts/release.ts` (nothing unless the coordinator finds burned versions, D247).

- [x] **Step 1:** write; `bun install --frozen-lockfile && bun run verify` without `CRUD_POSTGRES_URL`: PASS. **Step 2:** commit `docs: PostgreSQL provider`.

### Task 17: Final verification and report

- [x] `bun install --frozen-lockfile && bun run verify` green on Node, Bun and Deno without the URL; the package tests green with it on every runtime; kit and notebooks as Tasks 13 and 14; both branches rebased on their `main`; nothing pushed or published; report with the open questions' state and the guide gaps found.
