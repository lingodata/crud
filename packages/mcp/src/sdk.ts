// @crud-api/mcp/sdk: the tool layer bound to the official MCP TypeScript SDK v2 (`@modelcontextprotocol/server`
// ^2.4.0, an optional peer dependency). A thin binding (D107): the SDK owns the wire (transports, `server/discover`,
// headers, per-request `_meta`), the tool layer owns the tools, the calls and their errors. The main entry
// (`@crud-api/mcp`) never imports this module, so hosts without the SDK never load it.
import { createMcpHandler, ProtocolError, ProtocolErrorCode, Server } from "@modelcontextprotocol/server";
import type { AuthInfo, CallToolResult as SdkCallToolResult, JSONRPCRequest, Result, ServerContext, StandardSchemaV1, Tool as SdkTool } from "@modelcontextprotocol/server";
import { McpProtocolError } from "./call.ts";
import type { McpRequestContext } from "./call.ts";
import { TASKS_EXTENSION_ID } from "./meta.ts";
import type { Implementation } from "./jsonrpc.ts";
import type { McpTools } from "./tools.ts";

/**
 * D175 item 8: what the tool layer's `principal` reads beside `_meta`: the validated `authInfo` the host gave the
 * transport (`ctx.http.authInfo`, SDK 2.4.0; `createMcpFetchHandler` passes it on), absent otherwise.
 */
function requestContext(ctx: ServerContext): McpRequestContext | undefined {
  const authInfo = ctx.http?.authInfo;
  return authInfo === undefined ? undefined : { authInfo };
}

/**
 * The request `_meta` the tool layer reads: the SDK lifts the per-request protocol fields (`io.modelcontextprotocol/*`,
 * among them the client capabilities that declare MCP Tasks, D175 item 2) out of the `_meta` handlers see and keeps them
 * in `ctx.mcpReq.envelope`, so both are joined again.
 */
function requestMeta(meta: unknown, ctx: ServerContext): Record<string, unknown> | undefined {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  if (envelope === undefined) return meta as Record<string, unknown> | undefined;
  return { ...(meta as Record<string, unknown> | undefined), ...envelope };
}

/**
 * The params schema of the `tasks/*` handlers (Standard Schema, which `setRequestHandler` requires for a method outside
 * the SDK's typed maps): every object passes, the tool layer checks `taskId` itself (-32602, D175 item 5).
 */
const TASK_PARAMS: StandardSchemaV1<Record<string, unknown>> = {
  "~standard": { version: 1, vendor: "@crud-api/mcp", validate: (value) => ({ value: value as Record<string, unknown> }) },
};

/** The tool layer's McpProtocolError keeps its code and data as the SDK's ProtocolError; any other value is -32603 without its message (D105). */
function protocolError(error: unknown): ProtocolError {
  if (error instanceof ProtocolError) return error;
  if (error instanceof McpProtocolError) return new ProtocolError(error.code, error.message, error.data);
  return new ProtocolError(ProtocolErrorCode.InternalError, "Internal error");
}

type Handler = (request: JSONRPCRequest, ctx: ServerContext) => Promise<Result>;

/**
 * D175 item 7 (MCP_ASYNC_CREATE_TASK): the SDK `Server` with the CreateTaskResult of `tools/call` kept as MCP Tasks
 * defines it. The SDK's `tools/call` wrapper (`Server._wrapHandler`, the hook the SDK documents for subclasses) gives a
 * result without `content` an empty `content` before its result check; a task result has none, so the empty one it
 * received is removed again. Every other result passes as the SDK returns it.
 */
class CrudSdkServer extends Server {
  protected override _wrapHandler(method: string, handler: Handler): Handler {
    const wrapped = super._wrapHandler(method, handler);
    if (method !== "tools/call") return wrapped;
    return async (request, ctx) => {
      const result = (await wrapped(request, ctx)) as Result & { content?: unknown };
      if (result.resultType !== "task" || !Array.isArray(result.content) || result.content.length > 0) return result;
      const { content: _content, ...task } = result;
      return task;
    };
  }
}

/**
 * A low-level SDK `Server` whose capabilities are the tool layer's (`tools`, `resources` with the Schema extension and
 * the `dev.lingodata/crud` extension, MCP_EXTENSION_ID) and whose `tools/list`, `tools/call` and `resources/*` handlers delegate to it. Usable with any SDK transport;
 * over a 2025-era transport (stdio, `connect`) `crud.list` and other array results fail the SDK's 2025 result schema,
 * so serve it with `createMcpFetchHandler` (D107).
 */
export function createSdkServer(tools: McpTools, info: Implementation): Server {
  const server = new CrudSdkServer({ name: info.name, version: info.version }, { capabilities: tools.capabilities() });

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
    // D337: the reads carry the principal, from the request `_meta` and the auth info, as `tools/call` does.
    server.setRequestHandler("resources/list", (request, ctx) => {
      noCursor(request.params, "resource");
      return guarded(async () => ({ resources: await tools.listResources(requestMeta(request.params?._meta, ctx), requestContext(ctx)) }));
    });
    server.setRequestHandler("resources/read", (request, ctx) =>
      guarded(async () => ({ ...(await tools.readResource(request.params.uri, requestMeta(request.params._meta, ctx), requestContext(ctx))) })),
    );
  }

  server.setRequestHandler("tools/call", async (request, ctx) => {
    const { name, arguments: args, _meta } = request.params;
    try {
      // MCP_ERROR_TOOL: failed operations are tool results; the request `_meta` carries the Operation Metadata (MCP_META_KEYS).
      // MCP_ASYNC_CREATE_TASK (D175 item 7): a CreateTaskResult passes through: the SDK encoder keeps a handler's
      // `resultType` on `tools/call` (CrudSdkServer removes the `content` its result check adds).
      return (await tools.callTool(name, args, requestMeta(_meta, ctx), requestContext(ctx))) as SdkCallToolResult;
    } catch (error) {
      // MCP_ERROR_PROTOCOL: the JSON-RPC errors MCP defines (D103), -32021 of MCP Tasks among them (MCP_ASYNC_NEGOTIATION),
      // become the SDK's protocol error with the same code and data. D105: callTool never rejects otherwise (D104).
      throw protocolError(error);
    }
  });

  // D175 items 5 to 7: the MCP Tasks methods, with explicit schemas (the SDK 2.4.0 has no Tasks runtime and keeps
  // `tasks/*` out of its typed maps; a schema-registered `tasks/get` and `tasks/cancel` pass its era check), only for a
  // Server that advertises MCP Tasks. `tasks/list` and `tasks/result` do not exist in MCP Tasks 2026-07-28.
  if (tools.capabilities().extensions[TASKS_EXTENSION_ID] !== undefined) {
    const task = (method: "tasks/get" | "tasks/cancel" | "tasks/update", run: (taskId: unknown, meta: Record<string, unknown>, context: McpRequestContext | undefined) => Promise<Record<string, unknown>>): void => {
      server.setRequestHandler(method, { params: TASK_PARAMS }, async (params, ctx) => {
        try {
          return { ...(await run(params.taskId, requestMeta(params._meta, ctx) ?? {}, requestContext(ctx))) };
        } catch (error) {
          throw protocolError(error);
        }
      });
    };
    task("tasks/get", async (taskId, meta, context) => ({ ...(await tools.getTask(taskId, meta, context)) }));
    task("tasks/cancel", (taskId, meta, context) => tools.cancelTask(taskId, meta, context));
    task("tasks/update", (taskId, meta, context) => tools.updateTask(taskId, meta, context));
  }

  return server;
}

/**
 * A web-standard `fetch` handler serving MCP `2026-07-28` (MCP_VERSION) over Streamable HTTP with the SDK's
 * `createMcpHandler`: stateless, one `createSdkServer` per request. 2025-era requests (`initialize`) are refused with
 * the unsupported-protocol-version error naming `2026-07-28` (`legacy: "reject"`, D107). `options.authInfo`, the
 * host's validated token (the handler verifies nothing itself), reaches the tool layer's `principal` (D175 item 8).
 */
export function createMcpFetchHandler(tools: McpTools, info: Implementation): (request: Request, options?: { readonly authInfo?: AuthInfo }) => Promise<Response> {
  const handler = createMcpHandler(() => createSdkServer(tools, info), { legacy: "reject" });
  return (request, options) => handler.fetch(request, options?.authInfo === undefined ? undefined : { authInfo: options.authInfo });
}
