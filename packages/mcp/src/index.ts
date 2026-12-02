// @crud-api/mcp: MCP Protocol adapter (design 8.2). The tool layer depends only on @crud-api/core (and its peer @ecson/core).
export { conformance } from "./conformance.ts";
export { MCP_EXTENSION_ID, MCP_VERSION, createMcpTools } from "./tools.ts";
export { INVALID_PARAMS, McpProtocolError } from "./call.ts";
export type { CallToolResult } from "./call.ts";
export type { JsonRpcRequest, JsonRpcResponse, JsonSchema, McpTools, McpToolsOptions, Tool, ToolAnnotations } from "./tools.ts";
