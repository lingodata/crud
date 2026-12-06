# @crud-api/async

The [Asynchronous operations extension](https://lingodata.3gr.am/crud/async/) (`async 0.1.0`) of the CRUD API reference implementation: an operation the Client asks to run asynchronously is accepted at once with an Operation ID (a UUIDv7), runs through a runner, and its state (pending with progress, then the exact synchronous result or error) is kept as a Resource of the `@operations` system Collection until it expires.

ESM only, requires Node 24 or later (also runs on Bun and Deno). Apache-2.0.

## Usage

```ts
import { createCrudServer } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { asyncOperations } from "@crud-api/async";

const server = createCrudServer({ provider: createMemoryProvider(), extensions: [asyncOperations()] });
const accepted = await server.execute({ operation: "deleteByQuery", collection: "items", query: { text: `{"n":{"$gt":1}}` }, meta: { async: "prefer" } });
if (accepted.ok && accepted.accepted !== undefined) {
  const found = await server.operations?.get(accepted.accepted.id); // { ok: true, state: { status: "pending", ... } }
}
```

The extension needs system storage (the data provider when it declares `systemCollections`, or the `system` option of `createCrudServer`). Options: `operations` (default every Base operation and `listByView`), `only` (those operations run only asynchronously), `retention` (ms, default one day), `pollInterval` (ms, default 1000), `runner` (`inProcessRunner()` by default; `manualRunner()` for tests), `generateId` and `owner`.

## `@operations` documents

Each state is one Resource of `@operations`, read and written with the system storage's primitives, outside any data transaction:

```
{ _id: <Operation ID>, status: "pending" | "succeeded" | "failed", operation, collection,
  progress?: { done, total? }, createdAt, updatedAt, completedAt?, expiresAt,   // numbers, Unix ms
  pollInterval, owner?: string, context?: <JSON>, output?: string }             // output: ECSON JSON text
```

`output` is the ECSON text of `{ resources, meta }` (success) or `{ error: { code, message, rule?, target?, data }, meta }` (failure). `expiresAt` is `createdAt + retention` at the accept and `completedAt + retention` at the completion; expired states are removed on the next accept. With the in-process runner, a state whose process stopped stays pending until it expires.
