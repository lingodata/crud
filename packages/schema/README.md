# @crud-api/schema

The [Schema extension](https://lingodata.3gr.am/crud/schema/schema/) (`schema 0.4.0`) of the CRUD API reference implementation: a JSON Schema 2020-12 per Collection, kept as the Resources of the reserved Collection `@schema` and managed with the Base operations, the validation and conversion of every Resource written to a Collection with a registered schema, the CRUD Schema vocabulary (`refCollection`, `dbType`) and the [ESType](https://github.com/lingodata/estype) vocabulary (`estype`), and the provider hooks of Data sources that enforce a schema of their own.

ESM only, requires Node 24 or later (also runs on Bun and Deno). Apache-2.0.

## Usage

```ts
import { createCrudServer } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";

const provider = createMemoryProvider({ collections: { customers: {} } });
const server = createCrudServer({ provider, extensions: [schema(), metadata()] });

await server.execute({
  operation: "create",
  collection: "@schema",
  resources: {
    _id: "customers",
    validation: "strict",
    schema: {
      type: "object",
      properties: {
        _id: { type: "string" },
        name: { type: "string" },
        since: { type: "string", estype: "date" },
      },
      required: ["name"],
    },
  },
});

// A plain JSON body: "since" is validated as received, then stored as a Date.
await server.execute({
  operation: "create",
  collection: "customers",
  resources: { _id: "c1", name: "Ana", since: "2026-12-04T12:00:00Z" },
  meta: { input: "json" },
});

// Fails with INVALID_INPUT, rule SCHEMA_STRICT, writing nothing:
// error.data = { errors: [{ instanceLocation: "", keywordLocation: "/required", error: "must have required property 'name'" }], id: "c2" }
await server.execute({ operation: "create", collection: "customers", resources: { _id: "c2", age: 3 } });

// Every Collection of the API, with or without a schema (SCHEMA_LIST_ALL).
await server.execute({ operation: "list", collection: "@schema", params: { fields: "_id" } });
```

The Schema extension requires Metadata (`_meta.version` is the version of a schema, SCHEMA_VERSION), a system storage (design 6.10: by default the data provider, when it declares `systemCollections`; otherwise `createCrudServer({ system })`) and a data provider with `listCollections`; `createCrudServer` refuses to start without them. `schema()` must come before `relationships()` and `metadata()` in `extensions`: it converts values (references among them) before Relationships drops their `data`, and Metadata hashes the converted stored form; the other order fails when the server is built (`Extension.before`).

Over HTTP, `@crud-api/http` maps `/@schema`, the alias `/:collection/@schema`, `@derive`, `Accept: application/schema+json` (the compiled schema alone), the `describedby` link and the 422 of a strict schema (HTTP section 7, D151). Over MCP, `@crud-api/mcp` adds the `derive` argument, the `crud.schema.*` tools, Collection tools typed with the compiled schema, `_meta["dev.lingodata/crud.schema"]` and the MCP resources `lingodata-crud://schema/{collection}` (MCP section 6, D152). Both turn these on when `schema` is among the Server's specifications.

## API

- `schema(options?)`: the extension, for `createCrudServer({ extensions })`. One instance serves one Server. Its `validator` member is the `SchemaValidator` in use.
  - `validator` (default `ajvValidator()`): the JSON Schema validator (D143).
  - `forceStrict` (default `false`): every schema is stored with `validation: strict`, with the Warning `VALIDATION_FORCED` when the Client sent `lenient` (SCHEMA_FORCED_STRICT).
  - Other members or types are a `TypeError`.
- `ajvValidator(options?)`: the default validator, [Ajv](https://ajv.js.org/) 2020 with [`@estype/ajv`](https://github.com/lingodata/estype) and the keywords of the CRUD Schema vocabulary; properties are checked as own properties, so `required: ["__proto__"]` holds.
  - `regExp` (default `defaultRegExp`, ECMAScript's `RegExp`): the regular expression engine, `(pattern, flags) => { test(text) }`, given to Ajv as `code.regExp`; see [Regular expressions](#regular-expressions).
- `vocabularyMetaSchema`: the meta-schema of the CRUD Schema vocabulary (`refCollection` a Collection Slug, `dbType` a non-empty string); `VOCABULARY_URI` (`https://lingodata.dev/crud/schema/vocab/0.1`) and `META_SCHEMA_URI` (`https://lingodata.dev/crud/schema/meta/0.1`), both provisional as the specification says; `SUPPORTED_DIALECTS`: JSON Schema 2020-12 and the ESType dialect.
- `checkSchemaDefinition(schema, validator, rule?)` (D157): the checks of a written schema without the `_id` and `_meta` steps (dialect, meta-schema, ESType compile, `refCollection` placement, validator compile), for schemas held in other Fields; the `INVALID_INPUT` failures carry `rule` (default SCHEMA_META_SCHEMA, with SCHEMA_REF_COLLECTION for the placement), the dialect failure stays `NEGOTIATION`, rule SCHEMA_DIALECT. `@crud-api/views` checks the `params` and `schema` of a View with it (rule VIEW_DEFINITION_VALIDATE).
- `checkValue(schema, value, { validator, codec, input, convertDbType? })` (D157): validates and converts one value as a write would (validation units, `refCollection`, `estype` and `dbType` conversion) without the strict or lenient policy, and returns `{ units, value }`, `value` converted when there is no unit; check the schema with `checkSchemaDefinition` first, since a schema it cannot compile throws. `@crud-api/views` validates and converts View parameters with it.
- `resolveCollation(schema, path)` (D270, SCHEMA_COLLATION_RESOLVE): the collation of the Field at `path` (string segments; an index selects `items`): the deepest property on the path that declares one, else the root's, else `undefined` (`exact`). `declaresCollation(schema)` tells whether a schema declares any; `checkCollations(schema, provider, collection)` throws `UNSUPPORTED`, rule SCHEMA_COLLATION_SOURCE, `data.field` (absent at the root) and `data.collation`, for the first declared collation the provider does not accept (`provider.acceptsCollation`).
- `SCHEMA_VERSION`: `"0.4.0"` (the version of the specification); `conformance`: see below.

It declares the reserved Collection `@schema`, the error code `SCHEMA_INCOMPATIBLE`, the Warning codes `SCHEMA_VIOLATION` and `VALIDATION_FORCED`, and two Parameters: `derive` (`create`, `replaceById`, `replaceByQuery`; a boolean; sent with another Collection than `@schema`, `false` included, it is `INVALID_INPUT`, SCHEMA_DERIVE_COLLECTION) and `compiled` (`get`, `list`; `true`, set by the Protocols to get the compiled schemas as the annotation `compiled`). It uses the hook points of `@crud-api/core` 0.5.0 (D138) and `jsonTree` of `@crud-api/core` 0.6.0: a reserved provider for `@schema`, `attach`, placeholders, owned values, Parameters scoped to a Collection, result annotations and `meta.input`.

### The validator interface

```ts
interface OutputUnit {
  readonly instanceLocation: string;
  readonly keywordLocation: string;
  readonly error: string;
}

interface SchemaValidator {
  /** SCHEMA_META_SCHEMA: the units of a written schema against the dialect and both vocabularies; [] when valid. */
  checkSchema(schema: unknown): OutputUnit[];
  /** A validation function for a schema already compiled by ESType; units of the `basic` output format, [] when valid. Throws for a schema it cannot compile. */
  compile(compiled: unknown): (instance: unknown) => OutputUnit[];
  /** The regular expression engine, also used by the extension for `patternProperties`; default `defaultRegExp`. */
  readonly regExp?: (pattern: string, flags: string) => { test(text: string): boolean };
}
```

Any JSON Schema 2020-12 validator that reports `basic` output units can be plugged in (design 7.4, D5). `checkSchema` must apply JSON Schema 2020-12, the ESType vocabulary meta-schema and `vocabularyMetaSchema` to every subschema; `compile` receives the schema compiled by `@estype/core`, where `refCollection` must check that a plain collection object (or each one of an array) names that Collection. `compile` throws for a schema it cannot compile; a written schema is compiled when it is written, so such a schema is refused then (`INVALID_INPUT`, SCHEMA_META_SCHEMA, `data.reason`), and a registered one that still cannot be compiled (stored by an older version, seeded) fails each write on its Collection with `INTERNAL`, rule SCHEMA_VALIDATE_WRITES. `ajvValidator()` does both, removes duplicate units and keeps 64 compiled functions, the oldest removed first.

### Regular expressions

The keywords `pattern` and `patternProperties` come from the schemas Clients write, and run against every written Resource. ECMAScript's `RegExp` backtracks: a pattern such as `^(a+)+$` takes seconds on a value of 30 characters, and blocks the Server meanwhile. A Server that lets untrusted Clients write schemas should plug a linear engine, for example [`re2`](https://www.npmjs.com/package/re2) on Node (this package depends on none):

```ts
import RE2 from "re2";
import { metadata } from "@crud-api/metadata";
import { ajvValidator, schema } from "@crud-api/schema";

const extensions = [schema({ validator: ajvValidator({ regExp: (pattern, flags) => new RE2(pattern, flags) }) }), metadata()];
```

The engine receives the flag `u`; a pattern it refuses makes the schema fail when it is written. The extension matches `patternProperties` (owned values, conversion) with the `regExp` of the validator, each pattern compiled once per operation; a custom validator without `regExp` gets ECMAScript's.

### Recursive schemas

A schema whose recursion branches, such as `"allOf": [{ "$ref": "#/$defs/node" }, { "$ref": "#/$defs/node" }]` inside the node it refers to, makes each level of a Resource double the validator's work: with Ajv, a Resource 26 levels deep takes seconds. The extension refuses such a schema when it is written, with `INVALID_INPUT`, rule SCHEMA_RECURSION_BRANCHING, and `data: { reason, location }` (`reason` is `branching`, `epsilon-cycle` for references that loop without descending, or `too-complex` for a schema too large to check), and a stored one fails the writes it would validate with `INTERNAL` (D326). Recursion along one path, such as a tree or any JSON value, is accepted. The same check applies to the `params` and `schema` of a View.

## Behaviour

Decisions D138 to D154 of `docs/decisions.md` record each reading, and S59 to S71 of `docs/spec-issues.md` the gaps of the specification; in short:

- **`@schema`** (SCHEMA_COLLECTION, SCHEMA_LIST_ALL, SCHEMA_NULL): one Resource per Collection of the data provider (each Slug of `listCollections`), plus every stored schema. A Collection without a registered schema reads as `{ "_id": "<slug>", "schema": null }` and nothing is stored for it. Every Base operation applies: filters (UnQuery, every operator of the evaluator but `regex`, which is `UNSUPPORTED` since ECMAScript's `RegExp` backtracks in the Server's process, D324), sorting, offset pages and counts; no cursor pages and no native query formats. `@schema` never lists itself, and a stored schema whose Collection was dropped outside the API is still listed.
- **Schema Resources** (SCHEMA_RESOURCE_FIELDS, SCHEMA_VALIDATION_DEFAULT, SCHEMA_CREATE_ID, SCHEMA_CLONE_ID): `_id` (the Slug, always sent by the Client, also as `newId` of a `clone`), `validation` (`strict` or `lenient`, `lenient` by default), `schema` (an object; `null` is never written, delete the schema instead) and `_meta`. The schema is stored and returned exactly as sent, `$schema`, `$id`, `$ref` and `$defs` included, whether it came as plain JSON or as ECSON (S70).
- **Written schemas** (SCHEMA_DIALECT, SCHEMA_META_SCHEMA, SCHEMA_ID_FIELD, SCHEMA_NO_META_FIELD, SCHEMA_REF_COLLECTION): every `$schema` must be JSON Schema 2020-12 or the ESType dialect (otherwise `NEGOTIATION`, with `data.supported`); the schema must conform to the meta-schemas (`INVALID_INPUT` with `data.errors`) and compile with ESType (`data.estypeCode`, `data.path`) and then with the validator (`data.reason`: an unresolvable `$ref`, an invalid `pattern`, a `$ref` cycle, an `$id` clash); `refCollection` only with `estype: "rel"`; the top-level `properties._id` must have `type` (so a boolean schema is refused, S59, S60); `_meta` must not be described.
- **Writes on `@schema`** (SCHEMA_CREATE_NULL, SCHEMA_COLLECTION_MISSING, SCHEMA_COLLECTION_CREATE, SCHEMA_DELETE, SCHEMA_VERSION, SCHEMA_NO_REVALIDATION): `create` over a Collection without a schema is accepted, over a registered one it is `CONFLICT`; `replace` and `patch` of a Collection without a schema write its first version. A schema for a Collection that does not exist is `NOT_FOUND`, target `collection`, unless the data provider creates Collections implicitly, in which case the Collection is created with the schema. Deleting a schema never touches the Collection or its Resources. Changing a schema validates and changes no existing Resource.
- **Derivation** (SCHEMA_DERIVE): `derive: true` on `create` or `replace` asks the data provider for the schema (`provider.schema.deriveSchema`); the request must not carry `schema`; a provider that cannot derive is `UNSUPPORTED`. Without `derive` the schema is stored as sent.
- **Validation of Resources** (SCHEMA_VALIDATE_WRITES, SCHEMA_ESTYPE_VALIDATE, SCHEMA_STRICT, SCHEMA_LENIENT, SCHEMA_VIOLATION_DETAILS): every Resource that `create`, `clone`, `patch` and `replace` produce on a Collection with a registered schema is validated without `_meta`, as received (its plain JSON form for a plain JSON body, its ECSON form otherwise), against the schema compiled by ESType. Violations are `basic` output units whose `keywordLocation` refers to the compiled schema. `strict`: `INVALID_INPUT`, rule SCHEMA_STRICT, `data: { errors, id }`, nothing written, for the whole operation. `lenient`: written, with one `SCHEMA_VIOLATION` Warning per unit (`instance`, `keyword`, `id`; S67), which the strict preference of the Client turns into `STRICT_WARNINGS`. Reads never validate.
- **Conversion** (SCHEMA_VALUE_CONVERSION, SCHEMA_VALUE_NO_ESTYPE, SCHEMA_REF_COLLECTION): a value under `estype` is converted to its host value from either form (`"2026-12-04T12:00:00Z"` or `{ "$date": ... }` to a `Date`, a collection object to a `Rel`), so a plain JSON body may carry ECSON forms in those Fields only; a value under `dbType` alone is converted by the data provider (`provider.schema.convertValue`). A value that cannot be converted is a violation at `.../estype` or `.../dbType` (S66); a lenient write stores it as received (S64). The conversion is one pass over the Resource, whatever the number of values that fail. Every reference is checked against `refCollection` in its plain form, whatever form it was sent in (S65). Without either keyword, nothing is converted.
- **Text collation** (SCHEMA_COLLATION, SCHEMA_COLLATION_RESOLVE, SCHEMA_COLLATION_SOURCE, SCHEMA_COLLATION_DERIVE; D270): `collation` at the root of a schema is the default collation of the Collection's Fields, on a Field its own; the value is a UnQuery named collation (`exact`, `case-insensitive`, `case-accent-insensitive`) or a native name of the Data source (`postgres:<name>`, `mongodb:<locale>[/<strength>]`). Every schema write checks each declared collation against the data provider (`acceptsCollation`; without it only `exact`) and fails with `UNSUPPORTED` before anything changes. The extension answers the core's `collation` hook from the registered schema, so the Search Query conditions that name no collation and the Sorting Parameter follow the Field's collation; a Collection without a registered schema, or one that declares none, compares as `exact`. A derived schema carries the collation the Data source reports.
- **Annotations**: `get` and `list` of a Collection with a registered schema annotate `meta.annotations.schema = { collection, version }`, which HTTP turns into a `describedby` link and MCP into `_meta`; `listByView` does not, since the schema of a Collection does not describe the items of its Views (VIEW_SCHEMA).

## System storage and atomicity

Registered schemas are Resources of the Collection `@schema` of the system storage (design 6.10). The data provider is the system storage by default; `createCrudServer({ provider, system })` puts it on another provider.

- **Same provider with transactions** (the normal case): a write on `@schema` runs in one transaction of that provider: the creation of a missing Collection, the change of a Data source with its own schema (`applySchema`) and the schema itself happen together or not at all.
- **Another provider, or no transactions**: there is no transaction across the two, and a compensating write would not be atomic either. A schema write for a Collection whose Data source has its own schema fails with `UNSUPPORTED` (SCHEMA_SOURCE_APPLY) before anything changes. Collections without their own schema are not affected, but a schema write that fails after creating a missing Collection leaves that Collection empty.
- The registered schema of a Collection is read from the system storage once per operation, outside the transaction of the write it validates: a schema changed while a write runs may or may not apply to it.

## Data sources with their own schema

A provider whose Data source enforces a schema (tables, typed properties) implements `Provider.schema` (`ProviderSchemaHooks` of `@crud-api/core`) and the `applySchema` primitive; `@crud-api/memory` simulates one with its `schema` option (D149).

- `ownSchema(collection, ctx)`: whether the Collection has its own schema. For those, `validation` is always stored `strict` (`VALIDATION_FORCED` when the Client sent `lenient`, SCHEMA_FORCED_STRICT), top-level properties without `dbType` get the one `inferDbType(field)` gives (SCHEMA_DB_TYPE_INFER, stored and returned), the write runs `applySchema` in the transaction of the system write, and deleting the schema is `UNSUPPORTED` (SCHEMA_SOURCE_DELETE).
- `acceptsDbType(dbType, field)`: every `dbType` of a written schema must be accepted, otherwise `SCHEMA_INCOMPATIBLE` (SCHEMA_DB_TYPE_CLIENT). A provider without hooks accepts none.
- `convertValue(dbType, value)`: converts a value of a Field with `dbType` and no `estype`, or throws `INVALID_INPUT`.
- `deriveSchema(collection, ctx)` (optional): the schema built from the Data source, or `null`.
- `applySchema`: `prepare` is the dry run, `execute` checks the stored data and changes the Data source's schema, or throws `SCHEMA_INCOMPATIBLE` changing nothing (SCHEMA_SOURCE_INCOMPATIBLE).

## Conformance

`conformance` declares the Schema extension specification `0.4.0` (vector spec id `@crud-api/schema`) over the CRUD Base specification `0.4.0`. The engine vectors (`conformance/vectors/schema/`) run in the provider conformance kit of `@crud-api/conformance`, which enables `schema()` per case; cases that need a separate system storage call the provider factory twice, and cases of Data sources with their own schema run only against providers with `schema` hooks (D153). SCHEMA_LIST_CACHE (a MAY) is not used: the Collections of the Data source are never cached (D150).

```ts
import { conformance } from "@crud-api/schema";
```
