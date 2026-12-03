// D116: the hook points of phase 7 (extension Parameters, `precondition`, the hook context, the clone source and the
// reserved Fields of single-Resource results).
import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError } from "../src/errors.ts";
import type { BeforeWriteInput, Extension, HookCtx, PreconditionInput } from "../src/extensions.ts";
import { codes, failed, NOW, ok, okList, setup, sql } from "./engine/helpers.ts";

const { describe, test } = harness(import.meta.url);

interface Calls {
  preconditions: PreconditionInput[];
  writes: BeforeWriteInput[];
  ctx: HookCtx[];
}

/** A fake extension that handles `_meta`, defines `x` on the writes by ID and query, and records its hook calls. */
function fake(options: { fail?: (input: PreconditionInput) => boolean } = {}): { extension: Extension; calls: Calls } {
  const calls: Calls = { preconditions: [], writes: [], ctx: [] };
  const extension: Extension = {
    name: "fake",
    spec: "fake",
    versions: ["0.1.0"],
    reservedFields: ["_meta"],
    errorCodes: ["FAKE_FAILED"],
    parameters: [
      {
        name: "x",
        operations: ["patchById", "patchByQuery", "replaceById", "deleteById", "clone"],
        check: (value) => {
          if (typeof value !== "string") throw new CrudError("INVALID_INPUT", "x must be a string", { rule: "FAKE_X" });
        },
      },
    ],
    precondition: (input, ctx) => {
      calls.preconditions.push(input);
      calls.ctx.push(ctx);
      if (options.fail?.(input) === true) throw new CrudError("FAKE_FAILED", "refused", { rule: "FAKE_RULE" });
    },
    beforeWrite: ({ next, ...input }, ctx) => {
      calls.writes.push({ next, ...input });
      calls.ctx.push(ctx);
      return { ...next, _meta: { at: ctx.clock() } };
    },
  };
  return { extension, calls };
}

const seed = { items: [{ _id: "a", n: 1 }, { _id: "b", n: 2 }] };

describe("extension Parameters (D116)", () => {
  test("recognized by the listed operations and passed to the hooks", async () => {
    const { extension, calls } = fake();
    const s = setup({ seed, server: { extensions: [extension] } });
    const r = ok(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { n: 5 } }, params: { x: "v" } }));
    assert.deepEqual(r.meta.warnings, []);
    assert.deepEqual(calls.preconditions[0]?.params, { x: "v" });
    assert.deepEqual(calls.writes[0]?.params, { x: "v" });
  });
  test("PARAM_IGNORED on an operation the Parameter does not list", async () => {
    const { extension } = fake();
    const s = setup({ seed, server: { extensions: [extension] } });
    const r = ok(await s.exec({ operation: "get", collection: "items", id: "a", params: { x: "v" } }));
    assert.deepEqual(codes(r.meta.warnings), ["PARAM_IGNORED:x"]);
  });
  test("PARAM_IGNORED without the extension", async () => {
    const s = setup({ seed });
    const r = ok(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { n: 5 } }, params: { x: "v" } }));
    assert.deepEqual(codes(r.meta.warnings), ["PARAM_IGNORED:x"]);
  });
  test("check fails in step 6, before anything is read", async () => {
    const { extension, calls } = fake();
    const s = setup({ seed, server: { extensions: [extension] } });
    failed(await s.exec({ operation: "patchById", collection: "items", id: "zz", patch: { type: "merge-patch", doc: {} }, params: { x: 1 } }), "INVALID_INPUT", "FAKE_X");
    assert.equal(calls.preconditions.length, 0);
  });
  test("two extensions defining the same Parameter fail at construction", () => {
    assert.throws(() => setup({ server: { extensions: [fake().extension, { ...fake().extension, name: "other", spec: "other", reservedFields: [] }] } }), /both define the Parameter x/);
  });
});

describe("precondition (D116)", () => {
  test("runs before NOT_FOUND with the current state null", async () => {
    const { extension, calls } = fake({ fail: (i) => i.current === null });
    const s = setup({ seed, server: { extensions: [extension] } });
    const r = failed(await s.exec({ operation: "patchById", collection: "items", id: "zz", patch: { type: "merge-patch", doc: {} } }), "FAKE_FAILED", "FAKE_RULE");
    assert.equal(r.meta.modifiedCount, 0);
    assert.equal(calls.preconditions[0]?.operation, "patchById");
  });
  test("runs before UPSERT_DENIED and the upsert", async () => {
    const { extension } = fake({ fail: (i) => i.current === null });
    const s = setup({ seed, server: { extensions: [extension] } });
    failed(await s.exec({ operation: "replaceById", collection: "items", id: "zz", resource: { _id: "zz" }, params: { denyUpsert: true } }), "FAKE_FAILED");
    failed(await s.exec({ operation: "replaceById", collection: "items", id: "zz", resource: { _id: "zz" } }), "FAKE_FAILED");
    assert.equal(s.snapshot().length, 2);
  });
  test("deleteById: refusing leaves the Resource", async () => {
    const { extension } = fake({ fail: () => true });
    const s = setup({ seed, server: { extensions: [extension] } });
    failed(await s.exec({ operation: "deleteById", collection: "items", id: "a" }), "FAKE_FAILED");
    assert.equal(s.snapshot().length, 2);
  });
  test("by query: once per matched Resource after EXPECT_MISMATCH, nothing written when one refuses", async () => {
    const { extension, calls } = fake({ fail: (i) => i.current?._id === "b" });
    const s = setup({ seed, server: { extensions: [extension] } });
    const query = sql("n >= 1");
    failed(await s.exec({ operation: "patchByQuery", collection: "items", query, patch: { type: "merge-patch", doc: { n: 9 } }, params: { expectMatch: 5 } }), "EXPECT_MISMATCH");
    assert.equal(calls.preconditions.length, 0);
    const r = failed(await s.exec({ operation: "patchByQuery", collection: "items", query, patch: { type: "merge-patch", doc: { n: 9 } } }), "FAKE_FAILED");
    assert.equal(r.meta.modifiedCount, 0);
    assert.deepEqual(calls.preconditions.map((p) => p.current?._id), ["a", "b"]);
    assert.deepEqual(s.snapshot().map((x) => x.n), [1, 2]);
  });
  test("the hook context carries the clock, the principal and the codec", async () => {
    const { extension, calls } = fake();
    const s = setup({ seed, server: { extensions: [extension] } });
    ok(await s.exec({ operation: "deleteById", collection: "items", id: "a", meta: { principal: "ana@example.com" } }));
    const ctx = calls.ctx[0] as HookCtx;
    assert.equal(ctx.clock(), NOW);
    assert.equal(ctx.principal, "ana@example.com");
    assert.equal(typeof ctx.codec.stringify, "function");
  });
  test("warnOnce reports a Warning once per operation", async () => {
    const extension: Extension = {
      name: "once",
      spec: "once",
      versions: ["0.1.0"],
      warningCodes: ["ONCE"],
      beforeWrite: ({ next }, ctx) => {
        ctx.warnOnce({ code: "ONCE", message: `for ${String(next._id)}`, field: "f" });
        return next;
      },
    };
    const s = setup({ seed, server: { extensions: [extension] } });
    const r = okList(await s.exec({ operation: "patchByQuery", collection: "items", query: sql("n >= 1"), patch: { type: "merge-patch", doc: { m: 1 } } }));
    assert.deepEqual(codes(r.meta.warnings), ["ONCE:f"]);
  });
});

describe("clone source and reserved Fields of results (D116)", () => {
  test("clone passes the source with its canonical ID", async () => {
    const { extension, calls } = fake();
    const s = setup({ seed, server: { extensions: [extension] } });
    ok(await s.exec({ operation: "clone", collection: "items", id: "a" }));
    const write = calls.writes[0] as BeforeWriteInput;
    assert.deepEqual(write.source, { collection: "items", id: "a", resource: { _id: "a", n: 1 } });
  });
  test("get: meta.reserved is read before the Projection, also through a provider's push-down", async () => {
    const { extension } = fake();
    const s = setup({ memory: { projection: true }, seed: { items: [{ _id: "a", n: 1, _meta: { v: 1 } }] }, server: { extensions: [extension] } });
    const r = ok(await s.exec({ operation: "get", collection: "items", id: "a", params: { fields: "n" } }));
    assert.deepEqual(r.resources, { _id: "a", n: 1 });
    assert.deepEqual(r.meta.reserved, { _meta: { v: 1 } });
    const x = ok(await s.exec({ operation: "get", collection: "items", id: "a", params: { fields: "-_meta" } }));
    assert.deepEqual(x.resources, { _id: "a", n: 1 });
    assert.deepEqual(x.meta.reserved, { _meta: { v: 1 } });
    const y = ok(await s.exec({ operation: "get", collection: "items", id: "a", params: { fields: "_meta.v" } }));
    assert.deepEqual(y.resources, { _id: "a", _meta: { v: 1 } });
  });
  test("single-Resource writes keep the stored reserved Fields, also with return=minimal", async () => {
    const { extension } = fake();
    const s = setup({ seed, server: { extensions: [extension] } });
    const r = ok(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { n: 5 } }, meta: { returnPreference: "minimal" } }));
    assert.equal(r.resources, null);
    assert.deepEqual(r.meta.reserved, { _meta: { at: NOW } });
    const c = ok(await s.exec({ operation: "create", collection: "items", resources: { _id: "c" } }));
    assert.deepEqual(c.meta.reserved, { _meta: { at: NOW } });
  });
  test("absent on list, on a create of a list, on failures and without a handling extension", async () => {
    const { extension } = fake({ fail: () => true });
    const s = setup({ seed: { items: [{ _id: "a", _meta: { v: 1 } }] }, server: { extensions: [extension] } });
    assert.equal(okList(await s.exec({ operation: "list", collection: "items" })).meta.reserved, undefined);
    assert.equal(okList(await s.exec({ operation: "create", collection: "items", resources: [{ _id: "c" }] })).meta.reserved, undefined);
    assert.equal(failed(await s.exec({ operation: "deleteById", collection: "items", id: "a" }), "FAKE_FAILED").meta.reserved, undefined);
    const plain = setup({ seed: { items: [{ _id: "a" }] } });
    assert.equal(ok(await plain.exec({ operation: "get", collection: "items", id: "a" })).meta.reserved, undefined);
  });
});

describe("afterRead input and HookCtx.read (D129)", () => {
  /** An extension with the Parameter `y` on `get` and `list` whose `afterRead` records its input and runs `body`. */
  function reader(body: (ctx: HookCtx) => Promise<void> = async () => {}): { extension: Extension; inputs: unknown[] } {
    const inputs: unknown[] = [];
    const extension: Extension = {
      name: "reader",
      spec: "reader",
      versions: ["0.1.0"],
      parameters: [{ name: "y", operations: ["get", "list"] }],
      afterRead: async (input, ctx) => {
        inputs.push({ operation: input.operation, collection: input.collection, params: input.params, projection: input.projection });
        await body(ctx);
        return input.resources;
      },
    };
    return { extension, inputs };
  }
  const users = { items: [{ _id: "a", n: 1 }], users: [{ _id: "u1", name: "Ana" }, { _id: "u2", name: "Bia" }] };

  test("afterRead receives the operation, the extension's own Parameters and the Client's Projection", async () => {
    const { extension, inputs } = reader();
    const s = setup({ seed: users, server: { extensions: [extension] } });
    ok(await s.exec({ operation: "get", collection: "items", id: "a", params: { y: 1, fields: "n" } }));
    ok(await s.exec({ operation: "list", collection: "items" }));
    assert.deepEqual(inputs, [
      { operation: "get", collection: "items", params: { y: 1 }, projection: { include: [["n"], ["_id"]], exclude: [] } },
      { operation: "list", collection: "items", params: {}, projection: null },
    ]);
  });
  test("read gives the Resources in the order asked, null for missing ones and invalid IDs", async () => {
    let got: unknown;
    const { extension } = reader(async (ctx) => {
      got = await ctx.read("users", ["u2", "zz", "u1", "", "u2"]);
    });
    const s = setup({ seed: users, server: { extensions: [extension] } });
    ok(await s.exec({ operation: "get", collection: "items", id: "a" }));
    assert.deepEqual(got, [{ _id: "u2", name: "Bia" }, null, { _id: "u1", name: "Ana" }, null, { _id: "u2", name: "Bia" }]);
  });
  test("read gives null for a missing Collection, an invalid Slug and a claimed Collection", async () => {
    const got: unknown[] = [];
    const { extension } = reader(async (ctx) => {
      for (const collection of ["nope", "a b", "@schema"]) got.push(await ctx.read(collection, ["u1"]));
    });
    const claim: Extension = { name: "schema", spec: "schema", versions: ["0.1.0"], reservedCollections: ["@schema"] };
    const s = setup({ seed: users, server: { extensions: [extension, claim] } });
    ok(await s.exec({ operation: "get", collection: "items", id: "a" }));
    assert.deepEqual(got, [null, null, null]);
  });
  test("read authorizes each distinct Resource once, as a get with the request's metadata", async () => {
    const asked: unknown[] = [];
    const { extension } = reader(async (ctx) => {
      await ctx.read("users", ["u1", "u2", "u1"]);
      await ctx.read("users", ["u1"]);
    });
    const s = setup({
      seed: users,
      server: {
        extensions: [extension],
        authorize: (request) => {
          asked.push([request.operation, request.collection, request.id ?? null, request.meta?.principal ?? null]);
          return true;
        },
      },
    });
    ok(await s.exec({ operation: "get", collection: "items", id: "a", meta: { principal: "ana" } }));
    assert.deepEqual(asked, [
      ["get", "items", "a", "ana"],
      ["get", "users", "u1", "ana"],
      ["get", "users", "u2", "ana"],
    ]);
  });
  test("a refused read fails the operation with ACCESS_DENIED", async () => {
    const { extension } = reader(async (ctx) => {
      await ctx.read("users", ["u1"]);
    });
    const s = setup({ seed: users, server: { extensions: [extension], authorize: (request) => request.collection !== "users" } });
    const result = await s.exec({ operation: "get", collection: "items", id: "a" });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "ACCESS_DENIED");
  });
  test("read inside beforeWrite sees the stored state", async () => {
    let got: unknown;
    const extension: Extension = {
      name: "w",
      spec: "w",
      versions: ["0.1.0"],
      beforeWrite: async ({ next }, ctx) => {
        got = await ctx.read("users", ["u1"]);
        return next;
      },
    };
    const s = setup({ seed: users, server: { extensions: [extension] } });
    ok(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { n: 2 } } }));
    assert.deepEqual(got, [{ _id: "u1", name: "Ana" }]);
  });
});

describe("ordering and the shared hook state (D137)", () => {
  const ext = (name: string, extra: Partial<Extension> = {}): Extension => ({ name, spec: name, versions: ["0.1.0"], ...extra });
  test("an extension declared before another must come first", () => {
    assert.throws(() => setup({ server: { extensions: [ext("b"), ext("a", { before: ["b"] })] } }), /extension a must come before extension b/);
    setup({ server: { extensions: [ext("a", { before: ["b"] }), ext("b")] } });
    setup({ server: { extensions: [ext("a", { before: ["b"] })] } });
  });
  test("read authorizes before looking at the Collection, so a refusal never depends on it", async () => {
    const asked: string[] = [];
    let got: unknown;
    const extension = ext("r", {
      afterRead: async (input, ctx) => {
        got = await ctx.read("nope", ["x"]);
        return input.resources;
      },
    });
    const s = setup({ seed: { items: [{ _id: "a" }] }, server: { extensions: [extension], authorize: (r) => (asked.push(r.collection), true) } });
    ok(await s.exec({ operation: "get", collection: "items", id: "a" }));
    assert.deepEqual(asked, ["items", "nope"]);
    assert.equal(got, null);
  });
  test("warnOnce compares with every Warning of the sink, also those reported with warn", async () => {
    const extension = ext("w", {
      warningCodes: ["W_X"],
      afterRead: (input, ctx) => {
        ctx.warn({ code: "W_X", message: "one", field: "f" });
        ctx.warnOnce({ code: "W_X", message: "two", field: "f" });
        ctx.warnOnce({ code: "W_X", message: "three", field: "g" });
        ctx.warnOnce({ code: "W_X", message: "four", field: "g" });
        return input.resources;
      },
    });
    const s = setup({ seed: { items: [{ _id: "a" }] }, server: { extensions: [extension] } });
    const r = ok(await s.exec({ operation: "get", collection: "items", id: "a" }));
    assert.deepEqual(r.meta.warnings.map((w) => w.field), ["f", "g"]);
  });
});
