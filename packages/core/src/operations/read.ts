// Read operations: `get` and `list` (Base 4.1, 4.2; design 6.7), and the extension list operations such as
// `listByView` (D155).
import { and, type Filter } from "@unquery/core";
import { CrudError } from "../errors.ts";
import { applyProjection, intersectProjections } from "../projection.ts";
import type { PrimitiveRequest, PrimitiveResult } from "../provider.ts";
import { assertOperators, parseSearchQuery } from "../query.ts";
import { sortKeys } from "../sorting.ts";
import type { Page, Projection, Resource, ResourceId, SortKey } from "../types.ts";
import { checkStrict, execCtx, hookCtx, keepReserved, notFound, prepare, read, searchQueryOptions, type OpContext } from "./context.ts";

function asFind(result: PrimitiveResult): Extract<PrimitiveResult, { kind: "find" | "findByIds" }> {
  if (result.kind !== "find" && result.kind !== "findByIds") throw new Error(`the provider answered a read with a ${result.kind} result`);
  return result;
}

/**
 * Design 6.5: the projection is pushed down when the provider declares it, and always applied again here. The reserved
 * Fields handled by enabled extensions are always read, so that hooks and Protocol mirrors see them (D116): an include
 * list gets them, an exclude list loses them.
 */
function pushdown(ctx: OpContext, wanted: Projection | null): Projection | null {
  const projection = ctx.caps.projection ? wanted : null;
  const handled = [...ctx.server.extensions.handledFields];
  if (projection === null || handled.length === 0) return projection;
  const isHandled = (path: readonly string[]) => path.length > 0 && handled.includes(path[0] as string);
  if (projection.include !== null) {
    const include = [...projection.include.filter((path) => !isHandled(path)), ...handled.map((field) => [field])];
    return { include, exclude: projection.exclude.filter((path) => !isHandled(path)) };
  }
  return { include: null, exclude: projection.exclude.filter((path) => !isHandled(path)) };
}

async function finish(ctx: OpContext, resources: Resource[], projection: Projection | null): Promise<Resource[]> {
  const read = await ctx.server.extensions.afterRead({ operation: ctx.operation, collection: ctx.info.slug, resources, params: ctx.params.extension, projection }, hookCtx(ctx));
  if (ctx.operation === "get") keepReserved(ctx, read[0]); // META_PROTOCOL_MIRROR (D116)
  return projection === null ? read : read.map((resource) => applyProjection(resource, projection));
}

/** `get`: `findByIds` with one ID (SUB_ID); none found is NOT_FOUND with target `resource` (RES_MATCHING_REQUIRED). */
export async function get(ctx: OpContext, id: ResourceId): Promise<Resource> {
  const prepared = prepare(ctx, { kind: "findByIds", collection: ctx.info.slug, key: ctx.info.key, ids: [id], projection: pushdown(ctx, ctx.params.projection) });
  checkStrict(ctx); // step 11: Warnings so far fail under the strict preference
  const result = asFind(await ctx.io.execute(prepared, execCtx(ctx)));
  const found = result.resources[0];
  if (found === undefined) throw notFound(id);
  const [resource] = await finish(ctx, [found], ctx.params.projection);
  checkStrict(ctx); // Warnings of the execution and of the hooks
  return resource as Resource; // RES_RESOURCES_FOUND
}

/** What one `find` of `list` asks, besides the page: the Client's, or combined with the plan of a list operation. */
interface Shape {
  readonly filter: Filter | null;
  readonly native?: Extract<PrimitiveRequest, { kind: "find" }>["native"];
  readonly view?: Extract<PrimitiveRequest, { kind: "find" }>["view"];
  readonly sort: readonly SortKey[];
  readonly projection: Projection | null;
}

const comboUnsupported = (what: string): CrudError =>
  new CrudError("UNSUPPORTED", `${what} cannot be combined with this View`, { rule: "VIEW_COMBO_UNSUPPORTED" });

/**
 * D155: the plan of an extension list operation combined with the Client's Search Query and Parameters. The Projection
 * is the intersection (VIEW_COMBO_FIELDS). Without `native`: the filters are and-ed, top-level conjunctions flattened,
 * and the whole is checked again (VIEW_COMBO_QUERY); the Client's sort keys come after the plan's (VIEW_COMBO_SORT).
 * With `native`, the provider applies the Client's filter and sort keys to the items of the native query only as its
 * `nativeCombination` declares; with no sort key at all, the native order is kept (`sort: []`).
 */
function shape(ctx: OpContext): Shape {
  const query = ctx.query ?? { filter: null };
  const plan = ctx.plan;
  if (plan === undefined) {
    return { filter: query.filter, ...(query.native !== undefined ? { native: query.native } : {}), sort: ctx.params.sort, projection: ctx.params.projection };
  }
  // A native Search Query cannot be combined exactly with the plan (D87, principle 5).
  if (query.native !== undefined) throw comboUnsupported(`a Search Query in ${query.native.format}`);
  const projection = intersectProjections(plan.projection, ctx.params.projection);
  const client = ctx.params.sortItems;
  const key = ctx.info.key;
  if (plan.native === undefined) {
    // SORTING_NULLS for the View's own keys: a provider that cannot sort by Fields cannot apply them.
    if (plan.sort.length > 0 && (!ctx.caps.sort.fields || !ctx.caps.sort.nullsLowest)) {
      throw new CrudError("UNSUPPORTED", "this Collection cannot be sorted by the Fields of the View", { rule: "VIEW_SORT_FIELDS" });
    }
    const parts = [plan.filter, query.filter].filter((f): f is Filter => f !== null).flatMap((f) => (f.type === "and" ? f.filters : [f]));
    let filter: Filter | null = null;
    if (parts.length > 0) {
      filter = parseSearchQuery({ filter: parts.length === 1 ? (parts[0] as Filter) : and(parts) }, searchQueryOptions(ctx));
      assertOperators(filter, ctx.caps.operators); // UnQuery OPS_UNSUPPORTED_FAIL
    }
    return { filter, sort: sortKeys([...plan.sort, ...client], key), projection };
  }
  // VIEW_QUERY_FORMAT: the extension renders only in a format the provider declares; anything else never reaches it.
  if (!ctx.caps.queryFormats.includes(plan.native.format)) {
    throw new CrudError("NEGOTIATION", `the query format ${plan.native.format} is not supported`, { rule: "VIEW_QUERY_FORMAT" });
  }
  const combination = ctx.caps.nativeCombination;
  if (query.filter !== null && combination?.filter !== true) throw comboUnsupported("a Search Query");
  let sort: SortKey[] = [];
  if (client.length > 0 || plan.sort.length > 0) {
    if (combination?.sort !== true) {
      if (client.length > 0) throw comboUnsupported("a Sorting Parameter");
      // S75: the View's own sort keys over a native query the provider cannot sort.
      throw new CrudError("UNSUPPORTED", "the provider cannot sort the items of this native View", { rule: "VIEW_SORT_FIELDS" });
    }
    sort = sortKeys([...plan.sort, ...client], key);
  }
  return { filter: query.filter, view: plan.native, sort, projection };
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
  const { projection, ...target } = shape(ctx); // D155
  const pushed = pushdown(ctx, projection);
  const request = (p: Page, withCount: boolean): PrimitiveRequest => ({ kind: "find", collection: ctx.info.slug, key: ctx.info.key, ...target, projection: pushed, page: p, count: withCount });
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
  const out = await finish(ctx, resources, projection);
  checkStrict(ctx); // Warnings of the execution and of the hooks
  return out;
}
