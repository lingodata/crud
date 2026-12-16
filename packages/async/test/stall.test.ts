// ASYNC_STALLED (S97): an operation whose state has no update for `stallTimeout` (counted from the accept or the last
// progress write) is ended by the Server as failed with INTERNAL, its callback (`onSettled`) is sent, and a later
// outcome is discarded. The stall instant is `updatedAt + stallTimeout`, whoever writes the failure.
import type { ExecCtx, OperationRequest, OperationState, PrimitiveRequest, Resource } from "@crud-api/core";
import { createCrudServer } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { assert, harness } from "../../../test-support/harness.ts";
import { asyncOperations, manualRunner, OPERATIONS_COLLECTION } from "../src/index.ts";
import { DAY, failed, NOW, ok, setup, type Setup } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

/**
 * Holds the primitives of the data Collection `items` until `release()`; `before(ctx)` runs first (to report progress
 * or move the clock). The system storage is separate, so its writes never wait.
 */
function hold(s: Setup, before: (ctx: ExecCtx, request: PrimitiveRequest) => void = () => {}): { release(): void; reached: Promise<void> } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  const execute = s.provider.execute.bind(s.provider);
  s.provider.execute = async (prepared, ctx) => {
    if (prepared.request.collection === "items") {
      before(ctx, prepared.request);
      reach();
      await gate;
    }
    return execute(prepared, ctx);
  };
  return { release, reached };
}

const settledBy = (list: OperationState[]) => (state: OperationState) => void list.push(state);

describe("stalled operations (ASYNC_STALLED)", () => {
  test("an operation that stalled before its task started fails with INTERNAL at `updatedAt + stallTimeout`, never runs, and its callback is sent", async () => {
    const s = setup({ system: {} });
    const settled: OperationState[] = [];
    const accepted = await s.accept({ operation: "deleteById", collection: "items", id: "r1", meta: { correlationId: "c-9", onSettled: settledBy(settled) } });
    const seen: OperationState[] = [];
    await s.server.operations?.watch(accepted.id, (state) => void seen.push(state));
    s.advance(DAY - 1);
    assert.equal((await s.state(accepted.id)).status, "pending");
    s.advance(1);
    const state = await s.state(accepted.id);
    assert.equal(state.status, "failed");
    assert.equal(state.completedAt, NOW + DAY);
    assert.equal(state.updatedAt, NOW + DAY);
    assert.equal(state.expiresAt, NOW + 2 * DAY, "kept for the retention from the stall");
    const { error, meta } = failed(state.result, "INTERNAL", "ASYNC_STALLED");
    assert.equal(error.message, `the operation had no update for ${DAY} ms and was ended by the Server`);
    assert.deepEqual(meta, { representation: "ecson", specs: { base: "0.4.0", async: "0.3.0" }, correlationId: "c-9", warnings: [] });
    assert.equal(s.docs()[0]?.status, "failed", "the lookup stored the failure");
    assert.ok(!Object.hasOwn(s.docs()[0] as Resource, "meta"), "a final document keeps no pending Metadata");
    await s.runner.settle();
    assert.deepEqual(
      s.data().map((r) => r._id),
      ["r1", "r2", "r3"],
      "the operation never ran",
    );
    assert.equal(settled.length, 1);
    assert.equal(settled[0]?.status, "failed");
    failed(settled[0]?.result, "INTERNAL", "ASYNC_STALLED");
    assert.deepEqual(
      seen.map((st) => st.status),
      ["failed"],
    );
    s.advance(DAY);
    assert.equal(await s.missing(accepted.id), "ASYNC_RETENTION");
  });

  test("a stuck run: a lookup past the limit ends it, the task sends the callback, and the late completion is discarded", async () => {
    const s = setup({ memory: { transactions: false }, system: {}, options: { stallTimeout: 1000, retention: 5000 } });
    const settled: OperationState[] = [];
    const accepted = await s.accept({ operation: "deleteById", collection: "items", id: "r1", meta: { onSettled: settledBy(settled) } });
    const gate = hold(s);
    const settling = s.runner.settle();
    await gate.reached;
    s.advance(1000);
    const state = await s.state(accepted.id);
    assert.equal(state.status, "failed");
    failed(state.result, "INTERNAL", "ASYNC_STALLED");
    await settling; // the task stopped waiting for the run
    assert.deepEqual(
      settled.map((st) => st.status),
      ["failed"],
    );
    gate.release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(
      s.data().map((r) => r._id),
      ["r2", "r3"],
      "the write applied late: ending an operation does not undo it",
    );
    const after = await s.state(accepted.id);
    assert.equal(after.status, "failed", "the late outcome is discarded");
    assert.equal(after.completedAt, NOW + 1000);
    assert.equal(settled.length, 1);
  });

  test("a completion that comes after the limit, before anything noticed, is discarded: the state is the stall failure", async () => {
    const s = setup({ memory: { transactions: false }, system: {}, options: { stallTimeout: 1000 } });
    const settled: OperationState[] = [];
    const accepted = await s.accept({ operation: "deleteById", collection: "items", id: "r1", meta: { onSettled: settledBy(settled) } });
    const gate = hold(s, () => s.advance(1500));
    gate.release();
    await s.runner.settle();
    const state = await s.state(accepted.id);
    assert.equal(state.status, "failed");
    assert.equal(state.completedAt, NOW + 1000);
    failed(state.result, "INTERNAL", "ASYNC_STALLED");
    assert.deepEqual(
      settled.map((st) => st.status),
      ["failed"],
    );
  });

  test("the limit counts from the last progress write, so an operation that reports progress keeps running", async () => {
    const s = setup({ memory: { transactions: false }, system: {}, options: { stallTimeout: 1000 } });
    const accepted = await s.accept({ operation: "deleteById", collection: "items", id: "r1" });
    let reported = false;
    const gate = hold(s, (ctx) => {
      if (reported) return;
      reported = true;
      s.advance(800);
      ctx.progress?.(0, 1);
    });
    const settling = s.runner.settle();
    await gate.reached;
    await new Promise((resolve) => setTimeout(resolve, 0)); // the progress write lands
    s.advance(900); // 1700 after the accept, 900 after the progress write
    const running = await s.state(accepted.id);
    assert.equal(running.status, "pending");
    assert.equal(running.updatedAt, NOW + 800);
    assert.deepEqual(running.progress, { done: 0, total: 1 });
    s.advance(100);
    const state = await s.state(accepted.id);
    assert.equal(state.status, "failed");
    assert.equal(state.completedAt, NOW + 1800);
    assert.deepEqual(state.progress, { done: 0, total: 1 }, "the failure keeps the last progress");
    await settling;
    gate.release();
  });

  test("the timer ends a stuck run when nobody looks it up (real clock)", async () => {
    const provider = createMemoryProvider({ transactions: false });
    provider.testing.seed("items", [{ _id: "r1" }]);
    const settled: OperationState[] = [];
    const runner = manualRunner();
    const server = createCrudServer({ provider, system: createMemoryProvider(), extensions: [asyncOperations({ stallTimeout: 30, runner })] });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = provider.execute.bind(provider);
    provider.execute = async (prepared, ctx) => {
      if (prepared.request.collection === "items") await gate;
      return execute(prepared, ctx);
    };
    const result = await server.execute({ operation: "deleteById", collection: "items", id: "r1", meta: { async: "require", onSettled: settledBy(settled) } });
    assert.ok(result.ok && result.accepted !== undefined);
    // The stall timer does not keep the process alive (unref); this one does, for the test.
    const alive = setTimeout(() => {}, 10_000);
    await runner.settle(); // resolves once the timer ended the run
    clearTimeout(alive);
    assert.deepEqual(
      settled.map((st) => st.status),
      ["failed"],
    );
    failed(settled[0]?.result, "INTERNAL", "ASYNC_STALLED");
    release();
  });

  test("the failure carries the accepted Metadata exactly: the Warnings found before the accept, the representation and the Correlation ID the core generated (D186)", async () => {
    const request: OperationRequest = { operation: "deleteById", collection: "items", id: "r1", params: { bogus: 1 }, meta: { async: "require", accept: [{ value: "json", q: 1 }] } };
    const s = setup({ system: {} });
    const accepted = await s.exec(request);
    assert.ok(accepted.ok && accepted.accepted !== undefined);
    assert.deepEqual(
      accepted.meta.warnings.map((w) => `${w.code}:${w.parameter}`),
      ["PARAM_IGNORED:bogus"],
    );
    s.advance(DAY);
    const state = await s.state(accepted.accepted.id);
    const { meta } = failed(state.result, "INTERNAL", "ASYNC_STALLED");
    assert.deepEqual(meta, accepted.meta);
    assert.equal(meta.representation, "json");
    assert.notEqual(meta.correlationId, accepted.accepted.id, "the generated Correlation ID, not the Operation ID");
    // The normal completion of the same request has the same Metadata, Warnings included.
    const other = setup({ system: {} });
    const done = await other.exec(request);
    assert.ok(done.ok && done.accepted !== undefined);
    await other.runner.settle();
    const completed = ok((await other.state(done.accepted.id)).result).meta;
    assert.equal(meta.representation, completed.representation);
    assert.deepEqual(meta.specs, completed.specs);
    assert.deepEqual(meta.warnings, completed.warnings);
  });

  test("a seeded pending state without kept Metadata stalls with rebuilt Metadata (its Operation ID as Correlation ID)", async () => {
    const s = setup();
    const id = "0190a5f2-9a00-7c00-8000-00000000abcd";
    s.system.testing.seed(OPERATIONS_COLLECTION, [{ _id: id, status: "pending", operation: "list", collection: "items", createdAt: NOW - DAY, updatedAt: NOW - DAY, expiresAt: NOW, pollInterval: 1000 }]);
    const state = await s.state(id);
    assert.equal(state.status, "failed");
    assert.equal(state.completedAt, NOW);
    assert.deepEqual(failed(state.result, "INTERNAL", "ASYNC_STALLED").meta, { representation: "ecson", specs: { base: "0.4.0", async: "0.3.0" }, correlationId: id, warnings: [] });
  });
});
