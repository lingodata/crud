// `tools/call` of the MCP Protocol adapter (MCP sections 2 to 4, design 8.2): tool arguments and request `_meta` to the
// core's protocol-neutral `OperationRequest`, and its `OperationResult` to an MCP tool result. Failed operations are
// tool execution errors; JSON-RPC errors (`McpProtocolError`) are only for errors MCP defines (MCP_ERROR_PROTOCOL).
import { CrudError, decodePatch, DEPTH_LIMIT, exceedsDepth, negotiateSpecs, toProblemDetails, UNQUERY_JSON, UNQUERY_SQL } from "@crud-api/core";
import type { CrudServer, OperationName, OperationRequest, OperationResult, OperationState, ResultMeta, Warning } from "@crud-api/core";
import { EcsonError } from "@ecson/core";
import type { JsonValue } from "@ecson/core";
import { asyncDeclarationOf, correlationIdOf, declaresTasks, isObject, ownTraceparent, readRequestMeta, resultMeta, TASKS_EXTENSION_ID } from "./meta.ts";

/** The Collection of schemas (Schema `SCHEMA_COLLECTION`, MCP_SCHEMA_COLLECTION). */
export const SCHEMA_COLLECTION = "@schema";

/** The suffix of the Collection of the Views of a Collection, `<collection>/@views` (Views `VIEW_COLLECTION`, MCP_VIEWS_COLLECTION). */
export const VIEWS_SUFFIX = "/@views";

/** JSON-RPC `Invalid params`: the code MCP uses for an unknown tool and a malformed request. */
export const INVALID_PARAMS = -32602;

/** A JSON-RPC error defined by MCP itself (MCP_ERROR_PROTOCOL): an unknown tool or a malformed `tools/call` request. */
export class McpProtocolError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "McpProtocolError";
    this.code = code;
    this.data = data;
  }
}

/** MCP `MissingRequiredClientCapability` (`-32021`, MCP `2026-07-28`, MCP Tasks). */
export const MISSING_REQUIRED_CLIENT_CAPABILITY = -32021;

/**
 * MCP_ASYNC_NEGOTIATION (D175 items 3 and 5): the error MCP Tasks defines for a Client that did not declare the Tasks
 * extension on its request, naming it in `requiredCapabilities`.
 */
export function missingTasksCapability(): McpProtocolError {
  return new McpProtocolError(MISSING_REQUIRED_CLIENT_CAPABILITY, "Missing required client capability", { requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } });
}

/** The tool result of `tools/call` (MCP `2026-07-28` CallToolResult, without `resultType`, which `handle` adds). */
export interface CallToolResult {
  content: { type: "text"; text: string }[];
  structuredContent: unknown;
  isError: boolean;
  _meta?: Record<string, unknown>;
}

/**
 * An MCP task (MCP Tasks `2026-07-28` `Task`) for the state of an operation (MCP section 5, D175): `working` while it
 * is pending, `completed` once it succeeded or failed (a CRUD failure is a tool result, never the MCP `failed`).
 */
export interface Task {
  /** The Operation ID (ASYNC_OPERATION_ID, MCP_ASYNC_CREATE_TASK). */
  taskId: string;
  status: "working" | "completed";
  /** Progress, when known (MCP_ASYNC_PROGRESS): `<done> of <total> items done` or `<done> items done`. */
  statusMessage?: string;
  /** ISO 8601 in UTC with milliseconds. */
  createdAt: string;
  lastUpdatedAt: string;
  /** `expiresAt - createdAt` (MCP_ASYNC_EXPIRES); null for a state without `expiresAt`. */
  ttlMs: number | null;
  pollIntervalMs?: number;
}

/** The result of `tools/call` for an operation accepted to run asynchronously (MCP Tasks `CreateTaskResult`, flat; MCP_ASYNC_CREATE_TASK). */
export interface CreateTaskResult extends Task {
  resultType: "task";
  /** The Metadata of the accepted operation (MCP_META_KEYS): its versions and the Warnings found so far. */
  _meta?: Record<string, unknown>;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** D175 items 4 and 5: the MCP task of an operation state (MCP_ASYNC_EXPIRES, MCP_ASYNC_PROGRESS; S89: progress only in `statusMessage`). */
export function taskOf(state: OperationState): Task {
  const task: Task = {
    taskId: state.id,
    status: state.status === "pending" ? "working" : "completed",
    createdAt: iso(state.createdAt),
    lastUpdatedAt: iso(state.updatedAt),
    ttlMs: state.expiresAt === undefined ? null : state.expiresAt - state.createdAt,
  };
  const progress = state.progress;
  if (state.status === "pending" && progress !== undefined) {
    task.statusMessage = progress.total === undefined ? `${progress.done} items done` : `${progress.done} of ${progress.total} items done`;
  }
  if (state.pollInterval !== undefined) task.pollIntervalMs = state.pollInterval;
  return task;
}

/**
 * D175 item 4: what an MCP state keeps in `meta.asyncContext` to render its result again: the tool and the request's
 * valid `traceparent`, which the synchronous result echoes (MCP_META_TRACEPARENT).
 */
export interface McpAsyncContext {
  protocol: "mcp";
  tool: string;
  traceparent?: string;
}

/** True for the engine's NEGOTIATION of an operation that runs only asynchronously (ASYNC_SERVER_MATRIX, `supported: ["async"]`). */
function asyncOnly(result: OperationResult): boolean {
  if (result.ok || result.error.code !== "NEGOTIATION" || result.error.rule !== "ASYNC_SERVER_MATRIX") return false;
  const supported = result.error.data.supported;
  return Array.isArray(supported) && supported.length === 1 && supported[0] === "async";
}

/** What a tool name stands for: the operation suffix (`get` ... `delete`, `listByView`), its Collection, its arguments. */
export interface ToolTarget {
  readonly suffix: string;
  /** The Collection of a Collection tool (MCP_COLLECTION_TOOLS) or `@schema` for a `crud.schema.*` tool (MCP_SCHEMA_TOOLS); null for the generic `crud.*` tools. */
  readonly collection: string | null;
  /** Every argument the tool declares in its `inputSchema`, extension arguments included. */
  readonly declared: ReadonlySet<string>;
  /** The `crud.views.*` tools (MCP_VIEWS_TOOLS): `collection` names the Collection of the Views, and the tool runs on `<collection>/@views`. */
  readonly views?: true;
  /** The tool of one View (MCP_VIEW_TOOLS): its name and the names of its parameters, which are arguments of the tool. */
  readonly view?: { readonly name: string; readonly params: readonly string[] };
}

/** Arguments of the Base tools this adapter maps (MCP_TOOLS table), besides `collection`. */
const BASE_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  get: ["id", "fields"],
  list: ["query", "fields", "sort", "page", "limit", "offset", "cursor"],
  listByView: ["view", "viewParams", "query", "fields", "sort", "page", "limit", "offset", "cursor"],
  create: ["resources", "fields"],
  clone: ["id", "patch", "patchFormat", "newId"],
  patch: ["id", "query", "patch", "patchFormat", "expectMatch", "fields"],
  replace: ["id", "query", "resource", "expectMatch", "denyUpsert", "fields"],
  delete: ["id", "query", "expectMatch"],
};

/** The detail of an INTERNAL tool result for a thrown value: generic, never the thrown message (D104, as HTTP D99). */
const INTERNAL_DETAIL = "the Server failed to answer the request";

const WRITE_TOOLS: ReadonlySet<string> = new Set(["create", "clone", "patch", "replace", "delete"]);

const invalid = (message: string, rule: string): CrudError => new CrudError("INVALID_INPUT", message, { rule });

/** Sets an own enumerable member, also one named `__proto__`. */
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * ECSON tree to host value with the Server's codec (MCP_ARGS_ECSON). A tree ECSON cannot read fails with `code`
 * (INVALID_INPUT for Resources, INVALID_PATCH for patches), with the ECSON error code in `ecsonCode`, as HTTP does.
 */
function decoded(server: CrudServer, tree: unknown, code: string, what: string): unknown {
  try {
    return server.codec.decode(tree as JsonValue);
  } catch (error) {
    if (error instanceof EcsonError) {
      throw new CrudError(code, `${what} cannot be read as ECSON: ${error.message}`, { rule: "MCP_ARGS_ECSON", data: { ecsonCode: error.code }, cause: error });
    }
    throw error;
  }
}

/** MCP_ARGS_FORMATS: `fields` and `sort` are field lists, as a string or an array of field paths. */
function fieldList(name: string, value: unknown): string | string[] {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return [...(value as string[])];
  throw invalid(`the argument ${name} must be a field list: a string or an array of field paths`, "MCP_ARGS_FORMATS");
}

/** MCP_ARGS_FORMATS: `page`, `limit` and `offset` are JSON integers; their ranges are the engine's (PAGINATION_*). */
function integer(name: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw invalid(`the argument ${name} must be an integer`, "MCP_ARGS_FORMATS");
  return value;
}

function text(name: string, value: unknown): string {
  if (typeof value !== "string") throw invalid(`the argument ${name} must be a string`, "MCP_TOOLS");
  return value;
}

/**
 * MCP_ARGS_FORMATS: `query` is UnQuery JSON as a JSON object, or UnQuery SQL as a string. Its ECSON operands are read
 * by the engine's parser through the Server's codec (MCP_ARGS_ECSON, design 6.4).
 */
function searchQuery(value: unknown): NonNullable<OperationRequest["query"]> {
  if (typeof value === "string") return { format: UNQUERY_SQL, text: value };
  if (isObject(value)) {
    // D104, D108: checked with the core's iterative walk before `JSON.stringify`, whose recursion would overflow the
    // stack on hostile nesting; the bound is the ECSON DEPTH_LIMIT its operands are read with.
    if (exceedsDepth(value, DEPTH_LIMIT)) {
      throw new CrudError("INVALID_INPUT", `the argument query nests deeper than ${DEPTH_LIMIT}`, { rule: "MCP_ARGS_FORMATS", data: { ecsonCode: "DEPTH_LIMIT" } });
    }
    return { format: UNQUERY_JSON, text: JSON.stringify(value) };
  }
  throw invalid("the argument query must be an UnQuery filter: a JSON object, or a string in the SQL syntax", "MCP_ARGS_FORMATS");
}

/**
 * MCP_ARGS_FORMATS, MCP_ARGS_ECSON: `patchFormat` is `json-patch` (default) or `merge-patch`; the `value` members of
 * JSON Patch operations and the whole Merge Patch document are ECSON, decoded by the core's `decodePatch`, which HTTP
 * shares for its ECSON patch types (D115). The shape of the patch is the engine's (SUB_JSON_PATCH, SUB_MERGE_PATCH:
 * INVALID_PATCH), so a patch of the wrong shape is passed on as it is.
 */
function patchOf(server: CrudServer, patch: unknown, format: "json-patch" | "merge-patch"): NonNullable<OperationRequest["patch"]> {
  const input: NonNullable<OperationRequest["patch"]> = format === "merge-patch" ? { type: "merge-patch", doc: patch } : { type: "json-patch", ops: patch };
  return decodePatch(input, (tree, what) => decoded(server, tree, "INVALID_PATCH", what));
}

/** The operation of a tool call: `crud.patch`, `crud.replace` and `crud.delete` take `id` or `query` (MCP_TOOLS). */
function operationOf(name: string, suffix: string, hasId: boolean, hasQuery: boolean): OperationName {
  switch (suffix) {
    case "patch":
    case "replace":
    case "delete": {
      if (hasId === hasQuery) throw invalid(`${name} needs either id or query, not ${hasId ? "both" : "neither"}`, "MCP_TOOLS");
      const by = hasId ? "ById" : "ByQuery";
      return `${suffix}${by}` as OperationName;
    }
    default:
      return suffix as OperationName;
  }
}

/**
 * Tool arguments to the operation (MCP_TOOLS, MCP_ARGS_FORMATS, MCP_ARGS_ECSON, MCP_ARGS_CUSTOM,
 * MCP_ARGS_PRECONDITIONS). Unknown arguments are scanned first, so `warnings` is complete when a later check fails.
 */
function toOperation(server: CrudServer, name: string, target: ToolTarget, args: Record<string, unknown>, warnings: Warning[]): OperationRequest {
  // MCP_VIEW_TOOLS: the tool of a View takes the arguments of `crud.list` and the parameters of the View.
  const viewParams = target.view?.params ?? [];
  const base = target.view !== undefined ? [...(BASE_ARGUMENTS.list as readonly string[]), ...viewParams] : (BASE_ARGUMENTS[target.suffix] as readonly string[]);
  // D126: with Metadata the tool declares `ifMatch` (write tools only), and it is the extension Parameter of that name.
  // Without Metadata it stays an unknown argument, ignored with PARAM_IGNORED (D103).
  const ifMatch = target.declared.has("ifMatch") && Object.hasOwn(server.description.specs, "metadata");
  // D135: with Relationships the tools that declare `expand` (get and list, and their Collection tools) take it as the
  // extension Parameter of that name; without it, it is ignored the same way (D103).
  const expand = target.declared.has("expand") && Object.hasOwn(server.description.specs, "relationships");
  // D152: with Schema the tools that declare `derive` (create and replace) take it as the extension Parameter of that name.
  const schema = Object.hasOwn(server.description.specs, "schema");
  const derive = target.declared.has("derive") && schema;
  const arguments_ = [...base, ...(ifMatch ? ["ifMatch"] : []), ...(expand ? ["expand"] : []), ...(derive ? ["derive"] : [])];
  const known = target.collection === null ? ["collection", ...arguments_] : arguments_;
  const customParams = server.description.customParams;
  const custom: Record<string, unknown> = {};
  let hasCustom = false;
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || known.includes(key)) continue;
    if (!target.declared.has(key) && customParams.includes(key)) {
      // MCP_ARGS_CUSTOM: a Custom Parameter is an argument named after it, passed on as sent.
      define(custom, key, value);
      hasCustom = true;
    } else {
      // MCP_ARGS_CUSTOM (Base PARAM_CUSTOM_UNKNOWN). An extension argument the tool declares and the Server does not map
      // (`expand` is mapped with Relationships, D135, `ifMatch` with Metadata, D126, `derive` with Schema, D152) has no Base Parameter in the core, so it is ignored the same way (D103).
      const why = target.declared.has(key) ? `belongs to an extension this Server does not implement` : `is neither an argument of ${name} nor a Custom Parameter`;
      warnings.push({ code: "PARAM_IGNORED", message: `the argument ${key} ${why} and was ignored`, parameter: key });
    }
  }

  // D103: an argument is sent when it is present and not undefined; `null` is a value of the wrong type.
  // A parameter of a View is never the Base argument of the same name (`id`, `resources`...), also where the tool declares none.
  const has = (key: string): boolean => !viewParams.includes(key) && known.includes(key) && Object.hasOwn(args, key) && args[key] !== undefined;
  let collection: string;
  if (target.collection !== null) collection = target.collection;
  else if (!has("collection")) throw invalid(`${name} needs the argument collection`, "MCP_TOOLS");
  else collection = text("collection", args.collection);
  // MCP_VIEWS_TOOLS: `crud.views.*` run on the `@views` Collection of the Collection they were given.
  if (target.views === true) collection = `${collection}${VIEWS_SUFFIX}`;

  const operation = operationOf(name, target.suffix, has("id"), has("query"));
  const request: OperationRequest = { operation, collection };
  if (has("id")) request.id = text("id", args.id);
  if (has("query")) request.query = searchQuery(args.query);

  const params: NonNullable<OperationRequest["params"]> = {};
  for (const key of ["fields", "sort"] as const) if (has(key)) params[key] = fieldList(key, args[key]);
  for (const key of ["page", "limit", "offset"] as const) if (has(key)) params[key] = integer(key, args[key]);
  if (has("cursor")) params.cursor = text("cursor", args.cursor);
  // MCP_ARGS_PRECONDITIONS: Base PARAM_EXPECT_MATCH and PARAM_DENY_UPSERT. Their types are checked here, also where
  // the operation does not use them, as HTTP refuses a malformed Expect-Match on any endpoint (D103 item 2); the
  // range of `expectMatch` and where each applies stay the engine's.
  if (has("expectMatch")) params.expectMatch = integer("expectMatch", args.expectMatch);
  if (has("denyUpsert")) {
    if (typeof args.denyUpsert !== "boolean") throw invalid("the argument denyUpsert must be a boolean", "MCP_ARGS_FORMATS");
    params.denyUpsert = args.denyUpsert;
  }
  // MCP_ARGS_PRECONDITIONS, MCP_ARGS_FORMATS: `ifMatch` (Metadata META_DOC_CONDITIONAL) is one expected `_meta.hash`, a
  // string; the engine's Parameter also takes a list, which MCP does not send (D126).
  if (has("ifMatch")) {
    if (typeof args.ifMatch !== "string") throw invalid("the argument ifMatch must be a string (the expected _meta.hash)", "MCP_ARGS_FORMATS");
    params.ifMatch = args.ifMatch;
  }
  // MCP_ARGS_FORMATS: `expand` (Relationships REL_EXPAND) is a field list like `fields`; the engine checks its paths.
  if (has("expand")) params.expand = fieldList("expand", args.expand);
  // MCP_SCHEMA_DERIVE (Schema SCHEMA_DERIVE): `derive` is a boolean, and only `@schema` can derive; the engine would say
  // PARAM_IGNORED for another Collection, so MCP refuses it itself (D152).
  if (has("derive")) {
    if (typeof args.derive !== "boolean") throw invalid("the argument derive must be a boolean", "MCP_ARGS_FORMATS");
    if (collection !== SCHEMA_COLLECTION) throw invalid(`the argument derive applies only to the ${SCHEMA_COLLECTION} Collection`, "MCP_SCHEMA_DERIVE");
    params.derive = args.derive;
  }
  if (hasCustom) params.custom = custom;

  if (target.suffix === "create") {
    // SUB_RESOURCES_CREATE: a Resource or an array of Resources, in ECSON.
    if (!has("resources")) throw invalid(`${name} needs the argument resources`, "MCP_TOOLS");
    if (!isObject(args.resources) && !Array.isArray(args.resources)) throw invalid("the argument resources must be a Resource or an array of Resources", "MCP_TOOLS");
    request.resources = decoded(server, args.resources, "INVALID_INPUT", "the argument resources") as OperationRequest["resources"];
  }
  if (target.suffix === "replace") {
    if (!has("resource")) throw invalid(`${name} needs the argument resource`, "MCP_TOOLS");
    if (!isObject(args.resource)) throw invalid("the argument resource must be a Resource", "MCP_TOOLS");
    request.resource = decoded(server, args.resource, "INVALID_INPUT", "the argument resource") as OperationRequest["resource"];
  }
  if (target.suffix === "clone" || target.suffix === "patch") {
    // MCP_ARGS_FORMATS: a wrong patchFormat fails even without a patch.
    const format = has("patchFormat") ? args.patchFormat : "json-patch";
    if (format !== "json-patch" && format !== "merge-patch") throw invalid('the argument patchFormat must be "json-patch" or "merge-patch"', "MCP_ARGS_FORMATS");
    if (has("patch")) request.patch = patchOf(server, args.patch, format);
  }
  if (target.suffix === "listByView") {
    if (target.view !== undefined) {
      // MCP_VIEW_TOOLS: the View is the tool's; its parameters are the arguments named after them, ECSON as `viewParams` is.
      request.view = target.view.name;
      const given: Record<string, unknown> = {};
      for (const key of viewParams) if (Object.hasOwn(args, key) && args[key] !== undefined) define(given, key, args[key]);
      if (Object.keys(given).length > 0) request.viewParams = decoded(server, given, "INVALID_INPUT", "the View parameters") as OperationRequest["viewParams"];
    } else {
      // D164 (1): `view` is a string (MCP_ARGS_FORMATS), `viewParams` an object read as ECSON (MCP_ARGS_ECSON); the engine
      // validates and converts the values (VIEW_PARAMS_VALIDATE, VIEW_PARAMS_CONVERT).
      if (!has("view")) throw invalid(`${name} needs the argument view`, "MCP_TOOLS");
      if (typeof args.view !== "string") throw invalid("the argument view must be a string", "MCP_ARGS_FORMATS");
      request.view = args.view;
      if (has("viewParams")) {
        if (!isObject(args.viewParams)) throw invalid("the argument viewParams must be an object", "MCP_ARGS_FORMATS");
        request.viewParams = decoded(server, args.viewParams, "INVALID_INPUT", "the argument viewParams") as OperationRequest["viewParams"];
      }
    }
  }
  if (has("newId")) request.newId = text("newId", args.newId);
  // MCP_SCHEMA_CLONE (Schema SCHEMA_CLONE_ID): the schema of a Collection is identified by it, so a clone needs `newId`.
  if (schema && target.suffix === "clone" && collection === SCHEMA_COLLECTION && request.newId === undefined) {
    throw invalid(`${name} on ${SCHEMA_COLLECTION} needs the argument newId`, "MCP_SCHEMA_CLONE");
  }

  if (Object.keys(params).length > 0) request.params = params;
  if (warnings.length > 0) request.warnings = warnings;
  return request;
}

/** A value as ECSON, both as a JSON tree and as text (MCP_RESULT_STRUCTURED), or in its plain JSON form (META_RES_FALLBACK). */
function serialized(server: CrudServer, value: unknown, representation: ResultMeta["representation"]): { tree: unknown; text: string } {
  if (representation === "json") {
    const text = server.codec.stringifyPlain(value);
    return { tree: JSON.parse(text), text };
  }
  return { tree: server.codec.encode(value), text: server.codec.stringify(value) };
}

/**
 * MCP_ERROR_TOOL_RESULT, MCP_STRICT_WARNINGS: the Problem Details object without `status` (the failing Warnings of
 * STRICT_WARNINGS are in its `warnings` member), in `structuredContent` and as text, with the Metadata of the
 * failed operation (MCP_ERROR_META).
 */
function failure(server: CrudServer, error: CrudError, meta: Record<string, unknown>): CallToolResult {
  const { tree, text } = problemOf(server, error);
  return { content: [{ type: "text", text }], structuredContent: tree, isError: true, _meta: meta };
}

/**
 * The Problem Details object of a CrudError without `status`, as an ECSON tree and as text (MCP_ERROR_TOOL_RESULT); also
 * the `data` of the JSON-RPC errors of `tasks/*` (S93).
 */
export function problemOf(server: CrudServer, error: CrudError): { tree: unknown; text: string } {
  try {
    return serialized(server, toProblemDetails(error), "ecson");
  } catch {
    // D104: a codec that cannot encode the Problem gives the generic INTERNAL one, plain JSON without the codec.
    const text = JSON.stringify(toProblemDetails(new CrudError("INTERNAL", INTERNAL_DETAIL)));
    return { tree: JSON.parse(text), text };
  }
}

/** The Metadata of a failed operation: annotations describe a successful Result only (D138), so none is reported. */
function failedMeta(meta: ResultMeta): Pick<ResultMeta, "specs" | "warnings" | "matchedCount" | "modifiedCount" | "upserted" | "nextCursor"> {
  const { annotations: _annotations, ...rest } = meta;
  return rest;
}

/**
 * The tool result of an operation result (MCP sections 3 and 4): the synchronous response of `tools/call` and, for an
 * operation that ran asynchronously, the `result` of its completed task, rendered by this same function (MCP_ASYNC_RESULT).
 * `traceparent` is the request's valid one (MCP_META_TRACEPARENT); without it, the Server's own (S40). Never throws: a
 * codec that cannot encode the result gives the INTERNAL tool error with the result's Metadata (D104).
 */
export function renderResult(server: CrudServer, result: OperationResult, traceparent: string | undefined): CallToolResult {
  try {
    return toResult(server, result, traceparent);
  } catch (error) {
    // The engine ran (a write may have committed): its Metadata is the truth (MCP_ERROR_META).
    const crudError = error instanceof CrudError ? error : new CrudError("INTERNAL", INTERNAL_DETAIL);
    return failure(server, crudError, resultMeta(failedMeta(result.meta), traceparent ?? ownTraceparent(result.meta.correlationId)));
  }
}

function toResult(server: CrudServer, result: OperationResult, traceparent: string | undefined): CallToolResult {
  if (!result.ok) return failure(server, result.error, resultMeta(failedMeta(result.meta), traceparent ?? ownTraceparent(result.meta.correlationId)));
  const meta = resultMeta(result.meta, traceparent ?? ownTraceparent(result.meta.correlationId));
  // MCP_RESULT_STRUCTURED: no envelope; the Resource, the list, the written list or null.
  const { tree, text } = serialized(server, result.resources, result.meta.representation);
  return { content: [{ type: "text", text }], structuredContent: tree, isError: false, _meta: meta };
}

/** What `McpToolsOptions.principal` reads: the request `_meta` and the host's `authInfo`. */
export interface McpPrincipalContext {
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly authInfo?: unknown;
}

/** What a host knows about one request beside its JSON-RPC message (D175 item 8): the validated `authInfo`, if any. */
export interface McpRequestContext {
  readonly authInfo?: unknown;
}

/**
 * Creates `callTool` for the tools `targets` names (the tools `listTools()` returns). `resolve` finds the tools that are
 * not static, those of the Views (MCP_VIEW_TOOLS): it is asked for a name no target has, and answers `undefined` for
 * a tool that does not exist; it never throws.
 */
export function createCallTool(
  server: CrudServer,
  targets: ReadonlyMap<string, ToolTarget>,
  resolve?: (name: string, principal: unknown) => Promise<ToolTarget | undefined>,
  principalOf?: (context: McpPrincipalContext) => unknown,
): (name: string, args: Record<string, unknown> | undefined, meta?: Record<string, unknown>, context?: McpRequestContext) => Promise<CallToolResult | CreateTaskResult> {
  const supportsAsync = Object.hasOwn(server.description.specs, "async");
  return async (name, args, meta, context) => {
    // D175 item 8: the Client's identity, for `authorize` and the `owner` of D169. A throw becomes the INTERNAL tool
    // error below (callTool rejects only with MCP errors, D104).
    let principal: unknown;
    let principalFailed = false;
    if (principalOf !== undefined) {
      try {
        principal = principalOf({ ...(isObject(meta) ? { meta } : {}), ...(context?.authInfo === undefined ? {} : { authInfo: context.authInfo }) });
      } catch {
        principalFailed = true;
      }
    }
    const target = typeof name === "string" ? (targets.get(name) ?? (await resolve?.(name, principal))) : undefined;
    // MCP_ERROR_PROTOCOL: an unknown tool and a malformed request are the errors MCP defines (JSON-RPC -32602).
    if (target === undefined) throw new McpProtocolError(INVALID_PARAMS, `Unknown tool: ${String(name)}`);
    if (args !== undefined && !isObject(args)) throw new McpProtocolError(INVALID_PARAMS, "the arguments of tools/call must be an object");
    if (meta !== undefined && !isObject(meta)) throw new McpProtocolError(INVALID_PARAMS, "the _meta of tools/call must be an object");
    const requestMeta = meta ?? {};
    // MCP_META_TRACEPARENT: a valid `traceparent` is echoed, also when the call fails before the engine runs (D103);
    // without one, a result of the engine carries the Server's own, with the Correlation ID it generated (S40).
    const traceparent = correlationIdOf(requestMeta.traceparent) === undefined ? undefined : (requestMeta.traceparent as string).trim();
    const warnings: Warning[] = [];
    let result: OperationResult | undefined;
    let refused: McpProtocolError | undefined;
    try {
      if (principalFailed) throw new Error("the principal function failed");
      const operationMeta = readRequestMeta(requestMeta);
      if (principal !== undefined) operationMeta.principal = principal;
      // D175 items 2 and 3 (MCP_ASYNC_TASKS, MCP_ASYNC_NEGOTIATION, S90): only on a Server with the Async extension. The
      // `async` key counts only with the Tasks capability on this request: without it `prefer` is synchronous and
      // `require` is NEGOTIATION, since the Server cannot return a task to that Client.
      let tasks = false;
      let requireRefused = false;
      if (supportsAsync) {
        const declared = asyncDeclarationOf(requestMeta);
        tasks = declaresTasks(requestMeta);
        if (tasks) {
          if (declared !== undefined) operationMeta.async = declared;
          const context: McpAsyncContext = { protocol: "mcp", tool: name, ...(traceparent === undefined ? {} : { traceparent }) };
          operationMeta.asyncContext = context;
        } else if (declared === "require") {
          requireRefused = true;
        }
      }
      const request = toOperation(server, name, target, args ?? {}, warnings);
      // MCP_ARGS_ECSON (D152, D164): the Resources, patches and View parameters were read as ECSON; the Schema extension
      // (Views needs it) reads it in `HookCtx.input`.
      if (Object.hasOwn(server.description.specs, "schema") || Object.hasOwn(server.description.specs, "views")) operationMeta.input = "ecson";
      if (Object.keys(operationMeta).length > 0) request.meta = operationMeta;
      if (requireRefused) {
        // S90, MCP_ASYNC_NEGOTIATION: `require` without the Tasks capability cannot be served, since the Server cannot
        // return a task to that Client. For an async-only operation that is the -32021 MCP Tasks defines (the Client is
        // told which capability to add), whatever the key; for any other operation the tool error NEGOTIATION. The engine
        // is never asked to execute it: `operations.support` answers which case applies (D175).
        if (server.operations?.support(request.operation, request.collection) === "async") throw (refused = missingTasksCapability());
        throw new CrudError("NEGOTIATION", `the Client requires asynchronous processing without declaring the MCP Tasks extension (${TASKS_EXTENSION_ID}) on its request, so the Server cannot return a task to it`, {
          rule: "MCP_ASYNC_NEGOTIATION",
        });
      }
      result = await server.execute(request);
      if (supportsAsync && asyncOnly(result)) {
        // MCP_ASYNC_NEGOTIATION: an async-only operation for a Client without the Tasks capability is -32021.
        if (!tasks) throw (refused = missingTasksCapability());
        // S90: with the capability and no key, MCP Tasks lets the Server create a task for any request, so an async-only
        // operation runs as one. The engine negotiates at step 1, before authorization and any I/O, so asking again
        // with `prefer` repeats nothing.
        if (operationMeta.async === undefined) {
          request.meta = { ...operationMeta, async: "prefer" };
          result = await server.execute(request);
        }
      }
      // MCP_ASYNC_CREATE_TASK: an accepted operation is a task (only for a Client with the capability: without it no
      // declaration reaches the engine).
      if (result.ok && result.accepted !== undefined) {
        return { resultType: "task", ...taskOf(result.accepted), _meta: resultMeta(result.meta, traceparent ?? ownTraceparent(result.meta.correlationId)) };
      }
      return renderResult(server, result, traceparent);
    } catch (error) {
      // MCP_ASYNC_NEGOTIATION: the JSON-RPC error MCP Tasks defines is not a tool result.
      if (refused !== undefined && error === refused) throw error;
      // D104: any other thrown value (a host `execute` wrapper, a codec that cannot encode the result) is a tool
      // execution error INTERNAL with a generic detail, never the thrown message, so `callTool` rejects only for the
      // errors of MCP_ERROR_PROTOCOL (the MCP counterpart of HTTP D99). The thrown value is not reported anywhere.
      const crudError = error instanceof CrudError ? error : new CrudError("INTERNAL", INTERNAL_DETAIL);
      if (result !== undefined) {
        // The engine ran (a write may have committed): its Metadata is the truth (MCP_ERROR_META).
        return failure(server, crudError, resultMeta(failedMeta(result.meta), traceparent ?? ownTraceparent(result.meta.correlationId)));
      }
      // The call failed before the engine ran: the Metadata a failed operation of this tool would carry
      // (MCP_ERROR_META), with the versions the Server answers without requirements, as HTTP early failures do (D103).
      const early = resultMeta(
        {
          specs: negotiateSpecs(server.description.specs),
          warnings,
          ...(WRITE_TOOLS.has(target.suffix) ? { modifiedCount: 0 } : {}), // META_MODIFIED_COUNT, WRITE_MODIFIED_COUNT
        },
        traceparent,
      );
      return failure(server, crudError, early);
    }
  };
}
