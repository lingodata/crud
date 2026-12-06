// MCP Tasks methods of the MCP Protocol adapter (MCP section 5, D175 items 5 and 6; MCP Tasks `2026-07-28`):
// `tasks/get`, `tasks/cancel` and `tasks/update` over `CrudServer.operations`, for a Server with the Asynchronous
// operations extension. No SDK.
import { CrudError } from "@crud-api/core";
import type { CrudServer, OperationLookupMeta, OperationState } from "@crud-api/core";
import { INVALID_PARAMS, McpProtocolError, missingTasksCapability, problemOf, renderResult, taskOf } from "./call.ts";
import type { CallToolResult, McpPrincipalContext, McpRequestContext, Task } from "./call.ts";
import { correlationIdOf, declaresTasks, isObject } from "./meta.ts";

/** JSON-RPC `Internal error`, for a lookup that failed for another reason than the Client's (D105). */
const INTERNAL_ERROR = -32603;

/** The result of `tasks/get` (MCP Tasks `GetTaskResult` without `resultType`, which `handle` adds): the task and, once completed, its tool result. */
export interface GetTaskResult extends Task {
  /** The tool result the synchronous call would have returned (MCP_ASYNC_RESULT), with `resultType: "complete"`. */
  result?: CallToolResult & { resultType: "complete" };
}

/** The methods of MCP Tasks (D175 items 5 and 6); each rejects with `McpProtocolError` only. */
export interface TaskLayer {
  get(taskId: unknown, meta: Record<string, unknown>, context?: McpRequestContext): Promise<GetTaskResult>;
  cancel(taskId: unknown, meta: Record<string, unknown>, context?: McpRequestContext): Promise<Record<string, never>>;
  update(taskId: unknown, meta: Record<string, unknown>, context?: McpRequestContext): Promise<Record<string, never>>;
}

/**
 * The `traceparent` a completed state's tool result echoes: the request's, kept in the MCP context (D175 item 4). A
 * state accepted through another Protocol (HTTP) has none, so it is rendered as the generic tool `crud.<operation>`
 * would render it, with the Server's own `traceparent` (S40).
 */
function traceparentOf(state: OperationState): string | undefined {
  const context = state.context;
  if (!isObject(context) || context.protocol !== "mcp" || typeof context.traceparent !== "string") return undefined;
  return correlationIdOf(context.traceparent) === undefined ? undefined : context.traceparent;
}

/**
 * Creates the MCP Tasks methods for a Server whose `operations` is not null. `principalOf` gives the Client's identity
 * each lookup carries (D175 item 8).
 */
export function createTasks(server: CrudServer, principalOf?: (context: McpPrincipalContext) => unknown): TaskLayer {
  const operations = server.operations;
  if (operations === null) throw new Error("createTasks: the Server has no execution hook");

  /**
   * D175 item 5 (ASYNC_PROTOCOL_LOOKUP, S93): MCP Tasks requires its capability on the request (`-32021`), then a
   * `taskId`; a state that is unknown, foreign, malformed or expired is `-32602` with the CRUD Problem Details (without
   * `status`) in `data`. The lookup carries the Correlation ID of the request's `traceparent` (MCP_META_TRACEPARENT)
   * and the principal of `principalOf` (D175 item 8: MCP Tasks requires an authorization check on every task request;
   * the core's `authorize` and the `owner` of D169 then see the caller).
   */
  async function lookup(taskId: unknown, meta: Record<string, unknown>, context: McpRequestContext | undefined, what: string): Promise<OperationState> {
    if (!declaresTasks(meta)) throw missingTasksCapability();
    if (typeof taskId !== "string") throw new McpProtocolError(INVALID_PARAMS, `Invalid params: ${what} needs the taskId as a string`);
    const lookupMeta: { correlationId?: string; principal?: unknown } = {};
    const correlationId = correlationIdOf(meta.traceparent);
    if (correlationId !== undefined) lookupMeta.correlationId = correlationId;
    if (principalOf !== undefined) {
      let principal: unknown;
      try {
        principal = principalOf({ meta, ...(context?.authInfo === undefined ? {} : { authInfo: context.authInfo }) });
      } catch {
        // D105: the host's failure is an internal error, never its message.
        throw new McpProtocolError(INTERNAL_ERROR, "Internal error", problemOf(server, new CrudError("INTERNAL", "the Server failed to answer the request")).tree);
      }
      if (principal !== undefined) lookupMeta.principal = principal;
    }
    const found = await (operations as NonNullable<CrudServer["operations"]>).get(taskId, lookupMeta as OperationLookupMeta);
    if (found.ok) return found.state;
    const error = found.error;
    const data = problemOf(server, error).tree;
    // D105: a Server failure is the JSON-RPC internal error, with the generic INTERNAL Problem (never the original, D19).
    if (error.code === "INTERNAL") throw new McpProtocolError(INTERNAL_ERROR, "Internal error", data);
    const reason = error.code === "NOT_FOUND" ? (error.rule === "ASYNC_RETENTION" ? "Task has expired" : "Task not found") : error.message;
    throw new McpProtocolError(INVALID_PARAMS, `Failed to ${what === "tasks/get" ? "retrieve" : what === "tasks/cancel" ? "cancel" : "update"} task: ${reason}`, data);
  }

  return Object.freeze({
    /**
     * MCP_ASYNC_RESULT, MCP_ASYNC_PROGRESS, MCP_ASYNC_EXPIRES: a pending state is `working` (progress in `statusMessage`,
     * S89); a completed one is `completed` with the tool result `renderResult` gives for its stored result, success
     * or CRUD failure (`isError: true`) alike: the MCP `failed` status is never used.
     */
    async get(taskId, meta, context) {
      const state = await lookup(taskId, meta, context, "tasks/get");
      const task: GetTaskResult = taskOf(state);
      if (state.status !== "pending") {
        if (state.result === undefined) {
          throw new McpProtocolError(INTERNAL_ERROR, "Internal error", problemOf(server, new CrudError("INTERNAL", "the Server failed to answer the request")).tree);
        }
        task.result = { resultType: "complete", ...renderResult(server, state.result, traceparentOf(state)) };
      }
      return task;
    },
    /** S94: CRUD operations cannot be cancelled; MCP Tasks makes cancellation cooperative, so the acknowledgement changes nothing. */
    async cancel(taskId, meta, context) {
      await lookup(taskId, meta, context, "tasks/cancel");
      return {};
    },
    /** S94: CRUD operations never require input (no `input_required`), so the acknowledgement changes nothing. */
    async update(taskId, meta, context) {
      await lookup(taskId, meta, context, "tasks/update");
      return {};
    },
  } satisfies TaskLayer);
}
