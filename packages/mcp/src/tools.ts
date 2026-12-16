// Tool definitions of the MCP Protocol adapter (MCP section 2, design 8.2): the tools a Server exposes and the
// capability it advertises, with `callTool` (call.ts), the JSON-RPC dispatcher `handle` (jsonrpc.ts) and, with the
// Schema extension, the MCP resources (resources.ts). No SDK.
import { isSlug, negotiateSpecs } from "@crud-api/core";
import type { CrudServer, OperationRequest, Resource } from "@crud-api/core";
import { createCallTool, INVALID_PARAMS, McpProtocolError, SCHEMA_COLLECTION, VIEWS_SUFFIX } from "./call.ts";
import type { CallToolResult, CreateTaskResult, McpPrincipalContext, McpRequestContext, ToolTarget } from "./call.ts";
import { createJsonRpcHandler, METHOD_NOT_FOUND } from "./jsonrpc.ts";
import type { Implementation, JsonRpcResponse } from "./jsonrpc.ts";
import { isObject, TASKS_EXTENSION_ID } from "./meta.ts";
import { createResources, listPages, listSchemaPages, URI_PREFIX } from "./resources.ts";
import type { McpResource, ReadResourceResult, ResourceTemplate } from "./resources.ts";
import { createTasks } from "./tasks.ts";
import { withoutUserText } from "./user-text.ts";
import type { GetTaskResult } from "./tasks.ts";

/** MCP revision this adapter targets (MCP_VERSION). */
export const MCP_VERSION = "2026-07-28";

/** MCP extension identifier of the CRUD API specifications (MCP_EXTENSION_ID). */
export const MCP_EXTENSION_ID = "dev.lingodata/crud";

export interface McpToolsOptions {
  /** Collections that also get tools of their own, `orders.get` to `orders.delete` (MCP_COLLECTION_TOOLS). */
  collectionTools?: readonly string[];
  /**
   * Collections whose Views also get a tool each, `orders.by-year` for the View `by-year` of `orders` (MCP_VIEW_TOOLS, D164):
   * Slugs that are not `crud`; ignored by a Server without the Views extension. The View tools are read from the engine on
   * every `listTools()`.
   */
  viewTools?: readonly string[];
  /**
   * Name and version of the server software, sent as `io.modelcontextprotocol/serverInfo` in the `_meta` of every
   * result of `handle` (MCP `2026-07-28` per-response protocol fields, SHOULD). Omitted when not configured (D105).
   */
  serverInfo?: Implementation;
  /**
   * The Client's identity for one request (D175 item 8, as D163 for HTTP), from its `_meta` and the `authInfo` the host
   * or the SDK binding passes (`McpRequestContext`). It goes to `OperationRequest.meta.principal` of a tool call (and
   * of the View lookup that resolves a View tool) and to `server.operations.get(id, { principal })` of `tasks/*`, so
   * the host's `authorize` and the `owner` of `@crud-api/async` (D169) can tell MCP Clients apart (MCP Tasks: "Servers
   * MUST perform authentication and authorization checks on each task-related request"). Undefined: no principal.
   * A throw is the `INTERNAL` tool error of a call, or `-32603` for `tasks/*`.
   */
  principal?: (context: McpPrincipalContext) => unknown;
  /**
   * MCP_TOOLS_USER_TEXT (D327): whether `tools/list` carries the text Clients wrote into Views and schemas: the
   * description of a View in the description of its tool, and the annotations (`title`, `description`, `examples`,
   * `default`, `$comment`, keywords of other vocabularies) of the `params` of a View and of a Collection's compiled
   * schema. `"omit"` (the default) keeps only the keywords that identify, apply or constrain, since the tool list reaches
   * every model that uses the Server; `"include"` declares them as written, for deployments where whoever writes Views
   * and schemas is trusted.
   */
  userText?: "omit" | "include";
}

/** The part of JSON Schema 2020-12 the tools use. */
export interface JsonSchema {
  type?: string;
  description?: string;
  enum?: string[];
  items?: JsonSchema;
  anyOf?: JsonSchema[];
  /** Any other keyword: the compiled schema of a Collection tool's Resources is declared as it is (MCP_SCHEMA_INPUT). */
  [keyword: string]: unknown;
}

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
}

/** An MCP tool as `tools/list` returns it (revision 2026-07-28). */
export interface Tool {
  name: string;
  title: string;
  description: string;
  /** Never carries `additionalProperties: false` (MCP_ARGS_CUSTOM). */
  /** `$defs` only on the tool of a View whose `params` declare them (MCP_VIEW_TOOLS): the `#/$defs/...` references of its parameters keep resolving. */
  inputSchema: { type: "object"; properties: Record<string, JsonSchema>; required: string[]; $defs?: Record<string, JsonSchema> };
  annotations?: ToolAnnotations;
}

export interface McpTools {
  /**
   * What the Server advertises in `server/discover` (MCP_EXTENSION_ID): the highest version of each specification, and
   * `resources` when it supports the Schema extension (MCP_SCHEMA_RESOURCES, D152).
   */
  capabilities(): {
    tools: Record<string, never>;
    resources?: Record<string, never>;
    /** MCP Tasks (`io.modelcontextprotocol/tasks`) only with the Asynchronous operations extension (D175 item 1). */
    extensions: { [MCP_EXTENSION_ID]: { specs: Record<string, string> }; [TASKS_EXTENSION_ID]?: Record<string, never> };
  };
  /**
   * The tools, in a fixed order; a fresh copy on every call. Asynchronous since the Schema extension (MCP_SCHEMA_INPUT,
   * D152): the Collection tools of a Collection with a registered schema declare it, read from the engine on every call.
   */
  listTools(): Promise<Tool[]>;
  /** The MCP resource templates (`resources/templates/list`): one with the Schema extension, none without it (MCP_SCHEMA_RESOURCES). */
  listResourceTemplates(): ResourceTemplate[];
  /**
   * The MCP resources (`resources/list`): one schema Resource per Collection with the Schema extension. Rejects with
   * `McpProtocolError`. `meta` (the request `_meta`) and `context` give the principal of the reads, as for `callTool` (D337).
   */
  listResources(meta?: Record<string, unknown>, context?: McpRequestContext): Promise<McpResource[]>;
  /**
   * The text of one resource (`resources/read`): the schema Resource of a Collection as plain JSON. Rejects with
   * `McpProtocolError`: -32602 for an unknown or malformed URI and for a Collection that does not exist (the last one with
   * `{ uri }` in `data`, as MCP `2026-07-28` requires).
   */
  readResource(uri: string, meta?: Record<string, unknown>, context?: McpRequestContext): Promise<ReadResourceResult>;
  /**
   * Runs a tool (MCP sections 2 to 4). Failed operations, malformed arguments included, are tool results with
   * `isError: true`; it rejects with `McpProtocolError` only for an unknown tool or a malformed request
   * (MCP_ERROR_PROTOCOL).
   */
  callTool(name: string, args: Record<string, unknown> | undefined, meta?: Record<string, unknown>, context?: McpRequestContext): Promise<CallToolResult | CreateTaskResult>;
  /**
   * MCP Tasks `tasks/get` (D175 item 5) for the request `_meta` (its per-request client capabilities must declare MCP
   * Tasks). Rejects with `McpProtocolError`: -32601 without the Async extension, -32021 without the capability, -32602
   * for a `taskId` that is not a string or names no retrievable state (the CRUD Problem Details in `data`, S93).
   */
  getTask(taskId: unknown, meta: Record<string, unknown>, context?: McpRequestContext): Promise<GetTaskResult>;
  /** MCP Tasks `tasks/cancel`: checked as `getTask`, acknowledged with `{}`, no effect (D175 item 6, S94). */
  cancelTask(taskId: unknown, meta: Record<string, unknown>, context?: McpRequestContext): Promise<Record<string, never>>;
  /** MCP Tasks `tasks/update`: checked as `getTask`, acknowledged with `{}`, no effect (D175 item 6, S94). */
  updateTask(taskId: unknown, meta: Record<string, unknown>, context?: McpRequestContext): Promise<Record<string, never>>;
  /**
   * One parsed JSON-RPC message of MCP `2026-07-28` (a `JsonRpcRequest` when well formed): `server/discover`,
   * `tools/list` and `tools/call` (and the three `resources/*` methods with the Schema extension, the three `tasks/*`
   * methods of MCP Tasks with the Async extension, D175); JSON-RPC errors only
   * for the errors JSON-RPC and MCP define (MCP_ERROR_PROTOCOL).
   * Resolves `null` for a notification, which gets no response; never rejects (D105). `context` carries the host's
   * `authInfo` to `principal` (D175 item 8).
   */
  handle(message: unknown, context?: McpRequestContext): Promise<JsonRpcResponse | null>;
}

// Argument schemas (MCP_ARGS_FORMATS). `query` is an UnQuery filter: a JSON object, or a string in SQL syntax.
// Every schema is built by a function, so each `listTools()` call returns objects that share nothing.
const fieldList = (description: string): JsonSchema => ({ description, anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] });
const resourceOrList = (description: string): JsonSchema => ({ description, anyOf: [{ type: "object" }, { type: "array", items: { type: "object" } }] });

type Properties = Record<string, JsonSchema>;

const COLLECTION: JsonSchema = { type: "string", description: "Name of the Collection." };
/** MCP_VIEWS_COLLECTION: with Views, `<collection>/@views` is also a Collection name, that of the Views of `<collection>`. */
const COLLECTION_WITH_VIEWS: JsonSchema = { type: "string", description: "Name of the Collection; `<collection>/@views` names the Views of a Collection." };
/** MCP_VIEWS_TOOLS: the `collection` of `crud.views.*` is the Collection the Views belong to. */
const VIEWS_COLLECTION: JsonSchema = { type: "string", description: `Name of the Collection whose Views the tool reads or writes (it runs on \`<collection>${VIEWS_SUFFIX}\`).` };
const ID: JsonSchema = { type: "string", description: "ID of the Resource." };
const query = (): JsonSchema => ({ description: "Search Query: an UnQuery filter as a JSON object, or a string in UnQuery SQL syntax.", anyOf: [{ type: "object" }, { type: "string" }] });
const patch = (description: string): JsonSchema => ({ description, anyOf: [{ type: "array", items: { type: "object" } }, { type: "object" }] });

// Arguments shared by the read tools, in the order of the MCP_TOOLS table.
function listProperties(expand: boolean): Properties {
  return {
    query: query(),
    fields: fieldList("Fields to return: a comma separated string or an array of field paths."),
    sort: fieldList("Sort keys: a comma separated string or an array of field paths, `-` before a path for descending order."),
    page: { type: "integer", description: "Page number." },
    limit: { type: "integer", description: "Page size." },
    offset: { type: "integer", description: "Number of Resources to skip." },
    cursor: { type: "string", description: "Cursor of the page to read, from the previous result." },
    ...(expand ? { expand: fieldList("Reference fields to expand: a comma separated string or an array of field paths.") } : {}),
  };
}

const FIELDS = (): JsonSchema => fieldList("Fields to return: a comma separated string or an array of field paths.");
const patchFormat = (): JsonSchema => ({ type: "string", enum: ["json-patch", "merge-patch"], description: "Patch syntax, `json-patch` by default." });
const EXPECT_MATCH: JsonSchema = { type: "integer", description: "Number of Resources the Search Query must match; the operation fails without writing when it differs." };
const IF_MATCH: JsonSchema = { type: "string", description: "Expected `_meta.hash` of the Resource; the operation fails without writing when it differs." };

interface Features {
  expand: boolean;
  ifMatch: boolean;
  /** MCP_SCHEMA_DERIVE: `crud.create`, `crud.replace`, `crud.schema.create` and `crud.schema.replace` declare `derive` (D152); Collection tools do not. */
  schema: boolean;
  /** The Server's Custom Parameters: arguments of every tool (MCP_ARGS_CUSTOM), so no View parameter may take their names (S77). */
  custom: ReadonlySet<string>;
  /** MCP_TOOLS_USER_TEXT (D327): the text Clients wrote in Views and schemas goes into the tool list. */
  userText: boolean;
}

const DERIVE: JsonSchema = { type: "boolean", description: "Derive the schema from the data source instead of sending one (the Collection must be @schema)." };

/** A tool definition; `scope` reads "a Collection" for the generic tools and `the "orders" Collection` for the others. */
interface Blueprint {
  /** Operation suffix of the tool name: `crud.<suffix>` or `<collection>.<suffix>`. */
  suffix: string;
  title: string;
  description(scope: string): string;
  properties(features: Features): Properties;
  required: string[];
  annotations?: ToolAnnotations;
}

function blueprints(features: Features, views: boolean): Blueprint[] {
  const list: Blueprint[] = [
    {
      suffix: "get",
      title: "Get a Resource",
      description: (scope) => `Reads one Resource by ID from ${scope}.`,
      properties: ({ expand }) => ({ id: { ...ID }, fields: FIELDS(), ...(expand ? { expand: fieldList("Reference fields to expand: a comma separated string or an array of field paths.") } : {}) }),
      required: ["id"],
      annotations: { readOnlyHint: true },
    },
    {
      suffix: "list",
      title: "List Resources",
      description: (scope) => `Lists the Resources of ${scope} that match a Search Query, sorted and paginated.`,
      properties: ({ expand }) => listProperties(expand),
      required: [],
      annotations: { readOnlyHint: true },
    },
  ];
  if (views) {
    list.push({
      suffix: "listByView",
      title: "List Resources through a View",
      description: (scope) => `Lists the Resources of ${scope} through a saved View, with the View's parameters.`,
      properties: ({ expand }) => ({
        view: { type: "string", description: "Name of the View." },
        viewParams: { type: "object", description: "Parameters of the View." },
        ...listProperties(expand),
      }),
      required: ["view"],
      annotations: { readOnlyHint: true },
    });
  }
  list.push(
    {
      suffix: "create",
      title: "Create Resources",
      description: (scope) => `Creates one Resource or an array of Resources in ${scope}.`,
      properties: ({ schema }) => ({ resources: resourceOrList("A Resource or an array of Resources, in ECSON."), fields: FIELDS(), ...(schema ? { derive: { ...DERIVE } } : {}) }),
      required: ["resources"],
    },
    {
      suffix: "clone",
      title: "Clone a Resource",
      description: (scope) => `Creates a new Resource in ${scope} from a copy of an existing one, optionally patched.`,
      properties: () => ({
        id: { ...ID, description: "ID of the Resource to copy." },
        patch: patch("Patch applied to the copy: a JSON Patch array or a JSON Merge Patch object."),
        patchFormat: patchFormat(),
        newId: { type: "string", description: "ID of the new Resource; generated when omitted." },
      }),
      required: ["id"],
    },
    {
      suffix: "patch",
      title: "Patch Resources",
      description: (scope) => `Patches the Resource with the given ID, or every Resource matching a Search Query, in ${scope}; send \`id\` or \`query\`, not both.`,
      properties: ({ ifMatch }) => ({
        id: { ...ID },
        query: query(),
        patch: patch("A JSON Patch array or a JSON Merge Patch object, in ECSON."),
        patchFormat: patchFormat(),
        expectMatch: { ...EXPECT_MATCH },
        ...(ifMatch ? { ifMatch: { ...IF_MATCH } } : {}),
        fields: FIELDS(),
      }),
      required: ["patch"],
    },
    {
      suffix: "replace",
      title: "Replace Resources",
      description: (scope) => `Replaces the Resource with the given ID, or every Resource matching a Search Query, in ${scope}; send \`id\` or \`query\`, not both.`,
      properties: ({ ifMatch, schema }) => ({
        id: { ...ID },
        query: query(),
        resource: { type: "object", description: "The new Resource, in ECSON." },
        expectMatch: { ...EXPECT_MATCH },
        denyUpsert: { type: "boolean", description: "Fail instead of creating the Resource when the ID does not exist." },
        ...(ifMatch ? { ifMatch: { ...IF_MATCH } } : {}),
        fields: FIELDS(),
        ...(schema ? { derive: { ...DERIVE } } : {}),
      }),
      required: ["resource"],
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    {
      suffix: "delete",
      title: "Delete Resources",
      description: (scope) => `Deletes the Resource with the given ID, or every Resource matching a Search Query, from ${scope}; send \`id\` or \`query\`, not both.`,
      properties: ({ ifMatch }) => ({
        id: { ...ID },
        query: query(),
        expectMatch: { ...EXPECT_MATCH },
        ...(ifMatch ? { ifMatch: { ...IF_MATCH } } : {}),
      }),
      required: [],
      annotations: { destructiveHint: true, idempotentHint: true },
    },
  );
  return list;
}

/**
 * MCP_SCHEMA_INPUT (D152): the compiled schema of a Collection is the `resource` argument of `replace` and, as the
 * Resource or an array of them, `resources` of `create`. Every use is a copy, so tools share nothing. The Resource may
 * be written in the plain JSON or the ECSON form, both of which the compiled schema accepts (ESType section 2).
 *
 * The schema becomes a subschema of the tool's `inputSchema`, so its own `#` references (`#/$defs/...`) must keep
 * resolving against it: a schema without an `$id` gets `lingodata-crud://schema/<collection>`, the URI of its MCP
 * resource, which starts a new schema resource (JSON Schema 2020-12, section 8.2.1); one that has an `$id` keeps it.
 * An `$id` may name only one schema of a document, so the array form refers to the first copy with `$ref` instead of
 * embedding a second one.
 */
function declareResources(properties: Properties, collection: string, compiled: JsonSchema): void {
  const embedded = structuredClone(compiled);
  if (typeof embedded.$id !== "string") embedded.$id = `${URI_PREFIX}${collection}`;
  // The generic description of the argument stays: next to the compiled schema for `resource` (unless the schema has
  // its own), on the `anyOf` wrapper for `resources`.
  const resource = properties.resource?.description;
  const resources = properties.resources?.description;
  if ("resource" in properties) properties.resource = { ...(resource === undefined ? {} : { description: resource }), ...structuredClone(embedded) };
  if ("resources" in properties) properties.resources = { ...(resources === undefined ? {} : { description: resources }), anyOf: [structuredClone(embedded), { type: "array", items: { $ref: embedded.$id } }] };
}

interface BuildOptions {
  /** MCP_SCHEMA_INPUT: the compiled schema of the Collection of a Collection tool. */
  compiled?: JsonSchema;
  /** The `collection` argument of a generic tool (default: `COLLECTION`). */
  collectionArgument?: JsonSchema;
  /** Replaces the title of the tool (`crud.views.*`). */
  title?: string;
}

function build(blueprint: Blueprint, name: string, scope: string, collection: string | null, features: Features, options: BuildOptions = {}): Tool {
  const properties = blueprint.properties(features);
  if (options.compiled !== undefined && collection !== null) declareResources(properties, collection, options.compiled);
  const tool: Tool = {
    name,
    title: options.title ?? (collection === null ? blueprint.title : `${blueprint.title} of ${collection}`),
    description: blueprint.description(scope),
    inputSchema: {
      type: "object",
      properties: collection === null ? { collection: { ...(options.collectionArgument ?? COLLECTION) }, ...properties } : properties,
      required: collection === null ? ["collection", ...blueprint.required] : [...blueprint.required],
    },
  };
  if (blueprint.annotations !== undefined) tool.annotations = { ...blueprint.annotations };
  return tool;
}

/** MCP `2026-07-28` (server/tools, "Tool Names"): tool names SHOULD be 1 to 128 characters long (D102). */
const TOOL_NAME_MAX = 128;

/**
 * MCP_COLLECTION_TOOLS: the Collection name becomes the prefix of a tool name, so it must be a Slug that is not `crud`,
 * short enough that its longest tool name (`<collection>.<longest suffix>`) stays within the MCP limit.
 */
function checkCollectionTools(collections: readonly string[], suffixes: readonly string[]): string[] {
  const unique: string[] = [];
  const longest = Math.max(...suffixes.map((suffix) => suffix.length));
  for (const collection of collections) {
    if (typeof collection !== "string" || !isSlug(collection) || collection === "crud") {
      throw new Error(`collectionTools: "${String(collection)}" cannot name tools (a Slug that is not "crud" is needed)`);
    }
    if (collection.length + 1 + longest > TOOL_NAME_MAX) {
      throw new Error(`collectionTools: "${collection}" is too long: its tool names would exceed ${TOOL_NAME_MAX} characters`);
    }
    if (!unique.includes(collection)) unique.push(collection);
  }
  return unique;
}

/** `userText` is `"omit"` (the default) or `"include"` (MCP_TOOLS_USER_TEXT, D327); true when the text is included. */
function checkUserText(userText: unknown): boolean {
  if (userText === undefined || userText === "omit") return false;
  if (userText === "include") return true;
  throw new TypeError('userText must be "omit" or "include"');
}

/** `serverInfo` must be an MCP `Implementation`: `name` and `version` strings (D105). */
function checkServerInfo(info: unknown): Implementation | undefined {
  if (info === undefined) return undefined;
  if (typeof info !== "object" || info === null || typeof (info as Implementation).name !== "string" || typeof (info as Implementation).version !== "string") {
    throw new Error("serverInfo must be { name, version } with string members");
  }
  return { name: (info as Implementation).name, version: (info as Implementation).version };
}

/** `viewTools` must be an array of Slugs that are not `crud` and leave room for a View name (D164, MCP_VIEW_TOOLS). */
function checkViewTools(collections: unknown): string[] {
  if (collections === undefined) return [];
  if (!Array.isArray(collections)) throw new TypeError("viewTools must be an array of Collection names");
  const unique: string[] = [];
  for (const collection of collections as unknown[]) {
    if (typeof collection !== "string" || !isSlug(collection) || collection === "crud") {
      throw new TypeError(`viewTools: "${String(collection)}" cannot name tools (a Slug that is not "crud" is needed)`);
    }
    // A View name is a Slug of at least one character.
    if (collection.length + 2 > TOOL_NAME_MAX) throw new TypeError(`viewTools: "${collection}" is too long: its tool names would exceed ${TOOL_NAME_MAX} characters`);
    if (!unique.includes(collection)) unique.push(collection);
  }
  return unique;
}

/**
 * MCP_VIEW_TOOLS (S77): the names an argument of a View tool cannot take, those `callTool` maps itself: the arguments of
 * `crud.list` and the extension arguments `ifMatch` and `derive`, whether or not this Server declares them, so the tool
 * of a View never depends on which extensions are present.
 */
const RESERVED_ARGUMENTS: ReadonlySet<string> = new Set([...Object.keys(listProperties(true)), "ifMatch", "derive"]);

/** A tool of a View (MCP_VIEW_TOOLS) with the target `callTool` runs it as. */
interface ViewTool {
  tool: Tool;
  target: ToolTarget;
}

/**
 * MCP_VIEW_TOOLS (D164): the tool of the View `name` of `collection`, from its Resource and its compiled `params`
 * (`meta.annotations.compiledViews[name]`, D156), or null when the View gets none: a name that is also the suffix of a
 * tool of section 2 (`orders.list` stays the Collection's own), a tool name beyond the MCP limit, a parameter named like
 * an argument `callTool` maps itself or like a Server Custom Parameter (MCP_ARGS_CUSTOM), or a compiled schema that is
 * not an object that can be copied (S77).
 */
function viewToolOf(collection: string, name: string, view: Resource, entry: unknown, features: Features, suffixes: readonly string[]): ViewTool | null {
  const toolName = `${collection}.${name}`;
  if (!isSlug(name) || suffixes.includes(name) || toolName.length > TOOL_NAME_MAX || !isObject(entry)) return null;
  let properties: Record<string, JsonSchema> = {};
  let required: string[] = [];
  let defs: Record<string, JsonSchema> | undefined;
  if (Object.hasOwn(entry, "params") && entry.params !== undefined) {
    if (!isObject(entry.params)) return null;
    let params: Record<string, unknown>;
    try {
      params = structuredClone(entry.params);
    } catch {
      return null;
    }
    if (params.properties !== undefined) {
      if (!isObject(params.properties)) return null;
      for (const [parameter, schema] of Object.entries(params.properties)) {
        if (RESERVED_ARGUMENTS.has(parameter) || features.custom.has(parameter) || !isObject(schema)) return null;
        properties[parameter] = (features.userText ? schema : withoutUserText(schema)) as JsonSchema;
      }
    }
    if (Array.isArray(params.required)) required = params.required.filter((parameter): parameter is string => typeof parameter === "string" && Object.hasOwn(properties, parameter));
    // The `#/$defs/...` references of the parameters were relative to `params`; at the root of the tool's schema they resolve alike.
    if (isObject(params.$defs)) defs = (features.userText ? params.$defs : (withoutUserText({ $defs: params.$defs }) as { $defs: unknown }).$defs) as Record<string, JsonSchema>;
  }
  const names = Object.keys(properties);
  properties = { ...properties, ...listProperties(features.expand) };
  const description = `Lists the Resources of the ${collection} Collection through the View ${name}.${features.userText && typeof view.description === "string" && view.description !== "" ? ` ${view.description}` : ""}`;
  const tool: Tool = {
    name: toolName,
    title: `View ${name} of ${collection}`,
    description,
    // Never an `outputSchema`: the `schema` of a View is a hint the Server does not validate (Views VIEW_SCHEMA), and MCP
    // requires the result to conform to the `outputSchema` of a tool.
    inputSchema: { type: "object", properties, required, ...(defs === undefined ? {} : { $defs: defs }) },
    annotations: { readOnlyHint: true },
  };
  return { tool, target: { suffix: "listByView", collection, declared: new Set(Object.keys(properties)), view: { name, params: names } } };
}

/** The entry of a View in the `compiledViews` annotation of a result, or undefined when it has none. */
function compiledViewOf(annotations: unknown, name: string): unknown {
  if (!isObject(annotations) || !Object.hasOwn(annotations, "compiledViews")) return undefined;
  const compiled = annotations.compiledViews;
  return isObject(compiled) && Object.hasOwn(compiled, name) ? compiled[name] : undefined;
}

/**
 * MCP_VIEW_TOOLS (D164): the tools of the Views of `collections`, from `list` on `<collection>/@views` with
 * `compiledViews: true`, every page, on each call (the Server never caches them, as D150). A Collection whose Views cannot
 * be read (an engine failure on any page) gives no tool: `tools/list` must not fail because of the Views, and the other
 * tools stay.
 */
async function viewToolsOf(server: CrudServer, collections: readonly string[], features: Features, suffixes: readonly string[]): Promise<Tool[]> {
  const tools: Tool[] = [];
  for (const collection of collections) {
    const found: Tool[] = [];
    try {
      for (const page of await listPages(server, `${collection}${VIEWS_SUFFIX}`, { compiledViews: true })) {
        for (const view of Array.isArray(page.resources) ? page.resources : []) {
          if (typeof view._id !== "string" || found.some((tool) => tool.name === `${collection}.${view._id}`)) continue;
          const built = viewToolOf(collection, view._id, view, compiledViewOf(page.meta.annotations, view._id), features, suffixes);
          if (built !== null) found.push(built.tool);
        }
      }
    } catch {
      continue;
    }
    tools.push(...found);
  }
  return tools;
}

/**
 * MCP_VIEW_TOOLS (D164): the target of a call to `<collection>.<view>`, read with one `get` of the View with
 * `compiledViews: true`; `undefined` (so an unknown tool, -32602) for a name that is no tool of a View, a View that does not
 * exist or has no tool, and a View that cannot be read.
 */
async function resolveViewTool(server: CrudServer, collections: readonly string[], name: string, features: Features, suffixes: readonly string[], principal: unknown): Promise<ToolTarget | undefined> {
  const dot = name.indexOf(".");
  if (dot <= 0) return undefined;
  const collection = name.slice(0, dot);
  const view = name.slice(dot + 1);
  if (!collections.includes(collection) || !isSlug(view) || suffixes.includes(view)) return undefined;
  try {
    const request: OperationRequest = { operation: "get", collection: `${collection}${VIEWS_SUFFIX}`, id: view, params: { compiledViews: true } };
    if (principal !== undefined) request.meta = { principal }; // D175 item 8: the caller's identity, for `authorize`
    const result = await server.execute(request);
    if (!result.ok) return undefined;
    const resource = Array.isArray(result.resources) ? result.resources[0] : result.resources;
    if (!isObject(resource) || resource._id !== view) return undefined;
    return viewToolOf(collection, view, resource as Resource, compiledViewOf(result.meta.annotations, view), features, suffixes)?.target;
  } catch {
    return undefined;
  }
}

/**
 * MCP_SCHEMA_INPUT (D152): the compiled schemas of the Collections `names` have, from `list` on `@schema` with
 * `compiled: true` (`meta.annotations.compiled`, a schema per Collection with a registered one), read on every call:
 * the Server never caches them (D150). A failure of the engine, or an annotation that is not a map of schema objects,
 * gives no schema (and so does a schema that cannot be copied): `tools/list` must not fail because of the schemas, and
 * the tools stay generic.
 */
async function compiledSchemas(server: CrudServer, names: readonly string[], userText: boolean): Promise<Map<string, JsonSchema>> {
  const found = new Map<string, JsonSchema>();
  try {
    for (const page of await listSchemaPages(server, { compiled: true })) {
      const compiled = page.meta.annotations !== undefined && Object.hasOwn(page.meta.annotations, "compiled") ? page.meta.annotations.compiled : undefined;
      if (!isObject(compiled)) continue;
      for (const name of names) {
        if (!Object.hasOwn(compiled, name) || !isObject(compiled[name])) continue;
        try {
          // A schema that cannot be copied is skipped, so its tools stay generic instead of failing `tools/list`.
          found.set(name, (userText ? structuredClone(compiled[name]) : withoutUserText(structuredClone(compiled[name]))) as JsonSchema);
        } catch {
          continue;
        }
      }
    }
  } catch {
    return new Map();
  }
  return found;
}

/**
 * Creates the tool layer for a Server. Arguments that belong to an extension (`expand`, `ifMatch`, `derive`,
 * `view`, `viewParams`, `crud.listByView`, `crud.schema.*`) are declared only when the Server supports that extension's specification:
 * a Base Server declares none (MCP_TOOLS, D102).
 *
 * `callTool` maps the Base, Metadata (`ifMatch`), Relationships (`expand`), Schema (`derive`, `crud.schema.*`, D152) and
 * Views (`crud.listByView`, `crud.views.*`, the tool of each View, D164): other declared extension arguments are ignored
 * with PARAM_IGNORED (D103).
 * `handle` is the JSON-RPC dispatcher over the same tools (jsonrpc.ts, D105).
 */
export function createMcpTools(server: CrudServer, options: McpToolsOptions = {}): McpTools {
  const specs = server.description.specs;
  const schema = Object.hasOwn(specs, "schema");
  const features: Features = { expand: Object.hasOwn(specs, "relationships"), ifMatch: Object.hasOwn(specs, "metadata"), schema, custom: new Set(server.description.customParams), userText: checkUserText(options.userText) };
  const views = Object.hasOwn(specs, "views");
  const all = blueprints(features, views);
  const suffixes = all.map((blueprint) => blueprint.suffix);
  const collections = checkCollectionTools(options.collectionTools ?? [], suffixes);
  // D164: validated by every Server; without the Views extension there is nothing to list, so no Collection is used.
  const viewCollections = checkViewTools(options.viewTools);
  const viewToolCollections = views ? viewCollections : [];
  const serverInfo = checkServerInfo(options.serverInfo);
  if (options.principal !== undefined && typeof options.principal !== "function") throw new TypeError("principal must be a function");
  const principalOf = options.principal;
  // The tools `callTool` knows: exactly those `listTools()` returns (MCP_ERROR_PROTOCOL: any other is unknown).
  const targets = new Map<string, ToolTarget>();
  for (const blueprint of all) {
    const declared = new Set(Object.keys(blueprint.properties(features)));
    targets.set(`crud.${blueprint.suffix}`, { suffix: blueprint.suffix, collection: null, declared: new Set(["collection", ...declared]) });
    for (const collection of collections) targets.set(`${collection}.${blueprint.suffix}`, { suffix: blueprint.suffix, collection, declared });
    // MCP_SCHEMA_TOOLS: `crud.schema.*` are the tools of section 2 with the Collection fixed to `@schema` (not `listByView`).
    if (schema && blueprint.suffix !== "listByView") targets.set(`crud.schema.${blueprint.suffix}`, { suffix: blueprint.suffix, collection: SCHEMA_COLLECTION, declared });
  }
  // MCP_VIEWS_TOOLS: `crud.views.*` are the tools of section 2 with the Collection of the Views as their `collection`
  // argument, executed on `<collection>/@views`; `derive` belongs to `@schema` only, so they do not declare it.
  const viewsFeatures: Features = { ...features, schema: false };
  if (views) {
    for (const blueprint of all) {
      if (blueprint.suffix === "listByView") continue;
      const declared = new Set(["collection", ...Object.keys(blueprint.properties(viewsFeatures))]);
      targets.set(`crud.views.${blueprint.suffix}`, { suffix: blueprint.suffix, collection: null, declared, views: true });
    }
  }

  // D175: the MCP Tasks methods, only on a Server with the Async extension (its execution hook gives `operations`).
  const tasks = Object.hasOwn(specs, "async") && server.operations !== null ? createTasks(server, principalOf) : undefined;
  const noTasks = (): Promise<never> => Promise.reject(new McpProtocolError(METHOD_NOT_FOUND, "Method not found"));
  const callTool = createCallTool(server, targets, viewToolCollections.length === 0 ? undefined : (name, principal) => resolveViewTool(server, viewToolCollections, name, features, suffixes, principal), principalOf);
  const resources = schema ? createResources(server, principalOf) : undefined;
  const tools = {
    capabilities() {
      // The highest version of each specification the Server supports (MCP_SPEC_RANGES, META_CRUD_SPECS); MCP resources
      // are a capability of the Schema extension only (MCP_SCHEMA_RESOURCES, D152).
      return {
        tools: {},
        ...(schema ? { resources: {} } : {}),
        extensions: { [MCP_EXTENSION_ID]: { specs: negotiateSpecs(specs) }, ...(tasks === undefined ? {} : { [TASKS_EXTENSION_ID]: {} }) },
      };
    },
    async listTools() {
      const all = blueprints(features, views);
      const tools = all.map((blueprint) => build(blueprint, `crud.${blueprint.suffix}`, "a Collection", null, features, views ? { collectionArgument: COLLECTION_WITH_VIEWS } : {}));
      if (schema) {
        for (const blueprint of all) {
          if (blueprint.suffix !== "listByView") tools.push(build(blueprint, `crud.schema.${blueprint.suffix}`, `the ${SCHEMA_COLLECTION} Collection`, SCHEMA_COLLECTION, features));
        }
      }
      if (views) {
        for (const blueprint of all) {
          if (blueprint.suffix === "listByView") continue;
          tools.push(build(blueprint, `crud.views.${blueprint.suffix}`, "the Views of a Collection", null, viewsFeatures, { collectionArgument: VIEWS_COLLECTION, title: `${blueprint.title} of Views` }));
        }
      }
      const compiled = schema && collections.length > 0 ? await compiledSchemas(server, collections, features.userText) : new Map<string, JsonSchema>();
      // MCP_SCHEMA_DERIVE: a Collection tool never declares `derive`, which only `@schema` takes (a Collection tool is never
      // `@schema`, not a Slug); `callTool` still refuses a `derive` sent to it with INVALID_INPUT.
      const collectionFeatures: Features = { ...features, schema: false };
      for (const collection of collections) {
        for (const blueprint of all) tools.push(build(blueprint, `${collection}.${blueprint.suffix}`, `the ${collection} Collection`, collection, collectionFeatures, { compiled: compiled.get(collection) }));
      }
      // MCP_VIEW_TOOLS: after every other tool, so the static order does not depend on the Views.
      tools.push(...(await viewToolsOf(server, viewToolCollections, features, suffixes)));
      return tools;
    },
    listResourceTemplates: () => resources?.listTemplates() ?? [],
    listResources: async (meta?: Record<string, unknown>, context?: McpRequestContext) => (resources === undefined ? [] : await resources.list(meta, context)),
    async readResource(uri: string, meta?: Record<string, unknown>, context?: McpRequestContext) {
      // Without the Schema extension the Server exposes no resource: every URI is unknown (-32602).
      if (resources === undefined) throw new McpProtocolError(INVALID_PARAMS, "Invalid params: this Server exposes no resources");
      return resources.read(uri, meta, context);
    },
    callTool,
    getTask: (taskId: unknown, meta: Record<string, unknown>, context?: McpRequestContext) => tasks?.get(taskId, meta, context) ?? noTasks(),
    cancelTask: (taskId: unknown, meta: Record<string, unknown>, context?: McpRequestContext) => tasks?.cancel(taskId, meta, context) ?? noTasks(),
    updateTask: (taskId: unknown, meta: Record<string, unknown>, context?: McpRequestContext) => tasks?.update(taskId, meta, context) ?? noTasks(),
  } satisfies Omit<McpTools, "handle">;
  return {
    ...tools,
    handle: createJsonRpcHandler({ ...tools, ...(resources === undefined ? {} : { resources }), ...(tasks === undefined ? {} : { tasks }) }, serverInfo),
  };
}
