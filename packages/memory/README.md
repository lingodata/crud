# Only for tests, examples and prototypes: no persistence

`@crud-api/memory` is the in-memory provider of the CRUD API reference implementation. It keeps every Resource in JavaScript maps inside the process, so **all data is lost when the process ends**: use it for tests, examples and prototypes, never to keep real data. It implements the whole provider contract of `@crud-api/core` (primitives, transactions, system Collections, the testing harness) and serves as the reference the other providers are compared against.

ESM only, requires Node 24 or later (also runs on Bun and Deno). Apache-2.0.

## Usage

```ts
import { createCrudServer } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";

const provider = createMemoryProvider({ collections: { books: {} } });
provider.testing.seed("books", [{ _id: "dune", title: "Dune", year: 1965 }]);

const server = createCrudServer({ provider });
const result = await server.execute({ operation: "get", collection: "books", id: "dune" });
```

`createMemoryProvider(options?)` returns a provider with a `testing` harness: `seed(collection, resources, info?)` creates or fills a Collection (an existing ID is replaced; `info` sets `key`, `atomic`, `idKinds`), and `snapshot(collection)` returns copies of its Resources in insertion order (`undefined` when the Collection does not exist). `inspectNative(collection, id, path)` tells how the value at `path` is stored (REPR_NATIVE_STORAGE): `ecsonTag` is the ECSON tag of the stored value itself (`$date`, `$bigint`, `$set`, ...), `null` for a JSON value (a downgraded value is stored in its plain JSON form, so it has none), and `nativeType` its JavaScript type (`Date`, `bigint`, `string`, ...). The one exception is a `bigint`: its plain JSON form is a `bigint` too, so it reads `$bigint` only when `$bigint` is among `nativeTypes` (D91). Tags are read with the codec of the last executed primitive, so data that was only seeded (no primitive ran yet) is read with the core type set: a value of an extension type, such as a `Rel`, reads its tag once the Server has run a primitive with its codec.

How it works:

- Filtering evaluates the UnQuery filter over the whole Collection with `createMatcher` from `@unquery/core`, so it is exact by construction. A real provider must translate filters to its data source instead.
- The Server's ECSON codec (type sets of the enabled extensions) reaches `createMatcher` through the context, so a Search Query operand of an extension type (a `Rel`) is compared exactly; without a codec in the context the default codec of `@ecson/core` applies, which knows `$rel`; with a codec that leaves the References type set out such an operand is refused (`INVALID_INPUT`), never matched approximately (D111).
- Sorting uses the comparator of `@crud-api/core` (null and missing lowest, the Base total order of types). A sort path with an index sorts by that element; a path that crosses an array without an index sorts as missing, and `find` reports one `SORT_ARRAY_PATH` Warning for each such path found in the matched Resources (SORTING_ARRAY_PATH).
- Pages are offsets, or cursors: an opaque base64url token of the next offset.
- Values are stored as host values (`Date`, `bigint`, `Set`, ...), copied on the way in and out. A value whose ECSON tag is not in `nativeTypes` is stored in its plain JSON form and reported with a `TYPE_DOWNGRADED` Warning.
- `transaction` is copy-on-write: the callback works on a copy of the maps, and when it resolves the Collections it wrote are swapped in; when it throws the copy is discarded. Versions are kept per Collection (D179, amends D44): a write committed outside the transaction, while it runs, on a Collection the transaction read or wrote makes it fail (rolled back) instead of being lost, while a write on another Collection is kept. That lets the Async extension write operation states (progress) in `@operations` outside the data transaction when this provider is also the system storage; two concurrent writes on one Collection still roll each other back.
- Progress (ASYNC_PROGRESS, D167): while an operation runs asynchronously (`ctx.progress` set by the core), `insert` and `remove` with more than one Resource report `ctx.progress(i, total)` after each Resource, once the all-or-nothing checks passed (a refused `insert` reports nothing). One-Resource calls and `replace` report nothing, so a write by query without transactions, which writes one Resource per primitive, shows no progress. Inside a transaction the reports come while writing the copy, so a later rollback can undo writes that progress already showed (the operation's final state is then `failed`).
- `insert` writes all of its Resources or none: an ID already stored (or repeated) fails with `CONFLICT` before anything is written.
- System Collections (names starting with `@` or containing `/@`, such as `@schema`, `@operations`, `orders/@views`) always exist when `systemCollections` is true and are created on their first write. Nothing is used as system storage unless the server is given this provider explicitly.

## Options

Every capability can be toggled, so tests can reach each branch of the core:

- `name`: provider name, default `memory`.
- `transactions`: the `transaction` method exists, default true.
- `count`: Matched Count on `find`, default true.
- `offset`: offset pages, default true.
- `cursor`: cursor pages, default true.
- `maxLimit`: the largest page served, default none (the Server's `limits.maxLimit`, default 1000, caps every page anyway, D334). A page above it (or without a limit) is a programming error of the caller (`RangeError`); the provider never truncates silently.
- `defaultLimit`: the page size suggested when the Client sends none, default none (the Server's default, 100, applies then, D334).
- `clientIds`: Client IDs accepted, default true.
- `generator`: who generates new IDs, `core` (default; every inserted Resource must have an ID) or `provider` (sequential numeric strings `"1"`, `"2"`, ... per Collection).
- `idKinds`: Client ID kinds, default `["uuid-hex", "uuid-base64url", "slug", "string"]`, where `string` is any valid Resource ID (Base `ID_STRING`, such as `São Paulo`); `["uuid-hex"]` gives a Collection that takes only UUIDs, where any other valid ID fails with `NEGOTIATION` (`RES_NO_IDS`).
- `nativeTypes`: ECSON tags stored natively (such as `["$date", "$bigint"]`), or `"all"` (default).
- `integers`: the integers the simulated Data source holds exactly, `"unbounded"` (default) or `"int64"`. With `"int64"`, a write with a `bigint` outside int64, native or downgraded, fails with `UNSUPPORTED` before anything is written: neither a native type nor its plain JSON form, a JSON number, would hold it exactly (Base `REPR_DOWNGRADE`, D218), as in MongoDB.
- `implicitCollections`: Collections created on the first `create`, default false. `createCollection` is always available for explicit creation; the transaction object has its own `createCollection`, rolled back with it, and `dropEmptyCollection` removes a Collection only when it is empty.
- `systemCollections`: system Collections accepted, default true.
- `sortFields`: sorting by Fields, default true.
- `sortNullsLowest`: null and missing sorted lowest, default true.
- `projection`: projection pushed down to `find` and `findByIds`, default false (full copies; the core applies the projection either way).
- `lateWarnings`: `TYPE_DOWNGRADED` reported by `execute` after writing instead of `prepare`, default false.
- `operators`: UnQuery operators declared, default every operator of the evaluator (`evaluatorOperators`). `regex` runs ECMAScript's `RegExp`, which backtracks: a pattern such as `^(a+)+$` can block the process, so leave it out when Clients are not trusted (this provider is meant for tests).
- `queryFormats` and `nativeQuery`: native Search Query formats declared, with the function that translates their text into an UnQuery filter (inside `prepare`), default none.
- `collections`: Collections that exist from the start, empty, each with an optional `key`, `atomic` and `idKinds`.
- `pipeline`: the native pipeline format below (`true`, or `{ filter?, sort? }` to choose `nativeCombination`), default off.
- `failWrites(request, resource)`: returns a `CrudError` to make that Resource's write fail, to simulate partial writes. An `insert` checks every Resource before writing any.

Text collations (D270) need no option: `acceptsCollation` accepts the three UnQuery named collations, which the evaluator honours exactly in filters and sorts (UnQuery's `collationKey`); no native collation is accepted, and a sort key under one fails `UNSUPPORTED` before reading.

## Schema simulation

`schema` makes the provider behave as a Data source with a schema of its own (D149), so the Schema extension can be tested against it. Without the option the provider has no `schema` hooks: it has no own schema, accepts no `dbType` and cannot derive a schema, and `applySchema` is `UNSUPPORTED`.

```ts
const provider = createMemoryProvider({
  schema: { ownSchema: { people: { name: "text", age: "integer" } } },
});
```

- `ownSchema` lists the Collections with a schema of their own and their initial columns (Field to `dbType`). They exist from the start (their other options come from `collections`) and are never removed by `dropEmptyCollection`.
- The `dbType` vocabulary: `text` (string), `integer` (safe integer number), `number`, `boolean`, `timestamp` (`Date`), `bigint` and `json` (any value). `acceptsDbType` is membership in it; an unknown `dbType` in the option is a `RangeError`.
- `inferDbType` (SCHEMA_DB_TYPE_INFER): `estype` `date` or `instant`, or `type: "string"` with `format: "date-time"`, gives `timestamp`; `estype: "bigint"` gives `bigint`; `type` `string`, `integer`, `number` and `boolean` give `text`, `integer`, `number` and `boolean`; anything else gives `json`.
- `convertValue` (SCHEMA_VALUE_NO_ESTYPE): `null` stays `null`; `timestamp` converts an ISO 8601 date-time with seconds and an offset, of a date that exists, or an integer of epoch milliseconds; `bigint` converts a digit string or a safe integer number; the other types keep a value of their own type. A value that cannot be converted is `INVALID_INPUT`.
- `deriveSchema` (SCHEMA_DERIVE) returns `{ type: "object", properties }` with `_id` (`text`) and one property per column, each with its `dbType` (`timestamp` is described as `{ type: "string", format: "date-time" }`, `bigint` as `{ estype: "bigint" }`, `json` as `{}`), read from the committed state (not from a transaction in progress); `null` for a Collection without an own schema.
- `applySchema` replaces the columns with the top-level properties that have a `dbType` (but `_id`). `prepare` is the dry run: an unknown `dbType` is `SCHEMA_INCOMPATIBLE`. `execute` checks, for each changed or new column, that every stored value is missing, `null` or of the new type; otherwise it fails with `SCHEMA_INCOMPATIBLE` and changes nothing (SCHEMA_SOURCE_INCOMPATIBLE). The columns live in the Collection's store, so a transaction rolls them back with its writes. Without `fixedFields`, the writes themselves are not checked against the columns: the Server converts values with `convertValue` first.
- `collation` (D270): `{ "<slug>": "<collation>" }`, the default text collation of a Collection of `ownSchema` (`case-insensitive` or `case-accent-insensitive`; another value, or a Slug outside `ownSchema`, is a `RangeError`), as a Data source whose tables carry one. `deriveSchema` states it at the root of the schema (SCHEMA_COLLATION_DERIVE), and `applySchema` accepts a root `collation` only when it equals it (`exact` without the option), otherwise `UNSUPPORTED`, rule SCHEMA_COLLATION_SOURCE, `data.collation` and no `data.field`. Field-level collations need nothing of the Data source: the evaluator applies them.
- `fixedFields: true` (default false) makes the Collections of `ownSchema` tables with a fixed set of Fields, their columns (S105, S106):
  - A write (`prepare` of an `insert` or `replace`) whose Resource has a top-level Field without a column, or a value its column cannot hold (the same check as `applySchema`: `text` holds only strings, `integer` only safe integers, and so on; `null` fits every column), fails with `UNSUPPORTED` (rule REPR_NATIVE_STORAGE, `data.field` the Field) before anything is written. `_id`, the top-level Fields of a composite key and `_meta` (kept by the provider outside the columns, S109) need no column. Values are checked as received, before the downgrade: a typed column has no place for the plain JSON form of another type either (S107). The columns are those of the state the primitive runs on: a transaction's `prepare` sees the columns it applied.
  - A column without a value is stored as `null`, so it reads as `null` (FIELDS_MISSING_AS_NULL): a create or replace that leaves it out, a Merge Patch that removes it, a JSON Patch `remove` (which succeeds, as the member exists), `exists` (always true on a column) and a strict schema that refuses `null` all see it so. A column added by `applySchema` is `null` in the Resources already stored, and `testing.seed` fills the columns too (it refuses nothing: it plays the Data source itself).
  - A column `applySchema` removes is dropped with its values from the stored Resources, as a table drops it (SCHEMA_SOURCE_APPLY, S108, D261); without `fixedFields` the values stay (`applySchema` changes only the columns).
- `constraints` (D261, S106): `{ "<slug>": [ ... ] }`, constraints of the Data source on the Collections of `ownSchema`, each `{ name, notNull: "<column>" }`, `{ name, unique: ["<column>", ...] }` (a Resource with `null` or no value in one of them shares nothing, as SQL's `UNIQUE`; equality is UnQuery's `eq`) or `{ name, check: <UnQuery filter in its JSON syntax> }` (every Resource written must match it; a `null` it does not match fails it, so write `{ "@or": [{ "age": null }, { "age": { "@gte": 0 } }] }` for a nullable column). `execute` checks them on each Resource an `insert` or `replace` writes, a missing Field reading `null`, in the request's order and before writing any: the first refusal is `INVALID_INPUT` with `data.id` and rule REPR_NATIVE_STORAGE, its message naming the constraint, as `@crud-api/postgres` reports it; an ID already stored stays `CONFLICT` (RES_CONFLICT). A replaced Resource is checked against the others, not itself. Seeding refuses nothing. A constraint on a column `applySchema` removes goes with it; a check constraint stays. A bad declaration is a `RangeError` when the provider is created.

```ts
const provider = createMemoryProvider({
  schema: { ownSchema: { people: { name: "text", age: "integer" } }, fixedFields: true },
});
// create { _id: "a", name: "Ann" } returns and stores { _id: "a", name: "Ann", age: null }
// create { _id: "b", nick: "B" } fails with UNSUPPORTED, data.field "nick"
```

## Pipeline format

`pipeline` makes the provider run a native query language of its own (D162), a stand-in for SQL or an aggregation pipeline, so the Views extension (`@crud-api/views`) can be tested with native, bound and aggregated queries. Without the option nothing changes.

```ts
import { createMemoryProvider, MEMORY_PIPELINE_FORMAT } from "@crud-api/memory";

const provider = createMemoryProvider({ pipeline: true }); // or { filter: false } or { sort: false }
// a pipeline in the Search Query of list, or as the query of a View
const text = '{ "filter": { "status": "paid" }, "group": { "by": { "month": "month" }, "count": "orders", "sum": { "total": "total" } } }';
```

- `MEMORY_PIPELINE_FORMAT` (`application/vnd.crud-api.memory-pipeline+json`) is appended to `queryFormats`, and `nativeCombination` is `{ filter, sort }` (each default true): whether the Client's filter and sort keys apply to the items of a View's native query (D155).
- A pipeline is a JSON object `{ filter?, group? }`. `filter` is an UnQuery JSON filter over the Collection's Resources, read in `_id` order. `group` is `{ by?, count?, sum?, min?, max?, avg? }`, where `count` names the column of the row count and the others map output names to Field paths in dot notation: one row per distinct tuple of `by` values (first-appearance order, missing as `null`), with the number of Resources in `count`, `sum` and `avg` over finite numbers (`sum` 0 and `avg` `null` without any) and `min` and `max` in the core's sort order (missing and `null` ignored). Rows have no `_id` (VIEW_AGGREGATED). The member `out` stands for a writing stage, as MongoDB's `$out`: it is never run, and a View with it is refused with `UNSUPPORTED` (rule VIEW_QUERY_READ_ONLY) when written, through `checkViewQuery`, and again when it runs (a Search Query with it: rule SEARCH_QUERY_FORMATS). Any other member, or a malformed one, is `INVALID_INPUT`.
- It is accepted as the text of a `list` Search Query (`find.native`) and as a rendered View query (`find.view`). In the text form of a View query, each bound value takes the place of a JSON value with its type; a value inside a string literal or used as a key, and a plain-object value (also inside a list, which the filter would read as operators, S82), are `INVALID_INPUT`, rule VIEW_TEMPLATE_ENCODING, so a value can never change the pipeline.
- The Client's filter, sort, Matched Count, offset and cursor pages and projection push-down then apply to the items, as for any `find`.

## Conformance

`conformance` declares the CRUD Base specification `0.4.0` with the ten Base operations (`get`, `list`, `create`, `clone`, `patchById`, `patchByQuery`, `replaceById`, `replaceByQuery`, `deleteById`, `deleteByQuery`) and no extension.

```ts
import { conformance } from "@crud-api/memory";
```
