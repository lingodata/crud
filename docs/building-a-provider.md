# Building a CRUD API provider

How to add a provider: the package that stores Resources in a Data source (PostgreSQL, Notion, ...) and lets the core of the reference implementation run every CRUD API operation on it. It distils what the first real provider, [`@crud-api/mongodb`](../packages/mongodb), and its filter translator `@unquery/mongodb` (the [unquery repository](https://github.com/lingodata/unquery), `packages/mongodb`) taught. Read it before writing code; the project skill [`.claude/skills/crud-provider`](../.claude/skills/crud-provider/SKILL.md) is its checklist.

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
2. [`packages/mongodb`](../packages/mongodb) (`src/`, about 3500 lines in 15 files: one concern per file, `values.ts`, `keys.ts`, `filter.ts`, `sort.ts`, `find.ts`, `transaction.ts`, `schema.ts`, `views.ts`, `testing.ts`...): how a real Data source maps onto the same contract. Its [README](../packages/mongodb/README.md) is the template for yours.

## 2. Family principles that bind every provider

These come from the specs and the author's decisions. They are not negotiable; a provider that cannot meet one fails explicitly.

1. **Never match more than asked.** A filter, ID lookup or uniqueness check that returns one extra Resource is a bug, even if rare.
2. **Never approximate.** A value, filter, sort or View the Data source cannot handle exactly fails with `UNSUPPORTED` (UnQuery `PROVIDER_EXACT_OR_FAIL`), unless a rule names another outcome (a downgrade with `TYPE_DOWNGRADED` under `REPR_DOWNGRADE`).
3. **Fail explicitly, early.** `UNSUPPORTED` in `prepare` whenever the reason depends only on the input; never after a partial write.
4. **Refusals never depend on stored data.** Whether a request is refused is decided from the request and the provider's configuration alone. Scanning the data first to decide was tried (D208) and rejected by the author (S104, D224): make the translation exact by construction instead.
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

Where it lives: unquery D48 removed the PostgreSQL and Notion translators from the unquery repository ("they return together with the CRUD provider of each source"); D50 brought the MongoDB one back into unquery. Their last state is the git tag `translators-0.1.2` of the unquery repository (`packages/postgres`, `packages/notion`). Ask the coordinator where a new translator goes before creating it.

## 4. Step by step

The order below is the one that worked for MongoDB ([plan](superpowers/plans/2026-12-08-mongodb-provider.md)). Each step is test-first: a failing test, the implementation, a commit (`feat(<provider>): ...`). Integration tests run against a real Data source started by [`scripts/test-db.sh`](../scripts/test-db.sh) and skip without its URL.

### 4.1 Plan

Write `docs/superpowers/plans/<date>-<provider>-provider.md` modelled on the MongoDB plan: Goal, Architecture, Tech Stack, Spec pointers, Global Constraints, Review Focus (the 4 or 5 riskiest areas, each tied to a test), the decisions the plan takes (pre-numbered `Dnn`), the file structure, then tasks with exact files, interfaces and steps. Isolate anything blocked by an outside dependency (an unpublished translator) in its own task, with a stub that fails `UNSUPPORTED` until then.

### 4.2 Scaffold and test database

1. Copy `packages/memory`'s `package.json` and tsconfigs: ESM only, `engines.node >= 24`, `sideEffects: false`, the `@crud-api/source` export condition, a `conformance` declaration in `src/conformance.ts`.
2. The driver is a dependency of the provider only, never of the root. Make it, and any library whose classes the provider recognizes by identity (the driver's value classes, `@ecson/bson`), a **peer** dependency, plus a devDependency of the workspace (D217): two installed copies make `instanceof` fail.
3. Wire the package into the monorepo, beside `packages/mongodb`: its `tsconfig.build.json` in the root `build` script (a hand-written `tsc -b` list), a `paths` entry in the root `tsconfig.json`, the README package list. Workspaces, test globs and `scripts/release.ts` pick it up by themselves.
4. Add the Data source to [`scripts/test-db.sh`](../scripts/test-db.sh) (section 6) and write `test/support.ts` (URL from the env var, `skipReason`, a fresh database per test file, cleanup).

### 4.3 Native storage of every ECSON type

Map every ECSON tag the Data source can hold to a native type (`REPR_NATIVE_STORAGE`); store the others in plain JSON form with a `TYPE_DOWNGRADED` Warning (`REPR_DOWNGRADE`); fail `UNSUPPORTED` when neither form is exact (S98). Declare the native set in `capabilities.nativeTypes` and export it (`MONGO_NATIVE_TAGS`). Check a round trip per value, not per type: MongoDB stores a regexp only with flags it knows, a `bigint` only within int64, `-0` only as a double (D192). Reads are exact too: a stored value with no host form fails, it is never coerced. Check the Data source's limits in `prepare`, before any write (section 5.4). File: `src/values.ts`.

### 4.4 Resource IDs, composite keys included

Decide where the Collection's key lives natively (D194): MongoDB's `_id` holds the string ID, or a document with exactly the key members in key order for a composite key inside `_id`, or the canonical ID text for a top-level composite key (never returned in Resources). Make composite IDs deterministic, refuse stored records whose key does not follow the convention instead of missing them, and make provider-internal key columns invisible to filters and sorts (they read as missing). Files: `src/keys.ts`, `src/names.ts`.

### 4.5 Writes and reads by ID

`insert`, `replace`, `remove`, `findByIds` with memory's semantics: duplicate key is `CONFLICT`, `ifVersion` compare-and-set if `conditionalWrite`, provider- or core-generated IDs. An ID lookup must not reach a "twin" the Data source considers equal (MongoDB's `_id: 5` matches `5n`; D205 adds type conditions).

### 4.6 Filters exact by construction

Through the translator (section 3). Order of checks in `prepare` (D207): declared `operators`, the core's operand checks (`INVALID_INPUT`), the provider's exactness checks, then translation. Every comparison uses the Data source's binary/simple collation. Test each operator against the evaluator on mixed data.

### 4.7 Sorting, pagination, counts, projection

Sorting must give the spec's order (`SORTING_TYPES`, `SORTING_SAME_TYPE`, `SORTING_ARRAY_PATH`). MongoDB (D195): native sort only when every matched value has a type whose native order equals the spec's, otherwise an exact in-memory sort with the core's `compareResources` up to `sortInMemoryLimit`, otherwise `UNSUPPORTED`; paths that cross an array report `SORT_ARRAY_PATH` over every matched Resource, not only the page. Cursors may be an opaque offset (D196, as memory's D41). The Matched Count and the page must agree (section 4.8). Projection push-down is optional; the core applies it again.

### 4.8 Transactions and snapshot reads

Detect transactions at creation (MongoDB runs `hello`: replica set or `mongos`), and degrade explicitly when absent: no atomic writes of several Resources (`UNSUPPORTED` under the strict preference), no implicit-collection undo, no schema change that needs one (D197). `transaction(fn)` runs `fn` once (never re-runs user code); a write conflict is a plain `Error` (`INTERNAL`). If a `find` reads more than once (statistics pass, page), read one snapshot where the Data source has them (D210); where it has none, document the limit.

### 4.9 System storage follows CRUD itself

The Schema, Views and Async extensions keep their documents as Resources of system Collections, read and written through the same primitives (design 6.10, D6): `@schema`, `<collection>/@views`, `@operations`. Declare `systemCollections: true` and map them to native containers of the same name in the same database (D198); leave them out of `listCollections`; a never-created one reads as empty. Store their values natively like any Resource.

### 4.10 Extensions

- **Metadata**: `_meta` is computed by the extension; its content hash covers the Resource as the provider stores it, so `nativeTypes` matters, and its vectors need `$date` and `$rel` stored natively (D124).
- **Relationships**: its vectors need `$rel` stored natively (`nativeTypesIncluding`), and every `$rel` form must be stored. A Data source without a reference type stores a form of the provider's own built from native values, unambiguous and read back identically (`REL_FIELD`, S99; MongoDB: a DBRef for a single-id reference, `{ $rel: payload }` otherwise, D193). Give the translator the same mapping.
- **Schema**: needs `listCollections` (data Collections only, never system names). Own schema only when the Data source has one. Implement `ProviderSchemaHooks` (`ownSchema`, `acceptsDbType`, `inferDbType`, `convertValue`, `deriveSchema`) and `applySchema`, with a `dbType` vocabulary of the Data source (D199, D213). The schema write and the native schema change must be one Data source operation (`SCHEMA_SOURCE_APPLY`, S100); never drop the native schema (`SCHEMA_SOURCE_DELETE`).
- **Views**: a native format, if the Data source has a query language worth exposing, declared in `viewFormats` (D200, D203). See section 5.6. Declare `nativeCombination` for what the provider applies to the View's items.
- **Async**: nothing beyond `@operations` and, optionally, `ctx.progress` in `execute`.

### 4.11 Conformance kit

The kit (`@crud-api/conformance`, [`packages/conformance`](../packages/conformance), vectors in [`conformance/vectors`](../conformance/vectors)) runs every engine and native-storage case on a fresh provider per case. Write two files, modelled on MongoDB's:

- [`test/kit-config.ts`](../packages/mongodb/test/kit-config.ts): a factory from a case's `options.provider` to your provider options, returning `null` only for configurations the Data source cannot honour, and `SKIP_REASONS`, a closed list of those configurations with the reason for each (D201).
- [`test/conformance.test.ts`](../packages/mongodb/test/conformance.test.ts): `defineProviderConformance` registers one test per case (with `timedTest`), and a report test calls `runProviderConformance`, fails on any skip whose reason is not in `SKIP_REASONS` and prints the counts per reason; each case's database is dropped after it.

Fix loop: for each failure, a minimal regression test in the owning test file, then the fix. A failure that reveals a kit or vector assumption (vectors written against memory's defaults) is fixed in the kit with its own decision (D214); that is not weakening the kit. A provider limit the kit cannot exercise gets a simulation option in memory (like `integers: "int64"`, D218), listed in `CONFIGURABLE_MEMBERS`, and a `SKIP_REASONS` entry.

### 4.12 HTTP notebooks

The httpyac notebooks run against the reference Server on your provider. Add the provider to `REFERENCE_PROVIDERS` and `startReferenceServer` in [`scripts/notebooks-server.ts`](../scripts/notebooks-server.ts), through a `<provider>Storage()` that imports a helper under `packages/<provider>/test/` lazily (the root never imports the driver; see [`notebooks-provider.ts`](../packages/mongodb/test/notebooks-provider.ts): a fresh database, implicit Collections, the provider as its own system storage, a `release` that drops it), a `notebooks:<provider>` script in the root `package.json`, and the expected `--provider` error text in `scripts/http-notebooks.test.ts`. Run `bun run notebooks:<provider>` and `-- --clock`.

### 4.13 CI job

A workflow `.github/workflows/<provider>.yml` like [`mongodb.yml`](../.github/workflows/mongodb.yml): one job per topology, each starting the Data source with `scripts/test-db.sh <provider> up <topology> >> "$GITHUB_ENV"`, then the package tests on Node, Bun and Deno and the notebooks. Selective by path: the provider, core, conformance, vectors, specs, notebook scripts, `scripts/test-db.sh`, `test-support`, root manifest, lockfile, the workflow itself. 30-minute job timeout. The main `ci.yml` stays unchanged: integration tests skip without the URL.

### 4.14 README, decisions, release

- README modelled on MongoDB's: install, usage, options, capabilities by topology, values table, IDs, sorting, filters, transactions, system Collections, own schema, Views, conformance (pass/fail/skip table and the skip-reason table), limitations.
- Decisions, spec issues, session changelog and `CHANGELOG.md` entry (section 7).
- Release is the coordinator's ([`release.yml`](../.github/workflows/release.yml), npm trusted publishing; a package's first publication needs the author): publish the translator first, then `bun install` to write `bun.lock`, check `bun install --frozen-lockfile`, then the provider. A provider change that bumps the core's 0.x minor forces patch releases of every package depending on it (D187, D216). Burned versions go to `DENIED_VERSIONS` in `scripts/release.ts`.

### 4.15 When a provider leaves the monorepo (D202)

It stays here unless one of these holds: its CI needs more than service containers or public images and a few minutes; its release cadence must differ from the core's; its dependencies conflict with the workspace. Then it moves to its own repository, keeping the kit and the notebooks as its acceptance tests.

## 5. Pitfalls MongoDB revealed

Each of these will come back in some form with the next Data source. Ask the question for yours before coding the step.

### 5.1 Numeric type families and cross-type comparison

MongoDB compares int32, int64, double and Decimal128 as one family: `5` matches `5n` and `5.0` decimal, in filters and in `_id` lookups. The model keeps `number`, `bigint` and decimals apart (`NO_COERCION`). Fix by construction (D224, unquery D53): a number operand matches only int/double, a `bigint` only long, a decimal only decimal; `ne`/`nin` are the complement of the exact `eq`/`in`. PostgreSQL: `numeric`, `bigint` and `double precision` columns compare across types, and JSONB numbers are one type. Decide where the ECSON type lives.

### 5.2 Regex matching non-strings

MongoDB's `$regex` also matches stored regular expression values. `like` and `regex` match strings only: restrict by type. Also check the regex dialect (UnQuery passes patterns through; know what the Data source's engine does with them).

### 5.3 Array element semantics

MongoDB traverses arrays implicitly: `{ f: { $eq: 5n, $type: "long" } }` matches `[5, 7n]` because each condition can hold for a different element. Conditions on the same element need `$elemMatch` (D224). `{ "a.b": null }` does not match the arrays where the model reads `a.b` as missing, so it is refused (D207). Sort keys must not traverse arrays (`SORTING_ARRAY_PATH`). Native order differs for arrays, objects and binary values (D195).

### 5.4 Limits of the Data source

Document size (16 MiB, checked again with the provider's own `_id`), depth (100 levels, counting the document), integer width (int64), lone surrogates and U+0000 in names, server-rewritten values (empty timestamps, binary subtype 7). Check each in `prepare` with the Data source's documented limit, not a configurable default, and fail `UNSUPPORTED` before writing (`REPR_NATIVE_STORAGE`, S103). The Server's own depth limit is checked first and stays `INVALID_INPUT`.

### 5.5 Schema changes outside transactions

MongoDB runs no `collMod` or `create` inside a transaction. The `@schema` Resource of an own-schema Collection is kept inside the native validator (its `$comment`), so the schema write and the native change are one command (D199, S100); mixed writes in the same transaction fail `UNSUPPORTED`; the remaining race is documented. MongoDB also refuses `create` and `explain` inside a snapshot transaction, so implicit creation uses a placeholder insert and delete. PostgreSQL runs DDL inside transactions, which should make this simpler; check each statement (some, such as `CREATE INDEX CONCURRENTLY`, cannot).

### 5.6 Native query formats whose strings are code

In an aggregation pipeline a string is often code (`"$field"`, `"$$NOW"`), so a View template cannot put a bound value where a string goes. MongoDB binds each value by position (`{ $eq: v }` in query context, `{ $literal: v }` in expressions; D209), refuses object queries (S101), allows a fixed list of stages, refuses non-deterministic operators (a `find` reads a View more than once), pins clock values once per `find` (D211), and asks the server to parse and plan the View before reading (`explain`, D212). SQL has native bound parameters (`$1`): use them, never splice text, and still refuse what is not read-only.

### 5.7 References without a native form

See 4.10 Relationships. The driver split a dotted collection name in a DBRef into database and collection, so those references take the provider's own form. Check what your driver does with every part of a reference.

### 5.8 Snapshot reads

A `find` with a Matched Count reads twice (statistics, page). Without a snapshot, writes between the two make them disagree. MongoDB uses snapshot sessions on replica sets whatever the `transactions` option says (D210); standalone servers have none, a documented limit. PostgreSQL: one `REPEATABLE READ` transaction per such `find`.

### 5.9 Tooling: duplicate copies and stale lock entries

- **Link-local duplicates.** [`scripts/link-local.sh`](../scripts/link-local.sh) links sibling checkouts (`../ecson`, `../estype`, `../unquery`) to test an unpublished translator. If the sibling's own `node_modules` keeps npm copies of `@ecson/*`, two copies of `@ecson/core` exist and unrelated tests fail with "no storage mapping for unknown-tag". Link every repository to the same ECSON checkout and check that `node_modules/@ecson/core` of both resolves to the same file. From a worktree, set `UNQUERY_DIR`, `ECSON_DIR` and `ESTYPE_DIR` together; unquery's packages have no per-package build, so build it with its root `bun run build`. The [2026-12-08 changelog](changelog/2026-12-08-mongodb.md) has the command order that worked.
- **Bun keeps old lock entries under a new range.** After raising `@unquery/mongodb` from `^0.2.0` to `^0.3.0`, `bun.lock` kept the 0.2.0 entry until it was removed by hand. After any range change, check the resolved version in `bun.lock`.
- **Unpublished dependencies.** Until the translator is on npm, `bun install --frozen-lockfile` fails (404) locally and in every workflow; `verify` installs nothing, so it does not notice. Publish the translator first.
- **Deno ignores `node:test` timeouts.** Use `timedTest` from [`test-support/harness.ts`](../test-support/harness.ts) for I/O tests; on Deno only the workflow timeout bounds a hung call.

## 6. The test database script

[`scripts/test-db.sh`](../scripts/test-db.sh) starts the Data source with Docker, public images only, nothing built. CI runs the same script, so a local run starts exactly what CI starts.

```sh
scripts/test-db.sh mongodb up replica-set       # idempotent; prints CRUD_MONGODB_URL=...
export CRUD_MONGODB_URL="$(scripts/test-db.sh mongodb url replica-set)"
scripts/test-db.sh mongodb down                 # every topology of the provider
```

Containers are named `crud-test-<provider>-<topology>` and use their own host ports (MongoDB: 27117 standalone, 27118 replica set), so topologies run side by side without touching a Data source you run yourself (D227).

Adding a provider is one branch of the `configure` function's `case`. For PostgreSQL it would look like this (a sketch, not yet in the script):

```sh
    postgresql)
      topologies="standalone"
      topology=${topology:-standalone}
      env_var=CRUD_POSTGRESQL_URL
      image=postgres:17
      container_port=5432
      case "$topology" in
        standalone) host_port=25432 ;;
        *) fail "unknown postgresql topology '$topology' (standalone)" ;;
      esac
      docker_args="-e POSTGRES_PASSWORD=crud -e POSTGRES_DB=crud"
      url="postgresql://postgres:crud@localhost:$host_port/crud"
      ready() {
        wait_for in_container pg_isready -U postgres -d crud
      }
      ;;
```

`ready` must block until the Data source accepts connections and run any one-time setup idempotently (MongoDB's replica set: `rs.initiate` once, then wait for PRIMARY). Update the usage text and the header comment's provider list.

## 7. Decisions, spec issues and escalation

- **Decisions** ([`docs/decisions.md`](decisions.md)): a choice the specs leave to the implementation. One bullet per decision under a dated `##` section for the work: `- **D227 Title (RULE_CODES; Snn).** Body.` Take the next free number (check the file; numbers may have gaps), cite it in code next to the behaviour (`// D195: ...`), and supersede rather than edit an integrated decision (D224 supersedes D208).
- **Spec issues** ([`docs/spec-issues.md`](spec-issues.md)): an ambiguity, contradiction or gap in the specs themselves. `## Snn Title` with **Rule**, **Problem**, **Interpretation** (the most conservative reading, which the code follows, cited as `Snn` with the rule code), **Proposal**, **Status**. MongoDB raised S98 to S104: a value no form holds (S98), references without a native form (S99), schema changes outside transactions (S100), object queries in code-like formats (S101), one format list for Search Queries and Views (S102), Resources above a Data source limit (S103), exactness depending on stored data (S104). The author resolved S98 to S103 by editing rules and S104 without a spec change.
- **Stop and escalate** to the coordinator, instead of interpreting, when:
  - the answer changes what Clients see (what matches, what fails and with which code, what is returned);
  - the only exact solution needs a data-dependent refusal, a scan before reading, or a new capability declaration;
  - a vector or kit rule seems wrong (not just implicit);
  - a principle of section 2 seems to conflict with another.
  Record the `Snn` with the conservative interpretation, implement that, and say it in the report. The author decides; S104 shows why: the first interpretation (D208) was rejected.

## 8. Definition of done

- Conformance kit: 0 failed on every topology; every skip has a `SKIP_REASONS` entry naming a configuration the Data source cannot honour, and the run fails on any other skip.
- HTTP notebooks: 0 failures, 0 unexpected skips, with and without `--clock`, on every topology.
- A path-filtered CI workflow starting the Data source with `scripts/test-db.sh`.
- `bun install --frozen-lockfile && bun run verify` green (Node, Bun and Deno) without the Data source's URL; the package tests green with it on every runtime.
- README with the conformance tables and limitations; decisions, spec issues, session changelog, `CHANGELOG.md` entry; branch rebased on `main`; nothing pushed or published.

## Checklist

- [ ] Plan written, decisions pre-numbered, translator location agreed with the coordinator
- [ ] Package scaffolded from memory; driver and identity-sensitive libraries as peers
- [ ] `scripts/test-db.sh` branch and `test/support.ts`
- [ ] Every ECSON tag: native, downgraded with a Warning, or `UNSUPPORTED`; reads exact
- [ ] Data source limits checked in `prepare`
- [ ] Resource IDs, composite keys, no ID twins
- [ ] Filters exact by construction, compared with the evaluator on mixed data
- [ ] Sorting exact (native, in memory, or `UNSUPPORTED`), pagination, Matched Count, projection
- [ ] Transactions detected; degraded paths explicit; snapshot reads
- [ ] System Collections `@schema`, `<collection>/@views`, `@operations`
- [ ] Relationships storage; own schema hooks if any; native View format if any
- [ ] Kit: 0 failed, every skip justified in `SKIP_REASONS`
- [ ] Notebooks: 0 failures (with and without `--clock`)
- [ ] CI workflow, path-filtered, on `scripts/test-db.sh`
- [ ] README, decisions, spec issues, changelog
- [ ] `bun install --frozen-lockfile && bun run verify` green; rebased; not pushed
