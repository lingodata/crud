# Relationships extension (phase 8) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `@crud-api/relationships` 0.1.0 (the Relationships extension, `specs/relationships`), plugged into the core through the extension registry, with its HTTP (`@expand`) and MCP (`expand`) mappings, and vectors for every rule of `specs/relationships` and the Relationships rules of `specs/http` and `specs/mcp`.

**Architecture:** the core gains two generic hook points (the read hook receives the operation and the extension's Parameters; the hook context can read Resources of another Collection by ID, authorized like a `get`). The extension is a factory `relationships(options?)` returning an `Extension`: a `beforeWrite` hook that drops `data` from references and checks the internal references a write introduces, an `afterRead` hook that expands the paths of the Expand Parameter. The adapters read `server.description.specs` to know whether Relationships is on. The conformance kit builds the extension per case (`options.server.extensions`), also with options.

**Tech Stack:** TypeScript 7 (`tsc`), Node 24 `node:test`, Bun, Deno; `@ecson/core` 0.2.0 (`Rel`, `withoutData`), `@unquery/core` 0.2.0.

**Spec:** design sections 6, 7, 7.2, 8, 10, 14 (phase 8); `specs/relationships/sections/01-relationships.md`; `specs/http/sections/01-overview.md` (HTTP_EXTENSION_SECTIONS) and `03-parameters.md` (HTTP_CONTROL_PARAMS, HTTP_PARAM_VALUES); `specs/mcp/sections/02-tools.md` (MCP_TOOLS, MCP_ARGS_FORMATS).

## Global Constraints

- Public repository: code, comments, docs and commits in English. Small commits ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No push, no publish.
- No `node:*` import in `packages/*/src` (D10). Tests through `test-support/harness.ts`.
- Decisions continue at D129 in `docs/decisions.md`; spec issues continue at S52 in `docs/spec-issues.md`. Specs are never edited.
- Respect D1 to D9 and every earlier decision, D116 and D124 in particular (hooks stay generic; extensions per case in the kit).
- Versions: `@crud-api/relationships` 0.1.0 (the specification's version, as Metadata did, D127); `core`, `memory`, `conformance`, `http`, `mcp` 0.4.0 (one family version; memory only for its range); `@crud-api/metadata` 0.1.2 (no code change, its packed range on core must be ^0.4.0). `bun.lock` workspace versions corrected by hand and checked with `bun install --frozen-lockfile`.
- `bun run verify` green: build, typecheck, tests on Node, Bun and Deno, `vectors:check`, `coverage:check`.
- Coverage: no Relationships rule deferred or missing; the 11 `phase 8` entries of `conformance/not-testable.json` are removed.

## Decisions taken while planning (recorded as D129 to D136)

1. **Hooks (D129).** `afterRead` input gains `operation` and `params` (the extension's own, as `beforeWrite` and `precondition`). `HookCtx.read(collection, ids)` returns the Resources with those IDs, in the order asked, `null` for each one missing or whose ID the Collection's key rejects, or `null` for the whole call when the Collection does not exist, is not a Slug or is claimed by an extension. It reads with the operation's I/O (the transaction, inside a write scope), and calls `authorize` once per distinct Resource with `{ operation: "get", collection, id, meta }` of the request; a refusal fails the operation with `ACCESS_DENIED` (explicit failure, principle 5; S55).
2. **Shape (D130).** `relationships({ validate?: boolean = false, maxDepth?: number = 3 })`: name and spec `relationships`, versions `["0.1.0"]`, Warning codes `REFERENCE_NOT_FOUND`, `EXPAND_IGNORED`, `EXPAND_DEPTH_LIMITED`, Parameter `expand` on `get` and `list`. Its `check` reads a field list (FIELD_LIST_PATHS, FIELD_LIST_NO_INDEX, target `expand`); an item with the `-` modifier is `INVALID_INPUT`, rule REL_EXPAND (S54). README: put it before `metadata`, so the hash covers the stored reference without `data`.
3. **Writes (D131).** Every `Rel` in the Resource to write (any depth, arrays included, `_meta` included) loses its `data` (`Rel.withoutData`, REL_WRITE_REFERENCE), silently. References the write introduces (absent, compared by canonical ECSON without `data`, from the previous state and from the clone source) are checked: each collection object must name a Collection Slug and have string IDs that follow ID_STRING (REL_INTERNAL), else `INVALID_PATCH` when a patch produced the Resource, `INVALID_INPUT` otherwise. With `validate`, each introduced internal reference must exist (`HookCtx.read`), else `INVALID_INPUT` (or `INVALID_PATCH`), rule REL_VALIDATE, data `{ field, id }`; external references are never checked (REL_EXTERNAL_NO_RESOLVE). Resources of the same `create` do not see each other (S57).
4. **Expansion (D132).** Paths of the Expand Parameter form a tree. Walking a Resource, a plain object goes one segment down, an array applies the rest to each element, a `Rel` is a relationship: a collection object (alone or in an array) is expanded (`data` the stored Resource, or `null`; for `ids`, a list in the same order, `null` for each missing one, REL_EXPAND, REL_EXPAND_MISSING), and the rest of the path continues inside each expanded Resource (REL_EXPAND_NESTED); URI, Link header and link object forms are left as they are and reported `EXPAND_IGNORED` with `field` (REL_EXPAND_EXTERNAL; an array with both kinds expands its collection objects and reports the field once, S53). A relationship deeper than `maxDepth` (the number of relationships crossed, itself included) is not expanded: `EXPAND_DEPTH_LIMITED` with `field`. `field` members are the path text up to the relationship (`formatFieldPath`); Warnings are reported once per operation (`warnOnce`). A path that reaches no relationship expands nothing and raises nothing (S52). Reads are batched: one `HookCtx.read` per Collection per level. Expanded Resources are not projected and not passed to other `afterRead` hooks; the Projection applies to the outer Resource, after expansion, so it keeps or drops a relationship whole, and a relationship the provider's push-down left out is not expanded (S56).
5. **Kit (D133).** `options.server.extensions` items: a name (`"relationships"`, `"metadata"`), a declaration object (unchanged), or `{ "extension": "<name>", "options": { ... } }` built by the kit's factory with those options. Relationships cases require `nativeTypesIncluding: ["$rel"]` (REL_FIELD: references stored natively).
6. **HTTP (D134).** With `relationships` in the Server's specifications, `@expand` is a text control parameter (`params.expand`), given twice is 400 (HTTP_PARAM_VALUES); the engine ignores it on operations that do not read (PARAM_IGNORED, renamed `@expand` by `httpWarnings`). Without it, `@expand` stays an unknown control (HTTP_EXTENSION_SECTIONS). Client: `expand` option on `get` and `list`.
7. **MCP (D135).** With Relationships, `expand` on `crud.get`, `crud.list` and their Collection tools is a field list (string or array of strings, MCP_ARGS_FORMATS) passed as `params.expand`; without it, `PARAM_IGNORED` as before (D103).
8. **Versions (D136)** as in Global Constraints.

## Tasks

### Task 1: core hook points (D129)

**Files:** `packages/core/src/extensions.ts`, `packages/core/src/operations/context.ts`, `packages/core/src/operations/read.ts`, `packages/core/test/extensions.test.ts` (or the existing hook test file).

- [ ] Failing tests: `afterRead` receives `operation` and own `params`; `ctx.read` returns aligned Resources and `null`s, `null` for an unknown Collection, an invalid Slug and a reserved Collection; `authorize` refusal gives `ACCESS_DENIED`; inside a transaction it reads through the transaction.
- [ ] Implement; `bun run typecheck`; `node --conditions=@crud-api/source --test packages/core/test/*.test.ts`.
- [ ] Commit `core: afterRead gets operation and params; HookCtx.read (D129)`.

### Task 2: `@crud-api/relationships` package (D130 to D132)

**Files:** `packages/relationships/{package.json,tsconfig.json,tsconfig.build.json,LICENSE,README.md,src/index.ts,src/relationships.ts,src/expand.ts,src/write.ts,test/relationships.test.ts}`; root `package.json` (build list), `tsconfig.json` (paths), `bun.lock`.

- [ ] Scaffold from `packages/metadata`; version 0.1.0.
- [ ] Failing tests for writes (strip `data`, REL_INTERNAL checks only on introduced references, `validate`), expansion (id, ids, arrays, external, mixed, missing, nested, depth, warnings once, batching), the `expand` check.
- [ ] Implement; tests green on Node; commit per sub-part.

### Task 3: kit and engine vectors (D133)

**Files:** `packages/conformance/src/engine.ts`, `packages/conformance/package.json`, `conformance/README.md`, `conformance/vectors/relationships/*.json`, `conformance/runner/vectors.ts`, `conformance/not-testable.json`, generated bundle.

- [ ] Kit factory `relationships` and the `{ extension, options }` form; tests.
- [ ] Engine vectors for every rule (round trips of every form, `data` dropped, REL_INTERNAL failures, validate on and off, expansion cases, Warnings, strict preference).
- [ ] `bun run vectors`, `bun run coverage`; commit.

### Task 4: HTTP mapping and client (D134)

**Files:** `packages/http/src/request.ts`, `packages/http/src/response.ts`, `packages/http/src/client/client.ts`, tests, `conformance/vectors/http/relationships.json`, README.

### Task 5: MCP mapping (D135)

**Files:** `packages/mcp/src/call.ts`, tests, `conformance/vectors/mcp/relationships.json`, README.

### Task 6: versions, docs, verification

- [ ] Versions (D136), `bun.lock` by hand, `bun install --frozen-lockfile`.
- [ ] `docs/decisions.md` D129 to D136, `docs/spec-issues.md` S52 to S57, READMEs, `CHANGELOG.md`, `docs/changelog/2026-12-03-relationships.md`, COVERAGE.md.
- [ ] `bun run verify`; provider kit self-test numbers; final review by a subagent; fixes.
