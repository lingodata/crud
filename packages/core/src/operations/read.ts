// Read operations: `get` and `list` (Base 4.1, 4.2; design 6.7).
import { applyProjection } from "../projection.ts";
import type { PrimitiveResult } from "../provider.ts";
import type { Page, Resource, ResourceId } from "../types.ts";
import { checkStrict, execCtx, notFound, prepare, read, warnOf, type OpContext } from "./context.ts";

function asFind(result: PrimitiveResult): Extract<PrimitiveResult, { kind: "find" | "findByIds" }> {
  if (result.kind !== "find" && result.kind !== "findByIds") throw new Error(`the provider answered a read with a ${result.kind} result`);
  return result;
}

/** Design 6.5: the projection is pushed down when the provider declares it, and always applied again here. */
function pushdown(ctx: OpContext) {
  return ctx.caps.projection ? ctx.params.projection : null;
}

async function finish(ctx: OpContext, resources: Resource[]): Promise<Resource[]> {
  const read = await ctx.server.extensions.afterRead(ctx.info.slug, resources, { warn: warnOf(ctx) });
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
