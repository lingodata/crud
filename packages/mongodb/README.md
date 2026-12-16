# @crud-api/mongodb

`@crud-api/mongodb` is the MongoDB provider of the CRUD API reference implementation: the whole provider contract of `@crud-api/core` (primitives, transactions, system Collections, own schema, native Views, the testing harness) over the collections of one database of a MongoDB server, through the official `mongodb` driver. It is exact or fails explicitly: a value, filter, sort or View that MongoDB cannot store or evaluate exactly fails with `UNSUPPORTED` (or is downgraded with a `TYPE_DOWNGRADED` Warning where Base REPR_DOWNGRADE says so), never an approximation. Decisions D190 to D217 and D224 to D226 of `docs/decisions.md` record the choices, and S98 to S104 of `docs/spec-issues.md` the gaps of the specifications found on the way.

ESM only, requires Node 24 or later (also runs on Bun and Deno) and MongoDB 8. Apache-2.0.

## Install

```sh
npm install @crud-api/core @crud-api/mongodb @ecson/core @ecson/bson mongodb
```

`mongodb` (7.10 or a later 7.x) and `@ecson/bson` are peer dependencies: the provider must share the caller's copy of each. The client you pass serializes the values the provider builds and deserializes the documents it reads, and the provider recognizes those values by their classes (an `ObjectId` of another copy of `bson` would fail the read with `UNSUPPORTED`); likewise the Server's codec is built with your `@ecson/bson`, whose values the provider's schema hooks recognize by class. Install them once, next to the provider, as above (D217).

`@unquery/mongodb` 0.2.0, the filter translator this package depends on, is not on npm yet; until it is, the package is only installable inside this repository (`scripts/link-local.sh`).

## Usage

```ts
import { createCrudServer } from "@crud-api/core";
import { createMongoProvider } from "@crud-api/mongodb";
import { bson } from "@ecson/bson";
import { createCodec } from "@ecson/core";
import { MongoClient } from "mongodb";

const client = await MongoClient.connect("mongodb://localhost:27017/?replicaSet=rs0");
const provider = await createMongoProvider({ client, database: "shop" });

// The BSON type set lets Clients read and write ObjectId, Decimal128, ... as ECSON values.
const server = createCrudServer({ provider, codec: createCodec({ types: [bson] }) });
const result = await server.execute({ operation: "get", collection: "books", id: "dune" });

await client.close(); // the provider never closes the client
```

The client is owned by the caller: connect it, choose its pool and timeouts, and close it; the provider only runs commands on `client.db(database)`. `createMongoProvider` is asynchronous: unless `transactions` is `false`, it runs `hello` once to learn whether the deployment has transactions. With `transactions: false`, the first `find` that reads several times runs `hello` instead, for its snapshot session. Each MongoDB collection of the database is a Collection; a declared Collection exists before its collection does (reads see it empty).

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `client` | required | The connected `MongoClient`, never closed by the provider. |
| `database` | required | The database whose collections are the Collections. |
| `name` | `"mongodb"` | Provider name. |
| `transactions` | detected | `transaction` available: detected with `hello` (replica set or `mongos`); `false` turns transactions off and skips the detection at creation (snapshot reads of a `find` still follow the topology); `true` on a standalone server is a `RangeError` at creation. |
| `count` | `true` | Matched Count on `find`. |
| `offset` | `true` | Offset pages. |
| `cursor` | `true` | Cursor pages. |
| `maxLimit` | none | Largest page served (the Server's `limits.maxLimit`, default 1000, caps every page anyway, D334); a page above it, or unbounded with it, is a `RangeError` (the provider never truncates). |
| `defaultLimit` | none | Page size suggested when the Client sends none (without it the Server's default applies, 100, D334). |
| `clientIds` | `true` | Client IDs accepted. |
| `generator` | `"core"` | Who generates new IDs: `core`, or `provider` (`ObjectId` hex strings, `_id` keys only). |
| `idKinds` | `["uuid-hex", "uuid-base64url", "slug", "string"]` | Client ID kinds, as `@crud-api/memory`. |
| `nativeTypes` | every tag of `MONGO_NATIVE_TAGS` | ECSON tags stored natively, a subset of `MONGO_NATIVE_TAGS`; another tag is a `RangeError`. |
| `implicitCollections` | `true` | Collections created on the first `create`. |
| `systemCollections` | `true` | System Collections (`@schema`, `@operations`, `<slug>/@views`) accepted. |
| `projection` | `true` | Projection pushed down to `find` and `findByIds` (top-level Fields; the core applies the Projection again). |
| `sortFields` | `true` | Sorting by Fields. |
| `sortNullsLowest` | `true` | `null` and missing sorted lowest. |
| `operators` | every operator of `@unquery/mongodb` | UnQuery operators declared, a subset of `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `nin`, `exists`, `like`, `all`, `size`, `elemMatch`, `regex`; another one is a `RangeError`. |
| `sortInMemoryLimit` | `10000` | Most matched Resources sorted in memory when MongoDB's order is not the spec's; `0` never sorts in memory. |
| `maxTimeMS` | `30000` | Time MongoDB may spend on each read of a `list` and of the reads by Search Query, in ms, sent as `maxTimeMS` (D333); past it the operation fails with `UNSUPPORTED`, `data.maxTimeMS`; `0` sets none. Writes run without it, so a write never stops halfway. |
| `collections` | none | Collections that exist from the start, each with an optional `key` and `idKinds`. |
| `ownSchema` | none | Collections with a schema of their own even without a `$jsonSchema` validator yet. |
| `viewStages` | `VIEW_STAGES` | Aggregation stages a View may use; never `$out` or `$merge` (`RangeError`). |
| `testing` | `false` | Adds the `testing` harness of the conformance kit. |
| `failWrites(request, resource)` | none | Returns a `CrudError` to make that Resource's write fail, to simulate partial writes (tests). |

## Capabilities by topology

| | Standalone server | Replica set or `mongos` |
| --- | --- | --- |
| `transaction` (WRITE_ATOMIC_TRANSACTIONAL) | absent | present |
| Atomic writes of several Resources (`atomic` Collections, strict preference) | no | yes |
| Implicit creation undone when the `create` fails (COLLECTION_CREATE_IMPLICIT) | no: the empty Collection stays | yes: created inside the transaction |
| Own-schema changes (`applySchema`, the `@schema` Resource of such a Collection) | `UNSUPPORTED` | yes, one Collection per transaction |
| Reads of one `find` (statistics, page) | separate reads | one snapshot (also with `transactions: false`) |

Every other capability is the same: `conditionalWrite` is `false` (no `ifVersion`), `queryFormats` is empty, `viewFormats` is `["application/vnd.mongodb.pipeline+json"]` and `nativeCombination` is `{ filter: true, sort: true }`.

## Values

Values are stored in native BSON types (REPR_NATIVE_STORAGE). `MONGO_NATIVE_TAGS` lists the ECSON tags MongoDB stores natively; a value whose tag is not in `nativeTypes` (`$set`, `$map`, `$undefined`, Temporal values, `$symbol`, application tags) is stored in its plain JSON form with a `TYPE_DOWNGRADED` Warning, reported in `prepare` (REPR_DOWNGRADE).

| ECSON | BSON | Per-value exceptions |
| --- | --- | --- |
| string | string | Not well formed (lone surrogate): `UNSUPPORTED`. |
| `$number` | int (integers within int32), else double (`-0`, `NaN`, infinities too) | |
| `$bigint` | long | Outside int64: `UNSUPPORTED` (its plain JSON form, a JSON number, is not exact either, S98). |
| `$date` | date | Invalid date: plain JSON form, `TYPE_DOWNGRADED`. |
| `$regexp` | regex | Flags other than `i`, `m`, `s`, `u`, or U+0000 in the pattern: plain JSON form, `TYPE_DOWNGRADED`. |
| `$bytes` | binData subtype 0 | Only an exact `Uint8Array`; a `Buffer`, an `ArrayBuffer` or another typed array: plain JSON form, `TYPE_DOWNGRADED` (it would read back as a `Uint8Array`). |
| `$rel` | DBRef, or `{ $rel: ... }` | See References. |
| `$oid` | objectId | |
| `$numberDecimal` | decimal | |
| `$binary` | binData subtypes 1 to 255 | Subtype 0: plain JSON form, `TYPE_DOWNGRADED` (it would read back as bytes); subtype 7 (BSON column): `UNSUPPORTED`. |
| `$timestamp` | timestamp | `t` and `i` 0 in a top-level Field (the server replaces it by its clock): `UNSUPPORTED`. |
| `$minKey`, `$maxKey` | minKey, maxKey | |
| object, array | object, array | Member names starting with `$` are stored with one more `$` (`$ref` as `$$ref`) and read back unescaped. |

A Field name that is not well formed or holds U+0000, and a top-level Field name starting with `$`, fail `UNSUPPORTED`; inside a reference no value is downgraded, so a value that would be fails `UNSUPPORTED`. A document above 16 MiB of BSON (with its `_id`) or deeper than 100 levels fails `UNSUPPORTED` in `prepare` (rule REPR_NATIVE_STORAGE, S103). BSON-only values (`$oid`, `$numberDecimal`, `$binary`, `$timestamp`, `$minKey`, `$maxKey`) are `@ecson/bson` instances with a Server codec that has the BSON type set, `UnknownTag` values without it; both are stored natively. Values another tool wrote that have no host value fail reads with `UNSUPPORTED` (a date outside the range of an ECMAScript `Date`, a regular expression without an ECMAScript form, a DBRef with `$db` or other members, JavaScript code, BSON `undefined`, which is not `null` for MongoDB's filters); the driver reads a BSON symbol as a string.

## References

A collection reference with one `id`, no `data` and a collection name without a dot is stored as a DBRef `{ $ref, $id }`, MongoDB's own convention. Every other form (several IDs, `data`, URIs, link objects, a collection name with a dot, which the driver would split into database and collection) is stored as the one-member document `{ $rel: <payload> }`, its nested values in native BSON (REL_FIELD, S99). Field names never start with `$`, so neither form collides with data, and filter operands use the same forms.

## Resource IDs and composite keys

- `_id` key (the default): `_id` is the string Resource ID.
- Composite key inside `_id` (`["_id.a", "_id.b"]`): `_id` is a document with exactly the key members, in key order, so the same Resource ID is always the same document; other members of `_id` fail `UNSUPPORTED`.
- Composite key at the top level (`["store", "sku"]`): MongoDB's `_id` holds the canonical ID text, so its unique index makes Resource IDs unique; it is never returned in Resources, and a filter or sort on `_id` sees it missing.
- Refused keys (`UNSUPPORTED`, rule ID_COMP_KEY, or a `RangeError` for a declared Collection): paths both inside `_id` and at the top level, `_id` itself as a path, overlapping paths, member names with a dot or a leading `$`. Key values must be stored exactly: one that would be downgraded fails.
- A stored document whose `_id` does not follow the Collection's key (an `ObjectId` written by another tool) fails reads with `UNSUPPORTED` (rule ID_KEY).
- MongoDB compares `_id` values across numeric types, so composite IDs that differ only by numeric type (`12` and `12n`) collide as `CONFLICT`. Reads, replaces and removes by ID add the numeric types to the match, so they never reach the other one.

## Sorting

Sorting follows Base SORTING_TYPES and SORTING_SAME_TYPE exactly. Each sort key is resolved by an aggregation expression without array traversal (a name after an array is missing, SORTING_ARRAY_PATH, with one `SORT_ARRAY_PATH` Warning per path) and ranked by its BSON type. MongoDB's order equals the spec's within missing and null, numbers (int, long, double), strings (under the simple collation: code point order, unless the Field declares a collation: see Text collation), `ObjectId`, booleans and dates:

- When every matched value has one of these types and the sort has at most 15 keys, MongoDB sorts natively, ties by `_id`.
- Otherwise (documents, references, arrays, bytes, regular expressions, timestamps, decimals, ...), the matched Resources are sorted in memory with the core's `compareResources` when they are at most `sortInMemoryLimit` (default 10 000; `0` never sorts in memory).
- Above that limit the `list` fails `UNSUPPORTED` (rule SORTING_TYPES).

One statistics pass over the matched documents gives the types present, the paths through arrays and the Matched Count. A `list` without Matched Count, unsorted or sorted only by `_id` (an `_id` key), reads once without it.

## Pagination and counts

Offset pages and cursor pages. A cursor is the opaque base64url text of the next offset, as in `@crud-api/memory`: a page is stable under the same sort and changes like an offset page under concurrent writes. A malformed cursor is `INVALID_INPUT` (PAGINATION_CURSOR). The Matched Count comes from the statistics pass.

## Filters

Search Query filters (UnQuery) are translated by `@unquery/mongodb` with the Server's codec, exactly or not at all (UnQuery PROVIDER_EXACT_OR_FAIL); refusals are `UNSUPPORTED` with `data.unqueryCode`.

- Operators: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `nin`, `exists`, `like`, `all`, `size`, `elemMatch`, `regex` (no geospatial operators).
- Every compared operand must have the same BSON bytes as the stored value, so an operand stored in another form fails instead of matching something else.
- `in` and `nin` elements that are regular expressions or `{ $rel }` references, and `ne` with a regular expression, are rewritten to equalities with the same meaning.
- Equality with `null` on a path of several segments (`a.b`) fails: MongoDB does not match `a: []` and arrays of non-documents, where the model reads `a.b` as missing.
- Exact types (D224): MongoDB compares int32, int64, double and Decimal128 as one family, and its `$regex` also matches stored regular expressions. `@unquery/mongodb` restricts each numeric comparison to the operand's BSON types (a number to `int` and `double`, a `bigint` to `long`, a decimal to `decimal`) and each `like` and `regex` to strings, for the same value it compares (`$elemMatch` per array on the path), so one query returns what the model matches, whatever the Fields hold: `5` never matches `5n`, and `ne 5` matches it. No read of the data comes before, and no refusal depends on it. Array and object operands holding numbers (references with numeric IDs among them) add an `$expr` with the types at each position. Inside `elemMatch` such operands fail `UNSUPPORTED`, as do numeric, `like` and `regex` conditions on paths of more than six segments.
- Every comparison uses the simple collation, whatever the collection's default collation, unless the Field declares one (see Text collation).

## Text collation

The Schema extension's `collation` keyword (Schema 0.3.0, D270, D271) declares how a Field's text compares and sorts. `acceptsCollation` takes only native names, `mongodb:<locale>[/<strength>]` (for example `mongodb:pt/2`, the `locale` and `strength` of a MongoDB collation); the UnQuery named collations `case-insensitive` and `case-accent-insensitive` fail the schema write with `UNSUPPORTED` (rule SCHEMA_COLLATION_SOURCE), since no MongoDB collation compares as Unicode case folding does (full-width letters, for one, are equal under `en/2`).

- MongoDB runs a query under one collation option, so a `list` has one: the filter's, when a condition compares strings (`exact` included, the binary `{ locale: "simple" }`), otherwise the sort keys'. The sort keys' collations must agree with each other and with the filter's; a disagreement fails `UNSUPPORTED` before any read. A sort key that compares exactly while the query runs under another collation fails only if it meets a string; the Resource key's paths are exempt (IDs equal under the collation then tie).
- A sort under a native collation never falls back to the in-memory sort: past what MongoDB sorts natively it fails `UNSUPPORTED`.
- Own schema: the root `collation` becomes the default collation of the collection created with the schema. A collection that already exists keeps its own default (MongoDB cannot change it), which does not matter for reads, since each one passes its collation as an option. A Field-level collation must equal the root's (`UNSUPPORTED` naming the Field): a collection has one default.
- `deriveSchema` states a collection's non-simple default collation as `mongodb:<locale>[/<strength>]`.


## Transactions

On a replica set or `mongos`, `transaction(fn)` runs `fn` once in a session transaction (read concern `snapshot`, write concern `majority`) and commits when it resolves; any throw aborts it. `fn` is never run again; only the commit is retried (up to three attempts) when MongoDB cannot tell whether it happened. A write conflict with a change made outside the transaction rolls it back and fails with a plain `Error` (`INTERNAL` for the core), as `@crud-api/memory` does. `createCollection` inside a transaction creates the collection by inserting and removing a placeholder document (MongoDB 8 refuses `create` in a snapshot transaction), so a failed implicit creation creates nothing; change stream watchers see that insert and delete. There is no `dropEmptyCollection`: MongoDB has no conditional drop.

## System Collections

`@schema`, `@operations` and `<slug>/@views` are MongoDB collections of the same name in the same database. `listCollections` lists only regular collections (not views nor time series collections), never system Collections nor MongoDB's `system.*`. A system Collection never written reads as empty. With `systemCollections` (the default), the Server uses this provider as its system storage unless it is given another one (`system`).

## Setup

MongoDB needs almost nothing set up (D322): collections are created by the first insert, `_meta` is a plain subdocument, uniqueness comes from the `_id` index, and validators are written by the provider itself. What remains is one index: the async sweep reads `@operations` by `expiresAt`, so the first insert into `@operations` of each provider instance creates `{ expiresAt: 1 }` named `crud_expiresAt`, outside any session. It has no TTL: expiration belongs to the async module, and a pending operation never expires (ASYNC_RETENTION, S97). An existing index whose first key is `expiresAt` (a TTL index of your own included) counts as present. A failure to create it never fails the write; a missing privilege or an index already named `crud_expiresAt` with another key stops the attempts for that provider instance, any other failure is retried on the next insert.

When the application's user cannot create indexes (no `createIndex` action on the database, for example the built-in `readWrite` role is enough but a custom one may not be), create it once with a user that can:

```sh
export MONGODB_URL=mongodb://admin@localhost:27017/shop   # the database from the path, or --db
npx crud-api-mongodb setup --dry-run   # prints the createIndexes command, changes nothing
npx crud-api-mongodb setup
```

The command also reports, without changing it, a collection whose `$jsonSchema` validator no longer is the one of the `@schema` Resource it keeps in its `$comment` ([Own schema](#own-schema-with-jsonschema)), for example after an edit by hand; validators without a `@schema` Resource are ignored. Exit codes: 0 done, 1 conflict or error, 2 usage. From code, `setupMongoDatabase(db, { dryRun })` returns `{ added, missing, conflicts }`; each item carries its command.

There is no `autoSetup` option: nothing in a user's collection is ever needed, and the index on `@operations`, a collection the provider owns, is already created on first use.

## Own schema with `$jsonSchema`

A Collection has a schema of its own (Schema extension, section 1.5) when its collection has a `$jsonSchema` validator or is listed in `ownSchema`. Its schema is written as a validator with `validationLevel: "strict"` and `validationAction: "error"`: each top-level property with a `dbType` (but `_id`) becomes `properties.<Field>.bsonType: [dbType, "null"]`, nothing else.

- `dbType` vocabulary: the `bsonType` aliases `double`, `string`, `object`, `array`, `binData`, `objectId`, `bool`, `date`, `null`, `regex`, `int`, `timestamp`, `long`, `decimal`, `minKey`, `maxKey` and `number` (any numeric type). A `dbType` whose values `nativeTypes` would downgrade, or that contradicts the Field's `estype`, is refused (`SCHEMA_INCOMPATIBLE`).
- `inferDbType`: `estype: "date"` (or a `string` with `format: "date-time"`) gives `date`, `estype: "bigint"` gives `long`, `estype: "instant"` gives `string` (no BSON type), `string`, `integer` and `number`, `boolean`, `object`, `array` give `string`, `number`, `bool`, `object`, `array`; other `estype`s give none.
- `convertValue`: dates from ISO 8601 date-time text or epoch milliseconds, `long` from integer text or a safe integer, `decimal` from its text, `objectId` from 24 hexadecimal digits; other types are checked against how the provider stores them (`double` refuses an integer within int32, stored as int). A value that cannot be converted is `INVALID_INPUT`.
- `deriveSchema` reads the validator.
- Storage: MongoDB runs no `collMod` inside a transaction, so the `@schema` Resource of such a Collection is kept in the validator itself, as its `$comment`. The schema change and the write of its `@schema` Resource happen in one transaction; when it ends, the provider checks that nothing else was written, aborts the transaction and runs one `collMod` (or `create`) that changes both, atomic by itself (SCHEMA_SOURCE_APPLY, S100). A change outside a transaction, without its `@schema` Resource, with other writes or for two Collections fails `UNSUPPORTED` before anything changes; deleting that `@schema` Resource fails `UNSUPPORTED` (SCHEMA_SOURCE_DELETE).
- Before the change, the stored documents are checked in the transaction's snapshot: one the new validator would refuse fails `SCHEMA_INCOMPATIBLE` with `data.field`, `data.dbType` and `data.id`, changing nothing.
- A write the validator refuses is `INVALID_INPUT` with `data.id`, rule REPR_NATIVE_STORAGE (a constraint of the Data source, S106).
- Races: a document inserted between the data check and the `collMod` is not checked (later writes are); two concurrent schema writes on one Collection both run their command, the last wins and both may store the same `_meta.version`; a concurrent creation of the same collection fails `INTERNAL`, changing nothing; a command whose outcome is unknown (a network error after sending) leaves the pair consistent, but the Client gets an error for a change that may have happened.
- `@schema` is read as the union of its collection and the Resources kept in validators, so a `find` on it takes no filter and no View; each access costs one `listCollections`.

## Views: the pipeline format

`MONGO_PIPELINE_FORMAT`, `application/vnd.mongodb.pipeline+json`, is a native View format (`viewFormats`): a JSON array of aggregation stages, run before the Client's filter, sort, pages, Matched Count and projection (`nativeCombination: { filter: true, sort: true }`). It is not a Search Query format, so `Accept-Query` does not list it.

```json
{
  "_id": "paid-by-month",
  "queryFormat": "application/vnd.mongodb.pipeline+json",
  "query": "[{ \"$match\": { \"status\": \"paid\", \"year\": {{year}} } }, { \"$group\": { \"_id\": \"$month\", \"total\": { \"$sum\": \"$total\" } } }]",
  "params": { "type": "object", "properties": { "year": { "type": "integer" } } }
}
```

- Text templates only: an object query is `UNSUPPORTED` (rule VIEW_TEMPLATE_ENCODING), since a bound string could not be told from the pipeline's own `"$field"` paths (S101).
- Stages allowed (`VIEW_STAGES`): `$match`, `$project`, `$addFields`, `$set`, `$unset`, `$group`, `$sort`, `$limit`, `$skip`, `$count`, `$unwind`, `$bucket`, `$bucketAuto`, `$sortByCount`, `$replaceRoot`, `$replaceWith`, `$facet`, `$setWindowFields`, `$densify`, `$fill`. Any other stage, in sub-pipelines too, and the operators `$where`, `$function`, `$accumulator`, `$rand` and `$sampleRate` at any depth, are `UNSUPPORTED` (rule VIEW_QUERY) in `prepare`. A writing stage (`$out`, `$merge`), at the top or in a sub-pipeline (`$facet`, `$lookup` and `$unionWith` `pipeline`), is `UNSUPPORTED` with rule VIEW_QUERY_READ_ONLY, both when the View is written (`checkViewQuery`, S110, checked on renderings whose values are placeholders) and when it runs (D260). `viewStages` replaces the list (never with `$out` or `$merge`); what another stage reads (`$lookup`: other collections) is then the operator's responsibility.
- Bound values are BSON values, by position: in `$match` (and `$and`, `$or`, `$nor`, `$elemMatch`) a Field's whole condition (`{ $eq: v }`), the operand of `$eq`, `$gt`, `$gte`, `$lt`, `$lte` and `$ne` (not a regular expression), an element of `$in` and `$nin` (not a regular expression nor a document); in expressions (`$expr`, `$addFields`, `$set`, `$project` values, `$group`, `$replaceWith`, `$replaceRoot.newRoot`, `$sortByCount`, `groupBy` and `output` of `$bucket` and `$bucketAuto`, `partitionBy` and `output` of `$setWindowFields`, `partitionBy` and output `value`s of `$fill`, operator arguments) as `{ $literal: v }`; `$limit` and `$skip` take a non-negative integer. A value anywhere else (a stage option, `$sort`, a member name, inside a string literal) or a plain object is `INVALID_INPUT` (rule VIEW_TEMPLATE_ENCODING).
- `$$NOW` is one instant for every read of a `list`; `$$CLUSTER_TIME` is refused.
- Before reading, MongoDB parses and plans the View's stages (`explain`, nothing executed): any server error there is `INVALID_INPUT` (rule VIEW_QUERY) with MongoDB's message. Errors of the Client's filter or of the data stay `INTERNAL`.
- With a top-level composite key, the View reads the Resources as Clients see them (without the provider's `_id`). The View's items are returned as they are (VIEW_AGGREGATED); ties of the Client's sort are ordered by the whole item.

## Conformance

The provider conformance kit (`packages/mongodb/test/conformance.test.ts`, `CRUD_MONGODB_URL` set) runs the 1137 cases of `@crud-api/conformance` 0.15.0 against a fresh database per case. On MongoDB 8.3.17:

| Topology | Passed | Failed | Skipped |
| --- | --- | --- | --- |
| Standalone server | 977 | 0 | 160 |
| Single-node replica set | 986 | 0 | 151 |

A case is skipped only for a configuration MongoDB cannot honour, each with its reason (`SKIP_REASONS` in `test/kit-config.ts`); the run fails on any other skip. The assumptions a case declares, `ownSchema: false` and `collections.<slug>.atomic: false` (S112), are honoured on both topologies: the kit creates no validator, and MongoDB makes several writes atomic only in a transaction.

| Reason | Standalone | Replica set |
| --- | --- | --- |
| `schema`: the in-memory `dbType` vocabulary (D149); MongoDB's is the `$jsonSchema` `bsonType` aliases (D199) | 64 | 64 |
| `fixedFields`: the case declares tables with a fixed set of Fields, a Field without a value read as `null`, and table constraints (S105, S106, D261); a MongoDB document holds any Field and keeps it absent | 15 | 15 |
| `pipeline`: the in-memory test format `application/vnd.crud-api.memory-pipeline+json`; the MongoDB pipeline format has its own tests (D200) | 36 | 36 |
| `nativeTypes`: a tag MongoDB has no type for (`$set`, `$map`, `$undefined`, Temporal tags, `$symbol`; D192) | 11 | 11 |
| `lateWarnings: true`: this provider reports every Warning in `prepare`, never after writing (WRITE_STRICT_LATE_WARNINGS) | 8 | 8 |
| `transactions: true` on a standalone server: MongoDB has transactions only on a replica set or `mongos` (D197) | 7 | 0 |
| `implicitCollections: true` with `failWrites` and no transactions: a `create` that fails must remove the Collection it created, and MongoDB has no conditional drop, so the provider has no `dropEmptyCollection` (D197) | 4 | 2 |
| `collections.<slug>.atomic: true` without transactions: MongoDB makes several writes atomic only in a transaction | 3 | 3 |
| `collationsIncluding`: the case needs a UnQuery named collation (`case-insensitive`, `case-accent-insensitive`), which no MongoDB collation compares exactly (UnQuery D63); the kit skips it as an unmet requirement | 9 | 9 |
| `nativeTypesIncluding`: the case needs a tag MongoDB has no type for (`$set`, application tags); the kit skips it as an unmet requirement (D124) | 3 | 3 |
| `integers: "unbounded"`: MongoDB holds integers within int64 only (D192, D218) | 0 | 0 |

The HTTP notebooks also run against a reference Server on this provider (`bun run notebooks:mongodb`, `CRUD_MONGODB_URL` set): 1797 checks with 0 failures (1806 with `--clock`), on both topologies. CI runs both in `.github/workflows/mongodb.yml`.

Tests need a MongoDB 8 server; without `CRUD_MONGODB_URL` the integration tests are skipped. `scripts/test-db.sh` starts one with Docker (public `mongo:8` image, nothing built), the same way CI does: a standalone server on `localhost:27117`, or a single-node replica set on `localhost:27118` (needed for transactions). From the repository root:

```sh
scripts/test-db.sh mongodb up replica-set        # idempotent; waits until the set is PRIMARY
export CRUD_MONGODB_URL="$(scripts/test-db.sh mongodb url replica-set)"
node --conditions=@crud-api/source --test "packages/mongodb/test/**/*.test.ts"
bun run notebooks:mongodb
scripts/test-db.sh mongodb down                  # removes both topologies' containers
```

Without a topology, `up` and `url` mean `standalone`.

## Limitations

- Standalone servers have no transactions: no atomic writes of several Resources, no own-schema changes, and a `create` that fails after creating its Collection implicitly leaves it empty.
- On a standalone server a `find` reads twice (statistics, page) without a snapshot, so writes made between the reads can make the Matched Count disagree with the page. Replica sets and `mongos` read one snapshot, whatever the `transactions` option says.
- A `list` sorted only by `_id` trusts that `_id`s are strings (MongoDB sorts an `ObjectId` `_id` another tool wrote after every string). Documents another tool wrote that the provider cannot read (an `ObjectId` `_id`, a DBRef with `$db`) are counted in the Matched Count, and fail the `list` when they fall on the returned page, or on any page when the sort runs in memory (see Sorting: decimals, documents, more than 15 sort keys...), since every matched document is then read.
- The in-memory sort fallback is bounded by `sortInMemoryLimit`.
- Each read of a `find` is bounded in time by `maxTimeMS` (default 30 s), on top of any `timeoutMS` of the `MongoClient` the host passes and the server's `defaultMaxTimeMS`.
- `bigint` values outside int64 are `UNSUPPORTED` (S98).
- Filters: equality with `null` on multi-segment paths is `UNSUPPORTED`, and so are an array or object operand holding numbers inside `elemMatch` and a numeric, `like` or `regex` condition on a path of more than six segments (D224).
- Views: items equal for MongoDB but distinct for the CRUD model (`1` and `1n`, an int and a double) tie, and their order may differ between the reads of one `list`, so offset pages over such ties may repeat or skip one; on a standalone server a tied `$sort` or `$limit` inside a View may also differ between reads; a parameter used as a Field name (`$getField: { field: {{f}} }`) lets Clients pick the Field read, which is the author's choice; each `list` by View costs one more round trip (`explain`).
- Own schema: the races listed above; one Collection per transaction.
- Member names starting with `$` are stored escaped (`$$name`), which other tools and a View's stages see.
- Collections with a non-simple default collation (created by another tool, or by a schema with a root `collation`): their `_id` index compares with it (`A` and `a` conflict), while reads use the collation of the query (the simple one when none is declared).
- Text collations: native `mongodb:` names only, one per query (see Text collation).
- The replica-set kit is slow (about 110 ms per case, about 4 minutes in all, against 20 seconds on a standalone server).

## Conformance declaration

`conformance` declares the CRUD Base specification `0.4.0` with the ten Base operations (`get`, `list`, `create`, `clone`, `patchById`, `patchByQuery`, `replaceById`, `replaceByQuery`, `deleteById`, `deleteByQuery`) and no extension: extensions are packages of their own, which run over any provider.

```ts
import { conformance } from "@crud-api/mongodb";
```

## License

Apache 2.0. Copyright 2026 Gustavo Gondim. See [LICENSE](LICENSE).
