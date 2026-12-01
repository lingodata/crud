# @crud-api/conformance

The conformance kit of the CRUD API reference implementation: the host value description language of the family's common vector format, the comparisons of actual outputs with what a vector case expects, and the runner of engine cases (`execute`) against any provider with a testing harness. Provider packages use it to check themselves against the CRUD Base vectors; the vectors of the Protocol adapters (`@crud-api/http`, `@crud-api/mcp`) reuse it to seed providers and compare results.

ESM only, requires Node 24 or later (also runs on Bun and Deno): the library uses only standard APIs, no `node:*` module and no file system access, so it runs under any test runner. Apache-2.0.

## Description language

```ts
import { fromDescription, hostEquals, matches, matchesJson, toDescription } from "@crud-api/conformance";

const value = fromDescription({ type: "object", value: { _id: "a", at: { type: "date", value: "2025-01-01T00:00:00.000Z" } } });
matches(value, { type: "object", value: { _id: { type: "match", kind: "any" }, at: { type: "date", value: "2025-01-01T00:00:00.000Z" } } }); // true
```

- `fromDescription(d, options?)` builds the host value a description names (common format, section 4); `toDescription(value, options?)` is its inverse, best effort for values outside the language (for failure messages).
- `hostEquals(a, b, options?)` is the structural equality of host values (NaN equals NaN, `-0` differs from `0`, objects by members in any order, arrays, sets and maps in order, Temporal by kind and text, unknown tags by tag and raw JSON).
- `matches(actual, d, options?)` compares a host value with a description in which matchers (`{ "type": "match", "kind": "uuidv7" | "uuid-base64url" | "crc32-base64url" | "any" }`, `MATCHER_KINDS`, `matchesKind`) may appear at any depth; `matchesJson(actual, expected)` does the same for plain JSON (meta members, error data).
- `options.codec`: the Server codec of a case (`options.server.codec`). An `unknown` description whose tag the codec knows builds the codec's host value (`$rel` with `@ecson/references` builds a `Rel`), and host values of the codec's extension types are equal when the codec encodes them to the same typed value.

## Comparisons

`compareExpect`, `compareMeta` (a subset, except `warnings`: omitted means none), `compareError` (`code` and `rule`, `target` and a subset of `data` when listed) and `warningsMatch` (a multiset of `{ code, ...members }`, `message` never compared) throw a `ConformanceMismatch` when the actual output does not match. Bugs of the case itself (an invalid option) are plain `Error`s.

## Engine cases

```ts
import { runEngineCase, providerConfigOf } from "@crud-api/conformance";

await runEngineCase(testCase, file, createMyProvider(providerConfigOf(testCase)));
```

- `runEngineCase(testCase, file, provider, { extensions? })` runs one `execute` case: it seeds `fixtures` through `provider.testing.seed` (with the Collection info of `options.provider.collections`: `key`, `atomic`, `idKinds`), builds the server from `options.server` (the codec by name: `"references"`), `options.clock`, `options.ids` and a deterministic random source, runs the request and compares `result`, `meta` and `state` (read through `provider.testing.snapshot`), or the expected `error`. It resolves when the case passes and throws a `ConformanceMismatch` otherwise.
- `prepareEngineCase(testCase, file, provider, { extensions? })` does the first half: it returns `{ server, provider, descriptionOptions, internalErrors, compareState(expectedState, ordered, where?) }`, so a Protocol vector can drive the server through its adapter and compare the Collections afterwards.
- The provider must be fresh for each case and honour `options.provider` (`ProviderConfig`, plain JSON); translating it is the provider's business. `keySpecOf` reads a `key` written as `"_id"` or a list of field path texts.

The vector format, the operations and their options are documented in `conformance/README.md` of the repository.

## Conformance

`conformance` declares the kit: the CRUD Base specification `0.2.0` and the vector file format `1` (the family's common format with the CRUD additions).

```ts
import { conformance } from "@crud-api/conformance";
```
