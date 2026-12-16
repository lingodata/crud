# Conformance vectors

Language-independent test vectors for the CRUD API specifications (`specs/`).

This repository follows the family's **common vector format, version 1**, owned by ECSON: [ecson/conformance/README.md](https://github.com/lingodata/ecson/blob/main/conformance/README.md). That document defines the files, the cases, `name`, `rule`, `op`, `input`, `expect`, `error.rule`, `options`, `requires`, `note`, the host value description language (its section 4), the comparison of JSON texts and of host values, and the capabilities (`requires`). This document does not repeat any of it: it only lists the **CRUD additions**.

## 1. Spec ids

`spec` of a vector file is one of these ids, and `specVersion` is the version of that specification the vectors follow:

- `crud-base`: Base Specification (`specs/base`), version `0.4.0`.
- `@crud-api/async`: Asynchronous Operations Extension (`specs/async`), version `0.3.0`.
- `@crud-api/metadata`: Resource Metadata Extension (`specs/metadata`), version `0.2.0`.
- `@crud-api/relationships`: Relationships Extension (`specs/relationships`), version `0.3.0`.
- `@crud-api/schema`: Schema Extension (`specs/schema`), version `0.4.0`.
- `@crud-api/views`: Views Extension (`specs/views`), version `0.3.0`.
- `@crud-api/http`: HTTP Protocol (`specs/http`), version `0.4.0`.
- `@crud-api/mcp`: MCP Protocol (`specs/mcp`), version `0.4.0`.

`typeSets` is not used.

## 2. Errors

```json
{
  "name": "unknown collection",
  "rule": "COLLECTION_NOT_FOUND",
  "op": "execute",
  "input": { "operation": "get", "collection": "nope", "id": "a" },
  "error": { "rule": "COLLECTION_NOT_FOUND", "code": "NOT_FOUND", "target": "collection" }
}
```

`error` is `{ rule, code, target?, data?, state?, meta? }`:

- `rule`: the rule code the failure is attributed to (the `rule` of the error the implementation raises).
- `code`: the CRUD error code (`INVALID_INPUT`, `NOT_FOUND`, `CONFLICT`, ...). It replaces the `category` of the common format, which these vectors do not use.
- `target`: the target of a `NOT_FOUND` error (`collection`, `resource`, ...). Compared only when listed.
- `data`: a subset of the extra Problem Details members of the error (`unqueryCode`, `supported`, `warnings`, ...). Only the listed members are compared. `warnings` is compared like the Warnings of `meta` (section 4): as a multiset of `{ code, ...members }` objects.
- `state`: the Collections after the failed case (same shape as `expect.state`, section 4), for cases that check that a failed write left nothing behind.
- `meta` (engine cases): the `ResultMeta` of the failed operation, compared like `expect.meta` (section 4), for example `{ "modifiedCount": 0 }` (WRITE_MODIFIED_COUNT) or the `correlationId`. Not compared when omitted.

Messages are never compared. `error.rule` and the rules in `rule` both count for coverage.

## 3. Fixtures

`fixtures` (member of a case) is the state of the Collections before the case, seeded into the provider under test:

```json
"fixtures": { "orders": [ { "type": "object", "value": { "_id": "a", "total": 10 } } ] }
```

Each Collection slug maps to a list of Resources written in the host value description language. Collections not listed do not exist (unless the provider creates them implicitly). An empty list is a Collection that exists and is empty.

What varies per Collection (the key, `atomic`, `idKinds`) is not part of `fixtures`: it is declared in `options.provider.collections` (section 6), and the fixtures of that Collection are then seeded under its key:

```json
"options": { "provider": { "collections": { "orders": { "key": ["store", "number"] } } } },
"fixtures": { "orders": [ { "type": "object", "value": { "store": 12, "number": 345, "total": 99.9 } } ] }
```

## 4. Results of `execute` (engine cases)

`expect` of an engine case is `{ result, meta, state? }`:

- `result`: the described Result: one Resource for `get`, a list of Resources for `list` and for writes, `null` when no Resources are returned (minimal returns, deletes). Compared with the structural comparison of the description language, matchers included (section 5).
- `meta`: the expected `ResultMeta` as plain JSON. It is compared as a **subset**: only the listed members are compared (`matchedCount`, `modifiedCount`, `upserted`, `nextCursor`, `hasNext`, `representation`, `specs`, `correlationId`, `annotations`, ...). Matcher objects are allowed as values. `annotations` (D144: what extensions tell the Protocols about the Result, such as `{ "schema": { "collection": "orders", "version": 3 } }` of a read on a Collection with a schema) is compared like the other members: a subset of its keys, each value as plain JSON. The exception is `warnings`:
  - when omitted, **no Warnings must be reported**;
  - when present, the reported Warnings must match exactly as a **multiset** of `{ code, ...members }` objects: the `message` is never compared, listed members are compared, unlisted members are ignored.
  - listed or not, no reported Warning may have a member whose name does not follow Base `WARN_MEMBER_NAMES` (lowercase ASCII letters, digits, `_` and `-`, starting with a letter); the same holds for the Warnings in the `data.warnings` of an error.
- `state`: optional; the full state of the listed Collections after the case (`{ "orders": [<description>, ...] }`, Resources in the description language). Collections not listed are not compared; `null` instead of a list means the Collection does not exist (`{ "orders": null }`). Resources of a Collection are compared ignoring order, unless `expect` also has `"ordered": true` (`{ "result": ..., "meta": ..., "state": ..., "ordered": true }`), which makes `state` order-sensitive; `error` accepts the same member for `error.state`.

An operation accepted to run asynchronously (Asynchronous Operations Extension, D176) has `accepted` instead of `result`: `{ "accepted": { "status": "pending", "expiresAt": "<ISO instant>", "id"?: "<Operation ID>" }, "meta": ..., "state"? }`. `status` is compared always, `expiresAt` (the state's Unix ms instant as ISO text) and `id` (exact) when listed; any other member of `accepted` is a bug of the case. Whatever the case lists, the Operation ID must be a UUIDv7 in `uuid-hex` (ASYNC_OPERATION_ID). A case that expects `accepted` fails on a synchronous result, and one that expects `result` fails on an accepted operation. `meta` is compared as above (the accepted response has `specs`, `representation`, `correlationId` and the Warnings found so far, D167).

## 5. Matchers

For values the implementation chooses, a description may be a matcher (proposed upstream to the format owner, since it is general):

- `{ "type": "match", "kind": "uuidv7" }`: a UUID in lowercase hex `8-4-4-4-12`, version nibble `7`, variant `10xx`.
- `{ "type": "match", "kind": "uuid-base64url" }`: 22 characters of `[A-Za-z0-9_-]` that decode to 16 bytes (canonical, without padding).
- `{ "type": "match", "kind": "crc32-base64url" }`: 6 characters of base64url without padding that decode to 4 bytes.
- `{ "type": "match", "kind": "string" }`: any string (a Resource ID generated by the provider, whose form is the provider's).
- `{ "type": "match", "kind": "any" }`: any value.

Matchers appear in `expect`, `error.data` and `meta`, at any depth. They are never valid in `input` or `fixtures`, which build values.

## 6. Options

`options` of a case (all optional):

- `clock`: the injected clock, an ISO 8601 instant string or epoch milliseconds. Every time the engine reads, such as the timestamp of generated UUIDv7 IDs, comes from it. Default: `2025-12-01T00:00:00Z`. The random source of the engine is deterministic too (bytes 1, 2, 3, ...), so a generated UUIDv7 is reproducible.
- `ids`: a list of IDs the injected ID source (`generateId` of `createCrudServer`) hands out in order, for cases that need exact generated Resource IDs. Without it, cases use matchers (`uuidv7`). A case that needs more IDs than it lists fails. Correlation IDs never come from it.
- `provider`: the options of `createMemoryProvider` as JSON (`transactions`, `count`, `offset`, `cursor`, `maxLimit`, `defaultLimit`, `clientIds`, `generator`, `idKinds`, `nativeTypes` as a list of ECSON tags, `implicitCollections`, `sortFields`, `sortNullsLowest`, `projection`, `lateWarnings`, `operators`, ...; see the README of `@crud-api/memory`). Two members differ from the JavaScript options:
  - `collections`: `{ "<slug>": { key?, atomic?, idKinds? } }`, where `key` is written like the `key` of the pure operations (section 7): `"_id"` or a list of field path texts. `atomic: false` states what the case assumes (S112): writes on several Resources of that Collection are not atomic without a transaction (partial writes, `WRITE_PARTIAL`, `WRITE_ATOMIC_STRICT`); memory's default, and a provider whose writes are always atomic skips the case.
  - `failWrites`: declarative, a list of `{ id, code, rule?, data?, on? }`. The write of the Resource whose Resource ID text is `id` (in a primitive of kind `on`: `insert`, `replace` or `remove`; any kind when omitted) fails with a `CrudError` of that `code`, `rule` and `data`, as if the Data source refused it. Example: `[{ "id": "b", "code": "CONFLICT", "rule": "RES_CONFLICT" }]`; `{ "id": "d", "code": "INTERNAL", "data": { "retryAfter": 30 } }` is a Data source unavailable for 30 seconds (HTTP 503, D96), and a code the Server does not know becomes `INTERNAL` (D66).
  - `schema`: the Data source schema simulation of `@crud-api/memory` (D149), `{ "ownSchema": { "<slug>": { "<field>": "<dbType>" } } }`: the listed Collections enforce a schema of their own (they exist from the start, with those columns) and the provider has the `schema` hooks (`acceptsDbType`, `inferDbType`, `convertValue`, `ownSchema`, `deriveSchema`, `applySchema`), so the Schema extension sees a Data source with a schema of its own (SCHEMA_SOURCE_*, SCHEMA_DB_TYPE_*, SCHEMA_DERIVE_*). Passed to `createMemoryProvider` as it is. With the kit it is a requirement on the provider the factory creates: it must have `provider.schema` (hooks), or the case is skipped; the kit does not check which Collections or dbTypes the hooks know, so a provider that has hooks of its own accepts the case as the factory's promise (D90).
    - `"collation": { "<slug>": "<named collation>" }` (D273): the default text collation of a Collection of `ownSchema`, as a Data source whose containers carry one: `deriveSchema` states it, and `applySchema` accepts a root `collation` only when it equals it (Schema `SCHEMA_COLLATION_SOURCE`, `SCHEMA_COLLATION_DERIVE`).
    - `"fixedFields": true` (S105, S106): the Collections of `ownSchema` are tables with a fixed set of Fields, their columns. A write naming a Field without a column, or a value its column cannot hold, fails with `UNSUPPORTED` (Base `REPR_NATIVE_STORAGE`, `data.field`) before anything is written, and a column without a value reads as `null` (Base `FIELDS_MISSING_AS_NULL`). A column the applied schema removes is dropped with its values (`SCHEMA_SOURCE_APPLY`, S108). `"constraints"` declares constraints of the Data source on those tables (`notNull`, `unique`, `check`, as in the README of `@crud-api/memory`; D261): a write one refuses fails with `INVALID_INPUT` (Base `REPR_NATIVE_STORAGE`, `data.id`), an existing ID stays `CONFLICT`. Cases in `vectors/base/engine-fixed-fields.json` and `vectors/schema/engine-fixed-fields.json`; as members of `schema` they are part of the same requirement (the PostgreSQL factory creates such tables and constraints as declared, D261).
  - `pipeline`: `true` or `{ "filter"?, "sort"? }` (each flag defaults to true), passed to `createMemoryProvider` as it is (D162): the provider runs the native `pipeline` format `application/vnd.crud-api.memory-pipeline+json`, a stand-in for the native query language of a real Data source, so that the Views vectors can exercise native and aggregated Views (D155). The flags are `nativeCombination`: whether the provider combines the Client's filter and sort with the items of a native query. With the kit it is a requirement (D165): the provider must declare the format in `queryFormats` and a `nativeCombination` equal to the flags, or the case is skipped.
  - `ownSchema`: only `false`, stating what the case assumes (S112): no Collection of the case has a schema of its own in the Data source, so a written schema is stored as written, may be deleted and needs no `dbType` (memory's default). The memory runner leaves it out (a case that also gives `schema.ownSchema` Collections is a bug); with the kit, only the factory can honour it, as `failWrites`, and a provider whose Data source always has its own schema skips the case. The HTTP notebooks do not generate such cases: a black-box Server cannot be configured so.
  - `integers`: `"unbounded"` (the memory default) or `"int64"`, the integers the Data source holds exactly, passed to `createMemoryProvider` as it is (D218). With `"int64"`, a `bigint` outside int64 has no exact form, native or plain JSON, so its write fails with `UNSUPPORTED` (Base `REPR_DOWNGRADE`). With the kit, only the factory can honour it, as `failWrites`.
  - `nativeTypesIncluding`: a requirement only, a list of ECSON tags the provider must store natively, at least (a provider declaring `nativeTypes: "all"` meets any list). The Metadata vectors require `["$date", "$rel"]`, the types `_meta` holds (D124).
  - `collationsIncluding`: a requirement only, a list of text collation names the case's schemas and Search Queries use (Schema `collation`, UnQuery `@collate`; D270, D273). The provider must accept each (`provider.acceptsCollation`); `exact` is always met, and a provider without `acceptsCollation` meets no other. The memory runner ignores it (memory honours the three named collations). The Schema collation vectors require `case-insensitive` or `case-accent-insensitive`.
  Options that are functions (`nativeQuery`) cannot be written in JSON.
  With the provider conformance kit of `@crud-api/conformance` (`runProviderConformance`), each member is a requirement on the provider the factory creates for the case: it must declare the same capability, or the case is skipped with the unmet member (an unknown member is unmet; `failWrites` and `nativeQuery` are the factory's promise). A member left out is not required: the defaults of `@crud-api/memory` are the reference configuration the vectors are written against, and another provider runs the case with its own defaults (D90). A case that depends on a capability should therefore state it here, even when it is a memory default.
- `server`: options passed to `createCrudServer`: `limits`, `customParams`, `specs`, `representations`, ... `codec` is a name, not an object: `"references"` is the default codec of `@ecson/core` 0.2.0 (core, References and Error type sets), so a `$rel` in a Search Query operand is read as a `Rel` and compared by the evaluator (D82); the name stays so that a case says it needs `$rel`, and a case without `codec` gets the same codec. `"core"` leaves the References and Error type sets out, so `$rel` and `$error` are unknown tags (D111). Any other name is a bug of the case. `extensions` is a list of the extensions the case enables, in order: a name is built by the kit (`"metadata"` is `metadata()` of `@crud-api/metadata`, `"relationships"` is `relationships()` of `@crud-api/relationships`, `"schema"` is `schema()` of `@crud-api/schema`, `"views"` is `views()` of `@crud-api/views` (D165); an unknown name is a bug of the case), an object with `extension` is built by the kit with its `options` (`{ "extension": "relationships", "options": { "validate": true } }`, D133; `{ "extension": "schema", "options": { "forceStrict": true } }`, whose options are those of `schema()`: `forceStrict` and `validator`, which a JSON case cannot give, so `forceStrict` alone; `{ "extension": "views", "options": { "views": { "orders": [ <View Resource>, ... ] } } }` gives configuration Views, D165), and any other object is a declaration without hooks (`{ "name", "spec", "versions" }`) passed to the server as it is, so that a case can declare a specification without its behaviour; and an extension the kit was given already (`runProviderConformance({ extensions })`) is not enabled twice (D124). The kit orders them by their `before` declarations (D137): `["metadata", "schema"]` and `["schema", "metadata"]` build the same server, `schema` first. A case about the Views extension enables `["schema", "views", "metadata"]` (Views `requires` Schema, which requires Metadata). A case about the Schema extension enables `["schema", "metadata"]` (Schema `requires` Metadata; add `"relationships"` for references), so `_meta` and `meta.annotations` are there. Without it, a case runs the Base alone, so `_meta` is an unsupported reserved Field there (FIELDS_RESERVED_UNSUPPORTED).
  `"async"` is `asyncOperations()` of `@crud-api/async` (D176), built for every case with a manual runner the case keeps: an accepted operation runs only on a `settle` step of a `sequence` (section 7), so nothing runs behind the case's back. `{ "extension": "async", "options": { ... } }` takes `operations` (the operations that may run asynchronously; the others are sync only), `only` (true: those operations are async only), `retention` and `pollInterval` (ms) as `asyncOperations` does, and two JSON forms: `operationIds`, a list of UUIDv7 Operation IDs handed out in order (a case that accepts more operations than it lists fails), and `owner: true`, the owner of a state being the request's `meta.principal` when it is a string (D169). Any other option is a bug of the case. A case that names `async` always gets the kit's own, even when the kit was given an instance (an instance attaches to one Server only). Without `operationIds`, the Operation ID comes from the Server's UUIDv7 generator over `clock` and the deterministic random source: a case that writes it exactly gives a `meta.correlationId`, so that no random bytes go to a generated Correlation ID first (D177). `async` needs the system storage (it keeps `@operations` there): with the kit, the system storage must declare `systemCollections`, or the case is skipped.
  - `system`: `"separate"` runs the case with a system storage (design 6.10) that is not the provider under test, a second provider created like the first (`createProvider(config, testCase)` again in the kit, another memory provider with the same `options.provider` in the repository runner), so that a schema written to `@schema` does not live next to the data. Without it, the Server's default holds: the provider is its own system storage. With `"separate"`, every Collection of `fixtures` whose name starts with `@` (`@schema`, `@operations`) or whose last segment does (`orders/@views`, D165) is seeded into the system storage, every other one into the provider, and `state` (`expect.state`, `error.state`) reads the `@` Collections from the system storage and the others from the provider; a Collection of `options.provider.collections` follows the same rule. The system storage gets the same `options.provider` as the first provider (including its requirements in the kit: a case is skipped when the factory returns null for it or when it does not meet them). Any other value is a bug of the case.
  The same codec reads the descriptions of the case: in `fixtures`, input `resources` and expected values, an `unknown` description whose tag it knows names its host value (`{ "type": "unknown", "tag": "$rel", ... }` is a `Rel`), and such values compare by their typed value (D88).

## 7. Operations

- **Pure** (no provider): run against `@crud-api/core` directly, and the header codecs against `@crud-api/http/headers` (spec `@crud-api/http`, `vectors/http/headers.json`); documented in the table below.
- **Engine**: `execute`, `inspectNative` and `sequence`, run against `@crud-api/memory` seeded with `fixtures`.
- **Protocol**: `http`, run against `createFetchHandler` of `@crud-api/http` over `@crud-api/memory` seeded with `fixtures` (spec `@crud-api/http`, `vectors/http/*.json` except `headers.json`), and `mcp`, run against `handle` of `createMcpTools` of `@crud-api/mcp` the same way (spec `@crud-api/mcp`, `vectors/mcp/*.json`). Only the repository runner runs them: the provider conformance kit runs the engine operations and never offers Protocol cases to `filter`.

### Pure operations

`key`, where an operation takes one, is `"_id"` (the default: the Resource ID is the `_id` Field) or a non-empty list of field path texts in key order (`["store", "number"]`, `["_id.store", "_id.number"]`): a composite key. A field list is text (`"name,-address.zip"`) or a JSON array of strings with the same meaning.

The output of an operation is compared in one of two ways: **described** (a host value, compared with the structural comparison of the description language, matchers included; `expect` is a description) or **JSON** (plain JSON compared as JSON: objects by members in any order, arrays in order, everything else exactly; matchers allowed). An operation fails with the error `error` lists (section 2): the operation lets the `CrudError` propagate, and the runner compares `code`, `rule`, `target` and the `data` subset.

| `op` | `input` | `expect` / `error` |
|---|---|---|
| `parseFieldList` | A field list other than the Sorting Parameter (such as a Projection Parameter): text or list of strings. | JSON: list of `{ path: [segment, ...], modifier: bool }`; `modifier` is the `-`. Error: `INVALID_INPUT`, rule `FIELD_LIST_NO_INDEX` (an index) or `FIELD_LIST_PATHS`, `data.unqueryCode` when UnQuery rejected the path. |
| `normalizeProjection` | `{ fields, key? }` | JSON: `{ include: [path, ...] \| null, exclude: [path, ...] }`: the listed paths in order followed by the key paths PROJECTION_ID adds; `null` when no path is listed. Error as `parseFieldList`. |
| `applyProjection` | `{ resource: <description>, fields, key? }` | Described: the projected Resource. Error as `parseFieldList`. |
| `sortKeys` | `{ sort: <field list> \| null, key? }` | JSON: list of `{ path, direction: "asc" \| "desc" }`, with the Resource ID key(s) added last (SORTING_DEFAULT). The Sorting Parameter may have indexes (SORTING_ARRAY_PATH): an index is a number in `path` (`items[0].price` is `["items", 0, "price"]`). Error as `parseFieldList`, except that an index is accepted. |
| `sortCompare` | `{ values: [<description>, ...] }`: strictly ascending in the total order of sorted values (no two equal for sorting). The operation checks every pair for antisymmetry, then sorts a shuffled copy (reversed, rotated by a third of its length) | Described: the list sorted by the comparator; equal to `input.values` when the order is right. |
| `sortCompareValues` | `{ a: <description>, b: <description> }` | The sign of the comparison of `a` with `b`: `-1`, `0` or `1` (`0` for values equal for sorting). The operation checks the antisymmetry of the comparator. |
| `sortResources` | `{ resources: [<description>, ...], sort: <field list> \| null, key? }` | Described: the list of Resources sorted by the keys of `sortKeys` (stable: equal keys stay in the given order). A path that crosses an array without an index sorts as missing (SORTING_ARRAY_PATH); the `SORT_ARRAY_PATH` Warning is checked by `execute` cases. |
| `negotiateRepresentation` | `{ accept: [{ value, q }, ...] \| null, supported? }`: `value` is `ecson`, `json` or `*`; `supported` defaults to `["ecson", "json"]`. | `"ecson"` or `"json"`. Error: `NEGOTIATION`, rule `META_RES_PREFERENCE`, `data.supported`. |
| `negotiateQueryFormat` | `{ declared: <media type> \| null, supported? }`: `supported` defaults to the UnQuery JSON and SQL media types. | The chosen media type. Error: `NEGOTIATION`, rule `META_RES_PREFERENCE`, `data.supported`. |
| `negotiateSpecs` | `{ supported: { "<spec>": ["<version>", ...] }, require: <text> \| null }`: `require` is the text a Client sends (`base@^0.4.0, async@~0.3.0`). | JSON: the selected versions `{ "<spec>": "<version>" }`. Errors: `NEGOTIATION`, rule `META_CRUD_RANGE_MATCH`, `data.supported` (the supported versions of every spec) and `data.unsatisfied` (the spec); `INVALID_INPUT`, rule `META_CRUD_REQUIRE` (malformed `require`); `INTERNAL`, rule `META_CRUD_SPECS` (a supported version that is not Semantic Versioning). |
| `formatSpecList` | `{ specs: { "<spec>": "<version>" \| ["<version>", ...] } }` | The text a Server declares: `base@0.4.0, async@0.3.0` (one item per version). |
| `strictPolicy` | `{ warnings: [{ code, ... }, ...], strict: false \| true \| { allow: [codes] } }` | JSON: `{ fail, failing }`: whether the operation fails with `STRICT_WARNINGS`, and the codes of the Warnings that make it fail, in order. |
| `checkCode` | `{ kind: "error" \| "warning", code, registered?: { "<owner>": [codes] } }`: `registered` are the codes extensions and Protocols register before the check. | `true` when the Server knows the code (a Base code, a registered code, a namespaced custom code), else `false`. Error: registering a Base code, a code of another owner or a malformed code is a configuration failure: `INTERNAL`, rule `ERROR_EXTENSION_CODES` or `WARN_EXTENSION_CODES`. |
| `problemDetails` | `{ code, message, target?, data?, status? }` | JSON: the Problem Details object. `title` and `detail` are never compared (the operation checks `detail` is the message); every other member must be exactly the listed ones: `type`, `code`, `target`, `status` (only when given) and the members of `data`. |
| `warningSink` | `{ warnings: [{ code, message?, ... }, ...], registered?: { "<owner>": [codes] } }`: reports each Warning to a collector of a Server that knows the Base, registered and namespaced codes. | JSON: the collected Warnings with all their members except `message` (never compared); a member whose name does not follow `WARN_MEMBER_NAMES` is not collected (D114). Errors (a Warning a Server must never emit, a programming error): `INTERNAL`, rule `WARN_CUSTOM_CODES` (unknown code), `META_WARN` (no message) or `WARN_STANDARD_CODES` (a member of the Base table missing); or the registration failure of `checkCode`. |
| `jsonPatch` | `{ doc: <description>, patch: <JSON Patch document, plain JSON> }` | Described: the patched Resource. Error: `INVALID_PATCH`, rule `SUB_JSON_PATCH`. The operation also fails when the input document was modified (a patch is atomic). |
| `mergePatch` | `{ doc: <description>, patch: <JSON Merge Patch, plain JSON> }` | Described: the patched Resource. Error: `INVALID_PATCH`, rule `SUB_MERGE_PATCH` (also for a patch that is not an object: a Resource stays an object). |
| `assertKeyUnchanged` | `{ before: <description>, after: <description>, key? }` | `true`. Error: `INVALID_PATCH`, rule `PATCH_NO_ID`. |
| `uuidv7` | `{ clock: <Unix time in ms>, random: <base64 of the 10 random bytes> }` | The UUIDv7 text in `uuid-hex` (a string, or a matcher). |
| `uuidBase64url` | `{ hex: <uuid-hex> }` or `{ base64url: <uuid-base64url> }` | The other form. Error: `INVALID_INPUT`, rule `ID_UUID` (`hex` is not a UUID in `uuid-hex`) or `ID_UUID_BASE64URL` (not a canonical `uuid-base64url`). |
| `idKind` | A text. | The kinds of Resource ID the text belongs to, most specific first (`uuid-hex`, `uuid-base64url`, `slug`, `string`); `[]` when it is not a valid Resource ID (`ID_STRING`). |
| `assertValidId` | `{ id, key? }` (`id` any JSON value) | `true`. Error: `INVALID_INPUT`, rule `ID_INVALID` (an `_id` key) or `ID_COMP_KEY_URLENCODED` (a composite key). |
| `formatCompositeId` | `{ values: [<description>, ...], key: [path text, ...] }` | The composite Resource ID text. Error: `INVALID_INPUT`, rule `ID_COMP_KEY_URLENCODED` (a part without a value). |
| `parseCompositeId` | `{ text, key: [path text, ...] }` | Described: the list of key values, in key order. Error: `INVALID_INPUT`, rule `ID_COMP_KEY_URLENCODED`. |
| `normalizePagination` | `{ params: { page?, offset?, cursor?, limit? }, caps: { offset, cursor, maxLimit?, defaultLimit? } }`: `caps` are what the Server and the provider can do together. | `{ page, warnings? }`: `page` (JSON) is `{ kind: "offset", offset, limit }` or `{ kind: "cursor", cursor, limit }` (`null` for no limit, and `cursor: null` for the first page); `warnings` is compared as in section 4 (omitted means none). Errors: `INVALID_INPUT` and `UNSUPPORTED`, rule `PAGINATION_PAGE`, `PAGINATION_OFFSET`, `PAGINATION_CURSOR`, `PAGINATION_LIMIT_MAX` or `PAGINATION_EXCLUSIVE`. |
| `parseSearchQuery` | `{ format: <media type>, text }`: `application/vnd.unquery+json` or `text/vnd.unquery.sql`. | JSON: the UnQuery model of the filter (`toModelJson` of `@unquery/core`). Errors: `INVALID_INPUT` rule `SUB_SEARCH_QUERY`, `UNSUPPORTED` or `ACCESS_DENIED` rule `SEARCH_QUERY_UNQUERY`, with `data.unqueryCode`; `NEGOTIATION` rule `SEARCH_QUERY_FORMATS` with `data.supported` for another format. |
| `parseAccept` | The `Accept` field value, or `null` (no field). | JSON: `{ ecson, json }`, the weights of `representationWeights` (HTTP_ACCEPT_WEIGHT). The operation also checks that `parseAccept` agrees (`[]` without a field, else one `Accepted` entry per Representation with the same weights). |
| `parsePrefer` | The `Prefer` field value, or `null`. | JSON: the object `parsePrefer` returns, `{ return?, handling?, allow?, unknown }` (HTTP_PREFER, HTTP_PREFER_ALLOW). |
| `encodeWarnings` | A list of Warnings (`{ code, message, ... }`). | JSON: `{ items: [{ code, params: { "<name>": "<text>" } }] }`, the field value parsed back as a Structured Field List, so serialization details are not compared; the operation fails when a member or a parameter value is not a String (HTTP_WARNING_DATA). |
| `decodeSpecs` | The `CRUD-Require` (or `CRUD-Specs`) field value. | JSON: `{ "<spec>": "<text>" }`. Error: `INVALID_INPUT`, rule `HTTP_CRUD_REQUIRE`. |
| `metaHash` | `{ resource: <description> }` | The content hash of Metadata `META_DOC_HASH` (a string): `_id` and `_meta` left out (D119). |

### Engine operations

| `op` | `input` | `expect` / `error` |
|---|---|---|
| `execute` | An `OperationRequest` as JSON: `{ operation, collection, id?, resources?, resource?, patch?, newId?, query?, view?, viewParams?, params?, meta?, warnings? }`. `resources` (one Resource or a list) and `resource` use the description language. Everything else is plain JSON, passed as it is: `patch` (`{ "type": "json-patch", "ops": [...] }` or `{ "type": "merge-patch", "doc": {...} }`; a JSON Patch `value` or a Merge Patch member is never decoded, so an object with a `type` member stays that object), `query` (`{ format, text }`), `view` (the name of the View of `listByView`) and `viewParams` (its parameter values, plain JSON; an `estype: "date"` parameter takes the ECSON form `{ "$date": ... }`), `params` and `meta` (`accept`, `returnPreference`, `strict` as `{ "strict": true, "allow": [codes] }`, `require` as `{ "<spec>": "<range>" }`, `correlationId`) and `warnings` (the Warnings of the Protocol adapter, D85, the way a case reports a Warning with any members). A fresh provider is created from `options.provider` and seeded with `fixtures` for every case (with `options.server.system: "separate"`, a second one is the system storage and holds the `@` and `<slug>/@views` Collections, section 6). | `{ result, meta, state?, ordered? }` (section 4), or `error` (section 2) with the optional `meta`. The runner receives an `OperationResult`: `ok: false` is compared with `error`; a thrown exception is a failure of the case whatever it expects. |
| `inspectNative` | `{ collection, resource, path }`: `resource` in the description language, `path` a list of segments (`["shipping", "at"]`). `fixtures` and `options` as for `execute`. The Resource is created through the engine, then the provider's `testing.inspectNative(collection, id, path)` tells how the value at `path` is stored (REPR_NATIVE_STORAGE, D91). | `{ ecsonTag, warnings? }`: `ecsonTag` is the ECSON tag the stored value reads back as without decoding (`"$date"`), or `null` for its plain JSON form (REPR_DOWNGRADE); `warnings` are the Warnings of the create, compared as in section 4 (omitted means none). `nativeType` is never compared. With the kit, a provider without `testing.inspectNative` skips these cases (`testing.inspectNative missing`). |
| `sequence` | A non-empty list of steps `{ op, input?, expect?, error? }` run in order on one prepared case (D176): one provider seeded with `fixtures`, one Server from `options.server`, one manual runner, one clock (`options.clock`, moved by `clock` steps); `options` as for `execute`. Each step is compared as its op is. `execute`: `input`, `expect` (`result` or `accepted`, section 4, with `state` the Collections) and `error` as an `execute` case. `lookup`: `input` `{ id, meta? }` (`meta` the lookup's `{ principal?, correlationId? }`), the state of the operation through `CrudServer.operations.get`, compared with `expect.state` or `error`. `settle`: no `input`; runs, in order, every task the manual runner holds (operations accepted so far and those queued while settling); `expect`, when given, is an object, empty on the engine side (`callbacks` and `delays` belong to the HTTP steps of this runner). `clock`: `input` an ISO 8601 instant, the case clock from then on; no `expect`. The Protocol steps `http` and `mcp` take what the `http` and `mcp` cases take and run on the same case (this runner only): one fetch handler (built on the first `http` step from `options.http`) and one tool layer (built on the first `mcp` step from `options.mcp`) per case, so the callbacks of `options.http.callbacks` and the `410` URLs they remember stay across steps. In this runner, `settle` also compares, when listed, `expect.callbacks`: the requests the fake `fetch` of `options.http.callbacks` received during this step (every delivery and retry runs inside the settle, the recording `sleep` returning at once), the same number in order, each `{ method?, url?, headers?, body? }` with `method` exactly, `url` with matchers, `headers` a subset (names case-insensitive, `null` for an absent field, values text with matchers) and `body` the payload parsed as JSON and compared whole with matchers, except `data.headers`, a subset of members with presence (exact lowercase names, S91; `null` for an absent member); every payload must be a JSON object. `expect.delays` lists the delays in ms the recording `sleep` was asked for during this step, exactly (`[]` for none). `execute`, `lookup`, `http` and `mcp` steps need exactly one of `expect` and `error`; `settle` and `clock` steps have no `error`. | `expect` holds only `state` (and `ordered`), the Collections after the last step as in section 4 (`@operations` in the system storage with `system: "separate"`); there is no `error`. `expect.state` of a `lookup` step is the protocol-neutral state as JSON: `status` (`pending`, `succeeded`, `failed`) always; `progress` (`{ done, total? }`), `expiresAt`, `createdAt`, `updatedAt`, `completedAt` (ISO instants) and `result` when listed, `null` meaning absent; `result` is an `execute` expectation, `{ result, meta }` for a succeeded operation (ASYNC_POLL_SUCCESS) or `{ error }` (section 2) for a failed one (ASYNC_POLL_FAILURE). Other members of the state (`operation`, `collection`, `pollInterval`, `context`) are implementation-defined and not compared. The `error.rule` of every step counts for coverage. With the kit, a sequence whose steps are all engine steps (`execute`, `lookup`, `settle`, `clock`) is run; one with an `http` or `mcp` step is neither run nor counted. |

### Protocol operations

| `op` | `input` | `expect` |
|---|---|---|
| `http` | `{ method, target, headers?, body?, bodyText? }`: `target` is the path plus query string, percent-encoded as sent, resolved on the origin `http://crud.test`; `headers` maps a field name to its value (a list gives several field lines); `body` is JSON serialized with `JSON.stringify`, `bodyText` raw text (JSON5, malformed bodies, SQL), never both; either is sent as UTF-8 bytes, so Fetch adds no implicit `Content-Type` and a case without one sends a body with no `Content-Type` field at all. `fixtures`, `options.provider`, `options.server`, `options.clock` and `options.ids` as for `execute`, plus `options.http`, the `HttpOptions` of the fetch handler (`basePath`, `queryMethod`, `json5`, `callbacks`). `callbacks` takes the JSON options of `HttpCallbackOptions` (`allowedHosts`, `secretKey`, `maxBodyBytes`, `retryDelays`, `timeout`; `secret` is refused since D338) and the runner-only `responses`, a list of statuses or `{ status, headers? }` the fake `fetch` answers the delivery attempts with, in order, then `200`; the runner injects that `fetch` (it records each request), a `sleep` that records its delay and returns at once (so the clock does not move), the case clock (`webhook-timestamp` is the case clock in seconds) and a deterministic `random` that fills every byte with `0x40`, so the jitter factor of a retry is `0.8 + 0.4 * 0x40404040 / 2^32` (about 0.90039) and a delay is `round(retryDelays[n] * factor)` (D176, D177); giving `fetch`, `sleep`, `clock` or `random` is a bug of the case. | `{ status, headers?, body?, bodyText?, noBody?, warnings?, state?, ordered? }`. `status` exactly. `headers`: a subset, names case-insensitive; `null` means the field must be absent; values are text, compared exactly (matchers allowed), except `CRUD-Specs` (an SF Dictionary, as an object), `Accept-Query` (an SF List, as a list of media types) and `Link` (RFC 8288, as an object from relation type to URL, each target resolved against the request URL on both sides, so a relative reference and its absolute form match), compared after parsing (an expected value written as text is parsed the same way). The `Warning` field is never listed in `headers`: `warnings` lists the Warnings it carries, decoded and compared like `meta.warnings` (section 4; omitted means no `Warning` field), after checking it is an SF List of Strings, each with a String `message` parameter and String members whose names follow Base `WARN_MEMBER_NAMES` (HTTP_WARNING, HTTP_WARNING_DATA). `body`: a success body is parsed with `JSON.parse` and compared with matchers, whole (ECSON typed values appear as their JSON, `{ "$date": "..." }`); an `application/problem+json` body is compared as a subset of members: each listed member must be present (a matcher never matches an absent member), `title` and `detail` are compared only when listed, and `warnings` is compared as a multiset like `meta.warnings` after checking that every Warning object in it has a string `code` and `message` and no member whose name does not follow `WARN_MEMBER_NAMES` (HTTP_STRICT_WARNINGS). Every non-empty body must be valid JSON (REPR_JSON), listed or not. `noBody: true`: the body is empty. `bodyText`: the exact text of the body, for bodies that are not JSON (a Server-Sent Events stream, HTTP_ASYNC_SSE), never with `body` or `noBody`; the body is then not parsed. `state` and `ordered` as in section 4. There is no `error`: protocol failures are responses. URLs in `Location` and `Content-Location` are absolute on `http://crud.test` (D98); `Link` targets may be written either way. |
| `mcp` | One JSON-RPC message of MCP `2026-07-28` as JSON, passed to `handle` as it is (so malformed messages and notifications can be written); a request carries the per-request `_meta` keys `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`. `fixtures`, `options.provider`, `options.server`, `options.clock` and `options.ids` as for `execute`, plus `options.mcp`, the `McpToolsOptions` of `createMcpTools` (`collectionTools`, `viewTools`, `serverInfo`; `viewTools` is the list of Collections whose Views get a tool each, MCP_VIEW_TOOLS, D164). | `{ response, state?, ordered? }`. The response is first serialized with `JSON.stringify` and parsed back (REPR_JSON), then compared: `response: null` means no response (a notification). Otherwise `jsonrpc` is always `"2.0"`, `id` exactly, and exactly one of `result` and `error`, the one listed. `error`: a subset of members with presence (`code` exactly; `message` only when listed; a member listed with `null`, such as `data`, must be absent). `result`: every result must carry a string `resultType`; listed members are a subset with presence, compared with matchers, except: `tools`, `resources` and `resourceTemplates`, the same items in the same order, each item a subset of members with presence, where a member listed with `null` must be absent (so `"outputSchema": null` checks that a tool declares none); `content` (tool results) and `contents` (`resources/read`), the same number of items, each a subset of members with `text` compared after `JSON.parse` (so an ECSON text item is written as its JSON, `{ "$date": "..." }`, and the text of a resource as the plain JSON of the Resource); `structuredContent`, decoded with the Server's codec and compared as a described host value (description language) when `isError` is false, and as a subset of Problem Details members with presence when it is true (`warnings` as a multiset like `meta.warnings`, each Warning with a string `code` and `message` and member names that follow `WARN_MEMBER_NAMES`); `_meta`, a subset of keys with presence, where a key listed with `null` must be absent and `dev.lingodata/crud.warnings` is compared like `meta.warnings`, member names checked (omitted means none, also when `_meta` is not listed). A task (the `CreateTaskResult` of a `tools/call`, `resultType: "task"`, and the result of `tasks/get`) is no tool result: a member of it listed with `null` must be absent (`statusMessage` without progress, `result` while working), except `ttlMs`, whose `null` is a value; the `result` of a completed task (`tasks/get`) is the tool result of the synchronous call, compared like a `tools/call` result and checked like one whether listed or not (MCP_ASYNC_RESULT). Every other `tools/call` result is also checked whether listed or not: a boolean `isError`, exactly one text item holding the same JSON value as `structuredContent` (MCP_RESULT_STRUCTURED, MCP_ERROR_TOOL_RESULT), and for an error a Problem Details object with a string `code` and no `status` member. `state` and `ordered` as in section 4. There is no `error`: JSON-RPC errors and tool execution errors are responses (D106). |

## 8. Layout

```
conformance/
  README.md                        this document
  COVERAGE.md                      generated by `bun run coverage`
  not-testable.json                rules no vector can check, optional rules not supported, deferred rules
  vectors/
    base/*.json                    crud-base
    async/*.json                   @crud-api/async
    metadata/*.json                @crud-api/metadata
    relationships/*.json           @crud-api/relationships
    schema/*.json                  @crud-api/schema
    views/*.json                   @crud-api/views
    http/*.json                    @crud-api/http (headers.json: pure codecs; the others: op http, end to end)
    mcp/*.json                     @crud-api/mcp
  http/                            httpyac notebooks generated from vectors/http (section 10), their runtime, REPORT.md
  runner/                          loaders, registry of operations, memory provider options, tests
  third-party/                     vendored suites, never read as vectors
```

The description language, the comparisons and the engine case runner are the package `@crud-api/conformance` (`packages/conformance/`), so that provider packages and the Protocol adapters reuse them; `runner/` loads the files from disk and builds the `@crud-api/memory` provider of each engine case (`runner/memory-config.ts`). The `http` operation (`runner/ops/http.ts`) prepares its server with the kit's `prepareEngineCase` and answers through `createFetchHandler`, and the `mcp` operation (`runner/ops/mcp.ts`) answers through `createMcpTools(...).handle`, so they live in the runner, which depends on `@crud-api/http` and `@crud-api/mcp`; the kit does not. The `sequence` operation (`runner/ops/sequence.ts`) runs `runSequenceCase` of the kit with the step runners of this runner (`protocolSteps`: `http` and `mcp` from `runner/ops/http.ts` and `runner/ops/mcp.ts`, and a `settle` that wraps the engine's to compare the recorded callbacks) besides the engine ones (`ENGINE_STEPS`); a step runner gets the prepared case every step shares and `once(key, build)`, which builds one value per case (an HTTP handler, an MCP layer, what they record) on first use (D176).

`not-testable.json` has three maps from rule code to a reason: `notTestable` (process rules and design advice, client-side rules, no vector can check them), `unsupported` (optional rules this implementation does not support) and `deferred` (rules covered by a later phase, for example `"phase 4: HTTP adapter"`).

`third-party/structured-field-tests/` is the httpwg `structured-field-tests` suite, vendored unchanged (see its `README.md`). The header tests of the HTTP adapter use it; the vector loader ignores it.

## 9. Running

```sh
bun run conformance          # Node (node --test)
bun run conformance:bun      # Bun
bun run conformance:deno     # Deno
bun run coverage             # regenerate conformance/COVERAGE.md
bun run coverage:check       # fail when COVERAGE.md is stale
bun run vectors              # regenerate the bundle of vectors of @crud-api/conformance
bun run vectors:check        # fail when the bundle is stale
```

`bun run vectors` writes `packages/conformance/src/vectors.generated.ts` from `conformance/vectors/**/*.json` (D89), the copy of the vectors that `@crud-api/conformance` ships as `vectorFiles` for the provider conformance kit; commit it with the vectors that change it. The bundle holds every file, but the kit runs only the engine operations (`execute`, `inspectNative`, and the `sequence` cases whose steps are all engine steps, D176) and its harness checks; the pure and Protocol operations run in this runner. Providers other than `@crud-api/memory` use the kit, not this runner:

```ts
import { defineProviderConformance } from "@crud-api/conformance";
defineProviderConformance({ createProvider: (config) => createMyProvider(config) }, test);
```

The runner validates every vector file (format, spec id, unique case names, rule codes that exist in `specs/`), runs each case through the registered operation and reports skipped cases (operation not registered, missing capability) with their reason. Commit `COVERAGE.md` together with the vectors that change it.

## 10. HTTP notebooks (black box)

`conformance/http/` holds a second way to run the HTTP vectors: [httpyac](https://httpyac.github.io) notebooks that test **any running CRUD API Server** over the network, with no access to its code, and read as documentation of every endpoint and scenario (D188). They are generated from `conformance/vectors/http/*.json` by `scripts/http-notebooks.ts`; the vectors stay the source of truth, and `bun run notebooks:check` fails when a notebook is stale.

**The suite creates, changes and deletes data. Run it only against a test Server.**

```sh
bun run notebooks          # regenerate conformance/http/ (and the copy in packages/conformance/http/)
bun run notebooks:check    # fail when they are stale
bun run notebooks:run      # run them with httpyac against the reference Server (Node); fails on a failure, an error or a skip
                           # whose reason a Server with every extension never gives
```

Against your own Server, from this directory (or from `node_modules/@crud-api/conformance/http/`, or with the package's `crud-api-conformance` bin, see its README):

```sh
cd conformance/http
npx httpyac@6 send "*.http" --all --var baseUrl=http://localhost:3000 --var confirmWrites=true
npx httpyac@6 send views.http --all --var baseUrl=http://localhost:3000 --var confirmWrites=true --junit > views.xml
```

Files: one notebook per CRUD spec (`base.http`, `metadata.http`, `relationships.http`, `schema.http`, `views.http`, `async.http`), the runtime they `require` (`crud-conformance.cjs`, CommonJS without dependencies: httpyac scripts cannot `import()`), and `REPORT.md`, the generation report (cases per notebook, and every case left out with its reason). A case goes to the notebook of the extension among the specs of the rules it cites (first of async, views, schema, relationships, metadata; an HTTP rule counts for the extension its section serves, such as HTTP section 6 for async), else of the extension it enables, else `base`.

Each request is one vector case (a `sequence` gives one request per `http` step):

```http
###
# Case: GET /:collection/:id is get
# Rules: HTTP_ENDPOINTS, HTTP_SUCCESS_STATUS
# Vector: http/endpoints.json, case 0
# @name base_001_get_collection_id_is_get
{{
  await crud.begin({ exports, $global, httpRegion }, {
    "id": "base_001",
    "extensions": [],
    "absent": [],
    "collections": ["orders"],
    "used": ["orders"],
    "listsAll": false,
    "clock": false,
    "clockOrigin": "2025-12-01T00:00:00.000Z",
    "fixtures": {"orders":[{"_id":"a","status":"paid","total":10},{"_id":"b","status":"pending","total":20},{"_id":"c","status":"paid","total":30}]}
  });
}}
GET {{baseUrl}}/{{c.orders}}/a

{{
  await crud.verify({ request, response, exports, $global, httpRegion }, {
    "status": 200,
    "headers": {"content-type":"application/vnd.ecson+json"},
    "body": {"_id":"a","status":"paid","total":10},
    "first": true,
    "last": true
  });
}}
```

Variables (`--var name=value`, or an httpyac environment):

- `baseUrl` (required): the URL the CRUD API endpoints hang from, without a trailing `/`.
- `confirmWrites=true` (required): without it, or when the Server cannot be reached, every request fails at once and nothing is written.
- `collection`: one existing Collection for a Server that does not create Collections implicitly (Base `COLLECTION_CREATE_IMPLICIT`). The one Collection a case seeds and uses maps onto it (other Collections keep their unique names, so those a case expects not to exist do not); cases that seed more than one, and cases that list every Collection (`GET /@schema`), are skipped. Before and after each case its Views, its Resources and its schema are deleted (`DELETE /<collection>/@views?@q={}`, `DELETE /<collection>?@q={}`, `DELETE /@schema/<collection>`): give a Collection that holds nothing to keep.
- `clockTests=true`: also runs the cases whose vector moves the clock (a `clock` step: operation expiry); they wait for the Server's own clock, up to `maxClockWait` ms (default 60000) per step, so they suit Servers with a short retention.
- `settleTimeout` (ms, default 30000): how long to poll an accepted operation (`425`) before giving up.
- `prefix`: the Collection name prefix (default `crud-conformance-test-<UTC date and time>-<4 random characters>`, unique per run).
- `absentReadsAsNull=true`: for a Data source that reads every column of a table, a missing value as `null` (`@crud-api/postgres`, D231), as the kit's option of the same name (D248, D249): a top-level member that is `null` in an actual Resource (a body, or an element of a body or of a state list) and absent from the expected one counts as absent. Members inside a Field, and a `null` the case expects, are compared as always.

What a black box changes, against the in-process runner (`runner/ops/http.ts`, section 7):

- **Data.** Each case gets its own Collections, `<prefix>-<case number>-<name>`, such as `crud-conformance-test-20261207t213045-k3f9-12-orders` (`{{c.orders}}` in the request; a Slug, COLLECTION_SLUG, under 63 characters, so anyone looking at the Data source sees what made it and when), and `crud.begin` seeds its fixtures with `POST` (ECSON bodies; `@schema` first, then data, then `<collection>/@views`). A fixture with `_meta` is replayed: created with a marker Field, then replaced once per version, the last time with its content, so the Server computes the fixture's version, hash and events (only fixtures whose `_meta` holds a version, a hash and the `created` and `updated` events can be replayed). At the end of the case, accepted operations are settled and the Collections, their Views and schemas are emptied. Base has no endpoint that deletes a Collection, so a run leaves empty Collections behind (named as above, the probe `<prefix>-probe` included). On a test Server used often, give a fixed Collection with `collection=<slug>` (`--collection` in the bin): the suite empties and reuses it, so runs leave nothing behind (the cases that need two or more Collections are then skipped). Responses are compared after the base URL is replaced by `http://crud.test` and the case prefix is removed, so the vectors' names and URLs apply.
- **Capabilities** come from responses only. A probe `GET` reads `CRUD-Specs`: a case that enables an extension the Server does not announce is skipped, and a case that uses an extension's surface without enabling it (a path under `/@schema`, `/@views` or `/@operations`, `@expand`, `@derive`, `$rel` values, `_meta`, `If-Match` with tags, `Prefer: respond-async`, `Expect: 202-accepted`, `CRUD-Require` naming the extension) checks how a Server without it answers, so it is skipped when the Server announces the extension. A case is also skipped when seeding its fixtures meets a missing capability (`NOT_FOUND` with target `collection`, `UNSUPPORTED`, `NEGOTIATION`, `405`, `415`, `501`), and when its first request, which the vector expects to succeed, gets `UNSUPPORTED`, `NEGOTIATION`, or `NOT_FOUND` with target `collection` for a create on a Collection the case does not seed (implicit creation). Any other seeding failure (a `500`, a `400`, a `_meta.hash` that is not the fixture's) fails the case, and an `UNSUPPORTED` where the vector expects a failure, or later in a sequence, is compared as any other answer. A skipped case is an httpyac `SKIPPED` result (`<skipped/>` in JUnit) with its reason, never a failure.
- **Extensions the case does not enable.** On a Server with the Metadata extension, a `_meta` member the expectation does not list is not compared (in a case that enables Metadata, only on the Resources seeded without `_meta`, so a `_meta` the vector says must be absent is still checked), and `ETag` and `Last-Modified` (and `Expires` for Async) expected absent are not checked; `CRUD-Specs` is compared without the members of extensions the case does not enable.
- **Injected values.** The reference runner injects a clock, Resource IDs (`options.ids`) and Operation IDs (async `operationIds`). In expectations, an instant the case did not write is checked for form only (matcher kinds `instant` and `http-date`); an injected ID is bound to the actual value the first time it appears (matcher `bind`, or `template` inside a longer text such as a `Location` URL) and must be equal later, and an Operation ID must also be a UUIDv7 (`format: "uuidv7"`, ASYNC_OPERATION_ID); later requests use the bound value (`{{op1}}`). `Link` targets are resolved against the request URL. These matchers exist only in the notebooks.
- **Asynchronous operations.** A `settle` step polls every accepted operation until it no longer answers `425`; after a `202`, `state` is read only once settled.
- **Left out** (listed in `REPORT.md` with their reason): pure operations (`parseAccept`, `parsePrefer`, `encodeWarnings`, `decodeSpecs`), cases that configure the Server, the provider or the adapter (`options.server.limits`, `options.provider.failWrites`, `options.http.basePath`, extension options other than `operationIds`, ...), callbacks recorded by an injected `fetch`, fixtures whose `_meta` writes cannot reproduce, fixtures of `@operations`, a request or a clock move while an accepted operation waits for `settle` (only the reference runner holds operations), an exact body text holding injected values, and targets with a malformed percent escape, which httpyac's HTTP client refuses to send.
