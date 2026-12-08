# 2026-12-07: HTTP conformance notebooks

## Summary

The HTTP vectors now also run as a black-box suite against any running CRUD API Server: [httpyac](https://httpyac.github.io) notebooks, generated from `conformance/vectors/http/*.json`, one per CRUD spec, each request documenting one scenario with the rules it checks (D188). They live in `conformance/http/` and ship in `@crud-api/conformance` 0.9.0 with the `crud-api-conformance` bin. `verify` and CI check that they are up to date (Node, Bun and Deno) and run them with httpyac against the reference Server (Node).

## Changes

- `scripts/http-notebooks.ts`: classifies each HTTP case (black box, or in-process only with a reason), groups the black-box ones by the spec of the rules they cite, and writes `base.http`, `metadata.http`, `relationships.http`, `schema.http`, `views.http`, `async.http` and `REPORT.md` into `conformance/http/` and `packages/conformance/http/` (`bun run notebooks`; `bun run notebooks:check` fails when stale).
- `conformance/http/crud-conformance.cjs`: the runtime the notebooks `require` (CommonJS, no dependencies): run setup and the `confirmWrites` guard, the `CRUD-Specs` probe, per-case Collections, seeding through `POST` (with `_meta` replay), skips, the comparisons of `runner/ops/http.ts` with the black-box relaxations, polling of accepted operations, the clock waits and cleanup.
- `scripts/notebooks-server.ts` (the reference Server over `node:http` with every extension) and `scripts/run-notebooks.ts` (`bun run notebooks:run`: starts it on a free port, runs httpyac, fails on failures, errors and unexpected skip reasons).
- `@crud-api/conformance` 0.9.0: `http/` and `bin/` in the tarball, bin `crud-api-conformance <baseUrl> --confirm-writes [--clock] [--collection <slug>] [--junit] [notebook ...]`, httpyac `^6.16.7` as an optional peer dependency.
- `release.verify` and `.github/workflows/ci.yml` run `notebooks:check` (and the check on Bun and Deno in CI) and `notebooks:run`; httpyac 6.16.7 is a devDependency of the repository.
- Docs: `conformance/README.md` section 10, the root README, the package README, D188 and D189.

Example (`conformance/http/async.http`, first request of a case):

```http
###
# Case: Expect: 202-accepted: 202 with Operation-ID and Location, without Preference-Applied
# Rules: HTTP_ASYNC_EXPECT, HTTP_ASYNC_202, HTTP_ASYNC_OPERATIONS_PATH, ASYNC_CLIENT_REQUIRE
# Vector: http/async.json, case 1
# @name async_002_expect_202_accepted_202_with_operation_id_and_lo
{{
  await crud.begin({ exports, $global, httpRegion }, { "id": "async_002", "extensions": ["async"], ... });
}}
POST {{baseUrl}}/{{c.orders}}
Expect: 202-accepted
Content-Type: application/json

{ "_id": "o4", "status": "new", "n": 4 }

{{
  await crud.verify({ request, response, exports, $global, httpRegion }, {
    "status": 202,
    "headers": {"operation-id": {"type":"match","kind":"bind","name":"op1","format":"uuidv7"}, ...},
    ...
  });
}}
```

## Decisions

- **Vectors stay the source of truth** (author's choice): the notebooks are generated and checked byte for byte, like the bundled vectors.
- **One notebook per spec, by the rules a case cites** (author's choice), with HTTP rules counted for the extension their section serves and a fixed priority (async, views, schema, relationships, metadata) when a case cites several.
- **A CommonJS runtime next to the notebooks.** httpyac scripts can `require` a file next to the notebook but cannot `import()`, so the comparisons live in one dependency-free `.cjs` instead of being repeated in every request; each request keeps the vector's method, path, headers, body and expectation in plain sight.
- **Skips, how.** httpyac 6.16.7 has no `$cancel()` function: a pre-request script sets `exports.$cancel = true`, and a post-response script pushes a `SKIPPED` test result; both give `<skipped/>` in JUnit and exit code 0. `# @disabled` needs a boolean known before the request, which the probe gives only at run time.
- **Black-box relaxations** (D188 item 4): extra extensions on the Server, instants of the injected clock checked for form, injected IDs bound on first sight.
- **Left out, not approximated**: cases that need in-process means (Server, provider or adapter configuration, a recording `fetch`, held operations) are listed in `REPORT.md` with their reason instead of being half-tested.
- **Packaging**: the notebooks ship in the tarball with a bin, and httpyac is an optional peer, so kit users never install it; the bin prints the `npx httpyac` command when it is missing.
- **Descriptive Collection names** (author's choice): `crud-conformance-test-<UTC date and time>-<4 random characters>-<case>-<name>`, such as `crud-conformance-test-20261207t213045-k3f9-12-orders` (56 characters at most), instead of an opaque prefix, so anyone looking at the Data source knows what made a Collection and when.
- **Leftover Collections** (author's choice): accepted and documented, with the recommendation of a fixed Collection for test Servers used often.
- **Decision numbers** (approved by the author): D186 and D187 were taken by the stall-failure work merged meanwhile, so this work is D188 (notebooks) and D189 (versions).

## Results

- 642 HTTP vector cases: 419 generated (428 requests: base 293, metadata 34, relationships 22, schema 7, views 46, async 17 cases with 26 requests), 223 left out. Left out by reason: 67 pure header operations, 57 `_meta` fixtures writes cannot reproduce, 26 provider configurations, 25 Server configurations (`limits`, `customParams`, `representations`, `specs`), 17 recorded callbacks, 13 adapter configurations, 7 async extension options, 4 malformed escapes httpyac cannot send, 4 held operations, 2 `@operations` fixtures, 1 exact body with injected values (223).
- Against the reference Server (`bun run notebooks:run`): 1797 checks, 0 failures, 0 errors, 46 skipped, all because the Server has an extension the case checks the absence of, or a clock case without `clockTests`. With `--clock`: 1806 checks, 0 failures, 42 skipped. With `collection=shared`: 1747 checks, 0 failures, 90 skipped (cases needing two or more Collections, or listing every schema).
- Negative checks: a proxy that drops a member from `GET` by ID bodies fails 46 requests; a Server answering `500` to every `POST` fails every case (exit 20); without `confirmWrites=true`, or with the Server unreachable, every request fails (exit 20).
- Unit tests: 59 for the generator, the runtime helpers and the run report (Node, Bun and Deno). `bun run verify`: build, typecheck, Node and Bun 8414 tests, Deno 4228, vectors, notebooks and coverage checks, notebooks run, all pass.

## Independent review

A final review of the branch (another agent) found ways real failures could become passes or skips; all were fixed with tests: any seeding failure was a skip (now only missing capabilities); `_meta` was ignored even in Metadata cases where the vector says it must be absent; injected Operation IDs accepted any text (now UUIDv7); `notebooks:run` could not see regressions that become skips (now an allowlist of skip reasons); collection mode leaked schemas and Views between cases, counted unused fixture Collections and renamed Field values equal to the slug; `Link` targets resolved against the origin instead of the request URL; an empty `Warning` field passed; `@schema` state was filtered by the expected IDs.

## Learnings

- httpyac 6.16.7: one-line `{{ }}` scripts are parsed as request lines; a comment whose text starts with `@` is metadata; `{{` cannot be escaped, but a `{{@request}}` script runs after variable replacement; a method it does not know (`QUERY`) cannot be written in the request line; its HTTP client (got) refuses URLs with malformed percent escapes; it refuses files outside its working directory; a failing global region alone exits 0; `--junit` on a piped stdout is cut short by `process.exit`; variables are in `$context.variables`, `$global` is shared across the files of one run.
- `node:http` answers `Expect: 202-accepted` with `417` unless the host listens to `checkExpectation`.

## Gaps and next steps

- Base has no endpoint that deletes a Collection, so each run leaves empty Collections (`crud-conformance-test-<run>-<case>-<name>`) behind; the author accepted it, and the docs recommend a fixed Collection (`collection=<slug>`) for test Servers used often.
- 57 `_meta` fixtures (status, other events, a version without its update) could be reproduced with status changes and more writes; 17 callback cases would need a callback receiver the Server can reach.
- The bin could print a summary of skip reasons and offer a strict mode that turns capability skips into failures.

## Versions

`@crud-api/conformance` 0.9.0 (D189); no other package changes. `bun.lock` was edited by hand (version, bin, optional peer) and checked with `bun install --frozen-lockfile`. Nothing published, nothing pushed.
