// `find` (design 6.3): the matched documents (`source`), sorted exactly (D195), paginated (offset pages and the
// opaque cursors of D196), with the Matched Count (META_MATCHED_COUNT) and projection push-down.

import {
  applyProjection,
  compareResources,
  CrudError,
  keyPaths,
  samePath,
  sortArrayPathWarning,
  type ExecCtx,
  type PrepareCtx,
  type PrimitiveRequest,
  type PrimitiveResult,
  type Projection,
  type ProviderCapabilities,
  type Resource,
  type SortPath,
} from "@crud-api/core";
import { createCodec, type Codec } from "@ecson/core";
import type { ClientSession, Db, Document } from "mongodb";
import { guardError, translateFilter, type FilterGuard } from "./filter.ts";
import { keyShape, toResource } from "./keys.ts";
import { crossesArrayExpression, planSort, rankExpression, resolveExpression } from "./sort.ts";
import { READ_OPTIONS } from "./values.ts";

export type FindRequest = Extract<PrimitiveRequest, { kind: "find" }>;

/** What `prepareFind` needs of the provider. */
export interface FindDeps {
  /** The provider's name, in the refusal of an operator outside `capabilities.operators`. */
  readonly name: string;
  readonly capabilities: ProviderCapabilities;
  /** D195: the most matched documents sorted in memory. */
  readonly sortInMemoryLimit: number;
}

/** A prepared `find`: every pipeline built, nothing read yet. */
export interface FindPlan {
  readonly request: FindRequest;
  /** The matched documents: the View's stages and the filter's `$match` (`sourceStages`). */
  readonly source: readonly Document[];
  /** The filter's guards (R10), run over the whole Collection before any read. */
  readonly guards: readonly FilterGuard[];
  readonly offset: number;
  readonly limit: number | null;
  /** Matched Count asked and declared (META_MATCHED_COUNT). */
  readonly count: boolean;
  /** No statistics pass: the order is the one of string `_id`s (or none), and no count is needed. */
  readonly direct: boolean;
  /** `direct`: the `$sort` on `_id`, if any. */
  readonly directSort: readonly Document[];
  /** The statistics pass after `source` (D195): `n`, `r<i>` (ranks met by key `i`), `x<j>` (`crossing[j]` crossed an array). */
  readonly statistics: readonly Document[];
  /** The distinct key paths of more than one segment, in key order (SORTING_ARRAY_PATH). */
  readonly crossing: readonly SortPath[];
  /** The native sort after `source`: values and ranks beside the document, then `$sort`. */
  readonly nativeSort: readonly Document[];
  /** With projection push-down, the Projection the provider applies to the Resources it returns; else null. */
  readonly projection: Projection | null;
  /** The `$project` stage of the push-down, or none. */
  readonly project: readonly Document[];
  readonly sortInMemoryLimit: number;
}

const DEFAULT_CODEC: Codec = createCodec();

/** Binary comparison of strings, whatever the collection's default collation (Global Constraints). */
const SIMPLE = Object.freeze({ locale: "simple" });

// ---------------------------------------------------------------------------------------------------------------
// Cursors (PAGINATION_CURSOR, D196: opaque to the Client): the base64url next offset, as `@crud-api/memory`.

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

/**
 * The stages that give the matched documents: the View's stages, then the filter's `$match` (`translateFilter`). Until
 * native Views come, a View fails; native Search Query formats are not declared (`queryFormats` is empty).
 */
function sourceStages(request: FindRequest, codec: Codec, deps: FindDeps): { stages: Document[]; guards: readonly FilterGuard[] } {
  if (request.view !== undefined) {
    throw new CrudError("UNSUPPORTED", `the view query format ${request.view.format} is not supported`, { rule: "VIEW_QUERY_FORMAT" });
  }
  if (request.native !== undefined) {
    throw new CrudError("UNSUPPORTED", `the Search Query format ${request.native.format} is not supported`, { rule: "SEARCH_QUERY_FORMATS" });
  }
  if (request.filter === null) return { stages: [], guards: [] };
  const hiddenId = keyShape(request.key) === "top"; // D194
  const { match, guards } = translateFilter(request.filter, codec, deps.capabilities.operators, { hiddenId, implementation: deps.name });
  return { stages: [{ $match: match }], guards };
}

/** A top-level Field name `$project` takes as it is: not a path, not an operator. */
const plainName = (name: unknown): name is string => typeof name === "string" && name !== "" && !name.includes(".") && !name.startsWith("$");

/**
 * Projection push-down: the first segment of each included path (whole top-level Fields), with `_id`, the key and
 * the sort keys' Fields that reading and sorting need; or the excluded top-level Fields. None when a name is not
 * plain. The provider applies the Projection itself afterwards (and the core again).
 */
function pushedProjection(request: FindRequest, enabled: boolean): Document[] {
  const projection = request.projection;
  if (!enabled || projection === null) return [];
  const needed = ["_id", ...keyPaths(request.key).map((path) => path[0]), ...request.sort.map((key) => key.path[0])];
  const listed = [...(projection.include ?? []), ...projection.exclude].map((path) => path[0]);
  if (![...needed, ...listed].every(plainName)) return [];
  const fields = (names: Iterable<string>, value: 0 | 1): Document => Object.fromEntries([...new Set(names)].map((name) => [name, value]));
  if (projection.include !== null) return [{ $project: fields([...projection.include.map((path) => path[0] as string), ...(needed as string[])], 1) }];
  const excluded = projection.exclude.flatMap((path) => (path.length === 1 && !needed.includes(path[0]) ? [path[0] as string] : []));
  return excluded.length === 0 ? [] : [{ $project: fields(excluded, 0) }];
}

/** The `find` of a request (D195, D196): pipelines and page checks as `@crud-api/memory`'s `prepareFind`. Pure. */
export function prepareFind(request: FindRequest, ctx: PrepareCtx, deps: FindDeps): FindPlan {
  const { capabilities } = deps;
  const { stages: source, guards } = sourceStages(request, ctx.codec ?? DEFAULT_CODEC, deps);
  const page = request.page;
  const maxLimit = capabilities.pagination.maxLimit;
  if (page.limit !== null && !(Number.isSafeInteger(page.limit) && page.limit >= 0)) throw new RangeError("page.limit must be null or a non-negative integer");
  // Decision (as `@crud-api/memory`): the provider never truncates silently; a page above its maxLimit (or unbounded
  // with one) is a programming error of the caller, which must honour the declared capability (PAGINATION_LIMIT_MAX).
  if (maxLimit !== undefined && (page.limit === null || page.limit > maxLimit)) {
    throw new RangeError(`page.limit must be at most ${maxLimit} (capabilities.pagination.maxLimit)`);
  }
  let offset: number;
  if (page.kind === "offset") {
    if (!(Number.isSafeInteger(page.offset) && page.offset >= 0)) throw new RangeError("page.offset must be a non-negative integer");
    if (page.offset > 0 && !capabilities.pagination.offset) throw new CrudError("UNSUPPORTED", "offset pages are not supported", { rule: "PAGINATION_OFFSET" });
    offset = page.offset;
  } else {
    if (!capabilities.pagination.cursor) throw new CrudError("UNSUPPORTED", "cursor pages are not supported", { rule: "PAGINATION_CURSOR" });
    offset = page.cursor === null ? 0 : decodeCursor(page.cursor);
  }

  const keys = request.sort;
  const count = request.count && capabilities.count;
  // String `_id`s (an `_id` key) rank as strings, which MongoDB orders exactly: no statistics pass is needed.
  const byId = keyShape(request.key) === "id" && keys.length === 1 && samePath((keys[0] as { path: SortPath }).path, ["_id"]);
  const direct = !count && (keys.length === 0 || byId);
  const directSort = byId ? [{ $sort: { _id: keys[0]?.direction === "desc" ? -1 : 1 } }] : [];

  const paths = { hiddenId: keyShape(request.key) === "top" }; // D194: `_id` holds the canonical ID text, no Field
  const crossing: SortPath[] = [];
  for (const key of keys) if (key.path.length > 1 && !crossing.some((path) => samePath(path, key.path))) crossing.push(key.path);
  const group: Document = { _id: null, n: { $sum: 1 } };
  keys.forEach((key, i) => (group[`r${i}`] = { $addToSet: rankExpression(resolveExpression(key.path, paths)) }));
  crossing.forEach((path, j) => (group[`x${j}`] = { $max: crossesArrayExpression(path, paths) }));

  const values: Document = { doc: "$$ROOT" };
  const ranks: Document = {};
  const order: Document = {};
  keys.forEach((key, i) => {
    const direction = key.direction === "desc" ? -1 : 1;
    values[`v${i}`] = resolveExpression(key.path, paths);
    ranks[`r${i}`] = rankExpression(`$v${i}`);
    order[`r${i}`] = direction;
    order[`v${i}`] = direction;
  });
  order["doc._id"] = 1; // a total order on ties, as the in-memory path, which sorts documents read in `_id` order
  const nativeSort = keys.length === 0 ? [] : [{ $replaceWith: values }, { $addFields: ranks }, { $sort: order }];

  return Object.freeze({
    request,
    source: Object.freeze(source),
    guards,
    offset,
    limit: page.limit,
    count,
    direct,
    directSort: Object.freeze(directSort),
    statistics: Object.freeze([{ $group: group }]),
    crossing: Object.freeze(crossing),
    nativeSort: Object.freeze(nativeSort),
    projection: capabilities.projection ? request.projection : null,
    project: Object.freeze(pushedProjection(request, capabilities.projection)),
    sortInMemoryLimit: deps.sortInMemoryLimit,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// execute

const pageStages = (offset: number, limit: number | null): Document[] => [
  ...(offset > 0 ? [{ $skip: offset }] : []),
  ...(limit === null ? [] : [{ $limit: limit }]),
];

/** Runs a `find` plan: one aggregation by `_id`, or the statistics pass, then the native or the in-memory sort (D195). */
export async function executeFind(plan: FindPlan, db: Db, session: ClientSession | undefined, ctx: ExecCtx): Promise<PrimitiveResult> {
  const { request, offset, limit } = plan;
  const codec = ctx.codec ?? DEFAULT_CODEC;
  const collection = db.collection(request.collection);
  const options = {
    ...READ_OPTIONS,
    collation: SIMPLE,
    allowDiskUse: true,
    ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
    ...(session === undefined ? {} : { session }),
  };
  const run = (stages: readonly Document[]): Promise<Document[]> => collection.aggregate([...plan.source, ...stages], options).toArray();
  const out = (resource: Resource): Resource => (plan.projection === null ? resource : applyProjection(resource, plan.projection));
  const read = (documents: readonly Document[]): Resource[] => documents.map((document) => toResource(document, request.key, codec));
  /** `next`: the offset of the next page when more Resources remain, else null. */
  const result = (resources: Resource[], total: number | undefined, next: number | null): PrimitiveResult => {
    const found: { kind: "find"; resources: Resource[]; matchedCount?: number; nextCursor?: string | null } = { kind: "find", resources: resources.map(out) };
    if (plan.count && total !== undefined) found.matchedCount = total; // META_MATCHED_COUNT
    if (request.page.kind === "cursor") found.nextCursor = next === null ? null : encodeCursor(next); // PAGINATION_CURSOR
    return found;
  };

  // R10: a guard's first match means MongoDB would compare across types; over every document (`ne` and `nin` match
  // the others too), before any read of the data. One query for all guards; on a hit, one per guard names the Field.
  if (plan.guards.length > 0) {
    const guardOptions = {
      projection: { _id: 1 },
      collation: SIMPLE,
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      ...(session === undefined ? {} : { session }),
    };
    const any = plan.guards.length === 1 ? (plan.guards[0] as FilterGuard).query : { $or: plan.guards.map((guard) => guard.query) };
    if ((await collection.findOne(any, guardOptions)) !== null) {
      for (const guard of plan.guards) if ((await collection.findOne(guard.query, guardOptions)) !== null) throw guardError(guard);
      throw guardError(plan.guards[0] as FilterGuard); // the documents changed between the two reads: still refused
    }
  }

  if (plan.direct) {
    // One more document than the page tells whether a next page exists.
    const documents = await run([...plan.directSort, ...pageStages(offset, limit === null ? null : limit + 1), ...plan.project]);
    const more = limit !== null && documents.length > limit;
    return more ? result(read(documents.slice(0, limit)), undefined, offset + limit) : result(read(documents), undefined, null);
  }

  const stats = (await run(plan.statistics))[0];
  // `$sum` gives an int32 or, past it, a long (`bigint` with READ_OPTIONS).
  const n = typeof stats?.n === "number" || typeof stats?.n === "bigint" ? Number(stats.n) : 0;
  // SORTING_ARRAY_PATH: over every matched document, once per path (D112); reported once the sort can be served.
  const warnings = plan.crossing.flatMap((path, j) => (stats?.[`x${j}`] === true ? [sortArrayPathWarning(path)] : []));
  const end = limit === null ? n : Math.min(n, offset + limit);
  const next = end < n ? end : null;
  if (end <= offset) {
    for (const warning of warnings) ctx.warn(warning);
    return result([], n, next);
  }
  const ranks = request.sort.map((_, i) => (Array.isArray(stats?.[`r${i}`]) ? (stats[`r${i}`] as number[]) : []));
  const sorting = planSort(request.sort, { n, ranks }, plan.sortInMemoryLimit);
  for (const warning of warnings) ctx.warn(warning);
  let resources: Resource[];
  if (sorting.kind === "native") {
    const unwrap = plan.nativeSort.length > 0 ? [{ $replaceWith: "$doc" }] : [];
    resources = read(await run([...plan.nativeSort, ...pageStages(offset, limit), ...unwrap, ...plan.project]));
  } else {
    // Ties keep the `_id` order of MongoDB, as the native sort's last field.
    const all = read(await run([{ $sort: { _id: 1 } }, ...plan.project]));
    all.sort(compareResources(request.sort, { codec }));
    resources = all.slice(offset, end);
  }
  return result(resources, n, next);
}
