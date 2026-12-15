// Search Query filters (SEARCH_QUERY_UNQUERY): the UnQuery model as a MongoDB `$match` document, translated by
// `@unquery/mongodb`, exactly or not at all (UnQuery PROVIDER_EXACT_OR_FAIL). The translator knows MongoDB's query
// language, including MongoDB's comparison across numeric types, which it restricts by construction to the operand's
// BSON types (its D53; D224); this file adds what only the provider knows: how values are stored (D192, D193), where
// the Resource ID is kept (D194), and the few places where MongoDB reads an operand as something else than a value.

import { assertOperators, CrudError, mapUnQueryError, tagOf } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { and, checkCondition, COLLATION_OPERATORS, type Condition, evaluate, type Filter, forEachCondition, formatPath, nor, not, type Operator, or, type Path, UnQueryError } from "@unquery/core";
import { encodeOperand, toMongoQuery, type MongoCollation } from "@unquery/mongodb";
import { BSON, DBRef, Decimal128, Double, Int32, Long, Timestamp, type Document } from "mongodb";
import { nativeValue, toBson } from "./values.ts";

export interface TranslateOptions {
  /** D194: the Collection's key is composite at the top level, so `_id` is hidden and no Field of its Resources. */
  readonly hiddenId?: boolean;
  /** Who refuses an operator outside `operators` (the provider's name). */
  readonly implementation?: string;
  /**
   * D270 (Schema SCHEMA_COLLATION_RESOLVE): the declared collation of a Field, for the conditions that name none.
   * Given to `@unquery/mongodb`, which chooses the one collation option of the query (UnQuery D63).
   */
  readonly collation?: (path: readonly (string | number)[]) => string | undefined;
}

/** The translated filter: the `$match` document. */
export interface TranslatedFilter {
  readonly match: Document;
  /**
   * D270: the one collation option the query runs under: `{ locale: "simple" }` (binary, `exact`) or the native
   * `mongodb:<locale>[/<strength>]` every text condition resolved to (UnQuery COLLATION_RESOLVE, D63).
   */
  readonly collation: MongoCollation;
  /**
   * D270: whether a condition compares strings (an operator a collation applies to, with a string in its operand):
   * then `collation` is the filter's choice, `exact` included, and a sort key under another collation conflicts.
   */
  readonly textual: boolean;
}

// Whether a comparison with `operand` reads a string, as `@unquery/mongodb` decides it (a collation changes nothing otherwise).
function involvesText(operand: unknown, depth = 0): boolean {
  if (typeof operand === "string") return true;
  if (depth > 64 || typeof operand !== "object" || operand === null) return false;
  const proto: unknown = Object.getPrototypeOf(operand);
  const values = Array.isArray(operand) ? operand : proto === Object.prototype || proto === null ? Object.values(operand) : [];
  return values.some((v) => involvesText(v, depth + 1));
}

/** D270: whether a condition of `filter`, inside `elemMatch` operands too, compares strings under a collation. */
export function comparesText(filter: Filter): boolean {
  let found = false;
  forEachCondition(filter, (c) => {
    if (found) return;
    if (c.op === "elemMatch") found = comparesText(c.operand as Filter);
    else if (COLLATION_OPERATORS.has(c.op) && involvesText(c.operand)) found = true;
  });
  return found;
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

/**
 * The `$match` document of a filter (SEARCH_QUERY_UNQUERY), exact by itself (D224: no read of the data can make it
 * fail). `operators` first (UNSUPPORTED,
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
    const query = toMongoQuery(exact, { ecson: codec, nativeValue, ...(options.collation === undefined ? {} : { collation: options.collation }) });
    const match = BSON.EJSON.deserialize(query.filter, { relaxed: false });
    return Object.freeze({ match, collation: query.collation, textual: comparesText(exact) });
  } catch (error) {
    if (error instanceof UnQueryError) throw mapUnQueryError(error);
    throw error;
  }
}
