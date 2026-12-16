// D169: operation states as Resources of the `@operations` system Collection (design 6.10): the documented shape, the
// exact round trip of the result (ASYNC_POLL_SUCCESS, ASYNC_POLL_FAILURE), retention (ASYNC_RETENTION), lookups
// (ASYNC_PROTOCOL_LOOKUP), the sweep and progress (ASYNC_PROGRESS).
import { createCrudServer, CrudError, type OperationRequest, type OperationState, type PrimitiveRequest, type Provider, type Resource } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";
import { assert, harness } from "../../../test-support/harness.ts";
import { OPERATIONS_COLLECTION } from "../src/index.ts";
import { SWEEP_BATCH } from "../src/store.ts";
import { and, condition, or } from "@unquery/core";
import { DAY, failed, ITEMS, NOW, ok, plain, setup, UUID_V7 } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

/** Records the primitives a provider executes. */
function spy(provider: Provider): PrimitiveRequest[] {
  const seen: PrimitiveRequest[] = [];
  const execute = provider.execute.bind(provider);
  provider.execute = (prepared, ctx) => {
    seen.push(prepared.request);
    return execute(prepared, ctx);
  };
  return seen;
}

describe("accept (ASYNC_OPERATION_ID, D169)", () => {
  test("a pending state with a UUIDv7 `uuid-hex` ID, `expiresAt = createdAt + retention`, stored in the documented shape", async () => {
    const s = setup({ options: { pollInterval: 250 } });
    const state = await s.accept({ operation: "list", collection: "items", params: { bogus: 1 }, meta: { asyncContext: { route: "/items", n: [1] }, correlationId: "c-1" } });
    assert.match(state.id, UUID_V7);
    assert.equal(parseInt(state.id.slice(0, 8) + state.id.slice(9, 13), 16), NOW, "the Server's UUIDv7 generator over its clock");
    assert.deepEqual(state, {
      id: state.id,
      status: "pending",
      operation: "list",
      collection: "items",
      createdAt: NOW,
      updatedAt: NOW,
      expiresAt: NOW + DAY,
      pollInterval: 250,
      context: { route: "/items", n: [1] },
    });
    assert.deepEqual(s.docs(), [
      {
        _id: state.id,
        status: "pending",
        operation: "list",
        collection: "items",
        createdAt: NOW,
        updatedAt: NOW,
        expiresAt: NOW + DAY,
        pollInterval: 250,
        context: { route: "/items", n: [1] },
        // ASYNC_STALLED: the Metadata of the accepted result, kept for the failure of a stalled operation (D186).
        meta: JSON.stringify({
          representation: "ecson",
          specs: { base: "0.4.0", async: "0.3.0" },
          correlationId: "c-1",
          warnings: [{ code: "PARAM_IGNORED", message: "the Parameter bogus is not recognized and was ignored", parameter: "bogus" }],
        }),
      },
    ]);
    assert.equal(s.runner.size, 1, "the run is scheduled, not started");
  });

  test("`owner` is stored when the option gives one", async () => {
    const s = setup({ options: { owner: (principal) => (principal as { user?: string } | undefined)?.user } });
    const mine = await s.accept({ operation: "list", collection: "items", meta: { principal: { user: "ana" } } });
    const anonymous = await s.accept({ operation: "list", collection: "items" });
    assert.equal(s.docs().find((d) => d._id === mine.id)?.owner, "ana");
    assert.ok(!Object.hasOwn(s.docs().find((d) => d._id === anonymous.id) as Resource, "owner"));
    assert.ok(!Object.hasOwn(mine, "owner"), "the state does not carry the owner");
  });

  test("a separate system storage keeps the states; the data provider holds none", async () => {
    const s = setup({ system: {} });
    const state = await s.accept({ operation: "deleteByQuery", collection: "items", query: { filter: { type: "condition", path: ["n"], op: "gte", operand: 2 } } });
    assert.equal(s.docs().length, 1);
    assert.equal(s.provider.testing.snapshot(OPERATIONS_COLLECTION)?.length ?? 0, 0);
    await s.runner.settle();
    assert.equal((await s.state(state.id)).status, "succeeded");
    assert.deepEqual(s.data(), [ITEMS[0]]);
  });
});

describe("lookups (ASYNC_POLL_PENDING, ASYNC_POLL_SUCCESS, ASYNC_POLL_FAILURE)", () => {
  test("pending before the run; succeeded after, with the exact synchronous result, ECSON values and `_meta` included", async () => {
    const request: OperationRequest = {
      operation: "create",
      collection: "items",
      resources: [{ _id: "d1", at: new Date(Date.UTC(2020, 0, 2)), big: 12345678901234567890n, nested: { list: [1, null, "x"] } }],
      meta: { correlationId: "c-1" },
    };
    // The synchronous twin: same clock, same extensions.
    const twinProvider = createMemoryProvider();
    twinProvider.testing.seed("items", ITEMS);
    const twin = createCrudServer({ provider: twinProvider, extensions: [metadata()], clock: () => NOW });
    const expected = await twin.execute(request);
    ok(expected);

    const s = setup({ extensions: [metadata()] });
    const accepted = await s.accept(request);
    const pending = await s.state(accepted.id);
    assert.equal(pending.status, "pending");
    assert.equal(pending.result, undefined);
    assert.deepEqual(pending, accepted);
    await s.runner.settle();
    const done = await s.state(accepted.id);
    assert.equal(done.status, "succeeded");
    assert.equal(done.completedAt, NOW);
    const expectedPlain = plain(expected) as { meta: { specs: Record<string, string> } };
    expectedPlain.meta.specs = { ...expectedPlain.meta.specs, async: "0.3.0" };
    assert.deepEqual(plain(done.result), expectedPlain);
    const resource = (ok(done.result).resources as Resource[])[0] as Resource;
    assert.ok(resource.at instanceof Date);
    assert.equal(typeof resource.big, "bigint");
    assert.ok(typeof resource._meta === "object" && resource._meta !== null, "Metadata's `_meta` survives");
    // The output is ECSON text, whatever the provider's native types.
    const doc = s.docs()[0] as Resource;
    assert.equal(doc.status, "succeeded");
    assert.equal(typeof doc.output, "string");
    assert.deepEqual(s.server.codec.parse(doc.output as string), { resources: (expected as { resources: unknown }).resources, meta: expectedPlain.meta });
  });

  test("a failure rebuilds a CrudError with the same code, message, rule, target and data", async () => {
    const s = setup();
    const conflict = await s.accept({ operation: "create", collection: "items", resources: { _id: "r1" }, meta: { correlationId: "c-2" } });
    const strict = await s.accept({
      operation: "deleteByQuery",
      collection: "items",
      query: { filter: { type: "condition", path: ["n"], op: "gte", operand: 2 } },
      params: { bogus: true },
      meta: { correlationId: "c-3", strict: { strict: true } },
    });
    await s.runner.settle();
    const one = await s.state(conflict.id);
    assert.equal(one.status, "failed");
    const c = failed(one.result, "CONFLICT");
    assert.equal(c.meta.correlationId, "c-2");
    assert.equal(c.meta.modifiedCount, 0);
    const two = await s.state(strict.id);
    const r = failed(two.result, "STRICT_WARNINGS");
    assert.deepEqual(
      (r.error.data.warnings as { code: string }[]).map((w) => w.code),
      ["PARAM_IGNORED"],
    );
    // Same error as the synchronous run.
    const sync = setup();
    const direct = await sync.exec({ operation: "create", collection: "items", resources: { _id: "r1" }, meta: { correlationId: "c-2" } });
    const e = failed(direct, "CONFLICT").error;
    assert.deepEqual({ code: c.error.code, message: c.error.message, rule: c.error.rule, target: c.error.target, data: c.error.data }, { code: e.code, message: e.message, rule: e.rule, target: e.target, data: e.data });
    assert.equal(c.error.name, "CrudError");
  });
});

describe("retention (ASYNC_RETENTION)", () => {
  test("`expiresAt` counts from the completion: `completedAt + retention`", async () => {
    const s = setup({ options: { retention: 60_000 } });
    const accepted = await s.accept({ operation: "list", collection: "items" });
    assert.equal(accepted.expiresAt, NOW + 60_000);
    s.advance(30_000);
    await s.runner.settle();
    const done = await s.state(accepted.id);
    assert.equal(done.completedAt, NOW + 30_000);
    assert.equal(done.updatedAt, NOW + 30_000);
    assert.equal(done.expiresAt, NOW + 90_000);
    assert.equal(s.docs()[0]?.expiresAt, NOW + 90_000);
  });

  test("a running state never expires: past the accept's `expiresAt` it is pending, `expiresAt` moved to the lookup plus retention (S97)", async () => {
    const s = setup({ options: { retention: 1000 } });
    const accepted = await s.accept({ operation: "list", collection: "items" });
    s.advance(999);
    assert.equal((await s.state(accepted.id)).expiresAt, NOW + 1000, "the stored instant while it has not passed");
    s.advance(1);
    const late = await s.state(accepted.id);
    assert.equal(late.status, "pending");
    assert.equal(late.expiresAt, NOW + 2000, "never in the past");
    s.advance(5000);
    assert.equal((await s.state(accepted.id)).expiresAt, NOW + 7000);
    assert.equal(s.docs()[0]?.expiresAt, NOW + 1000, "lookups write nothing");
    await s.runner.settle();
    const done = await s.state(accepted.id);
    assert.equal(done.expiresAt, NOW + 7000, "the final one is not earlier than any reported before");
    s.advance(1000);
    assert.equal(await s.missing(accepted.id), "ASYNC_RETENTION");
    assert.equal(s.docs().length, 1, "still stored until the next sweep");
  });

  test("the sweep removes the expired documents on the next accept, with one `find` then one `remove`, never a running one", async () => {
    const s = setup({ system: {}, options: { retention: 1000 } });
    const a = await s.accept({ operation: "list", collection: "items" });
    await s.runner.settle(); // a completes now and expires in 1000 ms
    const b = await s.accept({ operation: "list", collection: "items" }); // b runs, its stored `expiresAt` passes too
    s.advance(1000);
    const seen = spy(s.system);
    const c = await s.accept({ operation: "list", collection: "items" });
    assert.deepEqual(
      s.docs().map((d) => d._id),
      [b.id, c.id],
    );
    const sweep = seen.filter((r) => r.collection === OPERATIONS_COLLECTION && (r.kind === "find" || r.kind === "remove"));
    assert.deepEqual(
      sweep.map((r) => r.kind),
      ["find", "remove"],
    );
    const find = sweep[0] as Extract<PrimitiveRequest, { kind: "find" }>;
    // Expired, and either completed or pending past its stall failure (D335): pending states never fill the batch.
    assert.deepEqual(find.filter, and([condition(["expiresAt"], "lte", NOW + 1000), or([condition(["status"], "ne", "pending"), condition(["updatedAt"], "lte", NOW + 1000 - DAY - 1000)])]));
    assert.deepEqual(find.page, { kind: "offset", offset: 0, limit: SWEEP_BATCH });
    assert.deepEqual((sweep[1] as Extract<PrimitiveRequest, { kind: "remove" }>).ids, [a.id]);
    // Nothing expired: no `remove`.
    seen.length = 0;
    await s.accept({ operation: "list", collection: "items" });
    assert.deepEqual(
      seen.filter((r) => r.kind === "remove").length,
      0,
    );
  });

  test("the sweep removes a pending state once the failure it gets on stalling has expired (ASYNC_STALLED)", async () => {
    const s = setup({ options: { retention: 1000, stallTimeout: 2000 } });
    const stuck = await s.accept({ operation: "list", collection: "items" });
    s.advance(2999); // stalls at 2000, its failure expires at 3000
    await s.accept({ operation: "list", collection: "items" });
    assert.ok(s.docs().some((d) => d._id === stuck.id));
    s.advance(1);
    const last = await s.accept({ operation: "list", collection: "items" });
    assert.ok(!s.docs().some((d) => d._id === stuck.id));
    assert.ok(s.docs().some((d) => d._id === last.id));
  });

  test("an operation that completes long after the accept's `expiresAt` stores its final state and calls `onSettled` (S97)", async () => {
    const s = setup({ options: { retention: 1000 } });
    const settled: OperationState[] = [];
    const accepted = await s.accept({ operation: "deleteById", collection: "items", id: "r1", meta: { onSettled: (state) => void settled.push(state) } });
    const seen: OperationState[] = [];
    await s.server.operations?.watch(accepted.id, (state) => void seen.push(state));
    s.advance(5000);
    const second = await s.accept({ operation: "list", collection: "items" }); // its sweep leaves the running state
    assert.equal(s.docs().length, 2);
    await s.runner.settle();
    assert.deepEqual(
      s.data().map((r) => r._id),
      ["r2", "r3"],
    );
    const done = await s.state(accepted.id);
    assert.equal(done.status, "succeeded");
    assert.equal(done.expiresAt, NOW + 6000);
    assert.deepEqual(
      settled.map((state) => state.status),
      ["succeeded"],
      "the callback is sent",
    );
    assert.deepEqual(
      seen.map((state) => state.status),
      ["succeeded"],
    );
    assert.equal((await s.state(second.id)).status, "succeeded");
  });

  test("progress writes leave the stored `expiresAt`; the states they report never carry a past one", async () => {
    const s = setup({ system: {}, options: { retention: 1000 }, seed: { items: [1, 2, 3, 4].map((n) => ({ _id: `r${n}`, n })) } });
    const settled: OperationState[] = [];
    const accepted = await s.accept({ operation: "deleteByQuery", collection: "items", query: { filter: { type: "condition", path: ["n"], op: "gte", operand: 1 } }, meta: { onSettled: (state) => void settled.push(state) } });
    const seen: OperationState[] = [];
    const stored: unknown[] = [];
    await s.server.operations?.watch(accepted.id, (state) => {
      seen.push(state);
      stored.push(s.docs()[0]?.expiresAt);
      if (seen.length === 1) s.advance(600); // the run goes on past the accept's `expiresAt`
    });
    s.advance(900);
    await s.runner.settle();
    assert.deepEqual(
      seen.map((state) => [state.status, state.updatedAt - NOW, (state.expiresAt ?? 0) - NOW]),
      [
        ["pending", 900, 1000],
        ["pending", 1500, 2500],
        ["succeeded", 1500, 2500],
      ],
    );
    assert.deepEqual(stored, [NOW + 1000, NOW + 1000, NOW + 2500]);
    const done = await s.state(accepted.id);
    assert.equal(done.status, "succeeded");
    assert.equal(done.expiresAt, NOW + 2500);
    assert.equal(settled.length, 1);
  });

  test("a sweep removes at most SWEEP_BATCH (100) states; a backlog drains over the next accepts (D335)", async () => {
    const s = setup({ system: {} });
    const expired = Array.from({ length: 250 }, (_, i) => ({ _id: `e${String(i).padStart(3, "0")}`, status: "succeeded", operation: "list", collection: "items", createdAt: NOW - 10, updatedAt: NOW - 10, completedAt: NOW - 10, expiresAt: NOW - 1, pollInterval: 1000 }));
    s.system.testing.seed(OPERATIONS_COLLECTION, expired as never);
    const left = (): number => s.docs().filter((d) => String(d._id).startsWith("e")).length;
    await s.accept({ operation: "list", collection: "items" });
    assert.equal(SWEEP_BATCH, 100);
    assert.equal(left(), 150);
    await s.accept({ operation: "list", collection: "items" });
    await s.accept({ operation: "list", collection: "items" });
    assert.equal(left(), 0);
  });

  test("one sweep at a time: concurrent accepts share the sweep in flight (D335)", async () => {
    const s = setup({ system: {}, options: { retention: 1000 } });
    await s.accept({ operation: "list", collection: "items" });
    await s.runner.settle();
    s.advance(2000);
    const seen = spy(s.system);
    const accepted = await Promise.all([1, 2, 3, 4].map(() => s.accept({ operation: "list", collection: "items" })));
    assert.equal(accepted.length, 4);
    const sweeps = seen.filter((r) => r.collection === OPERATIONS_COLLECTION && r.kind === "find");
    assert.equal(sweeps.length, 1);
    assert.equal(seen.filter((r) => r.kind === "remove").length, 1);
  });

  test("a failing sweep never fails the accept", async () => {
    const s = setup({ system: {}, options: { retention: 1000 } });
    await s.accept({ operation: "list", collection: "items" });
    await s.runner.settle();
    s.advance(2000);
    const execute = s.system.execute.bind(s.system);
    s.system.execute = async (prepared, ctx) => {
      if (prepared.request.kind === "find" || prepared.request.kind === "remove") throw new Error("system storage down");
      return execute(prepared, ctx);
    };
    const accepted = await s.accept({ operation: "list", collection: "items" });
    assert.equal((await s.state(accepted.id)).status, "pending");
    assert.equal(s.docs().length, 2);
  });
});

describe("lookups that fail alike (ASYNC_PROTOCOL_LOOKUP)", () => {
  test("unknown and malformed Operation IDs", async () => {
    const s = setup();
    const accepted = await s.accept({ operation: "list", collection: "items" });
    const unknown = `${accepted.id.slice(0, -1)}${accepted.id.endsWith("0") ? "1" : "0"}`;
    assert.equal(await s.missing(unknown), "ASYNC_PROTOCOL_LOOKUP");
    for (const id of ["nope", "", accepted.id.toUpperCase(), "3b241101-e2bb-4255-8caf-4136c566a962", `${accepted.id}0`]) {
      assert.equal(await s.missing(id), "ASYNC_PROTOCOL_LOOKUP", id);
    }
  });

  test("an `owner` that differs from the Client's, or no Client identity, is NOT_FOUND", async () => {
    const s = setup({ options: { owner: (principal) => (principal as { user?: string } | undefined)?.user } });
    const accepted = await s.accept({ operation: "list", collection: "items", meta: { principal: { user: "ana" } } });
    assert.equal((await s.state(accepted.id, { principal: { user: "ana" } })).status, "pending");
    assert.equal(await s.missing(accepted.id, { principal: { user: "bob" } }), "ASYNC_PROTOCOL_LOOKUP");
    assert.equal(await s.missing(accepted.id), "ASYNC_PROTOCOL_LOOKUP");
    // A state stored without an owner is visible to everyone.
    const open = await s.accept({ operation: "list", collection: "items" });
    assert.equal((await s.state(open.id, { principal: { user: "bob" } })).status, "pending");
  });

  test("null optional members read as absent (a provider that keeps absent members as nulls)", async () => {
    const s = setup();
    const accepted = await s.accept({ operation: "list", collection: "items" });
    const doc = s.docs()[0] as Resource;
    s.system.testing.seed(OPERATIONS_COLLECTION, [{ ...doc, progress: { done: 2, total: null }, completedAt: null, owner: null, output: null }]);
    const state = await s.state(accepted.id);
    assert.deepEqual(state, { ...accepted, progress: { done: 2 } });
  });

  test("a malformed stored document is INTERNAL, never a partial state", async () => {
    const errors: unknown[] = [];
    const s = setup({ server: { onError: (error) => errors.push(error) } });
    const accepted = await s.accept({ operation: "list", collection: "items" });
    s.system.testing.seed(OPERATIONS_COLLECTION, [{ _id: accepted.id, status: "weird" }]);
    const found = await s.server.operations?.get(accepted.id);
    assert.ok(found !== undefined && !found.ok);
    assert.equal(found.error.code, "INTERNAL");
    assert.equal(errors.length, 1);
  });
});

describe("progress (ASYNC_PROGRESS, D169)", () => {
  /** The `@operations` writes the system storage receives, as (status, progress) pairs. */
  function writes(seen: PrimitiveRequest[]): [unknown, unknown][] {
    return seen
      .filter((r): r is Extract<PrimitiveRequest, { kind: "replace" }> => r.kind === "replace" && r.collection === OPERATIONS_COLLECTION)
      .map((r) => [r.resource.status, r.resource.progress]);
  }

  test("the provider's reports update the state, coalesced, the final state written last", async () => {
    const s = setup({ system: {}, seed: { items: [1, 2, 3, 4, 5].map((n) => ({ _id: `r${n}`, n })) } });
    const accepted = await s.accept({ operation: "deleteByQuery", collection: "items", query: { filter: { type: "condition", path: ["n"], op: "gte", operand: 1 } } });
    const seen = spy(s.system);
    await s.runner.settle();
    // The memory provider reports 1..5 of 5 in one `remove`: the first write starts at once, the newest value waits
    // for it, the values in between are never written.
    assert.deepEqual(writes(seen), [
      ["pending", { done: 1, total: 5 }],
      ["pending", { done: 5, total: 5 }],
      ["succeeded", { done: 5, total: 5 }],
    ]);
    const done = await s.state(accepted.id);
    assert.deepEqual(done.progress, { done: 5, total: 5 });
    assert.equal(ok(done.result).meta.modifiedCount, 5);
  });

  test("progress also reaches the state when the data provider is the system storage (writes outside the data transaction)", async () => {
    const s = setup({ seed: { items: [1, 2, 3].map((n) => ({ _id: `r${n}`, n })) } });
    const accepted = await s.accept({ operation: "deleteByQuery", collection: "items", query: { filter: { type: "condition", path: ["n"], op: "gte", operand: 1 } } });
    const seen = spy(s.system);
    await s.runner.settle();
    const done = await s.state(accepted.id);
    assert.equal(ok(done.result).meta.modifiedCount, 3);
    assert.deepEqual(s.data(), []);
    assert.deepEqual(writes(seen).at(-1), ["succeeded", { done: 3, total: 3 }]);
  });

  test("a failing progress write is ignored; the final state is still written", async () => {
    const s = setup({ system: {}, seed: { items: [1, 2].map((n) => ({ _id: `r${n}`, n })) } });
    const accepted = await s.accept({ operation: "deleteByQuery", collection: "items", query: { filter: { type: "condition", path: ["n"], op: "gte", operand: 1 } } });
    const execute = s.system.execute.bind(s.system);
    s.system.execute = async (prepared, ctx) => {
      if (prepared.request.kind === "replace" && prepared.request.resource.status === "pending") throw new Error("busy");
      return execute(prepared, ctx);
    };
    await s.runner.settle();
    const done: OperationState = await s.state(accepted.id);
    assert.equal(done.status, "succeeded");
    assert.deepEqual(done.progress, { done: 2, total: 2 });
  });

  test("a final write that fails leaves the state pending until it stalls, then it reads as the stall failure (D169, ASYNC_STALLED)", async () => {
    const s = setup({ system: {} });
    const settled: OperationState[] = [];
    const accepted = await s.accept({ operation: "list", collection: "items", meta: { onSettled: (state) => void settled.push(state) } });
    const execute = s.system.execute.bind(s.system);
    s.system.execute = async (prepared, ctx) => {
      if (prepared.request.kind === "replace") throw new CrudError("UNAVAILABLE", "down");
      return execute(prepared, ctx);
    };
    await s.runner.settle();
    assert.equal((await s.state(accepted.id)).status, "pending");
    assert.deepEqual(settled, []);
    s.advance(DAY);
    const stalled = await s.state(accepted.id);
    assert.equal(stalled.status, "failed");
    failed(stalled.result, "INTERNAL", "ASYNC_STALLED");
    assert.equal(s.docs()[0]?.status, "pending", "the lookup's write failed too; every lookup reads it the same way");
  });
});
