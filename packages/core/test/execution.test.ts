// D167: the execution hook (design 7 "execution mode", 7.3): the negotiation matrix (ASYNC_SERVER_MATRIX,
// ASYNC_CLIENT_DEFAULT), the accepted result, the closure `run` that resolves exactly the synchronous result,
// `ExecCtx.progress` (ASYNC_PROGRESS) and `CrudServer.operations`.
import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError } from "../src/errors.ts";
import type { ExecutionHook, Extension, ExtensionEnv, OperationState } from "../src/extensions.ts";
import { isUuidHex } from "../src/ids.ts";
import { negotiateExecution, type AsyncDeclaration, type ExecutionSupport } from "../src/negotiation.ts";
import type { OperationRequest, OperationResult } from "../src/operation.ts";
import type { ExecCtx, Provider } from "../src/provider.ts";
import type { CrudServerOptions } from "../src/server.ts";
import type { OperationName, Resource } from "../src/types.ts";
import { codes, failed, items, NOW, ok, setup, sql } from "./engine/helpers.ts";

const { describe, test } = harness(import.meta.url);

describe("negotiateExecution (ASYNC_SERVER_MATRIX, ASYNC_CLIENT_DEFAULT)", () => {
  const cells: [ExecutionSupport, AsyncDeclaration | undefined, "sync" | "async" | "NEGOTIATION"][] = [
    ["sync", undefined, "sync"],
    ["sync", "prefer", "sync"],
    ["sync", "require", "NEGOTIATION"],
    ["async", undefined, "NEGOTIATION"],
    ["async", "prefer", "async"],
    ["async", "require", "async"],
    ["both", undefined, "sync"],
    ["both", "prefer", "async"],
    ["both", "require", "async"],
  ];
  for (const [support, declared, expected] of cells) {
    test(`${support} / ${declared ?? "nothing"}: ${expected}`, () => {
      if (expected !== "NEGOTIATION") {
        assert.equal(negotiateExecution(support, declared), expected);
        return;
      }
      assert.throws(
        () => negotiateExecution(support, declared),
        (error: unknown) => {
          assert.ok(error instanceof CrudError);
          assert.equal(error.code, "NEGOTIATION");
          assert.equal(error.rule, "ASYNC_SERVER_MATRIX");
          assert.deepEqual(error.data.supported, [support]);
          return true;
        },
      );
    });
  }

  test("ASYNC_CLIENT_DEFAULT: nothing declared is synchronous only", () => {
    assert.equal(negotiateExecution("both", undefined), "sync");
  });

  test("any other declaration is INVALID_INPUT", () => {
    for (const value of ["maybe", "", true, 1, null]) {
      assert.throws(
        () => negotiateExecution("both", value as unknown as AsyncDeclaration),
        (error: unknown) => error instanceof CrudError && error.code === "INVALID_INPUT" && error.rule === "ASYNC_SERVER_MATRIX",
      );
    }
  });
});

interface Accepted {
  input: Parameters<ExecutionHook["accept"]>[0];
  state: OperationState;
}

/** A fake execution extension: states in a `Map`, `run` called only when the test says. */
function fakeAsync(options: { support?: (operation: OperationName, collection: string) => ExecutionSupport; name?: string; acceptThrows?: unknown } = {}) {
  const states = new Map<string, OperationState>();
  const accepted: Accepted[] = [];
  const listeners = new Map<string, ((state: OperationState) => void)[]>();
  const lookups: { id: string; meta: unknown }[] = [];
  const env: { value?: ExtensionEnv } = {};
  let n = 0;
  const hook: ExecutionHook = {
    support: options.support ?? (() => "both"),
    async accept(input) {
      if (options.acceptThrows !== undefined) throw options.acceptThrows;
      const now = NOW;
      const state: OperationState = { id: `op-${++n}`, status: "pending", operation: input.operation, collection: input.collection, createdAt: now, updatedAt: now };
      states.set(state.id, state);
      accepted.push({ input, state });
      return state;
    },
    async get(id, meta) {
      lookups.push({ id, meta });
      const state = states.get(id);
      if (state === undefined) throw new CrudError("NOT_FOUND", `operation ${id} not found`, { target: "operation", rule: "ASYNC_PROTOCOL_LOOKUP" });
      return state;
    },
    watch(id, listener) {
      const list = listeners.get(id) ?? [];
      list.push(listener);
      listeners.set(id, list);
      return () => listeners.set(id, (listeners.get(id) ?? []).filter((l) => l !== listener));
    },
  };
  const extension: Extension = {
    name: options.name ?? "async",
    spec: options.name ?? "async",
    versions: ["0.3.0"],
    execution: hook,
    attach: (e) => {
      env.value = e;
    },
  };
  /** Runs the closure of the i-th accepted operation, recording the progress it reports. */
  const run = async (i = 0): Promise<{ result: OperationResult; progress: [number, number | undefined][] }> => {
    const entry = accepted[i];
    assert.ok(entry !== undefined, `no accepted operation ${i}`);
    const progress: [number, number | undefined][] = [];
    const result = await entry.input.run((done, total) => void progress.push([done, total]));
    return { result, progress };
  };
  return { extension, hook, states, accepted, listeners, lookups, env, run };
}

/** A result without class instances, so results of two servers compare structurally on every runtime. */
function plain(result: OperationResult): unknown {
  if (result.ok) return { ok: true, resources: result.resources, meta: result.meta, accepted: result.accepted };
  const e = result.error;
  return { ok: false, error: { code: e.code, message: e.message, rule: e.rule, target: e.target, data: e.data }, meta: result.meta };
}

const SEED = { items: items(3) };

describe("the accepted result (D167)", () => {
  test("async: resources null, the pending state, specs, representation, Correlation ID and the Warnings found so far", async () => {
    const a = fakeAsync();
    const s = setup({ seed: SEED, server: { extensions: [a.extension] } });
    const result = await s.exec({ operation: "list", collection: "items", params: { bogus: 1 }, meta: { async: "prefer", correlationId: "c-1" } });
    const r = ok(result);
    assert.equal(r.resources, null);
    assert.ok(result.ok && result.accepted !== undefined);
    assert.equal(result.accepted.id, "op-1");
    assert.equal(result.accepted.status, "pending");
    assert.deepEqual(r.meta, { representation: "ecson", specs: { base: "0.4.0", async: "0.3.0" }, correlationId: "c-1", warnings: r.meta.warnings });
    assert.deepEqual(codes(r.meta.warnings), ["PARAM_IGNORED:bogus"]);
    assert.equal(a.accepted.length, 1);
    assert.equal(a.accepted[0]?.input.operation, "list");
    assert.equal(a.accepted[0]?.input.collection, "items");
    assert.equal(a.accepted[0]?.input.request.meta?.correlationId, "c-1");
    // Nothing ran yet: a create would not have written.
    const c = await s.exec({ operation: "create", collection: "items", resources: { _id: "new" }, meta: { async: "require" } });
    assert.ok(c.ok && c.accepted !== undefined);
    assert.equal(s.snapshot().length, 3);
    const { result: done } = await a.run(1);
    ok(done);
    assert.equal(s.snapshot().length, 4);
  });

  test("the hook gets a copy of the accepted Metadata, Warnings found before the accept included (D186)", async () => {
    const a = fakeAsync();
    const s = setup({ seed: SEED, server: { extensions: [a.extension] } });
    const result = await s.exec({ operation: "list", collection: "items", params: { bogus: 1 }, meta: { async: "require", correlationId: "c-2", accept: [{ value: "json", q: 1 }] } });
    const r = ok(result);
    const given = a.accepted[0]?.input.meta;
    assert.ok(given !== undefined);
    assert.deepEqual(given, r.meta);
    assert.equal(given.representation, "json");
    assert.deepEqual(codes(given.warnings), ["PARAM_IGNORED:bogus"]);
    assert.notEqual(given, r.meta, "a copy, not the accepted result's own object");
    assert.notEqual(given.warnings, r.meta.warnings);
    assert.notEqual(given.specs, r.meta.specs);
    given.warnings.length = 0;
    given.specs.base = "x";
    assert.deepEqual(codes(r.meta.warnings), ["PARAM_IGNORED:bogus"], "what the hook changes never reaches the Client");
    assert.equal(r.meta.specs.base, "0.4.0");
  });

  test("a sync-only operation with `require` is NEGOTIATION, before anything else", async () => {
    const a = fakeAsync({ support: (operation) => (operation === "get" ? "sync" : "both") });
    let authorized = 0;
    const s = setup({ seed: SEED, server: { extensions: [a.extension], authorize: () => (authorized++, true) } });
    const r = failed(await s.exec({ operation: "get", collection: "items", id: "r1", meta: { async: "require" } }), "NEGOTIATION", "ASYNC_SERVER_MATRIX");
    assert.deepEqual(r.error.data.supported, ["sync"]);
    assert.equal(authorized, 0);
    // A preference never fails: it runs synchronously.
    const sync = await s.exec({ operation: "get", collection: "items", id: "r1", meta: { async: "prefer" } });
    assert.ok(sync.ok && sync.accepted === undefined);
    assert.deepEqual(sync.resources, { _id: "r1", n: 1 });
    // An async-only operation without a declaration is NEGOTIATION too.
    const only = fakeAsync({ support: () => "async" });
    const o = setup({ seed: SEED, server: { extensions: [only.extension] } });
    assert.deepEqual(failed(await o.exec({ operation: "list", collection: "items" }), "NEGOTIATION", "ASYNC_SERVER_MATRIX").error.data.supported, ["async"]);
  });

  test("the hook is asked only about known operations: an unknown one is synchronous and UNSUPPORTED", async () => {
    const asked: string[] = [];
    const a = fakeAsync({ support: (operation) => (asked.push(operation), "async") });
    const s = setup({ seed: SEED, server: { extensions: [a.extension] } });
    for (const operation of ["frobnicate", "listByView", "toString"]) {
      const r = failed(await s.exec({ operation: operation as OperationName, collection: "items", meta: { async: "require" } }), "UNSUPPORTED");
      assert.equal(r.error.rule, undefined);
    }
    assert.deepEqual(asked, []);
    assert.equal(a.accepted.length, 0);
    // A Base operation is asked about.
    failed(await s.exec({ operation: "list", collection: "items" }), "NEGOTIATION", "ASYNC_SERVER_MATRIX");
    assert.deepEqual(asked, ["list"]);
  });

  test("an invalid `meta.async` is INVALID_INPUT", async () => {
    const a = fakeAsync();
    const s = setup({ seed: SEED, server: { extensions: [a.extension] } });
    failed(await s.exec({ operation: "list", collection: "items", meta: { async: "later" as unknown as AsyncDeclaration } }), "INVALID_INPUT", "ASYNC_SERVER_MATRIX");
    assert.equal(a.accepted.length, 0);
  });

  test("validation failures stay synchronous (S87): unknown Collection, bad Parameter, ACCESS_DENIED", async () => {
    const a = fakeAsync();
    const s = setup({ seed: SEED, server: { extensions: [a.extension] } });
    failed(await s.exec({ operation: "list", collection: "nope", meta: { async: "require" } }), "NOT_FOUND", "COLLECTION_NOT_FOUND");
    failed(await s.exec({ operation: "deleteByQuery", collection: "items", query: sql("n > 0"), params: { expectMatch: -1 }, meta: { async: "require" } }), "INVALID_INPUT", "PARAM_EXPECT_MATCH");
    failed(await s.exec({ operation: "deleteByQuery", collection: "items", meta: { async: "require" } }), "INVALID_INPUT", "SUB_SEARCH_QUERY_WRITE");
    const denied = setup({ seed: SEED, server: { extensions: [a.extension], authorize: () => false } });
    failed(await denied.exec({ operation: "list", collection: "items", meta: { async: "require" } }), "ACCESS_DENIED");
    assert.equal(a.accepted.length, 0);
  });

  test("`meta.async` is ignored without an execution hook", async () => {
    const s = setup({ seed: SEED });
    const r = await s.exec({ operation: "get", collection: "items", id: "r1", meta: { async: "require" } });
    assert.ok(r.ok && r.accepted === undefined);
    assert.deepEqual(r.resources, { _id: "r1", n: 1 });
    // Not even validated: a Server without the extension follows no Async rule.
    ok(await s.exec({ operation: "get", collection: "items", id: "r1", meta: { async: "later" as unknown as AsyncDeclaration } }));
  });

  test("a failing `accept` is INTERNAL, its message never leaks, `onError` gets the original", async () => {
    const boom = new CrudError("CONFLICT", "secret detail");
    const a = fakeAsync({ acceptThrows: boom });
    const s = setup({ seed: SEED, server: { extensions: [a.extension] } });
    const r = failed(await s.exec({ operation: "deleteByQuery", collection: "items", query: sql("n > 0"), meta: { async: "require", correlationId: "c-2" } }), "INTERNAL");
    assert.ok(!r.error.message.includes("secret"));
    assert.equal(r.meta.correlationId, "c-2");
    assert.equal(r.meta.modifiedCount, 0);
    assert.deepEqual(s.errors, [boom]);
    assert.equal(s.snapshot().length, 3);
  });

  test("a failing `accept` with `prefer` on an operation supported both ways runs synchronously (ASYNC_SERVER_MATRIX)", async () => {
    const boom = new Error("system storage down");
    const a = fakeAsync({ acceptThrows: boom });
    const s = setup({ seed: SEED, server: { extensions: [a.extension] } });
    const r = await s.exec({ operation: "deleteByQuery", collection: "items", query: sql("n > 1"), meta: { async: "prefer", correlationId: "c-3" } });
    assert.ok(r.ok && r.accepted === undefined, "a synchronous result");
    assert.equal(r.meta.modifiedCount, 2);
    assert.equal(r.meta.correlationId, "c-3");
    assert.deepEqual(s.errors, [boom], "`onError` gets the accept failure");
    assert.deepEqual(
      s.snapshot().map((resource) => resource._id),
      ["r1"],
      "the operation ran once",
    );
  });

  test("a failing `accept` that already started `run` shares that one execution on the fallback", async () => {
    const boom = new Error("late failure");
    const a = fakeAsync();
    const accept = a.hook.accept.bind(a.hook);
    let runs = 0;
    a.hook.accept = async (input) => {
      await accept(input);
      const wrapped = input.run;
      runs++;
      void wrapped(() => {});
      throw boom;
    };
    const s = setup({ seed: SEED, server: { extensions: [a.extension] } });
    const r = await s.exec({ operation: "create", collection: "items", resources: { _id: "x" }, meta: { async: "prefer" } });
    assert.ok(r.ok && r.accepted === undefined);
    const twin = setup({ seed: SEED, server: { extensions: [fakeAsync().extension] } });
    assert.deepEqual(plain(r), plain(await twin.exec({ operation: "create", collection: "items", resources: { _id: "x" } })), "the synchronous result");
    assert.equal(runs, 1);
    assert.equal(s.snapshot().filter((resource) => resource._id === "x").length, 1, "one insert, no CONFLICT from a second run");
  });

  test("a failing `accept` stays INTERNAL with `require`, and with `prefer` on an async-only operation", async () => {
    for (const [support, declared] of [
      ["both", "require"],
      ["async", "prefer"],
      ["async", "require"],
    ] as const) {
      const boom = new Error("system storage down");
      const a = fakeAsync({ acceptThrows: boom, support: () => support });
      const s = setup({ seed: SEED, server: { extensions: [a.extension] } });
      failed(await s.exec({ operation: "deleteByQuery", collection: "items", query: sql("n > 1"), meta: { async: declared } }), "INTERNAL");
      assert.deepEqual(s.errors, [boom], `${support} / ${declared}`);
      assert.equal(s.snapshot().length, 3, `${support} / ${declared}: nothing ran`);
    }
  });

  test("two extensions declaring an execution hook: construction Error", () => {
    const one = fakeAsync({ name: "one" });
    const two = fakeAsync({ name: "two" });
    assert.throws(() => setup({ server: { extensions: [one.extension, two.extension] } }), /execution/);
  });

  test("ExtensionEnv.newUuid is the Server's UUIDv7 generator", () => {
    const a = fakeAsync();
    setup({ server: { extensions: [a.extension] } });
    const id = a.env.value?.newUuid();
    assert.ok(typeof id === "string" && isUuidHex(id));
    assert.equal(id[14], "7");
    assert.equal(parseInt(id.slice(0, 8) + id.slice(9, 13), 16), NOW);
  });
});

describe("`run` resolves exactly the synchronous result (D167)", () => {
  /** Runs `request` on a synchronous twin and asynchronously on a server with the hook; returns both results. */
  async function twins(request: OperationRequest, seed: Record<string, Resource[]> = SEED, server: Partial<CrudServerOptions> = {}) {
    const sync = setup({ seed: structuredClone(seed), server });
    const a = fakeAsync();
    const asyncServer = setup({ seed: structuredClone(seed), server: { ...server, extensions: [...(server.extensions ?? []), a.extension] } });
    const expected = await sync.exec(request);
    const accepted = await asyncServer.exec({ ...request, meta: { ...request.meta, async: "require" } });
    assert.ok(accepted.ok && accepted.accepted !== undefined, "expected an accepted result");
    const { result } = await a.run();
    // `run` resolves the same result as the twin, with the specs of the async Server.
    const expectedPlain = plain(expected) as { meta: { specs: Record<string, string> } };
    expectedPlain.meta.specs = { ...expectedPlain.meta.specs, async: "0.3.0" };
    assert.deepEqual(plain(result), expectedPlain);
    assert.deepEqual(asyncServer.snapshot(), sync.snapshot());
    return { expected, result, accepted, asyncServer };
  }

  test("create", async () => {
    const { result } = await twins({ operation: "create", collection: "items", resources: [{ _id: "x", n: 9 }, { _id: "y" }], params: { fields: "n" }, meta: { correlationId: "c" } });
    assert.ok(result.ok);
    assert.deepEqual(result.meta.ids, ["x", "y"]);
  });

  test("deleteByQuery with the Modified Count", async () => {
    const { result } = await twins({ operation: "deleteByQuery", collection: "items", query: sql("n >= 2"), meta: { correlationId: "c" } });
    assert.ok(result.ok);
    assert.equal(result.meta.modifiedCount, 2);
  });

  test("a CONFLICT failure with `modifiedCount`", async () => {
    const { result } = await twins({ operation: "create", collection: "items", resources: { _id: "r1" }, meta: { correlationId: "c" } });
    const r = failed(result, "CONFLICT");
    assert.equal(r.meta.modifiedCount, 0);
  });

  test("STRICT_WARNINGS with `data.warnings`", async () => {
    const { result, accepted } = await twins({
      operation: "deleteByQuery",
      collection: "items",
      query: sql("n >= 2"),
      params: { bogus: true },
      meta: { correlationId: "c", strict: { strict: true } },
    });
    assert.deepEqual(codes(accepted.meta.warnings), ["PARAM_IGNORED:bogus"]);
    const r = failed(result, "STRICT_WARNINGS");
    assert.deepEqual(codes(r.error.data.warnings as never), ["PARAM_IGNORED:bogus"]);
    assert.deepEqual(r.meta.warnings, []);
  });

  test("`run` resolves once: a second call gives the same result without running again", async () => {
    const a = fakeAsync();
    const s = setup({ seed: SEED, server: { extensions: [a.extension] } });
    await s.exec({ operation: "create", collection: "items", resources: { _id: "z" }, meta: { async: "require" } });
    const first = await a.run();
    const second = await a.run();
    ok(first.result);
    assert.equal(second.result, first.result);
  });

  test("a provider that throws: `run` resolves INTERNAL, never rejects", async () => {
    const a = fakeAsync();
    // Without transactions, every primitive goes through `provider.execute`.
    const s = setup({ seed: SEED, memory: { transactions: false }, server: { extensions: [a.extension] } });
    const execute = s.provider.execute;
    s.provider.execute = async (prepared, ctx) => {
      if (prepared.request.kind === "remove") throw new Error("disk on fire");
      return execute(prepared, ctx);
    };
    await s.exec({ operation: "deleteById", collection: "items", id: "r1", meta: { async: "require" } });
    const { result } = await a.run();
    const r = failed(result, "INTERNAL");
    assert.ok(!r.error.message.includes("fire"));
    assert.equal(s.errors.length, 1);
  });
});

describe("ExecCtx.progress (ASYNC_PROGRESS)", () => {
  /** Wraps `provider.execute` to record whether each call got `progress`. */
  function spy(provider: Provider): { seen: boolean[] } {
    const seen: boolean[] = [];
    const execute = provider.execute.bind(provider);
    provider.execute = (prepared, ctx: ExecCtx) => {
      seen.push(typeof ctx.progress === "function");
      return execute(prepared, ctx);
    };
    return { seen };
  }

  test("reaches the provider only in `run`", async () => {
    const a = fakeAsync();
    const s = setup({ seed: SEED, memory: { transactions: false }, server: { extensions: [a.extension] } });
    const { seen } = spy(s.provider);
    ok(await s.exec({ operation: "deleteByQuery", collection: "items", query: sql("n = 1") }));
    assert.ok(seen.length > 0 && seen.every((x) => !x), "no progress in a synchronous run");
    seen.length = 0;
    await s.exec({ operation: "deleteByQuery", collection: "items", query: sql("n >= 2"), meta: { async: "require" } });
    assert.deepEqual(seen, [], "nothing executed before `run`");
    const { result, progress } = await a.run();
    ok(result);
    assert.ok(seen.length > 0 && seen.every((x) => x), "progress in every primitive of `run`");
    // Without transactions each Resource is removed alone (WRITE_PARTIAL): nothing to report.
    assert.deepEqual(progress, []);
  });

  test("the memory provider's reports reach the hook (one `remove` of every matched Resource in a transaction)", async () => {
    const a = fakeAsync();
    const s = setup({ seed: SEED, server: { extensions: [a.extension] } });
    await s.exec({ operation: "deleteByQuery", collection: "items", query: sql("n >= 2"), meta: { async: "require" } });
    const { result, progress } = await a.run();
    assert.equal(ok(result).meta.modifiedCount, 2);
    assert.deepEqual(progress, [
      [1, 2],
      [2, 2],
    ]);
  });

  test("invalid values are ignored, never thrown", async () => {
    const a = fakeAsync();
    const s = setup({ seed: SEED, server: { extensions: [a.extension] } });
    const execute = s.provider.execute.bind(s.provider);
    s.provider.execute = async (prepared, ctx) => {
      ctx.progress?.(-1);
      ctx.progress?.(1.5);
      ctx.progress?.(3, 2);
      ctx.progress?.(Number.NaN, 4);
      ctx.progress?.(1, Number.POSITIVE_INFINITY);
      ctx.progress?.(0);
      ctx.progress?.(2, 2);
      return execute(prepared, ctx);
    };
    await s.exec({ operation: "get", collection: "items", id: "r1", meta: { async: "require" } });
    const { result, progress } = await a.run();
    ok(result);
    assert.deepEqual(progress, [
      [0, undefined],
      [2, 2],
    ]);
  });
});

describe("CrudServer.operations (D167)", () => {
  test("null without an execution hook; the description lists the extension", () => {
    assert.equal(setup().server.operations, null);
    const a = fakeAsync();
    const s = setup({ server: { extensions: [a.extension] } });
    assert.notEqual(s.server.operations, null);
    assert.deepEqual(s.server.description.extensions, ["async"]);
  });

  test("get: after `authorize` on `@operations`; a refusal is ACCESS_DENIED", async () => {
    const a = fakeAsync();
    const asked: OperationRequest[] = [];
    let allow = true;
    const s = setup({ seed: SEED, server: { extensions: [a.extension], authorize: (request) => (asked.push(request), allow) } });
    const accepted = await s.exec({ operation: "list", collection: "items", meta: { async: "require" } });
    assert.ok(accepted.ok && accepted.accepted !== undefined);
    asked.length = 0;
    const meta = { principal: "ana", correlationId: "c-9" };
    const found = await s.server.operations?.get("op-1", meta);
    assert.deepEqual(found, { ok: true, state: accepted.accepted });
    assert.deepEqual(asked, [{ operation: "get", collection: "@operations", id: "op-1", meta }]);
    assert.deepEqual(a.lookups, [{ id: "op-1", meta }]);
    allow = false;
    const denied = await s.server.operations?.get("op-1", meta);
    assert.ok(denied !== undefined && !denied.ok);
    assert.equal(denied.error.code, "ACCESS_DENIED");
    assert.equal(a.lookups.length, 1, "the hook is not asked after a refusal");
  });

  test("get: a thrown NOT_FOUND is `{ ok: false }`; another thrown value is INTERNAL, reported to `onError`", async () => {
    const a = fakeAsync();
    const s = setup({ server: { extensions: [a.extension] } });
    const missing = await s.server.operations?.get("op-404");
    assert.ok(missing !== undefined && !missing.ok);
    assert.equal(missing.error.code, "NOT_FOUND");
    assert.equal(missing.error.target, "operation");
    const boom = new Error("secret");
    a.hook.get = async () => {
      throw boom;
    };
    const internal = await s.server.operations?.get("op-1");
    assert.ok(internal !== undefined && !internal.ok);
    assert.equal(internal.error.code, "INTERNAL");
    assert.ok(!internal.error.message.includes("secret"));
    assert.deepEqual(s.errors, [boom]);
    // A throwing `authorize` is handled alike.
    const t = setup({ server: { extensions: [fakeAsync().extension], authorize: () => { throw boom; } } });
    const thrown = await t.server.operations?.get("op-1");
    assert.ok(thrown !== undefined && !thrown.ok);
    assert.equal(thrown.error.code, "INTERNAL");
  });

  test("support: the hook's answer for a Base operation or an extension list operation; `sync` for anything else (D175)", () => {
    const asked: [string, string][] = [];
    const a = fakeAsync({
      support: (operation, collection) => {
        asked.push([operation, collection]);
        return operation === "deleteByQuery" ? "async" : operation === "get" ? "sync" : "both";
      },
    });
    const listOperation: Extension = { name: "lister", spec: "lister", versions: ["0.3.0"], operations: [{ name: "listByView", resolve: async () => ({ filter: null, sort: [], projection: null }) }] };
    const s = setup({ server: { extensions: [listOperation, a.extension] } });
    const operations = s.server.operations;
    assert.ok(operations !== null);
    assert.equal(operations.support("deleteByQuery", "items"), "async");
    assert.equal(operations.support("get", "items"), "sync");
    assert.equal(operations.support("list", "items"), "both");
    assert.equal(operations.support("listByView", "items"), "both");
    assert.deepEqual(asked, [["deleteByQuery", "items"], ["get", "items"], ["list", "items"], ["listByView", "items"]]);
    // Same guard as the pipeline (360e64b): the hook is never asked about an unknown operation or a non-string argument.
    for (const [operation, collection] of [["frobnicate", "items"], ["toString", "items"], [1, "items"], ["list", 7], [undefined, undefined]] as const) {
      assert.equal(operations.support(operation as unknown as string, collection as unknown as string), "sync", String(operation));
    }
    assert.equal(asked.length, 4);
  });

  test("support: a hook that throws or answers something else gives `sync`; a thrown value goes to `onError`", () => {
    const boom = new Error("secret");
    const a = fakeAsync({
      support: (operation) => {
        if (operation === "get") throw boom;
        return "maybe" as ExecutionSupport;
      },
    });
    const s = setup({ server: { extensions: [a.extension] } });
    assert.equal(s.server.operations?.support("get", "items"), "sync");
    assert.equal(s.server.operations?.support("list", "items"), "sync");
    assert.deepEqual(s.errors, [boom]);
  });

  test("watch: the checks of `get` with the same meta, then the hook registers the listener (D336)", async () => {
    const a = fakeAsync();
    const asked: OperationRequest[] = [];
    let allow = true;
    const s = setup({ seed: SEED, server: { extensions: [a.extension], authorize: (request) => (asked.push(request), allow) } });
    await s.exec({ operation: "list", collection: "items", meta: { async: "require" } });
    asked.length = 0;
    const meta = { principal: "ana", correlationId: "c-9" };
    const seen: OperationState[] = [];
    const watching = await s.server.operations?.watch("op-1", (state) => seen.push(state), meta);
    assert.ok(watching !== undefined && watching.ok);
    assert.deepEqual(asked, [{ operation: "get", collection: "@operations", id: "op-1", meta }]);
    assert.deepEqual(a.lookups, [{ id: "op-1", meta }]);
    assert.equal(a.listeners.get("op-1")?.length, 1);
    watching.unwatch();
    assert.equal(a.listeners.get("op-1")?.length, 0);
    // A refusal of `authorize`, or a lookup the hook refuses (unknown, foreign or expired), registers nothing.
    allow = false;
    const denied = await s.server.operations?.watch("op-1", (state) => seen.push(state), meta);
    assert.ok(denied !== undefined && !denied.ok);
    assert.equal(denied.error.code, "ACCESS_DENIED");
    allow = true;
    const missing = await s.server.operations?.watch("op-404", (state) => seen.push(state));
    assert.ok(missing !== undefined && !missing.ok);
    assert.equal(missing.error.code, "NOT_FOUND");
    assert.equal(a.listeners.get("op-1")?.length, 0);
    assert.equal(a.listeners.has("op-404"), false);
  });
});
