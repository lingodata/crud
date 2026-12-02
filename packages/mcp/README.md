# @crud-api/mcp

MCP Protocol adapter of the CRUD API reference implementation (MCP Protocol specification `0.2.0`, `specs/mcp`, MCP revision `2026-07-28`). The tool layer depends only on `@crud-api/core` (and its peer `@ecson/core`); it uses only standard APIs, no `node:*` module. ESM only, requires Node 24 or later (also runs on Bun and Deno). Apache-2.0.

This version has the tool definitions, the capability declaration, tool calls, a JSON-RPC dispatcher and a binding to the official MCP TypeScript SDK v2 (subpath `@crud-api/mcp/sdk`).

```ts
import { createCrudServer } from "@crud-api/core";
import { createMcpTools } from "@crud-api/mcp";

const server = createCrudServer({ provider });
const mcp = createMcpTools(server, { collectionTools: ["orders"] });

mcp.listTools();     // crud.get ... crud.delete, then orders.get ... orders.delete
mcp.capabilities();  // { tools: {}, extensions: { "dev.lingodata/crud": { specs: { base: "0.2.0" } } } }

await mcp.callTool("crud.list", { collection: "orders", query: { status: "paid" }, sort: "-total", limit: 2 }, { traceparent });
// { isError: false, structuredContent: [...], content: [{ type: "text", text: "[...]" }],
//   _meta: { "dev.lingodata/crud.specs": { base: "0.2.0" }, "dev.lingodata/crud.matchedCount": 37, traceparent } }
```

## Tools

- `crud.get`, `crud.list`, `crud.create`, `crud.clone`, `crud.patch`, `crud.replace`, `crud.delete`, each with a `collection` argument (MCP_TOOLS).
- `inputSchema` is a JSON Schema 2020-12 object with `properties` and `required`; it never sets `additionalProperties: false`, so Custom Parameters can travel as extra arguments (MCP_ARGS_CUSTOM).
- Annotations (MCP_TOOL_ANNOTATIONS): `readOnlyHint` on reads, `destructiveHint` and `idempotentHint` on `crud.replace` and `crud.delete`.
- `collectionTools: ["orders"]` adds `orders.get` to `orders.delete`, without the `collection` argument (MCP_COLLECTION_TOOLS). A name must be a Slug other than `crud`.
- Extension arguments appear only when the Server supports the extension: `expand` with Relationships, `ifMatch` with Metadata, `crud.listByView` with `view` and `viewParams` with Views.

## Capabilities

`capabilities()` returns what the Server advertises in `server/discover` (MCP_EXTENSION_ID): `tools` and the `dev.lingodata/crud` extension, whose `specs` hold the highest supported version of each specification the Server implements.

## Tool calls

`callTool(name, arguments, _meta)` runs one operation through the Server and returns the MCP tool result.

- Arguments (MCP_ARGS_FORMATS, MCP_ARGS_ECSON): `query` is UnQuery JSON as an object or UnQuery SQL as a string; `fields` and `sort` are strings or arrays of field paths; `page`, `limit` and `offset` are integers; Resources, patches (`value` of JSON Patch operations, whole Merge Patch documents) and query operands are read as ECSON with the Server's codec. `crud.patch`, `crud.replace` and `crud.delete` take `id` or `query`, never both (MCP_TOOLS).
- An argument that is neither of the tool nor a Custom Parameter of the Server is ignored with a `PARAM_IGNORED` Warning (MCP_ARGS_CUSTOM). This version maps the Base Specification only: extension arguments are ignored the same way and `crud.listByView` fails with `UNSUPPORTED`.
- Request `_meta` (MCP_META_KEYS): `dev.lingodata/crud.require`, `.prefer`, `.handling`, `.allowedWarnings`, and `traceparent`, whose trace-id is the Correlation ID (MCP_META_TRACEPARENT). `.async` is ignored.
- Results (MCP_RESULT_STRUCTURED): `structuredContent` is the Resource, the list, the written list or `null`, in ECSON, and `content` has the same value as text. `_meta` has `.specs`, `.matchedCount`, `.modifiedCount`, `.upserted`, `.warnings`, `.nextCursor` and the request's `traceparent`, when they apply.
- Errors: a failed operation, including an argument of the wrong type, is a tool result with `isError: true` and the Problem Details object, without `status` (MCP_ERROR_TOOL_RESULT, MCP_ERROR_META, MCP_STRICT_WARNINGS). Only an unknown tool or a malformed request rejects, with `McpProtocolError` (JSON-RPC `-32602`, MCP_ERROR_PROTOCOL).

## JSON-RPC

`handle(message)` answers one parsed JSON-RPC message of MCP `2026-07-28` (the modern era: no `initialize` handshake, every request carries its protocol version), so any transport that delivers JSON-RPC messages can serve the tools without the SDK.

```ts
const mcp = createMcpTools(server, { serverInfo: { name: "orders-api", version: "1.0.0" } });
await mcp.handle({
  jsonrpc: "2.0", id: 1, method: "server/discover",
  params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
});
// { jsonrpc: "2.0", id: 1, result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { ... },
//   ttlMs: 0, cacheScope: "private", _meta: { "io.modelcontextprotocol/serverInfo": { name: "orders-api", version: "1.0.0" } } } }
```

- `server/discover` returns the supported versions and `capabilities()`; `tools/list` returns `listTools()` in one page; both carry `ttlMs: 0` and `cacheScope: "private"`. `tools/call` returns the tool result of `callTool` with `resultType: "complete"`. `serverInfo`, when configured, goes to the `_meta` of every result.
- JSON-RPC errors (MCP_ERROR_PROTOCOL): `-32600` for a malformed message (the `id` is `null` when it cannot be read), `-32601` for any other method (including `initialize`, whose error names the supported versions), `-32602` for missing per-request `_meta` fields, a cursor, an unknown tool or malformed `tools/call` params, and `-32022` (UnsupportedProtocolVersionError, with `data.supported` and `data.requested`) for another protocol version (MCP_VERSION). A notification resolves `null`. `handle` never rejects.

## Binding to the official SDK

The subpath `@crud-api/mcp/sdk` binds the tool layer to the official MCP TypeScript SDK v2. `@modelcontextprotocol/server` (`^2.4.0`) is an optional peer dependency: install it only to use the subpath; the main entry never imports it.

```ts
import { createMcpTools } from "@crud-api/mcp";
import { createMcpFetchHandler, createSdkServer } from "@crud-api/mcp/sdk";

const mcp = createMcpTools(server, { collectionTools: ["orders"] });
const fetchHandler = createMcpFetchHandler(mcp, { name: "orders-api", version: "1.0.0" });
// (request: Request) => Promise<Response>: MCP 2026-07-28 over Streamable HTTP, on any web-standard host
Deno.serve((request) => fetchHandler(request));

const sdkServer = createSdkServer(mcp, { name: "orders-api", version: "1.0.0" }); // a low-level SDK Server
```

- `createSdkServer(tools, info)` returns a low-level SDK `Server` that declares `tools.capabilities()` (with the `dev.lingodata/crud` extension) and handles `tools/list` with `listTools()` and `tools/call` with `callTool(name, arguments, _meta)`. The `McpProtocolError` of `callTool` (an unknown tool, malformed params) becomes the SDK's `ProtocolError` with the same code, message and data; a cursor on `tools/list` is `-32602`, as in `handle`.
- `createMcpFetchHandler(tools, info)` serves MCP `2026-07-28` with the SDK's `createMcpHandler`, statelessly (one `Server` per request). The SDK answers `server/discover` and checks the protocol headers. Clients of the 2025 revisions (`initialize`) are refused with `-32022` naming `2026-07-28`, since the 2025 wire cannot carry the array `structuredContent` of `crud.list` and other tools.
- An SDK `Client` must negotiate the modern era: `new Client(info, { versionNegotiation: { mode: { pin: "2026-07-28" } } })` (or `mode: "auto"`) with `StreamableHTTPClientTransport`.
- The SDK depends on `zod` at run time. The low-level `Server` does not validate arguments against `inputSchema`: the tool layer checks them, so an argument of the wrong type is a tool execution error `INVALID_INPUT`, never a JSON-RPC error (MCP_ERROR_PROTOCOL). Only `arguments` that is not an object fails in the SDK, with `-32602`.
