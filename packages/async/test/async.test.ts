// D168: the shape of `asyncOperations` (options, negotiation through `support`, one instance per Server, system
// storage, `@operations` never a CRUD Collection) and `watch` (D172).
import { createCrudServer, type OperationName, type OperationState } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { assert, harness } from "../../../test-support/harness.ts";
import { ASYNC_VERSION, asyncOperations, conformance, DEFAULT_MAX_RUNNING, DEFAULT_MAX_RUNNING_PER_OWNER, OPERATIONS_COLLECTION, type AsyncOptions } from "../src/index.ts";
import { failed, ok, setup } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

const DELETE_ALL = { operation: "deleteByQuery", collection: "items", query: { filter: { type: "condition", path: ["n"], op: "gte", operand: 1 } } } as const;

describe("asyncOperations (D168)", () => {
  test("exports and the extension's declaration", () => {
    assert.equal(ASYNC_VERSION, "0.3.0");
    assert.equal(OPERATIONS_COLLECTION, "@operations");
    assert.deepEqual({ ...conformance }, { spec: "@crud-api/async", version: "0.3.0", base: "0.4.0", extension: "async" });
    const extension = asyncOperations();
    assert.equal(extension.name, "async");
    assert.equal(extension.spec, "async");
    assert.deepEqual([...extension.versions], ["0.3.0"]);
    assert.equal(extension.needsSystemStorage, true);
    assert.equal(extension.reservedCollections, undefined, "`@operations` is never a CRUD Collection (design 6.10)");
    assert.equal(extension.errorCodes, undefined);
    assert.ok(extension.execution !== undefined);
    const s = setup();
    assert.deepEqual(s.server.description.extensions, ["async"]);
    assert.deepEqual([...(s.server.description.specs.async ?? [])], ["0.3.0"]);
  });

  test("options are validated at construction (TypeError)", () => {
    const bad: unknown[] = [
      null,
      "fast",
      { operations: "list" },
      { operations: ["list", "frobnicate"] },
      { operations: [1] },
      { only: "yes" },
      { retention: 0 },
      { retention: -1 },
      { retention: 1.5 },
      { retention: "1000" },
      { retention: Number.POSITIVE_INFINITY },
      { pollInterval: 0 },
      { pollInterval: 2.5 },
      { retention: Number.MAX_SAFE_INTEGER },
      { retention: 315_360_000_001 },
      { pollInterval: 315_360_000_001 },
      { stallTimeout: 0 },
      { stallTimeout: 1.5 },
      { stallTimeout: "1000" },
      { stallTimeout: 315_360_000_001 },
      { runner: {} },
      { runner: null },
      { runner: { run: "now" } },
      { generateId: "id" },
      { owner: "ana" },
      { maxRunning: -1 },
      { maxRunning: 1.5 },
      { maxRunning: "10" },
      { maxRunning: Number.POSITIVE_INFINITY },
      { maxRunningPerOwner: -1 },
      { maxRunningPerOwner: "10" },
    ];
    for (const options of bad) assert.throws(() => asyncOperations(options as AsyncOptions), TypeError, JSON.stringify(options));
    asyncOperations({ operations: [], only: false, retention: 1, stallTimeout: 1, pollInterval: 1, owner: () => undefined, generateId: () => "x", maxRunning: 0, maxRunningPerOwner: 0 });
    asyncOperations({ retention: 315_360_000_000, stallTimeout: 315_360_000_000, pollInterval: 315_360_000_000 }); // ten years, the largest (D168)
    asyncOperations(undefined);
  });

  test("without system storage the Server does not start (D6)", () => {
    const provider = createMemoryProvider({ systemCollections: false });
    assert.throws(() => createCrudServer({ provider, extensions: [asyncOperations()] }), /system storage/);
  });

  test("one instance per Server: a second `attach` throws", () => {
    const extension = asyncOperations();
    createCrudServer({ provider: createMemoryProvider(), extensions: [extension] });
    assert.throws(() => createCrudServer({ provider: createMemoryProvider(), extensions: [extension] }), /one instance per Server/);
  });

  test("a hook used before `attach` throws", async () => {
    const extension = asyncOperations();
    await assert.rejects(() => (extension.execution?.get("x", {}) ?? Promise.resolve()) as Promise<unknown>, /attach/);
  });
});

describe("negotiation (ASYNC_SERVER_MATRIX)", () => {
  test("by default every Base operation and `listByView` support both modes; nothing declared is synchronous", async () => {
    const extension = asyncOperations();
    const support = extension.execution?.support;
    assert.ok(support !== undefined);
    for (const operation of ["get", "list", "create", "clone", "patchById", "patchByQuery", "replaceById", "replaceByQuery", "deleteById", "deleteByQuery", "listByView"] as OperationName[]) {
      assert.equal(support(operation, "items"), "both", operation);
    }
    const s = setup();
    const sync = await s.exec({ operation: "get", collection: "items", id: "r1" });
    assert.ok(sync.ok && sync.accepted === undefined);
    assert.deepEqual(sync.resources, { _id: "r1", n: 1 });
    assert.equal(s.docs().length, 0);
  });

  test("`only: true` for `deleteByQuery`: a plain call is NEGOTIATION, `require` is accepted; other operations sync only", async () => {
    const s = setup({ options: { operations: ["deleteByQuery"], only: true } });
    const plain = failed(await s.exec(DELETE_ALL), "NEGOTIATION", "ASYNC_SERVER_MATRIX");
    assert.deepEqual(plain.error.data.supported, ["async"]);
    assert.equal(s.data().length, 3, "nothing deleted");
    const accepted = await s.accept(DELETE_ALL);
    assert.equal(accepted.status, "pending");
    const get = failed(await s.exec({ operation: "get", collection: "items", id: "r1", meta: { async: "require" } }), "NEGOTIATION", "ASYNC_SERVER_MATRIX");
    assert.deepEqual(get.error.data.supported, ["sync"]);
  });

  test("an operation outside `operations` with `require` is NEGOTIATION; with `prefer` it runs synchronously", async () => {
    const s = setup({ options: { operations: ["list"] } });
    const r = failed(await s.exec({ operation: "create", collection: "items", resources: { _id: "x" }, meta: { async: "require" } }), "NEGOTIATION", "ASYNC_SERVER_MATRIX");
    assert.deepEqual(r.error.data.supported, ["sync"]);
    const sync = await s.exec({ operation: "create", collection: "items", resources: { _id: "x" }, meta: { async: "prefer" } });
    assert.ok(sync.ok && sync.accepted === undefined);
    const list = await s.exec({ operation: "list", collection: "items", meta: { async: "prefer" } });
    assert.ok(list.ok && list.accepted !== undefined);
  });

  test("a Collection named `@operations` by a Client is NOT_FOUND, target `collection` (design 6.10)", async () => {
    const s = setup();
    const accepted = await s.accept({ operation: "list", collection: "items" });
    for (const meta of [{}, { async: "require" as const }]) {
      const r = failed(await s.exec({ operation: "get", collection: OPERATIONS_COLLECTION, id: accepted.id, meta }), "NOT_FOUND", "COLLECTION_SLUG");
      assert.equal(r.error.target, "collection");
      failed(await s.exec({ operation: "list", collection: OPERATIONS_COLLECTION, meta }), "NOT_FOUND", "COLLECTION_SLUG");
      failed(await s.exec({ operation: "deleteByQuery", collection: OPERATIONS_COLLECTION, meta }), "NOT_FOUND", "COLLECTION_SLUG");
    }
    assert.equal(s.docs().length, 1);
  });
});

describe("running limit (ASYNC_RUNNING_LIMIT, D332)", () => {
  const LIST = { operation: "list", collection: "items" } as const;

  test("finite defaults: 1000 in total, 100 for each Client", async () => {
    assert.equal(DEFAULT_MAX_RUNNING, 1000);
    assert.equal(DEFAULT_MAX_RUNNING_PER_OWNER, 100);
    const s = setup();
    for (let i = 0; i < 100; i++) await s.accept({ ...LIST, meta: { principal: "ana" } });
    const r = failed(await s.exec({ ...LIST, meta: { async: "require", principal: "ana" } }), "NEGOTIATION", "ASYNC_RUNNING_LIMIT");
    assert.deepEqual(r.error.data, { supported: ["sync"] });
    await s.accept({ ...LIST, meta: { principal: "bob" } });
    await s.accept(LIST); // no principal: counted only in total
    assert.equal(s.docs().length, 102);
  });

  test("concurrent accepts never pass the limit together; a preference past it runs synchronously without reporting an error", async () => {
    const errors: unknown[] = [];
    const s = setup({ options: { maxRunning: 2 }, server: { onError: (error) => errors.push(error) } });
    const results = await Promise.all([0, 1, 2, 3].map(() => s.exec({ ...LIST, meta: { async: "prefer" } })));
    assert.equal(results.filter((r) => r.ok && r.accepted !== undefined).length, 2);
    assert.equal(results.filter((r) => r.ok && r.accepted === undefined && Array.isArray(r.resources)).length, 2);
    assert.equal(s.docs().length, 2);
    assert.equal(s.runner.size, 2);
    assert.deepEqual(errors, []);
  });

  test("a place is given back when the task ends, and when the accept fails before handing the task over", async () => {
    let calls = 0;
    const s = setup({ options: { maxRunning: 1, generateId: () => (calls++ === 0 ? "not-a-uuid" : "0190a5f2-9a00-7c00-8000-00000000abcd") } });
    failed(await s.exec({ ...LIST, meta: { async: "require" } }), "INTERNAL");
    await s.accept(LIST);
    failed(await s.exec({ ...LIST, meta: { async: "require" } }), "NEGOTIATION", "ASYNC_RUNNING_LIMIT");
    await s.runner.settle();
    const t = setup({ options: { maxRunning: 1 } });
    await t.accept({ operation: "get", collection: "items", id: "missing" });
    await t.runner.settle(); // a failed operation also ends its task
    await t.accept(LIST);
  });

  test("an async-only operation past the limit fails with UNSUPPORTED and the limit that was reached", async () => {
    const s = setup({ options: { only: true, maxRunning: 5, maxRunningPerOwner: 1, owner: (principal) => (typeof principal === "string" ? principal : undefined) } });
    await s.accept({ ...LIST, meta: { principal: "ana" } });
    for (const async of ["prefer", "require"] as const) {
      const r = failed(await s.exec({ ...LIST, meta: { async, principal: "ana" } }), "UNSUPPORTED", "ASYNC_RUNNING_LIMIT");
      assert.deepEqual(r.error.data, { maxRunningPerOwner: 1 });
    }
    const zero = setup({ options: { only: true, maxRunning: 0 } });
    assert.deepEqual(failed(await zero.exec({ ...LIST, meta: { async: "require" } }), "UNSUPPORTED", "ASYNC_RUNNING_LIMIT").error.data, { maxRunning: 0 });
    assert.equal(zero.docs().length, 0);
  });
});

describe("Operation IDs (ASYNC_OPERATION_ID)", () => {
  test("`generateId` gives the Operation ID; a value that is not a UUIDv7 in `uuid-hex` fails the accept with INTERNAL", async () => {
    const id = "0190a5f2-9a00-7c00-8000-00000000abcd";
    const s = setup({ options: { generateId: () => id } });
    assert.equal((await s.accept({ operation: "list", collection: "items" })).id, id);
    for (const value of ["0190a5f2-9a00-4c00-8000-00000000abcd", "0190A5F2-9A00-7C00-8000-00000000ABCD", "0190a5f2-9a00-7c00-c000-00000000abcd", "x", 7]) {
      const errors: unknown[] = [];
      const t = setup({ options: { generateId: () => value as string }, server: { onError: (error) => errors.push(error) } });
      const r = failed(await t.exec({ operation: "list", collection: "items", meta: { async: "require" } }), "INTERNAL");
      assert.ok(!r.error.message.includes(String(value)));
      assert.equal(errors.length, 1);
      assert.equal(t.docs().length, 0);
      assert.equal(t.runner.size, 0);
    }
  });

  test("a failing insert of the pending state fails the accept with INTERNAL and schedules nothing", async () => {
    const s = setup({ system: {} });
    s.system.execute = async () => {
      throw new Error("system storage down");
    };
    failed(await s.exec({ operation: "list", collection: "items", meta: { async: "require" } }), "INTERNAL");
    assert.equal(s.runner.size, 0);
  });
});

describe("watch (D172)", () => {
  test("listeners get every progress write and the completion, then nothing; unsubscribing stops them", async () => {
    const s = setup({ system: {}, seed: { items: [1, 2, 3, 4].map((n) => ({ _id: `r${n}`, n })) } });
    const accepted = await s.accept(DELETE_ALL);
    const seen: OperationState[] = [];
    const stopped: OperationState[] = [];
    await s.server.operations?.watch(accepted.id, (state) => void seen.push(state));
    const stop = await s.server.operations?.watch(accepted.id, (state) => void stopped.push(state));
    await s.server.operations?.watch(accepted.id, () => {
      throw new Error("a throwing listener harms nobody");
    });
    assert.ok(stop !== undefined && stop.ok);
    stop.unwatch();
    await s.runner.settle();
    assert.deepEqual(
      seen.map((state) => [state.status, state.progress]),
      [
        ["pending", { done: 1, total: 4 }],
        ["pending", { done: 4, total: 4 }],
        ["succeeded", { done: 4, total: 4 }],
      ],
    );
    assert.deepEqual(seen.at(-1), await s.state(accepted.id));
    assert.equal(ok(seen.at(-1)?.result).meta.modifiedCount, 4);
    assert.deepEqual(stopped, []);
    // Watchers are dropped after completion: a later run of the same ID cannot reach them.
    const again = seen.length;
    await s.accept({ operation: "list", collection: "items" });
    await s.runner.settle();
    assert.equal(seen.length, again);
  });

  test("watchers get the final state before `onSettled` runs, so a slow callback never delays them (D170, amended)", async () => {
    const s = setup();
    const seen: string[] = [];
    let release = (): void => {};
    let atSettled: string[] | undefined;
    const accepted = await s.accept({
      operation: "list",
      collection: "items",
      meta: {
        onSettled: () => {
          atSettled = [...seen];
          return new Promise<void>((resolve) => {
            release = resolve;
          });
        },
      },
    });
    await s.server.operations?.watch(accepted.id, (state) => void seen.push(state.status));
    const settling = s.runner.settle();
    for (let i = 0; i < 10_000 && atSettled === undefined; i++) await Promise.resolve();
    assert.deepEqual(atSettled, ["succeeded"]);
    release();
    await settling;
    assert.deepEqual(seen, ["succeeded"]);
  });

  test("watching fails as the lookup fails: an unknown ID, or a state of another owner, is NOT_FOUND and registers nothing (D336)", async () => {
    const s = setup({ options: { owner: (principal) => (typeof principal === "string" ? principal : undefined) } });
    const seen: OperationState[] = [];
    const unknown = await s.server.operations?.watch("0190a5f2-9a00-7c00-8000-00000000abcd", (state) => void seen.push(state));
    assert.ok(unknown !== undefined && !unknown.ok);
    assert.equal(unknown.error.code, "NOT_FOUND");
    assert.equal(unknown.error.target, "operation");
    const accepted = await s.accept({ operation: "list", collection: "items", meta: { principal: "ana" } });
    const foreign = await s.server.operations?.watch(accepted.id, (state) => void seen.push(state), { principal: "bia" });
    assert.ok(foreign !== undefined && !foreign.ok);
    assert.equal(foreign.error.code, "NOT_FOUND");
    const mine = await s.server.operations?.watch(accepted.id, (state) => void seen.push(state), { principal: "ana" });
    assert.ok(mine !== undefined && mine.ok);
    await s.runner.settle();
    assert.deepEqual(
      seen.map((state) => state.status),
      ["succeeded"],
      "only the owner's listener fires",
    );
    mine.unwatch();
    mine.unwatch(); // idempotent
  });
});
