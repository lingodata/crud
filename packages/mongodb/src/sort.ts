// D195 Exact sorting: the value at a sort path, resolved by an aggregation expression exactly as `getPath` of
// `@crud-api/core` reads it (SORTING_ARRAY_PATH), and ranked so that MongoDB sorts natively only the kinds of values
// whose MongoDB order is the order of SORTING_TYPES and SORTING_SAME_TYPE.

import { CrudError, formatFieldPath, type SortKey, type SortPath } from "@crud-api/core";
import type { Document } from "mongodb";
import { escapeName } from "./values.ts";

/**
 * The rank of every value whose MongoDB order is not the order of `compareResources`: objects (DBRefs and `{ $rel }`
 * documents too), arrays (MongoDB compares them by their lowest or highest element), binData, regular expressions,
 * timestamps, minKey, maxKey, BSON undefined, and decimals (MongoDB compares a decimal with a double after rounding it
 * to 34 digits, and the core compares `@ecson/bson` `Decimal128` values by their canonical form, not by value).
 */
export const NON_NATIVE_RANK = 99;

/**
 * The core ranks (SORTING_TYPES) within which MongoDB's order is SORTING_SAME_TYPE's: missing and null (0), int, long
 * and double (1, by exact value, NaN first), strings (2, binary order of UTF-8, which is code point order, under the
 * simple collation), ObjectIds (6, by bytes, which is their canonical hex text), booleans (7), dates (8).
 */
export const NATIVE_RANKS: ReadonlySet<number> = new Set([0, 1, 2, 6, 7, 8]);

const RANK_BY_BSON_TYPE: Readonly<Record<string, number>> = {
  missing: 0,
  null: 0,
  int: 1,
  long: 1,
  double: 1,
  string: 2,
  objectId: 6,
  bool: 7,
  date: 8,
};

/**
 * MongoDB's `$sort` compares at most 32 fields; a native sort uses two per key and one tie-break on `_id`, so
 * longer sorts take the in-memory path.
 */
export const MAX_NATIVE_KEYS = 15;

/** A member name as an aggregation `$getField` field: the stored (escaped) name, as a literal when it starts with `$`. */
function fieldOf(name: string): unknown {
  const stored = escapeName(name);
  return stored.startsWith("$") ? { $literal: stored } : stored;
}

/**
 * One step of a sort path from `value` (SORTING_ARRAY_PATH, as core `follow`): a name reads a member of a document
 * and gives missing on anything else (an array too, which `crossesArrayExpression` reports); an index selects the
 * element of an array, and gives missing on anything else or out of range. DBRefs and `{ $rel }` documents hold only
 * names starting with one `$`, which no escaped name is, so a name on them gives missing as on a reference.
 */
function step(value: string, element: string | number): Document | string {
  if (typeof element === "number") {
    if (!(Number.isSafeInteger(element) && element >= 0 && element <= MAX_INDEX)) return "$$REMOVE"; // no such element
    return { $cond: [{ $isArray: [value] }, { $arrayElemAt: [value, element] }, "$$REMOVE"] };
  }
  return { $cond: [{ $eq: [{ $type: value }, "object"] }, { $getField: { field: fieldOf(element), input: value } }, "$$REMOVE"] };
}

/** The largest index `$arrayElemAt` takes (int32); no array is that long, so a larger one selects nothing. */
const MAX_INDEX = 2 ** 31 - 1;

/** Options of the path expressions. */
export interface PathOptions {
  /**
   * The stored `_id` is the provider's, not a Field of the Resource (a top-level composite key, D194: the canonical ID
   * text, dropped by `toResource`): a path through `_id` gives missing and never crosses an array, as on the Resource.
   */
  readonly hiddenId?: boolean;
}

const throughHiddenId = (path: SortPath, options: PathOptions): boolean => options.hiddenId === true && path[0] === "_id";

/** `$$v<i>`: the value before step `i` (`$$ROOT` before the first); `inner` receives the variables of every step. */
function walk(path: SortPath, inner: (values: readonly string[]) => unknown): unknown {
  const values = ["$$ROOT"];
  const build = (i: number): unknown => {
    if (i === path.length) return inner(values);
    const name = `v${i + 1}`;
    const vars = { [name]: step(values[i] as string, path[i] as string | number) };
    values.push(`$$${name}`);
    return { $let: { vars, in: build(i + 1) } };
  };
  return build(0);
}

/** The value at a sort path (D195, SORTING_ARRAY_PATH), missing where `getPath` of the core gives `MISSING`. */
export function resolveExpression(path: SortPath, options: PathOptions = {}): Document | string {
  if (throughHiddenId(path, options)) return "$$REMOVE";
  return walk(path, (values) => values[values.length - 1]) as Document;
}

/** Whether a sort path crosses an array without an index (`crossesArray` of the core): a name met an array. */
export function crossesArrayExpression(path: SortPath, options: PathOptions = {}): Document {
  if (throughHiddenId(path, options)) return { $literal: false };
  return walk(path, (values) => {
    const crossings = path.flatMap((element, i) => (typeof element === "string" && i > 0 ? [{ $isArray: [values[i]] }] : []));
    return { $or: crossings.length === 0 ? [false] : crossings };
  }) as Document;
}

/** The core rank (SORTING_TYPES) of the value of `valueExpr` when it is in `NATIVE_RANKS`, else `NON_NATIVE_RANK`. */
export function rankExpression(valueExpr: unknown): Document {
  const branches = Object.entries(RANK_BY_BSON_TYPE).map(([type, rank]) => ({ case: { $eq: ["$$type", type] }, then: rank }));
  return { $let: { vars: { type: { $type: valueExpr } }, in: { $switch: { branches, default: NON_NATIVE_RANK } } } };
}

/** The statistics pass over the matched documents (D195): their number, the ranks met per key, the crossing paths. */
export interface SortStats {
  readonly n: number;
  /** For each sort key, the ranks of its values among the matched documents. */
  readonly ranks: readonly (readonly number[])[];
}

export type SortPlan = { readonly kind: "native" } | { readonly kind: "memory" };

/**
 * Native when MongoDB orders every value met exactly (every rank in `NATIVE_RANKS`, and few enough keys); else in
 * memory up to `limit` matched documents; else UNSUPPORTED (rule SORTING_TYPES), never another order.
 */
export function planSort(keys: readonly SortKey[], stats: SortStats, limit: number): SortPlan {
  const foreign = keys.findIndex((_, i) => (stats.ranks[i] ?? []).some((rank) => !NATIVE_RANKS.has(rank)));
  if (foreign === -1 && keys.length <= MAX_NATIVE_KEYS) return { kind: "native" };
  if (stats.n <= limit) return { kind: "memory" };
  const why =
    foreign === -1
      ? `${keys.length} sort keys are more than MongoDB sorts natively (${MAX_NATIVE_KEYS})`
      : `the values of ${formatFieldPath((keys[foreign] as SortKey).path)} have types MongoDB does not sort as specified`;
  throw new CrudError("UNSUPPORTED", `${why}, and ${stats.n} matched Resources are more than the ${limit} sorted in memory (sortInMemoryLimit)`, {
    rule: "SORTING_TYPES",
  });
}
