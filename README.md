# CRUD API

Specifications of the **CRUD API**, part of the **LingoData** family of open specifications for data interoperability: a single protocol to create, read, update and delete data in any source, over HTTP and MCP, using [ECSON](https://github.com/lingodata/ecson) for values, [UnQuery](https://github.com/lingodata/unquery) for filters and [ESType](https://github.com/lingodata/estype) for types in schemas.

Site: https://lingodata.3gr.am

## Specs

Each spec lives in `specs/<name>/` (Markdown + YAML, one file per section in `sections/`, metadata in `spec.yaml`). It is the source of truth; the site is generated from here.

- `base/`: CRUD API Base, the data model, the operations and the general rules.
- Extensions:
  - `async/`: asynchronous operations.
  - `metadata/`: metadata of Collections and Resources.
  - `relationships/`: relationships between Resources.
  - `schema/`: Collection schemas (JSON Schema with the ESType vocabulary).
  - `views/`: Views, stored queries with parameters.
- Protocols:
  - `http/`: the CRUD API over HTTP.
  - `mcp/`: the CRUD API over the Model Context Protocol.

Rule format: ` ```yaml rule ` blocks with `code`, `requirement` (RFC 2119 and RFC 8174 keywords) and `text`.

## Reference implementation

TypeScript packages in `packages/` (Bun workspaces, ESM, Node 24, Bun and Deno), published under the npm scope `@crud-api`:

- `@crud-api/core`: data model, `createCrudServer` engine, provider contract, negotiation, field lists, projection, sorting, pagination, JSON Patch and JSON Merge Patch, Resource IDs, errors, Warnings and the strict policy.
- `@crud-api/memory`: in-memory provider, only for tests, examples and prototypes (no persistence), with simulations of a Data source's own schema and of a native query language (the `pipeline` format, for Views).
- `@crud-api/mongodb`: the MongoDB provider (MongoDB 8, official driver): native BSON storage, exact sorting and filters through `@unquery/mongodb` or an explicit `UNSUPPORTED`, transactions on replica sets, own schemas as `$jsonSchema` validators and Views as aggregation pipelines (`application/vnd.mongodb.pipeline+json`); its tests and the HTTP notebooks run against a server given in `CRUD_MONGODB_URL` (`bun run notebooks:mongodb`).
- `@crud-api/postgres`: the PostgreSQL provider (PostgreSQL 18, `pg`): each Collection a table of one schema, each Field a real typed column, exact values or an explicit `UNSUPPORTED`, SQL `NULL` read as `null`, exact sorting and filters through `@unquery/postgres`, transactions, own schemas changed with DDL and Views as native SQL (`application/sql`) under the database role's GRANTs; its tests and the HTTP notebooks run against a server given in `CRUD_POSTGRES_URL` (`scripts/test-db.sh postgres up`, `bun run notebooks:postgres`).
- `@crud-api/metadata`: the Metadata extension: `_meta` with version, content hash, events, status and provenance, managed by the Server, and conditional writes on the expected hash.
- `@crud-api/relationships`: the Relationships extension: `$rel` references stored as references without `data`, checks of the internal references a write introduces, and the Expand Parameter (nested, with depth and size limits).
- `@crud-api/schema`: the Schema extension: a JSON Schema per Collection as the Resources of `@schema` (every Collection listed, with or without a schema), validation of written Resources (strict or lenient, JSON Schema `basic` output units), conversion of `estype` and `dbType` values, the CRUD Schema and ESType vocabularies, derivation and Data sources with their own schema.
- `@crud-api/views`: the Views extension: named, parameterized queries per Collection as the Resources of `<collection>/@views`, executed with `listByView` and combined with the Client's Search Query, Projection and Sorting; Mustache templates whose values are encoded for UnQuery JSON and UnQuery SQL or bound by the Data source for native formats, configuration Views, and aggregated results.
- `@crud-api/async`: the Asynchronous operations extension: operations accepted at once with an Operation ID and run in the background (an in-process runner with the host's `waitUntil`, or a runner of your own), their states (progress, then the exact synchronous result or error) kept as Resources of the system Collection `@operations` until they expire, lookups through the host's authorization and an optional owner.
- `@crud-api/conformance`: conformance kit: the host value description language, the vector comparisons, the engine case and sequence runners and the bundled Base, Metadata, Relationships, Schema, Views and Async vectors, for provider and adapter conformance tests.
- `@crud-api/http`: the HTTP Protocol, both sides (with the Metadata mappings: `ETag`, `Last-Modified`, `If-Match`, `If-None-Match`; `@expand` of Relationships; and the Schema mappings: `/@schema`, `@derive`, `application/schema+json`, the `describedby` link, 422 for strict schemas; and the Views mappings: Views on `/:collection/:view`, View parameters in the query string, `/:collection/@views`, the client's `listByView`; and the Async mappings: `Prefer: respond-async`, `Expect: 202-accepted`, `202` with `Operation-ID`, `/@operations/:id` with `425`, `Expires` and Server-Sent Events, callbacks signed with Standard Webhooks, the client's `async`, `operation`, `wait` and `watch`): a standard `fetch` handler over a `CrudServer`, the HTTP client (`@crud-api/http/client`, one method per Base operation, built on `fetch`, without the Server modules), the header codecs they share (`@crud-api/http/headers`) and the webhook signatures (`@crud-api/http/webhooks`).
- `@crud-api/mcp`: MCP Protocol adapter (with the Metadata `ifMatch` argument, the Relationships `expand` argument and the Schema mappings: `derive`, the `crud.schema.*` tools, schema-typed Collection tools and the schema MCP resources; and the Views mappings: `crud.listByView`, the `crud.views.*` tools and a tool per View; and the Async mapping: MCP Tasks, `tasks/get`, `tasks/cancel`, `tasks/update`, `-32021`): tool definitions and calls, a JSON-RPC dispatcher and a binding to the official MCP TypeScript SDK (`@crud-api/mcp/sdk`).

Conformance vectors in the family's common format live in `conformance/` ([coverage report](conformance/COVERAGE.md)). The HTTP vectors are also generated as [httpyac](https://httpyac.github.io) notebooks in `conformance/http/`, a black-box suite that tests any running CRUD API Server over the network and documents every endpoint and scenario (shipped in `@crud-api/conformance` with the `crud-api-conformance` bin; [conformance/README.md section 10](conformance/README.md#10-http-notebooks-black-box)). The suite writes and deletes data, so run it only against a test Server; each run leaves empty Collections named `crud-conformance-test-<run>-...`, or reuses one fixed Collection given with `collection=<slug>`:

```sh
cd conformance/http
npx httpyac@6 send "*.http" --all --var baseUrl=http://localhost:3000 --var confirmWrites=true
# or, with the package installed (npm install -D @crud-api/conformance httpyac):
npx crud-api-conformance http://localhost:3000 --confirm-writes
```

Building a new provider (PostgreSQL, Notion...): [`docs/building-a-provider.md`](docs/building-a-provider.md), with `scripts/test-db.sh` to start its Data source in Docker. Decisions: [`docs/decisions.md`](docs/decisions.md); problems found in the specs: [`docs/spec-issues.md`](docs/spec-issues.md). Design: [`docs/superpowers/specs/2026-11-30-crud-reference-implementation-design.md`](docs/superpowers/specs/2026-11-30-crud-reference-implementation-design.md).

```sh
bun install
bun run build && bun run typecheck
bun run test:node && bun run test:bun && bun run test:deno
bun run conformance && bun run vectors:check && bun run coverage:check
bun run notebooks:check && bun run notebooks:run
```

## License

Apache 2.0. Copyright 2026 Gustavo Gondim. See [LICENSE](LICENSE).
