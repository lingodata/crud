# @crud-api/http

The HTTP Protocol of the CRUD API reference implementation (HTTP Protocol specification `0.2.0`, `specs/http`), both sides of it:

- `@crud-api/http`: the Server side. It maps HTTP requests to the operations of a `CrudServer` from `@crud-api/core` and their results back to HTTP responses, as a standard `fetch` handler that runs on Bun, Deno and Node.
- `@crud-api/http/client`: the Client side. One method per Base operation, built on the standard `fetch`.
- `@crud-api/http/headers`: the codecs of the header fields both sides share.

The Client never imports the Server modules: `@crud-api/http/client` reaches only the header codecs and the conformance declaration of the package, so a bundle of a Client application leaves the Server out (D110).

ESM only, requires Node 24 or later (also runs on Bun and Deno): the library uses only standard APIs (`fetch`, `Headers`, `TextEncoder`), no `node:*` module. Apache-2.0.

## Server

### Fetch handler


```ts
import { createCrudServer } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { createFetchHandler } from "@crud-api/http";

const server = createCrudServer({ provider: createMemoryProvider() });
const handle = createFetchHandler(server, { basePath: "/api" });
Bun.serve({ fetch: handle }); // or Deno.serve(handle), or any Web Fetch host
```

`createFetchHandler(server, options?)` registers the HTTP codes on the server (`CONDITION_IGNORED`) once, then answers each request with `toOperationRequest`, `server.execute` and `toResponse`. It never rejects: a thrown value is a 500 Problem Details `INTERNAL` with a generic detail. The two halves are exported for hosts that need to step in between.

`toResponse(server, mapping, result, options?)` maps a result to a `Response`: the success status (200, 201 for `create`, `clone` and an upsert, 204 without Resources), the error status of `errorStatus(error)` with a Problem Details body (`application/problem+json`; `STRICT_WARNINGS` carries its Warnings in `warnings`), the header fields `CRUD-Specs`, `Correlation-ID`, `Warning` (Parameter names as the Client wrote them: `@limit`, `Expect-Match`), `Matched-Count`, `Modified-Count`, `Preference-Applied`, `Location` or `Content-Location`, `Link` (pagination), `Accept-Query`, `Vary: Accept` and `Retry-After` (503), and the body in ECSON or plain JSON as negotiated. The readings of the rules are decisions D96 (status table) and D98 (response mapping).

### Request mapping


`toOperationRequest(server, request, options?)` maps a `Request` to the `OperationRequest` it asks for (HTTP sections 2 to 4), or to the Problem Details response of an early protocol failure: 404 for a path that names no endpoint (or lies outside `basePath`), 405 with `Allow` for a method the endpoint lacks, 400 for a malformed `:id` escape, control parameter, `Expect-Match`, `CRUD-Require`, body or patch, 415 for a body without `Content-Type` or with a media type the endpoint does not take.

```ts
import { HTTP_PROTOCOL, toOperationRequest } from "@crud-api/http";

server.registerProtocol(HTTP_PROTOCOL); // CONDITION_IGNORED (HTTP_CONDITIONS_BY_ID)
const mapping = await toOperationRequest(server, new Request("https://api.example/orders?status=paid&@limit=20"));
if (mapping.kind === "operation") await server.execute(mapping.operation); // list, query { filter }, params { limit: 20 }
else return mapping.response;
```

Options: `basePath` (default `""`), `queryMethod` (accept `QUERY /:collection`, default true), `json5` (read `application/json`, `application/vnd.ecson+json` and patch bodies as JSON5, default true) and `ecsonPatch` (accept the ECSON patch types, default true). `application/json` bodies are plain JSON (`{ "$date": ... }` stays an object), `application/vnd.ecson+json` bodies are decoded with the Server's codec. Patches take `application/json-patch+json` and `application/merge-patch+json`, plain JSON, and their ECSON forms `application/vnd.ecson.json-patch+json` and `application/vnd.ecson.merge-patch+json` (HTTP_PATCH_ECSON), whose Merge Patch document and JSON Patch `value` members are decoded with the Server's codec; with `ecsonPatch: false`, or on a Server without the ECSON Representation, the ECSON forms are 415. A 415 for a patch lists the patch types in `Accept` and `Accept-Patch` (D115). Unknown `@` keys and ignored conditions become request Warnings. The readings of the rules are decisions D94 (routing) and D95 (request mapping).

### Metadata extension

When `metadata` is among the Server's extensions (`createCrudServer({ extensions: [metadata()] })`, `@crud-api/metadata`), the adapter also maps HTTP section 4.6 (D125); without it nothing below happens, entity tags are ignored and `If-Match: *` keeps its Base meaning.

- `ETag` and `Last-Modified` (HTTP_META_ETAG, META_PROTOCOL_MIRROR): on a successful `get` (and `HEAD`), `clone`, `patchById`, `replaceById` and `create` of one object, `ETag` is the strong entity tag of the stored `_meta.hash` and `Last-Modified` the IMF-fixdate of the `updated` event (of `created` before any update), whatever the Projection and also with `return=minimal`. Lists, writes by query and deletes send neither.
- `If-Match` (HTTP_META_IF_MATCH, HTTP_IF_MATCH_MISSING): on `PATCH`, `PUT` and `DELETE` of `/:collection/:id` and `/:collection`, the strong entity tags are the expected hashes (`ifMatch`, a list: any of them matches). Weak tags never match (strong comparison), and a Resource that does not exist fails too: `412` `PRECONDITION_FAILED`, nothing written. `If-Match: *` stays `denyUpsert` on `PUT /:collection/:id` (`UPSERT_DENIED`). A field that is neither `*` nor a list of entity tags is `400` `INVALID_INPUT`.
- `If-None-Match` (HTTP_META_IF_NONE_MATCH): on `GET` and `HEAD` of `/:collection/:id`, `*` or a tag whose value equals the hash (weak comparison) answers `304 Not Modified` without content, with `ETag`, `Last-Modified`, `Vary`, `CRUD-Specs`, `Correlation-ID` and `Warning`. A malformed field is ignored.

### Relationships extension

When `relationships` is among the Server's extensions (`createCrudServer({ extensions: [relationships()] })`, `@crud-api/relationships`), the adapter maps HTTP section 3.1 (D134); without it `@expand` stays an unknown control parameter and a `PARAM_IGNORED` Warning names it `@expand` (HTTP_EXTENSION_SECTIONS).

- `@expand` (HTTP_CONTROL_PARAMS, REL_EXPAND) is a text control parameter: its text, a field list of relationship Fields (`author`, `author,tags`, `author.company`), becomes `params.expand` as sent, and the engine parses it. Given twice it is `400` `INVALID_INPUT` (HTTP_PARAM_VALUES); a field list the engine refuses (`-author`) is `400` `INVALID_INPUT`. A Custom Parameter named `expand` stays the control (HTTP_CUSTOM_PARAMS).
- `get` and `list` put the referenced Resources in the `data` member of the collection objects: `{ "$rel": { "collection": "users", "id": "u1", "data": { ... } } }` in ECSON, the plain collection object `{ "collection": "users", "id": "u1", "data": { ... } }` in plain JSON (`Accept: application/json`). `REFERENCE_NOT_FOUND` (`field`, `id`) and `EXPAND_IGNORED` (`field`) travel in the `Warning` field, and `Prefer: handling=strict` turns them into `422` `STRICT_WARNINGS`.
- On the endpoints that do not read (writes), `@expand` is passed through and ignored with the Warning `PARAM_IGNORED` named `@expand`. `data` in a reference sent by a write is not stored (REL_WRITE_REFERENCE); a plain JSON body is never read as references (REL_FIELD, REPR_NO_CONVERSION).

### Schema extension

When `schema` is among the Server's extensions (HTTP section 7, D151), the adapter maps the `@schema` Collection; without it every path below keeps its Base routing and `@derive` stays an unknown control parameter (HTTP_EXTENSION_SECTIONS).

- Endpoints (HTTP_SCHEMA_ENDPOINTS): `@schema` is a Collection like any other, with the Slug of the described Collection as the Resource ID (`GET /@schema`, `GET /@schema/customers`, `PUT /@schema/customers`, `POST /@schema/customers/clone`, and so on). The alias `/:collection/@schema` (HTTP_SCHEMA_ALIAS) takes `GET`, `HEAD`, `PUT`, `PATCH` and `DELETE` as `/@schema/:collection`; other methods are `405` with `Allow`. Only one `@schema` segment right after a Slug is the alias: `/customers/@schema/x` keeps its Base routing.
- `@derive` (HTTP_SCHEMA_DERIVE) is a control parameter whose value is `true` or `false` (anything else, or given twice, is `400` `INVALID_INPUT`, HTTP_PARAM_VALUES), passed as the boolean `params.derive`. On another Collection or operation the engine ignores it with `PARAM_IGNORED`, named `@derive`. A Custom Parameter named `derive` stays the control.
- The raw schema (HTTP_SCHEMA_RAW): `GET /@schema/:collection` (or the alias) whose `Accept` names `application/schema+json` with a weight above 0 and at least that of ECSON and plain JSON asks for `params.compiled`, and the response is only the compiled schema, plain JSON, `Content-Type: application/schema+json`, `Vary: Accept`. `*/*` does not name it. A Collection without a registered schema is `404` `NOT_FOUND`, `target: "schema"`.
- `Link: <https://api.example/@schema/:collection>; rel="describedby"` (HTTP_SCHEMA_DESCRIBEDBY) is added, absolute on the request's origin like the pagination links (D98), after them and under the base path, to `get` and `list` of a Collection with a registered schema (the engine's `meta.annotations.schema`).
- A Resource that does not conform to a `strict` schema is `422` (`INVALID_INPUT` with the rule `SCHEMA_STRICT`, HTTP_SCHEMA_STATUS); its Problem Details carry the violations in `errors` (HTTP_SCHEMA_PROBLEM_ERRORS). Each `SCHEMA_VIOLATION` Warning of a `lenient` schema is a separate item of `Warning`, with the parameters `instance` and `keyword` (HTTP_SCHEMA_WARNING_PARAMS).
- `meta.input` (REPR_PLAIN_JSON) says how the Subject was read, for every body (also without Schema): `json` for `application/json` and the plain patch types, `ecson` for the ECSON ones, so the engine validates `{ "$date": ... }` of a plain JSON body in an `estype` Field and keeps `$schema`, `$ref` and `$id` keys of a schema as sent.

## Client

`createHttpClient(options)` returns a Client with one method per Base operation. It reads and writes the header fields with the codecs of `@crud-api/http/headers` and never imports the Server modules (D101, D110).

```ts
import { createHttpClient } from "@crud-api/http/client";

const client = createHttpClient({ baseUrl: "https://api.example.com/v1", strict: { allow: ["LIMIT_REDUCED"] } });

const page = await client.list("orders", { conditions: { status: "paid", total: ">100" }, sort: "-createdAt", limit: 20 });
if (page.ok) console.log(page.resources, page.meta.matchedCount, page.meta.links.next);
else console.error(page.error?.code);
```

### Options

- `baseUrl`: where the API lives, with its path prefix if any.
- `fetch`: `(request: Request) => Promise<Response>`, default the global `fetch`. A Server handler fits, so a test runs both sides in one process: `fetch: createFetchHandler(server)`.
- `accept`: `"ecson"` (default, `application/vnd.ecson+json`) or `"json"` (`application/json`, plain JSON Representation of the response). Resource bodies are always ECSON.
- `codec`: the ECSON codec of the bodies; default the core type set. `Date` and `bigint` make a round trip.
- `require`: `CRUD-Require` of every request, specification name to range.
- `strict`: `true` is `Prefer: handling=strict`, `{ allow: [codes] }` adds the `allow` parameter, `false` is `handling=lenient`.
- `patchRepresentation`: `"json"` (default) sends patches as plain JSON (`application/json-patch+json`, `application/merge-patch+json`, a `Date` written as its plain form); `"ecson"` sends them in the ECSON patch types (`application/vnd.ecson.json-patch+json`, `application/vnd.ecson.merge-patch+json`), the Merge Patch document and JSON Patch `value` members encoded with `codec`, so typed values make a round trip (HTTP_PATCH_ECSON, D115). A Server that does not read the ECSON types answers 415 `NEGOTIATION`.
- `correlationId`: where a request's `Correlation-ID` comes from; default a new UUIDv7 per request.

### Methods

`get(collection, id)`, `list(collection, options)`, `create(collection, resources)`, `clone(collection, id, patch?)`, `patchById`, `patchByQuery(collection, query, patch)`, `replaceById(collection, id, resource)`, `replaceByQuery(collection, query, resource)`, `deleteById`, `deleteByQuery(collection, query)`. A query is `{ conditions?: { field: valueText }, q?: text }` (`q: "{}"` says every Resource); a patch is `{ type: "merge-patch", doc }` or `{ type: "json-patch", ops }`. Every method takes call options: `return` (`Prefer: return`), `strict`, `require`, `correlationId`, `fields`, `expand` (`@expand`, a field list like `fields`: for a Server with the Relationships extension, on `get` and `list`; elsewhere the Server answers a `PARAM_IGNORED` Warning), `derive` (`@derive=true` or `false`: for a Server with the Schema extension, on `create`, `replaceById` and `replaceByQuery` of `@schema`; elsewhere the Server answers a `PARAM_IGNORED` Warning), `custom` (Custom Parameters), `expectMatch` (`Expect-Match`), `patchRepresentation` (for the patch of `clone`, `patchById` and `patchByQuery`); `list` adds `sort`, `page`, `limit`, `offset`, `cursor`; `replaceById` adds `denyUpsert` (`If-Match: *`); `patchById`, `patchByQuery`, `replaceById`, `replaceByQuery`, `deleteById` and `deleteByQuery` add `ifMatch`, the expected `_meta.hash` or a list of them, sent as strong entity tags in `If-Match` for a Server with the Metadata extension (`412` `PRECONDITION_FAILED` when none matches; `ifMatch` with `denyUpsert` is refused before sending).

### Results

A call returns `{ ok, status, resources, error?, meta }` and does not throw for an HTTP outcome: a failure is `ok: false` with the Problem Details in `error` (a `STRICT_WARNINGS` one carries its Warnings in `error.warnings`). Warning members whose names do not follow WARN_MEMBER_NAMES are ignored, in `meta.warnings` and in `error.warnings` (D114). `meta` has `specs` (`CRUD-Specs`), `correlationId`, `warnings` (the `Warning` field, with codes the Client does not know kept as they are), `matchedCount`, `modifiedCount`, `upserted` (`replaceById` answered `201`), `nextCursor` (successful `list` only), `links` (`Link` by relation) and `location`. The call throws only for what the Client refuses before sending (an `allow` code that cannot be quoted, an invalid `expectMatch`, a condition key starting with `@`, which would be a control parameter, an `ifMatch` with `denyUpsert` or with a value outside `%x21 / %x23-7E`), for a 2xx answer it cannot read, and for a failure of `fetch` itself. Decisions: D101.

## Header codecs


The codecs of the header fields of HTTP section 4 are published as `@crud-api/http/headers`, shared by the Server side and the Client, and usable by any other HTTP client. Structured Fields (RFC 9651) go through [`structured-headers`](https://github.com/evert/structured-header), tested against the httpwg Structured Field test suite.

```ts
import { correlationIdOf, decodeWarnings, encodeWarnings, parsePrefer, representationWeights } from "@crud-api/http/headers";

representationWeights("application/json, */*;q=0.8"); // { ecson: 0.8, json: 1 }
parsePrefer('handling=strict; allow="LIMIT_REDUCED"'); // { handling: "strict", allow: ["LIMIT_REDUCED"], unknown: [] }
encodeWarnings([{ code: "LIMIT_REDUCED", message: "limit reduced to 100", parameter: "@limit" }]);
// '"LIMIT_REDUCED";message="limit reduced to 100";parameter="@limit"'
correlationIdOf(new Headers({ traceparent: "00-0190a5f27c3e7b1a9f4e2d8c6b1e4a90-00f067aa0ba902b7-01" }));
// "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90"
```

- `representationWeights(accept)`: the weights `Accept` gives ECSON (`application/vnd.ecson+json`) and plain JSON (`application/json`), from the most specific matching media range (`*/*` and `application/*` match both; an invalid `q` gives its range weight 0; no field gives both weight 1). `parseAccept(accept)` returns them as the `Accepted` entries `negotiateRepresentation` of `@crud-api/core` takes (`[]` without a field). Never throws.
- `parsePrefer(prefer)`: `return` (`minimal`, `representation`), `handling` (`strict`, `lenient`), `allow` (the codes of the `allow` parameter of `handling=strict`) and `unknown` (names of the preferences not understood), per RFC 7240. Never throws. `formatPreferenceApplied({ return?, handling? })` writes `Preference-Applied` (null when nothing was applied).
- `encodeWarnings(warnings)`: the `Warning` field, a Structured Field List of Strings, each the Warning code with a `message` parameter and the other members as String parameters (non-string values with `JSON.stringify`, bigints as decimal text; never throws). Members keep their names; text outside printable ASCII is sent as a Display String (D93), and a member whose name does not follow WARN_MEMBER_NAMES (lowercase ASCII letters, digits, `_` and `-`, starting with a letter) is left out (D114). `decodeWarnings(fieldLines)` reads one or several field lines back, keeping unknown codes and ignoring parameters whose names do not follow WARN_MEMBER_NAMES; a field that is not a Structured Field List fails with `INVALID_INPUT`.
- `encodeSpecs(specs)` and `decodeSpecs(text)`: the `CRUD-Specs` and `CRUD-Require` fields, Structured Field Dictionaries of Strings (`base="0.2.0", async="0.1.0"`); `decodeSpecs` fails with `INVALID_INPUT` (rule HTTP_CRUD_REQUIRE) for anything else.
- `correlationIdOf(headers)`: the `Correlation-ID` when it is `uuid-hex`, else the trace-id of a valid `traceparent` (W3C Trace Context) as `uuid-hex`, else undefined.
- `formatLinks(links)` and `parseLinks(link)`: the `Link` field (RFC 8288) of paginated responses.
- `parseEntityTags(field)`: an `If-Match` or `If-None-Match` field (RFC 9110 section 8.8.3): `"*"`, a list of `{ opaque, weak }`, or undefined when malformed. `formatEntityTag(opaque)` writes a strong tag, and `isEntityTagText(opaque)` says whether a value can be written (`%x21 / %x23-7E`).
- `JSON_PATCH_TYPE`, `MERGE_PATCH_TYPE`, `ECSON_JSON_PATCH_TYPE` and `ECSON_MERGE_PATCH_TYPE`: the `Content-Type` of the patch types (HTTP_CONTENT_TYPE, HTTP_PATCH_ECSON), also exported by `@crud-api/http` and `@crud-api/http/client`.

The detailed readings of the rules are decision D93 of `docs/decisions.md`; the httpwg suite's results, including the entries the library is known to fail, are D92.

## Conformance

`conformance` declares the HTTP Protocol specification `0.2.0` (vector spec id `@crud-api/http`) over the CRUD Base specification `0.2.0`.

```ts
import { conformance } from "@crud-api/http";
```

The package implements all the Base rules of the HTTP specification and HTTP_PATCH_ECSON; 469 end to end vectors (`conformance/vectors/http/`, op `http`, run by the repository runner against `@crud-api/memory`) and 67 header codec vectors (`headers.json`) cover them, and `conformance/COVERAGE.md` lists each rule. The `Warning` and Structured Field codecs also pass the httpwg `structured-field-tests` suite except 52 known serialisation and date entries that none of the codecs reaches (D92).

`@crud-api/http/client` exports the same `conformance` object, which declares the HTTP Protocol specification `0.2.0` the Client speaks (vector spec id `@crud-api/http`) over the CRUD Base specification `0.2.0`. The Client is checked by its own tests against the Server adapter (`createFetchHandler`) in one process; the vectors cover the Server side.

```ts
import { conformance } from "@crud-api/http/client";
```

## Limits

### Server

- Of the extensions, only Metadata, Relationships and Schema are mapped (D125, D134, D151). The HTTP mapping rules of the others (Async, Views) are deferred: `Prefer: respond-async` and the paths of Views are ignored or answered as for any unknown name (D100).
- Request bodies are read whole into memory with no size limit: set one in the host in front of the handler (D95).
- Nesting depth (D108): `application/json` Resource bodies and patch bodies nesting deeper than 1000 levels (the limit ECSON bodies are parsed with) are 400 (`INVALID_INPUT` or `INVALID_PATCH`, `ecsonCode: "DEPTH_LIMIT"`) before the engine runs, and the engine refuses with 400 a Resource it could not answer back inside a list (deeper than 999 levels). Problem Details are written in plain JSON form, so a `bigint` in `data` is a JSON number (D109).
- Routing follows the URL the runtime builds: `URL` removes dot segments (`%2e%2e` included) before the adapter sees the path, and a lowercase `patch` method is uppercased by Bun's `Request` but not by Node's or Deno's (D94).
- `401 Unauthorized` is not produced: `ACCESS_DENIED` answers 403 (S31, D96). A plain JSON body with `$` members is not decoded as ECSON (S36).
- The HTTP specification's gaps and the readings chosen are S25 to S39 in `docs/spec-issues.md` and D93 to D100 in `docs/decisions.md`.

### Client

- Of the extensions, only Metadata's `If-Match` (`ifMatch`), Relationships' `@expand` (`expand`) and Schema's `@derive` (`derive`) have an option; the Client does not send `If-None-Match` nor expose `ETag` and `Last-Modified` in `meta` (the `_meta` of the body carries the same values). The other extension parameters (Views, asynchronous operations) have no method or option, and the Client does not ask for `application/schema+json`: read the `schema` Field of `@schema` instead.
- No retries and no automatic pagination (redirects are the `fetch` implementation's): `list` returns one page with `meta.nextCursor` and `meta.links`, and the Client cannot tell the last cursor page from a page without pagination (S37).
- Resource bodies are always ECSON (`application/vnd.ecson+json`); `accept: "json"` changes only the Representation asked for. Patches are plain JSON unless `patchRepresentation` is `"ecson"`.
