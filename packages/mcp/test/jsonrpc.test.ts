import { createCrudServer } from "@crud-api/core";
import type { CrudServer } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { createMcpTools, MCP_VERSION, McpProtocolError } from "../src/index.ts";
import type { CallToolResult, JsonRpcResponse, McpToolsOptions } from "../src/index.ts";
import { createJsonRpcHandler } from "../src/jsonrpc.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const K = (name: string): string => `dev.lingodata/crud.${name}`;
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo";
const TRACEPARENT = "00-0190a5f27c3e7b1a9f4e2d8c6b1e4a90-00f067aa0ba902b7-01";

/** The `_meta` every modern request carries (MCP 2026-07-28, per-request protocol fields). */
const META = { [VERSION_KEY]: MCP_VERSION, [CAPABILITIES_KEY]: {} };

function setup(options?: McpToolsOptions): { server: CrudServer; mcp: ReturnType<typeof createMcpTools> } {
  const provider = createMemoryProvider({ collections: { orders: {} } });
  provider.testing.seed("orders", [
    { _id: "r1", n: 1 },
    { _id: "r2", n: 2 },
  ]);
  const server = createCrudServer({ provider });
  return { server, mcp: createMcpTools(server, options) };
}

const request = (method: string, params: Record<string, unknown> = {}, id: string | number = 1): Record<string, unknown> => ({ jsonrpc: "2.0", id, method, params: { _meta: META, ...params } });

async function errorOf(response: Promise<JsonRpcResponse | null>, code: number, id: string | number | null = 1): Promise<{ code: number; message: string; data?: unknown }> {
  const answer = await response;
  assert.ok(answer !== null, "a response is expected");
  assert.equal(answer.jsonrpc, "2.0");
  assert.equal(answer.id, id);
  assert.ok(!("result" in answer), `no result expected: ${JSON.stringify(answer)}`);
  assert.ok(answer.error !== undefined, `an error is expected: ${JSON.stringify(answer)}`);
  assert.equal(answer.error.code, code, JSON.stringify(answer.error));
  assert.equal(typeof answer.error.message, "string");
  assert.ok(answer.error.message.length > 0);
  return answer.error;
}

async function resultOf(response: Promise<JsonRpcResponse | null>, id: string | number = 1): Promise<Record<string, unknown>> {
  const answer = await response;
  assert.ok(answer !== null, "a response is expected");
  assert.equal(answer.jsonrpc, "2.0");
  assert.equal(answer.id, id);
  assert.ok(!("error" in answer), `no error expected: ${JSON.stringify(answer)}`);
  return answer.result as Record<string, unknown>;
}

describe("server/discover", () => {
  test("supported versions, capabilities and cache hints (MCP_VERSION, MCP_EXTENSION_ID)", async () => {
    const { mcp } = setup();
    const result = await resultOf(mcp.handle(request("server/discover", {}, "d-1")), "d-1");
    assert.deepEqual(result, { resultType: "complete", supportedVersions: [MCP_VERSION], capabilities: mcp.capabilities(), ttlMs: 0, cacheScope: "private" });
  });

  test("serverInfo goes to the result _meta when configured", async () => {
    const info = { name: "orders-api", version: "1.2.3" };
    const { mcp } = setup({ serverInfo: info });
    const result = await resultOf(mcp.handle(request("server/discover")));
    assert.deepEqual(result._meta, { [SERVER_INFO_KEY]: info });
    assert.ok(!("serverInfo" in result));
  });

  test("a serverInfo that is not { name, version } strings throws at creation", async () => {
    const { server } = setup();
    for (const serverInfo of [null, "x", { name: "a" }, { name: "a", version: 1 }]) {
      assert.throws(() => createMcpTools(server, { serverInfo } as unknown as McpToolsOptions), /serverInfo/);
    }
  });
});

describe("tools/list", () => {
  test("every tool, with cache hints", async () => {
    const { mcp } = setup({ collectionTools: ["orders"] });
    const result = await resultOf(mcp.handle(request("tools/list")));
    assert.deepEqual(result, { resultType: "complete", tools: (await mcp.listTools()), ttlMs: 0, cacheScope: "private" });
  });

  test("serverInfo in _meta when configured", async () => {
    const info = { name: "orders-api", version: "1.2.3" };
    const { mcp } = setup({ serverInfo: info });
    const result = await resultOf(mcp.handle(request("tools/list")));
    assert.deepEqual(result._meta, { [SERVER_INFO_KEY]: info });
  });

  test("a cursor is invalid: the list has a single page", async () => {
    const { mcp } = setup();
    await errorOf(mcp.handle(request("tools/list", { cursor: "abc" })), -32602);
    await errorOf(mcp.handle(request("tools/list", { cursor: 5 })), -32602);
  });
});

describe("tools/call", () => {
  test("the tool result with resultType (MCP_RESULT_STRUCTURED)", async () => {
    const { mcp } = setup();
    const params = { name: "crud.get", arguments: { collection: "orders", id: "r1" } };
    const result = await resultOf(mcp.handle(request("tools/call", params)));
    const direct = await mcp.callTool("crud.get", params.arguments, META);
    // The Server's own traceparent has a random parent-id on each call (S40).
    const withoutTrace = (value: Record<string, unknown>) => ({ ...value, _meta: { ...(value._meta as object), traceparent: undefined } });
    assert.deepEqual(withoutTrace(result), withoutTrace({ resultType: "complete", ...direct }));
    assert.equal(Object.keys(result)[0], "resultType");
  });

  test("the request _meta reaches the tool call; serverInfo joins the result _meta", async () => {
    const info = { name: "orders-api", version: "1.2.3" };
    const { mcp } = setup({ serverInfo: info });
    const result = await resultOf(mcp.handle(request("tools/call", { name: "crud.list", arguments: { collection: "orders" }, _meta: { ...META, traceparent: TRACEPARENT } })));
    const meta = result._meta as Record<string, unknown>;
    assert.equal(meta.traceparent, TRACEPARENT);
    assert.deepEqual(meta[SERVER_INFO_KEY], info);
    assert.deepEqual(meta[K("specs")], { base: "0.2.0" });
    assert.equal(meta[K("matchedCount")], 2);
  });

  test("a failed operation is a tool result, never a JSON-RPC error (MCP_ERROR_PROTOCOL)", async () => {
    const { mcp } = setup();
    const result = await resultOf(mcp.handle(request("tools/call", { name: "crud.get", arguments: { collection: "orders", id: "zz" } })));
    assert.equal(result.isError, true);
    assert.equal((result.structuredContent as Record<string, unknown>).code, "NOT_FOUND");
    assert.equal(result.resultType, "complete");
  });

  test("arguments of the wrong type are a tool result too", async () => {
    const { mcp } = setup();
    const result = await resultOf(mcp.handle(request("tools/call", { name: "crud.list", arguments: { collection: "orders", limit: "10" } })));
    assert.equal(result.isError, true);
    assert.equal((result.structuredContent as Record<string, unknown>).code, "INVALID_INPUT");
  });

  test("an unknown tool, a missing or non-string name, non-object arguments: -32602", async () => {
    const { mcp } = setup();
    await errorOf(mcp.handle(request("tools/call", { name: "crud.nope", arguments: {} })), -32602);
    await errorOf(mcp.handle(request("tools/call", { arguments: {} })), -32602);
    await errorOf(mcp.handle(request("tools/call", { name: 5 })), -32602);
    await errorOf(mcp.handle(request("tools/call", { name: "crud.get", arguments: [1] })), -32602);
    await errorOf(mcp.handle(request("tools/call", { name: "crud.get", arguments: "x" })), -32602);
  });

  test("omitted arguments are an empty object", async () => {
    const { mcp } = setup();
    const result = await resultOf(mcp.handle(request("tools/call", { name: "crud.list" })));
    assert.equal(result.isError, true);
    assert.match((result.structuredContent as { detail: string }).detail, /collection/);
  });

  test("handle never rejects: a value thrown by the tool layer is -32603 with a generic message", async () => {
    const thrower = (error: unknown) =>
      createJsonRpcHandler({
        capabilities: () => ({ tools: {}, extensions: { "dev.lingodata/crud": { specs: {} } } }),
        listTools: async () => [],
        callTool: (): Promise<CallToolResult> => Promise.reject(error),
      });
    const call = request("tools/call", { name: "crud.get", arguments: {} });
    const internal = await errorOf(thrower(new TypeError("secret internals"))(call), -32603);
    assert.ok(!JSON.stringify(internal).includes("secret"));
    const protocol = await errorOf(thrower(new McpProtocolError(-32602, "Unknown tool: x", { name: "x" }))(call), -32602);
    assert.deepEqual(protocol, { code: -32602, message: "Unknown tool: x", data: { name: "x" } });
  });
});

describe("protocol version (MCP_VERSION)", () => {
  test("another version: UnsupportedProtocolVersionError -32022 with the supported versions", async () => {
    const { mcp } = setup();
    for (const method of ["server/discover", "tools/list", "tools/call"]) {
      const error = await errorOf(mcp.handle({ jsonrpc: "2.0", id: 7, method, params: { name: "crud.get", _meta: { ...META, [VERSION_KEY]: "2025-11-25" } } }), -32022, 7);
      assert.deepEqual(error.data, { supported: [MCP_VERSION], requested: "2025-11-25" });
    }
  });

  test("an unsupported version is checked before the client capabilities", async () => {
    const { mcp } = setup();
    await errorOf(mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { [VERSION_KEY]: "1900-01-01" } } }), -32022);
  });

  test("missing per-request fields are a malformed request: -32602", async () => {
    const { mcp } = setup();
    const bad: unknown[] = [
      undefined,
      [],
      {},
      { _meta: null },
      { _meta: [] },
      { _meta: { [CAPABILITIES_KEY]: {} } },
      { _meta: { [VERSION_KEY]: 20260728, [CAPABILITIES_KEY]: {} } },
      { _meta: { [VERSION_KEY]: MCP_VERSION } },
      { _meta: { [VERSION_KEY]: MCP_VERSION, [CAPABILITIES_KEY]: null } },
      { _meta: { [VERSION_KEY]: MCP_VERSION, [CAPABILITIES_KEY]: [] } },
    ];
    for (const params of bad) {
      const message: Record<string, unknown> = { jsonrpc: "2.0", id: 1, method: "server/discover" };
      if (params !== undefined) message.params = params;
      await errorOf(mcp.handle(message), -32602);
    }
  });
});

describe("JSON-RPC envelope", () => {
  test("an unknown method: -32601, checked before the request _meta", async () => {
    const { mcp } = setup();
    await errorOf(mcp.handle(request("resources/list")), -32601);
    await errorOf(mcp.handle(request("ping")), -32601);
    await errorOf(mcp.handle({ jsonrpc: "2.0", id: 1, method: "prompts/list" }), -32601);
  });

  test("initialize (legacy handshake): -32601 naming the supported versions", async () => {
    const { mcp } = setup();
    const error = await errorOf(mcp.handle({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } } }), -32601, 0);
    assert.match(error.message, /2026-07-28/);
    assert.deepEqual(error.data, { supported: [MCP_VERSION] });
  });

  test("a malformed request: -32600, with the id when it can be read", async () => {
    const { mcp } = setup();
    const unreadable: unknown[] = [null, 5, "x", [request("tools/list")], [], { jsonrpc: "2.0", id: null, method: "tools/list", params: { _meta: META } }, { jsonrpc: "2.0", id: 1.5, method: "tools/list" }, { jsonrpc: "2.0", id: {}, method: "tools/list" }, { jsonrpc: "2.0", id: true, method: "x" }];
    for (const message of unreadable) await errorOf(mcp.handle(message), -32600, null);
    await errorOf(mcp.handle({ jsonrpc: "1.0", id: 3, method: "tools/list", params: { _meta: META } }), -32600, 3);
    await errorOf(mcp.handle({ id: 3, method: "tools/list", params: { _meta: META } }), -32600, 3);
    await errorOf(mcp.handle({ jsonrpc: "2.0", id: "s", params: { _meta: META } }), -32600, "s");
    await errorOf(mcp.handle({ jsonrpc: "2.0", id: "s", method: 5 }), -32600, "s");
    await errorOf(mcp.handle({ jsonrpc: "2.0", id: "s", method: "tools/list", params: "x" }), -32600, "s");
    await errorOf(mcp.handle({ jsonrpc: "2.0", id: "s", method: "tools/list", params: null }), -32600, "s");
  });

  test("a notification (no id) gets no response and runs nothing", async () => {
    const { mcp, server } = setup();
    assert.equal(await mcp.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }), null);
    assert.equal(await mcp.handle({ jsonrpc: "2.0", method: "tools/call", params: { _meta: META, name: "crud.delete", arguments: { collection: "orders", id: "r1" } } }), null);
    const read = await server.execute({ operation: "get", collection: "orders", id: "r1" });
    assert.equal(read.ok, true);
  });

  test("an own __proto__ member is read as data, never as the prototype", async () => {
    const { mcp } = setup();
    const message = JSON.parse(`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"__proto__":{"${VERSION_KEY}":"${MCP_VERSION}","${CAPABILITIES_KEY}":{}}}}}`);
    await errorOf(mcp.handle(message), -32602);
  });

  test("string and integer ids are echoed", async () => {
    const { mcp } = setup();
    await resultOf(mcp.handle(request("tools/list", {}, 0)), 0);
    await resultOf(mcp.handle(request("tools/list", {}, -4)), -4);
    await resultOf(mcp.handle(request("tools/list", {}, "")), "");
  });
});
