// D170: the runner (design 7.3): `inProcessRunner` starts each task at once and hands it to the host's `waitUntil`;
// `manualRunner` queues tasks until `settle`. The task stores the final state, then calls `onSettled`, then notifies
// the watchers.
import type { OperationState } from "@crud-api/core";
import { assert, harness } from "../../../test-support/harness.ts";
import { inProcessRunner, manualRunner } from "../src/index.ts";
import { ok, setup } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

describe("inProcessRunner", () => {
  test("starts the task without being awaited, and passes its promise to `waitUntil`", async () => {
    const runner = inProcessRunner();
    const given: Promise<unknown>[] = [];
    let ran = 0;
    runner.run(
      async () => {
        ran++;
      },
      { waitUntil: (promise) => void given.push(promise) },
    );
    assert.equal(given.length, 1);
    await given[0];
    assert.equal(ran, 1);
  });

  test("a rejected task and a throwing `waitUntil` are swallowed", async () => {
    const runner = inProcessRunner();
    const given: Promise<unknown>[] = [];
    runner.run(() => Promise.reject(new Error("never seen")), { waitUntil: (promise) => void given.push(promise) });
    await given[0]; // resolves
    runner.run(async () => {}, {
      waitUntil: () => {
        throw new Error("host failure");
      },
    });
    runner.run(async () => {}, {});
  });

  test("through the extension: `meta.waitUntil` receives the task, which completes the operation", async () => {
    const given: Promise<unknown>[] = [];
    const s = setup({ options: { runner: inProcessRunner() } });
    const accepted = await s.accept({ operation: "deleteById", collection: "items", id: "r1", meta: { waitUntil: (promise) => void given.push(promise) } });
    assert.equal(given.length, 1);
    await given[0];
    const done = await s.state(accepted.id);
    assert.equal(done.status, "succeeded");
    assert.equal(ok(done.result).meta.modifiedCount, 1);
    assert.equal(s.data().length, 2);
  });
});

describe("manualRunner", () => {
  test("queues tasks and runs them in order on `settle`, with those queued while settling", async () => {
    const runner = manualRunner();
    const order: string[] = [];
    runner.run(async () => void order.push("a"), {});
    runner.run(async () => {
      order.push("b");
      runner.run(async () => void order.push("d"), {});
    }, {});
    runner.run(() => Promise.reject(new Error("ignored")), {});
    runner.run(async () => void order.push("c"), {});
    assert.equal(runner.size, 4);
    assert.deepEqual(order, []);
    await runner.settle();
    assert.deepEqual(order, ["a", "b", "c", "d"]);
    assert.equal(runner.size, 0);
    await runner.settle(); // nothing queued
  });

  test("two `settle` calls at once run each task once", async () => {
    const runner = manualRunner();
    let ran = 0;
    for (let i = 0; i < 3; i++) runner.run(async () => void ran++, {});
    await Promise.all([runner.settle(), runner.settle()]);
    assert.equal(ran, 3);
  });
});

describe("the task (D170)", () => {
  test("the final state is stored, the watchers are notified, then `onSettled` runs (D170, amended)", async () => {
    const s = setup();
    const order: string[] = [];
    let seenInside: OperationState | undefined;
    const accepted = await s.accept({
      operation: "list",
      collection: "items",
      meta: {
        onSettled: async (state) => {
          order.push(`settled:${state.status}`);
          seenInside = await s.state(state.id); // already stored
        },
      },
    });
    await s.server.operations?.watch(accepted.id, (state) => void order.push(`watch:${state.status}`));
    await s.runner.settle();
    assert.deepEqual(order, ["watch:succeeded", "settled:succeeded"]);
    assert.equal(seenInside?.status, "succeeded");
  });

  test("a failing `onSettled` is ignored", async () => {
    const s = setup();
    const seen: string[] = [];
    const thrown = await s.accept({
      operation: "list",
      collection: "items",
      meta: {
        onSettled: () => {
          throw new Error("callback failed");
        },
      },
    });
    const rejected = await s.accept({ operation: "list", collection: "items", meta: { onSettled: () => Promise.reject(new Error("callback failed")) } });
    await s.server.operations?.watch(thrown.id, (state) => void seen.push(state.status));
    await s.runner.settle();
    assert.equal((await s.state(thrown.id)).status, "succeeded");
    assert.equal((await s.state(rejected.id)).status, "succeeded");
    assert.deepEqual(seen, ["succeeded"]);
  });
});
