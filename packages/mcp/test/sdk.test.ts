// The binding to the official MCP TypeScript SDK v2 (`@crud-api/mcp/sdk`), end to end: an SDK `Client` pinned to the
// 2026-07-28 era over `StreamableHTTPClientTransport`, its `fetch` routed to `createMcpFetchHandler` in the same process
// (no network). Runs on Node, Bun and Deno (D107).
import { readFileSync } from "node:fs";
import { Client, ProtocolError, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { createCrudServer } from "@crud-api/core";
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
  test("is a low-level SDK Server", () => {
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
      const expected = tools.listTools();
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
