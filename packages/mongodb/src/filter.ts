// Search Query filters (SEARCH_QUERY_UNQUERY): the UnQuery model as a MongoDB `$match` document, translated by
// `@unquery/mongodb`, exactly or not at all (UnQuery PROVIDER_EXACT_OR_FAIL). The translator knows MongoDB's query
// language; this file adds what only the provider knows: how values are stored (D192, D193), where the Resource ID is
// kept (D194), and the few places where MongoDB reads an operand as something else than a value.

import { assertOperators, CrudError, mapUnQueryError, tagOf } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { and, checkCondition, evaluate, forEachCondition, formatPath, nor, not, or, UnQueryError, type Condition, type Filter, type Operator, type Path } from "@unquery/core";
import { encodeOperand, toMongoFilter } from "@unquery/mongodb";
import { BSON, DBRef, Decimal128, Double, Int32, Long, Timestamp, type Document } from "mongodb";
import { nativeValue, toBson } from "./values.ts";

export interface TranslateOptions {
  /** D194: the Collection's key is composite at the top level, so `_id` is hidden and no Field of its Resources. */
  readonly hiddenId?: boolean;
  /** Who refuses an operator outside `operators` (the provider's name). */
  readonly implementation?: string;
}

/**
 * A query whose first match means MongoDB would compare this filter across types (D208): the Collection must have no
 * document it matches, else the filter fails before any data is read (`execute`).
 */
export interface FilterGuard {
  /** The filter's Field (the outermost condition path), for the error. */
  readonly field: string;
  /** What the Field holds that MongoDB would match: `numeric` families or stored `regex` values. */
  readonly kind: "numeric" | "regex";
  readonly query: Document;
}

/** The translated filter: the `$match` document and the guards `execute` runs first. */
export interface TranslatedFilter {
  readonly match: Document;
  readonly guards: readonly FilterGuard[];
}

/** The UnQuery rule of the refusals made here (mapped like the translator's own, UNSUPPORTED with `data.unqueryCode`). */
const EXACT = "PROVIDER_EXACT_OR_FAIL";

function refuse(message: string, path: Path): UnQueryError {
  return new UnQueryError(EXACT, "translation", message, path);
}

const LOGICAL = { and, or, nor } as const;

/** `c` with another operator and operand. */
function withOp(c: Condition, op: Operator, operand: unknown): Condition {
  return Object.freeze({ ...c, op, operand });
}

/**
 * D194: with a top-level composite key the stored `_id` holds the canonical ID text, which no Resource has as a Field.
 * A condition whose path starts with `_id` sees a missing value in every Resource, so it is the constant the core
 * evaluator gives it on a Resource without Fields: `and([])` (every document) or `or([])` (none). Decision: folded
 * rather than refused, so the result is the one of `@crud-api/memory`; never compared with the hidden `_id`.
 */
function foldHiddenId(filter: Filter, codec: Codec): Filter {
  switch (filter.type) {
    case "condition":
      if (filter.path[0] !== "_id") return filter;
      return evaluate(filter, {}, { ecson: codec }) ? and([]) : or([]);
    case "not":
      return not(foldHiddenId(filter.filter, codec));
    default:
      return LOGICAL[filter.type](filter.filters.map((f) => foldHiddenId(f, codec)));
  }
}

/**
 * An element MongoDB does not take as a value in `$in` and `$nin`: a regular expression (there a pattern, matching
 * strings) or a reference in the `{ $rel }` form (refused: "cannot nest $ under $in").
 */
const notAValueInList = (value: unknown, codec: Codec): boolean => value instanceof RegExp || tagOf(value, codec) === "$rel";

/**
 * Rewrites what MongoDB would read otherwise into exact equivalents of the model (OPS_CORE: `in` is the `or` of `eq`
 * over its list, `nin` its complement; NULL_NE: `ne` is the complement of `eq`): `in`/`nin` elements of
 * `notAValueInList` become `eq` conditions, and `ne` with a regular expression (refused by MongoDB) `not(eq)`. Inside
 * an `elemMatch` value form the resulting `or` has no `$elemMatch` form, and the translator fails (ELEM_MATCH).
 */
function rewrite(filter: Filter, codec: Codec): Filter {
  switch (filter.type) {
    case "condition":
      return rewriteCondition(filter, codec);
    case "not":
      return not(rewrite(filter.filter, codec));
    default:
      return LOGICAL[filter.type](filter.filters.map((f) => rewrite(f, codec)));
  }
}

function rewriteCondition(c: Condition, codec: Codec): Filter {
  if (c.op === "elemMatch") return withOp(c, c.op, rewrite(c.operand as Filter, codec));
  if (c.op === "ne" && c.operand instanceof RegExp) return not(withOp(c, "eq", c.operand));
  if ((c.op === "in" || c.op === "nin") && Array.isArray(c.operand) && c.operand.some((v) => notAValueInList(v, codec))) {
    const list = c.operand as unknown[];
    const rest = list.filter((v) => !notAValueInList(v, codec));
    const any = or([...(rest.length > 0 ? [withOp(c, "in", rest)] : []), ...list.filter((v) => notAValueInList(v, codec)).map((v) => withOp(c, "eq", v))]);
    return c.op === "in" ? any : not(any);
  }
  return c;
}

/** BSON bytes of one driver value, so that two values compare as MongoDB stores them (types, key order, subtypes). */
const bsonBytes = (value: unknown): Uint8Array => BSON.serialize({ v: value });

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/**
 * D192, D193: an operand matches only what is stored with exactly its BSON form. The value as `prepareDocument`
 * stores it (`toBson`, failing where it would downgrade it or has no BSON form) must be, byte for byte, the
 * translator's operand; otherwise the filter fails (a binData of subtype 0, stored in its plain JSON form, a string
 * with a lone surrogate, which BSON would turn into U+FFFD).
 */
function checkOperand(value: unknown, c: Condition, codec: Codec): void {
  if (value === undefined) return; // NULL_UNDEFINED_OPERAND: translated as a missing field, not as a value
  let stored: unknown;
  try {
    stored = toBson(value, codec);
  } catch (error) {
    if (error instanceof CrudError) throw refuse(`this operand is not stored as it is, so it would not match exactly: ${error.message}`, c.path);
    throw error;
  }
  let operand: unknown;
  try {
    operand = BSON.EJSON.deserialize({ v: encodeOperand(value, { ecson: codec, nativeValue }) }, { relaxed: false }).v;
  } catch (error) {
    if (error instanceof UnQueryError && error.path === undefined) throw new UnQueryError(error.code, error.category, error.message, c.path);
    throw error;
  }
  if (!sameBytes(bsonBytes(stored), bsonBytes(operand))) throw refuse("this operand has another BSON form than the stored value, so it would not match exactly", c.path);
}

/**
 * The checks of one condition (and of the conditions of an `elemMatch` operand). Paths need none: the core already
 * refuses segments that are not well formed or hold control characters (U+0000 included), which BSON names cannot keep.
 */
function checkExact(c: Condition, codec: Codec): void {
  if (c.path.length > 1 && (c.op === "eq" || c.op === "ne" ? c.operand === null : (c.op === "in" || c.op === "nin") && (c.operand as unknown[]).includes(null))) {
    // NULL_EQ with PATH_ARRAYS: `{ "a.b": null }` matches neither `a: []` nor an `a` array with an element that is
    // not a document (`[1]`, `[null]`, `[[...]]`), whose `a.b` the model reads as missing (MongoDB 8).
    throw refuse("equality with null on a path of several segments has no exact MongoDB form", c.path);
  }
  switch (c.op) {
    case "eq":
    case "ne":
    case "gt":
    case "gte":
    case "lt":
    case "lte":
      checkOperand(c.operand, c, codec);
      return;
    case "in":
    case "nin":
    case "all":
      for (const value of c.operand as unknown[]) checkOperand(value, c, codec);
      return;
    case "like":
    case "regex": {
      const pattern = c.operand instanceof RegExp ? c.operand.source : c.operand;
      // BSON would write a lone surrogate as U+FFFD, a pattern for other strings.
      if (typeof pattern === "string" && !pattern.isWellFormed()) throw refuse("a pattern that is not well formed has no BSON form", c.path);
      return;
    }
    case "elemMatch":
      forEachCondition(c.operand as Filter, (x) => checkExact(x, codec));
      return;
    default:
      return; // exists, size: booleans and integers, encoded as they are
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Guards (D208). MongoDB compares int32, int64, double and Decimal128 as one family (`@unquery/mongodb` S14), where the model compares
// number, bigint and decimal apart (NO_COERCION); and its `$regex` also matches a stored BSON regular expression with
// the same pattern and options, where `like` and `regex` match strings only. Neither depends on the filter alone, so
// `prepare` lists, for each numeric operand value and each `like`/`regex`, the places where such a stored value would
// be compared, and `execute` fails if any document of the Collection holds one there (exact or fail, never
// approximated). Fields with one numeric type, the normal case, run natively.

/** A step into an operand's BSON value: an array element or a document member. */
type Step = { readonly elem: true } | { readonly member: string };

/** The `$type` aliases of the numeric BSON types MongoDB would match for an operand of this type: the other families. */
function otherFamilies(value: unknown): readonly string[] | undefined {
  if (value instanceof Int32 || value instanceof Double) return ["long", "decimal"]; // ECSON number
  if (value instanceof Timestamp) return undefined; // js-bson's Timestamp extends Long, but MongoDB never compares it with numbers
  if (value instanceof Long) return ["int", "double", "decimal"]; // bigint
  if (value instanceof Decimal128) return ["int", "long", "double"]; // decimal
  return undefined;
}

/** The numeric leaves of an operand's driver value, with their steps (DBRef ids at `$id`, MongoDB's own name). */
function numericLeaves(value: unknown, steps: readonly Step[], out: { steps: readonly Step[]; types: readonly string[] }[]): void {
  const types = otherFamilies(value);
  if (types !== undefined) out.push({ steps, types });
  else if (Array.isArray(value)) for (const element of value) numericLeaves(element, [...steps, { elem: true }], out);
  else if (value instanceof DBRef) numericLeaves(value.oid, [...steps, { member: "$id" }], out);
  else if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    for (const [name, member] of Object.entries(value)) numericLeaves(member, [...steps, { member: name }], out);
  }
}

/**
 * The query matching a document where `field` (dotted, through arrays as MongoDB's own paths) holds, at `steps`, a
 * value of one of `types`. It may match more than MongoDB would compare (a guard then refuses more), never less: a
 * candidate is the value or, for an array, its element, so an array step also looks one array level deeper; `$type`
 * on an array looks at its elements.
 */
function guardQuery(field: string, steps: readonly Step[], types: readonly string[], path: Path): Document {
  const [step, ...rest] = steps;
  if (step === undefined) return { [field]: { $type: [...types] } };
  if ("member" in step) return guardQuery(`${field}.${step.member}`, rest, types, path);
  return { $or: [{ [field]: { $elemMatch: elementQuery(rest, types, path) } }, { [field]: { $elemMatch: { $elemMatch: elementQuery(rest, types, path) } } }] };
}

/** The operand of an `$elemMatch` on the element at `steps`. */
function elementQuery(steps: readonly Step[], types: readonly string[], path: Path): Document {
  const [step, ...rest] = steps;
  if (step === undefined) return { $type: [...types] };
  if ("elem" in step) return { $elemMatch: elementQuery(rest, types, path) };
  // The document form names members as fields; MongoDB reads a `$` name there as an operator.
  if (step.member.startsWith("$")) throw refuse(`a numeric value under ${step.member} inside an array operand cannot be guarded against MongoDB's numeric comparison across types`, path);
  return guardQuery(step.member, rest, types, path);
}

/** The guards of one condition: queries relative to the document its path starts from (`field` is that path, dotted). */
function conditionGuards(c: Condition, field: string, prefix: readonly Step[], codec: Codec): { kind: FilterGuard["kind"]; query: Document }[] {
  const numeric = (operands: readonly unknown[]) =>
    operands.flatMap((operand) => {
      if (operand === undefined || operand === null) return [];
      const leaves: { steps: readonly Step[]; types: readonly string[] }[] = [];
      numericLeaves(BSON.EJSON.deserialize({ v: encodeOperand(operand, { ecson: codec, nativeValue }) }, { relaxed: false }).v, prefix, leaves);
      return leaves.map(({ steps, types }) => ({ kind: "numeric" as const, query: guardQuery(field, steps, types, c.path) }));
    });
  switch (c.op) {
    case "eq":
    case "ne":
    case "gt":
    case "gte":
    case "lt":
    case "lte":
      return numeric([c.operand]);
    case "in":
    case "nin":
    case "all":
      return numeric(c.operand as unknown[]);
    case "like":
    case "regex":
      return [{ kind: "regex", query: guardQuery(field, prefix, ["regex"], c.path) }];
    case "elemMatch": {
      const guards: { kind: FilterGuard["kind"]; query: Document }[] = [];
      forEachCondition(c.operand as Filter, (x) => {
        // Value form: conditions on the element itself, one step into the array. Document form: on its fields.
        if (x.path.length === 0) guards.push(...conditionGuards(x, field, [...prefix, { elem: true }], codec));
        else for (const guard of conditionGuards(x, x.path.join("."), [], codec)) guards.push({ kind: guard.kind, query: { [field]: { $elemMatch: guard.query } } });
      });
      return guards;
    }
    default:
      return []; // exists, size: no value compared
  }
}

/** The distinct guards of a filter (after folding and rewriting: a folded `_id` condition needs none). */
function filterGuards(filter: Filter, codec: Codec): FilterGuard[] {
  const guards = new Map<string, FilterGuard>();
  forEachCondition(filter, (c) => {
    const field = formatPath(c.path);
    for (const { kind, query } of conditionGuards(c, c.path.join("."), [], codec)) {
      const key = BSON.EJSON.stringify(query, { relaxed: false });
      if (!guards.has(key)) guards.set(key, Object.freeze({ field, kind, query }));
    }
  });
  return [...guards.values()];
}

/**
 * The `$match` document of a filter (SEARCH_QUERY_UNQUERY) and its guards (D208). `operators` first (UNSUPPORTED,
 * OPS_UNSUPPORTED_FAIL), then the operands' own rules, then the provider's exactness checks, then `@unquery/mongodb`
 * with the Server's codec and this provider's native forms (`nativeValue`). An `UnQueryError` becomes a `CrudError`
 * as in the core (`mapUnQueryError`: UNSUPPORTED for what MongoDB cannot do exactly, INVALID_INPUT for an invalid
 * operand). Pure.
 */
export function translateFilter(filter: Filter, codec: Codec, operators: ReadonlySet<Operator>, options: TranslateOptions = {}): TranslatedFilter {
  assertOperators(filter, operators, options.implementation);
  try {
    forEachCondition(filter, (c) => checkCondition(c, codec)); // invalid operands are INVALID_INPUT before anything else
    let exact = options.hiddenId === true ? foldHiddenId(filter, codec) : filter;
    exact = rewrite(exact, codec);
    forEachCondition(exact, (c) => checkExact(c, codec));
    const match = BSON.EJSON.deserialize(toMongoFilter(exact, { ecson: codec, nativeValue }), { relaxed: false });
    return Object.freeze({ match, guards: Object.freeze(filterGuards(exact, codec)) });
  } catch (error) {
    if (error instanceof UnQueryError) throw mapUnQueryError(error);
    throw error;
  }
}

/** The error of a guard that found a document (D208): UNSUPPORTED, as the translator's own refusals. */
export function guardError(guard: FilterGuard): CrudError {
  const what =
    guard.kind === "numeric"
      ? "numbers of several BSON numeric types (int, long, double, decimal), which MongoDB compares across types where the filter does not"
      : "stored regular expressions, which MongoDB's $regex also matches where like and regex match strings only";
  return new CrudError("UNSUPPORTED", `${guard.field}: the Field holds ${what}, so this filter cannot run exactly`, {
    rule: "SEARCH_QUERY_UNQUERY",
    data: { field: guard.field, unqueryCode: EXACT },
  });
}
