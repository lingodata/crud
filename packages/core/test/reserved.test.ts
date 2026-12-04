// D138: the generic hook points of phase 9 (reserved providers, `attach`, placeholders, owned values, scoped
// Parameters, Result annotations, the per-operation map and the input Representation).
import { assert, harness } from "../../../test-support/harness.ts";
import { createMemoryProvider } from "../../memory/src/index.ts";
import type { Extension, ExtensionEnv, HookCtx } from "../src/extensions.ts";
import type { Ctx, Provider, ProviderTx } from "../src/provider.ts";
import { createCrudServer } from "../src/server.ts";
import type { OperationRequest } from "../src/operation.ts";
import type { Resource } from "../src/types.ts";
import { codes, failed, NOW, ok, okList, setup, sql } from "./engine/helpers.ts";

const { describe, test } = harness(import.meta.url);

const ext = (name: string, extra: Partial<Extension> = {}): Extension => ({ name, spec: name, versions: ["0.1.0"], ...extra });

describe("reserved providers (D138)", () => {
  /** A second memory provider serving `@x`, counting its transactions, and an extension recording its hook calls. */
  function reserved(withProvider = true) {
    const store = createMemoryProvider({ systemCollections: false });
    store.testing.seed("@x", [{ _id: "a", n: 1 }, { _id: "b", n: 2 }]);
    let transactions = 0;
    const transaction = store.transaction as NonNullable<Provider["transaction"]>;
    const provider: Provider = {
      ...store,
      transaction: <T>(fn: (tx: ProviderTx) => Promise<T>, ctx: Ctx) => {
        transactions++;
        return transaction(fn, ctx);
      },
    };
    const seen: string[] = [];
    const extension = ext("x", {
      reservedCollections: ["@x", "@y"],
      ...(withProvider ? { reservedProvider: (collection: string) => (collection.startsWith("@") ? provider : undefined) } : {}),
      precondition: ({ collection }) => void seen.push(`precondition:${collection}`),
      beforeWrite: ({ collection, next }) => (seen.push(`beforeWrite:${collection}`), next),
      afterRead: ({ collection, resources }) => (seen.push(`afterRead:${collection}`), resources),
    });
    const s = setup({ seed: { items: [{ _id: "i" }] }, server: { extensions: [extension] } });
    return { s, store, seen, transactions: () => transactions };
  }

  test("get, list, create, patchById and deleteByQuery run with the reserved provider", async () => {
    const { s, store, seen, transactions } = reserved();
    assert.deepEqual(ok(await s.exec({ operation: "get", collection: "@x", id: "a" })).resources, { _id: "a", n: 1 });
    assert.equal(okList(await s.exec({ operation: "list", collection: "@x" })).resources.length, 2);
    ok(await s.exec({ operation: "create", collection: "@x", resources: { _id: "c", n: 3 } }));
    ok(await s.exec({ operation: "patchById", collection: "@x", id: "a", patch: { type: "merge-patch", doc: { n: 9 } } }));
    const d = okList(await s.exec({ operation: "deleteByQuery", collection: "@x", query: sql("n = 2"), meta: { returnPreference: "representation" } }));
    assert.deepEqual(d.resources, [{ _id: "b", n: 2 }]);
    assert.deepEqual(store.testing.snapshot("@x"), [{ _id: "a", n: 9 }, { _id: "c", n: 3 }]);
    assert.deepEqual(s.snapshot("items"), [{ _id: "i" }]);
    assert.ok(transactions() >= 3, "the writes ran in transactions of the reserved provider");
    assert.deepEqual(new Set(seen), new Set(["afterRead:@x", "beforeWrite:@x", "precondition:@x"]));
  });
  test("a missing reserved Collection is NOT_FOUND on the Collection", async () => {
    const { s } = reserved();
    const r = failed(await s.exec({ operation: "get", collection: "@y", id: "a" }), "NOT_FOUND");
    assert.equal(r.error.target, "collection");
  });
  test("a claimed name without a reserved provider stays UNSUPPORTED (D62)", async () => {
    const { s } = reserved(false);
    failed(await s.exec({ operation: "get", collection: "@x", id: "a" }), "UNSUPPORTED", "COLLECTION_SLUG");
  });
  test("HookCtx.read still reads only data Collections", async () => {
    let got: unknown;
    const store = createMemoryProvider({ systemCollections: false });
    store.testing.seed("@x", [{ _id: "a" }]);
    const extension = ext("x", {
      reservedCollections: ["@x"],
      reservedProvider: () => store,
      beforeWrite: async ({ next }, ctx) => {
        got = [await ctx.read("items", ["i"]), await ctx.read("@x", ["a"])];
        return next;
      },
    });
    const s = setup({ seed: { items: [{ _id: "i", n: 1 }] }, server: { extensions: [extension] } });
    ok(await s.exec({ operation: "patchById", collection: "@x", id: "a", patch: { type: "merge-patch", doc: { n: 2 } } }));
    assert.deepEqual(got, [[{ _id: "i", n: 1 }], null]);
  });
});

describe("attach (D138)", () => {
  test("receives the providers, the codec, the clock and the enabled extensions", () => {
    const envs: ExtensionEnv[] = [];
    const system = createMemoryProvider();
    const s = setup({ server: { system, extensions: [ext("a", { attach: (env) => void envs.push(env) }), ext("b")] } });
    assert.equal(envs.length, 1);
    const env = envs[0] as ExtensionEnv;
    assert.equal(env.provider, s.provider);
    assert.equal(env.system, system);
    assert.equal(env.codec, s.server.codec);
    assert.equal(env.clock(), NOW);
    assert.deepEqual(env.extensions, ["a", "b"]);
  });
  test("a throwing attach stops createCrudServer", () => {
    const extension = ext("a", {
      attach: () => {
        throw new Error("cannot start");
      },
    });
    assert.throws(() => createCrudServer({ provider: createMemoryProvider(), extensions: [extension] }), /cannot start/);
  });
});

describe("placeholders (D138)", () => {
  /**
   * A data provider that shows the placeholder `p` in `items` without storing it: `findByIds` and `find` return it, and
   * a `replace` of it stores it (an insert), as the `@schema` provider does.
   */
  function placeholders(declared: boolean, extensions: Extension[] = []) {
    const base = createMemoryProvider({ transactions: false });
    base.testing.seed("items", [{ _id: "a", n: 1 }]);
    const shown = (): Resource => ({ _id: "p", n: 1, placeholder: true });
    const stored = (): boolean => (base.testing.snapshot("items") ?? []).some((r) => r._id === "p");
    const provider: Provider = {
      ...base,
      async collection(slug, ctx) {
        const info = await base.collection(slug, ctx);
        return info === null || !declared ? info : { ...info, isPlaceholder: (resource: Resource) => resource.placeholder === true };
      },
      async execute(prepared, ctx) {
        const request = prepared.request;
        if (request.kind === "replace" && request.id === "p" && !stored()) {
          const insert = { kind: "insert" as const, collection: request.collection, key: request.key, resources: [request.resource] };
          const written = await base.execute(base.prepare(insert, ctx), ctx);
          return { kind: "replace", resource: (written as { resources: Resource[] }).resources[0] as Resource };
        }
        const result = await base.execute(prepared, ctx);
        if (stored()) return result;
        if (result.kind === "findByIds" && request.kind === "findByIds" && request.ids.includes("p") && !result.resources.some((r) => r._id === "p")) {
          return { kind: "findByIds", resources: [...result.resources, shown()] };
        }
        if (result.kind === "find") return { ...result, resources: [...result.resources, shown()] };
        return result;
      },
    };
    return setup({ server: { provider, extensions } });
  }
  test("create and clone skip RES_CONFLICT for a placeholder", async () => {
    ok(await placeholders(true).exec({ operation: "create", collection: "items", resources: { _id: "p", n: 2 } }));
    ok(await placeholders(true).exec({ operation: "clone", collection: "items", id: "a", newId: "p" }));
    failed(await placeholders(true).exec({ operation: "create", collection: "items", resources: { _id: "a" } }), "CONFLICT", "RES_CONFLICT");
  });
  test("writes over a placeholder are creations: beforeWrite gets previous null, precondition the placeholder", async () => {
    const operations: OperationRequest[] = [
      { operation: "patchById", collection: "items", id: "p", patch: { type: "merge-patch", doc: { n: 2 } } },
      { operation: "replaceById", collection: "items", id: "p", resource: { n: 2 } },
      { operation: "patchByQuery", collection: "items", query: sql("n = 1"), patch: { type: "merge-patch", doc: { n: 2 } } },
      { operation: "replaceByQuery", collection: "items", query: sql("n = 1"), resource: { n: 2 } },
    ];
    for (const request of operations) {
      const previous: Record<string, unknown> = {};
      const current: Record<string, unknown> = {};
      const recorder = ext("recorder", {
        precondition: (input) => void (current[String(input.current?._id)] = input.current),
        beforeWrite: (input) => ((previous[String(input.next._id)] = input.previous), input.next),
      });
      const r = ok(await placeholders(true, [recorder]).exec(request));
      assert.equal(previous.p, null, request.operation);
      assert.deepEqual(current.p, { _id: "p", n: 1, placeholder: true }, request.operation);
      if (request.operation === "replaceById") assert.equal(r.meta.upserted, false);
      if (request.operation.endsWith("ByQuery")) assert.deepEqual(previous.a, { _id: "a", n: 1 }, request.operation);
    }
    // Without isPlaceholder, the shown Resource is the previous state.
    const previous: unknown[] = [];
    const recorder = ext("recorder", { beforeWrite: (input) => (previous.push(input.previous), input.next) });
    ok(await placeholders(false, [recorder]).exec({ operation: "patchById", collection: "items", id: "p", patch: { type: "merge-patch", doc: { n: 2 } } }));
    assert.deepEqual(previous, [{ _id: "p", n: 1, placeholder: true }]);
  });
  test("without isPlaceholder the placeholder conflicts", async () => {
    failed(await placeholders(false).exec({ operation: "create", collection: "items", resources: { _id: "p" } }), "CONFLICT", "RES_CONFLICT");
    failed(await placeholders(false).exec({ operation: "clone", collection: "items", id: "a", newId: "p" }), "CONFLICT", "RES_CONFLICT");
  });
});

describe("owned values (D138)", () => {
  const owner = (calls: unknown[] = []) =>
    ext("owner", {
      ownedValues: async (input) => {
        calls.push(input);
        return (path) => path.length === 1 && path[0] === "a";
      },
    });
  const value = { $x: 1 };
  const requests = [
    { operation: "create", collection: "items", resources: { _id: "n", a: value } },
    { operation: "replaceById", collection: "items", id: "r", resource: { a: value } },
    { operation: "patchById", collection: "items", id: "r", patch: { type: "merge-patch", doc: { a: value } } },
    { operation: "patchByQuery", collection: "items", query: sql("n = 1"), patch: { type: "json-patch", ops: [{ op: "add", path: "/a", value }] } },
    { operation: "clone", collection: "items", id: "r", patch: { type: "merge-patch", doc: { a: value } } },
  ] as const;
  const seed = { items: [{ _id: "r", n: 1 }] };

  test("an owned value passes step 7 and the patch results", async () => {
    for (const request of requests) {
      const calls: unknown[] = [];
      const s = setup({ seed, server: { extensions: [owner(calls)] } });
      ok(await s.exec(structuredClone(request) as never));
      assert.deepEqual(calls, [{ operation: request.operation, collection: "items" }], request.operation);
    }
  });
  test("a value the extension does not own still fails, and without the extension the owned one does", async () => {
    for (const request of requests) {
      const moved = JSON.parse(JSON.stringify(request).replaceAll('"a"', '"b"').replaceAll('"/a"', '"/b"'));
      const code = request.operation === "create" || request.operation === "replaceById" ? "INVALID_INPUT" : "INVALID_PATCH";
      failed(await setup({ seed, server: { extensions: [owner()] } }).exec(moved), code, "FIELDS_NO_PREFIXES");
      failed(await setup({ seed }).exec(structuredClone(request) as never), code, "FIELDS_NO_PREFIXES");
    }
  });
  test("inside an owned value everything is skipped, and the path counts array indexes", async () => {
    const deep = ext("deep", { ownedValues: async () => (path) => path.length === 2 && path[0] === "list" && path[1] === 1 });
    const s = setup({ seed, server: { extensions: [deep] } });
    ok(await s.exec({ operation: "create", collection: "items", resources: { _id: "n", list: [{ ok: 1 }, { $x: { $y: 1 } }] } }));
    failed(await s.exec({ operation: "create", collection: "items", resources: { _id: "m", list: [{ $x: 1 }, {}] } }), "INVALID_INPUT", "FIELDS_NO_PREFIXES");
  });
  test("not called by reads and deletes", async () => {
    const calls: unknown[] = [];
    const s = setup({ seed, server: { extensions: [owner(calls)] } });
    ok(await s.exec({ operation: "get", collection: "items", id: "r" }));
    ok(await s.exec({ operation: "deleteById", collection: "items", id: "r" }));
    assert.deepEqual(calls, []);
  });
});

describe("Parameters scoped to Collections (D138)", () => {
  test("a Parameter whose appliesTo returns false is PARAM_IGNORED, unchecked and not passed to hooks", async () => {
    const checked: unknown[] = [];
    const params: unknown[] = [];
    const extension = ext("p", {
      parameters: [{ name: "y", operations: ["get"], appliesTo: (collection) => collection === "items", check: (value) => void checked.push(value) }],
      afterRead: (input) => (params.push(input.params), input.resources),
    });
    const s = setup({ seed: { items: [{ _id: "a" }], other: [{ _id: "a" }] }, server: { extensions: [extension] } });
    const r = ok(await s.exec({ operation: "get", collection: "other", id: "a", params: { y: 1 } }));
    assert.deepEqual(codes(r.meta.warnings), ["PARAM_IGNORED:y"]);
    assert.deepEqual(checked, []);
    assert.deepEqual(params, [{}]);
    const i = ok(await s.exec({ operation: "get", collection: "items", id: "a", params: { y: 2 } }));
    assert.deepEqual(i.meta.warnings, []);
    assert.deepEqual(checked, [2]);
    assert.deepEqual(params, [{}, { y: 2 }]);
  });
});

describe("Result annotations, the per-operation map and the input Representation (D138)", () => {
  test("annotate reaches meta.annotations on success only", async () => {
    const extension = ext("n", {
      afterRead: (input, ctx) => (ctx.annotate("describedBy", "/@schema/items"), input.resources),
      beforeWrite: ({ next }, ctx) => (ctx.annotate("raw", true), next),
    });
    const s = setup({ seed: { items: [{ _id: "a" }] }, server: { extensions: [extension] } });
    assert.deepEqual(ok(await s.exec({ operation: "get", collection: "items", id: "a" })).meta.annotations, { describedBy: "/@schema/items" });
    assert.deepEqual(ok(await s.exec({ operation: "create", collection: "items", resources: { _id: "b" } })).meta.annotations, { raw: true });
    const f = failed(await s.exec({ operation: "create", collection: "items", resources: { _id: "a" } }), "CONFLICT");
    assert.equal(f.meta.annotations, undefined);
    assert.equal(ok(await s.exec({ operation: "deleteById", collection: "items", id: "a" })).meta.annotations, undefined);
  });
  test("an annotation named __proto__ is an own member of meta.annotations", async () => {
    const extension = ext("p", { afterRead: (input, ctx) => (ctx.annotate("__proto__", { x: 1 }), input.resources) });
    const s = setup({ seed: { items: [{ _id: "a" }] }, server: { extensions: [extension] } });
    const annotations = ok(await s.exec({ operation: "get", collection: "items", id: "a" })).meta.annotations as Record<string, unknown>;
    assert.ok(Object.hasOwn(annotations, "__proto__"));
    assert.deepEqual(Object.getOwnPropertyDescriptor(annotations, "__proto__")?.value, { x: 1 });
    assert.equal(Object.getPrototypeOf(annotations), Object.prototype);
  });

  test("HookCtx.local is shared by the hook calls of one operation and fresh for the next", async () => {
    const maps: Map<string, unknown>[] = [];
    const sizes: number[] = [];
    const extension = ext("l", {
      precondition: (_, ctx) => {
        sizes.push(ctx.local.size);
        maps.push(ctx.local);
        ctx.local.set(`k${ctx.local.size}`, 1);
      },
      beforeWrite: ({ next }, ctx) => (maps.push(ctx.local), next),
    });
    const s = setup({ seed: { items: [{ _id: "a", n: 1 }, { _id: "b", n: 1 }] }, server: { extensions: [extension] } });
    ok(await s.exec({ operation: "patchByQuery", collection: "items", query: sql("n = 1"), patch: { type: "merge-patch", doc: { m: 1 } } }));
    assert.equal(new Set(maps).size, 1);
    assert.deepEqual(sizes, [0, 1]);
    ok(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { m: 2 } } }));
    assert.equal(new Set(maps).size, 2);
    assert.deepEqual(sizes, [0, 1, 0]);
  });
  test("meta.input reaches HookCtx.input, ecson by default", async () => {
    const inputs: HookCtx["input"][] = [];
    const extension = ext("i", { beforeWrite: ({ next }, ctx) => (inputs.push(ctx.input), next) });
    const s = setup({ server: { extensions: [extension] } });
    ok(await s.exec({ operation: "create", collection: "items", resources: { _id: "a" } }));
    ok(await s.exec({ operation: "create", collection: "items", resources: { _id: "b" }, meta: { input: "json" } }));
    assert.deepEqual(inputs, ["ecson", "json"]);
  });
});
