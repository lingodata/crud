// @crud-api/mcp: MCP Protocol adapter (design 8.2). The tool layer has no dependencies besides @crud-api/core.
export { conformance } from "./conformance.ts";
export { MCP_EXTENSION_ID, MCP_VERSION, createMcpTools } from "./tools.ts";
export type { CallToolResult, JsonRpcRequest, JsonRpcResponse, JsonSchema, McpTools, McpToolsOptions, Tool, ToolAnnotations } from "./tools.ts";
