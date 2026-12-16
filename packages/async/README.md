# @crud-api/async

The [Asynchronous operations extension](https://lingodata.3gr.am/crud/async/) (`async 0.3.0`) of the CRUD API reference implementation: an operation the Client asks to run asynchronously is accepted at once with an Operation ID (a UUIDv7), runs in the background through a runner, and its state (pending, with progress when the provider reports it, then the exact result or error a synchronous execution would have returned) is kept as a Resource of the `@operations` system Collection until it expires, for the Protocols to look up.

ESM only, requires Node 24 or later (also runs on Bun and Deno). Apache-2.0.

## Usage

```ts
import { createCrudServer } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { asyncOperations } from "@crud-api/async";

const provider = createMemoryProvider({ collections: { items: {} } });
const server = createCrudServer({ provider, extensions: [asyncOperations({ retention: 3_600_000 })] });
await server.execute({ operation: "create", collection: "items", resources: [{ _id: "a", n: 1 }, { _id: "b", n: 2 }, { _id: "c", n: 3 }] });

// The Client prefers asynchronous processing; the host keeps the process alive for the run (waitUntil).
const running: Promise<unknown>[] = [];
const accepted = await server.execute({
  operation: "deleteByQuery",
  collection: "items",
  query: { format: "text/vnd.unquery.sql", text: "n > 1" },
  meta: { async: "prefer", waitUntil: (promise) => running.push(promise) },
});
// { ok: true, resources: null, accepted: { id: "01a2...", status: "pending", createdAt, expiresAt, pollInterval: 1000, ... },
//   meta: { specs: { base: "0.4.0", async: "0.3.0" }, correlationId, warnings: [] } }

if (accepted.ok && accepted.accepted !== undefined) {
  await server.operations?.get(accepted.accepted.id); // { ok: true, state: { status: "pending", ... } }
  await Promise.all(running);
  await server.operations?.get(accepted.accepted.id);
  // { ok: true, state: { status: "succeeded", progress: { done: 2, total: 2 }, completedAt, expiresAt,
  //   result: { ok: true, resources: null, meta: { modifiedCount: 2, matchedCount: 2, ... } } } }
}
```

The extension needs a system storage (design 6.10: by default the data provider, when it declares `systemCollections`; otherwise `createCrudServer({ system })`), where the states live in the system Collection `@operations`. `@operations` is never a CRUD Collection: a Client that names it gets `NOT_FOUND`, target `collection`, rule COLLECTION_SLUG, and states are read only through `server.operations` and the Protocols. Over HTTP, `@crud-api/http` maps `Prefer: respond-async` and `Expect: 202-accepted`, answers `202` with `Operation-ID` and `Location`, serves `/@operations/:id` (`425` with `Retry-After` and `Expires` while pending, the synchronous response once done, Server-Sent Events) and sends callbacks signed with Standard Webhooks (HTTP section 6, D172, D173). Over MCP, `@crud-api/mcp` maps the MCP Tasks extension (`CreateTaskResult`, `tasks/get`, `tasks/cancel`, `tasks/update`, `-32021`; MCP section 5, D175). Both turn these on when `async` is among the Server's specifications.

## API

- `asyncOperations(options?)`: the extension, for `createCrudServer({ extensions })`. One instance serves one Server (a second `attach` throws). Options, checked at construction (`TypeError` otherwise):
  - `operations` (default every Base operation and `listByView`): the operations that may run asynchronously; the others run only synchronously.
  - `only` (default false): true makes the listed operations run only asynchronously (ASYNC_SERVER_MATRIX, "async only"); false lets them run either way ("both").
  - `retention` (ms, default 86_400_000, one day, at most 315_360_000_000, ten years): how long a state is kept after the operation completes (ASYNC_RETENTION). A running state never expires.
  - `stallTimeout` (ms, default 86_400_000, one day, at most ten years like `retention`): how long an operation may run without an update of its state (the accept or the last progress write) before the Server ends it as failed with `INTERNAL` (ASYNC_STALLED).
  - `pollInterval` (ms, default 1000, at most ten years like `retention`): the polling interval suggested in each state (HTTP `Retry-After`, MCP `pollIntervalMs`).
  - `runner` (default `inProcessRunner()`): what runs accepted operations (below).
  - `generateId` (default the Server's UUIDv7 generator, over its injected clock and random source): new Operation IDs, which must be UUIDv7 in `uuid-hex` (ASYNC_OPERATION_ID); another value makes the accept fail with `INTERNAL`.
  - `owner(principal)` (default none): the owner of a state, from the Client's identity (`meta.principal`); see "Owner" below.
  - `maxRunning` (default `DEFAULT_MAX_RUNNING`, 1000) and `maxRunningPerOwner` (default `DEFAULT_MAX_RUNNING_PER_OWNER`, 100): the most operations this process runs asynchronously at the same time, in total and for each Client, counted from the accept until the task ends (ASYNC_RUNNING_LIMIT). A Client is its `owner` or, without `owner`, a string `meta.principal`; a request without one counts only in the total. Past a limit no operation is created: when the operation supports both modes, a preference runs synchronously and a requirement fails with `NEGOTIATION` (`data.supported: ["sync"]`); with `only`, it fails with `UNSUPPORTED` and `data.maxRunning` or `data.maxRunningPerOwner`. Zero accepts none. The count is per process: a task a custom runner never runs keeps its place.
- `inProcessRunner()`, `manualRunner()`, `AsyncRunner`: the runners (D170).
- `OPERATIONS_COLLECTION`: `"@operations"`; `ASYNC_VERSION`: `"0.3.0"`; `DEFAULT_MAX_RUNNING`, `DEFAULT_MAX_RUNNING_PER_OWNER`; `AsyncOptions`; `conformance`: see below.

It plugs into the core through the execution hook of `@crud-api/core` 0.7.0 (D167): the core applies the negotiation matrix, validates the request as for a synchronous call, and hands the execution to the extension as a closure; `server.operations` (`get`, `watch`, `support`) exposes the states to the Protocols.

## Runner and `waitUntil`

The accept stores the pending state, hands the task (run the operation, store the final state, notify the watchers, then call `meta.onSettled`, so a slow callback never delays them) to the runner and returns; the response never waits for the task.

- `inProcessRunner()` starts the task on the next microtask in the same process and passes its promise to the host's `waitUntil` (`OperationRequest.meta.waitUntil`, design 7.3) when the request carries one, so serverless hosts (Cloudflare Workers `ctx.waitUntil`, Vercel `waitUntil`) keep the process alive until the state is stored and the callbacks are sent. The task never rejects: failures are results stored in the state.
- `manualRunner()` queues tasks and runs them in order only when `settle()` is called (tasks queued while settling included); `size` is the number of queued tasks. It never calls `waitUntil`. For deterministic tests and the conformance vectors.
- A runner of your own implements `run(task, { waitUntil? })`; `task` is a function returning a promise that never rejects.

## `@operations` documents

Each state is one Resource of `@operations`, read and written with the system storage's primitives (`findByIds`, `insert`, `replace`, `find`, `remove`, key `_id`), outside any data transaction (design 6.10: no atomicity with the data):

```
{ _id: <Operation ID>, status: "pending" | "succeeded" | "failed", operation, collection,
  progress?: { done, total? }, createdAt, updatedAt, completedAt?, expiresAt,   // numbers, Unix ms
  pollInterval, owner?: string, context?: <JSON>, meta?: string,                // meta (pending only), output:
  output?: string }                                                             //   ECSON JSON text
```

Times are Unix ms numbers from the Server's clock, so every provider can compare them. `context` is the JSON a Protocol stored to render the result again (`meta.asyncContext`). `output` is the ECSON text of `{ resources, meta }` (success) or `{ error: { code, message, rule?, target?, data }, meta }` (failure), so any provider stores it whatever its native types, and reading it back gives exactly what the synchronous execution returned (the same Warnings, counts, `specs`, Correlation ID and error data). `meta` is the ECSON text of the Metadata of the accepted operation, kept while it is pending for the failure written if it stalls; a final document has none. While a state is pending its stored `expiresAt` stays the accept plus `retention`; lookups report `max(expiresAt, now + retention)` (below). A `null` `progress`, `completedAt`, `owner`, `meta` or `output` reads as absent, for providers that keep absent members as nulls. A stored document without this shape is `INTERNAL` on lookup.

## Behaviour

Decisions D167 to D170 and D179 in `docs/decisions.md` record each reading, and S87 to S97 in `docs/spec-issues.md` the gaps of the specifications (S97 was settled by ASYNC_RETENTION and ASYNC_STALLED); in short:

- **Negotiation** (ASYNC_SERVER_MATRIX, ASYNC_CLIENT_DEFAULT, ASYNC_CLIENT_PREFER, ASYNC_CLIENT_REQUIRE): `meta.async` is `"prefer"`, `"require"` or absent (another value is `INVALID_INPUT`, rule ASYNC_SERVER_MATRIX). A preference never fails: a sync-only operation with `prefer` runs synchronously. `require` on a sync-only operation, and nothing declared on an async-only one, fail with `NEGOTIATION`, rule ASYNC_SERVER_MATRIX, `data.supported` `["sync"]` or `["async"]`. Without the extension `meta.async` is ignored.
- **Accept** (ASYNC_OPERATION_ID, ASYNC_POLL_PENDING): the request is validated first (versions, authorization, the Collection, Parameters, the Subject, the Search Query), and those failures are synchronous (S87); then the pending state is stored and the result is `{ ok: true, resources: null, accepted, meta }`, where `meta` carries the Warnings found so far. The state is retrievable once the accept resolves.
- **Completion** (ASYNC_POLL_SUCCESS, ASYNC_POLL_FAILURE): the final state is `succeeded` or `failed` and its `result` is what the synchronous execution would have returned, a `CrudError` with the same code, message, rule, target and data for failures; under the strict preference, a Warning found before the accept fails the final state with `STRICT_WARNINGS`, as the synchronous run fails (D167). A result the codec cannot write gives a `failed` state with `INTERNAL`.
- **Progress** (ASYNC_PROGRESS): a provider reports `ctx.progress(done, total?)` while the operation runs (`@crud-api/memory` does for `insert` and `remove` primitives with more than one Resource). The latest value is written with `replace`, coalesced: one write in flight, the newest value written after it, values in between never written; a failed progress write is ignored, and the final state keeps the last value. Watchers (`server.operations.watch(id, listener, { principal, correlationId })`, which checks the lookup as `get` does and resolves to `{ ok: true, unwatch }` or the same failure, D336) see each stored state.
- **Lookups** (ASYNC_PROTOCOL_LOOKUP, ASYNC_RETENTION): `server.operations.get(id, { principal, correlationId })` goes through the host's `authorize` (`{ operation: "get", collection: "@operations", id }`; a refusal is `ACCESS_DENIED`). An ID that is not a UUIDv7 in `uuid-hex`, a missing state, a state of another owner and an expired state all fail alike with `NOT_FOUND`, target `operation`. Only the rule differs: ASYNC_RETENTION for an expired state of the Client's own (or without owner), ASYNC_PROTOCOL_LOOKUP otherwise. Over HTTP the rule is not sent, so the `404` responses are identical; over MCP the message differs ("Task has expired" or "Task not found", from MCP Tasks, D175); in process `server.operations.get` gives the rule. The owner is checked first, so a foreign state never shows as expired.
- **Retention and sweep** (ASYNC_RETENTION): a running state never expires. While pending, a state reports `createdAt + retention` until that instant passes, then the lookup instant plus `retention`, so the `expiresAt` a Client sees has never passed and is never later than the final one (HTTP `Expires`, MCP `ttlMs` move with it); progress writes change only `progress` and `updatedAt`. At completion `expiresAt` becomes `completedAt + retention`. From the final `expiresAt` on, by the Server's clock, the state is `NOT_FOUND` even before its document is removed. Every accept first removes up to 100 expired states (`SWEEP_BATCH`; one `find` of the completed states with `expiresAt <= now` and of the pending ones whose stall failure has expired too, one `remove` by IDs), so a larger backlog drains over the next accepts; one sweep runs at a time, and accepts that arrive while it runs wait for it instead of starting another (D335). A failure of the sweep never fails the accept.
- **Stalled operations** (ASYNC_STALLED): an operation stalls at `updatedAt + stallTimeout` (its accept or last progress write), so an operation that reports progress keeps running however long it takes. A stalled operation is ended as `failed` with `INTERNAL`, rule ASYNC_STALLED, completed at that instant and kept for `retention` from it, with the last progress and the Metadata of the accepted operation, as the core gave it to the execution hook (the specs, representation and Correlation ID, and the Warnings found before the accept), so the failure has the Metadata a completion of the run would have had, without the Modified Count. A pending state stored without that Metadata (seeded by hand) gets a rebuilt one: the specs of the enabled extensions, ECSON, its Operation ID as Correlation ID and no Warnings. Whoever notices first writes it: a timer the running task arms (it does not keep the process alive, and each progress write restarts it), a lookup, a late progress report or the late completion; the task then stops waiting for the run, notifies the watchers and calls `onSettled` with the failure, so the HTTP callback is sent. An operation that stalled before its task started never runs. The outcome of a run that completes afterwards is discarded, but what it wrote stays written: a failed stalled write may have changed Resources, before or after the limit.
- **Owner** (D169): with `owner`, a state stores `owner(meta.principal)` when it is a string, and a lookup finds it only when `owner` of the lookup's principal gives the same string; a state without owner is found by any Client that `authorize` lets through. Without `owner`, an Operation ID (a random UUIDv7) is the only secret, so set `owner` or check lookups in `authorize` when Clients must not read each other's states.

## Limitations

- **In-process runner.** A state whose process stops (a crash, a deploy, a serverless host that ignores `waitUntil`) stays pending until it stalls; nothing resumes it. The first lookup after the stall limit then stores the failure, but no callback is sent, since `onSettled` lived in the stopped process. A runner of your own (a queue, a worker) can take its place.
- **`stallTimeout` must exceed the longest silent run.** An operation that runs longer than `stallTimeout` without a progress report is ended as failed even if it was still working; set it above the longest run without progress you expect (providers that report no progress, such as one-Resource writes on `@crud-api/memory`, count from the accept).
- **Stall across processes.** Within one process the stall is decided by the task's own writer. A lookup in another process writes the failure without coordination: a progress write of the running process that lands right after it can turn the document back to pending until the next lookup (the system storage primitives have no conditional write).
- **Progress.** Values between two writes are never stored (coalescing), and progress depends on the provider: `@crud-api/memory` reports nothing for one-Resource primitives, so a write by query without transactions shows none; inside a memory transaction, progress may show writes that a later rollback undoes (the final state is then `failed`).
- **A failed final write** leaves the state pending until it stalls, without `onSettled` and without notifying watchers (the HTTP SSE stream re-reads the state on its own); from then on lookups read it as the stall failure.
- **Sweep.** It runs only on accepts: on a Server that stops accepting, expired documents stay until the next accept (lookups refuse them anyway).
- **Owner.** The owner is derived from `meta.principal` only; a host whose identity lives elsewhere maps it in `owner`.
- **Concurrency on memory.** With `@crud-api/memory` as its own system storage, progress writes outside the data transaction need its per-Collection transaction versions (D179); two concurrent writes on one Collection still roll each other back.

## Conformance

```ts
import { conformance } from "@crud-api/async";
```

`conformance` declares the Asynchronous operations extension specification `0.3.0` (vector spec id `@crud-api/async`) over the CRUD Base specification `0.4.0`. The engine vectors (`conformance/vectors/async/`: 42 cases in `engine-negotiation.json` and `engine-states.json`, many of them `sequence` cases with `execute`, `lookup`, `settle` and `clock` steps) run in the provider conformance kit of `@crud-api/conformance`, which enables `asyncOperations()` per case with a manual runner (D176). The HTTP (43) and MCP (21) vectors of the Async mappings live with the other Protocol vectors. Every rule of `specs/async` is covered (`conformance/COVERAGE.md`).
