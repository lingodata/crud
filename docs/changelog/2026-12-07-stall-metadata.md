# 2026-12-07: the stall failure keeps the accepted Metadata

## Summary

The gap the [last round](2026-12-07-last-issues-2.md) left open is closed, with the author's approval: when an asynchronous operation stalls (`ASYNC_STALLED`, S97), `@crud-api/async` no longer rebuilds the Metadata of its failure. The core now passes the Metadata of the accepted result to the execution hook, and the extension keeps it with the pending state, so the stall failure has the same specs, representation, Correlation ID and Warnings found before the accept that a normal completion would have. Decisions D186 and D187.

## Changes

- `@crud-api/core` 0.8.0: `ExecutionHook.accept` receives `meta`, a copy of the accepted result's Metadata (specs, representation, Correlation ID, Warnings found before the accept). The core README documents it.
- `@crud-api/async` 0.2.1: the pending document's `meta` is the Metadata the core gives, so a stalled operation fails with it; only a pending document stored without `meta` (seeded by hand) gets rebuilt Metadata (specs of the enabled extensions, ECSON, its Operation ID as Correlation ID, no Warnings). The request is no longer read for it.
- The other packages move to patch versions with a `^0.8.0` range on core (D187).

## Decisions

- **Core minor, dependents patch.** The new member of the hook's input is additive for hooks, but code that calls a hook's `accept` itself must pass it, so core is a minor version (as the last round's changelog anticipated). Every package depends on core through `dependencies`, and `^0.7.x` does not accept 0.8.0, so all nine dependents get a patch version packing `^0.8.0`; otherwise an install could hold two copies of core.
- **A copy, not the accepted object.** The hook gets its own copy of the Metadata, so a hook that changes it never changes the Client's `202` or `CreateTaskResult`.
- **What stays out.** Warnings the run would have found after the accept and the Modified Count are not in the stall failure: nothing records them before the run ends.

## Tests and vectors

- Core: the hook gets a copy equal to the accepted Metadata, with the Warning of an unknown Parameter and the negotiated plain JSON representation, and changing it does not change the Client's result.
- Async: a stalled operation fails with exactly the accepted Metadata (Warnings, plain JSON, the generated Correlation ID), the same specs, representation and Warnings as the completion of the same request; the stored pending document keeps the accepted Metadata with its Warning.
- HTTP: `GET /@operations/{id}` of a stalled operation is `500` with the `Warning` of `@bogus`, the `202`'s generated `Correlation-ID` and `CRUD-Specs`.
- MCP: `tasks/get` of a stalled task completes with the `INTERNAL` tool result whose `_meta` has the specs, the Warning of `verbose` and the `traceparent`.
- Vectors: one HTTP case (`conformance/vectors/http/async.json`: the Warning in the `202`, in the callback to `Callback-Error` and on the operation URL) and one MCP case (`conformance/vectors/mcp/async.json`: the Warning in the `CreateTaskResult` and in the tool result `tasks/get` completes with). `ASYNC_STALLED` is now covered by 6 cases.
- The new unit tests and both vectors fail with the earlier `@crud-api/async` and pass with the new one.

## Versions

`@crud-api/core` 0.8.0; `@crud-api/async` 0.2.1, `@crud-api/conformance` 0.8.1, `@crud-api/http` 0.8.1, `@crud-api/mcp` 0.7.1, `@crud-api/memory` 0.7.1, `@crud-api/metadata` 0.1.6, `@crud-api/relationships` 0.1.4, `@crud-api/schema` 0.2.3 and `@crud-api/views` 0.2.1. `bun.lock` was edited by hand and checked with `bun install --frozen-lockfile`; `release.ts plan` lists the ten to publish. Nothing is published.

## Gaps and next steps

- When the process that ran an operation stops, the first lookup stores the stall failure but no callback is sent, since the callback URLs are not stored with the state (unchanged from D184).
- The ten packages wait for the publish workflow.
