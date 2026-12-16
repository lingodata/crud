# @crud-api/http

The HTTP Protocol of the CRUD API reference implementation (HTTP Protocol specification `0.4.0`, `specs/http`), both sides of it:

- `@crud-api/http`: the Server side. It maps HTTP requests to the operations of a `CrudServer` from `@crud-api/core` and their results back to HTTP responses, as a standard `fetch` handler that runs on Bun, Deno and Node.
- `@crud-api/http/client`: the Client side. One method per Base operation, built on the standard `fetch`.
- `@crud-api/http/headers`: the codecs of the header fields both sides share.
- `@crud-api/http/webhooks`: Standard Webhooks signing and verification of the callbacks of asynchronous operations (D171), shared by the Server's callbacks and the receivers.

The Client never imports the Server modules: `@crud-api/http/client` reaches only the header codecs, the webhook verification and the conformance declaration of the package, so a bundle of a Client application leaves the Server out (D110).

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

Options: `basePath` (default `""`), `queryMethod` (accept `QUERY /:collection`, default true), `json5` (read `application/json`, `application/vnd.ecson+json` and patch bodies as JSON5, default true) `ecsonPatch` (accept the ECSON patch types, default true) and `meta` (a function of the `Request` that gives operation meta the host derives from it, such as `principal`; merged into the meta of every mapped operation under what the adapter reads from the request, and used for the View lookup, D163). `application/json` bodies are plain JSON (`{ "$date": ... }` stays an object), `application/vnd.ecson+json` bodies are decoded with the Server's codec. Patches take `application/json-patch+json` and `application/merge-patch+json`, plain JSON, and their ECSON forms `application/vnd.ecson.json-patch+json` and `application/vnd.ecson.merge-patch+json` (HTTP_PATCH_ECSON), whose Merge Patch document and JSON Patch `value` members are decoded with the Server's codec; with `ecsonPatch: false`, or on a Server without the ECSON Representation, the ECSON forms are 415. A 415 for a patch lists the patch types in `Accept` and `Accept-Patch` (D115). Unknown `@` keys and ignored conditions become request Warnings. The readings of the rules are decisions D94 (routing) and D95 (request mapping).

### Metadata extension

When `metadata` is among the Server's extensions (`createCrudServer({ extensions: [metadata()] })`, `@crud-api/metadata`), the adapter also maps HTTP section 4.6 (D125); without it nothing below happens, `If-Match: *` keeps its Base meaning and a `PATCH`, `PUT` or `DELETE` with any other `If-Match` is `412 PRECONDITION_FAILED` (HTTP_IF_MATCH_NO_TAGS: no entity tags, so the list is false), after the other checks of the request.

- `ETag` and `Last-Modified` (HTTP_META_ETAG, META_PROTOCOL_MIRROR): on a successful `get` (and `HEAD`), `clone`, `patchById`, `replaceById` and `create` of one object, `ETag` is a strong entity tag per representation, `"<hash>.<suffix>"` (S47): the stored `_meta.hash`, a `.`, then `e` (ECSON), `j` (plain JSON) or `s` (`application/schema+json`) and, when the request sent `@fields`, the CRC-32 of its value in base64url (`"5fWJ6A.eXiN-Bg"` for `@fields=name`); `representationTag` builds it. `Last-Modified` is the IMF-fixdate of the `updated` event (of `created` before any update). Both are sent also with `return=minimal`. Lists, writes by query and deletes send neither, and a response with `@expand` sends no `ETag`, since its content depends on other Resources.
- `If-Match` (HTTP_META_IF_MATCH, HTTP_IF_MATCH_MISSING): on `PATCH`, `PUT` and `DELETE` of `/:collection/:id` and `/:collection`, the strong entity tags are the expected hashes (`ifMatch`, a list: any of them matches), the suffix ignored: a tag stands for its value and for the text before its last `.` (`entityTagHashes`), so an `ETag` of any representation, or the bare `_meta.hash`, matches. Weak tags never match (strong comparison), and a Resource that does not exist fails too: `412` `PRECONDITION_FAILED`, nothing written. `If-Match: *` stays `denyUpsert` on `PUT /:collection/:id` (`UPSERT_DENIED`). A field that is neither `*` nor a list of entity tags is `400` `INVALID_INPUT`.
- `If-None-Match` (HTTP_META_IF_NONE_MATCH): on `GET` and `HEAD` of `/:collection/:id`, `*` or a tag whose value is the hash, with or without a suffix (weak comparison, the suffix ignored as for `If-Match`), answers `304 Not Modified` without content, with the `ETag` of the representation the request selects, with `ETag`, `Last-Modified`, `Vary`, `CRUD-Specs`, `Correlation-ID` and `Warning`. A malformed field is ignored.

### Relationships extension

When `relationships` is among the Server's extensions (`createCrudServer({ extensions: [relationships()] })`, `@crud-api/relationships`), the adapter maps HTTP section 3.1 (D134); without it `@expand` stays an unknown control parameter and a `PARAM_IGNORED` Warning names it `@expand` (HTTP_EXTENSION_SECTIONS).

- `@expand` (HTTP_CONTROL_PARAMS, REL_EXPAND) is a text control parameter: its text, a field list of relationship Fields (`author`, `author,tags`, `author.company`), becomes `params.expand` as sent, and the engine parses it. Given twice it is `400` `INVALID_INPUT` (HTTP_PARAM_VALUES); a field list the engine refuses (`-author`) is `400` `INVALID_INPUT`. A Custom Parameter named `expand` stays the control (HTTP_CUSTOM_PARAMS).
- `get` and `list` put the referenced Resources in the `data` member of the collection objects: `{ "$rel": { "collection": "users", "id": "u1", "data": { ... } } }` in ECSON, the plain collection object `{ "collection": "users", "id": "u1", "data": { ... } }` in plain JSON (`Accept: application/json`). `REFERENCE_NOT_FOUND` (`field`, `id`) and `EXPAND_IGNORED` (`field`) travel in the `Warning` field, and `Prefer: handling=strict` turns them into `422` `STRICT_WARNINGS`.
- On the endpoints that do not read (writes), `@expand` is passed through and ignored with the Warning `PARAM_IGNORED` named `@expand`. `data` in a reference sent by a write is not stored (REL_WRITE_REFERENCE); a plain JSON body is never read as references (REL_FIELD, REPR_NO_CONVERSION).

### Schema extension

When `schema` is among the Server's extensions (HTTP section 7, D151), the adapter maps the `@schema` Collection; without it every path below keeps its Base routing and `@derive` stays an unknown control parameter (HTTP_EXTENSION_SECTIONS).

- Endpoints (HTTP_SCHEMA_ENDPOINTS): `@schema` is a Collection like any other, with the Slug of the described Collection as the Resource ID (`GET /@schema`, `GET /@schema/customers`, `PUT /@schema/customers`, `POST /@schema/customers/clone`, and so on). The alias `/:collection/@schema` (HTTP_SCHEMA_ALIAS) takes `GET`, `HEAD`, `PUT`, `PATCH` and `DELETE` as `/@schema/:collection`; other methods are `405` with `Allow`. Only one `@schema` segment right after a Slug is the alias: `/customers/@schema/x` keeps its Base routing.
- `@derive` (HTTP_SCHEMA_DERIVE) is a control parameter whose value is `true` or `false` (anything else, or given twice, is `400` `INVALID_INPUT`, HTTP_PARAM_VALUES), passed as the boolean `params.derive`. On a Collection other than `@schema` the engine fails it with `INVALID_INPUT` (400, SCHEMA_DERIVE_COLLECTION); on another operation it ignores it with `PARAM_IGNORED`, named `@derive`. A Custom Parameter named `derive` stays the control.
- The raw schema (HTTP_SCHEMA_RAW): `GET /@schema/:collection` (or the alias) whose `Accept` names `application/schema+json` with a weight above 0 and at least that of ECSON and plain JSON asks for `params.compiled`, and the response is only the compiled schema, plain JSON, `Content-Type: application/schema+json`, `Vary: Accept`. `*/*` does not name it. A Collection without a registered schema is `404` `NOT_FOUND`, `target: "schema"`.
- `Link: <https://api.example/@schema/:collection>; rel="describedby"` (HTTP_SCHEMA_DESCRIBEDBY) is added, absolute on the request's origin like the pagination links (D98), after them and under the base path, to `get` and `list` of a Collection with a registered schema (the engine's `meta.annotations.schema`).
- A Resource that does not conform to a `strict` schema is `422` (`INVALID_INPUT` with the rule `SCHEMA_STRICT`, HTTP_SCHEMA_STATUS); its Problem Details carry the violations in `errors` (HTTP_SCHEMA_PROBLEM_ERRORS). Each `SCHEMA_VIOLATION` Warning of a `lenient` schema is a separate item of `Warning`, with the parameters `instance` and `keyword` (HTTP_SCHEMA_WARNING_PARAMS).
- `meta.input` (REPR_PLAIN_JSON) says how the Subject was read, for every body (also without Schema): `json` for `application/json` and the plain patch types, `ecson` for the ECSON ones, so the engine validates `{ "$date": ... }` of a plain JSON body in an `estype` Field and keeps `$schema`, `$ref` and `$id` keys of a schema as sent.

### Views extension

When `views` is among the Server's extensions (HTTP sections 2.1, 2.5 and 3.3, D163), the adapter runs Views; without it `/:collection/@views` is 404 and every `/:collection/:segment` reads a Resource.

- Endpoints (HTTP_VIEWS_ENDPOINTS): `/:collection/@views`, `/:collection/@views/:view` and `/:collection/@views/:view/clone` are the `@views` Collection of `:collection`, like any other (`GET`, `POST`, `PATCH`, `PUT`, `DELETE` and the by-query forms).
- Precedence (HTTP_PATH_VIEW_PRECEDENCE): `GET`, `HEAD` and `QUERY` on `/:collection/:segment`, when the decoded segment is a Slug, first look the View up (one `get` on `<collection>/@views` with `fields: ["_id", "params"]`, through `authorize`, with the meta of the `meta` option and the request's Correlation ID, so a principal-gated `authorize` sees the same principal for the lookup as for the operation). Only a View found makes the request `listByView`; any failure, `ACCESS_DENIED` included, keeps reading the Resource, and nothing of the lookup reaches the response. A segment that is not a Slug (`%40home`, `a.b`) can never name a View, so it is not looked up. `QUERY` on a Resource stays 405 with `Allow`, and with `queryMethod: false` it never runs a View.
- Parameters (HTTP_VIEW_PARAMS, HTTP_VIEW_PARAM_VALUES): query string keys equal to a parameter the View declares are View parameters (`?year=2026`); the other keys are conditions, combined with `@q` and the `QUERY` body as for `list`. Each value is read as an UnQuery value (`2026` a number, `"2026"` a string, `{"$date":"..."}` a `Date` with an ECSON codec), then converted by the engine with the View's `params` (an ISO date string reaches an `estype: "date"` parameter as a `Date`). An operator (`year=>3`), a value UnQuery cannot read, or a parameter given twice (S80) is 400 `INVALID_INPUT`, rule HTTP_VIEW_PARAM_VALUES.
- Responses: `listByView` answers as `list` (200, pagination links that keep the parameters, `Accept-Query`, `Matched-Count`). A View with a `schema` adds `Link: <https://api.example/orders/@views/by-year>; rel="describedby"` (HTTP_VIEW_DESCRIBEDBY), absolute like the pagination links and after them.
- Raw schema (HTTP_VIEW_SCHEMA_RAW): `GET /:collection/@views/:view` whose `Accept` prefers `application/schema+json` (as for `/@schema`, D151) answers the View's `schema`, compiled, as plain JSON with `Content-Type: application/schema+json` and `Vary: Accept`; a View without `schema` is 404 `NOT_FOUND`, `target: "schema"`.

### Async extension

When `async` is among the Server's extensions (`createCrudServer({ extensions: [asyncOperations()] })`, `@crud-api/async`), the adapter maps HTTP section 6 (D172, D173); without it `Prefer: respond-async` is an unknown preference, `Expect` is ignored and `/@operations/:id` keeps its Base routing (a Collection that does not exist).

```ts
import { asyncOperations } from "@crud-api/async";
import { generateWebhookKeys } from "@crud-api/http/webhooks";

const server = createCrudServer({ provider, extensions: [asyncOperations()] });
const { secretKey, publicKey } = await generateWebhookKeys(); // keep secretKey secret; publish publicKey (whpk_...)
const handle = createFetchHandler(server, { callbacks: { allowedHosts: ["hooks.example.com"], secretKey } });

Bun.serve({ fetch: handle }); // or Deno.serve(handle), or any Web Fetch host
```

- Declaration (HTTP_ASYNC_PREFER, HTTP_ASYNC_EXPECT): `Prefer: respond-async` asks for asynchronous processing (`meta.async = "prefer"`); the preference parameter `Prefer: respond-async; async=require` (value matched exactly, S96) or `Expect: 202-accepted` (read in a comma-separated, case-insensitive list) requires it (`"require"`) and wins over `Prefer` alone. A failed negotiation (ASYNC_SERVER_MATRIX: `require` on an operation that runs only synchronously, or nothing declared on one that runs only asynchronously, S90) has the `NEGOTIATION` code, with `417 Expectation Failed` when the request sent `Expect: 202-accepted` and `400` otherwise (HTTP_ASYNC_417, S96). Failures found before the accept (a missing Collection, a bad body, authorization) answer at once, as for a synchronous request (S87).
- Accepted (HTTP_ASYNC_202, HTTP_ASYNC_OPERATIONS_PATH): `202 Accepted` with `Operation-ID`, `Location: <origin><basePath>/@operations/<id>` (absolute), `CRUD-Specs`, `Correlation-ID`, the `Warning` field of the Warnings found before the accept, `Preference-Applied: respond-async` when `Prefer` asked for it, and the pending body below. The request body is never stored: the state keeps the JSON the response needs (`meta.asyncContext`).
- Operation URL: `GET` and `HEAD` on `/@operations/:id`, looked up through `server.operations.get` with the principal of the `meta` option, so `authorize` sees a `get` of `@operations`; other methods are 405 with `Allow: GET, HEAD`, and `/@operations` alone is 404. An unknown, foreign or expired ID is 404 `NOT_FOUND`, target `operation`.
- Pending (HTTP_ASYNC_POLL_425, HTTP_ASYNC_EXPIRES): `425 Too Early`, `Retry-After` (the state's `pollInterval` in whole seconds, at least 1), `Expires` (IMF-fixdate of `expiresAt`), `Cache-Control: no-cache` and the body `{ "status": "pending", "progress"?: { "done", "total"? }, "expiresAt": "<ISO 8601>" }`.
- Completed (HTTP_ASYNC_POLL_DONE): the status, header fields and body of the synchronous response, rendered again by `toResponse` from the stored result, plus `Expires`; `HEAD` drops the body. `Correlation-ID` is the poll's own when the poll sends one, else the original request's (S95). A state accepted over MCP is replayed as its operation on the poll URL.
- Server-Sent Events (HTTP_ASYNC_SSE): `GET` whose `Accept` names `text/event-stream` with at least the weight of ECSON and JSON answers `200 text/event-stream`: a `progress` event (`{"done","total"}`) for the current progress and each change, then one `done` event whose data is the completed state as in a callback (`{"operationId","status","headers","body"}`), and the stream ends. The stream also re-reads the state every `pollInterval`, so it ends at completion or expiry even when the operation runs in another process; each such re-read of a pending state sends the comment line `: keep-alive`, so proxies do not close a silent stream.
- Callbacks (HTTP_ASYNC_CALLBACK_HEADERS, HTTP_ASYNC_CALLBACK_PAYLOAD, HTTP_ASYNC_CALLBACK_RETRIES, HTTP_ASYNC_CALLBACK_LARGE), with the `callbacks` option: a request that asks for asynchronous processing may send `Callback` (and `Callback-Error` for failures) with an absolute `http` or `https` URL. When the operation completes, the Server `POST`s `{ "type": "crud.operation.succeeded" | "crud.operation.failed", "timestamp", "data": { "operationId", "status", "headers", "body" } }` to it, `headers` being every field of the completed response with lowercase names (S91) and `body` its body as sent (`null` without one; left out with `"truncated": true` above `maxBodyBytes`). `Location` is still sent, so polling keeps working (ASYNC_CALLBACK_POLL_FALLBACK). A `2xx` ends the delivery; `410` stops it and every later one to that URL; any other answer, a network error or a timeout is retried after `Retry-After` when the receiver sends one (delta-seconds or an IMF-fixdate, at most the largest delay of `retryDelays`; another form is ignored), else after the next delay of `retryDelays` with a jitter in [0.8, 1.2). Redirects are not followed. Nothing of a failed delivery reaches the Client or the state.
- Callback URLs and request forgery (Async section 1.4, S92): a URL that does not parse, is not `http` or `https`, or whose host is not in `allowedHosts` is `400` `INVALID_INPUT`, rule ASYNC_CALLBACK_URL, before anything runs. `allowedHosts` entries are host names, optionally with a port (`hooks.example.com:8443`, IPv6 in brackets), compared case-insensitively; an entry without port takes any port. The check is by name only: a listed name that resolves to an internal address (DNS rebinding) is not caught, so list only hosts you control, or resolve and filter in a `fetch` of your own. Without the `callbacks` option `Callback` and `Callback-Error` are ignored. With it, they are checked whenever the request asks for asynchronous processing (`Prefer: respond-async` or `Expect: 202-accepted`), even when the operation then runs synchronously (it runs only synchronously, or a preference falls back), so an unacceptable URL is `400` there too; a run that turns out synchronous sends no callback, the response being the outcome. A request that asks for nothing has them ignored.
- Signatures (HTTP_ASYNC_STANDARD_WEBHOOKS, D171, D338): each attempt carries `webhook-id` (the Operation ID), `webhook-timestamp` and `webhook-signature` as Standard Webhooks defines them. The signature is `v2a` with `secretKey` (`whsk_`, Ed25519; Standard Webhooks revision 3d65b18: Ed25519 over the SHA-256 of `endpoint_id.msg_id.timestamp.payload`); `v1a`, deprecated by Standard Webhooks, is never sent (S88). The Server does not sign with `v1`: one `whsec_` secret shared by every receiver let each receiver forge callbacks to the others, so `secret` is a `TypeError` since D338. The endpoint ID binds the callback URL and the Client that named it: `callbacks.endpointId(url, principalKey)`, by default `webhookEndpointId(url, principalKey)`, `ep_` and the base64url SHA-256 of `new URL(url).href`, preceded by the principal key and a line feed when the request has one (`principalKey`, below). So a delivery signed for one URL fails at another, and a Client that names another Client's URL gets deliveries that fail there. The `202` sends the endpoint ID of each callback URL in `Callback-Endpoint-Id` and `Callback-Error-Endpoint-Id`, and the client returns them as `operation.callbackEndpointId` and `operation.callbackErrorEndpointId`; a receiver keeps the one of the request it made. Without a principal key the ID is the URL's alone, as before D338, and binds nothing more: give `principalKey` when principals are not strings. How Clients obtain the verification key: the Server's operator generates the pair with `generateWebhookKeys()` (or derives the public key of an existing secret key with `publicKeyOf(secretKey)`) and publishes the public key `whpk_...` to Clients out of band, in the API's documentation or developer portal; receivers verify with `verifyWebhook({ headers, body, publicKeys: [publicKey], endpointId })`.
- `callbacks` options: `allowedHosts` (required), `secretKey` (required; checked at construction: prefix, base64 and a 32-byte seed, `TypeError` otherwise; `secret` is a `TypeError`, D338), `endpointId` (above), `maxBodyBytes` (default 65,536), `retryDelays` (ms; default the Standard Webhooks schedule 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 14 h, 20 h, 24 h), `timeout` (ms per attempt, default 15,000), `maxPending` and `maxPendingPerPrincipal` (the deliveries in progress at once, attempts and waits between retries included, in total and per principal key; default 1,000 and 100; a completed state past either is not sent, and the Client reads it from the operation URL: ASYNC_CALLBACK_LIMIT, D330), `principalKey` (the key of `meta.principal` that `maxPendingPerPrincipal` counts by and the endpoint ID binds; default the principal when it is a string), and `fetch`, `sleep`, `clock`, `random` to inject the network, the waits, the time and the jitter (tests).
- `waitUntil`: the in-process runner of `@crud-api/async` keeps the run and its callbacks in a promise; pass the host's `waitUntil` as `meta.waitUntil` through the `meta` option (`meta: (request) => ({ waitUntil })`, with the `waitUntil` of the request's context, for example kept in a `WeakMap` from the request) so a serverless host does not stop before the state is stored and the callbacks are sent. The default retry schedule spans about three days (272,105,000 ms, 75.6 hours, before the jitter), which such hosts may cut short.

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

`async: "require"` (below) sends `Prefer: respond-async; async=require`, which every runtime's `fetch` sends (S96); `requireAsyncWith: "expect"` sends `Expect: 202-accepted` instead, which Node's built-in `fetch` (undici) refuses to send.

`maxResponseBytes` (default 67,108,864, 64 MiB) bounds the response body the client reads, for every call, `operation()`, `wait()` and the error body of `watch()`: the body is read in chunks and cancelled past the limit (or refused at once when `Content-Length` says more), and the call rejects with a `CrudError` `INTERNAL` with `data.maxResponseBytes` (D331), so a Server cannot make the client hold a body of any size.

### Methods

`get(collection, id)`, `list(collection, options)`, `create(collection, resources)`, `clone(collection, id, patch?)`, `patchById`, `patchByQuery(collection, query, patch)`, `replaceById(collection, id, resource)`, `replaceByQuery(collection, query, resource)`, `deleteById`, `deleteByQuery(collection, query)`, `listByView(collection, view, options)`. A query is `{ conditions?: { field: valueText }, q?: text }` (`q: "{}"` says every Resource); a patch is `{ type: "merge-patch", doc }` or `{ type: "json-patch", ops }`. Every method takes call options: `return` (`Prefer: return`), `strict`, `require`, `correlationId`, `fields`, `expand` (`@expand`, a field list like `fields`: for a Server with the Relationships extension, on `get` and `list`; elsewhere the Server answers a `PARAM_IGNORED` Warning), `derive` (`@derive=true` or `false`: for a Server with the Schema extension, on `create`, `replaceById` and `replaceByQuery` of `@schema`; on another Collection the Server answers `INVALID_INPUT`, on another operation a `PARAM_IGNORED` Warning), `custom` (Custom Parameters), `expectMatch` (`Expect-Match`), `patchRepresentation` (for the patch of `clone`, `patchById` and `patchByQuery`); `list` adds `sort`, `page`, `limit`, `offset`, `cursor`; `listByView` takes the options of `list` plus `params`, the View parameters, each sent in the query string as its ECSON JSON text (so `"2026"` stays a string and a `Date` reads back as one; an `undefined` value is left out), and refuses before sending (`TypeError`) a View or parameter name that is not a Slug and a parameter also given in `conditions`; `async` (`"prefer"` sends `Prefer: respond-async`, `"require"` sends `Expect: 202-accepted`, for a Server with the Async extension) and `callback` (`{ url, errorUrl? }`, sent as `Callback` and `Callback-Error`; the Server checks the hosts) are call options of every method; `replaceById` adds `denyUpsert` (`If-Match: *`); `patchById`, `patchByQuery`, `replaceById`, `replaceByQuery`, `deleteById` and `deleteByQuery` add `ifMatch`, the expected `_meta.hash` or a list of them, sent as strong entity tags in `If-Match` for a Server with the Metadata extension (`412` `PRECONDITION_FAILED` when none matches; `ifMatch` with `denyUpsert` is refused before sending).

### Asynchronous operations

A call accepted to run asynchronously returns `{ ok: true, status: 202, resources: null, operation: { id, location, callbackEndpointId?, callbackErrorEndpointId? }, meta }` (D174; the endpoint IDs of the callback URLs, D338):

```ts
const accepted = await client.deleteByQuery("orders", { conditions: { status: "cancelled" } }, { async: "prefer" });
if (accepted.status === 202 && accepted.operation) {
  const once = await client.operation(accepted.operation.location); // { pending: true, progress?, expiresAt?, retryAfter? } or the result
  const result = await client.wait(accepted.operation.id, { maxPolls: 60 }); // the ClientResult of the completed operation
  for await (const event of client.watch(accepted.operation.id)) console.log(event); // { type: "progress", progress } ... { type: "done", status, headers, body }
}
```

- `operation(idOrLocation, { as?, signal?, correlationId? })` polls once: a `425` gives `{ pending: true, progress?, expiresAt?, retryAfter? }` (`retryAfter` in seconds), anything else the `ClientResult` of the replayed response, decoded as for a synchronous call (`ok: false` for a failed operation and for `NOT_FOUND`). `idOrLocation` is the `Location` of the `202` (an absolute URL, sent as it is: pass only a URL the Server gave) or an Operation ID under `baseUrl`. `as` (`"resource"`, `"list"`, `"none"`) shapes `resources` as the original method would.
- `wait(idOrLocation, { signal?, sleep?, maxPolls?, as?, correlationId? })` polls until the operation is done, sleeping `Retry-After` seconds between polls (1 s when absent), and throws an `Error` after `maxPolls` pending polls (default unlimited) or the signal's reason when aborted.
- `watch(idOrLocation, { signal?, maxEventLength? })` reads the Server-Sent Events stream as an async iterable of `progress` and `done` events, and ends after `done`; leaving the loop closes the stream. An event longer than `maxEventLength` characters (default 16,777,216, the unfinished line and its `data` lines together) fails the iteration with an `Error`, so a Server that never ends a line cannot grow the client's memory without bound. The `done` body is parsed as JSON (ECSON-decoded when the Server sent ECSON), so plain JSON integers above 2^53 lose precision there.
- Callback receivers: `verifyWebhook` and `WebhookVerificationError` are re-exported from `@crud-api/http/client`:

```ts
import { verifyWebhook, webhookEndpointId } from "@crud-api/http/client";

const endpointId = accepted.operation.callbackEndpointId; // from the 202 of the request that named this URL (D338)
// or, when the request had no principal: await webhookEndpointId("https://hooks.example.com/crud")
const payload = await verifyWebhook({ headers: request.headers, body: await request.text(), publicKeys: ["whpk_..."], endpointId });
// { type: "crud.operation.succeeded", timestamp, data: { operationId, status, headers, body } }; throws WebhookVerificationError otherwise
```

  The payload is parsed with `JSON.parse`, so plain JSON integers above 2^53 in `data.body` lose precision, although the callback body keeps their digits (D173). A receiver that needs exact integers verifies first, then parses the raw `body` it passed in with a parser of its own.

### Results

A call returns `{ ok, status, resources, error?, meta }` and does not throw for an HTTP outcome: a failure is `ok: false` with the Problem Details in `error` (a `STRICT_WARNINGS` one carries its Warnings in `error.warnings`). Warning members whose names do not follow WARN_MEMBER_NAMES are ignored, in `meta.warnings` and in `error.warnings` (D114). `meta` has `specs` (`CRUD-Specs`), `correlationId`, `warnings` (the `Warning` field, with codes the Client does not know kept as they are), `matchedCount`, `modifiedCount`, `upserted` (`replaceById` answered `201`), `nextCursor` (successful `list` only), `links` (`Link` by relation) and `location`; an accepted call adds `operation` (`{ id, location }`) and has `status: 202`. The call throws only for what the Client refuses before sending (an `allow` code that cannot be quoted, an invalid `expectMatch`, a condition key starting with `@`, which would be a control parameter, an `ifMatch` with `denyUpsert` or with a value outside `%x21 / %x23-7E`), for a 2xx answer it cannot read, and for a failure of `fetch` itself. Decisions: D101.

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
- `encodeSpecs(specs)` and `decodeSpecs(text)`: the `CRUD-Specs` and `CRUD-Require` fields, Structured Field Dictionaries of Strings (`base="0.4.0", async="0.3.0"`); `decodeSpecs` fails with `INVALID_INPUT` (rule HTTP_CRUD_REQUIRE) for anything else.
- `correlationIdOf(headers)`: the `Correlation-ID` when it is `uuid-hex`, else the trace-id of a valid `traceparent` (W3C Trace Context) as `uuid-hex`, else undefined.
- `formatLinks(links)` and `parseLinks(link)`: the `Link` field (RFC 8288) of paginated responses.
- `formatHttpDate(ms)`: an IMF-fixdate (`Expires`, D172); `expects202Accepted(expect)`: whether `Expect` holds `202-accepted`; `parsePrefer` reads `respond-async; async=require` as `requireAsync: true`; `prefersEventStream(accept)`: whether `Accept` prefers `text/event-stream` to ECSON and JSON; `formatPreferenceApplied` also writes `respond-async`.
- `parseEntityTags(field)`: an `If-Match` or `If-None-Match` field (RFC 9110 section 8.8.3): `"*"`, a list of `{ opaque, weak }`, or undefined when malformed. `formatEntityTag(opaque)` writes a strong tag, and `isEntityTagText(opaque)` says whether a value can be written (`%x21 / %x23-7E`).
- `JSON_PATCH_TYPE`, `MERGE_PATCH_TYPE`, `ECSON_JSON_PATCH_TYPE` and `ECSON_MERGE_PATCH_TYPE`: the `Content-Type` of the patch types (HTTP_CONTENT_TYPE, HTTP_PATCH_ECSON), also exported by `@crud-api/http` and `@crud-api/http/client`.

The detailed readings of the rules are decision D93 of `docs/decisions.md`; the httpwg suite's results, including the entries the library is known to fail, are D92.

## Webhooks

`@crud-api/http/webhooks` implements the Standard Webhooks signatures of the callbacks (D171) with Web Crypto only, for both sides:

- `generateWebhookKeys(random?)` resolves `{ secretKey: "whsk_...", publicKey: "whpk_..." }`, an Ed25519 pair (32 seed bytes from `random`, default `crypto.getRandomValues`); `publicKeyOf(secretKey)` resolves the public key of a secret key.
- `signWebhook({ id, timestamp, body, secretKey?, endpointId?, secret? })` (a utility: the adapter signs with `v2a` only, D338) resolves the `webhook-signature` value: `v2a,<base64>` with `secretKey` and `endpointId` (non-empty, without `.`), the Ed25519 signature of the 32-byte SHA-256 of `${endpointId}.${id}.${timestamp}.${body}`; `v1,<base64>` with `secret` (`whsec_`, 24 to 64 bytes), the HMAC-SHA256 of `${id}.${timestamp}.${body}`; both separated by a space, `v2a` first. The `v2a` example of the Standard Webhooks specification is a test of this package.
- `webhookEndpointId(url, principal?)` resolves the endpoint ID the adapter uses by default for a callback URL: `ep_` and the base64url, without padding, of the SHA-256 of `new URL(url).href`, or of `${principal}\n${href}` with a principal key (D338).
- `verifyWebhook({ headers, body, publicKeys?, endpointId?, secrets?, tolerance?, now? })` resolves the body parsed with `JSON.parse` when one signature matches a key, the timestamp is within `tolerance` seconds (default 300) of `now()` (default `Date.now`) and the headers are present; otherwise it throws `WebhookVerificationError`. HMAC is compared in constant time, a `webhook-signature` with more than 10 entries is refused (`WebhookVerificationError`, even when a valid signature is among them), unknown versions (`v1a` included) are skipped, `publicKeys` need the `endpointId` the Server gave for the receiver's URL (never one read from the request), and a `tolerance` or `now()` that is not finite fails closed. A malformed configured key is a `TypeError`.

Only `v2a` and `v1` (S88).

## Conformance

`conformance` declares the HTTP Protocol specification `0.4.0` (vector spec id `@crud-api/http`) over the CRUD Base specification `0.4.0`.

```ts
import { conformance } from "@crud-api/http";
```

The package implements every rule of the HTTP specification, those of the Metadata, Relationships, Schema, Views and Async mappings included; 560 end to end vectors (43 of them in `async.json`) (`conformance/vectors/http/`, op `http`, run by the repository runner against `@crud-api/memory`) and 67 header codec vectors (`headers.json`) cover them, and `conformance/COVERAGE.md` lists each rule. The `Warning` and Structured Field codecs also pass the httpwg `structured-field-tests` suite except 52 known serialisation and date entries that none of the codecs reaches (D92).

`@crud-api/http/client` exports the same `conformance` object, which declares the HTTP Protocol specification `0.4.0` the Client speaks (vector spec id `@crud-api/http`) over the CRUD Base specification `0.4.0`. The Client is checked by its own tests against the Server adapter (`createFetchHandler`) in one process; the vectors cover the Server side.

```ts
import { conformance } from "@crud-api/http/client";
```

## Limits

### Server

- Every extension is mapped: Metadata, Relationships, Schema, Views and Async (D125, D134, D151, D163, D172, D173).
- `node:http` servers answer any `Expect` other than `100-continue` with `417` before the handler sees the request, unless the host listens to `checkExpectation`: a Node host that serves this handler through `node:http` (or a framework built on it) and wants `Expect: 202-accepted` to reach the adapter must handle that event and pass the request to its normal request listener. `Prefer: respond-async; async=require` needs nothing (S96).
- Callbacks: `allowedHosts` is checked by host name only (DNS rebinding is not caught); `Retry-After` from a receiver is honoured up to the largest delay of `retryDelays` (one day by default); the URLs that answered `410` are remembered per handler, at most 1000 of them (the oldest forgotten first), so a URL may be called again once forgotten. A request that asks for asynchronous processing of an operation that runs only synchronously still has its `Callback` hosts checked (a refused host is `400`).
- An operation still pending when its process stops stays `425` until it expires (the in-process runner of `@crud-api/async`).
- With Views, each `GET`, `HEAD` or `QUERY` on `/:collection/:slug` runs the engine twice (the View lookup, then the operation), and `authorize` sees the lookup as a `get` of `<collection>/@views`. A host that adds the principal itself between `toOperationRequest` and `execute` must pass it through the `meta` option instead, or the lookup runs without it.
- Request bodies are read whole into memory with no size limit: set one in the host in front of the handler (D95).
- Nesting depth (D108): `application/json` Resource bodies and patch bodies nesting deeper than 1000 levels (the limit ECSON bodies are parsed with) are 400 (`INVALID_INPUT` or `INVALID_PATCH`, `ecsonCode: "DEPTH_LIMIT"`) before the engine runs, and the engine refuses with 400 a Resource it could not answer back inside a list (deeper than 999 levels). Problem Details are written in plain JSON form, so a `bigint` in `data` is a JSON number (D109).
- Routing follows the URL the runtime builds: `URL` removes dot segments (`%2e%2e` included) before the adapter sees the path, and a lowercase `patch` method is uppercased by Bun's `Request` but not by Node's or Deno's (D94).
- `401 Unauthorized` is not produced: `ACCESS_DENIED` answers 403 (S31, D96). A plain JSON body with `$` members is not decoded as ECSON (S36).
- The HTTP specification's gaps and the readings chosen are S25 to S39 in `docs/spec-issues.md` and D93 to D100 in `docs/decisions.md`.

### Client

- Of the extensions, Metadata's `If-Match` (`ifMatch`), Relationships' `@expand` (`expand`), Schema's `@derive` (`derive`) and Async (`async`, `callback`) have an option; the Client does not send `If-None-Match` nor expose `ETag` and `Last-Modified` in `meta` (the `_meta` of the body carries the same values). Views have `listByView`, asynchronous operations `operation`, `wait` and `watch`; the Client does not ask for `application/schema+json`: read the `schema` Field of `@schema` instead.
- A replayed `replaceById` does not set `meta.upserted` (read `status === 201`), and the replay of a last cursor page gives `meta.nextCursor` `undefined`, not `null`.
- No retries and no automatic pagination (redirects are the `fetch` implementation's): `list` returns one page with `meta.nextCursor` and `meta.links`, and the Client cannot tell the last cursor page from a page without pagination (S37).
- Resource bodies are always ECSON (`application/vnd.ecson+json`); `accept: "json"` changes only the Representation asked for. Patches are plain JSON unless `patchRepresentation` is `"ecson"`.
