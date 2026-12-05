// Reads (D144): reads never validate (SCHEMA_NO_READ_VALIDATION); they describe the Result with annotations that
// Protocols turn into links, raw schemas and `_meta` (HTTP_SCHEMA_DESCRIBEDBY, HTTP_SCHEMA_RAW, MCP_SCHEMA_META).
import { CrudError, ID_KEY, isPlainObject, isSlug, type AfterReadInput, type HookCtx, type PrimitiveRequest, type Resource } from "@crud-api/core";
import { compile } from "@estype/core";
import { isPlaceholder, SCHEMA_COLLECTION, type SchemaEnv } from "./collection.ts";

/** The key of `HookCtx.local` that caches the registered schemas the operation read, by Collection (D138). */
const CACHE = "@crud-api/schema registered";

/**
 * The registered schema Resource of a data Collection, or null when it has none (SCHEMA_NULL), read once per operation
 * from the system storage and cached in `HookCtx.local` (D147).
 */
export async function registeredSchema(env: SchemaEnv, collection: string, ctx: HookCtx): Promise<Resource | null> {
  let cache = ctx.local.get(CACHE) as Map<string, Resource | null> | undefined;
  if (cache === undefined) {
    cache = new Map();
    ctx.local.set(CACHE, cache);
  }
  const cached = cache.get(collection);
  if (cached !== undefined) return cached;
  const request: PrimitiveRequest = { kind: "findByIds", collection: SCHEMA_COLLECTION, key: ID_KEY, ids: [collection], projection: null };
  const execCtx = { warn: () => {}, codec: ctx.codec };
  const result = await env.system.execute(env.system.prepare(request, execCtx), execCtx);
  const found = result.kind === "findByIds" ? (result.resources.find((r) => r._id === collection) ?? null) : null;
  cache.set(collection, found);
  return found;
}

/** Sets an own enumerable member, also one named `__proto__` (a Slug may be). */
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * `afterRead` (D144). On `@schema` with `compiled: true`: the annotation `compiled`, the schema compiled by ESType of
 * every returned Resource with a schema; `get` of a placeholder fails with NOT_FOUND, target `schema`
 * (SCHEMA_NOT_FOUND_TARGET). On a data Collection with a registered schema: the annotation `schema`, its Collection and
 * version (`_meta.version`, null when absent), for `get` and `list` only (D157.3).
 */
export async function readSchema(env: SchemaEnv, input: AfterReadInput, ctx: HookCtx): Promise<Resource[]> {
  const { collection, resources } = input;
  if (collection === SCHEMA_COLLECTION) {
    if (input.params.compiled !== true) return resources;
    const compiled: Record<string, unknown> = {};
    for (const resource of resources) {
      if (isPlaceholder(resource) || resource.schema === null) {
        if (input.operation === "get") {
          throw new CrudError("NOT_FOUND", `the Collection ${String(resource._id)} has no registered schema`, { rule: "SCHEMA_NOT_FOUND_TARGET", target: "schema" });
        }
        continue;
      }
      define(compiled, resource._id as string, compile(resource.schema as Parameters<typeof compile>[0]));
    }
    ctx.annotate("compiled", compiled);
    return resources;
  }
  // D157.3: only `get` and `list` describe their Resources with the schema; `listByView` returns what a View makes of
  // them (an aggregate, a projection), which the schema of the Collection does not describe (VIEW_SCHEMA).
  if (!isSlug(collection) || (input.operation !== "get" && input.operation !== "list")) return resources;
  const registered = await registeredSchema(env, collection, ctx);
  if (registered !== null) {
    const meta = registered._meta;
    const version = isPlainObject(meta) && typeof meta.version === "number" ? meta.version : null;
    ctx.annotate("schema", { collection, version });
  }
  return resources;
}
