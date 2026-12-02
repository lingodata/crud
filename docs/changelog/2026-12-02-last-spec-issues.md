# 2026-12-02: the last open spec issues (S08, S12, S26, S42)

## Summary

The author decided the four items the triage left open (`docs/changelog/2026-12-02-spec-issues-triage.md`). Their choices became text of the specs, the reference implementation follows them, and every item of `docs/spec-issues.md` is now resolved. The packages move to 0.2.0, not published.

## Specification changes

The specs have 336 rules (Base 120, HTTP 75, MCP 35); six are new and no code was renamed.

- **S08, sorting through arrays.** New Base `SORTING_ARRAY_PATH`: a path with an index (UnQuery `PATH_INDEX`, `items[0].price`) sorts by the selected element; a path that crosses an array without an index gives a missing value, sorted as `null` (`SORTING_NULLS`), and the new `SORT_ARRAY_PATH` Warning (member `field`), once per operation for each path, counting every matched Resource, not only the page. Nobody computes a minimum or a maximum. `FIELD_LIST_NO_INDEX` allows indexes in the Sorting Parameter only.
- **S12, Resource IDs.** New Base `ID_STRING`: a simple Resource ID is any non-empty string without control characters (Unicode `Cc`), so `São Paulo` is valid; `ID_SLUG` becomes SHOULD. New `ID_INVALID`: an invalid ID (empty, with a control character, not a string) is `INVALID_INPUT` in every operation; a valid ID the Server cannot give to a new Resource is `NEGOTIATION` (`RES_NO_IDS`). New `ID_COMP_KEY_TEXT`: only the Collection's key decides whether an ID text is composite, so `a=1&b=2` is one string in a Collection keyed by `_id`. `ID_UUID_BASE64URL`: a Collection represents its UUIDs in one format; the other format is a different ID. HTTP `HTTP_PATH_ID_ENCODING` spells out percent-encoding (RFC 3986), with a leading `@` as `%40`, so a literal `@` segment stays reserved. The terminology, the error table and the `RES_NO_IDS` text follow.
- **S26, Warning member names.** New Base `WARN_MEMBER_NAMES`: names other than code and message use lowercase ASCII letters, digits, `_` and `-`, starting with a letter (valid RFC 9651 keys), the same in every Protocol; Servers and extensions never produce other names, Clients ignore them; values stay free. `HTTP_WARNING_DATA` carries members under the same names.
- **S42, typed values in HTTP patches.** New HTTP `HTTP_PATCH_ECSON` (MAY): `application/vnd.ecson.json-patch+json` and `application/vnd.ecson.merge-patch+json`, read as ECSON as in MCP (`MCP_ARGS_ECSON`, unchanged); the plain patch types stay plain JSON; a Server without them answers `415`. The names follow the RFC 6838 vendor tree, like `application/vnd.ecson+json`. `HTTP_CONTENT_TYPE`, `HTTP_JSON5_INPUT` and `HTTP_CLONE` follow. The example corrects a first draft: a plain patch with a `$date` member fails with `INVALID_PATCH` (Base `PATCH_RESULT`), not `INVALID_INPUT`.

## Code changes

- **Sorting (D112):** `parseFieldList` takes `{ indexes: true }` for `sort` only; `SortPath` keeps indexes; an index on a non-array or out of range is missing, a name after an array is missing, a path that ends at an array is the whole array. The memory provider reports `SORT_ARRAY_PATH` from `find` over every matched Resource; `WarningSink` keeps it once per `field` (a `list` may run a second `find`, D64). HTTP `@sort` and MCP `sort` accept indexes.
- **Resource IDs (D113):** `isIdString`, `assertValidId` with rule `ID_INVALID`, a new ID kind `string`; the memory provider accepts any valid ID by default and still generates UUIDv7 in `uuid-hex`; `idKinds: ["uuid-hex"]` keeps a UUID Collection (a name fails with `NEGOTIATION` on create, finds nothing on lookups). Invalid IDs in patches and in `replaceByQuery` replacements are now `INVALID_INPUT` (before: `INVALID_PATCH` and an `ID_IGNORED` Warning). The HTTP client refuses empty IDs and lone surrogates before sending; routes decode `%C3%A3`, `%40` and `%2F`, and refuse invalid UTF-8 and control characters. D73 is replaced by D113.
- **Warning names (D114):** `WarningSink.warn`, the single point every Warning passes through, leaves out members with invalid names; `isWarningMemberName` is exported; the HTTP header codec and client use the same rule; the conformance kit fails any reported Warning with an invalid member name.
- **ECSON patches (D115):** `decodePatch` in core, shared by MCP and HTTP; the HTTP Server accepts both types on `PATCH` and `clone` (option `ecsonPatch`, default on), with `Accept` and `Accept-Patch` on a patch `415`; the client sends them with `patchRepresentation: "ecson"` (default `"json"`); constants `JSON_PATCH_TYPE`, `MERGE_PATCH_TYPE`, `ECSON_JSON_PATCH_TYPE`, `ECSON_MERGE_PATCH_TYPE`.

## Behaviour changes for users of 0.1.x

- `create` with a non-string or empty `_id`: `NEGOTIATION` became `INVALID_INPUT`; a valid name such as `São Paulo` is accepted by the memory provider.
- `get` and other lookups with an ID such as `a b`: `INVALID_INPUT` became a normal lookup (found or `NOT_FOUND`); `GET /orders/%40views` is a lookup (`404`), no longer `400`.
- Sorting by `items[0].price` works (before: `INVALID_INPUT`); sorting by `items.price` over arrays reports `SORT_ARRAY_PATH`.
- Warning members such as `docUrl` are no longer sent by any Protocol.
- HTTP patches may be ECSON; plain patches are unchanged.

## Versions

`@crud-api/core`, `memory`, `conformance`, `http` and `mcp` move to 0.2.0 (`release.ts set-version`), because the ID and sorting behaviour of core changes and every other package depends on it. Not published.

## Process

The four items were implemented in parallel, one worktree each from the spec commit, then integrated by cherry-pick into `docs/last-issues`; conflicts were limited to `WarningSink.warn` (S08 and S26), the `Path` types (S08 and S12), one HTTP test, and the generated bundle and coverage, which were regenerated. The author paused the session halfway; the work was saved in `wip` commits and later split into proper commits.

## Learnings

- `coverage:check` does not fail on rules without vectors; the `Missing` count of `bun run coverage` must be read.
- `conformance/runner/rules.test.ts` hard-codes the rule count, so every spec change that adds rules touches it.

## Tests

- `bun run verify`: build, typecheck, Node 5267 tests, Bun 5267 tests, Deno 2155 tests (3336 steps), vectors and coverage checks.
- Vectors: 1406 cases before, 1528 after.
- Conformance coverage: 336 rules, 175 with vectors, 5 not testable, 156 deferred, 0 missing.

## Next steps

- Publish 0.2.0 when the author decides.
- Open points left for the author, not blocking: whether HTTP should recommend percent-encoding `[` and `]` in `@sort` (both forms are accepted); an index on an object with a member `"0"` is treated as missing (D112).
- The engine still cites `SUB_JSON_PATCH` and `PAGINATION_PAGE` in `error.rule` where `PATCH_QUERY_ALL` and `PAGINATION_VALUES` apply (from the triage).
