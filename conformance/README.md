# Conformance vectors

Language-independent test vectors for the CRUD API specifications (`specs/`).

This repository follows the family's **common vector format, version 1**, owned by ECSON: [ecson/conformance/README.md](https://github.com/lingodata/ecson/blob/main/conformance/README.md). That document defines the files, the cases, `name`, `rule`, `op`, `input`, `expect`, `error.rule`, `options`, `requires`, `note`, the host value description language (its section 4), the comparison of JSON texts and of host values, and the capabilities (`requires`). This document does not repeat any of it: it only lists the **CRUD additions**.

## 1. Spec ids

`spec` of a vector file is one of these ids, and `specVersion` is the version of that specification the vectors follow:

- `crud-base`: Base Specification (`specs/base`), version `0.2.0`.
- `@crud-api/async`: Asynchronous Operations Extension (`specs/async`), version `0.1.0`.
- `@crud-api/metadata`: Resource Metadata Extension (`specs/metadata`), version `0.1.0`.
- `@crud-api/relationships`: Relationships Extension (`specs/relationships`), version `0.1.0`.
- `@crud-api/schema`: Schema Extension (`specs/schema`), version `0.1.0`.
- `@crud-api/views`: Views Extension (`specs/views`), version `0.1.0`.
- `@crud-api/http`: HTTP Protocol (`specs/http`), version `0.2.0`.
- `@crud-api/mcp`: MCP Protocol (`specs/mcp`), version `0.2.0`.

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

`error` is `{ rule, code, target?, data?, state? }`:

- `rule`: the rule code the failure is attributed to (the `rule` of the error the implementation raises).
- `code`: the CRUD error code (`INVALID_INPUT`, `NOT_FOUND`, `CONFLICT`, ...). It replaces the `category` of the common format, which these vectors do not use.
- `target`: the target of a `NOT_FOUND` error (`collection`, `resource`, ...). Compared only when listed.
- `data`: a subset of the extra Problem Details members of the error (`unqueryCode`, `supported`, `warnings`, ...). Only the listed members are compared. `warnings` is compared like the Warnings of `meta` (section 4): as a multiset of `{ code, ...members }` objects.
- `state`: the Collections after the failed case (same shape as `expect.state`, section 4), for cases that check that a failed write left nothing behind.

Messages are never compared. `error.rule` and the rules in `rule` both count for coverage.

## 3. Fixtures

`fixtures` (member of a case) is the state of the Collections before the case, seeded into the provider under test:

```json
"fixtures": { "orders": [ { "type": "object", "value": { "_id": "a", "total": 10 } } ] }
```

Each Collection slug maps to a list of Resources written in the host value description language. Collections not listed do not exist (unless the provider creates them implicitly).

## 4. Results of `execute` (engine cases)

`expect` of an engine case is `{ result, meta, state? }`:

- `result`: the described Result: one Resource for `get`, a list of Resources for `list` and for writes, `null` when no Resources are returned (minimal returns, deletes). Compared with the structural comparison of the description language, matchers included (section 5).
- `meta`: the expected `ResultMeta` as plain JSON. It is compared as a **subset**: only the listed members are compared (`matchedCount`, `modifiedCount`, `upserted`, `nextCursor`, `hasNext`, `representation`, `specs`, `correlationId`, ...). Matcher objects are allowed as values. The exception is `warnings`:
  - when omitted, **no Warnings must be reported**;
  - when present, the reported Warnings must match exactly as a **multiset** of `{ code, ...members }` objects: the `message` is never compared, listed members are compared, unlisted members are ignored.
- `state`: optional; the full state of the listed Collections after the case (`{ "orders": [<description>, ...] }`, Resources in the description language). Collections not listed are not compared. Resources of a Collection are compared ignoring order, unless `expect` also has `"ordered": true` (`{ "result": ..., "meta": ..., "state": ..., "ordered": true }`), which makes `state` order-sensitive; `error` accepts the same member for `error.state`.

## 5. Matchers

For values the implementation chooses, a description may be a matcher (proposed upstream to the format owner, since it is general):

- `{ "type": "match", "kind": "uuidv7" }`: a UUID in lowercase hex `8-4-4-4-12`, version nibble `7`, variant `10xx`.
- `{ "type": "match", "kind": "uuid-base64url" }`: 22 characters of `[A-Za-z0-9_-]` that decode to 16 bytes (canonical, without padding).
- `{ "type": "match", "kind": "crc32-base64url" }`: 6 characters of base64url without padding that decode to 4 bytes.
- `{ "type": "match", "kind": "any" }`: any value.

Matchers appear in `expect`, `error.data` and `meta`, at any depth. They are never valid in `input` or `fixtures`, which build values.

## 6. Options

`options` of a case (all optional):

- `clock`: the injected clock, an ISO 8601 instant string or epoch milliseconds. Every time the engine reads, such as the timestamp of generated UUIDv7 IDs, comes from it.
- `ids`: a list of IDs the injected ID source hands out in order, for cases that need exact generated values. Without it, cases use matchers.
- `provider`: capability options passed to `createMemoryProvider` (operators, pagination, sort, transactions, conditional writes, ID kinds, ...).
- `server`: options passed to `createCrudServer`: `limits`, `customParams`, `specs`, ...

## 7. Operations

- **Pure** (no provider): `parseFieldList`, `normalizeProjection`, `applyProjection`, `sortCompare`, `sortKeys`, `negotiateRepresentation`, `negotiateQueryFormat`, `negotiateSpecs`, `strictPolicy`, `checkCode`, `jsonPatch`, `mergePatch`, `uuidv7`, `uuidBase64url`, `formatCompositeId`, `parseCompositeId`, `normalizePagination`, `parseSearchQuery`, `problemDetails`. The `input` and `expect` of each are documented in the vector files of that operation (`conformance/vectors/<spec>/*.json`, title and `note` members); a table of the pure operations will be added to this section when their vectors are written.
- **Engine**: `execute`, run against `@crud-api/memory` seeded with `fixtures`.
- **Later phases**: `http` (phase 4) and `mcp` (phase 5).

| `op` | `input` | `expect` / `error` |
|---|---|---|
| `execute` | An `OperationRequest` as JSON: `{ operation, collection, id?, resources?, resource?, patch?, newId?, query?, params?, meta? }`. Resources and values inside it use the description language. | `{ result, meta, state? }` (section 4), or `error` (section 2). |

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
    http/*.json                    @crud-api/http
    mcp/*.json                     @crud-api/mcp
  runner/                          loaders, description language, registry, tests
  third-party/                     vendored suites, never read as vectors
```

`not-testable.json` has three maps from rule code to a reason: `notTestable` (process rules and design advice, client-side rules, no vector can check them), `unsupported` (optional rules this implementation does not support) and `deferred` (rules covered by a later phase, for example `"phase 4: HTTP adapter"`).

`third-party/structured-field-tests/` is the httpwg `structured-field-tests` suite, vendored unchanged (see its `README.md`). The header tests of the HTTP adapter use it; the vector loader ignores it.

## 9. Running

```sh
bun run conformance          # Node (node --test)
bun run conformance:bun      # Bun
bun run conformance:deno     # Deno
bun run coverage             # regenerate conformance/COVERAGE.md
bun run coverage:check       # fail when COVERAGE.md is stale
```

The runner validates every vector file (format, spec id, unique case names, rule codes that exist in `specs/`), runs each case through the registered operation and reports skipped cases (operation not registered, missing capability) with their reason. Commit `COVERAGE.md` together with the vectors that change it.
