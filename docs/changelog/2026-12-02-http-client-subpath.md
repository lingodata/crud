# 2026-12-02: HTTP client as `@crud-api/http/client`

## Summary

- The HTTP client moved from the package `@crud-api/client-http` into `@crud-api/http`, exported as the subpath `@crud-api/http/client` (`packages/http/src/client/`). The Server side stays at `@crud-api/http` and the header codecs at `@crud-api/http/headers`. Author's decision, recorded as D110; D101 now points to the new place.
- The package `@crud-api/client-http` is removed (it was never published). The release plan is now `@crud-api/core`, `@crud-api/memory`, `@crud-api/conformance`, `@crud-api/http`, `@crud-api/mcp`, all `0.1.0`; `release.ts` finds packages by directory, so the script and the CI workflows did not change.
- The boundary of D101 is kept and now tested: the client modules import only `@crud-api/core`, `@ecson/core`, `../headers.ts` and `../conformance.ts`, and those two import nothing else of the package. A test reads the client sources and fails on any other import.
- `REPR_DEPTH_LIMIT`, added to the Base specification earlier the same day, is cited by the two depth vectors of `vectors/http/representation.json` that refuse a too deep Resource; the rule count test and `conformance/COVERAGE.md` were updated (326 rules, 165 with vectors). Without this, `bun run verify` failed on `main`.
- `packages/http/README.md` now has Server and Client sections; the root README, the design (sections 4, 5, 9, 10, 13, 14 and D1) and the decisions were updated.

## Parked: `@ecson/core` 0.2.0

The migration to `@ecson/core` 0.2.0 (References and Error type sets in the default codec, `@ecson/references` deprecated) is started in a local branch, `chore/ecson-0.2.0` (dependencies, imports, the `"references"` named codec), but cannot land with `@unquery/core` 0.1.3:

- `@unquery/core` 0.1.3 declares `@ecson/core` `^0.1.0` as a dependency, so installs get two copies. `instanceof OpaqueTemporal` then fails across them and sorting of Temporal values breaks (`packages/core/test/sorting.test.ts` and the vector "SORTING_SAME_TYPE: instants by time"). Published packages would have the same problem.
- Forcing one copy with `overrides` breaks D82 instead: the `extensionView` of `@unquery/core` 0.1.3 decodes with the default codec, which now returns a `Rel` rather than an `UnknownTag`, so `$rel` operands compare by identity and never match.

The author chose to wait for `@unquery/core` 0.2.0, which reads extension values with a codec without the References and Error type sets, and then finish the migration with `^0.2.0`. Still to do on that branch: the tests that expected an `UnknownTag` without a codec (`ids.test.ts`, `server.test.ts`, conformance `engine.test.ts` and `codec.test.ts`, `sorting.test.ts`, `memory.test.ts`) must cover both the default codec and `typeSets: { references: false }`; `describe.ts` must read `unknown` descriptions with a core-only codec; D75, D82 and D88 must be updated and a new decision recorded.

## Tests

- `bun run verify`: build, typecheck, Node 5018 tests, Bun 5018 tests, Deno 1955 tests (3280 steps), vectors and coverage checks.
- Conformance coverage: 326 rules, 165 with vectors, 5 not testable, 156 deferred, 0 missing.

## Next steps

- Finish `chore/ecson-0.2.0` once `@unquery/core` 0.2.0 is on npm.
- The engine and the HTTP adapter still report the depth refusal with rule `REPR_JSON` (D108); now that `REPR_DEPTH_LIMIT` exists, `error.rule` could name it.
