# HTTP conformance notebooks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A black-box end-to-end conformance suite of httpyac notebooks (`.http`), generated from the HTTP vectors, that tests any running CRUD API server over the network and documents every endpoint and scenario.

**Architecture:** `scripts/http-notebooks.ts` reads `conformance/vectors/http/*.json`, classifies every case (black-box or in-process only), groups the black-box ones by the spec of the rules they cite and renders one notebook per spec into `conformance/http/`, plus `conformance/http/REPORT.md` (counts and the excluded cases with their reason). Each generated request shows the vector's method, path, headers and body; a pre-request script seeds the fixtures through the API and a post-response script compares the response with the vector's `expect`. Both scripts call one hand-written, dependency-free CommonJS runtime, `conformance/http/crud-conformance.cjs`, which owns run isolation (unique Collection prefix per run), capability detection (`CRUD-Specs`, `UNSUPPORTED`/`NEGOTIATION` responses), skipping, comparisons (the rules of `conformance/runner/ops/http.ts`) and cleanup. The notebooks and the runtime are copied into `@crud-api/conformance` (`http/`) with a `crud-api-conformance` bin that runs httpyac on them.

**Tech Stack:** TypeScript on Node 24 (generator, tests through `test-support/harness.ts`), plain CommonJS for the runtime (it runs inside httpyac's script sandbox, `require` works, `import()` does not), httpyac 6.16.7 (devDependency of the repo, optional peer of the package).

**Spec:** the author's brief (Paseo message of 2026-12-07) and conformance/README.md section 7 (`http` and `sequence` cases).

## Global Constraints

- Source of truth: the JSON vectors. Notebooks are generated, never edited; `notebooks:check` fails when stale, and it is in `release.verify` and CI.
- One notebook per CRUD spec: `base.http`, `metadata.http`, `relationships.http`, `schema.http`, `views.http`, `async.http` (a spec with no black-box case gets no file).
- HTTP only (no MCP).
- Every generated request carries a readable comment: the vector name, the source file and case index, the rule codes.
- Black-box: each run creates Collections named `<prefix><name>` (prefix unique per run, `crudct<base36 time><random>_`), seeds and cleans through the API; `collection=<slug>` maps every Collection of a case onto one existing Collection for Servers without implicit creation (cases with more than one Collection are then skipped).
- Capabilities come only from responses; a case whose capability is missing is SKIPPED (httpyac `SKIPPED` result), never failed.
- Clock-dependent cases (sequences with `clock` steps) are disabled unless `clockTests=true`.
- Writes need `confirmWrites=true`; without it every request fails at once with a message. README warns: test servers only.
- In-process-only vectors are not generated; the criteria and the list are in `REPORT.md`.
- The package must not require httpyac for kit users (optional peer dependency).
- Generator and its check run on Node, Bun and Deno; the httpyac run is Node only.
- Public repo: English everywhere. Small commits. No push, no publish.

## Review Focus

- A vector value containing `{{` or `}}` (Views templates, SQL with `{{min}}`) must reach the Server byte for byte: such requests are built in a `{{@request}}` script, never interpolated.
- A run against a Server with more extensions than a case enables must not fail Base cases for members the extension adds (`_meta`, `ETag`, `Last-Modified`, extra `CRUD-Specs` members).
- An accepted (202) operation must be settled before cleanup, or it would run on the next case's data.
- A Server that does not create Collections implicitly gets skips, not failures, when seeding fails with `NOT_FOUND` target `collection`.
- Instants the reference runner derives from its injected clock (`_meta` timestamps, `Expires`, `expiresAt`, `Last-Modified`) cannot be equal on a live Server: they are checked for form only, unless the same text appears in the case's fixtures or input.

---

### Task 1: Classification and grouping (generator core)

**Files:** Create `scripts/http-notebooks.ts`, Test `scripts/http-notebooks.test.ts`.

- `classify(testCase, file): { blackBox: true, notes: string[] } | { blackBox: false, reason: string }`. In-process reasons, first match wins:
  1. `op` not `http`/`sequence` (pure header operations);
  2. a sequence step other than `http`, `settle`, `clock`;
  3. Server configuration a live Server cannot take per case: `options.provider.*` other than `nativeTypesIncluding`, `options.server.*` other than `extensions` and `system`, any `options.http.*`, extension options other than async `operationIds`;
  4. fixtures with `_meta` (server-managed metadata) or fixtures of `@operations`;
  5. a sequence where an `http` step follows a step expecting `202` before a `settle` (the reference runner holds accepted operations; a live Server runs them at its own pace);
  6. a `clock` step while an accepted operation is unsettled.
- `notebookOf(testCase, rules): "base" | "metadata" | "relationships" | "schema" | "views" | "async"`: the spec of each cited rule, HTTP rules mapped to the extension of their section (06-async → async, 07-schema → schema, `HTTP_META_*` → metadata, `HTTP_VIEW*` → views), others → base; priority async, views, schema, relationships, metadata; with only Base/HTTP rules, the last enabled extension in that priority; else base.
- Tests: one per reason with a minimal synthetic case; grouping of `HTTP_SCHEMA_ENDPOINTS` → schema, `HTTP_CONTROL_PARAMS` with `relationships` enabled → relationships, `HTTP_ENDPOINTS` alone → base.

### Task 2: Rendering and check mode

**Files:** Modify `scripts/http-notebooks.ts`, `scripts/http-notebooks.test.ts`, `package.json` (`notebooks`, `notebooks:check`, `release.verify`), `.github/workflows/ci.yml`.

- `renderNotebook(spec, cases): string` and `renderReport(classified): string`; `main(argv)` with `--check` and `--root`, like `scripts/bundle-vectors.ts`. Output stable byte for byte (sorted by vector file then case index).
- Per case: `# @name <spec>_<nnn>` (unique, zero-padded), `# @title`-free comment lines (`# <vector name>`, `# Rules: A, B`, `# Vector: http/<file>.json #<index>`), the pre-request script `{{ await crud.before(exports, $global, CASE) }}` whose `CASE` holds the case id, the requirements, the fixtures (as ECSON JSON) and the injected values to bind; the request line `METHOD {{baseUrl}}<target with {{c.<name>}}>`, headers, body; the post-response script `{{ await crud.after(response, exports, $global, EXPECT) }}`.
- Values with `{{`/`}}`, `QUERY`, `bodyText` and other bodies httpyac would read as syntax are set in a `{{@request}}` script.
- Sequences: one region per `http` step (`<name>_s<k>`), `settle` and `clock` folded into the next step's pre-request script (`crud.settle`, `crud.clock`), the case's `expect.state` checked after the last step; a trailing `settle` gets a region of its own (`GET` of the run's probe path).
- Tests: rendering snapshots of 3 synthetic cases (plain GET, `{{` body, QUERY), stale/fresh `--check`.

### Task 3: Runtime

**Files:** Create `conformance/http/crud-conformance.cjs`, Test `scripts/http-notebooks-runtime.test.ts`.

- `init(exports, $global, vars)`: requires `baseUrl` and `confirmWrites=true`; one run state in `$global.crudConformance` (prefix, probed `CRUD-Specs`, accepted operations, dirty Collections); sets `exports.c` (Collection names) and `exports.baseUrl`.
- `before(exports, $global, CASE)`: skip (`exports.$cancel = true`, reason logged) when a required extension is missing from `CRUD-Specs`, or when `clock` steps and not `clockTests`; cleans dirty Collections, seeds fixtures (`@schema`, then data, then `<c>/@views`), skip when seeding fails with `NOT_FOUND`/`UNSUPPORTED`/`NEGOTIATION`/415.
- `after(response, exports, $global, EXPECT)`: un-prefixes the response, compares status, headers (`CRUD-Specs`, `Accept-Query`, `Link` parsed), `Warning`, body, `noBody`, `bodyText`, state (paginated `GET`), each as an httpyac test result; `UNSUPPORTED`/`NEGOTIATION` instead of the expected status is SKIPPED; binds injected IDs and instants; registers accepted operations; settles and cleans.
- Own small parsers: SF Dictionary/List of Strings, Tokens, Display Strings with parameters; RFC 8288 `Link`.
- Tests: SF parsing, `matchesJson` with the four matcher kinds plus the instant kinds, warnings multiset, un-prefixing, clock relaxation.

### Task 4: Reference server and httpyac run in verify

**Files:** Create `scripts/notebooks-server.ts` (reference Server: `@crud-api/http` over `node:http`, `@crud-api/memory` with implicit Collections, extensions schema, views, relationships, metadata, async; free port), `scripts/run-notebooks.ts` (starts it, runs `httpyac send conformance/http/*.http --all --junit`, fails on failures/errors), `package.json` script `notebooks:run` in `release.verify` (Node), `httpyac` devDependency.

### Task 5: Package and bin

**Files:** Modify `packages/conformance/package.json` (`files: ["dist", "http", ...]`, `bin`, `peerDependencies.httpyac` optional, minor bump 0.9.0), Create `packages/conformance/bin/crud-api-conformance.mjs`; the generator also writes `packages/conformance/http/` (checked too).

### Task 6: Docs

**Files:** `conformance/README.md` (new section), `README.md`, `packages/conformance/README.md`, `docs/decisions.md` (D186), `CHANGELOG.md`, `docs/changelog/2026-12-07-http-notebooks.md`, `bun.lock` by hand.

### Task 7: Final independent review
