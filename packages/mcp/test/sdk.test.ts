// The binding to the official MCP TypeScript SDK v2 (`@crud-api/mcp/sdk`), end to end: an SDK `Client` pinned to the
// 2026-07-28 era over `StreamableHTTPClientTransport`, its `fetch` routed to `createMcpFetchHandler` in the same process
// (no network). Runs on Node, Bun and Deno (D107).
import { readFileSync } from "node:fs";
import { asyncOperations, manualRunner } from "@crud-api/async";
import { Client, ProtocolError, SdkError, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { StandardSchemaV1 } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { createCrudServer, CrudError } from "@crud-api/core";
import type { CrudServer, OperationResult } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { createMcpTools, MCP_EXTENSION_ID, MCP_VERSION, TASKS_EXTENSION_ID } from "../src/index.ts";
import type { McpProtocolError, McpTools } from "../src/index.ts";
import { createMcpFetchHandler, createSdkServer } from "../src/sdk.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const K = (name: string): string => `dev.lingodata/crud.${name}`;
const INFO = { name: "crud-sdk-test", version: "0.1.0" };
const TRACEPARENT = "00-0190a5f27c3e7b1a9f4e2d8c6b1e4a90-00f067aa0ba902b7-01";

function setup(): McpTools {
  const provider = createMemoryProvider({ collections: { orders: {} } });
  provider.testing.seed("orders", [{ _id: "r1", n: 1 }]);
  return createMcpTools(createCrudServer({ provider }));
}

/** A Client pinned to 2026-07-28 whose transport sends every request to `handler` in this process. */
async function connect(handler: (request: Request) => Promise<Response>, pinned = true): Promise<Client> {
  const client = new Client({ name: "crud-sdk-test-client", version: "0.1.0" }, pinned ? { versionNegotiation: { mode: { pin: MCP_VERSION } } } : undefined);
  const transport = new StreamableHTTPClientTransport(new URL("http://crud.test/mcp"), { fetch: (url, init) => handler(new Request(url, init)) });
  await client.connect(transport);
  return client;
}

async function withClient(run: (client: Client, tools: McpTools) => Promise<void>): Promise<void> {
  const tools = setup();
  const client = await connect(createMcpFetchHandler(tools, INFO));
  try {
    await run(client, tools);
  } finally {
    await client.close();
  }
}

describe("createSdkServer", () => {
  test("is a low-level SDK Server", async () => {
    assert.ok(createSdkServer(setup(), INFO) instanceof Server);
  });
});

describe("createMcpFetchHandler (2026-07-28 era)", () => {
  test("negotiates 2026-07-28 and advertises the dev.lingodata/crud extension in server/discover (MCP_VERSION, MCP_EXTENSION_ID)", async () => {
    await withClient(async (client, tools) => {
      assert.equal(client.getNegotiatedProtocolVersion(), MCP_VERSION);
      const capabilities = client.getServerCapabilities();
      assert.ok(capabilities !== undefined);
      assert.deepEqual(capabilities.extensions?.[MCP_EXTENSION_ID], tools.capabilities().extensions[MCP_EXTENSION_ID]);
      assert.ok(capabilities.tools !== undefined);
      assert.deepEqual(client.getServerVersion(), INFO);
    });
  });

  test("tools/list returns the tool layer's tools, in order", async () => {
    await withClient(async (client, tools) => {
      const listed = await client.listTools();
      const expected = await tools.listTools();
      assert.deepEqual(listed.tools.map((tool) => tool.name), expected.map((tool) => tool.name));
      for (const [index, tool] of expected.entries()) {
        const got = listed.tools[index];
        assert.ok(got !== undefined);
        assert.deepEqual(got.inputSchema, tool.inputSchema);
        assert.equal(got.description, tool.description);
        assert.equal(got.title, tool.title);
        assert.deepEqual(got.annotations, tool.annotations);
      }
    });
  });

  test("tools/list with a cursor is -32602 (the list has a single page, as handle does)", async () => {
    await withClient(async (client) => {
      await assert.rejects(client.listTools({ cursor: "next" }), (error: unknown) => error instanceof ProtocolError && error.code === -32602);
    });
  });

  test("crud.create then crud.list: array structuredContent and result _meta come through", async () => {
    await withClient(async (client) => {
      const created = await client.callTool({ name: "crud.create", arguments: { collection: "orders", resources: [{ _id: "r2", n: 2 }] } });
      assert.equal(created.isError, false, JSON.stringify(created));
      assert.deepEqual(created.structuredContent, [{ _id: "r2", n: 2 }]);

      const listed = await client.callTool({ name: "crud.list", arguments: { collection: "orders" }, _meta: { traceparent: TRACEPARENT } });
      assert.equal(listed.isError, false, JSON.stringify(listed));
      assert.ok(Array.isArray(listed.structuredContent), JSON.stringify(listed.structuredContent));
      assert.deepEqual(listed.structuredContent, [{ _id: "r1", n: 1 }, { _id: "r2", n: 2 }]);
      const content = listed.content as { type: string; text: string }[];
      assert.equal(content[0]?.type, "text");
      assert.deepEqual(JSON.parse(content[0]?.text ?? "null"), listed.structuredContent);
      // The request `_meta` reaches callTool (MCP_META_TRACEPARENT echoes traceparent) and the result `_meta` the Client.
      assert.equal(listed._meta?.traceparent, TRACEPARENT);
      assert.ok(listed._meta !== undefined && K("specs") in listed._meta);
    });
  });

  test("a failed crud.get is a tool result with isError (MCP_ERROR_TOOL)", async () => {
    await withClient(async (client) => {
      const missing = await client.callTool({ name: "crud.get", arguments: { collection: "orders", id: "nope" } });
      assert.equal(missing.isError, true, JSON.stringify(missing));
      assert.equal((missing.structuredContent as { code?: unknown }).code, "NOT_FOUND");
    });
  });

  test("an argument of the wrong type is a tool execution error, not a JSON-RPC error (MCP_ERROR_PROTOCOL)", async () => {
    await withClient(async (client) => {
      const wrong = await client.callTool({ name: "crud.list", arguments: { collection: "orders", limit: "10" } });
      assert.equal(wrong.isError, true, JSON.stringify(wrong));
      assert.equal((wrong.structuredContent as { code?: unknown }).code, "INVALID_INPUT");
    });
  });

  test("an unknown tool is the JSON-RPC error callTool throws (McpProtocolError to ProtocolError, MCP_ERROR_PROTOCOL)", async () => {
    await withClient(async (client, tools) => {
      const thrown = await tools.callTool("crud.nope", {}).then(() => assert.fail("callTool should reject"), (error: unknown) => error as McpProtocolError);
      await assert.rejects(client.callTool({ name: "crud.nope", arguments: {} }), (error: unknown) => error instanceof ProtocolError && error.code === thrown.code && error.message === thrown.message);
    });
  });

  test("a 2025-era (legacy) Client is refused: the handler serves 2026-07-28 only (D107)", async () => {
    const handler = createMcpFetchHandler(setup(), INFO);
    // MCP 2026-07-28 basic/versioning: UnsupportedProtocolVersionError (-32022) naming the served revision.
    await assert.rejects(connect(handler, false), (error: unknown) => error instanceof Error && error.message.includes("-32022") && error.message.includes(MCP_VERSION));
  });
});

describe("resources with the Schema extension (MCP_SCHEMA_RESOURCES, D152)", () => {
  const SCHEMA_RESOURCES = [{ _id: "orders", schema: null }, { _id: "customers", validation: "lenient", schema: { type: "object" }, _meta: { version: "3" } }];
  const meta = { representation: "ecson", specs: { base: "0.2.0", schema: "0.1.0" }, correlationId: "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90", warnings: [] } as const;

  /** A Server that supports `schema` whose `execute` answers `list` and `get` on `@schema` as the engine does. */
  function schemaTools(): McpTools {
    const base = createCrudServer({ provider: createMemoryProvider({ collections: { orders: {}, customers: {} } }), extensions: [{ name: "schema", spec: "schema", versions: ["0.1.0"] }] });
    const execute = async (request: { operation: string; id?: unknown }): Promise<OperationResult> => {
      if (request.operation === "list") return { ok: true, resources: SCHEMA_RESOURCES, meta: { ...meta, warnings: [] } };
      const one = SCHEMA_RESOURCES.find((resource) => resource._id === request.id);
      return one === undefined ? { ok: false, error: new CrudError("NOT_FOUND", "no such Collection"), meta: { ...meta, warnings: [] } } : { ok: true, resources: one, meta: { ...meta, warnings: [] } };
    };
    const server: CrudServer = { ...base, execute };
    return createMcpTools(server);
  }

  async function withSchemaClient(run: (client: Client, tools: McpTools) => Promise<void>): Promise<void> {
    const tools = schemaTools();
    const client = await connect(createMcpFetchHandler(tools, INFO));
    try {
      await run(client, tools);
    } finally {
      await client.close();
    }
  }

  test("server/discover advertises the resources capability", async () => {
    await withSchemaClient(async (client) => {
      assert.deepEqual(client.getServerCapabilities()?.resources, {});
    });
  });

  test("resources/templates/list, resources/list and resources/read answer as the tool layer does", async () => {
    await withSchemaClient(async (client, tools) => {
      const templates = await client.listResourceTemplates();
      assert.equal(templates.resourceTemplates[0]?.uriTemplate, "lingodata-crud://schema/{collection}");
      assert.equal(templates.resourceTemplates[0]?.mimeType, "application/json");

      const listed = await client.listResources();
      assert.deepEqual(listed.resources.map((resource) => resource.uri), ["lingodata-crud://schema/orders", "lingodata-crud://schema/customers"]);

      const read = await client.readResource({ uri: "lingodata-crud://schema/customers" });
      assert.deepEqual(read.contents, (await tools.readResource("lingodata-crud://schema/customers")).contents);
      assert.deepEqual(JSON.parse((read.contents[0] as { text: string }).text), SCHEMA_RESOURCES[1]);
    });
  });

  test("a Collection that does not exist is Resource not found (-32602 with the uri), a malformed URI and a cursor are -32602", async () => {
    await withSchemaClient(async (client) => {
      await assert.rejects(client.readResource({ uri: "lingodata-crud://schema/nowhere" }), (error: unknown) => {
        const { code, message, data } = error as ProtocolError;
        return error instanceof ProtocolError && code === -32602 && message.includes("Resource not found") && JSON.stringify(data) === JSON.stringify({ uri: "lingodata-crud://schema/nowhere" });
      });
      await assert.rejects(client.readResource({ uri: "lingodata-crud://other/customers" }), (error: unknown) => error instanceof ProtocolError && error.code === -32602);
      await assert.rejects(client.listResources({ cursor: "next" }), (error: unknown) => error instanceof ProtocolError && error.code === -32602);
      await assert.rejects(client.listResourceTemplates({ cursor: "next" }), (error: unknown) => error instanceof ProtocolError && error.code === -32602);
    });
  });

  test("tools/list declares derive and the crud.schema.* tools through the SDK too", async () => {
    await withSchemaClient(async (client, tools) => {
      const listed = await client.listTools();
      assert.deepEqual(listed.tools.map((tool) => tool.name), (await tools.listTools()).map((tool) => tool.name));
      assert.ok(listed.tools.some((tool) => tool.name === "crud.schema.get"));
      assert.equal((listed.tools.find((tool) => tool.name === "crud.create")?.inputSchema.properties as Record<string, { type?: string }>).derive?.type, "boolean");
    });
  });

  test("a Server without the Schema extension has no resources capability", async () => {
    await withClient(async (client) => {
      assert.equal(client.getServerCapabilities()?.resources, undefined);
    });
  });
});

// D175 item 7: MCP Tasks through the binding. The SDK Client 2.4.0 sends the Tasks capability per request (its
// `capabilities.extensions`), but rejects a `resultType: "task"` result of `tools/call` (UnsupportedResultType), so the
// CreateTaskResult is read from the wire (the transport's `fetch` keeps every response) and `tasks/*` are sent with
// `client.request` and an explicit result schema, which the SDK allows for them.
const NOW = Date.UTC(2026, 11, 5, 12);
const ANY: StandardSchemaV1<unknown, Record<string, unknown>> = {
  "~standard": { version: 1, vendor: "test", validate: (value) => ({ value: value as Record<string, unknown> }) },
};

interface TasksSetup {
  client: Client;
  /** The JSON-RPC messages of every response, in order. */
  wire: Record<string, unknown>[];
  runner: ReturnType<typeof manualRunner>;
  close(): Promise<void>;
}

/** The JSON-RPC messages of a Streamable HTTP response: a JSON body or the `data` lines of an event stream. */
function messagesOf(text: string, type: string | null): Record<string, unknown>[] {
  if (text.length === 0) return [];
  if (type?.startsWith("text/event-stream") === true) {
    return text.split("\n").filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5)) as Record<string, unknown>);
  }
  const parsed = JSON.parse(text) as Record<string, unknown> | Record<string, unknown>[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function tasksClient(options: { tasks?: boolean; only?: boolean } = {}): Promise<TasksSetup> {
  const provider = createMemoryProvider({ collections: { orders: {} } });
  provider.testing.seed("orders", [{ _id: "r1", status: "old" }, { _id: "r2", status: "old" }, { _id: "r3", status: "new" }]);
  const runner = manualRunner();
  const server = createCrudServer({ provider, extensions: [asyncOperations({ runner, ...(options.only === true ? { operations: ["deleteByQuery"], only: true } : {}) })], clock: () => NOW });
  const handler = createMcpFetchHandler(createMcpTools(server), INFO);
  const wire: Record<string, unknown>[] = [];
  const client = new Client(
    { name: "crud-sdk-test-client", version: "0.1.0" },
    { versionNegotiation: { mode: { pin: MCP_VERSION } }, ...(options.tasks === false ? {} : { capabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } }) },
  );
  const transport = new StreamableHTTPClientTransport(new URL("http://crud.test/mcp"), {
    fetch: async (url, init) => {
      const response = await handler(new Request(url, init));
      wire.push(...messagesOf(await response.clone().text(), response.headers.get("content-type")));
      return response;
    },
  });
  await client.connect(transport);
  return { client, wire, runner, close: () => client.close() };
}

const DELETE_OLD = { name: "crud.delete", arguments: { collection: "orders", query: { status: "old" } } };

describe("MCP Tasks through the SDK binding (D175 item 7)", () => {
  test("server/discover advertises the Tasks extension beside dev.lingodata/crud", async () => {
    const s = await tasksClient();
    try {
      const capabilities = s.client.getServerCapabilities();
      assert.deepEqual(capabilities?.extensions?.[TASKS_EXTENSION_ID], {});
      assert.deepEqual(capabilities?.extensions?.[MCP_EXTENSION_ID], { specs: { base: "0.2.0", async: "0.1.0" } });
    } finally {
      await s.close();
    }
  });

  test("tools/call sends the CreateTaskResult; tasks/get, tasks/cancel and tasks/update answer", async () => {
    const s = await tasksClient();
    try {
      // The SDK Client 2.4.0 cannot take a task result: it rejects it, after the server sent it.
      await assert.rejects(s.client.callTool({ ...DELETE_OLD, _meta: { [K("async")]: "prefer" } }), (error: unknown) => error instanceof SdkError && error.code === "UNSUPPORTED_RESULT_TYPE");
      const sent = s.wire.at(-1)?.result as Record<string, unknown>;
      assert.equal(sent.resultType, "task");
      assert.equal(sent.status, "working");
      assert.match(String(sent.taskId), /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assert.equal(sent.createdAt, new Date(NOW).toISOString());
      assert.equal(sent.ttlMs, 86_400_000);
      assert.equal(sent.pollIntervalMs, 1000);
      const taskId = String(sent.taskId);
      assert.ok(!("content" in sent), "a CreateTaskResult has no content (MCP Tasks)");

      const working = await s.client.request({ method: "tasks/get", params: { taskId } }, ANY);
      assert.equal(working.status, "working");
      assert.equal(working.taskId, taskId);
      // S94: empty acknowledgements (the SDK stamps serverInfo in every result _meta).
      const ack = { _meta: { "io.modelcontextprotocol/serverInfo": INFO } };
      assert.deepEqual(await s.client.request({ method: "tasks/cancel", params: { taskId } }, ANY), ack);
      assert.deepEqual(await s.client.request({ method: "tasks/update", params: { taskId, inputResponses: {} } }, ANY), ack);
      assert.equal((s.wire.at(-1)?.result as Record<string, unknown>).resultType, "complete");

      await s.runner.settle();
      const completed = await s.client.request({ method: "tasks/get", params: { taskId } }, ANY);
      assert.equal(completed.status, "completed");
      const result = completed.result as Record<string, unknown>;
      assert.equal(result.isError, false);
      assert.equal(result.structuredContent, null);
      assert.equal((result._meta as Record<string, unknown>)[K("modifiedCount")], 2);
      const raw = s.wire.at(-1)?.result as Record<string, unknown>;
      assert.equal(raw.resultType, "complete");
      assert.equal((raw.result as Record<string, unknown>).resultType, "complete");
    } finally {
      await s.close();
    }
  });

  test("tasks/get: unknown taskId -32602 with the CRUD error in data; without the capability -32021", async () => {
    const s = await tasksClient();
    try {
      await assert.rejects(
        s.client.request({ method: "tasks/get", params: { taskId: "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90" } }, ANY),
        (error: unknown) => error instanceof ProtocolError && error.code === -32602 && (error.data as Record<string, unknown>).code === "NOT_FOUND",
      );
    } finally {
      await s.close();
    }
    const bare = await tasksClient({ tasks: false });
    try {
      await assert.rejects(bare.client.request({ method: "tasks/get", params: { taskId: "x" } }, ANY), (error: unknown) => {
        assert.ok(error instanceof ProtocolError, String(error));
        assert.equal(error.code, -32021);
        assert.deepEqual(error.data, { requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } });
        return true;
      });
    } finally {
      await bare.close();
    }
  });

  test("an async-only operation for a Client without the capability is -32021; with it and no key, a task", async () => {
    const bare = await tasksClient({ tasks: false, only: true });
    try {
      await assert.rejects(bare.client.callTool(DELETE_OLD), (error: unknown) => {
        assert.ok(error instanceof ProtocolError, String(error));
        assert.equal(error.code, -32021);
        assert.deepEqual(error.data, { requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } });
        return true;
      });
    } finally {
      await bare.close();
    }
    const s = await tasksClient({ only: true });
    try {
      await assert.rejects(s.client.callTool(DELETE_OLD), (error: unknown) => error instanceof SdkError);
      assert.equal((s.wire.at(-1)?.result as Record<string, unknown>).resultType, "task");
    } finally {
      await s.close();
    }
  });
});

describe("package boundary", () => {
  test("the main entry never imports the SDK (optional peer dependency, D107)", () => {
    const seen = new Set<string>();
    const visit = (url: URL): void => {
      if (seen.has(url.href)) return;
      seen.add(url.href);
      const source = readFileSync(url, "utf8");
      for (const match of source.matchAll(/(?:import|export)\s[^;]*?from\s+"([^"]+)"|import\(\s*"([^"]+)"\s*\)/g)) {
        const specifier = match[1] ?? match[2] ?? "";
        assert.ok(!specifier.startsWith("@modelcontextprotocol/"), `${url.pathname} imports ${specifier}`);
        if (specifier.startsWith(".")) visit(new URL(specifier, url));
      }
    };
    visit(new URL("../src/index.ts", import.meta.url));
    assert.ok(!seen.has(new URL("../src/sdk.ts", import.meta.url).href));
    assert.ok(seen.size > 3, "the import graph was walked");
  });
});

describe("principal through the SDK binding (D175 item 8)", () => {
  test("createMcpFetchHandler passes authInfo to the principal: another client's tasks/get is -32602", async () => {
    const provider = createMemoryProvider({ collections: { orders: {} } });
    provider.testing.seed("orders", [{ _id: "r1", status: "old" }, { _id: "r2", status: "new" }]);
    const runner = manualRunner();
    const server = createCrudServer({ provider, extensions: [asyncOperations({ runner, owner: (principal) => (principal as { sub?: string } | undefined)?.sub })], clock: () => NOW });
    const seen: unknown[] = [];
    const tools = createMcpTools(server, {
      principal: ({ authInfo }) => {
        seen.push(authInfo);
        return authInfo === undefined ? undefined : { sub: (authInfo as { clientId: string }).clientId };
      },
    });
    const handler = createMcpFetchHandler(tools, INFO);
    const clientOf = async (clientId: string): Promise<{ client: Client; wire: Record<string, unknown>[] }> => {
      const authInfo = { token: `t-${clientId}`, clientId, scopes: [] };
      const wire: Record<string, unknown>[] = [];
      const client = new Client({ name: "crud-sdk-test-client", version: "0.1.0" }, { versionNegotiation: { mode: { pin: MCP_VERSION } }, capabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } });
      const transport = new StreamableHTTPClientTransport(new URL("http://crud.test/mcp"), {
        fetch: async (url, init) => {
          const response = await handler(new Request(url, init), { authInfo });
          wire.push(...messagesOf(await response.clone().text(), response.headers.get("content-type")));
          return response;
        },
      });
      await client.connect(transport);
      return { client, wire };
    };
    const ana = await clientOf("ana");
    const bob = await clientOf("bob");
    try {
      await assert.rejects(ana.client.callTool({ ...DELETE_OLD, _meta: { [K("async")]: "prefer" } }), (error: unknown) => error instanceof SdkError);
      const taskId = String((ana.wire.at(-1)?.result as Record<string, unknown>).taskId);
      assert.ok(seen.some((authInfo) => (authInfo as { clientId?: string } | undefined)?.clientId === "ana"), "the SDK context's authInfo reaches principal");
      const mine = await ana.client.request({ method: "tasks/get", params: { taskId } }, ANY);
      assert.equal(mine.status, "working");
      await assert.rejects(bob.client.request({ method: "tasks/get", params: { taskId } }, ANY), (error: unknown) => error instanceof ProtocolError && error.code === -32602 && (error.data as Record<string, unknown>).code === "NOT_FOUND");
      await runner.settle();
      assert.equal((await ana.client.request({ method: "tasks/get", params: { taskId } }, ANY)).status, "completed");
    } finally {
      await ana.client.close();
      await bob.client.close();
    }
  });
});
