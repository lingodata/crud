// D238 Exact sorting (SORTING_NULLS, SORTING_TYPES, SORTING_SAME_TYPE, SORTING_ARRAY_PATH): a typed column holds one
// model type (D230), so the ranks of SORTING_TYPES never mix within a column, and PostgreSQL sorts natively the column
// kinds whose order is SORTING_SAME_TYPE's: strings in code point order (`COLLATE "C"`: UTF-8 byte order, whatever the
// database collation), numbers and decimals by value with NaN first, `int8`, booleans, dates and the plain Temporal
// types; null and missing (one tier, D231) first ascending and last descending. Everything else (bytea, arrays, `jsonb`
// paths, indexed paths, `_meta` members) sorts in memory with `compareResources`, up to `sortInMemoryLimit`.

import { CrudError, formatFieldPath, mapUnQueryError, samePath, type SortKey, type SortPath } from "@crud-api/core";
import { DEFAULT_COLLATION, UnQueryError } from "@unquery/core";
import { textKey } from "@unquery/postgres";
import type { Catalog, Column } from "./catalog.ts";
import { escapeName } from "./json.ts";
import { metaMember } from "./meta.ts";
import { Params, quoteIdentifier } from "./sql.ts";
import { isSupported, type ColumnKind } from "./types.ts";

/**
 * How one sort key is served: `missing` (the same value in every row, so it orders nothing: a Field without a column,
 * a path below a typed scalar, a name after an array column), `native` (ORDER BY on the column) or `memory`
 * (`compareResources` on the Resources read).
 */
export type KeyMode = "missing" | "native" | "memory";

/** The model types PostgreSQL orders as SORTING_SAME_TYPE in a scalar column (D238). */
const NATIVE_MODELS: ReadonlySet<ColumnKind["model"]> = new Set(["string", "number", "decimal", "bigint", "boolean", "date", "plaindate", "plaindatetime", "plaintime"]);

/** Whether PostgreSQL's order of a column kind is SORTING_SAME_TYPE's (D238): bytea, arrays and `jsonb` are not. */
export const sortsNatively = (kind: ColumnKind): boolean => !kind.array && NATIVE_MODELS.has(kind.model);

/** The column a sort path starts at, if the table has one (a Field is the column of its name, D229). */
const columnAt = (catalog: Pick<Catalog, "byName">, path: SortPath): Column | undefined => (typeof path[0] === "string" ? catalog.byName.get(path[0]) : undefined);

/**
 * D238: how a key is served. A Field without a column is missing in every row (D231); a column of a type outside D230
 * cannot be read, so it cannot be sorted (UNSUPPORTED, rule SORTING_TYPES). Below the top level (SORTING_ARRAY_PATH, as
 * `getPath` reads it): a typed scalar has no members, so the path is missing; an array column's element (`tags[0]`) is
 * sorted in memory, a name after it (`tags.x`) crosses the array, missing; a `jsonb` path is sorted in memory.
 */
export function keyMode(catalog: Pick<Catalog, "byName">, path: SortPath): KeyMode {
  const column = columnAt(catalog, path);
  if (column === undefined) return "missing";
  const kind = column.kind;
  if (!isSupported(kind)) {
    throw new CrudError("UNSUPPORTED", `${formatFieldPath(path)}: the column has the type ${column.typeName}, which this provider cannot read: ${kind.unsupported}`, { rule: "SORTING_TYPES" });
  }
  if (kind.model === "meta") {
    // D235: `_meta.version`, `_meta.hash` and `_meta.status` are typed composite members, sorted natively (NULL is
    // missing, lowest as SORTING_NULLS says); below them the path is missing; `_meta` itself, `events` and the
    // references sort in memory.
    if (path.length >= 2 && typeof path[1] === "string" && metaMember(path[1]) !== undefined) return path.length === 2 ? "native" : "missing";
    return "memory";
  }
  if (path.length === 1) return sortsNatively(kind) ? "native" : "memory";
  if (kind.model === "json") return "memory";
  if (kind.array && typeof path[1] === "number" && path.length === 2) return "memory";
  return "missing";
}

/**
 * The ORDER BY items of a native key on `column` (D238): `COLLATE "C"` on strings (a uuid through its text, the
 * lowercase canonical form D230 stores), a leading `c = 'NaN'` item on `float4`/`float8`/`numeric` so NaN comes first
 * within the numbers (PostgreSQL puts it above every number), `NULLS FIRST` ascending and `NULLS LAST` descending
 * (SORTING_NULLS). `-0` and `0`, `1.0` and `1.00`, tie as in `compareResources`.
 */
export function orderItems(column: Pick<Column, "name" | "kind">, direction: SortKey["direction"]): string[] {
  return orderItemsOf(quoteIdentifier(column.name), column.kind as ColumnKind, direction);
}

/** The ORDER BY items of a native key `path` (`keyMode` gave `native`): its column, or a `_meta` member (D235). */
export function nativeOrderItems(catalog: Pick<Catalog, "byName">, path: SortPath, direction: SortKey["direction"], collation?: string, params?: Params): string[] {
  const column = columnAt(catalog, path) as Column;
  if (isSupported(column.kind) && column.kind.model === "meta") {
    const member = metaMember(path[1] as string) as NonNullable<ReturnType<typeof metaMember>>;
    return orderItemsOf(member.expression, member.kind, direction);
  }
  return orderItemsOf(quoteIdentifier(column.name), column.kind as ColumnKind, direction, collation, params);
}

/**
 * D270 (Schema SCHEMA_COLLATION_RESOLVE): the ORDER BY text of a string column under `collation`: `COLLATE "C"` for
 * `exact`; the named collations as `@unquery/postgres` compares them (`casefold`, `normalize`, `regexp_replace`, the
 * same `textKey` the filter uses, with the ties then in code point order); a native `postgres:<name>` as
 * `COLLATE "<name>"`. The uuid text is always exact: a uuid has no collation. An unknown name fails UNSUPPORTED.
 */
function collatedText(name: string, kind: ColumnKind, collation: string | undefined, params: Params | undefined): string {
  if (kind.scalar === "uuid") return `${name}::text COLLATE "C"`;
  if (collation === undefined || collation === DEFAULT_COLLATION) return `${name} COLLATE "C"`;
  try {
    return textKey(collation, [name], params ?? new Params()).left(name);
  } catch (error) {
    if (error instanceof UnQueryError) throw mapUnQueryError(error);
    throw error;
  }
}

function orderItemsOf(name: string, kind: ColumnKind, direction: SortKey["direction"], collation?: string, params?: Params): string[] {
  const nulls = direction === "asc" ? "ASC NULLS FIRST" : "DESC NULLS LAST";
  const items: string[] = [];
  const nan = kind.scalar === "float4" || kind.scalar === "float8" ? "'NaN'::float8" : kind.scalar === "numeric" ? "'NaN'::numeric" : undefined;
  // NaN before the numbers ascending, after them descending; the NULL rows keep their place (first, last).
  if (nan !== undefined) items.push(`(${name} = ${nan}) ${direction === "asc" ? "DESC NULLS FIRST" : "ASC NULLS LAST"}`);
  const value = kind.model !== "string" ? name : collatedText(name, kind, collation, params);
  items.push(`${value} ${nulls}`);
  return items;
}

/**
 * The ORDER BY that ends every read: the key columns ascending, in key order, so ties (and the rows an in-memory sort
 * reads) come in one order and pages stay consistent. The core already ends the sort with the Resource ID
 * (SORTING_DEFAULT); this covers a sort it leaves empty.
 */
export function tieBreakItems(catalog: Pick<Catalog, "primaryKey" | "byName">): string[] {
  return catalog.primaryKey.flatMap((name) => {
    const column = catalog.byName.get(name) as Column;
    return isSupported(column.kind) && sortsNatively(column.kind) ? orderItems(column, "asc") : [`${quoteIdentifier(name)} ASC`];
  });
}

/** The largest index `jsonb -> int` takes; no array is that long, so a larger one selects nothing. */
const MAX_INDEX = 2 ** 31 - 1;

/**
 * SORTING_ARRAY_PATH: a boolean expression telling whether `path` crosses an array of the row without an index
 * (`crossesArray` of the core: a name met an array), or `null` when it never can. An array column crosses with a name
 * right after it; a `jsonb` path is walked with `->` (a name with `-> text`, an index with `-> int`; each gives NULL on
 * any other kind of value, as `getPath` gives missing), and crosses where a name meets a JSON array. Member names are
 * stored escaped (D233). Parameters go to `params`.
 */
export function crossingExpression(catalog: Pick<Catalog, "byName">, path: SortPath, params: Params): string | null {
  const column = columnAt(catalog, path);
  if (column === undefined || !isSupported(column.kind) || path.length < 2) return null;
  const name = quoteIdentifier(column.name);
  if (column.kind.array) return typeof path[1] === "string" ? `${name} IS NOT NULL` : null;
  // D235: a `_meta` read back holds no array (`events` is an object of events), so no `_meta` path crosses one.
  if (column.kind.model !== "json") return null;
  // An index no array can have selects nothing: below it the path is missing. Only the steps before the last name
  // matter after that: a crossing is checked on the value before its name.
  const invalid = path.findIndex((element, i) => i > 0 && typeof element === "number" && !(Number.isSafeInteger(element) && element >= 0 && element <= MAX_INDEX));
  const steps = path.slice(1, invalid === -1 ? undefined : invalid);
  const last = steps.findLastIndex((element) => typeof element === "string");
  if (last === -1) return null;
  const crossings: string[] = [];
  let value = name; // SQL NULL and JSON null read as null (D231): no member, no element
  for (const [i, element] of steps.slice(0, last + 1).entries()) {
    if (typeof element === "string") {
      crossings.push(`jsonb_typeof(${value}) = 'array'`);
      if (i < last) value = `(${value} -> ${params.add(escapeName(element), "text")})`;
    } else {
      value = `(${value} -> ${params.add(String(element), "int")})`;
    }
  }
  return `COALESCE(${crossings.join(" OR ")}, false)`;
}

/** The distinct key paths of more than one segment, in key order (those `sortArrayPathWarnings` checks). */
export function deepPaths(keys: readonly SortKey[]): SortPath[] {
  const paths: SortPath[] = [];
  for (const key of keys) if (key.path.length > 1 && !paths.some((path) => samePath(path, key.path))) paths.push(key.path);
  return paths;
}

/**
 * D238, author ruling Q4: an in-memory sort over more matched Resources than `limit` fails (UNSUPPORTED, rule
 * SORTING_TYPES), a limit on volume like a timeout, never another order.
 */
export function assertInMemory(keys: readonly SortKey[], modes: readonly KeyMode[], n: number, limit: number): void {
  if (n <= limit) return;
  const index = modes.indexOf("memory");
  const path = formatFieldPath((keys[index] as SortKey).path);
  throw new CrudError("UNSUPPORTED", `PostgreSQL does not order the values of ${path} as specified, and ${n} matched Resources are more than the ${limit} sorted in memory (sortInMemoryLimit)`, {
    rule: "SORTING_TYPES",
  });
}
