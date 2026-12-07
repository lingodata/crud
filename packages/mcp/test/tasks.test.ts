// D175: the MCP mapping of the Asynchronous operations extension (MCP section 5) through `handle`, over a Server with
// `asyncOperations` and a manual runner: the Tasks capability, the declaration (`dev.lingodata/crud.async` with the
// per-request Tasks capability), the CreateTaskResult of an accepted operation, `tasks/get` (working, completed with
// the synchronous tool result, `ttlMs`, the lookup errors), `tasks/cancel` and `tasks/update`.
import { asyncOperations, manualRunner, OPERATIONS_COLLECTION, type AsyncOptions } from "@crud-api/async";
import { createCrudServer, UNQUERY_JSON, type CrudServer, type Resource } from "@crud-api/core";
import { createMemoryProvider, type MemoryProvider } from "@crud-api/memory";
import { createMcpTools, MCP_EXTENSION_ID, MCP_VERSION, McpProtocolError, TASKS_EXTENSION_ID } from "../src/index.ts";
import type { JsonRpcResponse, McpTools } from "../src/index.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const K = (name: string): string => `dev.lingodata/crud.${name}`;
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const TASKS = "io.modelcontextprotocol/tasks";
const NOW = Date.UTC(2026, 11, 5, 12);
const DAY = 86_400_000;
const TRACEPARENT = "00-0190a5f27c3e7b1a9f4e2d8c6b1e4a90-00f067aa0ba902b7-01";
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REQUIRED = { requiredCapabilities: { extensions: { [TASKS]: {} } } };

/** The per-request protocol fields, with the MCP Tasks extension in the client capabilities unless `tasks` is false. */
const meta = (tasks = true, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  [VERSION_KEY]: MCP_VERSION,
  [CAPABILITIES_KEY]: tasks ? { extensions: { [TASKS]: {} } } : {},
  ...extra,
});

const ORDERS: readonly Resource[] = Object.freeze([
  { _id: "o1", status: "old", n: 1 },
  { _id: "o2", status: "old", n: 2 },
  { _id: "o3", status: "new", n: 3 },
]);
const DELETE_OLD = { collection: "orders", query: { status: "old" } };

interface Setup {
  server: CrudServer;
  provider: MemoryProvider;
  runner: ReturnType<typeof manualRunner>;
  mcp: McpTools;
  advance(ms: number): void;
  /** One JSON-RPC request through `handle`. */
  send(method: string, params: Record<string, unknown>): Promise<JsonRpcResponse>;
  /** `tools/call` through `handle`. */
  call(name: string, args: Record<string, unknown>, requestMeta?: Record<string, unknown>): Promise<JsonRpcResponse>;
  /** The documents of `@operations`. */
  docs(): Resource[];
}

/** A Server with `asyncOperations` (manual runner) unless `async` is false. */
function setup(async: AsyncOptions | false = {}, authorized: unknown[] = []): Setup {
  const provider = createMemoryProvider({ collections: { orders: {} } });
  provider.testing.seed("orders", ORDERS);
  const runner = manualRunner();
  let now = NOW;
  const server = createCrudServer({ provider, extensions: async === false ? [] : [asyncOperations({ runner, ...async })], clock: () => now, authorize: (request) => {
    authorized.push(request);
    return true;
  } });
  const mcp = createMcpTools(server, { collectionTools: ["orders"] });
  let id = 0;
  const send = async (method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> => {
    const response = await mcp.handle({ jsonrpc: "2.0", id: ++id, method, params });
    assert.ok(response !== null);
    return response;
  };
  return {
    server,
    provider,
    runner,
    mcp,
    advance: (ms) => {
      now += ms;
    },
    send,
    call: (name, args, requestMeta = meta()) => send("tools/call", { _meta: requestMeta, name, arguments: args }),
    docs: () => provider.testing.snapshot(OPERATIONS_COLLECTION) ?? [],
  };
}

function resultOf(response: JsonRpcResponse): Record<string, unknown> {
  assert.ok(response.error === undefined, `no error expected: ${JSON.stringify(response.error)}`);
  return response.result as Record<string, unknown>;
}

function errorOf(response: JsonRpcResponse, code: number): { code: number; message: string; data?: unknown } {
  assert.ok(response.error !== undefined, `an error is expected: ${JSON.stringify(response.result)}`);
  assert.equal(response.error.code, code, JSON.stringify(response.error));
  assert.ok(response.error.message.length > 0);
  return response.error;
}

/** A tool execution error: the Problem Details of `structuredContent`. */
function toolError(response: JsonRpcResponse, code: string): Record<string, unknown> {
  const result = resultOf(response);
  assert.equal(result.resultType, "complete");
  assert.equal(result.isError, true, JSON.stringify(result));
  const problem = result.structuredContent as Record<string, unknown>;
  assert.equal(problem.code, code, JSON.stringify(problem));
  return problem;
}

function taskOf(response: JsonRpcResponse): Record<string, unknown> & { taskId: string } {
  const result = resultOf(response);
  assert.equal(result.resultType, "task", JSON.stringify(result));
  assert.equal(typeof result.taskId, "string");
  return result as Record<string, unknown> & { taskId: string };
}

const iso = (ms: number): string => new Date(ms).toISOString();

describe("capabilities (D175 item 1)", () => {
  test("the Tasks extension is advertised beside dev.lingodata/crud only with the Async extension", async () => {
    assert.equal(TASKS_EXTENSION_ID, TASKS);
    const s = setup();
    assert.deepEqual(s.mcp.capabilities(), { tools: {}, extensions: { [MCP_EXTENSION_ID]: { specs: { base: "0.2.0", async: "0.1.0" } }, [TASKS]: {} } });
    const discovered = resultOf(await s.send("server/discover", { _meta: meta(false) }));
    assert.deepEqual(discovered.capabilities, s.mcp.capabilities());
    assert.deepEqual(setup(false).mcp.capabilities(), { tools: {}, extensions: { [MCP_EXTENSION_ID]: { specs: { base: "0.2.0" } } } });
  });
});

describe("tools/call: CreateTaskResult (MCP_ASYNC_TASKS, MCP_ASYNC_CREATE_TASK, MCP_ASYNC_EXPIRES)", () => {
  test("with the Tasks capability and crud.async prefer: the flat CreateTaskResult, and nothing runs before the runner", async () => {
    const s = setup();
    const task = taskOf(await s.call("crud.delete", DELETE_OLD, meta(true, { [K("async")]: "prefer" })));
    assert.match(task.taskId, UUID_V7);
    const { _meta, ...fields } = task;
    assert.deepEqual(fields, { resultType: "task", taskId: task.taskId, status: "working", createdAt: iso(NOW), lastUpdatedAt: iso(NOW), ttlMs: DAY, pollIntervalMs: 1000 });
    // MCP_META_KEYS: the result _meta of the accepted operation (its versions; the Server's own traceparent, S40).
    const { traceparent, ...crud } = _meta as Record<string, unknown>;
    assert.deepEqual(crud, { [K("specs")]: { base: "0.2.0", async: "0.1.0" } });
    assert.match(String(traceparent), /^00-0[0-9a-f]{31}-[0-9a-f]{16}-00$/);
    assert.equal(s.provider.testing.snapshot("orders")?.length, 3, "nothing ran yet");
    const [doc] = s.docs();
    assert.equal(doc?._id, task.taskId, "the taskId is the Operation ID (ASYNC_OPERATION_ID)");
  });

  test("the request traceparent is echoed and kept, with the tool name, in the state's context (D175 item 4)", async () => {
    const s = setup({ retention: 60_000, pollInterval: 250 });
    const task = taskOf(await s.call("orders.delete", { query: { status: "old" } }, meta(true, { [K("async")]: "require", traceparent: TRACEPARENT })));
    assert.equal(task.ttlMs, 60_000);
    assert.equal(task.pollIntervalMs, 250);
    assert.equal((task._meta as Record<string, unknown>).traceparent, TRACEPARENT);
    assert.deepEqual(s.docs()[0]?.context, { protocol: "mcp", tool: "orders.delete", traceparent: TRACEPARENT });
  });

  test("callTool returns the CreateTaskResult; a tool result has no resultType (handle adds it)", async () => {
    const s = setup();
    const task = await s.mcp.callTool("crud.delete", DELETE_OLD, meta(true, { [K("async")]: "prefer" }));
    assert.ok("resultType" in task && task.resultType === "task");
    assert.equal(task.status, "working");
    assert.ok(!("resultType" in (await s.mcp.callTool("crud.get", { collection: "orders", id: "o3" }, meta()))));
  });
});

describe("tasks/get (MCP_ASYNC_RESULT, MCP_ASYNC_PROGRESS, MCP_ASYNC_EXPIRES)", () => {
  test("before the runner settles: working, with statusMessage only when progress is known", async () => {
    const s = setup();
    const task = taskOf(await s.call("crud.delete", DELETE_OLD, meta(true, { [K("async")]: "prefer" })));
    const working = { resultType: "complete", taskId: task.taskId, status: "working", createdAt: iso(NOW), lastUpdatedAt: iso(NOW), ttlMs: DAY, pollIntervalMs: 1000 };
    assert.deepEqual(resultOf(await s.send("tasks/get", { _meta: meta(), taskId: task.taskId })), working);
    const [doc] = s.docs();
    s.provider.testing.seed(OPERATIONS_COLLECTION, [{ ...doc, progress: { done: 2, total: 3 } }]);
    assert.deepEqual(resultOf(await s.send("tasks/get", { _meta: meta(), taskId: task.taskId })), { ...working, statusMessage: "2 of 3 items done" });
    s.provider.testing.seed(OPERATIONS_COLLECTION, [{ ...doc, progress: { done: 1 } }]);
    assert.deepEqual(resultOf(await s.send("tasks/get", { _meta: meta(), taskId: task.taskId })), { ...working, statusMessage: "1 items done" });
  });

  test("after it settles: completed with exactly the synchronous tool result, and ttlMs reaching the new expiresAt", async () => {
    const s = setup();
    const twin = setup();
    const requestMeta = meta(true, { traceparent: TRACEPARENT });
    const task = taskOf(await s.call("crud.delete", DELETE_OLD, { ...requestMeta, [K("async")]: "prefer" }));
    s.advance(5000);
    await s.runner.settle();
    assert.equal(s.provider.testing.snapshot("orders")?.length, 1);
    const sync = resultOf(await twin.call("crud.delete", DELETE_OLD, requestMeta));
    assert.equal(sync.isError, false);
    const got = resultOf(await s.send("tasks/get", { _meta: meta(), taskId: task.taskId }));
    assert.deepEqual(got, {
      resultType: "complete",
      taskId: task.taskId,
      status: "completed",
      createdAt: iso(NOW),
      lastUpdatedAt: iso(NOW + 5000),
      ttlMs: DAY + 5000,
      pollIntervalMs: 1000,
      result: sync,
    });
    const [doc] = s.docs();
    assert.equal(Date.parse(got.createdAt as string) + (got.ttlMs as number), doc?.expiresAt, "createdAt + ttlMs is expiresAt (MCP_ASYNC_EXPIRES)");
  });

  test("a CRUD failure is completed with the isError tool result, never failed (MCP_ASYNC_RESULT)", async () => {
    const s = setup();
    const twin = setup();
    const requestMeta = meta(true, { traceparent: TRACEPARENT });
    const task = taskOf(await s.call("crud.get", { collection: "orders", id: "nope" }, { ...requestMeta, [K("async")]: "require" }));
    await s.runner.settle();
    const sync = resultOf(await twin.call("crud.get", { collection: "orders", id: "nope" }, requestMeta));
    assert.equal(sync.isError, true);
    const got = resultOf(await s.send("tasks/get", { _meta: meta(), taskId: task.taskId }));
    assert.equal(got.status, "completed");
    assert.deepEqual(got.result, sync);
  });

  test("a stalled operation is completed with the INTERNAL tool result and the Warnings found before the task was created (ASYNC_STALLED, D186)", async () => {
    const s = setup();
    const requestMeta = meta(true, { traceparent: TRACEPARENT, [K("async")]: "prefer" });
    const task = taskOf(await s.call("crud.delete", { ...DELETE_OLD, verbose: 1 }, requestMeta));
    s.advance(DAY);
    const got = resultOf(await s.send("tasks/get", { _meta: meta(), taskId: task.taskId }));
    assert.equal(got.status, "completed");
    const result = got.result as { isError: boolean; structuredContent: Record<string, unknown>; _meta: Record<string, unknown> };
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, "INTERNAL");
    assert.deepEqual(result._meta, {
      [K("specs")]: { base: "0.2.0", async: "0.1.0" },
      [K("warnings")]: [{ code: "PARAM_IGNORED", message: "the argument verbose is neither an argument of crud.delete nor a Custom Parameter and was ignored", parameter: "verbose" }],
      traceparent: TRACEPARENT,
    });
    assert.equal(s.provider.testing.snapshot("orders")?.length, ORDERS.length, "the operation never ran");
  });

  test("a state accepted through another Protocol is rendered as the generic tool of its operation", async () => {
    const s = setup();
    const twin = setup();
    const accepted = await s.server.execute({ operation: "deleteByQuery", collection: "orders", query: { format: UNQUERY_JSON, text: '{"status":"old"}' }, meta: { async: "require" } });
    assert.ok(accepted.ok && accepted.accepted !== undefined);
    await s.runner.settle();
    const got = resultOf(await s.send("tasks/get", { _meta: meta(), taskId: accepted.accepted.id }));
    const sync = resultOf(await twin.call("crud.delete", DELETE_OLD));
    const strip = (result: unknown): unknown => {
      const { _meta, ...rest } = result as { _meta: Record<string, unknown> };
      const { traceparent: _traceparent, ...others } = _meta;
      return { ...rest, _meta: others };
    };
    assert.equal(got.status, "completed");
    assert.deepEqual(strip(got.result), strip(sync));
  });

  test("unknown, malformed and expired taskId: -32602 with the CRUD error in data (S93)", async () => {
    const s = setup();
    const task = taskOf(await s.call("crud.delete", DELETE_OLD, meta(true, { [K("async")]: "prefer" })));
    for (const taskId of ["0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90", "nope", task.taskId.toUpperCase()]) {
      const error = errorOf(await s.send("tasks/get", { _meta: meta(), taskId }), -32602);
      const data = error.data as Record<string, unknown>;
      assert.equal(data.code, "NOT_FOUND", taskId);
      assert.equal(data.target, "operation");
      assert.equal(data.detail, `operation ${taskId} not found`);
      assert.ok(!("status" in data), "no HTTP status");
    }
    s.advance(2 * DAY); // the stall failure at DAY (ASYNC_STALLED) expires a retention later (S97)
    const expired = errorOf(await s.send("tasks/get", { _meta: meta(), taskId: task.taskId }), -32602);
    assert.equal((expired.data as Record<string, unknown>).code, "NOT_FOUND");
    assert.match(expired.message, /expired/);
  });

  test("a taskId that is not a string is -32602; without the Tasks capability -32021 first (MCP Tasks)", async () => {
    const s = setup();
    for (const params of [{}, { taskId: 7 }]) {
      const error = errorOf(await s.send("tasks/get", { _meta: meta(), ...params }), -32602);
      assert.equal(error.data, undefined);
    }
    const missing = errorOf(await s.send("tasks/get", { _meta: meta(false), taskId: 7 }), -32021);
    assert.deepEqual(missing.data, REQUIRED);
  });
});

describe("negotiation (MCP_ASYNC_TASKS, MCP_ASYNC_NEGOTIATION, S90)", () => {
  test("require on a sync-only operation: the tool execution error NEGOTIATION", async () => {
    const s = setup({ operations: ["deleteByQuery"] });
    const problem = toolError(await s.call("crud.get", { collection: "orders", id: "o1" }, meta(true, { [K("async")]: "require" })), "NEGOTIATION");
    assert.deepEqual(problem.supported, ["sync"]);
  });

  test("an async-only operation for a Client without the Tasks capability: -32021 with requiredCapabilities", async () => {
    const s = setup({ operations: ["deleteByQuery"], only: true });
    for (const extra of [{}, { [K("async")]: "prefer" }, { [K("async")]: "require" }]) {
      const error = errorOf(await s.call("crud.delete", DELETE_OLD, meta(false, extra)), -32021);
      assert.deepEqual(error.data, REQUIRED);
    }
    assert.equal(s.provider.testing.snapshot("orders")?.length, 3);
    assert.deepEqual(s.docs(), []);
  });

  test("with the Tasks capability and no key: an async-only operation is a task, the others are synchronous", async () => {
    const s = setup({ operations: ["deleteByQuery"], only: true });
    taskOf(await s.call("crud.delete", DELETE_OLD));
    const sync = resultOf(await s.call("crud.get", { collection: "orders", id: "o1" }));
    assert.equal(sync.resultType, "complete");
    assert.equal(sync.isError, false);
    const both = setup();
    const result = resultOf(await both.call("crud.delete", DELETE_OLD));
    assert.equal(result.resultType, "complete");
    assert.equal(result.isError, false);
    assert.deepEqual(both.docs(), []);
  });

  test("the key without the Tasks capability: prefer is synchronous, require is NEGOTIATION", async () => {
    const s = setup();
    const sync = resultOf(await s.call("crud.delete", DELETE_OLD, meta(false, { [K("async")]: "prefer" })));
    assert.equal(sync.resultType, "complete");
    assert.equal(sync.isError, false);
    assert.equal(s.provider.testing.snapshot("orders")?.length, 1);
    toolError(await s.call("crud.delete", { collection: "orders", id: "o3" }, meta(false, { [K("async")]: "require" })), "NEGOTIATION");
    assert.equal(s.provider.testing.snapshot("orders")?.length, 1, "nothing ran");
    assert.deepEqual(s.docs(), []);
  });

  test("require without the Tasks capability on an operation that is not async-only: NEGOTIATION, and the engine never runs it (S90)", async () => {
    for (const options of [{}, { operations: ["get"] as const, only: true }]) {
      // `{}`: deleteByQuery supports both modes; the second: deleteByQuery is sync only (get is async only).
      const authorized: unknown[] = [];
      const s = setup({ ...options, operations: options.operations === undefined ? undefined : [...options.operations] }, authorized);
      const problem = toolError(await s.call("crud.delete", DELETE_OLD, meta(false, { [K("async")]: "require", traceparent: TRACEPARENT })), "NEGOTIATION");
      assert.match(String(problem.detail), /MCP Tasks/);
      const result = resultOf(await s.call("crud.delete", DELETE_OLD, meta(false, { [K("async")]: "require", traceparent: TRACEPARENT })));
      assert.deepEqual(result._meta, { [K("specs")]: { base: "0.2.0", async: "0.1.0" }, [K("modifiedCount")]: 0, traceparent: TRACEPARENT });
      assert.equal(s.provider.testing.snapshot("orders")?.length, 3, "nothing ran");
      assert.deepEqual(authorized, [], "the engine stopped before authorization");
      assert.deepEqual(s.docs(), []);
    }
  });

  test("another value of the key: INVALID_INPUT, with or without the capability", async () => {
    const s = setup();
    for (const value of ["always", true, null, ["prefer"]]) {
      for (const tasks of [true, false]) toolError(await s.call("crud.get", { collection: "orders", id: "o1" }, meta(tasks, { [K("async")]: value })), "INVALID_INPUT");
    }
  });

  test("without the Async extension the key is ignored and tasks/* are unknown methods (D103)", async () => {
    const s = setup(false);
    const result = resultOf(await s.call("crud.delete", DELETE_OLD, meta(true, { [K("async")]: "always" })));
    assert.equal(result.resultType, "complete");
    assert.equal(result.isError, false);
    for (const method of ["tasks/get", "tasks/cancel", "tasks/update"]) errorOf(await s.send(method, { _meta: meta(), taskId: "x" }), -32601);
  });
});

describe("tasks/cancel and tasks/update (S94)", () => {
  test("acknowledge with resultType complete and change nothing", async () => {
    const s = setup();
    const task = taskOf(await s.call("crud.delete", DELETE_OLD, meta(true, { [K("async")]: "prefer" })));
    assert.deepEqual(resultOf(await s.send("tasks/cancel", { _meta: meta(), taskId: task.taskId })), { resultType: "complete" });
    assert.deepEqual(resultOf(await s.send("tasks/update", { _meta: meta(), taskId: task.taskId, inputResponses: {} })), { resultType: "complete" });
    assert.equal(resultOf(await s.send("tasks/get", { _meta: meta(), taskId: task.taskId })).status, "working");
    await s.runner.settle();
    assert.equal(resultOf(await s.send("tasks/get", { _meta: meta(), taskId: task.taskId })).status, "completed");
    assert.equal(s.provider.testing.snapshot("orders")?.length, 1);
  });

  test("capability and taskId are checked as tasks/get does", async () => {
    const s = setup();
    for (const method of ["tasks/cancel", "tasks/update"]) {
      assert.deepEqual(errorOf(await s.send(method, { _meta: meta(false), taskId: "x" }), -32021).data, REQUIRED);
      assert.equal((errorOf(await s.send(method, { _meta: meta(), taskId: "nope" }), -32602).data as Record<string, unknown>).code, "NOT_FOUND");
      errorOf(await s.send(method, { _meta: meta() }), -32602);
    }
  });
});

describe("principal (D175 item 8, MCP Tasks auth binding)", () => {
  /** A Server whose states belong to `owner(principal)`, the principal coming from `authInfo` (or `_meta` as a fallback). */
  function owned(authorized: unknown[] = []): Omit<Setup, "send"> & { principals: unknown[]; send(method: string, params: Record<string, unknown>, authInfo?: unknown): Promise<JsonRpcResponse> } {
    const provider = createMemoryProvider({ collections: { orders: {} } });
    provider.testing.seed("orders", ORDERS);
    const runner = manualRunner();
    const server = createCrudServer({
      provider,
      extensions: [asyncOperations({ runner, owner: (principal) => (principal as { sub?: string } | undefined)?.sub })],
      clock: () => NOW,
      authorize: (request) => {
        authorized.push(request.meta?.principal);
        return true;
      },
    });
    const principals: unknown[] = [];
    const mcp = createMcpTools(server, {
      principal: (context) => {
        principals.push(context);
        const auth = context.authInfo as { clientId?: string } | undefined;
        return auth?.clientId === undefined ? undefined : { sub: auth.clientId };
      },
    });
    let id = 0;
    const send = async (method: string, params: Record<string, unknown>, authInfo?: unknown): Promise<JsonRpcResponse> => {
      const response = await mcp.handle({ jsonrpc: "2.0", id: ++id, method, params }, authInfo === undefined ? undefined : { authInfo });
      assert.ok(response !== null);
      return response;
    };
    return {
      server,
      provider,
      runner,
      mcp,
      principals,
      advance: () => {},
      send,
      call: (name, args, requestMeta = meta()) => send("tools/call", { _meta: requestMeta, name, arguments: args }),
      docs: () => provider.testing.snapshot(OPERATIONS_COLLECTION) ?? [],
    };
  }
  const ANA = { clientId: "ana", token: "t1", scopes: [] };
  const BOB = { clientId: "bob", token: "t2", scopes: [] };

  test("a task belongs to the principal that created it: another one, or none, gets -32602 on tasks/*", async () => {
    const authorized: unknown[] = [];
    const s = owned(authorized);
    const created = await s.mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { _meta: meta(true, { [K("async")]: "prefer" }), name: "crud.delete", arguments: DELETE_OLD } }, { authInfo: ANA });
    assert.ok(created !== null);
    const task = taskOf(created);
    assert.equal(s.docs()[0]?.owner, "ana");
    assert.deepEqual(authorized, [{ sub: "ana" }], "the tool call's principal reaches `authorize`");
    assert.equal(resultOf(await s.send("tasks/get", { _meta: meta(), taskId: task.taskId }, ANA)).status, "working");
    for (const method of ["tasks/get", "tasks/cancel", "tasks/update"]) {
      for (const other of [BOB, undefined]) {
        const error = errorOf(await s.send(method, { _meta: meta(), taskId: task.taskId }, other), -32602);
        assert.equal((error.data as Record<string, unknown>).code, "NOT_FOUND", `${method} ${JSON.stringify(other)}`);
        assert.match(error.message, /not found/);
      }
    }
    assert.deepEqual(authorized.slice(1, 3), [{ sub: "ana" }, { sub: "bob" }], "lookups carry the principal to `authorize`");
    await s.runner.settle();
    assert.equal(resultOf(await s.send("tasks/get", { _meta: meta(), taskId: task.taskId }, ANA)).status, "completed");
  });

  test("the principal function gets the request `_meta` and `authInfo`; callTool and getTask take the context too", async () => {
    const s = owned();
    const requestMeta = meta(true, { [K("async")]: "prefer" });
    const task = await s.mcp.callTool("crud.delete", DELETE_OLD, requestMeta, { authInfo: ANA });
    assert.ok("resultType" in task && task.resultType === "task");
    assert.deepEqual(s.principals.at(-1), { meta: requestMeta, authInfo: ANA });
    assert.equal((await s.mcp.getTask(task.taskId, meta(), { authInfo: ANA })).status, "working");
    await assert.rejects(s.mcp.getTask(task.taskId, meta(), { authInfo: BOB }), (error: unknown) => error instanceof McpProtocolError && error.code === -32602);
    await assert.rejects(s.mcp.cancelTask(task.taskId, meta()), (error: unknown) => error instanceof McpProtocolError && error.code === -32602);
    assert.deepEqual(await s.mcp.updateTask(task.taskId, meta(), { authInfo: ANA }), {});
  });

  test("a principal function that throws: the tool call is the INTERNAL tool error, a lookup -32603", async () => {
    const provider = createMemoryProvider({ collections: { orders: {} } });
    provider.testing.seed("orders", ORDERS);
    const server = createCrudServer({ provider, extensions: [asyncOperations({ runner: manualRunner() })], clock: () => NOW });
    const mcp = createMcpTools(server, {
      principal: () => {
        throw new Error("secret");
      },
    });
    const called = await mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { _meta: meta(), name: "crud.get", arguments: { collection: "orders", id: "o1" } } });
    assert.ok(called !== null);
    const problem = toolError(called, "INTERNAL");
    assert.ok(!JSON.stringify(problem).includes("secret"));
    const looked = await mcp.handle({ jsonrpc: "2.0", id: 2, method: "tasks/get", params: { _meta: meta(), taskId: "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90" } });
    assert.ok(looked !== null);
    assert.ok(!JSON.stringify(errorOf(looked, -32603)).includes("secret"));
  });

  test("`principal` must be a function (TypeError)", () => {
    const server = createCrudServer({ provider: createMemoryProvider(), extensions: [asyncOperations({ runner: manualRunner() })] });
    assert.throws(() => createMcpTools(server, { principal: "ana" as unknown as () => unknown }), TypeError);
  });
});

