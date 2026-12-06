// @crud-api/mcp: MCP Protocol adapter (design 8.2). The tool layer depends only on @crud-api/core (and its peer @ecson/core).
export { conformance } from "./conformance.ts";
export { MCP_EXTENSION_ID, MCP_VERSION, createMcpTools } from "./tools.ts";
export { INVALID_PARAMS, McpProtocolError, MISSING_REQUIRED_CLIENT_CAPABILITY } from "./call.ts";
export type { CallToolResult, CreateTaskResult, McpAsyncContext, McpPrincipalContext, McpRequestContext, Task } from "./call.ts";
export { TASKS_EXTENSION_ID } from "./meta.ts";
export type { GetTaskResult } from "./tasks.ts";
export type { McpResource, ReadResourceResult, ResourceTemplate } from "./resources.ts";
export type { JsonSchema, McpTools, McpToolsOptions, Tool, ToolAnnotations } from "./tools.ts";
export { INTERNAL_ERROR, INVALID_REQUEST, METHOD_NOT_FOUND, SUPPORTED_VERSIONS, UNSUPPORTED_PROTOCOL_VERSION } from "./jsonrpc.ts";
export type { Implementation, JsonRpcRequest, JsonRpcResponse } from "./jsonrpc.ts";
