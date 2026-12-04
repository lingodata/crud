// Tool definitions of the MCP Protocol adapter (MCP section 2, design 8.2): the tools a Server exposes and the
// capability it advertises, with `callTool` (call.ts), the JSON-RPC dispatcher `handle` (jsonrpc.ts) and, with the
// Schema extension, the MCP resources (resources.ts). No SDK.
import { isSlug, negotiateSpecs } from "@crud-api/core";
import type { CrudServer } from "@crud-api/core";
import { createCallTool, INVALID_PARAMS, McpProtocolError, SCHEMA_COLLECTION } from "./call.ts";
import type { CallToolResult, ToolTarget } from "./call.ts";
import { createJsonRpcHandler } from "./jsonrpc.ts";
import type { Implementation, JsonRpcResponse } from "./jsonrpc.ts";
import { isObject } from "./meta.ts";
import { createResources, listSchemaPages, URI_PREFIX } from "./resources.ts";
import type { McpResource, ReadResourceResult, ResourceTemplate } from "./resources.ts";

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
  inputSchema: { type: "object"; properties: Record<string, JsonSchema>; required: string[] };
  annotations?: ToolAnnotations;
}

export interface McpTools {
  /**
   * What the Server advertises in `server/discover` (MCP_EXTENSION_ID): the highest version of each specification, and
   * `resources` when it supports the Schema extension (MCP_SCHEMA_RESOURCES, D152).
   */
  capabilities(): { tools: Record<string, never>; resources?: Record<string, never>; extensions: { [MCP_EXTENSION_ID]: { specs: Record<string, string> } } };
  /**
   * The tools, in a fixed order; a fresh copy on every call. Asynchronous since the Schema extension (MCP_SCHEMA_INPUT,
   * D152): the Collection tools of a Collection with a registered schema declare it, read from the engine on every call.
   */
  listTools(): Promise<Tool[]>;
  /** The MCP resource templates (`resources/templates/list`): one with the Schema extension, none without it (MCP_SCHEMA_RESOURCES). */
  listResourceTemplates(): ResourceTemplate[];
  /** The MCP resources (`resources/list`): one schema Resource per Collection with the Schema extension. Rejects with `McpProtocolError`. */
  listResources(): Promise<McpResource[]>;
  /**
   * The text of one resource (`resources/read`): the schema Resource of a Collection as plain JSON. Rejects with
   * `McpProtocolError`: -32602 for an unknown or malformed URI and for a Collection that does not exist (the last one with
   * `{ uri }` in `data`, as MCP `2026-07-28` requires).
   */
  readResource(uri: string): Promise<ReadResourceResult>;
  /**
   * Runs a tool (MCP sections 2 to 4). Failed operations, malformed arguments included, are tool results with
   * `isError: true`; it rejects with `McpProtocolError` only for an unknown tool or a malformed request
   * (MCP_ERROR_PROTOCOL).
   */
  callTool(name: string, args: Record<string, unknown> | undefined, meta?: Record<string, unknown>): Promise<CallToolResult>;
  /**
   * One parsed JSON-RPC message of MCP `2026-07-28` (a `JsonRpcRequest` when well formed): `server/discover`,
   * `tools/list` and `tools/call` (and the three `resources/*` methods with the Schema extension); JSON-RPC errors only
   * for the errors JSON-RPC and MCP define (MCP_ERROR_PROTOCOL).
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
  /** MCP_SCHEMA_DERIVE: `crud.create`, `crud.replace`, `crud.schema.create` and `crud.schema.replace` declare `derive` (D152); Collection tools do not. */
  schema: boolean;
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

function build(blueprint: Blueprint, name: string, scope: string, collection: string | null, features: Features, compiled?: JsonSchema): Tool {
  const properties = blueprint.properties(features);
  if (compiled !== undefined && collection !== null) declareResources(properties, collection, compiled);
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
 * MCP_SCHEMA_INPUT (D152): the compiled schemas of the Collections `names` have, from `list` on `@schema` with
 * `compiled: true` (`meta.annotations.compiled`, a schema per Collection with a registered one), read on every call:
 * the Server never caches them (D150). A failure of the engine, or an annotation that is not a map of schema objects,
 * gives no schema (and so does a schema that cannot be copied): `tools/list` must not fail because of the schemas, and
 * the tools stay generic.
 */
async function compiledSchemas(server: CrudServer, names: readonly string[]): Promise<Map<string, JsonSchema>> {
  const found = new Map<string, JsonSchema>();
  try {
    for (const page of await listSchemaPages(server, { compiled: true })) {
      const compiled = page.meta.annotations !== undefined && Object.hasOwn(page.meta.annotations, "compiled") ? page.meta.annotations.compiled : undefined;
      if (!isObject(compiled)) continue;
      for (const name of names) {
        if (!Object.hasOwn(compiled, name) || !isObject(compiled[name])) continue;
        try {
          // A schema that cannot be copied is skipped, so its tools stay generic instead of failing `tools/list`.
          found.set(name, structuredClone(compiled[name]) as JsonSchema);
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
 * `callTool` maps the Base, Metadata (`ifMatch`), Relationships (`expand`) and Schema (`derive`, `crud.schema.*`, D152):
 * other declared extension arguments are ignored with PARAM_IGNORED and `crud.listByView` fails with UNSUPPORTED (D103).
 * `handle` is the JSON-RPC dispatcher over the same tools (jsonrpc.ts, D105).
 */
export function createMcpTools(server: CrudServer, options: McpToolsOptions = {}): McpTools {
  const specs = server.description.specs;
  const schema = Object.hasOwn(specs, "schema");
  const features: Features = { expand: Object.hasOwn(specs, "relationships"), ifMatch: Object.hasOwn(specs, "metadata"), schema };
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
    // MCP_SCHEMA_TOOLS: `crud.schema.*` are the tools of section 2 with the Collection fixed to `@schema` (not `listByView`).
    if (schema && blueprint.suffix !== "listByView") targets.set(`crud.schema.${blueprint.suffix}`, { suffix: blueprint.suffix, collection: SCHEMA_COLLECTION, declared });
  }

  const callTool = createCallTool(server, targets);
  const resources = schema ? createResources(server) : undefined;
  const tools = {
    capabilities() {
      // The highest version of each specification the Server supports (MCP_SPEC_RANGES, META_CRUD_SPECS); MCP resources
      // are a capability of the Schema extension only (MCP_SCHEMA_RESOURCES, D152).
      return { tools: {}, ...(schema ? { resources: {} } : {}), extensions: { [MCP_EXTENSION_ID]: { specs: negotiateSpecs(specs) } } };
    },
    async listTools() {
      const all = blueprints(features, views);
      const tools = all.map((blueprint) => build(blueprint, `crud.${blueprint.suffix}`, "a Collection", null, features));
      if (schema) {
        for (const blueprint of all) {
          if (blueprint.suffix !== "listByView") tools.push(build(blueprint, `crud.schema.${blueprint.suffix}`, `the ${SCHEMA_COLLECTION} Collection`, SCHEMA_COLLECTION, features));
        }
      }
      const compiled = schema && collections.length > 0 ? await compiledSchemas(server, collections) : new Map<string, JsonSchema>();
      // MCP_SCHEMA_DERIVE: a Collection tool never declares `derive`, which only `@schema` takes (a Collection tool is never
      // `@schema`, not a Slug); `callTool` still refuses a `derive` sent to it with INVALID_INPUT.
      const collectionFeatures: Features = { ...features, schema: false };
      for (const collection of collections) {
        for (const blueprint of all) tools.push(build(blueprint, `${collection}.${blueprint.suffix}`, `the ${collection} Collection`, collection, collectionFeatures, compiled.get(collection)));
      }
      return tools;
    },
    listResourceTemplates: () => resources?.listTemplates() ?? [],
    listResources: async () => (resources === undefined ? [] : await resources.list()),
    async readResource(uri: string) {
      // Without the Schema extension the Server exposes no resource: every URI is unknown (-32602).
      if (resources === undefined) throw new McpProtocolError(INVALID_PARAMS, "Invalid params: this Server exposes no resources");
      return resources.read(uri);
    },
    callTool,
  } satisfies Omit<McpTools, "handle">;
  return { ...tools, handle: createJsonRpcHandler({ ...tools, ...(resources === undefined ? {} : { resources }) }, serverInfo) };
}
