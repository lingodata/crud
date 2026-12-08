# CRUD API: reference implementation (design)

- Date: 2026-11-30
- Status: draft, revised with the author's decisions D1 to D9 (section 15). Nothing in this document is implemented yet.
- Source of truth: the eight specifications in `specs/` (`base` 0.2.0, `async` 0.1.0, `metadata` 0.1.0, `relationships` 0.1.0, `schema` 0.1.0, `views` 0.1.0, `http` 0.2.0, `mcp` 0.2.0; 323 normative rules after the gap fixes of 2026-11-30).
- Family context: [ECSON](https://github.com/lingodata/ecson) (`@ecson/*`), [ESType](https://github.com/lingodata/estype) (`@estype/*`) and [UnQuery](https://github.com/lingodata/unquery) (`@unquery/*`), whose implementation designs, decision logs, conformance format and release tooling this design follows. Site: https://lingodata.3gr.am.

Conventions used below:

- Rule codes in backticks (`PAGINATION_EXCLUSIVE`) refer to the CRUD specs; family rules are prefixed with their spec (UnQuery `PROVIDER_EXACT_OR_FAIL`, ECSON `CANONICAL_JCS`, ESType `COMPILE_PLAIN_BRANCH`).
- **Decided** means the choice follows from a rule or from a family principle, and the rule is cited.
- **Author (Dn)** marks a choice with real alternatives and costs that the author made on 2026-11-30. Section 15 lists the nine decisions.
- Packages are published under the author's npm scope `@crud-api` (D1).

## 1. Intent

The CRUD API specifications define one protocol to create, read, update and delete data in any data source, over HTTP and MCP, with ECSON values, UnQuery filters and ESType types. Base `SPEC_SEMVER` reserves version `1.0.0` for when "a reference implementation and a conformance test suite validate the specification". This design describes that reference implementation, in TypeScript, and the conformance suite that goes with it.

The author's restriction for this phase: **no data-source provider** (no MongoDB, PostgreSQL, Notion, Airtable, SQL or similar). The design defines the core and the contracts so that providers can be written later, in this repository or elsewhere, and be verified by the same conformance kit. The only provider shipped is an in-memory one, published for tests, examples and prototypes, without persistence (D3).

An analogy for the whole design: the core is a power outlet standard. It fixes the shape of the plug (the provider contract), the voltage (the semantics of every operation) and the safety rules (fail before anything is written). Providers are the appliances; the HTTP and MCP adapters are two kinds of wall sockets; the conformance kit is the tester you plug in to check an appliance before selling it.

## 2. Principles and what each one forces

These come from the family and from the author's instructions. Each one constrains a concrete part of the design.

1. **The specs do not depend on schemas.** The Base Specification works without any schema (Base section 2.5, Schema rationale: "no rule of the Base Specification, other extensions or Protocols requires one"). So the core never asks a provider for a schema, never needs field types to run an operation, and the Schema extension is an optional package.
2. **ECSON is only the transport envelope.** Resources are not stored as ECSON (Base `REPR_NATIVE_STORAGE`, ECSON section 5.2). So ECSON text exists only at the protocol edge: adapters decode bodies into host values (`Date`, `bigint`, `Rel`, ...) and encode results back. The core and providers only see host values.
3. **UnQuery for filters, as a model, never as text.** Providers receive the UnQuery `Filter` model (`@unquery/core`), already parsed and validated, never the user's text (Base `SEARCH_QUERY_UNQUERY`, UnQuery anti-goal "do not pass user text through to the data source").
4. **ESType for types.** Schema validation compiles ESType schemas to plain JSON Schema 2020-12 (Schema `SCHEMA_ESTYPE_VALIDATE`, ESType section 2) and converts values with `@estype/convert` (Schema `SCHEMA_VALUE_CONVERSION`).
5. **Never match more than asked, never approximate; fail explicitly.** An operator, parameter, sort or write the provider cannot perform exactly fails with `UNSUPPORTED` (or the rule's code) before any write (UnQuery `PROVIDER_EXACT_OR_FAIL`, Base `WRITE_ATOMIC_STRICT`, `PARAM_EXPECT_MATCH`). Writes by query act on the exact set of Resources that was matched and counted, never on a re-run of the filter (section 6.7).
6. **The result does not depend on the environment.** Same input, same fixtures, same output on Node 24, Bun and Deno, in any time zone or locale. The core never reads the wall clock, random numbers or locale directly: clock, ID source and random source are injected (needed also for deterministic conformance vectors). Native `Temporal` is not required (ECSON `OpaqueTemporal` covers runtimes without it).
7. **Warnings only fail in strict mode.** Every Warning goes through one policy function in the core (Base `META_WARN_PREFERENCE`, `META_WARN_PREFERENCE_EXCEPT`). No component fails on its own because of a Warning.
8. **Runtime-independent TypeScript.** Library code uses only standard APIs (`fetch` types, `Request`, `Response`, `URL`, `URLSearchParams`, `ReadableStream`, Web Crypto, `TextEncoder`), no `node:*` imports, like the siblings (UnQuery D01). Tests run on Node 24, Bun and Deno.

## 3. Goals, non-goals and anti-goals

### Goals

1. A core that implements every Base rule that is not delegated to a protocol or a provider, with the provider contract, negotiation, errors, Warnings and the strict policy.
2. One package per optional extension (Async, Metadata, Relationships, Schema, Views), each pluggable into the core (D2).
3. An HTTP adapter over the Web Fetch API (`(request: Request) => Promise<Response>`), with no framework, usable on Node 24, Bun, Deno and any fetch-based host.
4. An MCP adapter for MCP revision `2026-07-28` (`MCP_VERSION`), with the `dev.lingodata/crud` extension (`MCP_EXTENSION_ID`).
5. A client for the HTTP protocol, the only client in the first version (D7), which is also where the Client-side rules (`WARN_UNKNOWN_CODES`, `ASYNC_CLIENT_*`, `HTTP_ACCEPT`) are exercised.
6. Conformance vectors in the family's common format (version 1), for the core and for both protocols, and a **provider conformance kit** that runs those vectors against any provider.
7. A coverage report of the 323 rules, as in the siblings.
8. An in-memory provider, `@crud-api/memory`, published for tests, examples and prototypes (D3).

### Non-goals

- Any data-source provider (author's restriction). The in-memory provider is not one: it keeps nothing after the process ends, and its README says so in its first heading (D3).
- Authentication. The core accepts an authenticated `principal` and an `authorize` hook (for `ACCESS_DENIED` and `META_EVENT_AUTHOR`); how identities are obtained is the host's business.
- A durable job queue for asynchronous operations. The design defines the runner contract; operation states are kept in the system storage (section 6.10), so their durability is that of the provider chosen for it (D6).
- Materialized and presentation Views, the future `@ui` extension (Views section 1.7).
- Publishing to JSR. Publishing to npm is done by the coordinator, as in the siblings.

### Anti-goals

- Do not build query text by concatenating user values, in any format (UnQuery anti-goal; Views `VIEW_TEMPLATE_ENCODING`).
- Do not store ECSON serializations (Base `REPR_NATIVE_STORAGE`).
- Do not invent behaviour the specs do not define. Gaps go to `docs/spec-issues.md` with the rule code, and the implementation takes the most conservative reading, marked in code with the rule code (family convention, "Common constraints" in the UnQuery design). Section 16 lists the gaps found while writing this design.
- Do not wrap Resources in envelopes (Base `REPR_NO_ENVELOPES`), not even inside the core's own result type when it reaches an adapter.

## 4. Architecture

```mermaid
flowchart LR
  subgraph Client side
    C[@crud-api/http/client / any HTTP client / MCP client]
  end
  subgraph Server
    H[@crud-api/http<br/>Request -> OperationRequest<br/>OperationResult -> Response]
    M[@crud-api/mcp<br/>tools/call -> OperationRequest<br/>OperationResult -> CallToolResult]
    K[@crud-api/core engine<br/>negotiation, validation,<br/>strict policy, write policy]
    X[extensions<br/>metadata, relationships,<br/>schema, views, async]
    P[(Data provider<br/>CRUD provider contract)]
    S[(System storage<br/>same contract: @schema,<br/>@views, operation states)]
  end
  C -- HTTP --> H
  C -- MCP --> M
  H --> K
  M --> K
  K <--> X
  K --> P
  X --> S
  S -. by default the same provider .- P
```

Mapping to the Participants of Base section 2.2:

- **Client**: `@crud-api/http/client`, or any HTTP or MCP client.
- **Protocol**: the adapters `@crud-api/http` and `@crud-api/mcp`. They translate protocol messages into a protocol-neutral `OperationRequest` and back. They contain no CRUD semantics beyond the protocol rules.
- **Server**: `@crud-api/core` plus the enabled extensions. All semantics of Base and of the extensions live here, once, so that HTTP and MCP behave identically (Base `ERROR_PROTOCOL_MAPPING` rationale: "Clients handle errors the same way over any Protocol").
- **Provider**: any object that implements the provider contract (section 6). The only one shipped is `@crud-api/memory` (D3). A provider also serves as the system storage (section 6.10).
- **Data source**: outside the design.

Dependency direction (decided, so that each optional piece stays optional): adapters depend only on `@crud-api/core`; extensions depend on `@crud-api/core` and on each other only as their specs require (Schema requires Metadata, `schema/spec.yaml`; Views requires Schema and Metadata, `views/spec.yaml`); the core depends on no extension. Adapters learn which extensions are active from the server description, not from imports (`HTTP_EXTENSION_SECTIONS`, `MCP_SPEC_RANGES`: rules that map an extension apply only when it is supported).

## 5. Packages

All under the author's npm scope `@crud-api` (D1), one package per extension (D2), first version `0.1.0` for every package.

Version numbers on npm: `@crud-api/core` was published before, in versions `1.0.0`, `1.2.0` to `1.2.3`, `1.3.0`, `1.3.1`, `1.4.0` and `1.5.0` (2024-11-19 to 2025-02-11), and will be unpublished by the author. npm never allows a version number to be published again, even after unpublishing, so **versions `1.0.0` to `1.5.0` of `@crud-api/core` can never be reused**: when the specs reach `1.0.0` (`SPEC_SEMVER`), the package line must skip to a version above `1.5.0` (for example `2.0.0`) or keep package versions independent of spec versions, which the family already does (package versions are not spec versions). The old `@crud-api/mongodb` `1.0.0` stays published for now; a future MongoDB provider under that name must also start above `1.0.0`. The release script must refuse these versions (a deny list checked by `release.ts plan`).

1. **`@crud-api/core`**: data model, the `createCrudServer` engine, the provider contract (TypeScript types and runtime checks), negotiation of representations, query formats and specification versions, field lists, projection, sorting keys, pagination, JSON Patch and JSON Merge Patch engines, `CrudError`, Warnings and the strict policy, write atomicity policy, UUIDv7 generation, UnQuery error mapping, the ECSON codec setup and the extension hook interfaces. No I/O.
2. **`@crud-api/metadata`**: Metadata extension (`_meta`, version, CRC-32 content hash, events, status, provenance, `PRECONDITION_FAILED`).
3. **`@crud-api/relationships`**: Relationships extension (`$rel` handling on writes, expansion, `REFERENCE_NOT_FOUND`, `EXPAND_*` Warnings).
4. **`@crud-api/schema`**: Schema extension (`@schema` Collection, meta-schema validation, ESType compilation and conversion, strict and lenient validation, provider hooks for data sources with their own schema). Brings the JSON Schema validator (open, D5).
5. **`@crud-api/views`**: Views extension (`@views` Collections, Mustache rendering with format-aware encoding, parameters, combination with Search Query, projection and sorting, `listByView`).
6. **`@crud-api/async`**: Asynchronous operations extension (negotiation matrix, operation runner, operation state, retention, progress).
7. **`@crud-api/http`**: HTTP protocol adapter on the Web Fetch API, including the HTTP mappings of every extension (ETag, `@expand`, `/@schema`, `/@operations`, Standard Webhooks callbacks, SSE), and the HTTP client, the only client of the first version (D7), as the subpath `@crud-api/http/client` (section 9, D110).
8. **`@crud-api/mcp`**: MCP protocol adapter: a pure tool layer plus a binding to an MCP server implementation (open, D4).
9. **`@crud-api/conformance`**: vectors (also kept in the repository's `conformance/` folder), the vector runner, the provider conformance kit and the coverage report generator.
10. **`@crud-api/memory`**: in-memory provider, published (D3). Its README starts with a first-level heading that says it is only for tests, examples and prototypes and keeps no data. It implements the whole contract, including transactions (copy-on-write) and system Collections, and is the provider used by the engine, HTTP and MCP vectors and by the kit's self-test. Filtering uses the UnQuery evaluator (`createMatcher`), so it is exact by construction. It sorts with the total order of Base `SORTING_TYPES` and `SORTING_SAME_TYPE`, which takes the order within a type from UnQuery.
11. **`@crud-api/mongodb`**: the MongoDB provider, added after the first version (plan `docs/superpowers/plans/2026-12-08-mongodb-provider.md`, decisions D190 to D216): the whole contract over one database of a MongoDB 8 server, with values in native BSON types, filters through `@unquery/mongodb`, exact sorting (natively or in memory, else `UNSUPPORTED`), transactions on replica sets, own schemas as `$jsonSchema` validators and Views as aggregation pipelines. It starts at `0.1.0`: npm no longer lists the old `1.0.0`, which the deny list still refuses.

## 6. The provider contract

### 6.1 Shape

A provider exposes a small set of **primitives**. The core composes the eleven Base operations from them, so that the semantics of each operation (patch application, projection, `_meta`, schema validation, expected counts, atomicity) are implemented once, in the core, and are identical for every provider. This follows from principle 6 and from Base rules whose exactness cannot be delegated to native update languages: JSON Patch `test`, `move` and array index operations (Base `SUB_JSON_PATCH`), `_meta.version` and `_meta.hash` (Metadata `META_DOC_VERSION`, `META_DOC_HASH`), validation of the Resource after the patch (Schema `SCHEMA_VALIDATE_WRITES`).

Every primitive call has two phases:

- `prepare(request, ctx)`: **pure, synchronous, no I/O**. The provider translates the request into its native form (for example, with an UnQuery translator) and throws if it cannot express it exactly. It may report Warnings that depend only on the input, such as `TYPE_DOWNGRADED` for a value with no native type (Base `REPR_DOWNGRADE`).
- `execute(prepared, ctx)`: performs the I/O.

Rationale: the core must fail several operations "before writing anything" (Base `WRITE_ATOMIC_STRICT`, `PARAM_EXPECT_MATCH`; Schema `SCHEMA_SOURCE_INCOMPATIBLE`), and the strict policy must fail any operation that "would produce" Warnings (Base `META_WARN_PREFERENCE`). With a pure `prepare`, the core collects every input-dependent failure and Warning for all the Resources of the operation, applies the strict policy, and only then starts writing. The split mirrors the UnQuery translators, which are pure functions (UnQuery D24), and lets the conformance kit test translation without a data source.

```ts
// @crud-api/core. Types are illustrative; exact names are left to the implementation plan.
interface Provider {
  readonly name: string;
  capabilities(): ProviderCapabilities;
  collection(slug: string, ctx: Ctx): Promise<CollectionInfo | null>;
  listCollections?(ctx: Ctx): Promise<string[]>;            // Schema SCHEMA_LIST_ALL
  createCollection?(slug: string, ctx: Ctx): Promise<void>; // COLLECTION_CREATE_IMPLICIT, Schema SCHEMA_COLLECTION_CREATE

  prepare(request: PrimitiveRequest, ctx: PrepareCtx): Prepared; // pure
  execute(prepared: Prepared, ctx: ExecCtx): Promise<PrimitiveResult>;
  transaction?<T>(fn: (tx: ProviderTx) => Promise<T>, ctx: Ctx): Promise<T>;

  schema?: SchemaHooks;   // section 7.4
  views?: ViewHooks;      // section 7.5
  testing?: TestHarness;  // section 10.4, used only by the conformance kit
  // No separate store interface: system storage uses these same primitives on
  // system Collections (section 6.10), when `capabilities.systemCollections` is true.
}

type PrimitiveRequest =
  | { kind: "find"; collection: string; filter: Filter | null; sort: SortKey[];
      projection: Projection | null; page: OffsetPage | CursorPage; count: boolean }
  | { kind: "findByIds"; collection: string; ids: ResourceId[]; projection: Projection | null }
  | { kind: "count"; collection: string; filter: Filter | null }
  | { kind: "insert"; collection: string; resources: Resource[] }
  | { kind: "replace"; collection: string; id: ResourceId; resource: Resource; ifVersion?: VersionToken }
  | { kind: "remove"; collection: string; ids: ResourceId[] }
  | { kind: "native"; collection: string; format: string; query: RenderedQuery; /* Views, section 7.5 */ };
```

Optional native fast paths (for example, an `updateWhere` that a SQL provider could run in one statement) are not part of the first contract. They can be added later as declared capabilities, accepted only when the conformance kit shows the same results as the composed path.

### 6.2 Capabilities

The provider declares what it can do; the core rejects anything outside the declaration before calling `prepare`.

```ts
interface ProviderCapabilities {
  operators: ReadonlySet<Operator>;      // UnQuery operators, e.g. a translator's `supportedOperators`
  queryFormats: string[];                // native Search Query formats (Base SEARCH_QUERY_FORMATS), usually []
  pagination: { offset: boolean; cursor: boolean; maxLimit?: number; defaultLimit?: number };
  sort: { fields: boolean; nullsLowest: boolean };  // nullsLowest must be true to sort at all (SORTING_NULLS)
  projection: boolean;                   // push-down only; the core always applies projection itself
  count: boolean;                        // META_MATCHED_COUNT
  transactions: boolean;                 // atomic writes on several Resources (WRITE_ATOMIC_TRANSACTIONAL)
  conditionalWrite: boolean;             // compare-and-set on a version token
  ids: { clientIds: boolean; generator: "core" | "provider"; kinds: IdKind[] };
  nativeTypes: ReadonlySet<string>;      // ECSON tags stored natively; others are downgraded (REPR_DOWNGRADE)
  implicitCollections: boolean;          // COLLECTION_CREATE_IMPLICIT
  systemCollections: boolean;            // can store the system Collections of section 6.10
}
```

`CollectionInfo` may override per Collection what varies per Collection: atomicity of writes on several Resources, Resource ID kinds (Base `SUB_WITH_IDS`: "in a type the Server accepts for the Collection"), and whether the Collection has a data-source schema (Schema section 1.5).

### 6.3 What the core validates before the provider

In this order, each step failing with the code its rule names:

1. Specification versions (`META_CRUD_RANGE_MATCH`): `NEGOTIATION`.
2. Representation and Search Query format (`META_RES_PREFERENCE`, `META_RES_FALLBACK`, `META_RES_TIE`): `NEGOTIATION`.
3. Authorization hook: `ACCESS_DENIED`.
4. Collection: reserved names are routed to their extension (`@schema`, `<slug>/@views`; Slugs never contain `@`, Base `COLLECTION_SLUG`); otherwise `provider.collection()`; missing gives `NOT_FOUND` with target `collection` (`COLLECTION_NOT_FOUND`), unless implicit creation applies (`COLLECTION_CREATE_IMPLICIT`). An operation on a reserved Collection whose extension is not enabled is `NOT_FOUND`.
5. Operation supported by the configuration: `UNSUPPORTED`.
6. Parameters: field lists parsed with the UnQuery path syntax (`FIELD_LIST_PATHS`, `FIELD_LIST_TEXT`), indexes rejected (`FIELD_LIST_NO_INDEX`); pagination exclusivity (`PAGINATION_EXCLUSIVE`, `INVALID_INPUT` per the Base error table); `page` converted to `offset`; `limit` capped with `LIMIT_REDUCED` (`PAGINATION_LIMIT_MAX`); offset or cursor not supported by the provider: `UNSUPPORTED`; sorting not supported: `UNSUPPORTED`; unknown Parameters reported as `PARAM_IGNORED` (`PARAM_CUSTOM_UNKNOWN`).
7. Subject: Resource ID shape (`ID_SLUG`, `ID_COMP_KEY_URLENCODED`), Field names (`FIELDS_NAMES`, `FIELDS_NO_PREFIXES`), reserved Fields (`FIELDS_RESERVED`), Resource ID in the body versus the Subject (`SUB_ID_REPLACE`), Client IDs the provider cannot accept (`RES_NO_IDS`: `NEGOTIATION`), patch well-formedness (`SUB_JSON_PATCH`: `INVALID_PATCH`).
8. Search Query: text parsed with `parseJsonFilter` or `parseSqlFilter` (UnQuery), with configured `limits` and `canRead`; the model checked against `capabilities.operators` with `assertSupported`. Errors map as in section 6.4.
9. Extension input checks (Metadata member filtering, Relationships `data` stripping, Schema strict validation of the resulting Resources, Views parameter validation).
10. Write policy (section 6.8): strict plus non-atomic multi-Resource write gives `UNSUPPORTED` here, before any I/O.
11. `provider.prepare()` for every primitive the operation needs; then the strict policy on all Warnings collected so far.

Only then does `execute` run.

### 6.4 Filters

- The provider receives `Filter | null` from `@unquery/core` 0.1.1 (`Condition`, `Logical`, `Not`; operators without `@`), never text (principle 3).
- Operands are host values decoded by an ECSON codec that the core builds with the type sets of the enabled extensions (the References set when Relationships or Metadata are enabled, so that filtering by `$rel` works as Relationships section 1.6 describes).
- A provider normally delegates to an UnQuery translator inside `prepare` and declares the translator's `supportedOperators` as its `operators`. A provider without native filtering cannot use the in-memory evaluator (`createMatcher`) on a whole Collection and call it filtering; that would hide unbounded scans. Such a provider declares the operators it can push down, and the rest fail with `UNSUPPORTED`.
- `UnQueryError` mapping (decided, from the Base error table):
  - categories `syntax`, `operand`, `limit` give `INVALID_INPUT` ("an invalid Search Query");
  - `unsupported` (UnQuery `OPS_UNSUPPORTED_FAIL`) gives `UNSUPPORTED` ("operator");
  - `translation` (the source cannot express the filter exactly, UnQuery `PROVIDER_EXACT_OR_FAIL`) gives `UNSUPPORTED`;
  - `access` (UnQuery `SEC_HIDDEN_FIELDS`) gives `ACCESS_DENIED`.
  The UnQuery code goes into the Problem Details object as an extra member (Base `RES_ERROR_MORE_DATA`), for example `"unqueryCode": "OPS_UNSUPPORTED_FAIL"`.
- Native query formats (`SEARCH_QUERY_FORMATS`) are passed through only when the provider declares them; the core then hands the text to the provider's `prepare`, and injection safety is the provider's responsibility (Base caution on native query languages).

### 6.5 Sorting, projection, pagination, counts

- **Sorting**: the core sends `SortKey[]` (`{ path, direction }`) and appends `_id` as the last key when it is not present (`SORTING_DEFAULT`). The provider must order `null` and missing below every other value (`SORTING_NULLS`); a provider that cannot declares `sort.nullsLowest: false` and every sorted `list` fails with `UNSUPPORTED`. Values of different types follow the total order of `SORTING_TYPES`, and values of one type the UnQuery order (`SORTING_SAME_TYPE`); the core offers this comparator to providers that sort in memory, and the kit checks it with mixed-type fixtures.
- **Projection**: the core normalizes the field list into `{ include, exclude, id }` following `PROJECTION_INCLUDE_DEFAULT`, `PROJECTION_EXCLUDE`, `PROJECTION_HYPHEN_OMITS` and `PROJECTION_ID`, passes it to providers that push it down, and **always applies it again in memory** on the returned Resources. Projection is idempotent, so re-applying it costs little and makes the result exact for every provider. On writes, projection applies to the returned Resources only (`PARAM_PROJECTION_WRITE`).
- **Pagination**: the provider sees only `{ offset, limit }` or `{ cursor, limit }`. The core asks for `limit + 1` items to know whether a next page exists when no count is available (for HTTP `Link` `next`, `HTTP_PAGINATION_LINKS`). Cursors are produced by the provider and passed through unchanged; they must be opaque to the Client (`PAGINATION_CURSOR`).
- **Counts**: `matchedCount` when the provider declares `count` (`META_MATCHED_COUNT`); `modifiedCount` is computed by the core for every write, also on failure (`META_MODIFIED_COUNT`, `WRITE_MODIFIED_COUNT`).

### 6.6 Values, types and Resource IDs

- Values are host values as defined by ECSON (`Date`, `bigint`, `Set`, `Map`, `RegExp`, bytes, Temporal or `OpaqueTemporal`, `Rel`, `UnknownTag`, ...). With the plain JSON representation, values stay JSON values; the core converts nothing (`REPR_NO_CONVERSION`) unless the Schema extension does (`SCHEMA_VALUE_CONVERSION`).
- The provider stores natively (`REPR_NATIVE_STORAGE`). A value whose type is not in `nativeTypes` is stored in its plain JSON form, and the provider reports `TYPE_DOWNGRADED` with the `field` in `prepare` (`REPR_DOWNGRADE`). An `UnknownTag` value (an application type the Server does not know, `REPR_ECSON_CUSTOM_TYPES`) is handled the same way: plain form plus `TYPE_DOWNGRADED`, never its ECSON serialization.
- Resource IDs: the core generates UUIDv7 in `uuid-hex` (`ID_UUID`) with the injected clock and random source, unless the provider declares `generator: "provider"` (for example, auto-increment keys). Client-sent IDs are accepted only when `clientIds` is true and the kind matches; otherwise `NEGOTIATION` (`RES_NO_IDS`). `uuid-base64url` is accepted as a kind (`ID_UUID_BASE64URL`). Composite keys are an ordered list of field paths, at the top level of the Resource or inside an `_id` object (`ID_COMP_KEY`), which the provider declares per Collection in `CollectionInfo`. The core parses and writes their text form, `path=value` pairs in key order read back with UnQuery `QS_VALUE_ORDER` (`ID_COMP_KEY_URLENCODED`), and applies projection, default sorting and the patch check to every Field of the key (`ID_COMP_KEY_FIELDS`, `PATCH_NO_ID`).

### 6.7 How the core composes operations

- `get`: `findByIds` with one ID; none found gives `NOT_FOUND`, target `resource` (`RES_MATCHING_REQUIRED`).
- `list`: `find`. Empty results never fail (`RES_NO_RESULTS`).
- `create`: ID assignment, extension hooks (Metadata initializes `_meta`, Schema validates), then `insert`. An existing ID gives `CONFLICT` (`RES_CONFLICT`), detected by the provider and reported with that code. Order of results follows the Subject, or `ORDER_NOT_PRESERVED` is reported (`RES_DETERMINISTIC_WRITES`).
- `clone`: `findByIds` on the source, copy, optional patch, new ID (or the Client's), extension hooks (Metadata sets `_meta.ancestor`, `META_ANCESTOR`), `insert` (`RES_CLONE`).
- `patchById`, `replaceById`, `deleteById`: read the current Resource, apply the change in memory (JSON Patch per RFC 6902 or Merge Patch per RFC 7396 for patches, `SUB_JSON_PATCH`, `SUB_MERGE_PATCH`), run the extension hooks, then `replace` with the version token read (compare-and-set) or `remove`. `replaceById` on a missing Resource creates it (upsert) and sets `upserted` (`META_UPSERTED`), unless denied (`RES_UPSERT_PREVENTED`: `UPSERT_DENIED`).
- `patchByQuery`, `replaceByQuery`, `deleteByQuery`: one `find` collects the matched Resources (all pages, through the cursor or offset), then each one is changed and written by ID. The write touches exactly the Resources counted, never a re-run of the filter, so a concurrent insert can never be modified by mistake (principle 5). `PARAM_EXPECT_MATCH` compares the count of that set with the expected number before the first write (`EXPECT_MISMATCH`). `replaceByQuery` keeps each matched ID, ignores an ID in the replacement with `ID_IGNORED` (`SUB_NO_ID`), and never creates (`REPLACE_QUERY_EACH`).
- Deletes return no Resources unless `representation` was declared explicitly (`RES_EMPTY`), the only exception to `META_RES_DEFAULT`.
- With `minimal`, writes return no Resources (`META_PREFER_STATUS`).

Cost, stated plainly: writes by query read every matched Resource before writing. This is the price of exact and uniform semantics in the first version; native fast paths (section 6.1) are the planned way to lower it, under conformance control.

Concurrency: when the provider has neither transactions nor `conditionalWrite`, read-modify-write can lose a concurrent update. The spec has no rule on this besides Metadata `META_DOC_CONDITIONAL`; the core documents the limitation and the provider declares it.

### 6.8 Writes on several Resources

Decided, as a direct reading of Base section 4.7:

- Provider with `transactions` (or the Collection declared atomic): the whole write runs inside `provider.transaction()`; any failure, or any Warning under strict mode, rolls back (`WRITE_ATOMIC_TRANSACTIONAL`, `WRITE_ATOMIC_STRICT`).
- No transactions, strict mode: `UNSUPPORTED` before any I/O (`WRITE_ATOMIC_STRICT`), unless the strict preference allows `WRITE_FAILED` (`META_WARN_PREFERENCE_EXCEPT`), which brings back partial writes.
- Strict mode and a Warning that can be known only after writing, on one or several Resources: the write is undone inside the transaction, or, without one, the operation fails with `UNSUPPORTED` before writing (`WRITE_STRICT_LATE_WARNINGS`). Thanks to `prepare`, most such Warnings (`TYPE_DOWNGRADED`, `SCHEMA_VIOLATION`) are known before writing.
- No transactions, lenient: partial writes; each failure becomes `WRITE_FAILED` with `error` and `id` when known (`WRITE_PARTIAL`); written Resources are returned.
- `modifiedCount` always reported (`WRITE_MODIFIED_COUNT`).
- Servers declare no capabilities outside their responses (the author's principle, applied to the specs on 2026-11-30): a Client that needs all-or-nothing writes uses the strict preference (`WRITE_ATOMIC_STRICT`) and learns from the response whether the Collection allows it.

### 6.9 Errors and Warnings from providers

- The provider throws `CrudError` with a Base or extension code for conditions it detects (`CONFLICT` on duplicate IDs, `UNSUPPORTED` in `prepare`). Any other thrown value becomes `INTERNAL`; its message is not exposed in `detail` (it goes to an `onError` hook for logging), so internal details of the data source do not leak.
- Warnings go through `ctx.warn({ code, message, field?, id?, parameter?, error? })` in both phases. Codes of the Base table must be used for their conditions (`WARN_STANDARD_CODES`); custom codes need a namespace (`WARN_CUSTOM_CODES`), checked at runtime by the core.

### 6.10 System storage follows the CRUD contract (D6)

The Schema, Views and Async extensions keep documents of their own: schema Resources (except `SCHEMA_NULL`, which stores nothing), View Resources, and the states of asynchronous operations. Following the author's decision, there is **no separate store interface**: these documents are Resources of **system Collections**, read and written through the same provider primitives (`find`, `findByIds`, `insert`, `replace`, `remove`, `transaction`) as any data. Any CRUD provider can therefore be the system storage.

- System Collections: `@schema` (one Resource per Collection, as Schema `SCHEMA_COLLECTION` and `SCHEMA_RESOURCE_FIELDS` define), `<slug>/@views` (View Resources, Views `VIEW_COLLECTION` and `VIEW_RESOURCE_FIELDS`) and `@operations` (operation states). The first two have their shape defined by the specs. Operation states have no Resource shape in the specs; the implementation stores what Async section 1.3 requires (`_id` as the Operation ID, `status`, `progress`, the completed output or error data, completion time and retention limit) and documents that shape. `@operations` is internal: Clients reach it only through the protocol lookups (`HTTP_ASYNC_OPERATIONS_PATH`, MCP `tasks/get`), never as a CRUD Collection.
- These names start with `@`, so they can never collide with data Collections (Base `COLLECTION_SLUG`). A provider declares `capabilities.systemCollections: true` when it accepts them; it maps them to native storage of its choice (for example a reserved table or collection), and it stores their values natively like any other Resource (`REPR_NATIVE_STORAGE`). `_meta` of system Resources is computed by the Metadata extension as for data (Schema `SCHEMA_VERSION` relies on `_meta.version`).
- Resolution, at server construction:
  1. `createCrudServer({ provider, system })`: when `system` (another provider) is given, it is the system storage;
  2. otherwise, when the data provider declares `systemCollections`, the data provider is the system storage: the normal case, native and atomic;
  3. otherwise, when an enabled extension needs system storage (Schema, Views, Async), **the server does not start**, with an explicit error naming the extension and the missing capability.
- Nothing is kept in memory by default. `@crud-api/memory` can serve as system storage only when passed explicitly, which is what tests and examples do.

Atomicity, decided from the rules:

- Same provider with transactions: the system write and the data change run in one `transaction()`. This is how `SCHEMA_SOURCE_APPLY` ("both changes MUST happen, or neither") is met for data sources with their own schema, and how `VIEW_ID_CONFLICT` is checked and the View written without a race.
- System storage on another provider: there is no transaction across two providers, and a compensating write (undo on failure) is not atomic either, since a crash between the two writes leaves them apart; approximating atomicity is ruled out by principle 5. So, for a Collection whose data source has its own schema (Schema section 1.5), writing or deleting its schema fails with `UNSUPPORTED` before anything is written; the Client learns the limitation from that response. Collections without their own schema are not affected: their schema writes touch only the system storage. The server may also refuse to start in this configuration when the provider declares that every Collection has its own schema.
- `VIEW_ID_CONFLICT` with the system storage on another provider: the Resource or View existence check and the write cannot be made atomic, so a concurrent create of the same name can slip through. The rule requires failing with `CONFLICT` when the name exists; a check before the write meets it except under that race. This is recorded as a limitation of that configuration in the implementation's documentation, not as a spec gap.
- Operation states need no atomicity with data: Async rules ask only that the state be retrievable (`ASYNC_CALLBACK_POLL_FALLBACK`, `ASYNC_POLL_*`).

## 7. Extensions

Each extension is a factory passed to the server, for example `createCrudServer({ provider, extensions: [metadata(), schema({ validator }), views()] })`. The server checks dependencies at construction and fails with an explicit error when one is missing (Schema needs Metadata; Views needs Schema and Metadata). The server description lists each enabled extension and its version for `META_CRUD_SPECS`.

Hook points offered by the core (decided as the minimum the five extensions need): reserved Collections, extra operations (`listByView`), extra Parameters, write hooks (`beforeWrite` on each resulting Resource, with the previous state), read hooks (`afterRead`), error and Warning code registration (Base `ERROR_EXTENSION_CODES`, `WARN_EXTENSION_CODES`, which forbid reusing Base codes, checked at registration), and execution mode (Async).

### 7.1 Metadata (`@crud-api/metadata`)

- `_meta` is a reserved Field (`META_FIELD`), stored by the provider as an ordinary nested Field, so that `_meta.status` can be filtered with UnQuery (Metadata section 1.4 note).
- On writes, the hook drops Client values for non-writable members with `META_IGNORED` (`META_SERVER_MANAGED`), sets `version` to 1 or increments it (`META_DOC_VERSION`), computes `hash` (`META_DOC_HASH`: ECSON canonical serialization through `stringify(value, { canonical: true })`, CRC-32 ISO-HDLC implemented in the package with a lookup table, 4 bytes big-endian, base64url without padding; the result never depends on the negotiated representation), and records `created`, `updated` and status events with the injected clock and the `principal` as default `author` (`META_EVENT_*`, `META_STATUS_EVENT`).
- `META_DOC_CONDITIONAL`: expected hash compared with the state read in the same transaction (or with compare-and-set), `PRECONDITION_FAILED` without writing.
- `clone` sets `_meta.ancestor` as an ECSON collection reference (`META_ANCESTOR`); this needs the References type set of `@ecson/core`.
- Protocol mirrors (`ETag`, `Last-Modified`, `If-Match`, `If-None-Match`) live in `@crud-api/http` (`META_PROTOCOL_MIRROR`, `HTTP_META_*`).

### 7.2 Relationships (`@crud-api/relationships`)

- On writes, the `data` member of collection references is removed before the provider sees the value (`REL_WRITE_REFERENCE`); references are stored natively by the provider (`REL_FIELD`), which the kit checks by round trip, including cardinality and order (`REL_CARDINALITY`).
- Expansion (`REL_EXPAND`) is done by the extension, not by the provider: after the read, it collects internal references per target Collection and calls `findByIds`, so every provider expands the same way. Missing targets give `data: null` and `REFERENCE_NOT_FOUND` (`REL_EXPAND_MISSING`); external references give `EXPAND_IGNORED` (`REL_EXPAND_EXTERNAL`); nested expansion is optional with a configured depth and `EXPAND_DEPTH_LIMITED` (`REL_EXPAND_NESTED`). External references are never resolved (`REL_EXTERNAL_NO_RESOLVE`).
- Integrity checks are optional (`REL_VALIDATE`), off by default.

### 7.3 Asynchronous operations (`@crud-api/async`)

- The negotiation matrix is a pure function in the core (`ASYNC_SERVER_MATRIX`, `ASYNC_CLIENT_DEFAULT`); a preference never makes an operation fail.
- An operation accepted asynchronously gets a UUIDv7 Operation ID (`ASYNC_OPERATION_ID`), its state is a Resource of the `@operations` system Collection (`pending` with optional progress, then the full synchronous output or error, `ASYNC_POLL_*`; section 6.10), and is retained for a configured time; each state carries that limit as `expiresAt`, after which lookups give `NOT_FOUND` with target `operation` (`ASYNC_RETENTION`). HTTP sends it in `Expires` and in the `425` body (`HTTP_ASYNC_EXPIRES`), MCP as `createdAt` plus `ttlMs` (`MCP_ASYNC_EXPIRES`). Expired states are removed by `deleteByQuery` on the retention limit.
- Runner contract: `run(task, { waitUntil? })`. The default runner keeps the work in the current process (a promise); hosts that stop work after the response, such as serverless platforms, pass their `waitUntil`. A durable queue is a future runner, not part of this phase.
- Progress: providers call `ctx.progress(done, total?)` during long primitives (`ASYNC_PROGRESS`).
- Callbacks are mapped only by HTTP (MCP section 5 note), so delivery and Standard Webhooks signatures live in `@crud-api/http`.

### 7.4 Schema (`@crud-api/schema`)

- `@schema` is a system Collection (section 6.10) whose operations reuse the core's composition (`SCHEMA_COLLECTION`), with the rules of Schema section 1 as hooks: `SCHEMA_RESOURCE_FIELDS`, `SCHEMA_VALIDATION_DEFAULT`, `SCHEMA_NULL`, `SCHEMA_VERSION`, `SCHEMA_CREATE_ID`, `SCHEMA_CREATE_NULL`, `SCHEMA_CLONE_ID`, `SCHEMA_DELETE`, `SCHEMA_LIST_ALL` (through `provider.listCollections`).
- Written schemas are validated against the dialect meta-schema, the CRUD Schema vocabulary (`https://lingodata.dev/crud/schema/vocab/0.1`) and the ESType vocabulary (`SCHEMA_META_SCHEMA`, `SCHEMA_VOCABULARY`, `SCHEMA_DIALECT`), plus `SCHEMA_ID_FIELD`, `SCHEMA_NO_META_FIELD` and `SCHEMA_REF_COLLECTION`. The package publishes the vocabulary meta-schema.
- Resource validation (`SCHEMA_VALIDATE_WRITES`, without `_meta`, after the patch) compiles the schema with `@estype/core` `compile` (ESType section 2) and validates through a `SchemaValidator` interface whose default implementation is `ajv` with `@estype/ajv` (D5); another validator can be plugged in, as long as it reports `basic` output units; violations are reported as JSON Schema `basic` output units (`SCHEMA_VIOLATION_DETAILS`). Strict fails with `INVALID_INPUT` (`SCHEMA_STRICT`), lenient writes and reports `SCHEMA_VIOLATION` per violation (`SCHEMA_LENIENT`); reads never validate (`SCHEMA_NO_READ_VALIDATION`).
- Conversion: Fields with `estype` are converted with `@estype/convert` after validation (`SCHEMA_VALUE_CONVERSION`); `dbType` without `estype` is handed to the provider (`SCHEMA_VALUE_NO_ESTYPE`).
- Provider hooks, all optional: `deriveSchema` (`SCHEMA_DERIVE`, otherwise `UNSUPPORTED` per `SCHEMA_DERIVE_UNSUPPORTED`), `inferDbType` (`SCHEMA_DB_TYPE_INFER`), `checkDbType` and `applySchema` with a dry run in `prepare` (`SCHEMA_DB_TYPE_CLIENT`, `SCHEMA_SOURCE_APPLY`, `SCHEMA_SOURCE_INCOMPATIBLE`; atomic only when the system storage is the same provider, section 6.10), `ownSchema` (`SCHEMA_SOURCE_DELETE`, `SCHEMA_FORCED_STRICT`).

### 7.5 Views (`@crud-api/views`)

- `<slug>/@views` system Collections (`VIEW_COLLECTION`, section 6.10), with `VIEW_READ`, `VIEW_WRITE_UNSUPPORTED` (configuration-defined Views are read-only), `VIEW_ID_CONFLICT` (checked with `findByIds` on the Collection when a View is written, and on `<slug>/@views` when a Resource is created; atomic when the system storage is the data provider, section 6.10).
- Templates: a **purpose-built Mustache renderer** (interpolation, sections, inverted sections, partials rendering as empty), because `VIEW_TEMPLATE_ENCODING` forbids raw insertion even for `{{{name}}}` and `{{&name}}`, which general Mustache libraries always insert raw. The renderer emits segments (text plus typed values) and an encoder per `queryFormat`: JSON values for UnQuery JSON (`VIEW_TEMPLATE_OBJECT` for exact-tag strings), literals for UnQuery SQL, bound parameters for native formats. It is tested with the official Mustache spec vectors for the supported features, adapted for encoding.
- Parameters: validated against `params` after defaults and converted as Schema values (`VIEW_PARAMS_VALIDATE`, `VIEW_PARAMS_CONVERT`), reusing `@crud-api/schema`.
- Execution: a View in an UnQuery format becomes a `list` in the core: `and(viewFilter, clientFilter)` (`VIEW_COMBO_QUERY`), field intersection (`VIEW_COMBO_FIELDS`), View sort then Client sort (`VIEW_COMBO_SORT`). A View in a native format goes to `provider.views.runNative` with the rendered query and the combination; a provider that cannot combine fails with `UNSUPPORTED` (`VIEW_COMBO_UNSUPPORTED`). Aggregated rows are not Resources (`VIEW_AGGREGATED`).
- Rendering UnQuery SQL literals needs a literal formatter that matches the UnQuery grammar; if `@unquery/core` does not export one, it is requested upstream instead of duplicating the grammar here.

## 8. Protocol adapters

### 8.1 HTTP (`@crud-api/http`)

Entry point: `createFetchHandler(server, options): (request: Request) => Promise<Response>`. It runs as is on Bun (`Bun.serve({ fetch })`), Deno (`Deno.serve`), and on Node 24 through any fetch bridge the host chooses; the package itself has no Node-specific code.

Responsibilities, all from the HTTP spec:

1. Routing: endpoints of section 2 (`HTTP_ENDPOINTS`), percent-decoding of `:id` including composite keys (`HTTP_PATH_ID_ENCODING`), View precedence (`HTTP_PATH_VIEW_PRECEDENCE`), reserved `@` segments (`HTTP_PATH_RESERVED`), `/@schema` and its alias (`HTTP_SCHEMA_ENDPOINTS`, `HTTP_SCHEMA_ALIAS`), `/@operations/:id` (`HTTP_ASYNC_OPERATIONS_PATH`), `QUERY` method (`HTTP_QUERY_METHOD`), `405` with `Allow`.
2. Query string: `parseQueryString` from `@unquery/core`, with the control parameters of section 3.1 (`HTTP_CONTROL_PARAMS`, `HTTP_PARAM_VALUES`), declared Custom Parameters (`HTTP_CUSTOM_PARAMS`), unknown `@` keys as `PARAM_IGNORED` (`HTTP_UNKNOWN_CONTROL`), View parameters through the `ignore` list (`HTTP_VIEW_PARAMS`, `HTTP_VIEW_PARAM_VALUES`), conditions on single-Resource endpoints as `CONDITION_IGNORED` (`HTTP_CONDITIONS_BY_ID`), the explicit empty filter for writes by query (`HTTP_BYQUERY_FILTER_REQUIRED`).
3. Content negotiation: RFC 9110 `Accept` parsing with weights and specificity (`HTTP_ACCEPT_WEIGHT`, `HTTP_ACCEPT_ECSON_DEFAULT`, `HTTP_ACCEPT_PLAIN_JSON`), the table of HTTP section 4.1 as vectors, `Vary: Accept` (`HTTP_VARY_ACCEPT`), request bodies by `Content-Type` (`HTTP_PLAIN_JSON`, `HTTP_CONTENT_TYPE`), `Accept-Query` (`HTTP_ACCEPT_QUERY`).
4. Headers: `Prefer` per RFC 7240 (`HTTP_PREFER`, `HTTP_PREFER_ALLOW`, `HTTP_PREFERENCE_APPLIED`); Structured Fields per RFC 9651 for `CRUD-Specs`, `CRUD-Require` and `Warning` (`HTTP_CRUD_SPECS`, `HTTP_CRUD_REQUIRE`, `HTTP_WARNING`, `HTTP_WARNING_DATA`); `Matched-Count`, `Modified-Count` (`HTTP_COUNTS`); `Link` (`HTTP_PAGINATION_LINKS`, `HTTP_SCHEMA_DESCRIBEDBY`, `HTTP_VIEW_DESCRIBEDBY`); `Location` and `Content-Location` (`HTTP_LOCATION`); `Correlation-ID` and `traceparent` (`HTTP_CORRELATION_ID`, `HTTP_TRACEPARENT`); preconditions (`HTTP_EXPECT_MATCH`, `HTTP_DENY_UPSERT`, `HTTP_META_IF_MATCH`, `HTTP_IF_MATCH_MISSING`, `HTTP_META_IF_NONE_MATCH`, `HTTP_META_ETAG`); success status codes, including `201` for upserts (`HTTP_SUCCESS_STATUS`, `HTTP_UPSERTED`).
5. Errors: status table of section 5 (`HTTP_ERROR_STATUS`), Problem Details with `application/problem+json` (`HTTP_ERROR_BODY`), `422` for strict schema violations with `errors` (`HTTP_SCHEMA_STATUS`, `HTTP_SCHEMA_PROBLEM_ERRORS`).
6. Async: `Prefer: respond-async`, `Expect: 202-accepted`, `417`, `202` with `Operation-ID` and `Location`, `425` while pending with `Retry-After`, the synchronous response replayed when done, SSE `progress` and `done` events (`HTTP_ASYNC_*`), callbacks with Standard Webhooks 1.0 signatures, preferring Ed25519 through Web Crypto (`HTTP_ASYNC_STANDARD_WEBHOOKS`), payload, truncation and retries (`HTTP_ASYNC_CALLBACK_*`). Callback URLs are checked against a configurable host allow-list (Async security caution on server-side request forgery).
7. Schemas: `@derive=true` (`HTTP_SCHEMA_DERIVE`), `application/schema+json` raw schemas (`HTTP_SCHEMA_RAW`, `HTTP_VIEW_SCHEMA_RAW`), `SCHEMA_VIOLATION` Warning parameters (`HTTP_SCHEMA_WARNING_PARAMS`).

Body encoding uses the server's ECSON codec: `stringify` for ECSON, `stringifyPlain` for plain JSON, `parse` and `parsePlain` for requests (`REPR_PLAIN_JSON`). The adapter also exposes the two halves as pure functions (`toOperationRequest(request)` and `toResponse(result)`), which the HTTP vectors test without a server.

### 8.2 MCP (`@crud-api/mcp`)

Two layers (D4: an own tool layer with no dependencies, plus a thin binding to the official SDK v2):

- **Tool layer** (pure, no SDK): `listTools(description)` and `callTool(name, args, meta): Promise<CallToolResult>`. It implements the tools of MCP section 2 (`MCP_TOOLS`, `crud.get` to `crud.delete`, `crud.listByView`), annotations (`MCP_TOOL_ANNOTATIONS`), argument formats and ECSON reading (`MCP_ARGS_FORMATS`, `MCP_ARGS_ECSON`), preconditions (`MCP_ARGS_PRECONDITIONS`), results in `structuredContent` without envelopes plus an ECSON text item (`MCP_RESULT_STRUCTURED`), the `_meta` keys of section 3 (`MCP_META_KEYS`, `MCP_META_TRACEPARENT`), CRUD errors as tool execution errors, with their `_meta` (`MCP_ERROR_TOOL_RESULT`, `MCP_ERROR_META`, `MCP_ERROR_PROTOCOL`), Custom Parameters and unknown arguments (`MCP_ARGS_CUSTOM`), optional Collection and View tools (`MCP_COLLECTION_TOOLS`, `MCP_VIEW_TOOLS`, `MCP_VIEWS_*`, `MCP_SCHEMA_*`), schema resources with the `lingodata-crud://schema/{collection}` template (`MCP_SCHEMA_RESOURCES`).
- **Binding** (`@modelcontextprotocol/server` 2.4.0): advertises `dev.lingodata/crud` with `specs` in the `server/discover` capabilities (`MCP_EXTENSION_ID`), serves Streamable HTTP and stdio, and implements the MCP Tasks extension handlers for asynchronous operations (`MCP_ASYNC_*`).

Facts checked at the source on 2026-11-30:

- MCP `2026-07-28` is the current protocol revision (modelcontextprotocol.io, versioning page); the CRUD MCP spec targets it (`MCP_VERSION`, `mcp/spec.yaml`).
- The official TypeScript SDK v2 (`@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.4.0, 2026-10-23) implements `2026-07-28` and still serves `2025-11-25` clients; its Streamable HTTP transport is built on `Request`, `Response` and `ReadableStream` and runs on Node, Bun, Deno and Workers; it depends on `zod` ^4.2.0 and accepts raw JSON Schema through `fromJsonSchema`.
- The SDK has **no built-in implementation of the Tasks extension** (SEP-2663): its migration guide says handlers for `tasks/get` and `tasks/cancel` can be registered with explicit schemas. The tool layer implements the task lifecycle and the binding registers those handlers.
- Unknown arguments: the tool input schemas do not forbid extra properties, Custom Parameters travel as named arguments, and unknown arguments become `PARAM_IGNORED` (`MCP_ARGS_CUSTOM`). The binding must therefore not let the SDK reject extra arguments before the tool layer sees them.

## 9. Client (`@crud-api/http/client`)

The only client of the first version (D7): an HTTP client built on `fetch` with one method per operation, ECSON decoding by default, Warning header parsing that accepts unknown codes (`WARN_UNKNOWN_CODES`), strict and `allow` preferences, `CRUD-Require`, async helpers (prefer or require, poll `425` until done, consume SSE) and Standard Webhooks signature verification for callback receivers. It lives in `@crud-api/http` as the subpath `@crud-api/http/client` (D110) and reuses the header codecs of `@crud-api/http/headers`, without importing the server modules.

## 10. Conformance

### 10.1 Format

The family's common format version 1, owned by ECSON (`ecson/conformance/README.md`): files `{ format: 1, spec, specVersion, title, cases }`, cases `{ name, rule, op, input, expect | error, options?, requires?, note? }`, the host value description language for values JSON cannot express, token-sequence comparison of JSON texts. CRUD additions, documented in `conformance/README.md` of this repository (as ESType documented `error.path` and `error.pointer`):

- `spec`: `crud-base`, `@crud-api/async`, `@crud-api/metadata`, `@crud-api/relationships`, `@crud-api/schema`, `@crud-api/views`, `@crud-api/http`, `@crud-api/mcp`, with the version of that spec.
- `error`: `{ rule, code, target? }`, where `code` is the CRUD error code (`INVALID_INPUT`, ...) and `target` the `NOT_FOUND` target. Messages are never compared.
- `fixtures`: the state of the Collections before the case (`{ "orders": [ ... ] }`, Resources in the host value description language).
- `expect` for engine and protocol cases: `{ result, meta, state? }`, where `meta` lists the expected metadata (counts, `upserted`, Warnings by code and members, selected spec versions) and `state` the Collections after the case.
- Matchers in the description language, for values the implementation chooses: `{ "type": "match", "kind": "uuidv7" }`, `{ "kind": "any" }`, `{ "kind": "crc32-base64url" }`. Proposed upstream to the format owner, since they are general.
- `clock` and `ids` in `options`, to make generated values deterministic when a case needs exact values.

### 10.2 Operations

- **Pure** (no provider): `parseFieldList`, `normalizeProjection`, `applyProjection`, `negotiateRepresentation`, `negotiateSpecs`, `strictPolicy`, `asyncMatrix`, `jsonPatch`, `mergePatch`, `metaHash`, `renderTemplate`, `parseAccept`, `parsePrefer`, `encodeWarnings`.
- **Engine**: `execute`, input an `OperationRequest` in JSON (Subject, Parameters, request metadata), run against a provider seeded with `fixtures`.
- **HTTP**: `http`, input `{ method, target, headers, body }`, expect `{ status, headers, body }`; headers compared case-insensitively, as a subset by default, Structured Fields compared after parsing; body compared as ECSON or JSON tokens or as Problem Details members.
- **MCP**: `mcp`, input a JSON-RPC request (with `_meta`), expect the JSON-RPC response; `content` text items compared after parsing.

Layout: `conformance/vectors/{base,async,metadata,relationships,schema,views}/*.json` for pure and engine cases, `conformance/vectors/http/*.json`, `conformance/vectors/mcp/*.json`. Each case cites the rule codes it tests; the coverage report reads the rules from `specs/*/sections/*.md`, with `not-testable.json` for rules no vector can check (process rules such as `SPEC_SEMVER`, design advice such as `FIELDS_CAMEL_CASE`).

### 10.3 What runs where

- Pure vectors run against the packages directly.
- Engine, HTTP and MCP vectors run against `@crud-api/memory` (D3), which also serves as system storage in those tests, passed explicitly. Its filtering is exact by construction, because it uses the UnQuery evaluator (`createMatcher`), the same oracle that UnQuery uses to test its translators.
- The kit's self-test runs the whole kit against `@crud-api/memory`, so a kit change that breaks a correct provider is caught at once.
- Structured Fields: the HTTP header tests also run the httpwg `structured-field-tests` suite (JSON test files, BSD-style license from the IETF Trust; vendored under `conformance/third-party/` with its license) against the parsing and serialization used by `@crud-api/http`, Server and Client sides (D8).
- Client-side rules run in the `@crud-api/http/client` tests, against the `@crud-api/http` fetch handler in the same process.

### 10.4 Provider conformance kit

`@crud-api/conformance` exports `runProviderConformance({ createProvider, extensions?, filter? })`:

1. For each engine vector, it calls `createProvider()`, seeds `fixtures` through the provider's `testing` harness (`seed(collection, resources)`, `snapshot(collection)`), runs `execute` through `@crud-api/core`, compares the output and, when `state` is given, the snapshot.
2. It matches each case's `requires` (`transactions`, `cursor`, `offset`, `count`, `sort`, `operator:regex`, `nativeType:bigint`, `ext:metadata`, ...) with `provider.capabilities()`; cases the provider cannot run are skipped and reported by rule, so a provider's conformance report says exactly which optional rules it covers.
3. It runs provider-specific checks that vectors cannot express generically: native storage of each declared native type (`REPR_NATIVE_STORAGE`), through an optional `testing.inspectNative(collection, id, path)`; round trips of references (`REL_FIELD`, `REL_CARDINALITY`); `prepare` purity (called twice, same result, no I/O observed through the harness).
4. It works with `node:test` (and therefore Bun and Deno test runners that support it), as the siblings' tests do, and also returns a plain report object for other runners.

### 10.5 Runtimes

Tests and vectors run on Node 24 (`node --test`), Bun (one process per file, UnQuery D29) and Deno (`deno test`, as ECSON does). The family has no PR workflow today; this repository adds one (`ci.yml`) that runs `verify` on the three runtimes, since runtime independence is a stated principle and only tests prove it.

## 11. Dependencies

Versions checked on the npm registry on 2026-11-30.

- `@ecson/core` 0.2.0 (was 0.1.1, D111 of `docs/decisions.md`): codec, `Rel` and the References (`$rel`) and Error (`$error`) type sets, active by default, `parse`, `parsePlain`, `stringify` (canonical mode for `META_DOC_HASH`), `stringifyPlain`, `EcsonError`, `UnknownTag`. Peer dependency of the packages that handle ECSON errors or unknown tags (the family rule from `@estype/convert`, so `instanceof` works), plus a development dependency.
- `@ecson/references` 0.1.1 was used for `Rel` (Relationships, Metadata provenance) until `@ecson/core` 0.2.0 took it in; it is deprecated.
- `@unquery/core` 0.2.0 (was 0.1.1): `Filter` model, parsers, `parseQueryString`, `assertSupported`, `createMatcher`, path parsing for field lists. It depends on `@ecson/core` ^0.2.0 directly (not as a peer); the workspace must resolve a single copy, which the release check verifies.
- `@estype/core` 0.1.2 and `@estype/convert` 0.1.2 (convert has `@ecson/core` as a peer): Schema and Views.
- JSON Schema validator (D5): `ajv` 8.20.0 with `@estype/ajv` 0.1.2 (family plugin, peer `ajv` ^8.17.0), behind the `SchemaValidator` interface of `@crud-api/schema`, which accepts another validator (for example `@cfworker/json-schema` 4.1.7, which does not generate code and so runs where `new Function` is forbidden).
- MCP (D4): `@modelcontextprotocol/server` 2.4.0, only in the binding module of `@crud-api/mcp`; it requires `zod` ^4.2.0 and Node >= 20. The tool layer has no dependency on it. `@modelcontextprotocol/client` is not used (D7).
- Structured Fields and node-semver ranges (D8): `structured-headers` 2.1.1 (ESM, pure JavaScript, no runtime-specific code) and `semver` 7.8.6, the reference implementation of the range syntax that `META_CRUD_REQUIRE` names. No runtime-native implementation is used, so results do not vary by runtime. The httpwg `structured-field-tests` suite runs in the header conformance tests (section 10.3).
- Development: TypeScript 7, `@types/node` 24, as in the siblings.

Not used: Mustache libraries (section 7.5), HTTP frameworks (principle 8).

## 12. Repository, tooling and release

Decided by family precedent:

- Same repository as the specs (`lingodata/crud`), as ECSON, ESType and UnQuery keep spec and code together: `specs/` (unchanged), `packages/*`, `conformance/`, `docs/decisions.md` (Dnn), `docs/spec-issues.md` (Snn), `docs/changelog/`, `scripts/`.
- Bun workspaces, ESM only, `engines.node >= 24`, `sideEffects: false`, `files: [dist, README.md, LICENSE]`, Apache-2.0 per package (the siblings moved to Apache-2.0 on 2026-11-30).
- A custom export condition `@crud-api/source` pointing to `src/*.ts` for tests without build (UnQuery D03).
- `tsconfig.base.json` as in UnQuery (strict, ES2024, NodeNext, `.ts` imports with `rewriteRelativeImportExtensions`, `erasableSyntaxOnly`, `noUncheckedIndexedAccess`).
- Tests with `node:test` and `node:assert/strict`, a shared harness, plus `test:bun` and `test:deno`.
- `scripts/release.ts` copied from the siblings (the same file in all three), `release.yml` identical (tag `v*` or manual dispatch, npm trusted publishing with OIDC, `verify` before `publish`, idempotent), and `link-local` extended with `CRUD_DIR`. One addition, proposed back to the shared file: a per-package deny list of versions that npm will never accept again (`@crud-api/core` `1.0.0` to `1.5.0`, `@crud-api/mongodb` `1.0.0`; section 5), checked by `plan`.
- Every package starts at `0.1.0` (D1).
- Each package exports a `conformance` declaration, for example `{ specs: { base: "0.2.0" }, operations: [...], extensions: [...] }`, and its README states it, as the siblings require.

## 13. How each spec becomes code

- **Base**: almost all in `@crud-api/core`. Delegated to providers, and verified by the kit: native storage and downgrade (`REPR_NATIVE_STORAGE`, `REPR_DOWNGRADE`), null ordering (`SORTING_NULLS`), duplicate detection (`RES_CONFLICT`), transactions (`WRITE_ATOMIC_TRANSACTIONAL`). Delegated to adapters: how Parameters and Metadata travel. Process and advice rules (`SPEC_SEMVER`, `SPEC_BASE_RANGE`, `FIELDS_CAMEL_CASE`) are not testable.
- **Async**: `@crud-api/async` (matrix, states, retention), `@crud-api/http` (202, 425, SSE, callbacks), `@crud-api/mcp` (Tasks).
- **Metadata**: `@crud-api/metadata`; HTTP mirrors in `@crud-api/http`.
- **Relationships**: `@crud-api/relationships`; storage and cardinality verified on providers by the kit.
- **Schema**: `@crud-api/schema`; data-source schema rules through provider hooks; HTTP section 7 and MCP section 6 in the adapters.
- **Views**: `@crud-api/views`; native-format execution through provider hooks.
- **HTTP**: `@crud-api/http`, plus the client-side rules in `@crud-api/http/client`.
- **MCP**: `@crud-api/mcp`.

Optional rules (`MAY`) are implemented when they cost little and are useful to test the spec: JSON Merge Patch, offset and cursor pagination, `QUERY`, SSE, nested expansion, Collection tools, schema resources. Each optional rule left out is listed in the coverage report as optional-unsupported, as UnQuery does with its geospatial rules.

Annex A maps every rule to its package and test kind.

## 14. Phases

No time estimates. Each phase ends with its vectors passing on Node, Bun and Deno and the coverage report updated.

1. **Scaffolding**: workspace, tooling, release script with the version deny list, release workflow, CI on three runtimes, conformance README with the CRUD additions, coverage generator over the eight specs, vendored httpwg suite.
2. **Core, Base semantics, and `@crud-api/memory`**: model, field lists, projection, negotiation (representations, query formats, versions with `semver`), errors, Warnings and strict policy, UnQuery parsing and validation, pagination, patch engines, ID generation, provider contract and composition (section 6.7), write policy, system-storage resolution (section 6.10, enforced from the first extension that needs it). The in-memory provider grows with the contract. Pure vectors first, then engine vectors.
3. **Provider conformance kit**: runner, `requires` matching, harness checks, self-test against `@crud-api/memory`.
4. **HTTP adapter (Base)** with `structured-headers`, HTTP vectors and the httpwg suite, and the HTTP client (`@crud-api/http/client`, D110).
5. **MCP adapter (Base)**: tool layer, binding to the SDK v2, MCP vectors.
6. **First release** (D9): `@crud-api/core`, `@crud-api/http` (with the client, D110), `@crud-api/mcp`, `@crud-api/conformance` and `@crud-api/memory`, all at `0.1.0`, with conformance declarations, READMEs (the memory README with its warning heading) and the coverage report; handover to the coordinator for publishing.
7. **Metadata**, with its HTTP and MCP mappings (ETag, `Last-Modified`, `If-Match`, `If-None-Match`, `ifMatch`).
8. **Relationships**, with `@expand` and the kit's reference round trips.
9. **Schema**: `@schema` as a system Collection, the `SchemaValidator` interface with `ajv` and `@estype/ajv`, provider schema hooks, the atomicity rules of section 6.10, HTTP section 7, MCP section 6.
10. **Views**: after Schema and Metadata, which the Views spec requires; renderer, parameters, combination, HTTP and MCP mappings.
11. **Async**: `@operations` as a system Collection, runner, HTTP section 6 (202, 425, SSE, Standard Webhooks callbacks) and MCP section 5 (Tasks handlers).

Each extension is released when its phase ends. After phase 11 the author judges whether the specs can move toward `1.0.0` (`SPEC_SEMVER`); the package versions follow section 5 (never `1.0.0` to `1.5.0` for `@crud-api/core`).

## 15. Author's decisions (2026-11-30)

- **D1** npm scope `@crud-api` (the author's): `@crud-api/core`, `@crud-api/http`, `@crud-api/mcp`, `@crud-api/client-http` (later the subpath `@crud-api/http/client`, D110 of `docs/decisions.md`), `@crud-api/conformance`, `@crud-api/metadata`, `@crud-api/relationships`, `@crud-api/schema`, `@crud-api/views`, `@crud-api/async`, `@crud-api/memory`. First version `0.1.0`. The old `@crud-api/core` 1.x will be unpublished, and its version numbers `1.0.0` to `1.5.0` can never be reused; the old `@crud-api/mongodb` `1.0.0` stays for now (section 5).
- **D2** One package per extension.
- **D3** In-memory provider published as `@crud-api/memory`, with a first-level heading in its README saying it is only for tests, examples and prototypes, without persistence.
- **D4** Own MCP tool layer with no dependencies, plus a thin binding to the official SDK v2.
- **D5** `ajv` with `@estype/ajv` behind an interface that accepts another validator.
- **D6** System storage follows the CRUD contract: system Collections served by any provider, by default the data provider, or another one configured in the server; without either, the server does not start; nothing in memory outside tests (section 6.10).
- **D7** Only the HTTP client.
- **D8** `semver` and `structured-headers` as dependencies, nothing runtime-native; the httpwg `structured-field-tests` suite in the header conformance tests.
- **D9** First release: Base, HTTP, MCP, the conformance kit and the in-memory provider; then the extensions in the order Metadata, Relationships, Schema, Views, Async.

## 16. Spec issues found while designing

Numbered S1 to S16 (the annex refers to them). On 2026-11-30 the issues that existing rules or principles already answered were written into the specs (marked **Resolved** with the rules created or changed); the others wait for the author. Open issues go to `docs/spec-issues.md` when implementation starts; until the specs answer, the implementation takes the most conservative reading and marks it in code with the rule code.

1. `HTTP_SPEC_RANGES` and `MCP_SPEC_RANGES` list Async, Metadata, Relationships and Views but not Schema, although HTTP section 7 and MCP section 6 map Schema and `http/spec.yaml` lists `schema: "^0.1.0"`; `mcp/spec.yaml` has no `extensions` member at all. **Resolved**: Schema added to `HTTP_SPEC_RANGES` and `MCP_SPEC_RANGES`, `extensions` added to `mcp/spec.yaml`.
2. Several rules require the Server to declare something (`COLLECTION_CREATE_IMPLICIT` and Schema `SCHEMA_COLLECTION_CREATE` with MUST; `WRITE_ATOMICITY_DECLARE`, `PARAM_CUSTOM_DECLARE`, Async `ASYNC_RETENTION` with SHOULD), but neither protocol defines where: HTTP has no capabilities document and the MCP extension settings carry only `specs`. **Resolved** without declarations: `COLLECTION_CREATE_IMPLICIT` and `SCHEMA_COLLECTION_CREATE` fail with `NOT_FOUND` when the Server does not create the Collection, `WRITE_ATOMICITY_DECLARE` and `PARAM_CUSTOM_DECLARE` removed, `ASYNC_RETENTION` carries `expiresAt` in each state (`HTTP_ASYNC_EXPIRES`, `MCP_ASYNC_EXPIRES`).
3. `META_UPSERTED` has no mapping in HTTP (status or header) or MCP (no `_meta` key). **Resolved**: `HTTP_UPSERTED` (`201 Created`) and the MCP key `dev.lingodata/crud.upserted`.
4. `SUB_CLONE` lets the Client send the ID of the copy, and Schema `SCHEMA_CLONE_ID` requires it for `@schema`, but `HTTP_CLONE` defines only a patch body; MCP has `newId`. **Resolved**: the `clone` patch may set `_id` (`SUB_CLONE`, `HTTP_CLONE`, `RES_CLONE`), an exception to the new `PATCH_NO_ID`; MCP keeps `newId`.
5. HTTP success status codes are normative only for `clone` (`201`) and async (`202`); `200`, `201` and `204` for the other operations appear only in examples. **Resolved**: `HTTP_SUCCESS_STATUS`.
6. `META_WARN_PREFERENCE` says the Warnings are reported "in the error data" of `STRICT_WARNINGS`, but no member name is defined (Base, HTTP or MCP). Same for the Modified Count of a failed write (`WRITE_MODIFIED_COUNT`) in MCP. The MCP part of the Modified Count is **resolved** by `MCP_ERROR_META` and the Warnings by a `warnings` member of the Problem Details object (`HTTP_STRICT_WARNINGS`, `MCP_STRICT_WARNINGS`); **resolved**.
7. Metadata `META_DOC_CONDITIONAL` accepts an expected hash or version, but HTTP (`If-Match`) and MCP (`ifMatch`) carry only the hash. **Resolved**: `META_DOC_CONDITIONAL` accepts only the expected hash.
8. `REPR_JSON` recommends accepting JSON5 input, but no media type or label identifies JSON5 in HTTP or MCP, and ECSON never auto-detects JSON5.
9. MCP does not define how Custom Parameters travel nor whether extra tool arguments are allowed, which `PARAM_CUSTOM_UNKNOWN` needs. **Resolved**: `MCP_ARGS_CUSTOM`.
10. Strict preference and a single-Resource write on a non-transactional source whose Warning is known only after writing: `META_WARN_PREFERENCE` requires failure, `WRITE_ATOMIC_STRICT` covers only several Resources. **Resolved**: `WRITE_STRICT_LATE_WARNINGS`.
11. `META_WARN_PREFERENCE_EXCEPT` with `WRITE_FAILED` in the allowed list: is the atomicity of `WRITE_ATOMIC_STRICT` still required? **Resolved**: `WRITE_ATOMIC_STRICT` no longer applies when `WRITE_FAILED` is allowed.
12. Composite keys: `ID_KEY` and `ID_SLUG` exempt them, but nothing defines which Fields form the key, whether `_id` exists in such Resources, or how `PROJECTION_ID` and `SORTING_DEFAULT` apply. **Resolved**: `ID_KEY`, `ID_COMP_KEY`, `ID_COMP_KEY_URLENCODED`, `ID_COMP_KEY_FIELDS`.
13. The order between values of different types is implementation-defined (note in Base 4.2.3, under `SORTING_FIELD_LIST`), so the same `list` can return different orders on different providers. **Resolved**: `SORTING_TYPES` and `SORTING_SAME_TYPE` (order within a type from UnQuery section 1.3.1).
14. `HTTP_DENY_UPSERT` and `HTTP_META_IF_MATCH` both use `If-Match`; for `PUT` with a hash on a missing Resource, the code (`UPSERT_DENIED` or `PRECONDITION_FAILED`) is not defined. **Resolved**: `HTTP_IF_MATCH_MISSING` (`PRECONDITION_FAILED`, per RFC 9110 section 13.1.1).
15. `FIELDS_RESERVED`: whether `_meta` is reserved on a Server that does not implement Metadata.
16. Schema `SCHEMA_SOURCE_APPLY` requires both changes or neither, with no rule for data sources whose schema changes are not transactional. **Resolved**: `SCHEMA_SOURCE_APPLY` now fails with `UNSUPPORTED` before changing either.

## Annex A. Rule to package matrix

Generated from `specs/*/sections/*.md` (323 rules). Columns: rule, requirement, package (short names: `core` is `@crud-api/core`, and so on), test kind (`pure`, `engine`, `kit` for checks against a provider, `http`, `mcp`, `client`, `n/a`), note.

| Rule | Req. | Package | Test | Note |
|---|---|---|---|---|
| `SPEC_SEMVER` (base) | MUST | specs | n/a | process rule |
| `SPEC_BASE_RANGE` (base) | MUST | specs | n/a | process rule |
| `COLLECTION_SLUG` (base) | MUST | core | engine |  |
| `COLLECTION_NOT_FOUND` (base) | MUST | core | engine |  |
| `COLLECTION_CREATE_IMPLICIT` (base) | MAY | core + provider | kit | `implicitCollections` |
| `FIELDS_CAMEL_CASE` (base) | SHOULD | core | n/a | design advice, not enforced |
| `FIELDS_NAMES` (base) | MUST | core | pure | UnQuery path syntax |
| `FIELDS_NO_PREFIXES` (base) | MUST NOT | core | engine |  |
| `FIELDS_RESERVED` (base) | MUST | core | engine |  |
| `FIELDS_EXTENSION_RESERVED` (base) | SHOULD | core | engine |  |
| `ID_KEY` (base) | MUST | core | engine |  |
| `ID_SLUG` (base) | MUST | core | pure |  |
| `ID_UUID` (base) | SHOULD | core | pure | injected clock and random |
| `ID_UUID_BASE64URL` (base) | MAY | core | pure |  |
| `ID_COMP_KEY` (base) | MUST | core + provider | engine | key paths in `CollectionInfo` |
| `ID_COMP_KEY_URLENCODED` (base) | MUST | core | pure | UnQuery `QS_VALUE_ORDER` |
| `ID_COMP_KEY_FIELDS` (base) | MUST | core | engine |  |
| `REPR_JSON` (base) | MUST | http, mcp | http | JSON5 label open (S8) |
| `REPR_ECSON` (base) | SHOULD | core, http, mcp | http |  |
| `REPR_ECSON_CUSTOM_TYPES` (base) | MAY | core | engine | `UnknownTag` downgraded |
| `REPR_PLAIN_JSON` (base) | MUST | http | http | `stringifyPlain`, `parsePlain` |
| `REPR_NO_CONVERSION` (base) | MUST NOT | core | engine |  |
| `REPR_NATIVE_STORAGE` (base) | MUST | provider | kit | `inspectNative` |
| `REPR_DOWNGRADE` (base) | MUST | provider + core | kit | warning in `prepare` |
| `REPR_NO_ENVELOPES` (base) | MUST | core, http, mcp | http |  |
| `SEARCH_QUERY_UNQUERY` (base) | SHOULD | core | engine | `@unquery/core` parsers |
| `SEARCH_QUERY_FORMATS` (base) | MAY | core + provider | engine | `queryFormats` |
| `FIELD_LIST_PATHS` (base) | MUST | core | pure |  |
| `FIELD_LIST_NO_INDEX` (base) | MUST | core | pure |  |
| `FIELD_LIST_TEXT` (base) | MUST | core, http, mcp | pure |  |
| `PROJECTION_FIELD_LIST` (base) | MUST | core | pure |  |
| `PROJECTION_INCLUDE_DEFAULT` (base) | MUST | core | pure | re-applied in memory |
| `PROJECTION_EXCLUDE` (base) | MUST | core | pure | re-applied in memory |
| `PROJECTION_HYPHEN_OMITS` (base) | MUST | core | pure |  |
| `PROJECTION_ID` (base) | MUST | core | pure |  |
| `PARAM_CUSTOM_UNKNOWN` (base) | MUST | core | engine | MCP: `MCP_ARGS_CUSTOM` |
| `META_RES_PREFERENCE` (base) | SHOULD | core | pure |  |
| `META_RES_FALLBACK` (base) | MUST | core | pure |  |
| `META_RES_TIE` (base) | MUST | core | pure |  |
| `META_PREFER_REPRESENTATION` (base) | MAY | core | engine |  |
| `META_RES_DEFAULT` (base) | MUST | core | engine |  |
| `META_PREFER_STATUS` (base) | MUST | core | engine |  |
| `META_CRUD_SPECS` (base) | MUST | core, http, mcp | pure |  |
| `META_CRUD_REQUIRE` (base) | MAY | core, http, mcp | pure |  |
| `META_CRUD_RANGE_MATCH` (base) | MUST | core | pure | `semver` (D8) |
| `META_MATCHED_COUNT` (base) | SHOULD | core | engine |  |
| `META_MODIFIED_COUNT` (base) | SHOULD | core | engine |  |
| `META_CORRELATION_ID` (base) | SHOULD | core, http, mcp | http |  |
| `RES_ERROR_DATA` (base) | MUST | core | engine |  |
| `ERROR_PROBLEM_DETAILS` (base) | SHOULD | core | pure |  |
| `ERROR_PROTOCOL_MAPPING` (base) | MUST | http, mcp | http |  |
| `ERROR_EXTENSION_CODES` (base) | MAY | core | pure | checked at registration |
| `ERROR_CUSTOM_CODES` (base) | MAY | core | pure | namespace check |
| `RES_ERROR_MORE_DATA` (base) | MAY | core | engine | e.g. `unqueryCode` |
| `META_WARN` (base) | MAY | core | engine |  |
| `META_WARN_PREFERENCE` (base) | MUST | core | pure | single strict policy |
| `META_WARN_PREFERENCE_EXCEPT` (base) | MAY | core | pure |  |
| `WARN_DATA` (base) | MAY | core | pure |  |
| `WARN_STANDARD_CODES` (base) | MUST | core | engine |  |
| `WARN_EXTENSION_CODES` (base) | MAY | core | pure | checked at registration |
| `WARN_CUSTOM_CODES` (base) | MAY | core | pure | namespace check |
| `WARN_UNKNOWN_CODES` (base) | MUST | client | client |  |
| `SUB_ID` (base) | MUST | core | engine |  |
| `RES_RESOURCES_FOUND` (base) | MUST | core | engine |  |
| `RES_MATCHING_REQUIRED` (base) | MUST | core | engine |  |
| `PARAM_PROJECTION` (base) | MAY | core | engine |  |
| `SUB_SEARCH_QUERY` (base) | MUST | core | engine |  |
| `SUB_EMPTY` (base) | MAY | core | engine |  |
| `RES_NO_RESULTS` (base) | MUST | core | engine |  |
| `PARAM_PAGINATION` (base) | MAY | core | engine |  |
| `PARAM_CUSTOM` (base) | MAY | core | engine |  |
| `PARAM_SORTING` (base) | MAY | core | engine |  |
| `SORTING_FIELD_LIST` (base) | MUST | core + provider | kit |  |
| `SORTING_NULLS` (base) | MUST | provider | kit | `sort.nullsLowest` |
| `SORTING_TYPES` (base) | MUST | core + provider | kit | comparator offered by the core |
| `SORTING_SAME_TYPE` (base) | MUST | core + provider | kit | UnQuery order within a type |
| `SORTING_DEFAULT` (base) | SHOULD | core | engine | `_id` appended |
| `PAGINATION_PAGE` (base) | SHOULD | core + provider | engine | page converted to offset |
| `PAGINATION_OFFSET` (base) | MAY | core + provider | engine | `requires: offset` |
| `PAGINATION_CURSOR` (base) | MAY | core + provider | engine | `requires: cursor` |
| `PAGINATION_EXCLUSIVE` (base) | MUST | core | pure |  |
| `PAGINATION_LIMIT_MAX` (base) | MAY | core | engine |  |
| `SUB_RESOURCES_CREATE` (base) | MUST | core | engine |  |
| `SUB_WITH_IDS` (base) | MAY | core | engine |  |
| `RES_RESOURCES_WRITTEN` (base) | MUST | core | engine |  |
| `RES_WITH_IDS` (base) | MUST | core | engine |  |
| `RES_NO_IDS` (base) | MUST | core | engine | `ids.clientIds` |
| `RES_CONFLICT` (base) | MUST | core + provider | kit |  |
| `RES_DETERMINISTIC_WRITES` (base) | SHOULD | core + provider | engine |  |
| `PARAM_PROJECTION_WRITE` (base) | MAY | core | engine |  |
| `SUB_CLONE` (base) | MUST | core | engine | ID in the patch or `newId` |
| `RES_CLONE` (base) | MUST | core | engine |  |
| `SUB_JSON_PATCH` (base) | MUST | core | pure | RFC 6902 engine |
| `SUB_MERGE_PATCH` (base) | MAY | core | pure | RFC 7396 engine |
| `PATCH_NO_ID` (base) | MUST | core | pure |  |
| `SUB_SEARCH_QUERY_WRITE` (base) | MUST | core | engine |  |
| `PARAM_EXPECT_MATCH` (base) | MAY | core | engine |  |
| `SUB_ID_REPLACE` (base) | MUST | core | engine |  |
| `SUB_RESOURCE_REPLACE` (base) | MUST | core | engine |  |
| `RES_UPSERT_PREVENTED` (base) | MUST | core | engine |  |
| `PARAM_DENY_UPSERT` (base) | MAY | core | engine |  |
| `META_UPSERTED` (base) | MUST | core | engine | `HTTP_UPSERTED`, MCP `upserted` key |
| `REPLACE_QUERY_EACH` (base) | MUST | core | engine |  |
| `SUB_NO_ID` (base) | SHOULD | core | engine |  |
| `RES_EMPTY` (base) | MUST | core | engine |  |
| `WRITE_MODIFIED_COUNT` (base) | MUST | core | engine |  |
| `WRITE_ATOMIC_STRICT` (base) | MUST | core | engine |  |
| `WRITE_STRICT_LATE_WARNINGS` (base) | MUST | core + provider | engine | undo in transaction or `UNSUPPORTED` |
| `WRITE_ATOMIC_TRANSACTIONAL` (base) | MUST | core + provider | kit | `transaction()` |
| `WRITE_PARTIAL` (base) | MAY | core | engine |  |
| `ASYNC_CLIENT_PREFER` (async) | MAY | client, http, mcp | client |  |
| `ASYNC_CLIENT_REQUIRE` (async) | MAY | client, http, mcp | client |  |
| `ASYNC_CLIENT_DEFAULT` (async) | MUST | async | pure |  |
| `ASYNC_SERVER_MATRIX` (async) | MUST | async | pure |  |
| `ASYNC_OPERATION_ID` (async) | MUST | async | engine |  |
| `ASYNC_PROTOCOL_LOOKUP` (async) | MUST | http, mcp | http |  |
| `ASYNC_POLL_PENDING` (async) | MUST | async | engine |  |
| `ASYNC_PROGRESS` (async) | MAY | async + provider | engine | `ctx.progress` |
| `ASYNC_POLL_SUCCESS` (async) | MUST | async | engine |  |
| `ASYNC_POLL_FAILURE` (async) | MUST | async | engine |  |
| `ASYNC_RETENTION` (async) | SHOULD | async | engine | `expiresAt` in each state |
| `ASYNC_CALLBACK_URL` (async) | MAY | http | http | callbacks mapped only by HTTP |
| `ASYNC_CALLBACK_ERROR_URL` (async) | MAY | http | http |  |
| `ASYNC_CALLBACK_SIGNATURE` (async) | SHOULD | http | http | Standard Webhooks |
| `ASYNC_CALLBACK_POLL_FALLBACK` (async) | MUST | async, http | http |  |
| `META_FIELD` (metadata) | MUST | metadata | engine |  |
| `META_SERVER_MANAGED` (metadata) | MUST | metadata | engine |  |
| `META_PROTOCOL_MIRROR` (metadata) | MAY | http | http |  |
| `META_DOC_VERSION` (metadata) | MUST | metadata | engine |  |
| `META_DOC_HASH` (metadata) | SHOULD | metadata | pure | CRC-32 of canonical ECSON |
| `META_DOC_CONDITIONAL` (metadata) | SHOULD | metadata | engine | hash only |
| `META_EVENT_CREATED` (metadata) | MUST | metadata | engine |  |
| `META_EVENT_UPDATED` (metadata) | MUST | metadata | engine |  |
| `META_EVENT_AUTHOR` (metadata) | SHOULD | metadata | engine |  |
| `META_EVENT_COMMENTS` (metadata) | MAY | metadata | engine |  |
| `META_STATUS` (metadata) | MAY | metadata | engine |  |
| `META_STATUS_EVENT` (metadata) | MUST | metadata | engine |  |
| `META_ANCESTOR` (metadata) | MUST | metadata | engine |  |
| `META_ORIGIN` (metadata) | MAY | metadata | engine |  |
| `REL_FIELD` (relationships) | MUST | relationships + provider | kit | round trip |
| `REL_WRITE_REFERENCE` (relationships) | MUST | relationships | engine |  |
| `REL_INTERNAL` (relationships) | MUST | relationships | engine |  |
| `REL_EXTERNAL` (relationships) | MUST | relationships | engine |  |
| `REL_EXTERNAL_NO_RESOLVE` (relationships) | MUST NOT | relationships | engine |  |
| `REL_CARDINALITY` (relationships) | MUST | relationships + provider | kit | round trip |
| `REL_VALIDATE` (relationships) | MAY | relationships | engine |  |
| `REL_EXPAND` (relationships) | MAY | relationships | engine |  |
| `REL_EXPAND_MISSING` (relationships) | MUST | relationships | engine |  |
| `REL_EXPAND_EXTERNAL` (relationships) | MUST | relationships | engine |  |
| `REL_EXPAND_NESTED` (relationships) | MAY | relationships | engine |  |
| `SCHEMA_COLLECTION` (schema) | MUST | schema | engine |  |
| `SCHEMA_LIST_ALL` (schema) | MUST | schema + provider | engine | `listCollections` |
| `SCHEMA_LIST_CACHE` (schema) | MAY | schema | n/a | optional cache |
| `SCHEMA_RESOURCE_FIELDS` (schema) | MUST | schema | engine |  |
| `SCHEMA_VALIDATION_DEFAULT` (schema) | MUST | schema | engine |  |
| `SCHEMA_NULL` (schema) | MUST | schema | engine |  |
| `SCHEMA_VERSION` (schema) | MUST | schema | engine |  |
| `SCHEMA_CREATE_ID` (schema) | MUST | schema | engine |  |
| `SCHEMA_CREATE_NULL` (schema) | MUST | schema | engine |  |
| `SCHEMA_CLONE_ID` (schema) | MUST | schema | engine |  |
| `SCHEMA_COLLECTION_MISSING` (schema) | MUST | schema | engine |  |
| `SCHEMA_COLLECTION_CREATE` (schema) | MAY | schema + provider | engine |  |
| `SCHEMA_DELETE` (schema) | MUST | schema | engine |  |
| `SCHEMA_META_SCHEMA` (schema) | MUST | schema | pure | `SchemaValidator`, default ajv (D5) |
| `SCHEMA_DIALECT` (schema) | MUST | schema | engine |  |
| `SCHEMA_ID_FIELD` (schema) | MUST | schema | engine |  |
| `SCHEMA_NO_META_FIELD` (schema) | MUST NOT | schema | engine |  |
| `SCHEMA_DERIVE` (schema) | MAY | schema + provider | engine | `deriveSchema` |
| `SCHEMA_DERIVE_EXPLICIT` (schema) | MUST NOT | schema | engine |  |
| `SCHEMA_DERIVE_NO_SCHEMA` (schema) | MUST | schema | engine |  |
| `SCHEMA_DERIVE_UNSUPPORTED` (schema) | MUST | schema | engine |  |
| `SCHEMA_VOCABULARY` (schema) | MUST | schema | engine |  |
| `SCHEMA_ESTYPE` (schema) | MAY | schema | engine |  |
| `SCHEMA_ESTYPE_VALIDATE` (schema) | MUST | schema | engine | `@estype/core` compile |
| `SCHEMA_ESTYPE_TYPE` (schema) | SHOULD | schema | n/a | advice to schema authors |
| `SCHEMA_VALUE_CONVERSION` (schema) | MUST | schema | engine | `@estype/convert` |
| `SCHEMA_VALUE_NO_ESTYPE` (schema) | MUST | schema + provider | kit |  |
| `SCHEMA_REF_COLLECTION` (schema) | MUST | schema | engine |  |
| `SCHEMA_DB_TYPE_INFER` (schema) | MUST | schema + provider | kit | `inferDbType` |
| `SCHEMA_DB_TYPE_CLIENT` (schema) | MUST | schema + provider | kit | `checkDbType` |
| `SCHEMA_SOURCE_APPLY` (schema) | MUST | schema + provider | kit | `applySchema`; `UNSUPPORTED` when not atomic (6.10) |
| `SCHEMA_SOURCE_INCOMPATIBLE` (schema) | MUST | schema + provider | kit | dry run in `prepare` |
| `SCHEMA_SOURCE_DELETE` (schema) | MUST | schema + provider | engine | `ownSchema` |
| `SCHEMA_FORCED_STRICT` (schema) | MAY | schema + provider | engine |  |
| `SCHEMA_VALIDATE_WRITES` (schema) | MUST | schema | engine |  |
| `SCHEMA_NO_READ_VALIDATION` (schema) | MUST NOT | schema | engine |  |
| `SCHEMA_STRICT` (schema) | MUST | schema | engine |  |
| `SCHEMA_LENIENT` (schema) | MUST | schema | engine |  |
| `SCHEMA_VIOLATION_DETAILS` (schema) | SHOULD | schema | engine |  |
| `SCHEMA_NO_REVALIDATION` (schema) | MUST NOT | schema | engine |  |
| `SCHEMA_NOT_FOUND_TARGET` (schema) | MUST | schema | engine |  |
| `VIEW_COLLECTION` (views) | MUST | views | engine |  |
| `VIEW_SLUG` (views) | MUST | views | engine |  |
| `VIEW_ID_CONFLICT` (views) | MUST | views | engine |  |
| `VIEW_READ` (views) | MUST | views | engine |  |
| `VIEW_WRITE_UNSUPPORTED` (views) | MUST | views | engine |  |
| `VIEW_RESOURCE_FIELDS` (views) | MUST | views | engine |  |
| `VIEW_QUERY` (views) | MUST | views + provider | engine | native formats via `views.runNative` |
| `VIEW_QUERY_FORMAT` (views) | MUST | views | engine |  |
| `VIEW_SORT_FIELDS` (views) | MUST | views | engine |  |
| `VIEW_PARAMS` (views) | MUST | views | engine |  |
| `VIEW_SCHEMA` (views) | MAY | views | engine |  |
| `VIEW_DEFINITION_VALIDATE` (views) | MUST | views | engine |  |
| `VIEW_TEMPLATE` (views) | MUST | views | pure | own Mustache renderer |
| `VIEW_TEMPLATE_ENCODING` (views) | MUST | views | pure |  |
| `VIEW_TEMPLATE_OBJECT` (views) | MUST | views | pure |  |
| `SUB_VIEW` (views) | MUST | views | engine |  |
| `SUB_SEARCH_QUERY_COMBO` (views) | MAY | views | engine |  |
| `RES_VIEW_NOT_FOUND` (views) | MUST | views | engine |  |
| `VIEW_PARAMS_VALIDATE` (views) | MUST | views | engine |  |
| `VIEW_PARAMS_CONVERT` (views) | MUST | views | engine |  |
| `VIEW_COMBO_QUERY` (views) | MAY | views | engine |  |
| `VIEW_COMBO_FIELDS` (views) | MUST | views | engine |  |
| `VIEW_COMBO_SORT` (views) | MUST | views | engine |  |
| `VIEW_COMBO_UNSUPPORTED` (views) | MUST | views + provider | engine |  |
| `VIEW_AGGREGATED` (views) | MAY | views | engine |  |
| `HTTP_SPEC_RANGES` (http) | MUST | http | n/a |  |
| `HTTP_EXTENSION_SECTIONS` (http) | MUST | http | http |  |
| `HTTP_ENDPOINTS` (http) | MUST | http | http |  |
| `HTTP_PATH_ID_ENCODING` (http) | MUST | http | http |  |
| `HTTP_PATH_VIEW_PRECEDENCE` (http) | MUST | http | http |  |
| `HTTP_PATH_RESERVED` (http) | MUST | http | http |  |
| `HTTP_QUERY_METHOD` (http) | MAY | http | http |  |
| `HTTP_BYQUERY_FILTER_REQUIRED` (http) | MUST | http | http |  |
| `HTTP_CLONE` (http) | MUST | http | http | copy ID in the patch |
| `HTTP_VIEWS_ENDPOINTS` (http) | MUST | http | http |  |
| `HTTP_VIEW_DESCRIBEDBY` (http) | SHOULD | http | http |  |
| `HTTP_VIEW_SCHEMA_RAW` (http) | MUST | http | http |  |
| `HTTP_SUCCESS_STATUS` (http) | MUST | http | http |  |
| `HTTP_UPSERTED` (http) | MUST | http | http |  |
| `HTTP_CONTROL_PARAMS` (http) | MUST | http | http |  |
| `HTTP_PARAM_VALUES` (http) | MUST | http | http |  |
| `HTTP_CUSTOM_PARAMS` (http) | MUST | http | http |  |
| `HTTP_UNKNOWN_CONTROL` (http) | MUST | http | http |  |
| `HTTP_VIEW_PARAMS` (http) | MUST | http | http |  |
| `HTTP_VIEW_PARAM_VALUES` (http) | MUST | http | http |  |
| `HTTP_CONDITIONS_BY_ID` (http) | MUST | http | http |  |
| `HTTP_ACCEPT` (http) | SHOULD | http, client | http |  |
| `HTTP_PLAIN_JSON` (http) | MUST | http | http |  |
| `HTTP_CONTENT_TYPE` (http) | MUST | http | http |  |
| `HTTP_ACCEPT_QUERY` (http) | SHOULD | http | http |  |
| `HTTP_PREFER` (http) | MUST | http | pure | `parsePrefer` |
| `HTTP_PREFER_ALLOW` (http) | MUST | http | http |  |
| `HTTP_PREFERENCE_APPLIED` (http) | SHOULD | http | http |  |
| `HTTP_ACCEPT_WEIGHT` (http) | MUST | http | pure | `parseAccept` |
| `HTTP_ACCEPT_ECSON_DEFAULT` (http) | MUST | http | http |  |
| `HTTP_ACCEPT_PLAIN_JSON` (http) | MUST | http | http |  |
| `HTTP_VARY_ACCEPT` (http) | SHOULD | http | http |  |
| `HTTP_CRUD_SPECS` (http) | MUST | http | http |  |
| `HTTP_CRUD_REQUIRE` (http) | MAY | http | http |  |
| `HTTP_COUNTS` (http) | SHOULD | http | http |  |
| `HTTP_PAGINATION_LINKS` (http) | SHOULD | http | http |  |
| `HTTP_LOCATION` (http) | MUST | http | http |  |
| `HTTP_META_ETAG` (http) | SHOULD | http | http |  |
| `HTTP_META_IF_MATCH` (http) | SHOULD | http | http |  |
| `HTTP_IF_MATCH_MISSING` (http) | MUST | http | http |  |
| `HTTP_META_IF_NONE_MATCH` (http) | MAY | http | http |  |
| `HTTP_CORRELATION_ID` (http) | SHOULD | http | http |  |
| `HTTP_TRACEPARENT` (http) | SHOULD | http | http |  |
| `HTTP_WARNING` (http) | MUST | http | pure | `structured-headers`, httpwg suite (D8) |
| `HTTP_WARNING_DATA` (http) | MUST | http | pure |  |
| `HTTP_EXPECT_MATCH` (http) | MUST | http | http |  |
| `HTTP_DENY_UPSERT` (http) | MUST | http | http |  |
| `HTTP_ERROR_STATUS` (http) | MUST | http | http |  |
| `HTTP_ERROR_BODY` (http) | SHOULD | http | http |  |
| `HTTP_STRICT_WARNINGS` (http) | MUST | http | http |  |
| `HTTP_ASYNC_PREFER` (http) | MUST | http | http |  |
| `HTTP_ASYNC_EXPECT` (http) | MUST | http | http |  |
| `HTTP_ASYNC_417` (http) | MUST | http | http |  |
| `HTTP_ASYNC_202` (http) | MUST | http | http |  |
| `HTTP_ASYNC_OPERATIONS_PATH` (http) | SHOULD | http | http |  |
| `HTTP_ASYNC_POLL_425` (http) | MUST | http | http |  |
| `HTTP_ASYNC_POLL_DONE` (http) | MUST | http | http |  |
| `HTTP_ASYNC_EXPIRES` (http) | MUST | http | http |  |
| `HTTP_ASYNC_SSE` (http) | MAY | http | http |  |
| `HTTP_ASYNC_CALLBACK_HEADERS` (http) | MAY | http | http |  |
| `HTTP_ASYNC_STANDARD_WEBHOOKS` (http) | MUST | http | http | Ed25519 via Web Crypto |
| `HTTP_ASYNC_CALLBACK_PAYLOAD` (http) | MUST | http | http |  |
| `HTTP_ASYNC_CALLBACK_LARGE` (http) | MAY | http | http |  |
| `HTTP_ASYNC_CALLBACK_RETRIES` (http) | SHOULD | http | http |  |
| `HTTP_SCHEMA_ENDPOINTS` (http) | MUST | http | http |  |
| `HTTP_SCHEMA_ALIAS` (http) | MUST | http | http |  |
| `HTTP_SCHEMA_DERIVE` (http) | MUST | http | http |  |
| `HTTP_SCHEMA_DESCRIBEDBY` (http) | SHOULD | http | http |  |
| `HTTP_SCHEMA_RAW` (http) | MUST | http | http |  |
| `HTTP_SCHEMA_STATUS` (http) | MUST | http | http |  |
| `HTTP_SCHEMA_PROBLEM_ERRORS` (http) | SHOULD | http | http |  |
| `HTTP_SCHEMA_WARNING_PARAMS` (http) | SHOULD | http | http |  |
| `MCP_VERSION` (mcp) | MUST | mcp | mcp | SDK v2 binding (D4) |
| `MCP_EXTENSION_ID` (mcp) | MUST | mcp | mcp |  |
| `MCP_SPEC_RANGES` (mcp) | MUST | mcp | n/a |  |
| `MCP_TOOLS` (mcp) | MUST | mcp | mcp |  |
| `MCP_TOOL_ANNOTATIONS` (mcp) | SHOULD | mcp | mcp |  |
| `MCP_COLLECTION_TOOLS` (mcp) | MAY | mcp | mcp |  |
| `MCP_ARGS_FORMATS` (mcp) | MUST | mcp | mcp |  |
| `MCP_ARGS_ECSON` (mcp) | MUST | mcp | mcp |  |
| `MCP_ARGS_CUSTOM` (mcp) | MUST | mcp | mcp |  |
| `MCP_ARGS_PRECONDITIONS` (mcp) | MUST | mcp | mcp |  |
| `MCP_RESULT_STRUCTURED` (mcp) | MUST | mcp | mcp |  |
| `MCP_VIEWS_COLLECTION` (mcp) | MUST | mcp | mcp |  |
| `MCP_VIEWS_TOOLS` (mcp) | MAY | mcp | mcp |  |
| `MCP_VIEW_TOOLS` (mcp) | MAY | mcp | mcp |  |
| `MCP_META_KEYS` (mcp) | MUST | mcp | mcp |  |
| `MCP_META_TRACEPARENT` (mcp) | SHOULD | mcp | mcp |  |
| `MCP_ERROR_TOOL_RESULT` (mcp) | MUST | mcp | mcp |  |
| `MCP_ERROR_META` (mcp) | MUST | mcp | mcp |  |
| `MCP_STRICT_WARNINGS` (mcp) | MUST | mcp | mcp |  |
| `MCP_ERROR_PROTOCOL` (mcp) | MUST | mcp | mcp |  |
| `MCP_ASYNC_TASKS` (mcp) | MUST | mcp, client | mcp | Tasks not built into the SDK |
| `MCP_ASYNC_NEGOTIATION` (mcp) | MUST | mcp | mcp |  |
| `MCP_ASYNC_CREATE_TASK` (mcp) | MUST | mcp | mcp |  |
| `MCP_ASYNC_RESULT` (mcp) | MUST | mcp | mcp |  |
| `MCP_ASYNC_EXPIRES` (mcp) | MUST | mcp | mcp |  |
| `MCP_ASYNC_PROGRESS` (mcp) | MAY | mcp | mcp |  |
| `MCP_SCHEMA_COLLECTION` (mcp) | MUST | mcp | mcp |  |
| `MCP_SCHEMA_TOOLS` (mcp) | MAY | mcp | mcp |  |
| `MCP_SCHEMA_CLONE` (mcp) | MUST | mcp | mcp |  |
| `MCP_SCHEMA_DERIVE` (mcp) | MUST | mcp | mcp |  |
| `MCP_SCHEMA_META` (mcp) | SHOULD | mcp | mcp |  |
| `MCP_SCHEMA_RESOURCES` (mcp) | MAY | mcp | mcp |  |
| `MCP_SCHEMA_INPUT` (mcp) | SHOULD | mcp | mcp |  |
| `MCP_SCHEMA_OUTPUT` (mcp) | MAY | mcp | mcp |  |
| `MCP_SCHEMA_ERRORS` (mcp) | SHOULD | mcp | mcp |  |
