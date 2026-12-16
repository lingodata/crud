# Building a CRUD API provider

How to add a provider: the package that stores Resources in a Data source (PostgreSQL, Notion, ...) and lets the core of the reference implementation run every CRUD API operation on it. It distils what the first two real providers taught: [`@crud-api/mongodb`](../packages/mongodb), a schemaless document store, and [`@crud-api/postgres`](../packages/postgres), a typed store (tables of typed columns), with their filter translators `@unquery/mongodb` and `@unquery/postgres` (the [unquery repository](https://github.com/lingodata/unquery)). Where the two differ, the guide says what holds for any schemaless or typed Data source (SQL, Notion, Airtable) and uses them as worked examples. Read it before writing code; the project skill [`.claude/skills/crud-provider`](../.claude/skills/crud-provider/SKILL.md) is its checklist.

Analogy: the core is a court interpreter who knows the law (the specs) and the provider is a local notary. The interpreter decides what is asked; the notary records it in the local register exactly as asked, or says "this register cannot hold that" before writing anything. A notary who records something close enough breaks the whole system, because nobody downstream can tell.

## 1. What a provider is

The provider contract is [`packages/core/src/provider.ts`](../packages/core/src/provider.ts) (design section 6). A provider is an object with:

- `capabilities()`: what it can do exactly (`ProviderCapabilities`): UnQuery `operators`, `queryFormats` (native Search Query formats, listed by `Accept-Query`; usually empty) and `viewFormats` (native formats for Views only, never for Search Queries; D203), `nativeCombination`, `pagination`, `sort`, `projection`, `count`, `transactions`, `conditionalWrite`, `ids`, `nativeTypes`, `implicitCollections`, `systemCollections`, `lateWarnings`. The core rejects anything outside the declaration before calling the provider.
- `collection`, `listCollections`, `createCollection`, `dropEmptyCollection`: Collections.
- Six primitive requests (`PrimitiveRequest`): `find`, `findByIds`, `insert`, `replace`, `remove`, and `applySchema` for an own schema, plus `transaction(fn)`, which hands `fn` a `ProviderTx` with the same primitives. There is no count primitive: the Matched Count is the `count` flag of `find` and `matchedCount` in its result. The core composes these into every Base operation (`packages/core/src/operations/`); the provider never sees "update" or "patch": a patch is `findByIds`, the patch applied by the core, then `replace`.
- Each primitive runs in two phases:
  - `prepare(request, ctx)`: pure, synchronous, deterministic, no I/O, returns a frozen `Prepared` (brand it so `execute` rejects foreign ones). Every failure and Warning that depends only on the input happens here (`UNSUPPORTED`, `TYPE_DOWNGRADED`), so the core can apply the strict policy before anything is written. The core may call it again inside a transaction, and the kit's `check: prepare purity` calls it twice.
  - `execute(prepared, ctx)`: the I/O. Warnings known only after writing need `lateWarnings: true`; avoid it (MongoDB reports everything in `prepare`).
- `schema` (`ProviderSchemaHooks`): only for a Data source with a schema of its own (Schema extension, D138, D148).
- `testing` (`TestHarness`): `seed`, `snapshot`, `inspectNative`, for the conformance kit only. They may return promises (D191).

Errors: throw a `CrudError` with a Base or extension code for what the provider detects (`CONFLICT` on a duplicate ID, `UNSUPPORTED` when it cannot be exact). Anything else becomes `INTERNAL` and its message never reaches the Client (design 6.9).

Reference providers to read, in this order:

1. [`packages/memory`](../packages/memory) (`src/memory.ts`, about 880 lines): the model for every contract detail. When in doubt, do what memory does, "line by line".
2. [`packages/mongodb`](../packages/mongodb) (`src/`, about 3500 lines in 15 files: one concern per file, `values.ts`, `keys.ts`, `filter.ts`, `sort.ts`, `find.ts`, `transaction.ts`, `schema.ts`, `views.ts`, `testing.ts`...): how a schemaless Data source maps onto the same contract. Its [README](../packages/mongodb/README.md) is the template for yours.
3. [`packages/postgres`](../packages/postgres) (`src/`, about 5400 lines in 24 files): how a typed Data source does. Read `catalog.ts` (catalog snapshot and drift check), `nulls.ts` (null versus missing), `values.ts` and `decode.ts` (per-value checks, raw-text decoding), `meta.ts` (managed `_meta`), `system.ts` (fixed system tables), `schema.ts` (DDL under a lock), `views.ts` (native SQL Views), `testing.ts` and `test/kit-config.ts` (provisioning for the kit).

## 2. Family principles that bind every provider

These come from the specs and the author's decisions. They are not negotiable; a provider that cannot meet one fails explicitly.

1. **Never match more than asked.** A filter, ID lookup or uniqueness check that returns one extra Resource is a bug, even if rare.
2. **Never approximate.** A value, filter, sort or View the Data source cannot handle exactly fails with `UNSUPPORTED` (UnQuery `PROVIDER_EXACT_OR_FAIL`), unless a rule names another outcome (a downgrade with `TYPE_DOWNGRADED` under `REPR_DOWNGRADE`).
3. **Fail explicitly, early.** `UNSUPPORTED` in `prepare` whenever the reason depends only on the input; never after a partial write.
4. **Refusals never depend on stored content.** Whether a request is refused is decided from the request, the provider's configuration and the native schema (a typed store's catalog) alone. Scanning the data first to decide was tried (D208) and rejected by the author (S104, D224): make the translation exact by construction instead. A resource limit on volume (an in-memory sort bound, a statement timeout, a page cap) is allowed: it depends on how much is read, not on what (D195, D238; author ruling Q4 of the PostgreSQL plan).
5. **Results do not depend on the provider.** For the same Resources, whatever a provider accepts it answers as every other provider would: same items, order, counts, Warnings and error codes. Providers differ only in what they refuse with `UNSUPPORTED`. The in-memory provider and the UnQuery evaluator (`createMatcher`) are the oracles.
6. **No capability declarations outside responses (HATEOAS).** Servers declare nothing Clients must read beforehand (design 6.8); a Client learns from responses (for example the strict preference tells it whether a write can be atomic). Do not add discovery endpoints or flags.
7. **Do not force extensions.** A provider supports Metadata, Relationships, Schema, Views and Async when the host enables them; it never requires one to work.
8. **`$` is for types, `@` is for control.** ECSON tags start with `$`; system Collections and control members start with `@`. Field names never start with `$` (`FIELDS_NO_PREFIXES`), so a provider can use `$`-prefixed forms of its own (MongoDB's `{ $rel: ... }`, D193) without colliding with data, and must escape `$` member names it stores (D204).

## 3. Do you need an UnQuery translator package?

A provider needs a translator when the Data source has its own query language and filters should run there (SQL `WHERE`, MongoDB filter documents). A Data source without one (memory, a plain key-value store) evaluates filters with `@unquery/core`'s evaluator after reading, if it can read the whole Collection.

How the two packages split the work (MongoDB, unquery D50 to D53):

- The **translator** (`@unquery/<source>`) turns an UnQuery `Filter` into the native filter, and nothing else: no connection, no driver dependency. It owns filter exactness and refuses (`PROVIDER_EXACT_OR_FAIL`) what it cannot translate exactly. It takes a `nativeValue` hook so operands are encoded exactly as the provider stores values. It is tested against a real Data source, every translated filter compared with the evaluator (unquery's `exact-types.test.ts`: 607 filters).
- The **provider** (`@crud-api/<source>`) owns the connection, storage conventions, IDs, sorting, transactions, and passes the translator the same value mapping it writes with (D193, unquery D51). It declares `capabilities.operators` as a subset of the translator's `supportedOperators`.
- Gaps found while building the provider go back to the translator (MongoDB's cross-type numeric comparison became unquery D53 and `@unquery/mongodb` 0.3.0).
- The translator is published first; the provider depends on it from npm (D226).

Where it lives: unquery D48 removed the PostgreSQL and Notion translators from the unquery repository ("they return together with the CRUD provider of each source"); D50 brought the MongoDB one back and D54 the PostgreSQL one (restored from the git tag `translators-0.1.2`, first version 0.2.0 because 0.1.x are denied). Notion's translator does not come back: its filter translation lives in the provider (`packages/notion/src/filter.ts`, crud D302), since it needs the provider's catalog and collation and no other package uses it. Ask the coordinator where a new translator goes before creating it.

Two repositories, two numberings. When the translator lives in another repository, its decisions and spec issues follow that repository's numbering (PostgreSQL: unquery D54 to D58, S39) and the provider's follow this one's (D228 onward, S105 onward); cite the other repository by name (`unquery D56`). One plan, in the provider repository, lists both sets. During development link the unpublished translator with `scripts/link-local.sh` (section 5.9); after its publication pin the range and fix `bun.lock` (`bun install`, then `bun install --frozen-lockfile`).

## 4. Step by step

The order below is the one that worked for MongoDB ([plan](superpowers/plans/2026-12-08-mongodb-provider.md)). Each step is test-first: a failing test, the implementation, a commit (`feat(<provider>): ...`). Integration tests run against a real Data source started by [`scripts/test-db.sh`](../scripts/test-db.sh) and skip without its URL.

### 4.1 Plan

Write `docs/superpowers/plans/<date>-<provider>-provider.md` modelled on the MongoDB plan: Goal, Architecture, Tech Stack, Spec pointers, Global Constraints, Review Focus (the 4 or 5 riskiest areas, each tied to a test), the decisions the plan takes (pre-numbered `Dnn`), the file structure, then tasks with exact files, interfaces and steps. Isolate anything blocked by an outside dependency (an unpublished translator) in its own task, with a stub that fails `UNSUPPORTED` until then. Work spanning two repositories keeps one plan here with both decision sets, each in its repository's numbering (section 3). List the questions only the author can answer ("Open questions"), with the conservative reading the code follows until ruled; record the rulings in the plan (the [PostgreSQL plan](superpowers/plans/2026-12-10-postgres-provider.md), "Ruled on 2026-12-10").

### 4.2 Scaffold and test database

1. Copy `packages/memory`'s `package.json` and tsconfigs: ESM only, `engines.node >= 24`, `sideEffects: false`, the `@crud-api/source` export condition, a `conformance` declaration in `src/conformance.ts`.
2. The driver belongs to the provider package only, never to the root. Make it, and any library whose classes the provider recognizes by identity (the driver's value classes, `@ecson/bson`), a **peer** dependency plus a devDependency of the provider package (D217; `pg` in `packages/postgres`, D228): two installed copies make `instanceof` fail. Root scripts reach the driver only through helpers under `packages/<provider>/test/` (section 4.12).
3. Wire the package into the monorepo, beside `packages/mongodb`: its `tsconfig.build.json` in the root `build` script (a hand-written `tsc -b` list), a `paths` entry in the root `tsconfig.json`, the README package list. Workspaces, test globs and `scripts/release.ts` pick it up by themselves.
4. Add the Data source to [`scripts/test-db.sh`](../scripts/test-db.sh) (section 6) and write `test/support.ts` (URL from the env var, `skipReason`, a fresh database or schema per test file, cleanup).

### 4.3 Native storage of every ECSON type

Map every ECSON tag the Data source can hold to a native type (`REPR_NATIVE_STORAGE`); store the others in plain JSON form with a `TYPE_DOWNGRADED` Warning (`REPR_DOWNGRADE`); fail `UNSUPPORTED` when neither form is exact (S98). Declare the native set in `capabilities.nativeTypes` and export it (`MONGO_NATIVE_TAGS`). Check a round trip per value, not per type: MongoDB stores a regexp only with flags it knows, a `bigint` only within int64, `-0` only as a double (D192). Reads are exact too: a stored value with no host form fails, it is never coerced. Check the Data source's limits in `prepare`, before any write (section 5.4). File: `src/values.ts`.

A typed Data source (SQL tables, Notion or Airtable properties) adds three things:

- **The native type is the column's, not the value's.** A Field is a column the user owns (through the Schema extension or the Data source's own tools); the provider never adds a column for data and never coerces. Map each supported column type to exactly one model type, so reads are unambiguous; a value goes only into a column of its own model type. A Field without a column, or a value its column cannot hold exactly, is `UNSUPPORTED` in `prepare`; a constraint of the Data source (`NOT NULL`, checks, foreign keys, unique indexes, a schemaless store's validator or extra unique index too) is `INVALID_INPUT` naming the Resource (`data.id`) with rule `REPR_NATIVE_STORAGE`, the same rule on every provider since the kit compares it, a duplicate key `CONFLICT` (`REPR_NATIVE_STORAGE`, S106; D230, D232, D261). Downgrade (`TYPE_DOWNGRADED`) only where the Data source can hold any plain JSON value (inside `jsonb`, D233): the native type is the one available at the value's position (`REPR_DOWNGRADE`, S107).
- **`prepare` learns the native schema without I/O.** Load the catalog (columns, types, modifiers, collations, key, a fingerprint) in the asynchronous `collection()` call, which the core always makes before `prepare`; cache it per Collection; `prepare` reads only that snapshot (D229). The catalog can change between the two. `execute` first locks the container as its statement needs (PostgreSQL: `ROW EXCLUSIVE` for writes, `ACCESS SHARE` for reads), then compares the fingerprint; a change aborts with a plain `Error` (`INTERNAL`), never a write through a stale conversion. Inside a caller's snapshot transaction the catalog view may be the snapshot's, older than the lock: compare what the locked container actually returns instead (PostgreSQL: the columns `SELECT * FROM t LIMIT 0` describes), and look for what that misses (PostgreSQL, D262: a catalog row the snapshot sees whose `xmax` is a transaction committed since means the definition changed: NOT NULL, collation, generation, identity, key). File: `src/catalog.ts`.
- **Rows always have every column.** Decide null versus missing with the author before coding (section 5.10), and check the store's silent coercions and the driver's decoding per value (section 5.11).

### 4.4 Resource IDs, composite keys included

Decide where the Collection's key lives natively (D194): MongoDB's `_id` holds the string ID, or a document with exactly the key members in key order for a composite key inside `_id`, or the canonical ID text for a top-level composite key (never returned in Resources). Make composite IDs deterministic, refuse stored records whose key does not follow the convention instead of missing them, and make provider-internal key columns invisible to filters and sorts (they read as missing). Files: `src/keys.ts`, `src/names.ts`.

In a typed store the key is the container's own (D236): PostgreSQL reads the primary key from the catalog; `_id` alone gives `{ kind: "id" }`, other columns a top-level composite key in key order. Keys are top-level columns only, so a key inside an `_id` object is `UNSUPPORTED`. Refuse key types whose equality is looser than the model's (float: `-0` equals `0`; numeric: `1.0` equals `1.00`: two IDs, one row) and containers without a key, on every operation, with the reason. One type per column means no ID twins.

### 4.5 Writes and reads by ID

`insert`, `replace`, `remove`, `findByIds` with memory's semantics: duplicate key is `CONFLICT`, `ifVersion` compare-and-set if `conditionalWrite`, provider- or core-generated IDs. An ID lookup must not reach a "twin" the Data source considers equal (MongoDB's `_id: 5` matches `5n`; D205 adds type conditions). Implicit Collections: a schemaless store creates the container on first insert; a typed one cannot invent columns, and the Base note says relational Data sources cannot create Collections on first insert. PostgreSQL defaults `implicitCollections` to false and, when on, creates an `_id`-only table and accepts a first Resource holding only `_id` (D237).

### 4.6 Filters exact by construction

Through the translator (section 3). Order of checks in `prepare` (D207): declared `operators`, the core's operand checks (`INVALID_INPUT`), the provider's exactness checks, then translation. Every comparison uses the Data source's binary/simple collation (PostgreSQL: `COLLATE "C"` on every comparison and ordering, whatever the column's), unless a collation is declared (section 4.7.1). Test each operator against the evaluator on mixed data, `NULL`s included in a typed store.

### 4.7 Sorting, pagination, counts, projection

Sorting must give the spec's order (`SORTING_TYPES`, `SORTING_SAME_TYPE`, `SORTING_ARRAY_PATH`). MongoDB (D195): native sort only when every matched value has a type whose native order equals the spec's, otherwise an exact in-memory sort with the core's `compareResources` up to `sortInMemoryLimit`, otherwise `UNSUPPORTED`; paths that cross an array report `SORT_ARRAY_PATH` over every matched Resource, not only the page. A typed column never mixes ranks, so native `ORDER BY` is exact for scalar types once the order is checked per type (PostgreSQL D238: strings `COLLATE "C"`, `uuid` as text since it has no collation, `NaN` first within numbers, `NULLS FIRST`/`LAST` for missing); only containers, arrays and bytes take the in-memory path. The bound is a resource limit on volume, which principle 4 allows (author ruling Q4); say so in the README. Cursors may be an opaque offset (D196, as memory's D41). The Matched Count and the page must agree (section 4.8). Projection push-down is optional; the core applies it again.

#### 4.7.1 Text collations

The Schema extension lets a schema declare how a Field's text compares and sorts (`collation`, Schema 0.3.0, D270): a UnQuery named collation (`exact`, `case-insensitive`, `case-accent-insensitive`) or a native name of the Data source (`postgres:<name>`, `mongodb:<locale>[/<strength>]`, `notion`). The rule is exact or fail, as for operators: accept only what the Data source honours exactly, and let the schema write fail otherwise.

- **`acceptsCollation(name)`** (pure): `true` for each collation the provider honours exactly. Without it only `exact` is accepted. Prove a named collation against UnQuery's evaluator before accepting it; a near match is a refusal (MongoDB refuses the named ones: `en/2` makes full-width letters equal, D271). A native name may be accepted by its prefix, as long as anything the Data source then refuses fails `UNSUPPORTED` (rule SCHEMA_COLLATION_SOURCE) before any change (PostgreSQL checks the name in its catalog before the DDL, D272).
- **`find.collation`**: the resolver of the declared collations (a Field path to a collation name, `undefined` for `exact`), for the filter conditions that name none. Give it to the UnQuery translator (`collation` option), which resolves each condition (UnQuery COLLATION_RESOLVE) and fails what it cannot honour.
- **`SortKey.collation`**: the declared collation of each sort key. Sort strings under it natively; the in-memory fallback (`compareResources`) honours the named collations and throws `UNSUPPORTED` for a native one, so a native collation means no in-memory sort.
- **Own schema**: a root `collation` is the default of the Collection's Fields, a Field's its own. Write what the Data source keeps (a column's `COLLATE`, a collection's default collation) in `applySchema`, refuse what it cannot keep (MongoDB: one default per collection, so a Field must equal the root), and state it in `deriveSchema` when it is not code point order (SCHEMA_COLLATION_DERIVE).
- **Conformance**: the vectors that need a collation declare it in `options.collationsIncluding`; the kit skips them for a provider that does not accept it (D273). Cover native collations in the provider's own tests against a real Data source.

### 4.8 Transactions and snapshot reads

Detect transactions at creation (MongoDB runs `hello`: replica set or `mongos`), and degrade explicitly when absent: no atomic writes of several Resources (`UNSUPPORTED` under the strict preference), no implicit-collection undo, no schema change that needs one (D197). `transaction(fn)` runs `fn` once (never re-runs user code); a write conflict is a plain `Error` (`INTERNAL`). If a `find` reads more than once (statistics pass, page), read one snapshot where the Data source has them (D210); where it has none, document the limit. SQL (D240): `REPEATABLE READ`, so the core's read-compare-write is exact (a lost update becomes a serialization failure, `INTERNAL`); each primitive under a savepoint, so a failed one writes nothing and leaves the transaction usable; DDL (implicit creation, own schema, system tables) inside the transaction, committed or rolled back with it.

### 4.9 System storage follows CRUD itself

The Schema, Views and Async extensions keep their documents as Resources of system Collections, read and written through the same primitives (design 6.10, D6): `@schema`, `<collection>/@views`, `@operations`. Declare `systemCollections: true` and map them to native containers of the same name in the same database (D198); leave them out of `listCollections`; a never-created one reads as empty. Store their values natively like any Resource. A typed store gives each a fixed container whose columns follow its extension's stored shape (PostgreSQL D241: `@schema`, `<slug>/@views`, `@operations`), created on first write; a member outside it is `UNSUPPORTED`, so a shape change in an extension fails loudly instead of being stored elsewhere. Check the Data source's name limits on composed names (`<slug>/@views` within 63 bytes).

### 4.10 Extensions

- **Metadata**: `_meta` is computed by the extension; its content hash covers the Resource as a read returns it (nulls included, `META_DOC_HASH`, S111), so `nativeTypes` matters, and its vectors need `$date` and `$rel` stored natively (D124). The provider stores `_meta` outside the user's schema, wherever and however the Data source allows, since users cannot declare it (SCHEMA_NO_META_FIELD); what the Data source provides natively (Notion's created and last edited times) is mapped from it; a Data source with no place for what the extension requires does not offer the extension (`META_FIELD`, S109). PostgreSQL owns composite types with a native `timestamptz` for event timestamps, created idempotently at setup, and gives the tables it creates a `_meta` column; tables created outside need one `ALTER TABLE`; a `NULL` there means no `_meta` (D235). Every provider documents in its README, explicitly, where `_meta` lives and what a user or DBA must do for it.
- **Relationships**: its vectors need `$rel` stored natively (`nativeTypesIncluding`), and every `$rel` form must be stored. A Data source without a reference type stores a form of the provider's own built from native values, unambiguous and read back identically (`REL_FIELD`, S99; MongoDB: a DBRef for a single-id reference, `{ $rel: payload }` otherwise, D193). Give the translator the same mapping.
- **Schema**: needs `listCollections` (data Collections only, never system names). Own schema only when the Data source has one. Implement `ProviderSchemaHooks` (`ownSchema`, `acceptsDbType`, `inferDbType`, `convertValue`, `deriveSchema`) and `applySchema`, with a `dbType` vocabulary of the Data source (D199, D213). The schema write and the native schema change must be one Data source operation (`SCHEMA_SOURCE_APPLY`, S100); never drop the native schema (`SCHEMA_SOURCE_DELETE`). With transactional DDL, apply the difference and write `@schema` in one transaction under an exclusive lock on the container, reading the catalog under that lock: no race (PostgreSQL D242). Change a column type only when the change is exact or the column holds no value; a removed property drops its native field as the Data source does, values included, and fields the API cannot read stay (`SCHEMA_SOURCE_APPLY`, S108: the loss is the user's responsibility, SCHEMA_NO_REVALIDATION). Without transactions (and with `@schema` outside the Data source), a schema write cannot change the native schema at all: implement the optional hook `sourceUnchanged(slug, schema, ctx)` and accept only a schema the Data source already is (a derived one always is); the core then writes `@schema` alone, and the native change is made in the Data source and derived again (Notion, D305).
- **Views**: a native format, if the Data source has a query language worth exposing, declared in `viewFormats` (D200, D203; PostgreSQL: `application/sql`, D243). See section 5.6. Declare `nativeCombination` for what the provider applies to the View's items; when the View's result has columns of its own, describe them first and translate the Client's filter and sort against them.
- **Async**: nothing beyond `@operations` and, optionally, `ctx.progress` in `execute`.

### 4.11 Conformance kit

The kit (`@crud-api/conformance`, [`packages/conformance`](../packages/conformance), vectors in [`conformance/vectors`](../conformance/vectors)) runs every engine and native-storage case on a fresh provider per case. Write two files, modelled on MongoDB's (schemaless) or PostgreSQL's (typed):

- `test/kit-config.ts` ([MongoDB](../packages/mongodb/test/kit-config.ts), [PostgreSQL](../packages/postgres/test/kit-config.ts)): a factory `createProvider(config, testCase)` from a case's `options.provider` to your provider, returning `null` only for what the Data source cannot honour, and `SKIP_REASONS`, a closed list of those reasons (D201).
- [`test/conformance.test.ts`](../packages/mongodb/test/conformance.test.ts): `defineProviderConformance` registers one test per case (with `timedTest`), and a report test calls `runProviderConformance`, fails on any skip whose reason is not in `SKIP_REASONS` and prints the counts per reason; each case's database is dropped after it.

Vectors state what they assume about the Data source as `options.provider` members (S112): `ownSchema: false` (no Collection has a schema of its own) and `collections.<slug>.atomic: false` (writes on several Resources are not atomic); a factory whose Data source contradicts one returns null with a `SKIP_REASONS` entry, never inferring the assumption from the case's content. The vectors also assume schemaless storage: a case writes any Field into a fresh Collection. A typed provider provisions first (D244): `caseResources(testCase)` returns every Resource the case seeds, writes or expects, per Collection, and the factory creates each container with a column per top-level Field, typed as the provider stores its values, and the case's key, then creates the provider. The harness plays the user's Schema API role (test-only DDL; PostgreSQL: `testing.provision`). Content the containers cannot hold is a skip from a closed list of content reasons, never a guess: a Field holding several types, a key inside an object, a typed value nested where the container holds only plain JSON, a Field name with no native name (`PROVISION_REASONS`). When reads carry every column (section 5.10), pass `absentReadsAsNull: true` (D248): the kit then takes a top-level `null` the expected Resource leaves out as absent. A case that fails on the operation itself (a JSON Patch that removes a member whose column reads `null`) is a named skip (`nullIsPresent`).

Fix loop: for each failure, a minimal regression test in the owning test file, then the fix. A failure that reveals a kit or vector assumption (vectors written against memory's defaults) is fixed in the kit with its own decision (D214); that is not weakening the kit. A provider limit the kit cannot exercise gets a simulation option in memory (like `integers: "int64"`, D218, listed in `CONFIGURABLE_MEMBERS`, or the members `fixedFields` and `constraints` of `schema` for tables and their constraints, D253, D261), and a `SKIP_REASONS` entry. A typed provider can run such cases for real when its factory can build what they declare (PostgreSQL provisions the declared tables and constraints, D261).

### 4.12 HTTP notebooks

The httpyac notebooks run against the reference Server on your provider. Add the provider to `REFERENCE_PROVIDERS` and `startReferenceServer` in [`scripts/notebooks-server.ts`](../scripts/notebooks-server.ts), through a `<provider>Storage()` that imports a helper under `packages/<provider>/test/` lazily (the root never imports the driver; see [`notebooks-provider.ts`](../packages/mongodb/test/notebooks-provider.ts): a fresh database, the provider as its own system storage, a `release` that drops it), a `notebooks:<provider>` script in the root `package.json`, and the expected `--provider` error text in `scripts/http-notebooks.test.ts`. Run `bun run notebooks:<provider>` and `-- --clock`.

A schemaless provider turns implicit Collections on (MongoDB). A typed one cannot create containers on first write (D245; [PostgreSQL's helper](../packages/postgres/test/notebooks-provider.ts)):

- A DDL fixture generated from the notebooks (`test/notebooks-sql.ts` writes `test/notebooks.sql`: one table per Collection a case uses, columns typed as the provider stores the values), run in the fresh schema, with a test that fails when it is stale.
- A fixed Collection prefix per notebook: the storage returns `prefixOf` (`nb-<notebook>`) and the runner gives each notebook its own httpyac process, so case numbers, and the Collection names built from them, restart at 1 and match the fixture (D250).
- `variables: ["absentReadsAsNull=true"]` when reads carry every column (D249, as the kit's D248).
A typed provider that cannot run DDL from a fixture file (a cloud source, Notion) provisions instead: the storage's optional `beforeRequest` hook sees each request before the Server, and on the POST of a data Collection that does not exist yet creates it typed from the posted values (Notion: `provisionFor` in its [helper](../packages/notion/test/notebooks-provider.ts), through the provider's `testing` option; crud D307). Only notebooks use it; the provider itself never creates properties from values.

- `EXPECTED_OUTCOMES[<provider>]` in [`scripts/run-notebooks.ts`](../scripts/run-notebooks.ts): the cases that fail or skip on this provider only, by case ID, each with its reason. Any other failure fails the run, and so does a listed case that passes.

### 4.13 CI job

A workflow `.github/workflows/<provider>.yml` like [`mongodb.yml`](../.github/workflows/mongodb.yml) or [`postgres.yml`](../.github/workflows/postgres.yml): one job per topology, each starting the Data source with `scripts/test-db.sh <provider> up <topology> >> "$GITHUB_ENV"`, then the package tests on Node, Bun and Deno and the notebooks. Selective by path: the provider, core, conformance, vectors, specs, notebook scripts, `scripts/test-db.sh`, `test-support`, root manifest, lockfile, the workflow itself. 30-minute job timeout. The main `ci.yml` stays unchanged: integration tests skip without the URL.

### 4.14 README, decisions, release

- README modelled on MongoDB's and PostgreSQL's: install, usage, options, capabilities by topology, values table, IDs, sorting, filters, transactions, system Collections, own schema, Views, conformance (pass/fail/skip table and the skip-reason table), limitations. Two sections are required in every provider (S109, author ruling): **where `_meta` lives** (the native container, how it is created, what a table or record made outside the provider needs), and **the permissions each feature needs** in the Data source (creating containers and types, schema changes, the read-only role of native Views, integration scopes for SaaS sources), with the exact commands or settings an administrator applies (PostgreSQL's README: "Database privileges" with the `GRANT` lines).
- Decisions, spec issues, session changelog and `CHANGELOG.md` entry (section 7).
- Release is the coordinator's ([`release.yml`](../.github/workflows/release.yml), npm trusted publishing; a package's first publication needs the author): publish the translator first, then `bun install` to write `bun.lock`, check `bun install --frozen-lockfile`, then the provider. A provider change that bumps the core's 0.x minor forces patch releases of every package depending on it (D187, D216). Burned versions go to `DENIED_VERSIONS` in `scripts/release.ts`. `npm view <pkg>` returns 404 both for a name never published and for one fully unpublished, whose versions can never be reused: before a package's first publication, ask the coordinator (who asks the author) whether burned versions exist (D247).

### 4.15 When a provider leaves the monorepo (D202)

It stays here unless one of these holds: its CI needs more than service containers or public images and a few minutes; its release cadence must differ from the core's; its dependencies conflict with the workspace. Then it moves to its own repository, keeping the kit and the notebooks as its acceptance tests.

### 4.16 Setting up an existing Data source (recommended for every provider)

A provider often needs something in the user's Data source that the user's own schema does not have: a column or property for `_meta`, an ID column, a type, an index, a grant for a read-only role. The author's rule (2026-12-14, first applied by `@crud-api/notion`, D296): the provider proposes and automates it, and never alters a user's Data source silently.

1. **A clear error.** An operation that needs something missing fails before writing anything (`UNSUPPORTED`, rule `REPR_NATIVE_STORAGE` or the feature's own rule), naming every missing item with its type and quoting the setup command that adds it.
2. **An idempotent setup function**, exported (for example `setupNotionCollection(client, id, { features })`): it adds exactly what is missing for the features asked, reports what it added, and reports (never changes) an item that exists with a wrong type.
3. **A CLI** in the package's `bin` (for example `crud-api-notion setup <id> [--metadata] [--id] [--dry-run]`), reading credentials from the environment, printing what it added or that nothing was missing.
4. **An opt-in `autoSetup` option** (default false) for hosts that want the provider to run the same function on first use.
5. **Collections the provider creates** (explicit or implicit creation, system Collections) get everything their enabled features need automatically.
6. **The README** lists, per feature, what the provider needs in the Data source, the setup command, and the permissions the setup itself needs.

The three implementations: `@crud-api/notion` (`setupNotionCollection`, `crud-api-notion setup`, D296); `@crud-api/postgres` (`setupPostgresCollections`, `crud-api-postgres setup`: the `_meta` types and column, and the read-only role native SQL Views run as, in one transaction under an advisory lock; `autoSetup` covers the `_meta` column only, since the Views role needs a name and the tables to expose; D320, D321); `@crud-api/mongodb` (`setupMongoDatabase`, `crud-api-mongodb setup`: the index the async sweep reads on `@operations`, created automatically on the first write there, and a report of validators edited by hand; no `autoSetup`, since a user's collection needs nothing; D322). A provider whose setup touches several items reports the conflicting ones and still adds the others, and its CLI exits 1 when there is a conflict.

## 5. Pitfalls MongoDB and PostgreSQL revealed

Each of these will come back in some form with the next Data source. Ask the question for yours before coding the step.

### 5.1 Numeric type families and cross-type comparison

MongoDB compares int32, int64, double and Decimal128 as one family: `5` matches `5n` and `5.0` decimal, in filters and in `_id` lookups. The model keeps `number`, `bigint` and decimals apart (`NO_COERCION`). Fix by construction (D224, unquery D53): a number operand matches only int/double, a `bigint` only long, a decimal only decimal; `ne`/`nin` are the complement of the exact `eq`/`in`. A typed store is exact by construction once each column holds one model type: an operand of another type is `FALSE` and its complement `TRUE`, never a refusal and never a cast (unquery D56; PostgreSQL binds numbers as `float8`, `bigint` as `int8`, decimals as `numeric`). JSON containers (`jsonb`) have one number type again: there exactness relies on a storage invariant the provider keeps (only plain JSON, finite doubles, `$` names escaped; D233) and the translator documents.

### 5.2 Regex matching non-strings

MongoDB's `$regex` also matches stored regular expression values. `like` and `regex` match strings only: restrict by type. Also check the regex dialect (UnQuery passes patterns through; know what the Data source's engine does with them). PostgreSQL: `like` and `regex` on `string` columns only, ARE dialect, flag `i` only (unquery D56).

### 5.3 Array element semantics

MongoDB traverses arrays implicitly: `{ f: { $eq: 5n, $type: "long" } }` matches `[5, 7n]` because each condition can hold for a different element. Conditions on the same element need `$elemMatch` (D224). `{ "a.b": null }` does not match the arrays where the model reads `a.b` as missing, so it is refused (D207). Sort keys must not traverse arrays (`SORTING_ARRAY_PATH`). Native order differs for arrays, objects and binary values (D195; PostgreSQL also puts `NULL` array elements last, D238).

### 5.4 Limits of the Data source

Document size (16 MiB, checked again with the provider's own `_id`), depth (100 levels, counting the document), integer width (int64), lone surrogates and U+0000 in names, server-rewritten values (empty timestamps, binary subtype 7). Check each in `prepare` with the Data source's documented limit, not a configurable default, and fail `UNSUPPORTED` before writing (`REPR_NATIVE_STORAGE`, S103). The Server's own depth limit is checked first and stays `INVALID_INPUT`. Limits bite reads and schema writes too: PostgreSQL takes 65 535 bound parameters per statement, which a filter's long `in` list can pass (`UNSUPPORTED` as a Search Query it cannot run, D266), and a table holds 1600 column numbers, dropped columns included, which a schema write can pass (`SCHEMA_INCOMPATIBLE`, a change the Data source cannot apply, before any DDL, D265).

### 5.5 Schema changes outside transactions

MongoDB runs no `collMod` or `create` inside a transaction. The `@schema` Resource of an own-schema Collection is kept inside the native validator (its `$comment`), so the schema write and the native change are one command (D199, S100); mixed writes in the same transaction fail `UNSUPPORTED`; the remaining race is documented. MongoDB also refuses `create` and `explain` inside a snapshot transaction, so implicit creation uses a placeholder insert and delete. PostgreSQL runs DDL inside transactions, so `applySchema` takes `ACCESS EXCLUSIVE`, reads the catalog under the lock and applies the difference with the `@schema` write: no race (D242, section 4.10). Check each statement: some, such as `CREATE INDEX CONCURRENTLY` or `VACUUM`, cannot run in a transaction.

### 5.6 Native query formats whose strings are code

A native View format is code in the Data source's language, so a template cannot paste values into it. MongoDB: in an aggregation pipeline a string is often code (`"$field"`, `"$$NOW"`). SQL: a value inside a literal is text of the statement. For any such format (D209 to D212, D243):

- **A real parser.** Parse with the Data source's own grammar, never patterns. If it loads asynchronously (PostgreSQL's `libpg-query` is WASM), load it once in the asynchronous provider factory, so `prepare` parses synchronously.
- **Values only as bound parameters.** Render the template with one placeholder per value segment, parse, and require each placeholder to be exactly a bound-parameter node (PostgreSQL: one `ParamRef` `$k` each). A value that lands inside a string literal, comment, dollar quote or identifier then fails `INVALID_INPUT` (VIEW_TEMPLATE_ENCODING), and so does a parameter the author wrote. Without native parameters, bind by position (MongoDB: `{ $eq: v }` in query context, `{ $literal: v }` in expressions) and refuse object queries (S101).
- **Allow-list, read-only, deterministic.** Closed lists of statements or stages, functions and relations; refuse writes, locks, side effects and non-deterministic functions (a `find` reads a View more than once). Refuse what may change data also when the View is written (`VIEW_QUERY_READ_ONLY`, S110): implement `checkViewQuery(format, query)`, pure, on renderings whose values are placeholders, throwing `UNSUPPORTED` only for the read-only part and leaving the rest to execution (D252); execution refuses the same constructs with the same rule first, `VIEW_QUERY` staying for the other refusals, so a View stored before the check fails as it would be refused now (D260). Pin clock values to one bound value per `find` (D211). When the provider rewrites the text (clock values, schema qualification), splice at the parser's reported locations and parse and check the result again.
- **Describe before reading.** Ask the Data source to check the View first (MongoDB `explain`, D212; PostgreSQL `SELECT * FROM (<view>) AS v LIMIT 0`, which also gives the columns the Client's filter and sort are translated against). A server error there is `INVALID_INPUT` (VIEW_QUERY).
- **Cross-Collection reads.** The Server's `authorize` hook checks the View's Collection only. If the format can read other containers (joins), escalate. PostgreSQL's ruling (Q3 (b)): joins allowed, access control by the privileges of the role the View runs as; a refusal (`42501`) is `ACCESS_DENIED`. That role is per connection, not per API user: the host grants it `SELECT` only on what it wants exposed, and the provider refuses a superuser or a role that bypasses row-level security. The Server's `authorize` still checks the View's Collection per user; system containers stay refused statically.
- **Bound the run.** A read-only transaction and a statement timeout (PostgreSQL: `READ ONLY`, `SET LOCAL statement_timeout`); a timeout is `UNSUPPORTED`, a limit on volume (principle 4).

### 5.7 References without a native form

See 4.10 Relationships. The driver split a dotted collection name in a DBRef into database and collection, so those references take the provider's own form. Check what your driver does with every part of a reference.

### 5.8 Snapshot reads

A `find` with a Matched Count reads twice (statistics, page). Without a snapshot, writes between the two make them disagree. MongoDB uses snapshot sessions on replica sets whatever the `transactions` option says (D210); standalone servers have none, a documented limit. PostgreSQL: one `REPEATABLE READ READ ONLY` transaction per such `find` (D239).

### 5.9 Tooling: duplicate copies and stale lock entries

- **Link-local duplicates.** [`scripts/link-local.sh`](../scripts/link-local.sh) links sibling checkouts (`../ecson`, `../estype`, `../unquery`) to test an unpublished translator. If the sibling's own `node_modules` keeps npm copies of `@ecson/*`, two copies of `@ecson/core` exist and unrelated tests fail with "no storage mapping for unknown-tag". Link every repository to the same ECSON checkout and check that `node_modules/@ecson/core` of both resolves to the same file. From a worktree, set `UNQUERY_DIR`, `ECSON_DIR` and `ESTYPE_DIR` together; unquery's packages have no per-package build, so build it with its root `bun run build`. The [2026-12-08 changelog](changelog/2026-12-08-mongodb.md) has the command order that worked.
- **Bun keeps old lock entries under a new range.** After raising `@unquery/mongodb` from `^0.2.0` to `^0.3.0`, `bun.lock` kept the 0.2.0 entry until it was removed by hand. After any range change, check the resolved version in `bun.lock`.
- **Unpublished dependencies.** Until the translator is on npm, `bun install --frozen-lockfile` fails (404) locally and in every workflow; `verify` installs nothing, so it does not notice. Publish the translator first.
- **Deno ignores `node:test` timeouts.** Use `timedTest` from [`test-support/harness.ts`](../test-support/harness.ts) for I/O tests; on Deno only the workflow timeout bounds a hung call.

### 5.10 Null versus missing

A Data source whose rows always have every column (SQL tables, Notion and Airtable records) cannot tell `{ a: null }` from `{}`. Do not pick a convention yourself: it changes what Clients see. Ask the author for your Data source, then record each consequence as a spec issue. The specs allow reading a Field without a value as `null`, consistently for every Resource of the Collection (`FIELDS_MISSING_AS_NULL`, S105). PostgreSQL's ruling (Q1 (b), D231): SQL `NULL` reads as `null` and every Resource carries every column of its table; a `null` written, a Field left out and a Merge Patch removal all store `NULL`. Consequences: a Resource written without a Field reads back with it as `null`; `exists` is always true on a column and `eq null` is `IS NULL` (translator `nullAs: "null"`), while a Field without a column is missing in every row (`unmapped: "missing"`); the Metadata hash covers the nulls (S111); vectors expecting an absent Field need `absentReadsAsNull` (D248, D249). Control members and system containers are not Fields: there `NULL` reads as absent (D235, D241). Keep the convention in one module (`src/nulls.ts`), so a later ruling changes one file.

### 5.11 Driver decoding and silent coercions

SQL drivers' default parsers lose precision: `pg` reads `jsonb` through `JSON.parse` (long numbers rounded), `numeric[]` through `parseFloat`, `timestamptz` truncated to milliseconds, `int8` as a string. Ask the driver for raw text (a type parser returning the text) and decode by the result's type OID with strict parsers of your own (D228, D230; `src/decode.ts`); fix the session settings the text forms depend on (`datestyle`, `timezone`, `extra_float_digits`, `bytea_output`, with `SET LOCAL`). Write the same way: bind every value as text with an explicit cast to the base type (`$1::varchar`, never `$1::varchar(3)`, whose cast truncates).

Typed stores also change values on assignment without an error: `varchar(n)` drops trailing spaces beyond `n`, `numeric(p,s)` rounds to `s` digits, `float4` rounds a double, `timestamptz(p)` with `p < 3` rounds milliseconds, `int4` from `float8` rounds, identifiers over 63 bytes are truncated. Check each per value in `prepare` against the column's type and modifier (`src/values.ts`) and fail `UNSUPPORTED` (Review Focus 1 of the PostgreSQL plan).

### 5.12 Cloud-only Data sources (what `@crud-api/notion` taught)

A Data source you cannot start in Docker (Notion, Airtable, a SaaS API) changes most of the mechanics above; the author's rulings of 2026-12-14 for Notion (crud D279 to D298) are the reference.

- **Credentials and a shared test workspace.** No `scripts/test-db.sh`: the author shares a test container (for Notion, one database) and a secret read from the environment (`NOTION_TOKEN`); every live run creates one run container inside it (`run-<timestamp>-<random>`), does everything there and trashes it at the end, with a sweep for the leftovers of crashed runs. Tests and the kit skip with a printed reason when the secret is absent; CI runs the offline suite on every push and the live suite on `workflow_dispatch` and a weekly schedule, every live step guarded by the secret and under a `concurrency` group (one live run at a time, since the rate limit is the author's). Never print the secret.
- **Settle the source's behaviour empirically first.** Documentation is silent on what matters (text matching, the order of empty values in sorts, dropped seconds, option name matching, result caps). Write a probe suite (`probes/run.ts`) that records each observation in a committed JSON file and fails `--check` when the source changed; cite the probes in the decisions (P1, P2, ...). The fake used offline must pass the same probes.
- **No locks, no transactions.** The catalog snapshot cannot be checked under a lock: reload it at the start of every operation (one request), write every column by ID with a payload shaped for the snapshot's type, and let the source refuse a drifted write (never coerce). Declare `transactions: false`, `conditionalWrite: false` and every Collection `atomic: false`: a write on several Resources that fails midway is partial (`WRITE_PARTIAL`), and `WRITE_ATOMIC_STRICT` is a `NEGOTIATION` in the core.
- **Provider-assigned IDs.** When the only unique keys are the source's (`RES_NO_IDS`, `generator: "provider"`, `clientIds: false`), a create with an `_id` is a `NEGOTIATION` in the core and composite keys are not offered. Kit vectors and notebooks seed fixtures with fixed `_id`s: pass `assignedIds: true` to the kit (D299) and `--var assignedIds=true` to the notebooks (D300, a Server variable of the runner), which seed without the IDs and swap the assigned ones in; what still cannot run (a case writing an ID of its own, one depending on an ID's value) skips with a reason starting `assignedIds: `.
- **Native or `UNSUPPORTED`.** The author ruled for Notion (and it is the family's default for any source whose evaluation differs from the spec's): a filter or sort runs in the source exactly as the spec defines it or fails `UNSUPPORTED` in `prepare`, statically; no in-memory filtering or sorting, no opt-in (`sortInMemoryLimit` is for sources that can hand back a bounded candidate set exactly, such as a SQL table under a Collation the spec's comparison equals). Text comparisons that ignore case or trailing spaces are not exact: they wait for a declared collation (the `collation` keyword of the Schema extension).
- **Rate limits and transient unavailability.** Pace requests evenly below the documented rate, retry 429 and 529 after `Retry-After` with exponential backoff, and give up with `INTERNAL` after a bounded number of retries (Base has no code for it: S114). Count requests and retries in tests and print them: a kit or notebook run against a cloud source costs one request per page of 100 results, per count, per document, and the full kit may take hours; run a smoke subset (the first case of every rule code) by default and the full kit on dispatch.
- **Native times at minute precision.** When `_meta.events.created` and `updated` come from the source's own times and identities, say so in the README: the precision (Notion keeps the minute) and the author (the source's user, not the Client's identity; S113). Edits made in the source by hand move those times without updating `_meta.version` or `_meta.hash` (S116): state that `_meta` reads as stored until the author rules.
- **Empty values the source cannot tell apart.** Beyond `NULL` (5.10): `""` and empty text, `[]` and an empty multi-value, an unset checkbox and `false`, a status reset to its default. Read the type's empty value, refuse `null` where the source cannot store it, and keep the convention in one module so a ruling changes one file (Notion: `src/nulls.ts`, D285; S115).
- **Exact reads of values other tools wrote.** Formatted text another tool wrote reads back as its plain text; a value in a property type the provider does not map fails the read. Say which types are not mapped.
- **Notebooks without DDL.** Provision typed containers on the first POST through the storage's `beforeRequest` hook (4.12, D307), never in the provider's normal path.
- **Columns a feature needs in a user's container** follow 4.16: name them in the error, offer the idempotent setup function and CLI, never add them silently.

## 6. The test database script

[`scripts/test-db.sh`](../scripts/test-db.sh) starts the Data source with Docker, public images only, nothing built. CI runs the same script, so a local run starts exactly what CI starts.

```sh
scripts/test-db.sh mongodb up replica-set       # idempotent; prints CRUD_MONGODB_URL=...
export CRUD_MONGODB_URL="$(scripts/test-db.sh mongodb url replica-set)"
scripts/test-db.sh mongodb down                 # every topology of the provider
```

Containers are named `crud-test-<provider>-<topology>` and use their own host ports (MongoDB: 27117 standalone, 27118 replica set; PostgreSQL: 25432), so topologies run side by side without touching a Data source you run yourself (D227).

Adding a provider is one branch of the `configure` function's `case`. PostgreSQL's (D246):

```sh
    postgres)
      topologies="standalone"
      topology=${topology:-standalone}
      env_var=CRUD_POSTGRES_URL
      image=postgres:18
      container_port=5432
      case "$topology" in
        standalone) host_port=25432 ;;
        *) fail "unknown postgres topology '$topology' (standalone)" ;;
      esac
      docker_args="-e POSTGRES_PASSWORD=crud -e POSTGRES_DB=crud"
      url="postgresql://postgres:crud@localhost:$host_port/crud"
      ready() {
        wait_for in_container pg_isready -h 127.0.0.1 -U postgres -d crud
        in_container psql -h 127.0.0.1 -U postgres -d crud -v ON_ERROR_STOP=1 -q -c \
          "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'crud_views') THEN CREATE ROLE crud_views LOGIN PASSWORD 'crud_views' NOSUPERUSER NOBYPASSRLS; END IF; END \$\$" >/dev/null
      }
      ;;
```

`ready` must block until the Data source accepts connections and run any one-time setup idempotently. MongoDB's replica set: `rs.initiate` once, then wait for PRIMARY. PostgreSQL: `pg_isready` over TCP (`-h 127.0.0.1`), because the image's first start runs a temporary server on the Unix socket only; then the non-superuser role native SQL Views run as, created only when missing. Pin the image to the version your parser or driver supports: `postgres:18` because `libpg-query` 18 parses the 18 grammar; PostgreSQL 19 becomes a later topology once the parser ships it. Update the usage text and the header comment's provider list.

## 7. Decisions, spec issues and escalation

- **Decisions** ([`docs/decisions.md`](decisions.md)): a choice the specs leave to the implementation. One bullet per decision under a dated `##` section for the work: `- **D227 Title (RULE_CODES; Snn).** Body.` Take the next free number (check the file; numbers may have gaps), cite it in code next to the behaviour (`// D195: ...`), and supersede rather than edit an integrated decision (D224 supersedes D208). Decisions about a translator in another repository go to that repository's file, in its numbering (section 3).
- **Spec issues** ([`docs/spec-issues.md`](spec-issues.md)): an ambiguity, contradiction or gap in the specs themselves. `## Snn Title` with **Rule**, **Problem**, **Interpretation** (the most conservative reading, which the code follows, cited as `Snn` with the rule code), **Proposal**, **Status**. MongoDB raised S98 to S104: a value no form holds (S98), references without a native form (S99), schema changes outside transactions (S100), object queries in code-like formats (S101), one format list for Search Queries and Views (S102), Resources above a Data source limit (S103), exactness depending on stored data (S104). The author resolved S98 to S103 by editing rules and S104 without a spec change. PostgreSQL's start at S105 (null versus missing); unquery's own are in its repository (S39).
- **Stop and escalate** to the coordinator, instead of interpreting, when:
  - the answer changes what Clients see (what matches, what fails and with which code, what is returned);
  - the only exact solution needs a data-dependent refusal, a scan before reading, or a new capability declaration;
  - the Data source cannot tell apart two things the model distinguishes (null versus missing, section 5.10), or a native format can read past the Server's `authorize` (section 5.6);
  - a vector or kit rule seems wrong (not just implicit);
  - a principle of section 2 seems to conflict with another.
  Record the `Snn` with the conservative interpretation, implement that, and say it in the report. The author decides; S104 shows why: the first interpretation (D208) was rejected.

## 8. Definition of done

- Conformance kit: 0 failed on every topology; every skip has a `SKIP_REASONS` entry naming a configuration or (typed stores) a content the Data source cannot honour, and the run fails on any other skip.
- HTTP notebooks: 0 failures, 0 unexpected skips, with and without `--clock`, on every topology; any provider-specific outcome listed in `EXPECTED_OUTCOMES` with its reason.
- Typed Data source: catalog drift tested (a concurrent type change between `collection()` and `execute` writes nothing); the null convention ruled by the author, isolated in one module, its consequences recorded as spec issues; silent coercions refused per value.
- A path-filtered CI workflow starting the Data source with `scripts/test-db.sh`.
- `bun install --frozen-lockfile && bun run verify` green (Node, Bun and Deno) without the Data source's URL; the package tests green with it on every runtime.
- README with the conformance tables and limitations, where `_meta` lives and the permissions each feature needs (with the exact commands); decisions, spec issues, session changelog, `CHANGELOG.md` entry; branch rebased on `main`; nothing pushed or published.

## Checklist

- [ ] Plan written, decisions pre-numbered (each repository in its own numbering), open questions listed, translator location agreed with the coordinator
- [ ] Package scaffolded from memory; driver and identity-sensitive libraries as peers and devDependencies of the package, never the root
- [ ] `scripts/test-db.sh` branch and `test/support.ts` (cloud-only source: shared test container, run pages trashed at the end, probe suite with `--check`; section 5.12)
- [ ] Every ECSON tag: native, downgraded with a Warning, or `UNSUPPORTED`; reads exact (raw text decoded by type, no driver parsers)
- [ ] Data source limits and silent coercions checked in `prepare`
- [ ] Typed store: catalog snapshot loaded in `collection()`, drift checked under the lock in `execute`
- [ ] Typed store: null convention ruled by the author, isolated, spec issues recorded
- [ ] Resource IDs, composite keys, no ID twins, no loose-equality key types
- [ ] Filters exact by construction, compared with the evaluator on mixed data
- [ ] Sorting exact (native, in memory, or `UNSUPPORTED`), pagination, Matched Count, projection
- [ ] Transactions detected; degraded paths explicit; snapshot reads
- [ ] System Collections `@schema`, `<collection>/@views`, `@operations` (typed store: fixed containers)
- [ ] Setup of existing Data sources (section 4.16): error naming what is missing, idempotent setup function, CLI, opt-in `autoSetup`, created Collections set up automatically
- [ ] Managed `_meta` storage in a typed store; Relationships storage; own schema hooks if any; native View format if any (section 5.6)
- [ ] Kit: 0 failed, every skip justified in `SKIP_REASONS` (typed store: provisioning, `absentReadsAsNull` if needed)
- [ ] Notebooks: 0 failures (with and without `--clock`); typed store: DDL fixture, fixed prefix, `EXPECTED_OUTCOMES` with reasons
- [ ] CI workflow, path-filtered, on `scripts/test-db.sh` (cloud-only source: offline on push, live on dispatch and schedule, skipped without the secret, one live run at a time)
- [ ] README (with where `_meta` lives and the permissions each feature needs), decisions, spec issues, changelog; burned npm versions checked with the coordinator before a first publication
- [ ] `bun install --frozen-lockfile && bun run verify` green; rebased; not pushed
