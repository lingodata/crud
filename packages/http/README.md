# @crud-api/http

The HTTP Protocol adapter of the CRUD API reference implementation (HTTP Protocol specification `0.2.0`, `specs/http`). It maps HTTP requests to the operations of a `CrudServer` from `@crud-api/core` and their results back to HTTP responses, as a standard `fetch` handler that runs on Bun, Deno and Node.

ESM only, requires Node 24 or later (also runs on Bun and Deno): the library uses only standard APIs (`Headers`, `TextEncoder`), no `node:*` module. Apache-2.0.

## Header codecs

The codecs of the header fields of HTTP section 4 are also published alone, as `@crud-api/http/headers`, so HTTP clients share them with the server. Structured Fields (RFC 9651) go through [`structured-headers`](https://github.com/evert/structured-header), tested against the httpwg Structured Field test suite.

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
- `encodeWarnings(warnings)`: the `Warning` field, a Structured Field List of Strings, each the Warning code with a `message` parameter and the other members as String parameters (non-string values with `JSON.stringify`, bigints as decimal text; never throws). Text outside printable ASCII is sent as a Display String, and members whose name is not a Structured Field key are left out (D93). `decodeWarnings(fieldLines)` reads one or several field lines back, keeping unknown codes; a field that is not a Structured Field List fails with `INVALID_INPUT`.
- `encodeSpecs(specs)` and `decodeSpecs(text)`: the `CRUD-Specs` and `CRUD-Require` fields, Structured Field Dictionaries of Strings (`base="0.2.0", async="0.1.0"`); `decodeSpecs` fails with `INVALID_INPUT` (rule HTTP_CRUD_REQUIRE) for anything else.
- `correlationIdOf(headers)`: the `Correlation-ID` when it is `uuid-hex`, else the trace-id of a valid `traceparent` (W3C Trace Context) as `uuid-hex`, else undefined.
- `formatLinks(links)` and `parseLinks(link)`: the `Link` field (RFC 8288) of paginated responses.

The detailed readings of the rules are decision D93 of `docs/decisions.md`; the httpwg suite's results, including the entries the library is known to fail, are D92.

## Fetch handler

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

## Request mapping

`toOperationRequest(server, request, options?)` maps a `Request` to the `OperationRequest` it asks for (HTTP sections 2 to 4), or to the Problem Details response of an early protocol failure: 404 for a path that names no endpoint (or lies outside `basePath`), 405 with `Allow` for a method the endpoint lacks, 400 for a malformed `:id` escape, control parameter, `Expect-Match`, `CRUD-Require`, body or patch, 415 for a body without `Content-Type` or with a media type the endpoint does not take.

```ts
import { HTTP_PROTOCOL, toOperationRequest } from "@crud-api/http";

server.registerProtocol(HTTP_PROTOCOL); // CONDITION_IGNORED (HTTP_CONDITIONS_BY_ID)
const mapping = await toOperationRequest(server, new Request("https://api.example/orders?status=paid&@limit=20"));
if (mapping.kind === "operation") await server.execute(mapping.operation); // list, query { filter }, params { limit: 20 }
else return mapping.response;
```

Options: `basePath` (default `""`), `queryMethod` (accept `QUERY /:collection`, default true) and `json5` (read `application/json` and `application/vnd.ecson+json` bodies as JSON5, default true). `application/json` bodies are plain JSON (`{ "$date": ... }` stays an object), `application/vnd.ecson+json` bodies are decoded with the Server's codec. Unknown `@` keys and ignored conditions become request Warnings. The readings of the rules are decisions D94 (routing) and D95 (request mapping).

## Conformance

`conformance` declares the HTTP Protocol specification `0.2.0` (vector spec id `@crud-api/http`) over the CRUD Base specification `0.2.0`.

```ts
import { conformance } from "@crud-api/http";
```

The package implements all the Base rules of the HTTP specification; 305 end to end vectors (`conformance/vectors/http/`, op `http`, run by the repository runner against `@crud-api/memory`) and 65 header codec vectors (`headers.json`) cover them, and `conformance/COVERAGE.md` lists each rule. The `Warning` and Structured Field codecs also pass the httpwg `structured-field-tests` suite except 52 known serialisation and date entries that none of the codecs reaches (D92).

## Limits

- Only the Base Specification is mapped. The HTTP mapping rules of the extensions (Async, Metadata, Relationships, Schema, Views) are deferred: `@expand`, `@derive`, entity tags, `Prefer: respond-async` and the `/@schema` family are ignored or answered as for any unknown name (D100).
- Request bodies are read whole into memory with no size limit: set one in the host in front of the handler (D95).
- Nesting depth (D108): `application/json` Resource bodies and patch bodies nesting deeper than 1000 levels (the limit ECSON bodies are parsed with) are 400 (`INVALID_INPUT` or `INVALID_PATCH`, `ecsonCode: "DEPTH_LIMIT"`) before the engine runs, and the engine refuses with 400 a Resource it could not answer back inside a list (deeper than 999 levels). Problem Details are written in plain JSON form, so a `bigint` in `data` is a JSON number (D109).
- Routing follows the URL the runtime builds: `URL` removes dot segments (`%2e%2e` included) before the adapter sees the path, and a lowercase `patch` method is uppercased by Bun's `Request` but not by Node's or Deno's (D94).
- `401 Unauthorized` is not produced: `ACCESS_DENIED` answers 403 (S31, D96). A plain JSON body with `$` members is not decoded as ECSON (S36).
- The HTTP specification's gaps and the readings chosen are S25 to S39 in `docs/spec-issues.md` and D93 to D100 in `docs/decisions.md`.
