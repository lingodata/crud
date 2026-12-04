// The binding to the official MCP TypeScript SDK v2 (`@crud-api/mcp/sdk`), end to end: an SDK `Client` pinned to the
// 2026-07-28 era over `StreamableHTTPClientTransport`, its `fetch` routed to `createMcpFetchHandler` in the same process
// (no network). Runs on Node, Bun and Deno (D107).
import { readFileSync } from "node:fs";
import { Client, ProtocolError, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { createCrudServer, CrudError } from "@crud-api/core";
import type { CrudServer, OperationResult } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { createMcpTools, MCP_EXTENSION_ID, MCP_VERSION } from "../src/index.ts";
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
