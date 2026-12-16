// JSON-RPC dispatcher of the MCP Protocol adapter (MCP revision `2026-07-28`, design 8.2): `server/discover`,
// `tools/list` and `tools/call` over the tool layer, and with the Schema extension `resources/templates/list`,
// `resources/list` and `resources/read` (MCP_SCHEMA_RESOURCES, D152), without the SDK. JSON-RPC errors are only the errors MCP and
// JSON-RPC define (MCP_ERROR_PROTOCOL); failed operations stay tool results (call.ts). D105.
import { INVALID_PARAMS, McpProtocolError } from "./call.ts";
import type { CallToolResult, CreateTaskResult, McpRequestContext } from "./call.ts";
import { isObject } from "./meta.ts";
import type { ResourceLayer } from "./resources.ts";
import type { TaskLayer } from "./tasks.ts";

/** JSON-RPC `Invalid Request`: the message is not a valid request object. */
export const INVALID_REQUEST = -32600;
/** JSON-RPC `Method not found`. */
export const METHOD_NOT_FOUND = -32601;
/** JSON-RPC `Internal error`: only for a value the tool layer should never throw (D105). */
export const INTERNAL_ERROR = -32603;
/** MCP `2026-07-28` UnsupportedProtocolVersionError (basic/versioning, schema). */
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;

/** The protocol revisions this dispatcher serves (MCP_VERSION): the modern era only, no `initialize` handshake. */
export const SUPPORTED_VERSIONS: readonly string[] = ["2026-07-28"];

// MCP `2026-07-28` basic, "Per-request protocol fields" and "Per-response protocol fields".
const PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO = "io.modelcontextprotocol/serverInfo";

/** Name and version of the server software (MCP `Implementation`). */
export interface Implementation {
  name: string;
  version: string;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  /** The request id; `null` when the message was malformed and its id could not be read. */
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** What the dispatcher needs from the tool layer. */
export interface ToolLayer {
  capabilities(): unknown;
  listTools(): Promise<unknown[]>;
  callTool(name: string, args: Record<string, unknown> | undefined, meta?: Record<string, unknown>, context?: McpRequestContext): Promise<CallToolResult | CreateTaskResult>;
  /** The `resources/*` methods, present only on a Server that supports the Schema extension (MCP_SCHEMA_RESOURCES, D152). */
  resources?: ResourceLayer;
  /** The `tasks/*` methods of MCP Tasks, present only on a Server that supports the Async extension (D175). */
  tasks?: TaskLayer;
}

class JsonRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const own = (target: Record<string, unknown>, key: string): unknown => (Object.hasOwn(target, key) ? target[key] : undefined);

/** A request id MCP accepts: a string or an integer, never `null` (basic, "Requests"). */
const isRequestId = (id: unknown): id is string | number => typeof id === "string" || (typeof id === "number" && Number.isSafeInteger(id));

/**
 * The per-request protocol fields (MCP_VERSION): a missing or malformed required field is `-32602`; a version this
 * Server does not serve is UnsupportedProtocolVersionError, checked before the client capabilities, whose shape
 * depends on the version.
 */
function checkRequestMeta(params: Record<string, unknown> | undefined): Record<string, unknown> {
  const meta = params === undefined ? undefined : own(params, "_meta");
  if (!isObject(meta)) throw new JsonRpcError(INVALID_PARAMS, "Invalid params: the request needs a _meta object with the per-request protocol fields");
  const version = own(meta, PROTOCOL_VERSION);
  if (typeof version !== "string") throw new JsonRpcError(INVALID_PARAMS, `Invalid params: the request _meta needs ${PROTOCOL_VERSION} as a string`);
  if (!SUPPORTED_VERSIONS.includes(version)) {
    throw new JsonRpcError(UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", { supported: [...SUPPORTED_VERSIONS], requested: version });
  }
  if (!isObject(own(meta, CLIENT_CAPABILITIES))) throw new JsonRpcError(INVALID_PARAMS, `Invalid params: the request _meta needs ${CLIENT_CAPABILITIES} as an object`);
  return meta;
}

const METHODS = new Set(["server/discover", "tools/list", "tools/call"]);
const RESOURCE_METHODS = new Set(["resources/templates/list", "resources/list", "resources/read"]);
/** MCP Tasks `2026-07-28` (D175 items 5 and 6): no `tasks/list` and no `tasks/result` in this revision. */
const TASK_METHODS = new Set(["tasks/get", "tasks/cancel", "tasks/update"]);

/**
 * Creates `handle`: one JSON-RPC message in, its response out (`null` for a notification, which gets none). It never
 * rejects. Order of checks (D105): the envelope (`-32600`), the method (`-32601`), the per-request `_meta`
 * (`-32602`, `-32022`), then the method's own params (`-32602`).
 */
export function createJsonRpcHandler(tools: ToolLayer, serverInfo?: Implementation): (message: unknown, context?: McpRequestContext) => Promise<JsonRpcResponse | null> {
  /** The result `_meta` with the server's identity (MCP SHOULD), when the host configured one (D105). */
  const withServerInfo = (meta: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
    if (serverInfo === undefined) return meta;
    return { ...meta, [SERVER_INFO]: { ...serverInfo } };
  };
  const complete = (members: Record<string, unknown>): Record<string, unknown> => {
    const { _meta, ...rest } = members as { _meta?: Record<string, unknown> } & Record<string, unknown>;
    const meta = withServerInfo(_meta);
    return { resultType: "complete", ...rest, ...(meta === undefined ? {} : { _meta: meta }) };
  };

  /** The layer of the `tasks/*` methods; `handle` has already answered -32601 when there is none. */
  const taskLayer = (): TaskLayer => {
    if (tools.tasks === undefined) throw new JsonRpcError(METHOD_NOT_FOUND, "Method not found");
    return tools.tasks;
  };

  /** The layer of the `resources/*` methods; `handle` has already answered -32601 when there is none. */
  const resourceLayer = (): ResourceLayer => {
    if (tools.resources === undefined) throw new JsonRpcError(METHOD_NOT_FOUND, "Method not found");
    return tools.resources;
  };

  async function dispatch(method: string, params: Record<string, unknown> | undefined, context: McpRequestContext | undefined): Promise<Record<string, unknown>> {
    const meta = checkRequestMeta(params);
    const body = params as Record<string, unknown>;
    switch (method) {
      case "server/discover":
        // MCP_VERSION, MCP_EXTENSION_ID: DiscoverResult is a CacheableResult; serverInfo travels in `_meta`.
        return complete({ supportedVersions: [...SUPPORTED_VERSIONS], capabilities: tools.capabilities(), ttlMs: 0, cacheScope: "private" });
      case "tools/list":
        // A single page: this Server never issues a cursor, so any cursor is invalid (MCP pagination, -32602).
        if (Object.hasOwn(body, "cursor")) throw new JsonRpcError(INVALID_PARAMS, "Invalid params: invalid cursor (the tool list has a single page)");
        return complete({ tools: await tools.listTools(), ttlMs: 0, cacheScope: "private" });
      case "resources/templates/list":
        if (Object.hasOwn(body, "cursor")) throw new JsonRpcError(INVALID_PARAMS, "Invalid params: invalid cursor (the resource template list has a single page)");
        return complete({ resourceTemplates: resourceLayer().listTemplates(), ttlMs: 0, cacheScope: "private" });
      case "resources/list":
        // All the schema resources in one page, as the tools (D152): any cursor is invalid.
        if (Object.hasOwn(body, "cursor")) throw new JsonRpcError(INVALID_PARAMS, "Invalid params: invalid cursor (the resource list has a single page)");
        return complete({ resources: await resourceLayer().list(meta, context), ttlMs: 0, cacheScope: "private" });
      case "resources/read":
        // MCP_SCHEMA_RESOURCES: a missing, malformed or unknown `uri` and a missing Collection are -32602, the last with `{ uri }` in `data` (McpProtocolError).
        // ReadResourceResult is cacheable like the lists.
        return complete({ ...(await resourceLayer().read(own(body, "uri"), meta, context)), ttlMs: 0, cacheScope: "private" });
      // D175 items 5 and 6: the request `_meta` carries the per-request Tasks capability the methods check.
      case "tasks/get":
        return complete({ ...(await taskLayer().get(own(body, "taskId"), meta, context)) });
      case "tasks/cancel":
        return complete(await taskLayer().cancel(own(body, "taskId"), meta, context));
      case "tasks/update":
        return complete(await taskLayer().update(own(body, "taskId"), meta, context));
      default: {
        const name = own(body, "name");
        if (typeof name !== "string") throw new JsonRpcError(INVALID_PARAMS, "Invalid params: tools/call needs the tool name as a string");
        // `arguments` and the tool's own checks are callTool's (McpProtocolError for MCP errors, D103).
        const result = await tools.callTool(name, own(body, "arguments") as Record<string, unknown> | undefined, meta, context);
        // MCP_ASYNC_CREATE_TASK: a CreateTaskResult keeps its `resultType: "task"`.
        return "resultType" in result && result.resultType === "task" ? { ...complete({ ...result }), resultType: "task" } : complete({ ...result });
      }
    }
  }

  // D175 item 8: `context` (the host's `authInfo`) reaches `tools/call` and `tasks/*`, which derive the principal.
  return async (message, context) => {
    // JSON-RPC 2.0 section 5: the id of a request whose id cannot be read is null. MCP has no batches.
    if (!isObject(message)) return failure(null, new JsonRpcError(INVALID_REQUEST, "Invalid Request: a JSON-RPC message must be an object"));
    const hasId = Object.hasOwn(message, "id");
    const id = hasId && isRequestId(message.id) ? message.id : null;
    if (hasId && id === null) return failure(null, new JsonRpcError(INVALID_REQUEST, "Invalid Request: the id must be a string or an integer"));
    const method = own(message, "method");
    const params = own(message, "params");
    if (own(message, "jsonrpc") !== "2.0" || typeof method !== "string" || (params !== undefined && typeof params !== "object") || params === null) {
      return failure(id, new JsonRpcError(INVALID_REQUEST, "Invalid Request: jsonrpc must be \"2.0\", method a string and params a structured value"));
    }
    // A notification is never answered (JSON-RPC 2.0 section 4.1); none of the methods served here is one.
    if (!hasId) return null;
    try {
      if (!METHODS.has(method) && !(tools.resources !== undefined && RESOURCE_METHODS.has(method)) && !(tools.tasks !== undefined && TASK_METHODS.has(method))) {
        if (method === "initialize") {
          // MCP 2026-07-28 basic/versioning: a modern-only Server SHOULD name its versions in the error to `initialize`.
          throw new JsonRpcError(METHOD_NOT_FOUND, `Method not found: initialize (this Server speaks MCP ${SUPPORTED_VERSIONS.join(", ")} without a handshake; use server/discover)`, { supported: [...SUPPORTED_VERSIONS] });
        }
        throw new JsonRpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
      }
      if (Array.isArray(params)) throw new JsonRpcError(INVALID_PARAMS, "Invalid params: params must be an object");
      return { jsonrpc: "2.0", id, result: await dispatch(method, params as Record<string, unknown> | undefined, context) };
    } catch (error) {
      if (error instanceof JsonRpcError || error instanceof McpProtocolError) return failure(id, error);
      // D105: callTool never rejects otherwise (D104); a value thrown anyway is not reported, never its message.
      return failure(id, new JsonRpcError(INTERNAL_ERROR, "Internal error"));
    }
  };
}

function failure(id: string | number | null, error: JsonRpcError | McpProtocolError): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } };
}
