# @crud-api/client-http

HTTP client of the CRUD API reference implementation (HTTP Protocol specification `0.2.0`, `specs/http`): one method per Base operation, built on the standard `fetch`. ESM only, requires Node 24 or later (also runs on Bun and Deno); the library uses only standard APIs, no `node:*` module. Apache-2.0.

It shares the header codecs of `@crud-api/http/headers` with the Server adapter and never imports the Server modules.

```ts
import { createHttpClient } from "@crud-api/client-http";

const client = createHttpClient({ baseUrl: "https://api.example.com/v1", strict: { allow: ["LIMIT_REDUCED"] } });

const page = await client.list("orders", { conditions: { status: "paid", total: ">100" }, sort: "-createdAt", limit: 20 });
if (page.ok) console.log(page.resources, page.meta.matchedCount, page.meta.links.next);
else console.error(page.error?.code);
```

## Options

- `baseUrl`: where the API lives, with its path prefix if any.
- `fetch`: `(request: Request) => Promise<Response>`, default the global `fetch`. A Server handler fits, so a test runs both sides in one process: `fetch: createFetchHandler(server)`.
- `accept`: `"ecson"` (default, `application/vnd.ecson+json`) or `"json"` (`application/json`, plain JSON Representation of the response). Request bodies are always ECSON.
- `codec`: the ECSON codec of the bodies; default the core type set. `Date` and `bigint` make a round trip.
- `require`: `CRUD-Require` of every request, specification name to range.
- `strict`: `true` is `Prefer: handling=strict`, `{ allow: [codes] }` adds the `allow` parameter, `false` is `handling=lenient`.
- `correlationId`: where a request's `Correlation-ID` comes from; default a new UUIDv7 per request.

## Methods

`get(collection, id)`, `list(collection, options)`, `create(collection, resources)`, `clone(collection, id, patch?)`, `patchById`, `patchByQuery(collection, query, patch)`, `replaceById(collection, id, resource)`, `replaceByQuery(collection, query, resource)`, `deleteById`, `deleteByQuery(collection, query)`. A query is `{ conditions?: { field: valueText }, q?: text }` (`q: "{}"` says every Resource); a patch is `{ type: "merge-patch", doc }` or `{ type: "json-patch", ops }`. Every method takes call options: `return` (`Prefer: return`), `strict`, `require`, `correlationId`, `fields`, `custom` (Custom Parameters), `expectMatch` (`Expect-Match`); `list` adds `sort`, `page`, `limit`, `offset`, `cursor`; `replaceById` adds `denyUpsert` (`If-Match: *`).

## Results

A call returns `{ ok, status, resources, error?, meta }` and does not throw for an HTTP outcome: a failure is `ok: false` with the Problem Details in `error` (a `STRICT_WARNINGS` one carries its Warnings in `error.warnings`). `meta` has `specs` (`CRUD-Specs`), `correlationId`, `warnings` (the `Warning` field, with codes the Client does not know kept as they are), `matchedCount`, `modifiedCount`, `upserted` (`replaceById` answered `201`), `nextCursor` (successful `list` only), `links` (`Link` by relation) and `location`. The call throws only for what the Client refuses before sending (an `allow` code that cannot be quoted, an invalid `expectMatch`, a condition key starting with `@`, which would be a control parameter), for a 2xx answer it cannot read, and for a failure of `fetch` itself. Decisions: D101.

## Conformance

`conformance` declares the HTTP Protocol specification `0.2.0` the Client speaks (vector spec id `@crud-api/http`) over the CRUD Base specification `0.2.0`. The Client is checked by its own tests against the Server adapter (`createFetchHandler`) in one process; the vectors cover the Server side.

```ts
import { conformance } from "@crud-api/client-http";
```

## Limits

- Only the Base Specification: the extension parameters (`@expand`, entity tags, `@derive`, Views, asynchronous operations) have no method or option (`replaceById` takes `denyUpsert`, the `If-Match: *` of the Base).
- No retries and no automatic pagination (redirects are the `fetch` implementation's): `list` returns one page with `meta.nextCursor` and `meta.links`, and the Client cannot tell the last cursor page from a page without pagination (S37).
- Request bodies are always ECSON (`application/vnd.ecson+json`); `accept: "json"` changes only the Representation asked for.
