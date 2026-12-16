// D287 (ruling 2 of 2026-12-14): `find` and `findByIds`. A query runs natively as asked or fails UNSUPPORTED,
// statically from the request and the catalog: the filter through `@unquery/notion` (until it lands, every filter is
// refused), the sort only where Notion's order equals the spec's for the property type (P17), the page by reading
// Notion's own pages in order (an offset cursor, D196, skips what precedes the page), the Matched Count by paging
// through every match. Nothing is evaluated or sorted in memory. A query whose result reaches Notion's cap (10,000)
// fails UNSUPPORTED instead of answering with part of it.

import { CrudError, type ExecCtx, type PrimitiveRequest, type PrimitiveResult, type ProviderCapabilities, type Resource, type ResourceId, type SortKey } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import type { Catalog, Property } from "./catalog.ts";
import { NotionClient, type Listing } from "./client.ts";
import { translateFilter } from "./filter.ts";
import { canonicalPageId, parseId } from "./ids.ts";
import type { RelationCache } from "./relations.ts";
import { locatePage, pageToResource, readQuery } from "./write.ts";
import type { PageObject } from "./values.ts";

export type FindRequest = Extract<PrimitiveRequest, { kind: "find" }>;

// ---------------------------------------------------------------------------------------------------------------
// Cursors (PAGINATION_CURSOR, D196: opaque to the Client): the base64url next offset, as `@crud-api/memory`.

export function encodeCursor(offset: number): string {
  return btoa(`o${offset}`).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeCursor(cursor: string): number {
  const invalid = (): never => {
    throw new CrudError("INVALID_INPUT", "the cursor is not valid", { rule: "PAGINATION_CURSOR" });
  };
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return invalid();
  let text: string;
  try {
    text = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    return invalid();
  }
  const match = /^o(0|[1-9][0-9]*)$/.exec(text);
  const offset = match === null ? Number.NaN : Number(match[1]);
  return Number.isSafeInteger(offset) ? offset : invalid();
}

/** The page asked (offset, limit) after memory's checks: RangeError for a caller error, UNSUPPORTED for an undeclared kind. */
export function pageOf(request: FindRequest, capabilities: ProviderCapabilities): { offset: number; limit: number | null } {
  const page = request.page;
  const maxLimit = capabilities.pagination.maxLimit;
  if (page.limit !== null && !(Number.isSafeInteger(page.limit) && page.limit >= 0)) throw new RangeError("page.limit must be null or a non-negative integer");
  if (maxLimit !== undefined && (page.limit === null || page.limit > maxLimit)) throw new RangeError(`page.limit must be at most ${maxLimit} (capabilities.pagination.maxLimit)`);
  if (page.kind === "offset") {
    if (!(Number.isSafeInteger(page.offset) && page.offset >= 0)) throw new RangeError("page.offset must be a non-negative integer");
    if (page.offset > 0 && !capabilities.pagination.offset) throw new CrudError("UNSUPPORTED", "offset pages are not supported", { rule: "PAGINATION_OFFSET" });
    return { offset: page.offset, limit: page.limit };
  }
  if (!capabilities.pagination.cursor) throw new CrudError("UNSUPPORTED", "cursor pages are not supported", { rule: "PAGINATION_CURSOR" });
  return { offset: page.cursor === null ? 0 : decodeCursor(page.cursor), limit: page.limit };
}

// ---------------------------------------------------------------------------------------------------------------
// Sorting (D287, P17): native where Notion's order is the spec's

/** A Notion sort object. */
export type NotionSort = { readonly property: string; readonly direction: "ascending" | "descending" } | { readonly timestamp: "created_time" | "last_edited_time"; readonly direction: "ascending" | "descending" };

const refuse = (key: SortKey, why: string): never => {
  throw new CrudError("UNSUPPORTED", `cannot sort by ${key.path.map(String).join(".")} ${key.direction} in Notion: ${why} (D287)`, { rule: "SORTING_TYPES" });
};

/**
 * D287: the Notion sort of one key, or UNSUPPORTED. Native: a number descending (empties last, which is `nullsLowest`
 * descending), a checkbox both ways (never empty, `false` first), `_meta.events.created.timestamp` and
 * `_meta.events.updated.timestamp` both ways (Notion's own times, never empty). Everything else differs from the
 * spec's order: text and select (a collation, the option order), dates (date-only and datetime values mixed), a number
 * ascending (empties last, the spec puts them first), `_id` (numeric, the spec orders strings).
 */
export function nativeSort(key: SortKey, catalog: Catalog): NotionSort {
  const direction = key.direction === "asc" ? "ascending" : "descending";
  const [first, ...rest] = key.path;
  if (first === "_meta" && rest.length === 3 && rest[0] === "events" && rest[2] === "timestamp" && (rest[1] === "created" || rest[1] === "updated")) {
    const native = rest[1] === "created" ? catalog.native.created_time : catalog.native.last_edited_time;
    if (native === undefined) return refuse(key, "the data source has no column for that time (D288)");
    return { timestamp: rest[1] === "created" ? "created_time" : "last_edited_time", direction };
  }
  if (typeof first !== "string" || rest.length > 0) return refuse(key, "only a top-level Field sorts natively");
  if (first === "_id") return refuse(key, "Notion orders its IDs numerically, the spec orders them as strings");
  const property: Property | undefined = catalog.byName.get(first);
  if (property === undefined || property.role !== "field") return refuse(key, "no Field property of that name");
  switch (property.type) {
    case "number":
      if (direction === "ascending") return refuse(key, "Notion puts empty numbers last ascending, the spec puts null first (SORTING_NULLS)");
      return { property: property.id, direction };
    case "checkbox":
      return { property: property.id, direction };
    default:
      return refuse(key, `Notion's order of ${property.type} values is not the spec's (${property.type === "date" ? "date-only and datetime values mix" : "a collation or the option order"})`);
  }
}

/**
 * D287: the Notion sorts of a request: every key native, then the ID column ascending as the tie-breaker (a total order,
 * stable pages); without keys, the ID column when there is one. D301: the core ends every `list` with `_id` ascending
 * (SORTING_DEFAULT, a SHOULD); that last key is the ID column ascending itself, Notion's numeric order of its IDs.
 */
export function sortsOf(keys: readonly SortKey[], catalog: Catalog, capabilities: ProviderCapabilities): NotionSort[] {
  const last = keys.at(-1);
  if (last !== undefined && last.direction === "asc" && last.path.length === 1 && last.path[0] === "_id") keys = keys.slice(0, -1);
  if (keys.length > 0 && !capabilities.sort.fields) throw new CrudError("UNSUPPORTED", "sorting is not supported", { rule: "PARAM_SORTING" });
  const sorts = keys.map((key) => nativeSort(key, catalog));
  if (catalog.uniqueId !== undefined) sorts.push({ property: catalog.uniqueId.id, direction: "ascending" });
  return sorts;
}

// ---------------------------------------------------------------------------------------------------------------
// prepare: pure

/** A prepared `find`: the Notion query body and the page, nothing read yet. */
export interface FindPlan {
  readonly request: FindRequest;
  readonly offset: number;
  readonly limit: number | null;
  readonly count: boolean;
  /** D302: the filter matches no Resource; nothing is read. */
  readonly empty: boolean;
  readonly body: { readonly filter?: Record<string, unknown>; readonly sorts: NotionSort[] };
}

/** The `find` of a request on the catalog snapshot (D287, D302). Pure. */
export function prepareFind(request: FindRequest, catalog: Catalog, capabilities: ProviderCapabilities, codec: Codec, implementation?: string): FindPlan {
  if (request.native !== undefined) throw new CrudError("UNSUPPORTED", `the Search Query format ${request.native.format} is not supported`, { rule: "SEARCH_QUERY_FORMATS" });
  if (request.view !== undefined) throw new CrudError("UNSUPPORTED", `the view query format ${request.view.format} is not supported`, { rule: "VIEW_QUERY_FORMAT" });
  let filter: Record<string, unknown> | undefined;
  let empty = false;
  if (request.filter !== null) {
    // D289: a system database holds documents of a fixed shape; it is never filtered here.
    if (catalog.system) throw new CrudError("UNSUPPORTED", `${catalog.slug}: filters on a system Collection are not supported by this provider (D289)`, { rule: "PROVIDER_EXACT_OR_FAIL" });
    const translated = translateFilter(request.filter, { catalog, codec, operators: capabilities.operators, collation: request.collation, ...(implementation === undefined ? {} : { implementation }) });
    if (translated.kind === "none") empty = true;
    else if (translated.kind === "filter") filter = translated.filter;
  }
  const { offset, limit } = pageOf(request, capabilities);
  const sorts = sortsOf(request.sort, catalog, capabilities);
  return Object.freeze({ request, offset, limit, count: request.count && capabilities.count, empty, body: Object.freeze({ ...(filter === undefined ? {} : { filter }), sorts }) });
}

// ---------------------------------------------------------------------------------------------------------------
// execute

export interface FindDeps {
  readonly client: NotionClient;
  readonly codec: Codec;
  readonly signal?: AbortSignal;
  /** D306: the operation's translations of related page IDs. */
  readonly relations?: RelationCache;
}

/** D287: Notion's cap: a query whose result it cut off never answers with part of it. */
function checkComplete(page: Listing<unknown>, slug: string): void {
  if (page.request_status?.type === "incomplete") {
    throw new CrudError("UNSUPPORTED", `the query on ${slug} matched more than Notion returns for one query (10,000 results): narrow the Search Query (D287)`, { rule: "PROVIDER_EXACT_OR_FAIL" });
  }
}

/** The empty result of a `find` (a system database not created yet). */
export function emptyFindResult(plan: FindPlan): PrimitiveResult {
  const result: { kind: "find"; resources: Resource[]; matchedCount?: number; nextCursor?: string | null } = { kind: "find", resources: [] };
  if (plan.count) result.matchedCount = 0;
  if (plan.request.page.kind === "cursor") result.nextCursor = null;
  return result;
}

/** D287: reads Notion's pages in order, skips `offset` results, keeps `limit` (one more tells whether a next page exists), counts the rest when asked. */
export async function executeFind(catalog: Catalog, plan: FindPlan, ctx: ExecCtx, deps: FindDeps): Promise<PrimitiveResult> {
  if (plan.empty) return emptyFindResult(plan);
  const resources: Resource[] = [];
  let seen = 0;
  let hasMore = false;
  const wanted = plan.limit === null ? Number.POSITIVE_INFINITY : plan.limit;
  const query = deps.client.listing<PageObject>("POST", `/data_sources/${catalog.dataSourceId}/query${readQuery(catalog)}`, { ...plan.body, page_size: 100 }, (page) => checkComplete(page, catalog.slug), deps.signal);
  for await (const page of query) {
    ctx.signal?.throwIfAborted();
    const index = seen++;
    if (index < plan.offset) continue;
    if (resources.length < wanted) {
      resources.push(await pageToResource(page, catalog, deps));
      continue;
    }
    hasMore = true;
    if (!plan.count) break; // the page is full and a next page exists: nothing more to learn
  }
  const result: { kind: "find"; resources: Resource[]; matchedCount?: number; nextCursor?: string | null } = { kind: "find", resources };
  if (plan.count) result.matchedCount = seen;
  if (plan.request.page.kind === "cursor") result.nextCursor = hasMore ? encodeCursor(plan.offset + resources.length) : null;
  return result;
}

/** The canonical IDs of a lookup, once each, in request order, with what each names; IDs no stored Resource can have are left out. */
export function lookupIds(ids: readonly ResourceId[], catalog: Catalog): ResourceId[] {
  const seen = new Set<ResourceId>();
  for (const id of ids) {
    const canonical = catalog.system ? id : catalog.uniqueId === undefined ? canonicalPageId(id) : parseId(id, catalog) === undefined ? undefined : id;
    if (canonical !== undefined) seen.add(canonical);
  }
  return [...seen];
}

/**
 * D284: the Resources of `ids` that exist, in the order of `ids`: by `unique_id` numbers in queries of at most 100
 * conditions each (an `or` of `equals`), by page ID one fetch each, system documents one query each.
 */
export async function executeFindByIds(catalog: Catalog, ids: readonly ResourceId[], deps: FindDeps): Promise<Resource[]> {
  if (ids.length === 0) return [];
  const found = new Map<ResourceId, PageObject>();
  if (catalog.uniqueId !== undefined && !catalog.system) {
    const property = catalog.uniqueId.id;
    const numbers = ids.map((id) => parseId(id, catalog)).flatMap((parsed) => (parsed !== undefined && "number" in parsed ? [parsed.number] : []));
    for (let at = 0; at < numbers.length; at += 100) {
      const batch = numbers.slice(at, at + 100);
      const conditions = batch.map((number) => ({ property, unique_id: { equals: number } }));
      const filter = conditions.length === 1 ? conditions[0] : { or: conditions };
      for await (const page of deps.client.listing<PageObject>("POST", `/data_sources/${catalog.dataSourceId}/query${readQuery(catalog)}`, { filter, page_size: 100 }, undefined, deps.signal)) {
        const id = ids.find((candidate) => {
          const parsed = parseId(candidate, catalog);
          return parsed !== undefined && "number" in parsed && Object.values(page.properties ?? {}).some((value) => value.id === property && (value.unique_id as { number?: number } | undefined)?.number === parsed.number);
        });
        if (id !== undefined) found.set(id, page);
      }
    }
  } else {
    for (const id of ids) {
      const page = await locatePage(deps.client, catalog, id, deps.signal);
      if (page !== undefined) found.set(id, page);
    }
  }
  const resources: Resource[] = [];
  for (const id of ids) {
    const page = found.get(id);
    if (page !== undefined) resources.push(await pageToResource(page, catalog, deps));
  }
  return resources;
}
