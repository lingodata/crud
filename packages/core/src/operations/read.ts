// Read operations: `get` and `list` (Base 4.1, 4.2; design 6.7).
import { applyProjection } from "../projection.ts";
import type { PrimitiveResult } from "../provider.ts";
import type { Page, Projection, Resource, ResourceId } from "../types.ts";
import { checkStrict, execCtx, hookCtx, keepReserved, notFound, prepare, read, type OpContext } from "./context.ts";

function asFind(result: PrimitiveResult): Extract<PrimitiveResult, { kind: "find" | "findByIds" }> {
  if (result.kind !== "find" && result.kind !== "findByIds") throw new Error(`the provider answered a read with a ${result.kind} result`);
  return result;
}

/**
 * Design 6.5: the projection is pushed down when the provider declares it, and always applied again here. The reserved
 * Fields handled by enabled extensions are always read, so that hooks and Protocol mirrors see them (D116): an include
 * list gets them, an exclude list loses them.
 */
function pushdown(ctx: OpContext): Projection | null {
  const projection = ctx.caps.projection ? ctx.params.projection : null;
  const handled = [...ctx.server.extensions.handledFields];
  if (projection === null || handled.length === 0) return projection;
  const isHandled = (path: readonly string[]) => path.length > 0 && handled.includes(path[0] as string);
  if (projection.include !== null) {
    const include = [...projection.include.filter((path) => !isHandled(path)), ...handled.map((field) => [field])];
    return { include, exclude: projection.exclude.filter((path) => !isHandled(path)) };
  }
  return { include: null, exclude: projection.exclude.filter((path) => !isHandled(path)) };
}

async function finish(ctx: OpContext, resources: Resource[]): Promise<Resource[]> {
  const read = await ctx.server.extensions.afterRead({ operation: ctx.operation, collection: ctx.info.slug, resources, params: ctx.params.extension, projection: ctx.params.projection }, hookCtx(ctx));
  if (ctx.operation === "get") keepReserved(ctx, read[0]); // META_PROTOCOL_MIRROR (D116)
  const projection = ctx.params.projection;
  return projection === null ? read : read.map((resource) => applyProjection(resource, projection));
}

/** `get`: `findByIds` with one ID (SUB_ID); none found is NOT_FOUND with target `resource` (RES_MATCHING_REQUIRED). */
export async function get(ctx: OpContext, id: ResourceId): Promise<Resource> {
  const prepared = prepare(ctx, { kind: "findByIds", collection: ctx.info.slug, key: ctx.info.key, ids: [id], projection: pushdown(ctx) });
  checkStrict(ctx); // step 11: Warnings so far fail under the strict preference
  const result = asFind(await ctx.io.execute(prepared, execCtx(ctx)));
  const found = result.resources[0];
  if (found === undefined) throw notFound(id);
  const [resource] = await finish(ctx, [found]);
  checkStrict(ctx); // Warnings of the execution and of the hooks
  return resource as Resource; // RES_RESOURCES_FOUND
}

/**
 * `list`: one `find` (RES_RESOURCES_FOUND); empty results never fail (RES_NO_RESULTS). Offset pages ask for one more
 * Resource than the limit when no count is available, to know whether a next page exists; cursor pages pass the
 * provider's cursor through (PAGINATION_CURSOR). Matched Count when the provider counts (META_MATCHED_COUNT).
 */
export async function list(ctx: OpContext): Promise<Resource[]> {
  const page = ctx.params.page as Page;
  const count = ctx.caps.count;
  const providerMax = ctx.caps.pagination.maxLimit;
  const query = ctx.query ?? { filter: null };
  const request = (p: Page, withCount: boolean) => ({
    kind: "find" as const,
    collection: ctx.info.slug,
    key: ctx.info.key,
    filter: query.filter,
    ...(query.native !== undefined ? { native: query.native } : {}),
    sort: ctx.params.sort,
    projection: pushdown(ctx),
    page: p,
    count: withCount,
  });
  // One more Resource than the limit tells whether a next page exists, when no count is available and the provider
  // serves pages that large (D64).
  const probe = page.kind === "offset" && page.limit !== null && !count && (providerMax === undefined || page.limit < providerMax);
  const asked: Page = probe ? { ...page, limit: (page.limit as number) + 1 } : page;
  const prepared = prepare(ctx, request(asked, count));
  checkStrict(ctx); // step 11: Warnings so far fail under the strict preference
  const result = asFind(await ctx.io.execute(prepared, execCtx(ctx)));
  if (result.kind !== "find") throw new Error("the provider answered a find with a findByIds result");
  let resources = result.resources;
  if (count && result.matchedCount !== undefined) ctx.counters.matchedCount = result.matchedCount; // META_MATCHED_COUNT
  ctx.counters.limit = page.limit; // the page size used, for pagination links (HTTP_PAGINATION_LINKS, D97)
  if (page.kind === "offset") {
    if (page.limit === null) ctx.counters.hasNext = false;
    else {
      const limit = page.limit;
      const more = resources.length > limit;
      resources = resources.slice(0, limit);
      if (probe) ctx.counters.hasNext = more;
      else if (result.matchedCount !== undefined) ctx.counters.hasNext = page.offset + resources.length < result.matchedCount;
      else {
        const next = await read(ctx, request({ kind: "offset", offset: page.offset + limit, limit: 1 }, false));
        ctx.counters.hasNext = next.kind === "find" && next.resources.length > 0;
      }
    }
  } else {
    const next = result.nextCursor ?? null;
    ctx.counters.nextCursor = next; // PAGINATION_CURSOR: the next cursor, or null when there is no next page
    ctx.counters.hasNext = next !== null;
  }
  const out = await finish(ctx, resources);
  checkStrict(ctx); // Warnings of the execution and of the hooks
  return out;
}
