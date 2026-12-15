// Sorting Parameter (Base section 4.2.3): sort keys and the total order of values.
import { createCodec, isTypedValue, UnknownTag, type Codec } from "@ecson/core";
import { collationKey, compareValues, DEFAULT_COLLATION, MISSING, parseDecimal, typeOf, type Decimal } from "@unquery/core";
import type { CollationResolver } from "./provider.ts";
import { CrudError } from "./errors.ts";
import { formatFieldPath, type FieldListItem } from "./field-list.ts";
import { keyPaths, samePath } from "./projection.ts";
import type { KeySpec, Resource, SortKey, SortPath } from "./types.ts";
import type { Warning } from "./warnings.ts";

/**
 * Options of the comparators. `codec` is the ECSON codec of the Server, built with `createCodec` from the type sets of
 * the enabled extensions (design 6.4), so extension host values (`Rel` of the References type set, `ObjectId` of
 * `@ecson/bson`) get their ECSON tag (SORTING_TYPES) and canonical serialization (SORTING_SAME_TYPE). Default: the
 * default codec of `@ecson/core` (core, References and Error type sets, D111).
 */
export interface SortOptions {
  codec?: Codec;
  /**
   * D270: the collation strings compare under (Schema `SCHEMA_COLLATION_RESOLVE`): a UnQuery named collation; `exact`
   * or absent is code point order (SORTING_SAME_TYPE). A native collation name throws UNSUPPORTED: only the Data
   * source knows it. `compareResources` takes each key's own (`SortKey.collation`).
   */
  collation?: string;
}

const DEFAULT_CODEC: Codec = createCodec();

/**
 * Sort keys of a `list` operation (SORTING_FIELD_LIST: the `-` modifier means descending). SORTING_DEFAULT: the
 * Resource ID is added as the last key, ascending: `_id`, or each composite key path in key order
 * (ID_COMP_KEY_FIELDS), unless the path is already a key. Without a Sorting Parameter (null or empty), the
 * keys are the Resource ID alone. Paths may have indexes (SORTING_ARRAY_PATH: `parseFieldList` with `{ indexes: true }`).
 */
export function sortKeys(items: readonly FieldListItem<SortPath>[] | null, key: KeySpec): SortKey[] {
  const keys: SortKey[] = (items ?? []).map((item) => ({ path: item.path, direction: item.modifier ? "desc" : "asc" }));
  for (const path of keyPaths(key)) {
    if (!keys.some((k) => samePath(k.path, path))) keys.push({ path, direction: "asc" });
  }
  return keys;
}

// SORTING_TYPES: the ranks of the types, in ascending order.
const NULLS = 0;
const NUMBERS = 1;
const STRINGS = 2;
const OBJECTS = 3;
const ARRAYS = 4;
const BYTES = 5;
const OIDS = 6;
const BOOLEANS = 7;
const DATES = 8;
const OTHER_TAGS = 16; // "any other ECSON type, ordered by tag"
// Decision: values outside the ECSON model (functions, class instances the core codec does not tag) never belong
// in a Resource (REPR_NATIVE_STORAGE); they come after every ECSON type, by their canonical serialization.
const OUT_OF_MODEL = 17;

// Ranks by ECSON tag, for values the core codec only knows by tag (UnknownTag, or values classified by `encode`).
const RANK_BY_TAG: Readonly<Record<string, number>> = {
  $number: NUMBERS,
  $bigint: NUMBERS,
  $numberDecimal: NUMBERS,
  $bytes: BYTES,
  $oid: OIDS,
  $date: DATES,
  $instant: 9,
  $zoneddatetime: 10,
  $plaindatetime: 11,
  $plaindate: 12,
  $plaintime: 13,
  $plainyearmonth: 14,
  $duration: 15,
};

// Ranks of the UnQuery value types that have one (see `typeOf` of @unquery/core).
const RANK_BY_TYPE: Readonly<Record<string, number>> = {
  missing: NULLS,
  null: NULLS,
  // Decision: an `undefined` Field value counts as missing, as UnQuery NULL_UNDEFINED reads members holding it.
  undefined: NULLS,
  number: NUMBERS,
  bigint: NUMBERS,
  decimal: NUMBERS,
  string: STRINGS,
  object: OBJECTS,
  array: ARRAYS,
  bytes: BYTES,
  boolean: BOOLEANS,
  date: DATES,
  instant: 9,
  zoneddatetime: 10,
  plaindatetime: 11,
  plaindate: 12,
  plaintime: 13,
  plainyearmonth: 14,
  duration: 15,
};

interface Classified {
  readonly rank: number;
  /** ECSON tag, for OTHER_TAGS. */
  readonly tag: string;
}

// The ECSON tag of a host value the UnQuery types do not rank: the tag of an UnknownTag, or the single key of the
// typed value the codec encodes it to (SORTING_TYPES). Undefined outside the ECSON model of the codec.
function tagOf(value: unknown, codec: Codec): string | undefined {
  if (value instanceof UnknownTag) return value.tag;
  try {
    const tree = codec.encode(value);
    return isTypedValue(tree) ? Object.keys(tree)[0] : undefined;
  } catch {
    return undefined;
  }
}

function classify(value: unknown, codec: Codec): Classified {
  const rank = RANK_BY_TYPE[typeOf(value)];
  if (rank !== undefined) return { rank, tag: "" };
  // UnknownTag (including an invalid `$numberDecimal`), `$regexp`, `$set`, `$map`, `$plainmonthday`, `$symbol`...
  const tag = tagOf(value, codec);
  if (tag === undefined) return { rank: OUT_OF_MODEL, tag: "" };
  // An UnknownTag with a listed tag (an invalid `$numberDecimal`, an `$oid` without @ecson/bson...) keeps the rank
  // of its tag; it has no UnQuery order, so it is unorderable within its type.
  return { rank: RANK_BY_TAG[tag] ?? OTHER_TAGS, tag };
}

const sign = (n: number): number => (n < 0 ? -1 : n > 0 ? 1 : 0);

// ORDER_STRINGS: by Unicode code point (UnQuery compares code points, not UTF-16 code units).
const compareText = (a: string, b: string): number => compareValues(a, b) as number;

/**
 * D270: the string comparison of a collation, the key transform of a UnQuery named collation then code point order
 * (UnQuery COLLATION_NAMED); a name this core cannot honour (a native collation of a Data source) fails with
 * UNSUPPORTED, rule SCHEMA_COLLATION_RESOLVE, never another order.
 */
function textComparator(collation: string | undefined): (a: string, b: string) => number {
  if (collation === undefined || collation === DEFAULT_COLLATION) return compareText;
  const key = collationKey(collation);
  if (key === undefined) {
    throw new CrudError("UNSUPPORTED", `strings cannot be sorted in memory under the collation "${collation}": only its Data source knows it`, { rule: "SCHEMA_COLLATION_RESOLVE", data: { collation } });
  }
  return (a, b) => compareText(key(a), key(b));
}

/**
 * D270: the sort keys with the collation the resolver declares for each key's Field, when not `exact`; `null` or a
 * resolver that answers nothing leaves the keys as they are.
 */
export function collatedKeys(keys: readonly SortKey[], resolver: CollationResolver | null): SortKey[] {
  if (resolver === null) return [...keys];
  return keys.map((key) => {
    const declared = resolver(key.path);
    if (declared === undefined || declared === DEFAULT_COLLATION) return key;
    return { ...key, collation: declared };
  });
}

// SORTING_SAME_TYPE: ECSON canonical serialization (CANONICAL_JCS) with the codec's types, by code point.
function canonical(value: unknown, codec: Codec): string {
  try {
    return codec.stringify(value, { canonical: true });
  } catch {
    return ""; // a value the codec cannot write at all (for example, cyclic): equal to any other such value
  }
}

const compareCanonical = (a: unknown, b: unknown, codec: Codec): number => compareText(canonical(a, codec), canonical(b, codec));

// Unorderable values (ORDER_UNORDERABLE) first within their type, compared among themselves by canonical
// serialization (SORTING_SAME_TYPE).
function compareWithUnorderable(
  a: unknown,
  b: unknown,
  codec: Codec,
  ordered: (x: unknown) => boolean,
  compare: (x: unknown, y: unknown) => number,
): number {
  const oa = ordered(a);
  const ob = ordered(b);
  if (!oa && !ob) return compareCanonical(a, b, codec);
  if (!oa) return -1;
  if (!ob) return 1;
  return compare(a, b);
}

// Numbers ------------------------------------------------------------------------------------------------

type Exact = { readonly infinite: -1 | 1 } | { readonly num: bigint; readonly den: bigint };

// The decimal text of a `$numberDecimal` value: an UnknownTag, or a host value (`Decimal128` of `@ecson/bson`)
// the codec encodes to the typed tree `{ "$numberDecimal": "<string>" }`. Core does not depend on the BSON type
// set: the codec reads it.
function decimalTextOf(value: unknown, codec: Codec): string | undefined {
  if (value instanceof UnknownTag) return value.tag === "$numberDecimal" && typeof value.value === "string" ? value.value : undefined;
  if (typeof value !== "object" || value === null) return undefined;
  try {
    const tree = codec.encode(value);
    if (!isTypedValue(tree) || Object.keys(tree)[0] !== "$numberDecimal") return undefined;
    const text = (tree as Record<string, unknown>)["$numberDecimal"];
    return typeof text === "string" ? text : undefined;
  } catch {
    return undefined;
  }
}

// The value of an orderable number of any numeric type, or undefined for NaN and invalid decimals
// (ORDER_UNORDERABLE, EQUALITY_DECIMAL).
function numericOf(value: unknown, codec: Codec): number | bigint | Decimal | undefined {
  if (typeof value === "number") return Number.isNaN(value) ? undefined : value;
  if (typeof value === "bigint") return value;
  const text = decimalTextOf(value, codec);
  if (text === undefined) return undefined; // an UnknownTag `$number` or `$bigint` (outside an allowlist): no numeric value known
  const decimal = parseDecimal(text);
  return decimal === undefined || decimal.kind === "nan" ? undefined : decimal;
}

const TEN = 10n;

// Exact rational value: every finite double is m / 2^k, every finite decimal is digits × 10^exp.
function exactOf(value: number | bigint | Decimal): Exact {
  if (typeof value === "bigint") return { num: value, den: 1n };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return { infinite: value < 0 ? -1 : 1 };
    let scaled = value;
    let k = 0;
    while (!Number.isInteger(scaled)) {
      scaled *= 2; // exact: a non-integer double has fewer than 53 integer bits
      k++;
    }
    return { num: BigInt(scaled), den: 1n << BigInt(k) };
  }
  if (value.kind === "infinity") return { infinite: value.negative ? -1 : 1 };
  if (value.kind !== "finite") throw new Error("NaN has no exact value");
  const digits = value.digits === "" ? 0n : BigInt(value.digits);
  const num = value.exp > 0 ? digits * TEN ** BigInt(value.exp) : digits;
  return { num: value.negative ? -num : num, den: value.exp < 0 ? TEN ** BigInt(-value.exp) : 1n };
}

function compareExact(a: Exact, b: Exact): number {
  const ia = "infinite" in a ? a.infinite : 0;
  const ib = "infinite" in b ? b.infinite : 0;
  if (ia !== 0 || ib !== 0) return sign(ia - ib);
  const x = a as { num: bigint; den: bigint };
  const y = b as { num: bigint; den: bigint };
  const left = x.num * y.den;
  const right = y.num * x.den;
  return left < right ? -1 : left > right ? 1 : 0;
}

// SORTING_TYPES: numbers of every type compared by numeric value, equal values equal for sorting (`1`, `1n`,
// `1.0` decimal and `-0` vs `0`). A double is compared by its exact binary value: `0.1` is greater than the
// decimal `0.1`.
function compareNumbers(a: unknown, b: unknown, codec: Codec): number {
  const x = numericOf(a, codec);
  const y = numericOf(b, codec);
  if (x === undefined || y === undefined) {
    if (x === undefined && y === undefined) return compareCanonical(a, b, codec);
    return x === undefined ? -1 : 1; // SORTING_SAME_TYPE: NaN and invalid decimals first
  }
  if ((typeof x === "number" || typeof x === "bigint") && (typeof y === "number" || typeof y === "bigint")) {
    // ECMAScript compares a bigint and a number by their mathematical values, exactly.
    return (x as number) < (y as number) ? -1 : (x as number) > (y as number) ? 1 : 0;
  }
  return compareExact(exactOf(x), exactOf(y));
}

// The comparator ---------------------------------------------------------------------------------------

const orderable = (value: unknown): boolean => compareValues(value, value) !== undefined;

function compareArrays(a: readonly unknown[], b: readonly unknown[], codec: Codec): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const c = compareWith(a[i], b[i], codec);
    if (c !== 0) return c;
  }
  return sign(a.length - b.length); // SORTING_SAME_TYPE: a prefix comes first
}

/**
 * The total order of sorted values (SORTING_NULLS, SORTING_TYPES, SORTING_SAME_TYPE): -1, 0 or 1. `null`, missing
 * (`MISSING`) and `undefined` are the lowest and equal among themselves; then numbers, strings, objects, arrays,
 * `$bytes`, `$oid`, booleans, `$date`, the ordered Temporal types, `$duration`, other ECSON types by tag. Tags and
 * canonical serializations come from `options.codec` (see `SortOptions`).
 */
export function compareSortValues(a: unknown, b: unknown, options: SortOptions = {}): number {
  return compareWith(a, b, options.codec ?? DEFAULT_CODEC, textComparator(options.collation));
}

function compareWith(a: unknown, b: unknown, codec: Codec, text: (a: string, b: string) => number = compareText): number {
  const ca = classify(a, codec);
  const cb = classify(b, codec);
  if (ca.rank !== cb.rank) return ca.rank < cb.rank ? -1 : 1;
  switch (ca.rank) {
    case NULLS:
      return 0;
    case NUMBERS:
      return compareNumbers(a, b, codec);
    case STRINGS:
      return text(a as string, b as string); // D270: under the key's collation; code point order for exact
    case ARRAYS:
      return compareArrays(a as unknown[], b as unknown[], codec);
    case BOOLEANS:
      return a === b ? 0 : a === false ? -1 : 1; // SORTING_SAME_TYPE: false before true
    case OTHER_TAGS: {
      const byTag = compareText(ca.tag, cb.tag); // SORTING_TYPES: other ECSON types ordered by tag
      return byTag !== 0 ? byTag : compareCanonical(a, b, codec);
    }
    case OBJECTS: // SORTING_SAME_TYPE: objects by canonical serialization
    case BYTES: // UnQuery does not order `$bytes` or `$oid` (ORDER_TYPES)
    case OIDS:
    case OUT_OF_MODEL:
      return compareCanonical(a, b, codec);
    default: {
      // `$date`, Temporal types and `$duration`: the UnQuery order (ORDER_TEMPORAL), unorderable values first
      // (ORDER_UNORDERABLE: invalid `$date`, `$duration` with calendar units, annotated calendars...).
      const ordered = (x: unknown): boolean => !(x instanceof UnknownTag) && orderable(x);
      return compareWithUnorderable(a, b, codec, ordered, (x, y) => compareValues(x, y) ?? compareCanonical(x, y, codec));
    }
  }
}

/** `follow` met an array where the path goes on with a name (SORTING_ARRAY_PATH). */
const CROSSED: unique symbol = Symbol("crossed");

/**
 * The value at a sort path (SORTING_ARRAY_PATH, D112): a name follows an own property of a plain object; an index
 * (UnQuery PATH_INDEX) selects the element of an array, and gives `MISSING` on anything else or out of range; a name
 * after an array (UnQuery PATH_ARRAYS without an index) gives `CROSSED`; any other value in the middle gives `MISSING`.
 * A path that ends at an array gives the whole array.
 */
function follow(resource: Resource, path: SortPath): unknown {
  let value: unknown = resource;
  for (const element of path) {
    if (typeof element === "number") {
      if (!Array.isArray(value) || element >= value.length) return MISSING;
      value = value[element];
    } else if (Array.isArray(value)) return CROSSED;
    else if (typeOf(value) !== "object" || !Object.hasOwn(value as object, element)) return MISSING;
    else value = (value as Record<string, unknown>)[element];
  }
  return value;
}

/**
 * The value at a field path of a Resource, or `MISSING`, as sorting reads it (SORTING_ARRAY_PATH, D112): names follow
 * own properties of plain objects, indexes select array elements (`MISSING` on a non-array or out of range), and a
 * path that crosses an array without an index gives `MISSING`, never an element of the array.
 */
export function getPath(resource: Resource, path: SortPath): unknown {
  const value = follow(resource, path);
  return value === CROSSED ? MISSING : value;
}

/** True when the path crosses an array of the Resource without an index, so it sorts as missing (SORTING_ARRAY_PATH). */
export function crossesArray(resource: Resource, path: SortPath): boolean {
  return follow(resource, path) === CROSSED;
}

/** The `SORT_ARRAY_PATH` Warning for a sort path, written as a field list item in `field` (SORTING_ARRAY_PATH). */
export function sortArrayPathWarning(path: SortPath): Warning {
  const field = formatFieldPath(path);
  return { code: "SORT_ARRAY_PATH", message: `the sort path ${field} crosses an array without an index, so it sorts as a missing value`, field };
}

/**
 * The `SORT_ARRAY_PATH` Warnings of a sort (SORTING_ARRAY_PATH, D112): one for each distinct key path that crosses an
 * array in at least one of the Resources, in key order. A provider that sorts passes every matched Resource, not
 * only the page, and reports these once per operation.
 */
export function sortArrayPathWarnings(resources: Iterable<Resource>, keys: readonly SortKey[]): Warning[] {
  const paths: SortPath[] = [];
  for (const key of keys) if (key.path.length > 1 && !paths.some((p) => samePath(p, key.path))) paths.push(key.path);
  if (paths.length === 0) return [];
  const crossing = new Set<SortPath>();
  for (const resource of resources) {
    for (const path of paths) if (!crossing.has(path) && crossesArray(resource, path)) crossing.add(path);
    if (crossing.size === paths.length) break;
  }
  return paths.filter((path) => crossing.has(path)).map(sortArrayPathWarning);
}

/**
 * A comparator for `Array.prototype.sort` (SORTING_FIELD_LIST): each key in order, descending keys reversed, so
 * that `null` and missing values come first in ascending order and last in descending order (SORTING_NULLS). Values
 * are read with `getPath` (SORTING_ARRAY_PATH). `options.codec` as in `compareSortValues`.
 */
export function compareResources(keys: readonly SortKey[], options: SortOptions = {}): (a: Resource, b: Resource) => number {
  const codec = options.codec ?? DEFAULT_CODEC;
  const texts = keys.map((key) => textComparator(key.collation ?? options.collation)); // D270: checked before any comparison
  return (a, b) => {
    for (const [i, key] of keys.entries()) {
      const c = compareWith(getPath(a, key.path), getPath(b, key.path), codec, texts[i]);
      if (c !== 0) return key.direction === "desc" ? -c : c;
    }
    return 0;
  };
}
