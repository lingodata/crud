// `find` (design 6.3): the matched documents (`source`), sorted exactly (D195), paginated (offset pages and the
// opaque cursors of D196), with the Matched Count (META_MATCHED_COUNT) and projection push-down.

import {
  applyProjection,
  compareResources,
  CrudError,
  keyPaths,
  samePath,
  sortArrayPathWarning,
  sortArrayPathWarnings,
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
import { viewPipelineError } from "./errors.ts";
import { guardError, translateFilter, type FilterGuard } from "./filter.ts";
import { keyShape, toResource } from "./keys.ts";
import { crossesArrayExpression, planSort, rankExpression, resolveExpression } from "./sort.ts";
import { fromBson, READ_OPTIONS } from "./values.ts";
import { MONGO_PIPELINE_FORMAT, parsePipeline, usesNow, withNow } from "./views.ts";

export type FindRequest = Extract<PrimitiveRequest, { kind: "find" }>;

/** What `prepareFind` needs of the provider. */
export interface FindDeps {
  /** The provider's name, in the refusal of an operator outside `capabilities.operators`. */
  readonly name: string;
  readonly capabilities: ProviderCapabilities;
  /** D195: the most matched documents sorted in memory. */
  readonly sortInMemoryLimit: number;
  /** D200: the stages a View may use. */
  readonly viewStages: ReadonlySet<string>;
}

/** A prepared `find`: every pipeline built, nothing read yet. */
export interface FindPlan {
  readonly request: FindRequest;
  /** The matched documents: the View's stages and the filter's `$match` (`sourceStages`). */
  readonly source: readonly Document[];
  /** The View's stages alone (`source` without the filter), or none without a View. */
  readonly rows: readonly Document[];
  /** Whether a View gives the items (VIEW_AGGREGATED): they are returned as they are, without Resource ID checks. */
  readonly view: boolean;
  /** Whether the View's stages use `$$NOW`, bound to one instant in `execute` (D211). */
  readonly now: boolean;
  /** The filter's guards (D208), run over the View's items or else the whole Collection, before any read. */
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
  /** The order of the documents the in-memory sort reads, so ties keep it: `_id`, or a View's whole items. */
  readonly tieOrder: readonly Document[];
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
 * The View's stages (D200), or none. They read the Resources as Clients see them: with a composite key at the top
 * level, MongoDB's `_id` (the canonical ID text, D194) is removed first.
 */
function viewStages(request: FindRequest, codec: Codec, deps: FindDeps): Document[] {
  if (request.view === undefined) return [];
  if (request.view.format !== MONGO_PIPELINE_FORMAT) {
    throw new CrudError("UNSUPPORTED", `the view query format ${request.view.format} is not supported`, { rule: "VIEW_QUERY_FORMAT" });
  }
  const stages = parsePipeline(request.view.query, codec, deps.viewStages);
  return keyShape(request.key) === "top" ? [{ $unset: "_id" }, ...stages] : stages;
}

/**
 * The stages that give the matched documents: the View's stages, then the filter's `$match` (`translateFilter`), over
 * the View's items when there is one (VIEW_COMBO_QUERY). Decision: the pipeline format is declared for Views only
 * (`viewFormats`, D203), so the core never negotiates a native Search Query; one that still arrives fails.
 */
function sourceStages(request: FindRequest, codec: Codec, deps: FindDeps): { rows: Document[]; stages: Document[]; guards: readonly FilterGuard[] } {
  if (request.native !== undefined) {
    throw new CrudError("UNSUPPORTED", `the Search Query format ${request.native.format} is not supported (${MONGO_PIPELINE_FORMAT} is a View format only)`, {
      rule: "SEARCH_QUERY_FORMATS",
    });
  }
  const rows = viewStages(request, codec, deps);
  if (request.filter === null) return { rows, stages: rows, guards: [] };
  const hiddenId = request.view === undefined && keyShape(request.key) === "top"; // D194; a View's items show their own `_id`
  const { match, guards } = translateFilter(request.filter, codec, deps.capabilities.operators, { hiddenId, implementation: deps.name });
  return { rows, stages: [...rows, { $match: match }], guards };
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
  const { rows, stages: source, guards } = sourceStages(request, ctx.codec ?? DEFAULT_CODEC, deps);
  const view = request.view !== undefined;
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
  // String `_id`s (an `_id` key) rank as strings, which MongoDB orders exactly: no statistics pass is needed. A View's
  // items hold any `_id` (a group's key), or none.
  const byId = !view && keyShape(request.key) === "id" && keys.length === 1 && samePath((keys[0] as { path: SortPath }).path, ["_id"]);
  const direct = !count && (keys.length === 0 || byId);
  const directSort = byId ? [{ $sort: { _id: keys[0]?.direction === "desc" ? -1 : 1 } }] : [];

  const paths = { hiddenId: !view && keyShape(request.key) === "top" }; // D194: `_id` holds the canonical ID text, no Field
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
  // A total order on ties, as the in-memory path (`tieOrder`). Decision: a View's items may have no `_id`, so they are
  // ordered by the whole item (its `_id` first when it has one), which keeps pages consistent: equal items are alike.
  order[view ? "doc" : "doc._id"] = 1;
  const nativeSort = keys.length === 0 ? [] : [{ $replaceWith: values }, { $addFields: ranks }, { $sort: order }];

  return Object.freeze({
    request,
    source: Object.freeze(source),
    rows: Object.freeze(rows),
    view,
    now: usesNow(rows),
    guards,
    offset,
    limit: page.limit,
    count,
    direct,
    directSort: Object.freeze(directSort),
    statistics: Object.freeze([{ $group: group }]),
    crossing: Object.freeze(crossing),
    nativeSort: Object.freeze(nativeSort),
    tieOrder: Object.freeze(view ? [{ $replaceWith: { doc: "$$ROOT" } }, { $sort: { doc: 1 } }, { $replaceWith: "$doc" }] : [{ $sort: { _id: 1 } }]),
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

/** Whether a plan reads more than once (guards, then statistics, then the page). */
const readsSeveralTimes = (plan: FindPlan): boolean => plan.guards.length > 0 || !plan.direct;

/**
 * Runs a `find` plan: one aggregation by `_id`, or the statistics pass, then the native or the in-memory sort (D195).
 * Decision (D210): outside a transaction (`session` undefined), a plan that reads several times does so in a snapshot
 * session when `snapshot` resolves true (a replica set or a sharded cluster, whatever `transactions` says), so the
 * guards, the statistics and the page see the data at one point in time; on a standalone server the reads may see
 * writes made between them (documented).
 * D212: with a View, MongoDB first parses and plans the View's stages alone (`explain`, nothing executed), so an error
 * there is the View's (INVALID_INPUT, VIEW_QUERY); errors of the later reads (the Client's filter, the data) are not.
 */
export async function executeFind(plan: FindPlan, db: Db, session: ClientSession | undefined, ctx: ExecCtx, snapshot: () => Promise<boolean> = () => Promise.resolve(false)): Promise<PrimitiveResult> {
  const own = session === undefined && readsSeveralTimes(plan) && (await snapshot()) ? db.client.startSession({ snapshot: true }) : undefined;
  try {
    return await executeIn(plan, db, session ?? own, ctx);
  } finally {
    await own?.endSession();
  }
}

/** A page of `plan`, the Projection applied; `next`: the offset of the next page when more Resources remain, else null. */
function pageResult(plan: FindPlan, resources: Resource[], total: number | undefined, next: number | null): PrimitiveResult {
  const out = (resource: Resource): Resource => (plan.projection === null ? resource : applyProjection(resource, plan.projection));
  const found: { kind: "find"; resources: Resource[]; matchedCount?: number; nextCursor?: string | null } = { kind: "find", resources: resources.map(out) };
  if (plan.count && total !== undefined) found.matchedCount = total; // META_MATCHED_COUNT
  if (plan.request.page.kind === "cursor") found.nextCursor = next === null ? null : encodeCursor(next); // PAGINATION_CURSOR
  return found;
}

/**
 * `find` over Resources already read, for the union read of `@schema` (D199: the Resources of Collections with their
 * own schema are kept in validators, not in the collection): sorted with `compareResources` (SORTING_ARRAY_PATH
 * Warnings as `@crud-api/memory`), ties in `_id` order, paginated and counted as `executeFind`. The plan has no filter
 * and no View.
 */
export function findAmong(plan: FindPlan, resources: readonly Resource[], ctx: ExecCtx): PrimitiveResult {
  const { request, offset, limit } = plan;
  const codec = ctx.codec ?? DEFAULT_CODEC;
  // Ties in `_id` order, as `executeFind`'s `tieOrder`, whichever source each Resource came from (a stable sort).
  const sorted = [...resources].sort(compareResources([{ path: ["_id"], direction: "asc" }], { codec })).sort(compareResources(request.sort, { codec }));
  for (const warning of sortArrayPathWarnings(sorted, request.sort)) ctx.warn(warning);
  const n = sorted.length;
  const end = limit === null ? n : Math.min(n, offset + limit);
  return pageResult(plan, end <= offset ? [] : sorted.slice(offset, end), n, end < n ? end : null);
}

async function executeIn(plan: FindPlan, db: Db, session: ClientSession | undefined, ctx: ExecCtx): Promise<PrimitiveResult> {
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
  // D211: `$$NOW` is one instant for every read of this find (the guards, the statistics and the page).
  const now = new Date();
  const source = plan.now ? (withNow(plan.source, now) as Document[]) : plan.source;
  const rows = plan.now ? (withNow(plan.rows, now) as Document[]) : plan.rows;
  const run = (stages: readonly Document[]): Promise<Document[]> => collection.aggregate([...source, ...stages], options).toArray();

  if (plan.view && rows.length > 0) {
    // D212. MongoDB runs no `explain` inside a transaction: there it runs outside, which reads nothing either.
    const explainOptions = {
      collation: SIMPLE,
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      ...(session === undefined || session.inTransaction() ? {} : { session }),
    };
    try {
      await collection.aggregate([...rows], explainOptions).explain("queryPlanner");
    } catch (error) {
      throw viewPipelineError(error);
    }
  }
  // VIEW_AGGREGATED: a View's items are returned as they are, without Resource ID checks (D194 applies to Resources).
  const read = (documents: readonly Document[]): Resource[] =>
    documents.map((document) => (plan.view ? (fromBson(document, codec) as Resource) : toResource(document, request.key, codec)));
  const result = (resources: Resource[], total: number | undefined, next: number | null): PrimitiveResult => pageResult(plan, resources, total, next);

  // D208: a guard's first match means MongoDB would compare across types; over every document (`ne` and `nin` match
  // the others too), before any read of the data. One query for all guards; on a hit, one per guard names the Field.
  // With a View, the filter applies to its items (VIEW_COMBO_QUERY), so the guards run over them.
  if (plan.guards.length > 0) {
    const guardOptions = {
      collation: SIMPLE,
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      ...(session === undefined ? {} : { session }),
    };
    const hit = async (query: Document): Promise<boolean> =>
      plan.view
        ? (await collection.aggregate([...rows, { $match: query }, { $limit: 1 }, { $project: { _id: 1 } }], { ...guardOptions, allowDiskUse: true }).toArray()).length > 0
        : (await collection.findOne(query, { ...guardOptions, projection: { _id: 1 } })) !== null;
    const any = plan.guards.length === 1 ? (plan.guards[0] as FilterGuard).query : { $or: plan.guards.map((guard) => guard.query) };
    if (await hit(any)) {
      for (const guard of plan.guards) if (await hit(guard.query)) throw guardError(guard);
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
    // Ties keep the `_id` order of MongoDB (a View's items: the whole item), as the native sort's last field.
    const all = read(await run([...plan.tieOrder, ...plan.project]));
    all.sort(compareResources(request.sort, { codec }));
    resources = all.slice(offset, end);
  }
  return result(resources, n, next);
}
