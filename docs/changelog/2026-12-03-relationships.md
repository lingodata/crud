# 2026-12-03: Relationships extension (phase 8)

## Summary

Phase 8 of the design: the Relationships extension as `@crud-api/relationships` 0.1.0 (D2: one package per extension), plugged into the core through the extension registry, with its HTTP mapping (`@expand`) and MCP mapping (`expand`). Every rule of `specs/relationships` has vectors, and so do the Relationships parts of `specs/http` and `specs/mcp`; no rule is deferred to phase 8 any more. The other packages move to 0.4.0 and `@crud-api/metadata` to 0.1.2. Nothing was published and nothing pushed: the work is on branch `feat/relationships`, worktree `.worktrees/crud-relationships`, for the author to integrate.

Plan: `docs/superpowers/plans/2026-12-03-relationships.md` (superpowers writing-plans, executed subagent-driven: core hooks, the package and the kit in the main worktree; engine vectors, HTTP and MCP by three subagents in parallel, each in its own temporary worktree, cherry-picked back; then an independent review by a fourth subagent, whose nine confirmed defects were fixed in D137).

## What was built

- **Core hooks (D129, D137).** `afterRead` receives the operation, the extension's Parameters and the Client's Projection. `HookCtx.read(collection, ids)` reads Resources of another Collection by ID with the operation's I/O, authorizing each one as a `get` of the Client before looking at anything, and keeping what it read for the operation. `warnOnce` is linear. `Extension.before` declares that another extension must come later (construction fails otherwise).
- **`@crud-api/relationships` (D130 to D132, D137).** `relationships({ validate, maxDepth, maxExpanded })`. Writes drop `data` from every reference (also inside `$set` and `$map`), and the references to Resources a write introduces must name a Collection Slug and a string Resource ID; with `validate`, an existing Resource. External references are never resolved. The Expand Parameter (`expand` on `get` and `list`) fills `data` along field paths through objects and arrays, `null` and `REFERENCE_NOT_FOUND` for missing Resources, `EXPAND_IGNORED` for external references, nested expansion up to `maxDepth` (3) and `maxExpanded` (10000) with `EXPAND_DEPTH_LIMITED`, one read per Collection and level, and nothing for relationships the Projection drops. References are always returned without stored `data`. It must come before `metadata()`, so the hash covers references as stored.
- **Conformance kit (D133, D137).** `options.server.extensions` items may be `{ "extension": "relationships", "options": { ... } }`; the case's options and order win over the host's extensions. Relationships cases require `nativeTypesIncluding: ["$rel"]`.
- **HTTP (D134).** With Relationships, `@expand` is a control parameter (twice: 400); on writes it is `PARAM_IGNORED` `@expand`; without it, an unknown control as before. Client: `expand` call option.
- **MCP (D135).** With Relationships, the `expand` argument of `crud.get`, `crud.list` and their Collection tools is a field list passed to the engine; without it, `PARAM_IGNORED` as before.

## Decisions and spec issues

- Decisions D129 to D137 in `docs/decisions.md` (D136: versions; D137: fixes of the review).
- Spec issues S52 to S58 in `docs/spec-issues.md`, all open: an Expand item that reaches no relationship (S52), arrays with internal and external references (S53), the `-` modifier in Expand (S54), access to the Collections read by expansion and validation (S55), expansion and the Projection (S56), what the integrity check covers (S57), a size limit for nested expansion (S58).

## Versions

`@crud-api/relationships` 0.1.0; `@crud-api/core`, `memory`, `conformance`, `http`, `mcp` 0.4.0 (memory without code changes, to keep one family version); `@crud-api/metadata` 0.1.2 (no code change; its packed range on core must be ^0.4.0). `bun.lock` workspace versions set by hand and checked with `bun install --frozen-lockfile`; `release.ts plan` lists the seven packages as installable. Not published.

## Tests

- `bun run verify`: build, typecheck, Node 5922 tests, Bun 5922 tests, Deno 2680 tests (3493 steps), vectors and coverage checks, all green. Before the phase: Node 5571.
- New tests: 9 core hook tests, 41 `@crud-api/relationships` tests, kit tests for options and ordering, 10 HTTP tests (adapter and client), 9 MCP tests.
- Vectors: 1664 before the phase, 1832 after: 119 Relationships engine cases (24 storage, 23 writes, 23 validation, 49 expansion) (`conformance/vectors/relationships/`, four files), 26 HTTP (`vectors/http/relationships.json`), 23 MCP (`vectors/mcp/relationships.json`).
- Provider conformance kit against `@crud-api/memory`: 563 passed, 0 failed, 0 skipped.
- Coverage: 336 rules, 204 with vectors (Relationships 11 of 11, HTTP 47 of 75, MCP 17 of 35), 5 not testable, 127 deferred, 0 missing.

## Learnings

- A hook that depends on the provider's projection push-down gives different Warnings per provider (principle 6): hooks now get the Client's Projection and decide on the outer Resource as the Client will see it.
- Engine vectors cannot carry a `$rel` inside a patch (patch values are never decoded in the description language), so `INVALID_PATCH` from a patch is covered through MCP, whose patch arguments are read as ECSON.
- The kit must let a case's extension options and order win, or a provider tester who passes extensions silently runs cases with other options.
- Running subagents in their own worktrees made parallel work safe; the generated files (`vectors.generated.ts`, `COVERAGE.md`) conflict on every cherry-pick and are simply regenerated.

## Next steps

- The author's decisions on S52 to S58 (and the earlier open ones, S46 to S51).
- Next phase of the design: 9, Schema.
