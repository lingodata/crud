// The tool layer of a Server without the Asynchronous operations extension: its `callTool` never returns a task
// (D175), so the tests of sections 2 to 4 read every result as a CallToolResult; a task fails the test.
import { createMcpTools as createTools } from "../src/index.ts";
import type { CallToolResult, McpTools } from "../src/index.ts";
import { assert } from "../../../test-support/harness.ts";

export type SyncTools = Omit<McpTools, "callTool"> & { callTool(name: string, args: Record<string, unknown> | undefined, meta?: Record<string, unknown>): Promise<CallToolResult> };

export function createMcpTools(...input: Parameters<typeof createTools>): SyncTools {
  const tools = createTools(...input);
  return {
    ...tools,
    async callTool(name, args, meta) {
      const result = await tools.callTool(name, args, meta);
      if ("resultType" in result) throw new assert.AssertionError({ message: `expected a tool result, got a task: ${JSON.stringify(result)}` });
      return result;
    },
  };
}
