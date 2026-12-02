// Tool definitions of the MCP Protocol adapter (MCP section 2, design 8.2): the tools a Server exposes and the
// capability it advertises, with `callTool` (call.ts) and the JSON-RPC dispatcher `handle` (jsonrpc.ts). No SDK.
import { isSlug, negotiateSpecs } from "@crud-api/core";
import type { CrudServer } from "@crud-api/core";
import { createCallTool } from "./call.ts";
import type { CallToolResult, ToolTarget } from "./call.ts";
import { createJsonRpcHandler } from "./jsonrpc.ts";
import type { Implementation, JsonRpcResponse } from "./jsonrpc.ts";

/** MCP revision this adapter targets (MCP_VERSION). */
export const MCP_VERSION = "2026-07-28";

/** MCP extension identifier of the CRUD API specifications (MCP_EXTENSION_ID). */
export const MCP_EXTENSION_ID = "dev.lingodata/crud";

export interface McpToolsOptions {
  /** Collections that also get tools of their own, `orders.get` to `orders.delete` (MCP_COLLECTION_TOOLS). */
  collectionTools?: readonly string[];
  /**
   * Name and version of the server software, sent as `io.modelcontextprotocol/serverInfo` in the `_meta` of every
   * result of `handle` (MCP `2026-07-28` per-response protocol fields, SHOULD). Omitted when not configured (D105).
   */
  serverInfo?: Implementation;
}

/** The part of JSON Schema 2020-12 the tools use. */
export interface JsonSchema {
  type?: string;
  description?: string;
  enum?: string[];
  items?: JsonSchema;
  anyOf?: JsonSchema[];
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
  inputSchema: { type: "object"; properties: Record<string, JsonSchema>; required: string[] };
  annotations?: ToolAnnotations;
}

export interface McpTools {
  /** What the Server advertises in `server/discover` (MCP_EXTENSION_ID): the highest version of each specification. */
  capabilities(): { tools: Record<string, never>; extensions: { [MCP_EXTENSION_ID]: { specs: Record<string, string> } } };
  /** The tools, in a fixed order; a fresh copy on every call. */
  listTools(): Tool[];
  /**
   * Runs a tool (MCP sections 2 to 4). Failed operations, malformed arguments included, are tool results with
   * `isError: true`; it rejects with `McpProtocolError` only for an unknown tool or a malformed request
   * (MCP_ERROR_PROTOCOL).
   */
  callTool(name: string, args: Record<string, unknown> | undefined, meta?: Record<string, unknown>): Promise<CallToolResult>;
  /**
   * One parsed JSON-RPC message of MCP `2026-07-28` (a `JsonRpcRequest` when well formed): `server/discover`,
   * `tools/list` and `tools/call`; JSON-RPC errors only for the errors JSON-RPC and MCP define (MCP_ERROR_PROTOCOL).
   * Resolves `null` for a notification, which gets no response; never rejects (D105).
   */
  handle(message: unknown): Promise<JsonRpcResponse | null>;
}

// Argument schemas (MCP_ARGS_FORMATS). `query` is an UnQuery filter: a JSON object, or a string in SQL syntax.
// Every schema is built by a function, so each `listTools()` call returns objects that share nothing.
const fieldList = (description: string): JsonSchema => ({ description, anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] });
const resourceOrList = (description: string): JsonSchema => ({ description, anyOf: [{ type: "object" }, { type: "array", items: { type: "object" } }] });

type Properties = Record<string, JsonSchema>;

const COLLECTION: JsonSchema = { type: "string", description: "Name of the Collection." };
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
}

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
      properties: () => ({ resources: resourceOrList("A Resource or an array of Resources, in ECSON."), fields: FIELDS() }),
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
      properties: ({ ifMatch }) => ({
        id: { ...ID },
        query: query(),
        resource: { type: "object", description: "The new Resource, in ECSON." },
        expectMatch: { ...EXPECT_MATCH },
        denyUpsert: { type: "boolean", description: "Fail instead of creating the Resource when the ID does not exist." },
        ...(ifMatch ? { ifMatch: { ...IF_MATCH } } : {}),
        fields: FIELDS(),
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

function build(blueprint: Blueprint, name: string, scope: string, collection: string | null, features: Features): Tool {
  const properties = blueprint.properties(features);
  const tool: Tool = {
    name,
    title: collection === null ? blueprint.title : `${blueprint.title} of ${collection}`,
    description: blueprint.description(scope),
    inputSchema: {
      type: "object",
      properties: collection === null ? { collection: { ...COLLECTION }, ...properties } : properties,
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

/** `serverInfo` must be an MCP `Implementation`: `name` and `version` strings (D105). */
function checkServerInfo(info: unknown): Implementation | undefined {
  if (info === undefined) return undefined;
  if (typeof info !== "object" || info === null || typeof (info as Implementation).name !== "string" || typeof (info as Implementation).version !== "string") {
    throw new Error("serverInfo must be { name, version } with string members");
  }
  return { name: (info as Implementation).name, version: (info as Implementation).version };
}

/**
 * Creates the tool layer for a Server. Arguments that belong to an extension (`expand`, `ifMatch`, `view`,
 * `viewParams`, `crud.listByView`) are declared only when the Server supports that extension's specification:
 * a Base Server declares none (MCP_TOOLS, D102).
 *
 * `callTool` maps the Base only: declared extension arguments are ignored with PARAM_IGNORED and `crud.listByView`
 * fails with UNSUPPORTED (D103). `handle` is the JSON-RPC dispatcher over the same tools (jsonrpc.ts, D105).
 */
export function createMcpTools(server: CrudServer, options: McpToolsOptions = {}): McpTools {
  const specs = server.description.specs;
  const features: Features = { expand: Object.hasOwn(specs, "relationships"), ifMatch: Object.hasOwn(specs, "metadata") };
  const views = Object.hasOwn(specs, "views");
  const all = blueprints(features, views);
  const collections = checkCollectionTools(options.collectionTools ?? [], all.map((blueprint) => blueprint.suffix));
  const serverInfo = checkServerInfo(options.serverInfo);
  // The tools `callTool` knows: exactly those `listTools()` returns (MCP_ERROR_PROTOCOL: any other is unknown).
  const targets = new Map<string, ToolTarget>();
  for (const blueprint of all) {
    const declared = new Set(Object.keys(blueprint.properties(features)));
    targets.set(`crud.${blueprint.suffix}`, { suffix: blueprint.suffix, collection: null, declared: new Set(["collection", ...declared]) });
    for (const collection of collections) targets.set(`${collection}.${blueprint.suffix}`, { suffix: blueprint.suffix, collection, declared });
  }

  const callTool = createCallTool(server, targets);
  const tools = {
    capabilities() {
      // The highest version of each specification the Server supports (MCP_SPEC_RANGES, META_CRUD_SPECS).
      return { tools: {}, extensions: { [MCP_EXTENSION_ID]: { specs: negotiateSpecs(specs) } } };
    },
    listTools() {
      const all = blueprints(features, views);
      const tools = all.map((blueprint) => build(blueprint, `crud.${blueprint.suffix}`, "a Collection", null, features));
      for (const collection of collections) {
        for (const blueprint of all) tools.push(build(blueprint, `${collection}.${blueprint.suffix}`, `the ${collection} Collection`, collection, features));
      }
      return tools;
    },
    callTool,
  } satisfies Omit<McpTools, "handle">;
  return { ...tools, handle: createJsonRpcHandler(tools, serverInfo) };
}
