// `find` (design 6.3, D238, D239) and `findByIds` (D236, D231): the matched rows (the filter of `filter.ts`), sorted
// exactly (`sort.ts`), paginated (offset pages and memory's opaque cursors), with the Matched Count
// (META_MATCHED_COUNT) and projection push-down: a read selects only the columns the Projection keeps, the key columns
// always, so a column of a type outside D230 is never read when projected out (D229); selected, its values fail
// UNSUPPORTED when read (`decode.ts`), as any stored value without a host value does, while its NULLs read as `null`
// (D231), which is exact.

import {
  applyProjection,
  compareResources,
  CrudError,
  idOf,
  sortArrayPathWarning,
  type ExecCtx,
  type KeySpec,
  type PrimitiveRequest,
  type PrimitiveResult,
  type Projection,
  type ProviderCapabilities,
  type Resource,
  type ResourceId,
  type SortKey,
  type SortPath,
} from "@crud-api/core";
import type { Codec } from "@ecson/core";
import type { ClientBase } from "pg";
import { readFormOf, type Catalog, type Column } from "./catalog.ts";
import { decodeRow, type ReadForm } from "./decode.ts";
import { translateFilter } from "./filter.ts";
import { keyCondition } from "./keys.ts";
import { assertInMemory, crossingExpression, deepPaths, keyMode, nativeOrderItems, tieBreakItems, type KeyMode } from "./sort.ts";
import { boundedStatement, Params, quoteIdentifier, run, type Statement } from "./sql.ts";

export type FindRequest = Extract<PrimitiveRequest, { kind: "find" }>;

// ---------------------------------------------------------------------------------------------------------------
// Columns read (projection push-down)

/**
 * The columns a read selects: every column, or with projection push-down the top-level Fields the Projection keeps,
 * plus the key columns (the Resource ID of each row; `applyProjection` removes them again when projected out) and
 * `extra` (the Fields an in-memory sort reads). In column order.
 */
export function selectedColumns(catalog: Catalog, projection: Projection | null, extra: ReadonlySet<string> = new Set()): readonly string[] {
  if (projection === null) return catalog.columns.map((column) => column.name);
  const included = projection.include === null ? null : new Set(projection.include.map((path) => path[0] as string));
  const excluded = new Set(projection.exclude.filter((path) => path.length === 1).map((path) => path[0] as string));
  const key = new Set(catalog.primaryKey);
  return catalog.columns
    .map((column) => column.name)
    .filter((name) => key.has(name) || extra.has(name) || ((included === null || included.has(name)) && !excluded.has(name)));
}

// ---------------------------------------------------------------------------------------------------------------
// findByIds

/** `SELECT <columns> FROM <table> WHERE <key condition>`. */
export function findByIdsStatement(catalog: Catalog, columns: readonly string[], texts: readonly (readonly string[])[]): Statement {
  const params = new Params();
  const where = keyCondition(catalog, texts, params);
  return { text: `SELECT ${columns.map(quoteIdentifier).join(", ")} FROM ${catalog.qualified} WHERE ${where}`, values: params.values };
}

/** Runs a findByIds statement: the Resources of `ids` that exist, in the order of `ids`, projected when `projection` is given. */
export async function executeFindByIds(client: ClientBase, statement: Statement, ids: readonly ResourceId[], key: KeySpec, projection: Projection | null, codec: Codec, form: ReadForm = {}): Promise<Resource[]> {
  if (ids.length === 0) return [];
  const result = await run(client, statement);
  const found = new Map<ResourceId, Resource>();
  for (const row of result.rows) {
    const resource = decodeRow(result.fields, row, codec, form) as Resource;
    found.set(idOf(resource, key, { codec }) as ResourceId, projection === null ? resource : applyProjection(resource, projection));
  }
  return ids.flatMap((id) => {
    const resource = found.get(id);
    return resource === undefined ? [] : [resource];
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Cursors (PAGINATION_CURSOR, D239: opaque to the Client): the base64url next offset, as `@crud-api/memory`.

function encodeCursor(offset: number): string {
  return btoa(`o${offset}`).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): number {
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

// ---------------------------------------------------------------------------------------------------------------
// prepare: pure

/** What `prepareFind` needs of the provider. */
export interface FindDeps {
  /** The provider's name, in the refusal of an operator outside `capabilities.operators`. */
  readonly name: string;
  readonly capabilities: ProviderCapabilities;
  /** D238: the most matched Resources sorted in memory. */
  readonly sortInMemoryLimit: number;
}

/** A prepared `find`: every statement built, nothing read yet. */
export interface FindPlan {
  readonly request: FindRequest;
  readonly offset: number;
  readonly limit: number | null;
  /** Matched Count asked and declared (META_MATCHED_COUNT). */
  readonly count: boolean;
  /** How each sort key is served (D238). */
  readonly modes: readonly KeyMode[];
  /** Some key sorts in memory: `page` reads every matched row, in key order, and `compareResources` sorts them. */
  readonly memory: boolean;
  /**
   * The statistics read (D238, D239): `count(*)`, then one `bool_or` per path of `crossing` (SORTING_ARRAY_PATH); null
   * when the page alone answers (no count, no in-memory sort, no path that can cross an array).
   */
  readonly statistics: Statement | null;
  /** The key paths whose crossing the statistics read reports, in key order. */
  readonly crossing: readonly SortPath[];
  /**
   * The page read: natively sorted with `OFFSET` and `LIMIT limit + 1` (one more row tells whether a next page
   * exists), or, with `memory`, every matched row.
   */
  readonly page: Statement;
  /** With projection push-down, the Projection applied to the Resources returned; else null. */
  readonly projection: Projection | null;
  readonly sortInMemoryLimit: number;
  /** How rows read (D235 `_meta`, D241 system tables). */
  readonly read: ReadForm;
}

/**
 * D239: whether a plan reads more than once (statistics, then the page), so it runs in one `REPEATABLE READ READ
 * ONLY` transaction and every read sees one snapshot.
 */
export const readsSeveralTimes = (plan: FindPlan): boolean => plan.statistics !== null;

/** The page asked (offset, limit) after memory's checks: RangeError for a caller error, UNSUPPORTED for an undeclared kind. */
export function pageOf(request: FindRequest, capabilities: ProviderCapabilities): { offset: number; limit: number | null } {
  const page = request.page;
  const maxLimit = capabilities.pagination.maxLimit;
  if (page.limit !== null && !(Number.isSafeInteger(page.limit) && page.limit >= 0)) throw new RangeError("page.limit must be null or a non-negative integer");
  // Decision (as `@crud-api/memory`): the provider never truncates silently; a page above its maxLimit (or unbounded
  // with one) is a programming error of the caller, which must honour the declared capability (PAGINATION_LIMIT_MAX).
  if (maxLimit !== undefined && (page.limit === null || page.limit > maxLimit)) {
    throw new RangeError(`page.limit must be at most ${maxLimit} (capabilities.pagination.maxLimit)`);
  }
  if (page.kind === "offset") {
    if (!(Number.isSafeInteger(page.offset) && page.offset >= 0)) throw new RangeError("page.offset must be a non-negative integer");
    if (page.offset > 0 && !capabilities.pagination.offset) throw new CrudError("UNSUPPORTED", "offset pages are not supported", { rule: "PAGINATION_OFFSET" });
    return { offset: page.offset, limit: page.limit };
  }
  if (!capabilities.pagination.cursor) throw new CrudError("UNSUPPORTED", "cursor pages are not supported", { rule: "PAGINATION_CURSOR" });
  return { offset: page.cursor === null ? 0 : decodeCursor(page.cursor), limit: page.limit };
}

/**
 * The `find` of a request on the catalog snapshot (D229): the filter (`translateFilter`, D207's order), the sort plan
 * (D238), the statements of D239 and memory's page checks. Pure.
 */
export function prepareFind(request: FindRequest, catalog: Catalog, codec: Codec, deps: FindDeps): FindPlan {
  const { capabilities } = deps;
  if (request.native !== undefined) {
    throw new CrudError("UNSUPPORTED", `the Search Query format ${request.native.format} is not supported`, { rule: "SEARCH_QUERY_FORMATS" });
  }
  // Native SQL Views come with D243; until then no View format is declared, so none arrives through the core.
  // D243: a View is prepared by `prepareViewFind` (views.ts) when Views are enabled; here it has no format.
  if (request.view !== undefined) throw new CrudError("UNSUPPORTED", `the view query format ${request.view.format} is not supported`, { rule: "VIEW_QUERY_FORMAT" });
  const filter =
    request.filter === null
      ? null
      : translateFilter(request.filter, catalog, codec, capabilities.operators, 1, { implementation: deps.name, ...(request.collation === undefined ? {} : { collation: request.collation }) });
  const { offset, limit } = pageOf(request, capabilities);

  const keys: readonly SortKey[] = request.sort;
  const modes = keys.map((key) => keyMode(catalog, key.path));
  const memory = modes.includes("memory");
  const count = request.count && capabilities.count;
  const projection = capabilities.projection ? request.projection : null;
  // The Fields an in-memory sort reads are selected even when projected out (`applyProjection` removes them again).
  const sortFields = new Set(memory ? keys.flatMap((key, i) => (modes[i] === "missing" ? [] : [key.path[0] as string])) : []);
  const columns = selectedColumns(catalog, projection, sortFields);

  const where = filter === null ? "" : ` WHERE ${filter.text}`;
  const first = (filter?.values.length ?? 0) + 1;
  const statement = (text: string, params: Params): Statement => boundedStatement({ text, values: [...(filter?.values ?? []), ...params.values] }); // D266

  // SORTING_ARRAY_PATH: one aggregate over every matched row, in the same snapshot as the page (D238).
  const statsParams = new Params(first);
  const crossing: SortPath[] = [];
  const crossings: string[] = [];
  for (const path of deepPaths(keys)) {
    const expression = crossingExpression(catalog, path, statsParams);
    if (expression === null) continue;
    crossing.push(path);
    crossings.push(`bool_or(${expression})`);
  }
  const statistics = count || memory || crossing.length > 0 ? statement(`SELECT ${["count(*)", ...crossings].join(", ")} FROM ${catalog.qualified}${where}`, statsParams) : null;

  const pageParams = new Params(first);
  // D270: a native key sorts under its declared collation (`SortKey.collation`), the in-memory ones through `compareResources`.
  const order = [...(memory ? [] : keys.flatMap((key, i) => (modes[i] === "native" ? nativeOrderItems(catalog, key.path, key.direction, key.collation, pageParams) : []))), ...tieBreakItems(catalog)];
  let text = `SELECT ${columns.map(quoteIdentifier).join(", ")} FROM ${catalog.qualified}${where} ORDER BY ${order.join(", ")}`;
  if (!memory) {
    if (offset > 0) text += ` OFFSET ${pageParams.add(String(offset), "int8")}`;
    if (limit !== null) text += ` LIMIT ${pageParams.add(String(limit + 1), "int8")}`;
  }

  return Object.freeze({
    request,
    offset,
    limit,
    count,
    modes: Object.freeze(modes),
    memory,
    statistics,
    crossing: Object.freeze(crossing),
    page: statement(text, pageParams),
    projection,
    sortInMemoryLimit: deps.sortInMemoryLimit,
    read: readFormOf(catalog),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// execute

/** A page of `plan`, the Projection applied; `next`: the offset of the next page when more Resources remain, else null. */
function pageResult(plan: FindPlan, resources: readonly Resource[], total: number | undefined, next: number | null): PrimitiveResult {
  const out = (resource: Resource): Resource => (plan.projection === null ? resource : applyProjection(resource, plan.projection));
  const found: { kind: "find"; resources: Resource[]; matchedCount?: number; nextCursor?: string | null } = { kind: "find", resources: resources.map(out) };
  if (plan.count && total !== undefined) found.matchedCount = total; // META_MATCHED_COUNT
  if (plan.request.page.kind === "cursor") found.nextCursor = next === null ? null : encodeCursor(next); // PAGINATION_CURSOR
  return found;
}

/** D241: the result of a plan on a system table not created yet: empty, a Matched Count of 0 when asked. */
export const emptyFindResult = (plan: FindPlan): PrimitiveResult => pageResult(plan, [], 0, null);

/**
 * Runs a `find` plan on `client`, inside the transaction the caller opened (one `REPEATABLE READ READ ONLY`
 * transaction when the plan reads more than once, D239; the table lock taken and the catalog checked first, D229):
 * the page alone, or the statistics read, then the page sorted natively or in memory (D238).
 */
export async function executeFind(client: ClientBase, plan: FindPlan, ctx: ExecCtx, codec: Codec): Promise<PrimitiveResult> {
  const { request, offset, limit } = plan;
  const read = async (): Promise<Resource[]> => {
    const result = await run(client, plan.page);
    return result.rows.map((row) => decodeRow(result.fields, row, codec, plan.read) as Resource);
  };

  if (plan.statistics === null) {
    const resources = await read();
    const more = limit !== null && resources.length > limit;
    return more ? pageResult(plan, resources.slice(0, limit), undefined, offset + limit) : pageResult(plan, resources, undefined, null);
  }

  const stats = (await run(client, plan.statistics)).rows[0] ?? [];
  const n = Number(stats[0] ?? "0");
  // SORTING_ARRAY_PATH: over every matched row, once per path (D112); reported once the sort can be served.
  const warnings = plan.crossing.flatMap((path, j) => (stats[j + 1] === "t" ? [sortArrayPathWarning(path)] : []));
  const end = limit === null ? n : Math.min(n, offset + limit);
  const next = end < n ? end : null;
  if (end <= offset) {
    for (const warning of warnings) ctx.warn(warning);
    return pageResult(plan, [], n, next);
  }
  if (plan.memory) assertInMemory(request.sort, plan.modes, n, plan.sortInMemoryLimit);
  for (const warning of warnings) ctx.warn(warning);
  const rows = await read();
  if (!plan.memory) return pageResult(plan, rows.slice(0, end - offset), n, next);
  // Rows come in key order (`tieBreakItems`), and the sort is stable, so ties keep it as the native sort does.
  rows.sort(compareResources(request.sort, { codec }));
  return pageResult(plan, rows.slice(offset, end), n, next);
}
