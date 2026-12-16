// MCP resources of the Schema extension (MCP section 6.2, MCP_SCHEMA_RESOURCES, D152): the schema Resource of every
// Collection, listed and read through `resources/templates/list`, `resources/list` and `resources/read`. The
// engine's `list` and `get` on `@schema` are the source, so resources and tools describe the same schemas.
import { CrudError, isSlug } from "@crud-api/core";
import type { CrudServer, OperationRequest, OperationResult } from "@crud-api/core";
import { INVALID_PARAMS, McpProtocolError, SCHEMA_COLLECTION, type McpPrincipalContext, type McpRequestContext } from "./call.ts";

/** JSON-RPC `Internal error`: an engine failure `resources/*` cannot map to a better code (D105, D104). */
const INTERNAL_ERROR = -32603;

/** The MIME type of the schema Resource (MCP_SCHEMA_RESOURCES). */
const MIME_TYPE = "application/json";

/** The URI of a schema Resource is this prefix and the Slug of its Collection (MCP_SCHEMA_RESOURCES, provisional scheme). */
export const URI_PREFIX = "lingodata-crud://schema/";

/** An MCP resource template as `resources/templates/list` returns it (revision 2026-07-28). */
export interface ResourceTemplate {
  uriTemplate: string;
  name: string;
  title: string;
  description: string;
  mimeType: string;
}

/** An MCP resource as `resources/list` returns it. */
export interface McpResource {
  uri: string;
  name: string;
  title: string;
  mimeType: string;
}

/** What `resources/read` returns: the text of the resource, with its URI and MIME type. */
export interface ReadResourceResult {
  contents: { uri: string; mimeType: string; text: string }[];
}

/** The three methods of the `resources` capability, over a Server that supports the Schema extension. */
export interface ResourceLayer {
  listTemplates(): ResourceTemplate[];
  /** `meta` is the request `_meta` and `context` its `authInfo`: they give the principal of the reads (D337). */
  list(meta?: Record<string, unknown>, context?: McpRequestContext): Promise<McpResource[]>;
  read(uri: unknown, meta?: Record<string, unknown>, context?: McpRequestContext): Promise<ReadResourceResult>;
}

const uriOf = (collection: string): string => `${URI_PREFIX}${collection}`;

const failure = (): McpProtocolError => new McpProtocolError(INTERNAL_ERROR, "Internal error");

/** The Slug of the Collection a schema URI names, or null for a URI that is not `lingodata-crud://schema/{slug}`. */
function collectionOf(uri: unknown): string | null {
  if (typeof uri !== "string" || !uri.startsWith(URI_PREFIX)) return null;
  const collection = uri.slice(URI_PREFIX.length);
  return isSlug(collection) ? collection : null;
}

/** Pages `listPages` follows at most. */
const MAX_PAGES = 1000;

/**
 * `list` on `collection`, every page. Resolves the OK results, one per page, in order; rejects with the CrudError of a
 * failed page. A page with a cursor is followed by its cursor (PAGINATION_CURSOR); a page without one that reports
 * `hasNext` and the `limit` it used is followed by the next offset (offset pages, as the memory engine gives under
 * `maxLimit` or `defaultLimit`, D164). The loop stops when a page has neither, repeats a cursor it already followed,
 * or is an empty offset page; an engine that keeps reporting another page (one that ignores `offset`, or issues a
 * fresh cursor every time) is cut at `MAX_PAGES` pages with an `INTERNAL` CrudError, so it cannot hold the caller.
 */
export async function listPages(server: CrudServer, collection: string, params: NonNullable<OperationRequest["params"]> = {}, meta?: OperationRequest["meta"]): Promise<Extract<OperationResult, { ok: true }>[]> {
  const pages: Extract<OperationResult, { ok: true }>[] = [];
  const followed = new Set<string>();
  let page: { cursor: string } | { offset: number } | undefined;
  let offset = 0;
  for (;;) {
    if (pages.length === MAX_PAGES) throw new CrudError("INTERNAL", `listing ${collection} did not end after ${MAX_PAGES} pages`);
    const result = await server.execute({ operation: "list", collection, params: page === undefined ? params : { ...params, ...page }, ...(meta === undefined ? {} : { meta }) });
    if (!result.ok) throw result.error;
    pages.push(result);
    const next = result.meta.nextCursor;
    if (typeof next === "string") {
      if (followed.has(next)) return pages;
      followed.add(next);
      page = { cursor: next };
      continue;
    }
    const limit = result.meta.limit;
    const count = Array.isArray(result.resources) ? result.resources.length : 0;
    if (result.meta.hasNext !== true || typeof limit !== "number" || limit <= 0 || count === 0) return pages;
    offset += limit;
    page = { offset };
  }
}

/** `list` on `@schema`, every page (D152: the Server never caches the enumeration, D150). */
export const listSchemaPages = (server: CrudServer, params: NonNullable<OperationRequest["params"]> = {}, meta?: OperationRequest["meta"]): ReturnType<typeof listPages> =>
  listPages(server, SCHEMA_COLLECTION, params, meta);

/**
 * Creates the `resources/*` methods over `server` (MCP_SCHEMA_RESOURCES). `principalOf` is the `principal` option of
 * the tools (D175 item 8): the reads on `@schema` carry the Client's identity, so the host's `authorize` sees who reads
 * the schemas, as for `tools/call` and `tasks/*` (D337). A throw of `principalOf` is the JSON-RPC internal error.
 */
export function createResources(server: CrudServer, principalOf?: (context: McpPrincipalContext) => unknown): ResourceLayer {
  const metaOf = (meta: Record<string, unknown> | undefined, context: McpRequestContext | undefined): OperationRequest["meta"] => {
    if (principalOf === undefined) return undefined;
    let principal: unknown;
    try {
      principal = principalOf({ ...(meta === undefined ? {} : { meta }), ...(context?.authInfo === undefined ? {} : { authInfo: context.authInfo }) });
    } catch {
      throw failure(); // D105: the host's failure is an internal error, never its message
    }
    return principal === undefined ? undefined : { principal };
  };
  return {
    listTemplates() {
      return [
        {
          uriTemplate: `${URI_PREFIX}{collection}`,
          name: "schema",
          title: "Schema of a Collection",
          description: "The schema Resource of a Collection (_id, validation, schema and _meta); `schema` is null when the Collection has no registered schema.",
          mimeType: MIME_TYPE,
        },
      ];
    },

    async list(meta, context) {
      const engineMeta = metaOf(meta, context);
      try {
        const resources: McpResource[] = [];
        for (const page of await listSchemaPages(server, {}, engineMeta)) {
          for (const resource of Array.isArray(page.resources) ? page.resources : []) {
            if (typeof resource._id !== "string") continue;
            resources.push({ uri: uriOf(resource._id), name: resource._id, title: `Schema of ${resource._id}`, mimeType: MIME_TYPE });
          }
        }
        return resources;
      } catch {
        // D104, D105: an engine failure is never reported beyond a generic JSON-RPC error.
        throw failure();
      }
    },

    async read(uri, meta, context) {
      // An unknown or malformed URI is -32602 (MCP_SCHEMA_RESOURCES); the engine is not asked.
      const collection = collectionOf(uri);
      if (collection === null) throw new McpProtocolError(INVALID_PARAMS, `Invalid params: ${typeof uri === "string" ? uri : "the uri"} is not a schema resource (${URI_PREFIX}{collection})`);
      const engineMeta = metaOf(meta, context);
      let result: OperationResult;
      try {
        result = await server.execute({ operation: "get", collection: SCHEMA_COLLECTION, id: collection, ...(engineMeta === undefined ? {} : { meta: engineMeta }) });
      } catch {
        throw failure();
      }
      if (!result.ok) {
        const { error } = result;
        // A Collection that does not exist is a resource that does not exist; the placeholder of a Collection without a
        // schema is a Resource (SCHEMA_NULL) and reads fine. MCP `2026-07-28` (server/resources, "Error Handling") MUST
        // answer -32602 with the URI in `data` (the -32002 of earlier revisions is only accepted by clients; D152 names
        // -32002, which this revision no longer allows a Server to send).
        if (error.code === "NOT_FOUND") throw new McpProtocolError(INVALID_PARAMS, "Resource not found", { uri });
        if (error.code === "INVALID_INPUT") throw new McpProtocolError(INVALID_PARAMS, `Invalid params: ${String(uri)} is not a schema resource`);
        throw new McpProtocolError(INTERNAL_ERROR, "Internal error", { code: error.code });
      }
      try {
        // The schema Resource as plain JSON text (MCP_SCHEMA_RESOURCES, MIME application/json).
        return { contents: [{ uri: uri as string, mimeType: MIME_TYPE, text: server.codec.stringifyPlain(result.resources) }] };
      } catch {
        throw failure();
      }
    },
  };
}
