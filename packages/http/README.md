# @crud-api/http

The HTTP Protocol adapter of the CRUD API reference implementation (HTTP Protocol specification `0.2.0`, `specs/http`). It will map HTTP requests to the operations of a `CrudServer` from `@crud-api/core` and their results back to HTTP responses, as a standard `fetch` handler that runs on Bun, Deno and Node. This version ships the header codecs and the request mapping; the response mapping and the handler come next.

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
- `encodeWarnings(warnings)`: the `Warning` field, a Structured Field List of Strings, each the Warning code with a `message` parameter and the other members as String parameters (non-string values with `JSON.stringify`). Text outside printable ASCII is sent as a Display String, and members whose name is not a Structured Field key are left out (D93). `decodeWarnings(fieldLines)` reads one or several field lines back, keeping unknown codes; a field that is not a Structured Field List fails with `INVALID_INPUT`.
- `encodeSpecs(specs)` and `decodeSpecs(text)`: the `CRUD-Specs` and `CRUD-Require` fields, Structured Field Dictionaries of Strings (`base="0.2.0", async="0.1.0"`); `decodeSpecs` fails with `INVALID_INPUT` (rule HTTP_CRUD_REQUIRE) for anything else.
- `correlationIdOf(headers)`: the `Correlation-ID` when it is `uuid-hex`, else the trace-id of a valid `traceparent` (W3C Trace Context) as `uuid-hex`, else undefined.
- `formatLinks(links)` and `parseLinks(link)`: the `Link` field (RFC 8288) of paginated responses.

The detailed readings of the rules are decision D93 of `docs/decisions.md`; the httpwg suite's results, including the entries the library is known to fail, are D92.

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
