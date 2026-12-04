// @crud-api/mcp/sdk: the tool layer bound to the official MCP TypeScript SDK v2 (`@modelcontextprotocol/server`
// ^2.4.0, an optional peer dependency). A thin binding (D107): the SDK owns the wire (transports, `server/discover`,
// headers, per-request `_meta`), the tool layer owns the tools, the calls and their errors. The main entry
// (`@crud-api/mcp`) never imports this module, so hosts without the SDK never load it.
import { createMcpHandler, ProtocolError, ProtocolErrorCode, Server } from "@modelcontextprotocol/server";
import type { CallToolResult as SdkCallToolResult, Tool as SdkTool } from "@modelcontextprotocol/server";
import { McpProtocolError } from "./call.ts";
import type { Implementation } from "./jsonrpc.ts";
import type { McpTools } from "./tools.ts";

/**
 * A low-level SDK `Server` whose capabilities are the tool layer's (`tools`, `resources` with the Schema extension and
 * the `dev.lingodata/crud` extension, MCP_EXTENSION_ID) and whose `tools/list`, `tools/call` and `resources/*` handlers delegate to it. Usable with any SDK transport;
 * over a 2025-era transport (stdio, `connect`) `crud.list` and other array results fail the SDK's 2025 result schema,
 * so serve it with `createMcpFetchHandler` (D107).
 */
export function createSdkServer(tools: McpTools, info: Implementation): Server {
  const server = new Server({ name: info.name, version: info.version }, { capabilities: tools.capabilities() });

  server.setRequestHandler("tools/list", async (request) => {
    // A single page, as `handle` answers (D105): this Server never issues a cursor, so any cursor is invalid.
    if (request.params !== undefined && Object.hasOwn(request.params, "cursor")) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid params: invalid cursor (the tool list has a single page)");
    }
    // The casts only bridge the SDK's JSON-value index signatures; the values are the tool layer's JSON as they are.
    return { tools: (await tools.listTools()) as SdkTool[] };
  });

  // MCP_SCHEMA_RESOURCES (D152): the three `resources/*` handlers, only for a Server that declares the capability.
  if (tools.capabilities().resources !== undefined) {
    const noCursor = (params: { cursor?: string } | undefined, what: string): void => {
      if (params !== undefined && Object.hasOwn(params, "cursor")) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid params: invalid cursor (the ${what} list has a single page)`);
    };
    // The tool layer's McpProtocolError (-32602 for a malformed URI, -32602 with `{ uri }` for a missing Collection) keeps its code and data.
    const guarded = async <T>(run: () => Promise<T> | T): Promise<T> => {
      try {
        return await run();
      } catch (error) {
        if (error instanceof ProtocolError) throw error;
        if (error instanceof McpProtocolError) throw new ProtocolError(error.code, error.message, error.data);
        throw new ProtocolError(ProtocolErrorCode.InternalError, "Internal error");
      }
    };
    server.setRequestHandler("resources/templates/list", (request) => {
      noCursor(request.params, "resource template");
      return { resourceTemplates: tools.listResourceTemplates() };
    });
    server.setRequestHandler("resources/list", (request) => {
      noCursor(request.params, "resource");
      return guarded(async () => ({ resources: await tools.listResources() }));
    });
    server.setRequestHandler("resources/read", (request) => guarded(async () => ({ ...(await tools.readResource(request.params.uri)) })));
  }

  server.setRequestHandler("tools/call", async (request) => {
    const { name, arguments: args, _meta } = request.params;
    try {
      // MCP_ERROR_TOOL: failed operations are tool results; the request `_meta` carries the Operation Metadata (MCP_META_KEYS).
      return (await tools.callTool(name, args, _meta as Record<string, unknown> | undefined)) as SdkCallToolResult;
    } catch (error) {
      // MCP_ERROR_PROTOCOL: the JSON-RPC errors MCP defines (D103) become the SDK's protocol error with the same code and data.
      if (error instanceof McpProtocolError) throw new ProtocolError(error.code, error.message, error.data);
      // D105: callTool never rejects otherwise (D104); a value thrown anyway is not reported, never its message.
      throw new ProtocolError(ProtocolErrorCode.InternalError, "Internal error");
    }
  });

  return server;
}

/**
 * A web-standard `fetch` handler serving MCP `2026-07-28` (MCP_VERSION) over Streamable HTTP with the SDK's
 * `createMcpHandler`: stateless, one `createSdkServer` per request. 2025-era requests (`initialize`) are refused with
 * the unsupported-protocol-version error naming `2026-07-28` (`legacy: "reject"`, D107).
 */
export function createMcpFetchHandler(tools: McpTools, info: Implementation): (request: Request) => Promise<Response> {
  const handler = createMcpHandler(() => createSdkServer(tools, info), { legacy: "reject" });
  return (request) => handler.fetch(request);
}
