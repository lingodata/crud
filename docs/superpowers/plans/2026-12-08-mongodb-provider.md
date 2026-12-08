# `@crud-api/mongodb` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the first real provider of the CRUD API, `@crud-api/mongodb` 0.1.0: the whole provider contract of `@crud-api/core` on MongoDB 8 (Base, Metadata, Relationships, Schema with `$jsonSchema`, Views with aggregation pipelines, Async, system Collections), exact or failing explicitly, passing the provider conformance kit and the HTTP notebooks.

**Architecture:** one package `packages/mongodb` that mirrors `@crud-api/memory` (`createMemoryProvider` is the model for every contract detail) but keeps state in MongoDB through the official `mongodb` driver. `prepare` stays pure (value mapping, filter translation with `@unquery/mongodb`, pipeline building); `execute` runs driver calls, inside a client session transaction when one is open. Sorting follows Base `SORTING_TYPES` exactly: natively with computed sort keys when every matched value is of a type whose MongoDB order equals the spec, otherwise by an exact in-memory sort under a bound, otherwise `UNSUPPORTED`.

**Tech Stack:** TypeScript 7 (erasable syntax), Bun workspaces, `node:test` through `test-support/harness.ts`, `mongodb` driver 7.10 (bson 7), `@ecson/core` 0.2.0, `@ecson/bson` 0.2.0, `@unquery/core` 0.2.0, `@unquery/mongodb` 0.2.0 (sibling checkout through `scripts/link-local.sh` until published), Docker `mongo:8`.

**Spec:** `docs/superpowers/specs/2026-11-30-crud-reference-implementation-design.md` (sections 6, 6.10, 7.4, 7.5, 10.4) and the rules in `specs/*/sections/*.md`. Reference provider: `packages/memory/src/memory.ts`. Kit: `packages/conformance/src/{kit,engine,requirements,checks}.ts`, kit config mapping example: `conformance/runner/memory-config.ts`.

## Global Constraints

- Package `@crud-api/mongodb`, version `0.1.0`, Apache-2.0, ESM only, `engines.node >= 24`, `sideEffects: false`, `files: ["dist", "README.md", "LICENSE"]`, exports with the `@crud-api/source` condition exactly as `packages/memory/package.json`.
- Dependencies of `@crud-api/mongodb`: `"@crud-api/core": "workspace:^"`, `"@ecson/bson": "^0.2.0"`, `"@unquery/core": "^0.2.0"`, `"@unquery/mongodb": "^0.2.0"`, `"mongodb": "^7.10.0"`; peer `"@ecson/core": "^0.2.0"`. The `mongodb` driver is a dependency of this package only (never of the root or another package; the root may not list it either).
- Never approximate (UnQuery `PROVIDER_EXACT_OR_FAIL`, design principle 5, the author's rule): anything MongoDB cannot do exactly fails with a `CrudError` (`UNSUPPORTED` unless a rule names another code), in `prepare` whenever the condition depends only on the input.
- `prepare` is pure, synchronous, without I/O, and returns a frozen object (the kit's "prepare purity" check).
- Every string sort or comparison the provider asks MongoDB for runs with `collation: { locale: "simple" }`, so a collection default collation never changes the order.
- MongoDB integration tests run only when `CRUD_MONGODB_URL` is set (`mongodb://localhost:27117` standalone, `mongodb://localhost:27118/?replicaSet=rs0&directConnection=true` replica set locally); without it they are skipped with the reason `CRUD_MONGODB_URL not set`. Each test file uses its own databases named `crud_test_<random>` and drops them.
- Code, comments, commits, docs in English. Commits small, Conventional Commit style as in `git log` (`feat(mongodb): ...`, `test(mongodb): ...`, `docs: ...`), each ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No push, no publish.
- Comment density and naming as in `packages/memory/src/memory.ts`: rule codes in comments, `Decision:` comments for choices, `Dnnn` references to `docs/decisions.md`.
- Decisions go to `docs/decisions.md` under a new section `## \`@crud-api/mongodb\` (2026-12-08)` numbered from **D190**; spec gaps go to `docs/spec-issues.md` numbered from **S98**, with the format Rule / Problem / Interpretation / Proposal / Status.

## Review Focus

1. A string with a lone surrogate (`"\uD800"`), a Field name with U+0000, or a `bigint` outside int64: MongoDB would store something else (U+FFFD, a cut name, a double). Each must fail in `prepare` (Task 3 tests).
2. A sorted `list` whose sort Field holds objects, arrays, bytes or references in some matched Resource: MongoDB's native order differs (arrays by min element, objects field by field, binData by length). The result must equal `compareResources` of the core (Task 5 tests with mixed-type fixtures).
3. Composite `_id` objects written with members in another order than the key: MongoDB `_id` equality is order sensitive, so the same Resource ID would match nothing or duplicate. The provider builds `_id` in key order and reads by dotted paths (Task 4 tests).
4. A View pipeline written by a Client with `$out`, `$merge`, `$lookup`, `$function` or `$where` anywhere (also nested in `$facet` or expressions): it must fail before any I/O (Task 9 tests).
5. A schema write for a Collection with its own schema racing nothing: the validator and the `@schema` Resource change in one `collMod` or not at all, and an incompatible stored document fails with `SCHEMA_INCOMPATIBLE` changing nothing (Task 10 tests).

---

## Decisions this plan takes (to record in `docs/decisions.md`, Task 14)

- **D190 Package and dependencies.** `@crud-api/mongodb` 0.1.0 in this monorepo; the driver only here; value classes of the driver at the boundary, `@ecson/bson` classes on the host side (BSON-only types decode through the Server's codec, so a codec without the BSON set reads them as `UnknownTag`).
- **D191 Async test harness.** `TestHarness.seed` may return `Promise<void>` and `snapshot` `Promise<Resource[] | undefined>` (a Data source does I/O); the kit awaits both. `@crud-api/core` 0.9.0 and `@crud-api/conformance` 0.10.0, not published.
- **D192 Value mapping (REPR_NATIVE_STORAGE).** Native tags: `$number`, `$bigint` (int64 range), `$date` (valid dates), `$regexp` (flags within `imsu`), `$bytes` (binData subtype 0), `$rel`, `$oid`, `$numberDecimal`, `$binary` (subtypes 1 to 255), `$timestamp`, `$minKey`, `$maxKey`. Integers within int32 are Int32, other numbers Double (`-0` a Double). Per-value exceptions: a regexp with other flags, an invalid date and a `$binary` of subtype 0 are stored in their plain JSON form with `TYPE_DOWNGRADED` (REPR_DOWNGRADE); a `bigint` outside int64 fails `UNSUPPORTED` (its plain JSON form, a JSON number, has no exact BSON form either); strings or Field names that are not well formed (lone surrogates) and Field names with U+0000 fail `UNSUPPORTED`; a document above 16 MiB of BSON or deeper than 100 levels fails `UNSUPPORTED` (rule REPR_NATIVE_STORAGE).
- **D193 References (REL_FIELD).** A collection reference with one `id` and no `data` is a DBRef `{ $ref, $id }`, MongoDB's own convention (the `@unquery/mongodb` default, its D51); every other form is the one-member document `{ $rel: <payload> }` with nested values in native BSON. Field names never start with `$` (FIELDS_NO_PREFIXES), so neither form collides with data. The same mapping is handed to `toMongoFilter` as `nativeValue`, so stored values and operands agree.
- **D194 Resource IDs.** `_id` key: `_id` is the string ID. Composite key inside `_id` (`["_id.a", "_id.b"]`): `_id` is a document with exactly the key members, in key order (other members fail `UNSUPPORTED`), read by dotted paths. Composite key at the top level: MongoDB's `_id` is the canonical ID text (`canonicalId`), never returned in Resources, so uniqueness comes from `_id` itself. A stored document whose `_id` does not follow its Collection's key (an `ObjectId` written by another tool) fails reads with `UNSUPPORTED`.
- **D195 Exact sorting.** Each sort key is resolved in an aggregation expression without array traversal (members with `$getField`, indexes with `$arrayElemAt` only on arrays; a name after an array is missing, SORTING_ARRAY_PATH) and ranked by its BSON type per SORTING_TYPES. When every matched value has a rank whose MongoDB order equals SORTING_SAME_TYPE (missing and null, numbers, strings, `$oid`, booleans, `$date`), MongoDB sorts by `(rank, value)`; otherwise the matched Resources are sorted in memory with `compareResources` when they are at most `sortInMemoryLimit` (default 10 000), else `UNSUPPORTED` (rule SORTING_TYPES). One statistics pass gives the ranks present, the `SORT_ARRAY_PATH` paths over every matched Resource and the Matched Count.
- **D196 Cursors.** Opaque base64url of the next offset (as `@crud-api/memory`), so a page is stable under the same sort and changes like an offset page under concurrent writes; documented.
- **D197 Transactions.** `transactions` is detected with `hello` (replica set or `mongos`) unless the option forces `false`; `transaction(fn)` runs `fn` once in a client session transaction (no automatic re-run of `fn`), retries only `commitTransaction` on `UnknownTransactionCommitResult`; a write conflict (`TransientTransactionError`) rolls back and surfaces as a plain `Error` (so `INTERNAL`, as `@crud-api/memory` does for a change made outside its transaction, D179), a duplicate key as `CONFLICT`. `ProviderTx.createCollection` creates inside the transaction (MongoDB 4.4+), so a failed implicit `create` creates nothing (D51). No `dropEmptyCollection` (MongoDB has no conditional drop; a check then drop could lose a concurrent insert).
- **D198 System Collections (D6).** `@schema`, `@operations` and `<slug>/@views` are MongoDB collections of the same name in the same database (MongoDB accepts `@` and `/` in names; Slugs never contain `@`); `listCollections` leaves them out, and out of `system.*`. Reads of a system Collection never created see it empty.
- **D199 Own schema with `$jsonSchema`.** A Collection has its own schema when it has a `$jsonSchema` validator or is listed in the `ownSchema` option. `dbType` vocabulary: the `$jsonSchema` `bsonType` aliases. `applySchema` sets `{ $jsonSchema: { bsonType: "object", properties: { f: { bsonType: [dbType, "null"] } } } }` with `validationLevel: "strict"` and `validationAction: "error"`. MongoDB does not allow `collMod` inside a transaction, so the `@schema` Resource of such a Collection is kept in the validator itself, as its `$comment` (a native BSON document): the schema write and the Data source change are then one `collMod`, atomic by construction (SCHEMA_SOURCE_APPLY). The data check runs before the `collMod`; a document inserted concurrently between the check and the `collMod` is the one documented race.
- **D200 Native View format.** `application/vnd.mongodb.pipeline+json`: a JSON array of aggregation stages (VIEW_TEMPLATE_OBJECT for object queries; text queries bind each value segment as a BSON value, never as text, VIEW_TEMPLATE_ENCODING). Allowed stages: `$match`, `$project`, `$addFields`, `$set`, `$unset`, `$group`, `$sort`, `$limit`, `$skip`, `$count`, `$unwind`, `$bucket`, `$bucketAuto`, `$sortByCount`, `$replaceRoot`, `$replaceWith`, `$facet`, `$setWindowFields`, `$densify`, `$fill`, `$sample`; the operators `$where`, `$function`, `$accumulator` are refused at any depth, and so is every other stage (`$out`, `$merge`, `$lookup`, `$graphLookup`, `$unionWith`, `$documents`, `$changeStream`, `$collStats`, `$indexStats`, `$currentOp`, ...). `nativeCombination: { filter: true, sort: true }`. The kit's vectors written in the in-memory provider's test format (`application/vnd.crud-api.memory-pipeline+json`) are skipped; this format gets its own tests.
- **D201 Kit configuration.** The test factory maps a case's `options.provider` to provider options and returns `null` (skip) only for configurations MongoDB cannot honour, each listed with its reason in the test file and the README: `lateWarnings: true` (this provider reports every Warning in `prepare`), `pipeline` (in-memory test format), `schema` (the in-memory `dbType` vocabulary, D149), `nativeTypes` lists with a tag MongoDB has no type for (`$set`, `$map`, `$undefined`, Temporal tags, `$symbol`), `atomic: true` without transactions, `transactions: true` without a replica set, and configurations that need `dropEmptyCollection` on a standalone server if the run shows any.
- **D202 CI selective by path, and when a provider leaves the monorepo.** A `mongodb.yml` workflow with two jobs (standalone `mongo:8` service; single-node replica set started with `docker run`, since service containers take no command) runs only when `packages/mongodb/**`, `packages/core/**`, `packages/conformance/**`, `conformance/**`, `specs/**` or the workflow change. A provider moves to its own repository when its CI needs more than service containers and a few minutes (licensed or cloud-only sources), when its release cadence must differ from the core, or when its dependencies conflict with the workspace.

## File Structure

```
packages/mongodb/
  package.json, tsconfig.json, tsconfig.build.json, LICENSE (copy of memory's), README.md
  src/index.ts          public exports
  src/conformance.ts    conformance declaration (as memory's)
  src/options.ts        MongoProviderOptions, defaults, validation, capabilities
  src/values.ts         host <-> BSON mapping, native tags, per-value checks, Rel forms, nativeValue
  src/keys.ts           Resource ID <-> MongoDB _id and lookup filters (D194)
  src/names.ts          system Collection names, listCollections filtering (D198)
  src/errors.ts         driver error -> CrudError mapping (duplicate key, transient, abort)
  src/filter.ts         UnQuery Filter -> MongoDB filter (@unquery/mongodb), error mapping
  src/sort.ts           resolve/rank expressions, statistics pass, native vs in-memory plan (D195)
  src/find.ts           find / findByIds plans: pipeline, projection push-down, page, cursor, count
  src/views.ts          native pipeline format: parse RenderedQuery, stage allow-list (D200)
  src/schema.ts         schema hooks, $jsonSchema mapping, deriveSchema, validator $comment storage (D199)
  src/transaction.ts    session transactions, pending DDL of a transaction (D197, D199)
  src/testing.ts        seed / snapshot / inspectNative, failWrites
  src/provider.ts       createMongoProvider: prepare/execute assembly
  test/*.test.ts        unit tests (no server) and integration tests (CRUD_MONGODB_URL)
  test/support.ts       mongoUrl(), freshDatabase(), dropDatabases()
  test/kit-config.ts    options.provider -> MongoProviderOptions | null (D201)
  test/conformance.test.ts  the provider conformance kit against MongoDB
scripts/notebooks-server.ts, scripts/run-notebooks.ts   provider choice (Task 12)
.github/workflows/mongodb.yml                             (Task 13)
```

---

### Task 1: Async-capable test harness in the contract and the kit

**Files:**
- Modify: `packages/core/src/provider.ts:164-178` (`TestHarness`)
- Modify: `packages/conformance/src/engine.ts` (seeding in `prepareEngineCase` ~L314-373, `compareState` ~L361), `packages/conformance/src/checks.ts` (L98-127 calls)
- Modify: `packages/core/package.json` version `0.9.0`, `packages/conformance/package.json` version `0.10.0`, and any `conformance` declaration or test that pins those versions
- Test: `packages/conformance/test/kit.test.ts` (new cases)

**Interfaces:**
- Produces: `TestHarness.seed(...): void | Promise<void>`; `TestHarness.snapshot(collection): Resource[] | undefined | Promise<Resource[] | undefined>`. `compareState` becomes async; every caller awaits.

- [ ] **Step 1: failing test** in `kit.test.ts`: `"an asynchronous harness (seed and snapshot returning promises) passes the kit"`: wrap `createMemoryProvider()` so that `testing.seed` returns `Promise.resolve().then(() => inner.seed(...))` (the seed applied only after a microtask) and `snapshot` returns a promise; `runProviderConformance({ createProvider: (config) => wrapped(memoryProviderFor(config)) })` must report `failed === 0` with the same `passed` count as the plain memory run. Also `checkPreparePurity` with the async wrapper passes.
- [ ] **Step 2:** run `node --conditions=@crud-api/source --test packages/conformance/test/kit.test.ts`; expected FAIL (state mismatches or seed races).
- [ ] **Step 3:** widen the types in `provider.ts` (doc comment: "a Data source with I/O returns a promise"), `await` every `seed` and `snapshot` call in `engine.ts` and `checks.ts`, make `compareState` async.
- [ ] **Step 4:** `bun run typecheck && bun run test:node`; expected PASS. Bump versions (core `0.9.0`, conformance `0.10.0`), update tests that assert the versions.
- [ ] **Step 5:** commit `feat(core,conformance): asynchronous testing harness`.

### Task 2: Package scaffold and test support

**Files:**
- Create: `packages/mongodb/{package.json,tsconfig.json,tsconfig.build.json,LICENSE,README.md}`, `src/index.ts`, `src/conformance.ts`, `test/support.ts`, `test/smoke.test.ts`
- Modify: root `package.json` (`build` list gets `packages/mongodb/tsconfig.build.json` after memory), root `tsconfig.json` (`paths` entry `@crud-api/mongodb`), `bun.lock` (by `bun install`)

**Interfaces:**
- Produces: `conformance = Object.freeze({ spec: "crud-base", version: "0.2.0", provider: "@crud-api/mongodb", operations: [...OPERATIONS], extensions: ["metadata", "relationships", "schema", "views", "async"] })` (same shape as memory's `src/conformance.ts`; read it). `test/support.ts`: `mongoUrl(): string | undefined` (env `CRUD_MONGODB_URL`), `skipReason: string | undefined` (`"CRUD_MONGODB_URL not set"`), `connect(): Promise<MongoClient>` (one shared client per file), `freshDatabase(client): string` (`crud_test_<12 hex>`, registered), `dropDatabases(client): Promise<void>`.
- `@unquery/mongodb` is NOT added yet (not on npm): it comes in Task 8 through link-local. `mongodb` and `@ecson/bson` are added now.

- [ ] **Step 1:** smoke test: `conformance` has the shape above and the package imports by name (`@crud-api/mongodb`).
- [ ] **Step 2:** create files (tsconfig files copied from memory; `tsconfig.build.json` references `../core/tsconfig.build.json`), `bun install`, run `bun run build && bun run typecheck && node --conditions=@crud-api/source --test packages/mongodb/test/smoke.test.ts`; expected PASS.
- [ ] **Step 3:** commit `feat(mongodb): package scaffold`.

### Task 3: Value mapping (D192, D193)

**Files:**
- Create: `src/values.ts`, `test/values.test.ts` (pure), `test/values-roundtrip.test.ts` (integration)

**Interfaces:**
- Produces:
  - `MONGO_NATIVE_TAGS: ReadonlySet<string>` (the 12 tags of D192).
  - `prepareDocument(resource: Resource, native: ReadonlySet<string>, codec: Codec): { document: Document; warnings: { field: string; message: string }[] }` — core `downgrade(resource, native, codec)` first, then the per-value checks of D192 (downgrade with a warning, or throw `CrudError("UNSUPPORTED", ..., { rule: "REPR_NATIVE_STORAGE", data: { field } })`), then the conversion to driver values (`Int32`, `Double`, `Long`, `Decimal128`, `ObjectId`, `Binary`, `BSONRegExp`, `Timestamp`, `MinKey`, `MaxKey`, `DBRef`, `Date`). `field` uses the field path text of the core warnings (look at how `downgrade` names fields).
  - `toBson(value: unknown, codec: Codec): unknown` (a single value, used for operands of views and keys; same rules, throws instead of downgrading).
  - `fromBson(value: unknown, codec: Codec): unknown` — driver values (read with `useBigInt64: true`, `promoteValues: true`, `bsonRegExp: true`) to host values: `Long`/`bigint` -> `bigint`; Int32/Double -> `number`; BSONRegExp -> `RegExp`; Binary subtype 0 -> `Uint8Array`; DBRef and `{ $rel }` -> `Rel` (through `codec.decode` of the ECSON tree, so the codec's References set decides); BSON-only types -> `codec.decode({ "$oid": hex })` etc. (an `@ecson/bson` instance with the BSON set, an `UnknownTag` without it); objects rebuilt with own data properties (`__proto__` as a member).
  - `nativeValue: NativeValue` (the `@unquery/mongodb` hook type; returns the EJSON of `{ $rel: payload }` for non-DBRef references, `undefined` otherwise).
  - `bsonTypeName(value: unknown): string` (`$type` alias of a driver value, for `inspectNative`).
- Consumes: core `downgrade`, `tagOf`, `Rel` from `@ecson/core`, driver classes from `mongodb`.

- [ ] **Step 1: failing pure tests** (no server): each native tag maps to the driver class and back to an equal host value (`assert.deepEqual` after `fromBson(toBson(v))`), including `-0` (Object.is), `NaN`, `±Infinity`, `2n**63n - 1n`, `-(2n**63n)`, `new Date(0)`, `/a.b/imsu`, `new Uint8Array([1,2])`, `new Rel({ collection: "users", id: "u1" })` -> `DBRef("users", "u1")`, `new Rel("urn:isbn:1")` -> `{ $rel: "urn:isbn:1" }`, `Rel` with `ids` -> `{ $rel: { collection, ids } }`; `2n**63n` throws UNSUPPORTED; `"\uD800"` value and a Field name `"a\u0000b"` throw UNSUPPORTED; `/x/g` and `new Date(NaN)` downgrade with one warning each and the plain form stored; `nativeTypes` without `$date` downgrades a Date (core behavior kept); a 17 MiB string fails UNSUPPORTED; `{ "__proto__": 1 }` round trips as an own member.
- [ ] **Step 2: consistency test** (pure): for every native operand kind, `EJSON.deserialize(encodeOperand(v, { nativeValue }))` equals `toBson(v)` — skip this test with reason `@unquery/mongodb not linked` until Task 8 (dynamic `import()` in a try).
- [ ] **Step 3:** implement; run `node --conditions=@crud-api/source --test packages/mongodb/test/values.test.ts`; PASS.
- [ ] **Step 4: integration round trip** (CRUD_MONGODB_URL): insert `prepareDocument` output of a Resource holding every native kind, read it back with the read options above, `fromBson` equals the input; `$type` of each path equals the expected alias.
- [ ] **Step 5:** commit `feat(mongodb): BSON value mapping`.

### Task 4: Provider skeleton, Collections, keys, writes and reads by ID

**Files:**
- Create: `src/options.ts`, `src/keys.ts`, `src/names.ts`, `src/errors.ts`, `src/provider.ts`, `test/provider.test.ts`
- Modify: `src/index.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface MongoCollectionOptions { readonly key?: KeySpec; readonly idKinds?: readonly IdKind[] }
  export interface MongoProviderOptions {
    readonly client: MongoClient;            // owned by the caller (never closed by the provider)
    readonly database: string;
    readonly name?: string;                  // default "mongodb"
    readonly transactions?: boolean;         // default: detected (D197); true on a deployment without them throws at creation
    readonly count?: boolean; readonly offset?: boolean; readonly cursor?: boolean;   // default true
    readonly maxLimit?: number; readonly defaultLimit?: number;
    readonly clientIds?: boolean;            // default true
    readonly generator?: "core" | "provider"; // default "core"; provider: ObjectId hex strings
    readonly idKinds?: readonly IdKind[];    // default memory's DEFAULT_KINDS
    readonly nativeTypes?: Iterable<string>; // subset of MONGO_NATIVE_TAGS; default all of them
    readonly implicitCollections?: boolean;  // default true
    readonly systemCollections?: boolean;    // default true
    readonly projection?: boolean;           // push-down, default true
    readonly sortFields?: boolean; readonly sortNullsLowest?: boolean; // default true
    readonly operators?: Iterable<Operator>; // subset of @unquery/mongodb supportedOperators; default all
    readonly sortInMemoryLimit?: number;     // default 10_000 (D195)
    readonly collections?: Readonly<Record<string, MongoCollectionOptions>>;
    readonly ownSchema?: readonly string[];  // D199
    readonly viewStages?: readonly string[]; // D200 allow-list override
    readonly testing?: boolean;              // adds the `testing` harness (Task 7); default false
    readonly failWrites?: (request: WriteRequest, resource: Resource) => CrudError | undefined; // test only, as memory
  }
  export interface MongoProvider extends Provider { capabilities(): ProviderCapabilities }
  export function createMongoProvider(options: MongoProviderOptions): Promise<MongoProvider>;
  ```
  `keys.ts`: `storedId(resource, key, codec): unknown` (the MongoDB `_id`, D194), `idFilter(ids: readonly ResourceId[], key, codec): Document` (`{ _id: { $in } }` for `_id` and top-level composite keys; `$or` of dotted-path equalities for `_id`-object keys), `toResource(document, key, codec): Resource` (drops `_id` for top-level composite keys; checks the stored `_id` follows the key, else UNSUPPORTED). `names.ts`: `isSystemCollection(slug)` (same test as memory), `isDataCollectionName(name)` (not system, not `system.*`).
- Behavior: `collection(slug)` returns the info when the MongoDB collection exists, when it is declared in `collections`, or when it is a system Collection and `systemCollections`; else null. `listCollections` lists data collections (existing or declared), sorted. `createCollection` creates (ignore `NamespaceExists`, code 48), returns the info. `prepare`/`execute` for `findByIds`, `insert`, `replace`, `remove` follow memory's semantics line by line (read `executeOn`): insert result in request order with provider-generated IDs (`generator: "provider"`, `_id` keys only), duplicate key (code 11000) -> `CONFLICT` rule `RES_CONFLICT` `data: { id }`, `replace` of a missing target -> `NOT_FOUND` target `resource` rule `RES_MATCHING_REQUIRED`, `ifVersion` -> UNSUPPORTED (`conditionalWrite: false`), `remove` counts removed, `failWrites` checked for every Resource before writing any, `ctx.progress(i + 1, n)` after each Resource of a write on several (write one by one when `ctx.progress` is set, one `insertMany`/`deleteMany` otherwise). `find` exists but is implemented in Task 5. `execute` checks `ctx.signal` and that `prepared` comes from this provider (a branded symbol, as memory).

- [ ] **Step 1: failing integration tests:** create/insert/findByIds/replace/remove on an `_id` Collection; composite key `["_id.store","_id.number"]` written with `_id: { number, store }` reorders to key order and `findByIds("_id.store=12&_id.number=345")` finds it; top-level composite `["store","number"]` stores `_id` = canonical text and returns no `_id`; duplicate insert -> CONFLICT with `data.id`; replace missing -> NOT_FOUND; system Collection `@schema` readable empty before creation and absent from `listCollections`; `generator: "provider"` gives distinct ObjectId hex IDs in request order; `failWrites` failing the second of three Resources writes none.
- [ ] **Step 2:** implement; run the file with `CRUD_MONGODB_URL` (standalone) and without (skipped); PASS.
- [ ] **Step 3:** commit `feat(mongodb): collections, keys and writes`.

### Task 5: `find`: exact sorting, pagination, count, projection

**Files:**
- Create: `src/sort.ts`, `src/find.ts`, `test/find.test.ts`, `test/sort.test.ts`
- Modify: `src/provider.ts`

**Interfaces:**
- Produces: `sort.ts`: `resolveExpression(path: SortPath): Document` (D195, `$getField` per member so names with `.` or `$` work; `$arrayElemAt` only when `$isArray`, else missing; a name on an array gives missing), `crossesArrayExpression(path): Document`, `rankExpression(valueExpr): Document` (ranks of `packages/core/src/sorting.ts`: read its `RANK_BY_TAG`/`RANK_BY_TYPE`; DBRef and `{ $rel }` documents rank as tag `$rel`, binData subtype 0 as `$bytes`, other subtypes `$binary`, regex `$regexp`, timestamp `$timestamp`, minKey/maxKey by tag), `NATIVE_RANKS: ReadonlySet<number>` (missing/null, numbers, strings, `$oid`, booleans, `$date`), `planSort(keys, stats, limit): { kind: "native" } | { kind: "memory" }` (throws UNSUPPORTED rule `SORTING_TYPES` above the limit).
  `find.ts`: `prepareFind(request, ctx, deps): FindPlan` (pure: filter, view stages, sort expressions, page checks as memory's `prepareFind`: maxLimit RangeError, offset/cursor UNSUPPORTED when off, cursor decode), `executeFind(plan, db, session, ctx): Promise<PrimitiveResult>`.
- Algorithm (execute): `source` = `[...viewStages, { $match: filter }]`. If the sort keys are only the key paths of an `_id` key and `count` is false, one aggregation `source + $sort {_id} + $skip + $limit` (string `_id`s always rank as strings). Otherwise a statistics aggregation `source + $project { r<i>: rank, x<i>: crosses } + $group { _id: null, n: { $sum: 1 }, r<i>: { $addToSet }, x<i>: { $max } }` gives the Matched Count, the ranks present and the paths for `SORT_ARRAY_PATH` (one Warning per path, field = formatted path, as `sortArrayPathWarnings`); then native: `source + $addFields { __r<i>, __k<i> } + $sort { __r<i>: ±1, __k<i>: ±1, ... } + $skip + $limit + $unset`; or memory: all matched documents through `fromBson`, `compareResources(keys, codec)`, slice. All with `collation: { locale: "simple" }` and `allowDiskUse: true`. Projection push-down (when `projection` is on): include the first segment of each include path (plus key paths) and exclude only whole top-level excluded Fields; never a path segment with `.` or a leading `$`. Cursor: `nextCursor` = encoded next offset when more remain, else `null` (cursor pages only). `matchedCount` only when `request.count && capabilities.count`. `filter` is null-only until Task 8: a non-null filter throws `UNSUPPORTED` with message "filters need @unquery/mongodb" (replaced in Task 8).

- [ ] **Step 1: failing tests** (integration, both modes allowed): fixtures with mixed types in one Field (`null`, missing, `2`, `1n`, `"b"`, `"a"`, `{ "a": 1 }`, `[1, 2]`, `true`, `new Date(5)`, `new Uint8Array([9])`, a `Rel`), sorted asc and desc: result order equals `compareResources(sortKeys(...), {codec})` over the same Resources; strings `"\u{1F600}"` vs `"�"` in code point order; `items[0].price` vs `items.price` as the spec example of SORTING_ARRAY_PATH (order and one `SORT_ARRAY_PATH` Warning with field `items.price`, also when the crossing Resource is not on the page); a collection created with `collation: { locale: "en", strength: 1 }` still sorts `"B"` before `"a"`; offset and cursor pages concatenate to the full order; `matchedCount` equals the filter-less total; `sortInMemoryLimit: 2` with three object values -> UNSUPPORTED rule SORTING_TYPES; numbers only (no objects) never take the memory path (assert through a spy on `deps.onPlan` or by setting the limit to 0).
- [ ] **Step 2:** implement; PASS on standalone.
- [ ] **Step 3:** commit `feat(mongodb): exact sorting and pages`.

### Task 6: Transactions (D197)

**Files:**
- Create: `src/transaction.ts`, `test/transaction.test.ts`
- Modify: `src/provider.ts`, `src/errors.ts`

**Interfaces:**
- Produces: `provider.transaction(fn, ctx)` present only when `capabilities().transactions`; `ProviderTx { prepare, execute, createCollection }` whose `execute` passes the `ClientSession` to every driver call. Detection: `await db.admin().command({ hello: 1 })` -> `setName !== undefined || msg === "isdbgrid"`.
- Error mapping (`errors.ts`): duplicate key (11000) -> `CONFLICT` rule `RES_CONFLICT` `data: { id }` (the ID from `keyValue`, through the key); a `TransientTransactionError` (write conflict, code 112) -> abort, then `new Error("mongodb provider: the data changed outside the transaction while it ran; rolled back")` (INTERNAL, like memory's D179 error); anything else rethrown. Read concern `snapshot`, write concern `majority`.
- Pending DDL hook for Task 10: `TxState { pendingSchema: Map<string, PendingSchema>; wrote: boolean }` reachable from the transaction's `execute`; at the end of `fn`, when `pendingSchema` is non-empty it is handled by Task 10's `commitSchema` (Task 6 only provides the slot and throws if it is used).

- [ ] **Step 1: failing tests** (replica set URL only; skipped with reason `needs a replica set` on standalone): writes in `fn` invisible outside until commit; `fn` throwing rolls back every write and an implicit `tx.createCollection`; two transactions writing the same `_id` -> the loser fails with the mapped error and the winner's data stays; on standalone, `capabilities().transactions === false` and `transaction` is absent; option `transactions: true` on standalone rejects at creation.
- [ ] **Step 2:** implement; PASS on both URLs.
- [ ] **Step 3:** commit `feat(mongodb): transactions on replica sets`.

### Task 7: Testing harness

**Files:**
- Create: `src/testing.ts`, `test/testing.test.ts`
- Modify: `src/provider.ts`

**Interfaces:**
- Produces (only with `testing: true`): `testing.seed(collection, resources, info?)` async: registers `info` (key, idKinds, atomic is refused with TypeError unless transactions) in the provider's in-process collection options, then writes the Resources with `prepareDocument` and the Collection's key (seeding an existing ID replaces it; system Collections allowed); `testing.snapshot(collection)` async: every document as a Resource in `_id` order (`undefined` when the Collection neither exists nor is declared, `[]` for an unwritten system Collection); `testing.inspectNative(collection, id, path)`: `{ ecsonTag, nativeType }` where `nativeType` is `$type` of the stored value (aggregation `$type` on the resolved path) and `ecsonTag` is `tagOf(fromBson(value), codec)` with memory's `$bigint` exception (D91) when `$bigint` is not native.

- [ ] **Step 1: failing tests:** seed with a composite key then `findByIds`; snapshot order; inspectNative on `$date` -> `{ ecsonTag: "$date", nativeType: "date" }`, on a downgraded regexp -> `{ ecsonTag: null, nativeType: "string" }`, on a DBRef -> `$rel`/`object`.
- [ ] **Step 2:** implement; PASS.
- [ ] **Step 3:** commit `feat(mongodb): testing harness`.

### Task 8: Filters with `@unquery/mongodb` (blocked until the coordinator announces it on unquery's `main`)

**Files:**
- Create: `src/filter.ts`, `test/filter.test.ts`
- Modify: `packages/mongodb/package.json` (dependency `"@unquery/mongodb": "^0.2.0"`), `src/find.ts`, `src/options.ts`, `bun.lock`

**Interfaces:**
- Consumes: `toMongoFilter(filter, { ecson, nativeValue }): Record<string, unknown>` (canonical EJSON v2), `supportedOperators`, `encodeOperand` from `@unquery/mongodb`; `EJSON.deserialize(json, { relaxed: false })` from `mongodb`.
- Produces: `translateFilter(filter: Filter, codec: Codec, operators: ReadonlySet<Operator>): Document` (pure; `assertOperators` first; `UnQueryError` -> `mapUnQueryError`). Default `operators` = `supportedOperators`.
- Install: `bun install` cannot resolve the unpublished package; run `UNQUERY_DIR=~/repos/lingodata/unquery scripts/link-local.sh` (main checkout, after the announcement). If `bun install` fails on the new dependency, keep it declared and use the link (record in the ledger).

- [ ] **Step 1: failing tests** (integration): `eq`, `in`, ranges, `exists`, `like`, `regex`, `elemMatch`, `not`, logical forms against fixtures, each result equal to `createMatcher(filter)` over the same fixtures (the UnQuery evaluator is the oracle); a `Rel` operand matches both reference storage forms; an operator outside `operators` -> UNSUPPORTED with `data.unqueryCode`; enable the skipped consistency test of Task 3.
- [ ] **Step 2:** implement; PASS.
- [ ] **Step 3:** commit `feat(mongodb): UnQuery filters`.

### Task 9: Native View format (D200)

**Files:**
- Create: `src/views.ts`, `test/views.test.ts`
- Modify: `src/find.ts`, `src/options.ts` (capabilities `queryFormats: ["application/vnd.mongodb.pipeline+json"]`, `nativeCombination: { filter: true, sort: true }`)

**Interfaces:**
- Produces: `MONGO_PIPELINE_FORMAT = "application/vnd.mongodb.pipeline+json"`; `parsePipeline(query: RenderedQuery, codec, allowed: ReadonlySet<string>): Document[]` (pure). `json` kind: the value must be an array of one-member objects whose key is an allowed stage; host values become BSON with `toBson`. `text` kind: as memory's `parseText` in `packages/memory/src/pipeline.ts` (value segments replaced by unique placeholders, JSON parsed, placeholders replaced by `toBson` values; a value inside a string literal or as a key fails `INVALID_INPUT` rule `VIEW_TEMPLATE_ENCODING`). Refusals: rule `VIEW_QUERY`, code `INVALID_INPUT` for malformed pipelines and `UNSUPPORTED` for a stage or operator outside the allow-list. A native Search Query (`request.native`) in this format is refused (`queryFormats` declares it only for Views; check how the core routes `native` and refuse with rule `SEARCH_QUERY_FORMATS` if it reaches the provider).

- [ ] **Step 1: failing tests:** through `createCrudServer` with `views()`, `schema()`, `metadata()` (read `packages/views/README.md` for the setup and the View Resource shape): a View `[{ "$match": { "status": "{{status}}" } }]` with param `status` lists the matching Resources (VIEW_TEMPLATE_OBJECT, the value bound as BSON); a grouping View `[{ "$group": { "_id": "$status", "n": { "$sum": 1 } } }]` returns rows without Resource semantics (VIEW_AGGREGATED) and the Client filter `n > 1` and sort `-n` apply to the rows (VIEW_COMBO_QUERY, VIEW_COMBO_SORT); a text View whose value sits inside a string literal fails VIEW_TEMPLATE_ENCODING; `$out`, `$lookup`, `$function` nested in `$facet`, and `$where` in `$match` fail before any I/O (assert the target collection unchanged).
- [ ] **Step 2:** implement; PASS.
- [ ] **Step 3:** commit `feat(mongodb): aggregation pipeline Views`.

### Task 10: Own schema with `$jsonSchema` (D199)

**Files:**
- Create: `src/schema.ts`, `test/schema.test.ts`
- Modify: `src/provider.ts`, `src/transaction.ts`, `src/find.ts` (the `@schema` union read), `src/options.ts`

**Interfaces:**
- Produces: `provider.schema: ProviderSchemaHooks` (always present): `ownSchema(slug)` (validator has `$jsonSchema`, or `ownSchema` option lists it), `acceptsDbType(dbType)` (`$jsonSchema` `bsonType` aliases: `double`, `string`, `object`, `array`, `binData`, `objectId`, `bool`, `date`, `null`, `regex`, `int`, `timestamp`, `long`, `decimal`, `minKey`, `maxKey`, `number`), `inferDbType(field)` (`estype` date/instant or `format: date-time` -> `date`; `estype: bigint` -> `long`; string -> `string`; integer and number -> `number`; boolean -> `bool`; object -> `object`; array -> `array`; else undefined), `convertValue(dbType, value)` (date from ISO date-time text or epoch ms, long from integer text or safe integer, decimal from text, objectId from 24 hex, the others only type checks; INVALID_INPUT rule `SCHEMA_VALUE_NO_ESTYPE` otherwise), `deriveSchema(slug)` (from the validator: `{ type: "object", properties: { f: { dbType, ...JSON Schema of the alias } } }`, `_id` first; null without validator).
  `applySchema`: `prepare` = dry run (every `dbType` accepted, else `SCHEMA_INCOMPATIBLE` rule `SCHEMA_DB_TYPE_CLIENT` `data: { field, dbType }`); `execute` inside a transaction = data check `countDocuments({ $nor: [{ $jsonSchema: next }] })` (first offending `_id` in `data.id`, `SCHEMA_INCOMPATIBLE` rule `SCHEMA_SOURCE_INCOMPATIBLE`), then records the pending validator in `TxState.pendingSchema`; outside a transaction -> UNSUPPORTED rule `SCHEMA_SOURCE_APPLY`.
  System `@schema` storage: `insert`/`replace`/`remove` of a `@schema` Resource whose `_id` is a Collection with its own schema record the pending `$comment` (or refuse `remove`: SCHEMA_SOURCE_DELETE is the extension's, but the provider never deletes a validator); `find`/`findByIds` on `@schema` return the union of the `@schema` collection and the `$comment` documents of own-schema Collections (`filter` must be null on this union, else UNSUPPORTED), in `_id` order.
  `commitSchema(state, db)`: when `pendingSchema` is non-empty and the transaction also wrote other documents -> abort, `UNSUPPORTED` rule `SCHEMA_SOURCE_APPLY`; else abort the empty session transaction and run, per Collection, one `collMod` (or `create` when the transaction created it) with `validator: { $jsonSchema, $comment: <@schema Resource as BSON> }`, `validationLevel: "strict"`, `validationAction: "error"`.

- [ ] **Step 1: failing tests** (replica set; skipped on standalone): through a server with `schema()` and `metadata()`: writing the schema of an `ownSchema` Collection sets the validator and `GET @schema/<slug>` returns the written Resource with `_meta`; a stored document whose Field does not fit the new `dbType` fails `SCHEMA_INCOMPATIBLE` and leaves validator and `@schema` unchanged; a later insert violating the validator fails (the Data source enforces); `deriveSchema` reflects the validator; deleting fails UNSUPPORTED (SCHEMA_SOURCE_DELETE); a Collection without own schema keeps its `@schema` Resource in the `@schema` collection; on standalone the schema write of an own-schema Collection fails UNSUPPORTED (SCHEMA_SOURCE_APPLY) changing nothing.
- [ ] **Step 2:** implement; PASS on both URLs.
- [ ] **Step 3:** commit `feat(mongodb): own schema with $jsonSchema`.

### Task 11: The conformance kit against MongoDB

**Files:**
- Create: `test/kit-config.ts`, `test/conformance.test.ts`
- Modify: whatever the run shows wrong in `src/*` (each fix with a regression test in the owning test file)

**Interfaces:**
- Produces: `mongoProviderFor(config: ProviderConfig, env: { client, transactionsAvailable }): Promise<MongoProvider | null>` mapping every member the kit knows (`packages/conformance/src/requirements.ts`, `conformance/runner/memory-config.ts` for `failWrites` and `collections` decoding; reuse `keySpecOf` and copy `failWritesOf`) to options, returning null per D201 with an exported `SKIP_REASONS: Record<string, string>` used by the README. The test uses `defineProviderConformance({ createProvider, extensions? }, (name, fn) => test(name, async () => { try { await fn(); } finally { await dropDatabases(client); } }))`; each provider gets `freshDatabase`. Name tests `mongodb kit > <name>`.
- Acceptance: `runProviderConformance` with the same factory reports `failed === 0` on the standalone URL and on the replica set URL; a test asserts that every skipped case's reason is one of the D201 reasons (`provider cannot honour configuration` with a config that `SKIP_REASONS` explains, or `unmet requirements` naming a capability MongoDB lacks), and prints the skip counts by reason.

- [ ] **Step 1:** write `kit-config.ts` and the test; run on both URLs; collect failures.
- [ ] **Step 2:** fix loop: each failure gets a minimal regression test in the owning task's test file, a fix, a commit `fix(mongodb): ...`. A failure that reveals a kit or core bug (not a MongoDB limit) is fixed there with its own test and decision.
- [ ] **Step 3:** both topologies at `failed === 0`; commit `test(mongodb): provider conformance kit`.

### Task 12: HTTP notebooks against a MongoDB server

**Files:**
- Modify: `scripts/notebooks-server.ts` (`startReferenceServer(port = 0, options?: { provider?: "memory" | "mongodb" })`), `scripts/run-notebooks.ts` (flag `--provider mongodb`, reading `CRUD_MONGODB_URL`; a fresh database per run, dropped at the end), root `package.json` (`notebooks:mongodb` script), `scripts/*.test.ts` if they cover argument parsing
- Note: the scripts importing `@crud-api/mongodb` must import it lazily (dynamic `import()`) so the memory run needs no MongoDB.

**Interfaces:**
- With `mongodb`: `createCrudServer({ provider: mongo, extensions: [schema(), views(), relationships(), metadata(), asyncOperations({ retention })], codec: createCodec({ types: [bson] }) })` where `mongo` is `createMongoProvider({ client, database, implicitCollections: true })` and is its own system storage (no `system`, D6 normal case).

- [ ] **Step 1:** run `bun run notebooks:mongodb` on both URLs; expected: exit 0, no failures, only the allowed skip reasons of `EXPECTED_SKIPS`.
- [ ] **Step 2:** fix loop as Task 11 (regression tests in package tests).
- [ ] **Step 3:** commit `feat(scripts): HTTP notebooks against a MongoDB provider`.

### Task 13: Path-selective CI (D202)

**Files:**
- Create: `.github/workflows/mongodb.yml`
- Modify: `.github/workflows/ci.yml` only if needed so the main job never needs MongoDB (MongoDB tests skip without the URL)

**Interfaces:**
- `on: pull_request` and `push` to `main`, each with `paths: [packages/mongodb/**, packages/core/**, packages/conformance/**, conformance/**, specs/**, .github/workflows/mongodb.yml]`. Jobs `standalone` (`services: mongo: image: mongo:8, ports: ["27017:27017"]`, `CRUD_MONGODB_URL=mongodb://localhost:27017`) and `replica-set` (step `docker run -d --name mongo -p 27017:27017 mongo:8 --replSet rs0 --bind_ip_all`, wait loop with `mongosh --eval "db.adminCommand('ping')"`, `rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "localhost:27017" }] })`, wait for PRIMARY, `CRUD_MONGODB_URL=mongodb://localhost:27017/?replicaSet=rs0&directConnection=true`). Steps in each: tool setup as `ci.yml` (Bun 1.2.19, Node 24, Deno 2.x), `bun install --frozen-lockfile`, `bun run build`, `node --conditions=@crud-api/source --test "packages/mongodb/test/**/*.test.ts"`, the same with `bun test` and `deno test` if they pass locally (else record why in the README and the decision), `bun run notebooks:mongodb`.
- Validate syntax with `bunx --bun yaml-lint` or `node -e` + `yaml` if available; otherwise `act` is not required.

- [ ] **Step 1:** write the workflow; run each job's commands locally against the two containers.
- [ ] **Step 2:** commit `ci: MongoDB provider jobs, selective by path`.

### Task 14: Documentation and records

**Files:**
- Modify: `packages/mongodb/README.md` (how to connect, options table, capabilities by topology, native type table, reference forms, sorting, cursors, Views format and allow-list, own schema and the race, transactions, limitations, kit skips with reasons, conformance declaration), `docs/decisions.md` (D190 to D202 as decided, any added during execution), `docs/spec-issues.md` (S98+: REL_FIELD for reference forms without a native type; a `bigint` beyond the Data source's integers vs REPR_DOWNGRADE; `SCHEMA_SOURCE_APPLY` and Data sources whose schema changes cannot join a transaction; documents above a Data source size limit without an error code; any found in Tasks 11 and 12), `CHANGELOG.md` (one line at the bottom, format of the previous entries), `docs/changelog/2026-12-08-mongodb.md` (`# 2026-12-08: MongoDB provider`, `## Summary`, `## Changes`, plus decisions, gaps, next steps), root `README.md` package list, design doc section 5 if it lists packages.
- `scripts/release.ts`: confirm `@crud-api/mongodb` `1.0.0` is denied (already at L50-58 with a test); add nothing if so, and say so in the changelog.

- [ ] **Step 1:** write; `bun run verify` with and without `CRUD_MONGODB_URL`; PASS.
- [ ] **Step 2:** commit `docs: MongoDB provider`.
