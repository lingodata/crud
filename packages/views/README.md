# @crud-api/views

The [Views extension](https://lingodata.3gr.am/crud/views/) (`views 0.3.0`) of the CRUD API reference implementation: named, parameterized queries per Collection (saved queries), kept as the Resources of the reserved Collection `<slug>/@views` and managed with the Base operations, executed with the operation `listByView`. A View's query is an UnQuery filter or a native query of the Data source, written as a [Mustache](https://github.com/mustache/spec) template whose values are encoded for the query format (or bound by the Data source), never pasted as text.

ESM only, requires Node 24 or later (also runs on Bun and Deno). Apache-2.0.

## Usage

```ts
import { createCrudServer } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";
import { views } from "@crud-api/views";

const provider = createMemoryProvider({ collections: { orders: {} } });
const server = createCrudServer({ provider, extensions: [schema(), views(), metadata()] });

await server.execute({
  operation: "create",
  collection: "orders",
  resources: [
    { _id: "o1", status: "paid", total: 10, year: 2026 },
    { _id: "o2", status: "paid", total: 30, year: 2026 },
    { _id: "o3", status: "open", total: 5, year: 2026 },
  ],
});

// A View of orders: an UnQuery SQL template with a required and an optional parameter.
await server.execute({
  operation: "create",
  collection: "orders/@views",
  resources: {
    _id: "paid-in",
    description: "Paid orders of a year, optionally from a minimum total",
    queryFormat: "text/vnd.unquery.sql",
    query: "status = 'paid' AND year = {{year}}{{#min}} AND total >= {{min}}{{/min}}",
    sort: "-total",
    params: { type: "object", properties: { year: { type: "integer" }, min: { type: "number" } }, required: ["year"] },
  },
});

// o2 then o1, in the View's order.
await server.execute({ operation: "listByView", collection: "orders", view: "paid-in", viewParams: { year: 2026 } });

// Combined with the Client's Search Query and Projection: [{ _id: "o1" }].
await server.execute({
  operation: "listByView",
  collection: "orders",
  view: "paid-in",
  viewParams: { year: 2026 },
  query: { format: "application/vnd.unquery+json", text: '{ "total": { "@lt": 20 } }' },
  params: { fields: "_id" },
});

// INVALID_INPUT, rule VIEW_PARAMS_VALIDATE: a value is validated against params and never becomes query text.
await server.execute({ operation: "listByView", collection: "orders", view: "paid-in", viewParams: { year: "2026 OR 1 = 1" } });

// CONFLICT, rule VIEW_ID_CONFLICT: a Resource cannot take a View's name, nor a View a Resource ID.
await server.execute({ operation: "create", collection: "orders", resources: { _id: "paid-in" } });
```

The Views extension requires Schema and, through it, Metadata (Views section 1), and a system storage (design 6.10: by default the data provider, when it declares `systemCollections`; otherwise `createCrudServer({ system })`), where the Views of `orders` are stored in the system Collection `orders/@views`. `views()` must come before `metadata()`, whose hash covers the View as stored; the other order fails when the server is built (`Extension.before`). Its place relative to `schema()` is free: Schema's `validator` is read when the server is built, whatever the order. Over HTTP, `@crud-api/http` serves `/:collection/@views`, runs a View on `GET /:collection/:view` (a View name takes precedence over a Resource ID, which can never be equal), reads View parameters from the query string, links the View with `describedby` and answers `Accept: application/schema+json` with the View's `schema` (HTTP sections 2.1, 2.5 and 3.3, D163). Over MCP, `@crud-api/mcp` maps `crud.listByView`, adds the `crud.views.*` tools and, with the `viewTools` option, one tool per View (MCP section 2.3, D164). Both turn these on when `views` is among the Server's specifications.

## API

- `views(options?)`: the extension, for `createCrudServer({ extensions })`. One instance serves one Server.
  - `views` (default none): configuration Views, by Collection Slug, `{ orders: [{ _id: "open", query: { status: "open" } }] }`. They are read like stored Views and cannot be written (below).
  - Other members, a key that is not a Slug or a value that is not a list of objects are a `TypeError`.
- `parseTemplate(text)`, `renderText(template, data, encode, partials?)`, `renderSegments(template, data, partials?)`, `TemplateError`, `Template`: the Mustache renderer (D158), for other Protocols or providers that render View templates themselves.
- `encodeJson(value, codec)`, `encodeSqlLiteral(value, before?)` (a list only after `IN` or `NOT IN`, S84), `exactTag(text)`: the encoders of the query formats (D159).
- `VIEWS_VERSION`: `"0.3.0"`; `conformance`: see below.

It declares the reserved Collections `*/@views` (served by a virtual provider of its own), the operation `listByView` and the internal Parameter `compiledViews` (`get`, `list` on `<slug>/@views`; only `true`, set by the Protocols to get the `params` and `schema` of the returned Views compiled by ESType as the annotation `compiledViews`). It uses the hook points of `@crud-api/core` 0.6.0 (D155): extension list operations, native view queries (`find.view`), `nativeCombination` and `ExtensionEnv.extension`; and `checkSchemaDefinition` and `checkValue` of `@crud-api/schema` 0.2.0 (D157).

## Behaviour

Decisions D155 to D166 in `docs/decisions.md` record each reading, and S72 to S86 in `docs/spec-issues.md` the gaps of the specification; in short:

- **`<slug>/@views`** (VIEW_COLLECTION, VIEW_SLUG, VIEW_READ): the Views of a Collection that exists, stored ones and configuration ones together; every Base operation applies (filters with every operator of the UnQuery evaluator but `regex`, which is `UNSUPPORTED` since ECMAScript's `RegExp` backtracks in the Server's process, D324; sorting, offset pages, counts; no cursor pages, no native query formats). The `@views` Collection of a Collection that does not exist is `NOT_FOUND`, target `collection`.
- **View Resources** (VIEW_RESOURCE_FIELDS, VIEW_QUERY, VIEW_QUERY_FORMAT, VIEW_SORT_FIELDS, VIEW_PARAMS, VIEW_SCHEMA, VIEW_DEFINITION_VALIDATE): `_id` (the name, a Slug), `description`, `query` (a string template, or an object in UnQuery JSON or a JSON native format), `queryFormat` (required with a string `query`, UnQuery JSON by default for an object one, refused without `query`, S76; a format neither UnQuery nor declared by the data provider, in its `queryFormats` or `viewFormats` (D203), is `NEGOTIATION`), `sort` and `fields` (field lists), `params` (a JSON Schema of type `object` in Schema's format, one property per parameter named by a Slug, `required` and `default` as JSON Schema), `schema` (a hint for Clients, never checked against the items) and `_meta`. `params` and `schema` are checked against Schema's dialects and vocabularies (`INVALID_INPUT`, also after a patch); a template that does not parse is refused at write time (VIEW_TEMPLATE, `data.offset`), and so is an UnQuery query without tags that does not parse. `params`, `schema` and an object `query` are stored as sent, `$schema` and UnQuery operators such as `@gte` included. A `default` that is not a valid ECSON value is refused (VIEW_PARAMS). Every invalid View fails with `INVALID_INPUT` and the rule named, also when a patch produced it (Views section 1.6).
- **Configuration Views** (VIEW_WRITE_UNSUPPORTED): checked when the server is built, as a write would check them; an invalid one, or two with one name, stops the server with an Error naming the Collection and the View. A write on one, by ID or matched by a query, fails with `UNSUPPORTED`, rule VIEW_WRITE_UNSUPPORTED, before anything is written; creating a stored View with the same name is `CONFLICT` (RES_CONFLICT). Checks that need the Data source cannot run while the server is built (`attach` is synchronous): a configuration View of a Collection that does not exist is unreachable (its `@views` Collection and `listByView` are `NOT_FOUND`, target `collection`), and one named like an existing Resource is not detected (new Resources with its name are still refused).
- **Name conflicts** (VIEW_ID_CONFLICT): creating, cloning or upserting a View whose name is a Resource ID of its Collection, and creating, cloning or upserting a Resource whose `_id` is a View name, fail with `CONFLICT`, rule VIEW_ID_CONFLICT, writing nothing. The View side checks in `beforeWrite`, before the first write of the operation, so a batch writes none of its Views even with a system storage without transactions, and again when the View is written (inside the transaction when the system storage is the data provider). Limitations of the Resource side (D160): it reads the View names once per operation, from the system storage, outside any write transaction in every configuration, also when the system storage is the transactional data provider, so a View created at the same moment can slip through (a deviation from design 6.10; the fix needs the core to run these hooks inside the write transaction); a Resource ID the data provider generates is not checked; only `_id` is checked, so a Collection with a composite key is not covered.
- **Templates** (VIEW_TEMPLATE, VIEW_TEMPLATE_ENCODING, VIEW_TEMPLATE_OBJECT): a purpose-built Mustache renderer (variables, sections, inverted sections, comments, partials, set delimiters, standalone lines; no lambdas), which passes every case of the Mustache specification v1.4.2 files it supports. Limits (S86): sections nest at most 64 deep (deeper is refused at write, VIEW_TEMPLATE), and one rendering stops past 1 MiB of text or 1,048,576 visited nodes (inserted and bound values count their size against the text budget), which `listByView` reports as `INVALID_INPUT`, rule VIEW_TEMPLATE, `data.view`, so sections over long lists cannot exhaust the memory. A missing or `null` value inserts nothing (S73); `0` and `""` are set for sections, `null` and `false` are not (S78). Every interpolation, `{{{x}}}` and `{{&x}}` included, goes through the encoder of the format:
  - UnQuery JSON string: the JSON of the value (its ECSON form for host values such as `Date`). A plain object, also inside a list, is `INVALID_INPUT`, rule VIEW_TEMPLATE_ENCODING (S82): UnQuery would read `{"@ne": ...}` as an operator.
  - UnQuery SQL: a literal (`'it''s'`, `12.5`, `TRUE`, `TIMESTAMP '2026-12-04T00:00:00.000Z'`, `DATE '2026-12-04'`, and `('a', 'b')` for a non-empty list of scalars, S84); a value with no literal (an object, `bigint`, `NaN`, a string with control characters) is `INVALID_INPUT`, rule VIEW_TEMPLATE_ENCODING (S82).
  - Object queries, in UnQuery JSON or a native format: each string that is exactly one tag (`"{{year}}"`) is replaced by the value with its type, other strings are left alone; a tag without a value is `INVALID_INPUT`, rule VIEW_TEMPLATE_OBJECT (S72, S74), and a plain-object value, also inside a list, is `INVALID_INPUT`, rule VIEW_TEMPLATE_ENCODING (S82), since the Data source cannot tell it from the query's own structure.
  - Native string queries: the provider receives text segments and the values apart (`RenderedQuery`), to bind them as parameters; a value never becomes text.
- **Execution** (SUB_VIEW, RES_VIEW_NOT_FOUND, VIEW_PARAMS_VALIDATE, VIEW_PARAMS_CONVERT): `listByView` takes `view` and `viewParams` on a data Collection (on `<slug>/@views` or any reserved name it is `NOT_FOUND`, target `collection`, S79). A View that does not exist is `NOT_FOUND`, target `view`. A parameter the View does not declare, a missing required one or an invalid value is `INVALID_INPUT`, rule VIEW_PARAMS_VALIDATE (`data.errors` with the JSON Schema units), after the `default` of each omitted parameter is applied; values are converted as Schema converts Fields, so `"2026-12-04T00:00:00Z"` and `{ "$date": ... }` reach an `estype: "date"` parameter as the same `Date`. A rendered UnQuery query that does not parse (an optional parameter omitted outside a section, for example) is `INVALID_INPUT`, rule VIEW_QUERY, with `data.view` and `data.unqueryCode`. A View with `schema` annotates its Result with `view: { collection, name }`.
- **Combination** (SUB_SEARCH_QUERY_COMBO, VIEW_COMBO_QUERY, VIEW_COMBO_FIELDS, VIEW_COMBO_SORT, VIEW_COMBO_UNSUPPORTED): the core runs the View as a `list` (D155). The Client's Search Query is and-ed with the View's filter, so it only narrows; the Client's `fields` are intersected with the View's; the Client's `sort` orders only the items the View's `sort` leaves equal; pagination and the Matched Count count the combined items (S83). The Client may filter and sort only by Fields the View's `fields` keep: a path the View hides is `UNSUPPORTED`, rule VIEW_COMBO_UNSUPPORTED, before reading (S85), so hidden values never decide which items come back nor their order. Every Parameter of `list`, those of other extensions included (`expand`), applies (S81). A Client Search Query in a native format is `UNSUPPORTED`, rule VIEW_COMBO_UNSUPPORTED.
- **Native and aggregated Views** (VIEW_QUERY, VIEW_AGGREGATED): a View whose `queryFormat` is a native format the data provider declares (`queryFormats`, or `viewFormats` for a format that serves Views only, such as `@crud-api/mongodb`'s aggregation pipelines) is passed to `find` as `view: { format, query }`, and the provider runs it. When such a View is written (configuration Views included), the provider's optional `checkViewQuery` sees the template rendered with a placeholder at every value, without sections and with every section once (an object query with its exact tags as `null`); its `UNSUPPORTED` refusal fails the write (VIEW_QUERY_READ_ONLY, S110), and any other error is left to the execution. The provider declares in `nativeCombination: { filter, sort }` whether it can apply the Client's filter and sort keys to the items of a native query: without `filter`, a Client Search Query is `UNSUPPORTED` (VIEW_COMBO_UNSUPPORTED); without `sort`, Client sort keys are VIEW_COMBO_UNSUPPORTED and the View's own `sort` is `UNSUPPORTED`, rule VIEW_SORT_FIELDS (S75); with no key on either side the native order is kept. Items without `_id` (aggregated rows, such as totals per month) pass through the Base rules about Resource IDs untouched.

Native formats are exercised with the `pipeline` format of `@crud-api/memory` (D162) and, against a real server, with `@crud-api/mongodb`'s aggregation pipelines (D200). The memory one: `createMemoryProvider({ pipeline: true })` declares `application/vnd.crud-api.memory-pipeline+json`, a JSON object `{ filter?, group? }` whose `group` (`by`, `count`, `sum`, `min`, `max`, `avg`) returns aggregated rows, and binds the values of a string template in place of JSON values (a value inside a string literal or as a key is refused):

```ts
const provider = createMemoryProvider({ collections: { orders: {} }, pipeline: true });
// ... server as above, orders seeded
await server.execute({
  operation: "create",
  collection: "orders/@views",
  resources: {
    _id: "by-status",
    queryFormat: "application/vnd.crud-api.memory-pipeline+json",
    query: '{ "filter": { "total": { "@gte": {{min}} } }, "group": { "by": { "status": "status" }, "count": "orders", "sum": { "total": "total" } } }',
    sort: "status",
    params: { type: "object", properties: { min: { type: "number", default: 0 } } },
  },
});
// [{ status: "open", orders: 1, total: 5 }, { status: "paid", orders: 2, total: 40 }]
await server.execute({ operation: "listByView", collection: "orders", view: "by-status" });
```

`pipeline: { filter: false }` or `{ sort: false }` turns off each half of `nativeCombination`, to test the UNSUPPORTED paths.

## Conformance

```ts
import { conformance } from "@crud-api/views";
```

`conformance` declares the Views extension specification `0.3.0` (vector spec id `@crud-api/views`) over the CRUD Base specification `0.4.0`. The engine vectors (`conformance/vectors/views/`: 217 cases in `engine-collection.json`, `engine-definition.json`, `engine-templates.json` and `engine-execution.json`) run in the provider conformance kit of `@crud-api/conformance`, which enables `views()` per case; cases of native or aggregated Views ask for the `pipeline` requirement and are skipped by providers without it (D165). The HTTP (48) and MCP (48) vectors of the Views mappings live with the other Protocol vectors. Every rule of `specs/views` is covered (`conformance/COVERAGE.md`).
