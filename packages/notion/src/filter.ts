// D302 to D305: the UnQuery filter of a `find` as a Notion query filter, exactly or not at all (D287,
// PROVIDER_EXACT_OR_FAIL). Each node folds to true, to false or to a Notion filter; a negation is pushed down to the
// conditions (De Morgan), and a condition whose complement Notion cannot state exactly is UNSUPPORTED. A result of
// false is a plan that reads nothing; true is no filter. Notion takes compound filters two levels deep and 100 filters
// per compound (P16): a deeper or wider result is UNSUPPORTED.
//
// What each stored value can be (D282, D285) decides the translation:
// - checkbox, select and status hold a value from a finite set (the two booleans; the options, and null for select): a
//   condition is evaluated on each by the UnQuery evaluator, under the condition's collation, and becomes the options
//   it accepts (`equals` each, or `does_not_equal` each of the ones it refuses).
// - multi_select holds an array of options: a condition on its elements becomes `contains` each option an element
//   matches.
// - number: `equals` and the four orders natively; a value can be null (`is_empty`), so the complement of an order also
//   accepts the empty values.
// - title, rich_text, url, email, phone_number hold text, and Notion compares text ignoring case and trailing spaces
//   (P2): its comparisons run only under the native collation `notion` (D303), never under `exact` or the named ones.
// - date: only null and not null (`is_empty`, `is_not_empty`); Notion's date conditions mix date-only and datetime
//   values (D287).
// Everything else folds by the value types alone (a string never equals a number), or is UNSUPPORTED.

import { assertOperators, mapUnQueryError } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import {
  checkCondition,
  createMatcher,
  DEFAULT_COLLATION,
  forEachCondition,
  isNamedCollation,
  LIKE_ANY,
  LIKE_ONE,
  likeTokens,
  foldCase,
  typeOf,
  unsupportedCollation,
  UnQueryError,
  type Condition,
  type Filter,
  type Operator,
  type ValueType,
} from "@unquery/core";
import type { Catalog, Property } from "./catalog.ts";
import { parseId } from "./ids.ts";

/** D303: the native collation of this provider: Notion's own text comparison (case and trailing spaces ignored, P2). */
export const NOTION_COLLATION = "notion";

/** P16: Notion's compound filters: two levels deep, 100 filters each. */
const MAX_DEPTH = 2;
const MAX_ITEMS = 100;

/** Who refuses, in the messages of `@unquery/core`. */
const IMPLEMENTATION = "the Notion provider";

/** One Notion filter condition: `{ property, [type]: { [op]: value } }`. */
interface Leaf {
  readonly kind: "leaf";
  readonly property: Property;
  /** The key of the condition: the property type (`unique_id` for the ID). */
  readonly type: string;
  readonly op: string;
  readonly value: unknown;
}

interface Compound {
  readonly kind: "and" | "or";
  readonly items: readonly Expr[];
}

type Expr = boolean | Leaf | Compound;

/** What `translateFilter` needs besides the filter. */
export interface FilterContext {
  readonly catalog: Catalog;
  readonly codec: Codec;
  readonly operators: ReadonlySet<Operator>;
  /** The declared collation of a Field (`request.collation`, D270). */
  readonly collation?: ((path: readonly (string | number)[]) => string | undefined) | undefined;
  /** The provider's name, in the messages. */
  readonly implementation?: string;
}

/** The translated filter: always true (no filter), never true (nothing to read), or a Notion filter. */
export type TranslatedFilter = { readonly kind: "all" } | { readonly kind: "none" } | { readonly kind: "filter"; readonly filter: Record<string, unknown> };

const TEMPORAL: ReadonlySet<ValueType> = new Set(["date", "instant", "zoneddatetime", "plaindatetime", "plaindate", "plaintime", "plainyearmonth", "plainmonthday"]);
const NUMERIC: ReadonlySet<ValueType> = new Set(["number", "bigint", "decimal"]);
/** Values whose comparison the provider cannot foresee (a caller's extension type, an unknown tag): never folded. */
const OPAQUE: ReadonlySet<ValueType> = new Set(["other", "unknown-tag"]);
const TEXT_TYPES: ReadonlySet<string> = new Set(["title", "rich_text", "url", "email", "phone_number"]);

const unsupported = (message: string, path: readonly (string | number)[]): never => {
  throw new UnQueryError("PROVIDER_EXACT_OR_FAIL", "translation", `${path.map(String).join(".") || "the filter"}: ${message}`, path as (string | number)[]);
};

const leaf = (property: Property, type: string, op: string, value: unknown = true): Leaf => ({ kind: "leaf", property, type, op, value });

function and(items: readonly Expr[]): Expr {
  const kept: Expr[] = [];
  for (const item of items) {
    if (item === false) return false;
    if (item === true) continue;
    if (typeof item === "object" && item.kind === "and") kept.push(...item.items);
    else kept.push(item);
  }
  return kept.length === 0 ? true : kept.length === 1 ? (kept[0] as Expr) : { kind: "and", items: kept };
}

function or(items: readonly Expr[]): Expr {
  const kept: Expr[] = [];
  for (const item of items) {
    if (item === true) return true;
    if (item === false) continue;
    if (typeof item === "object" && item.kind === "or") kept.push(...item.items);
    else kept.push(item);
  }
  return kept.length === 0 ? false : kept.length === 1 ? (kept[0] as Expr) : { kind: "or", items: kept };
}

/** The ordering conditions of a number, and the one each is the complement of (before the empty values). */
const COMPLEMENT_ORDER: Readonly<Record<string, string>> = {
  greater_than: "less_than_or_equal_to",
  greater_than_or_equal_to: "less_than",
  less_than: "greater_than_or_equal_to",
  less_than_or_equal_to: "greater_than",
};

/**
 * The complement of a condition (P3: Notion's negative conditions match the empty values, as the complement must).
 * `starts_with` and `ends_with` have none.
 */
function negateLeaf(l: Leaf, path: readonly (string | number)[]): Expr {
  switch (l.op) {
    case "equals":
      if (l.type === "checkbox") return leaf(l.property, l.type, "equals", !(l.value as boolean));
      return leaf(l.property, l.type, "does_not_equal", l.value);
    case "does_not_equal":
      return leaf(l.property, l.type, "equals", l.value);
    case "contains":
      return leaf(l.property, l.type, "does_not_contain", l.value);
    case "does_not_contain":
      return leaf(l.property, l.type, "contains", l.value);
    case "is_empty":
      return leaf(l.property, l.type, "is_not_empty");
    case "is_not_empty":
      return leaf(l.property, l.type, "is_empty");
    default: {
      const order = COMPLEMENT_ORDER[l.op];
      // A number's order never matches an empty value, so its complement adds them.
      if (order !== undefined) return or([leaf(l.property, l.type, order, l.value), leaf(l.property, l.type, "is_empty")]);
      return unsupported(`Notion has no condition for the complement of ${l.op} on ${l.type} (D302)`, path);
    }
  }
}

function negate(expr: Expr, path: readonly (string | number)[]): Expr {
  if (typeof expr === "boolean") return !expr;
  if (expr.kind === "leaf") return negateLeaf(expr, path);
  const items = expr.items.map((item) => negate(item, path));
  return expr.kind === "and" ? or(items) : and(items);
}

/** A condition without the collation it names, for the evaluator when no text is compared. */
function bare(c: Condition, op: Operator = c.op, operand: unknown = c.operand): Condition {
  return { type: "condition", path: c.path, op, operand };
}

class Translator {
  readonly #ctx: FilterContext;
  readonly #catalog: Catalog;
  /** A stored date as the codec reads it, for folding by type. */
  readonly #dateSample: unknown;

  constructor(ctx: FilterContext) {
    this.#ctx = ctx;
    this.#catalog = ctx.catalog;
    this.#dateSample = ctx.codec.decode({ $plaindate: "2000-01-01" } as never);
  }

  translate(filter: Filter, negated: boolean): Expr {
    switch (filter.type) {
      case "condition": {
        const expr = this.#condition(filter);
        return negated ? negate(expr, filter.path) : expr;
      }
      case "not":
        return this.translate(filter.filter, !negated);
      case "and":
      case "or":
      case "nor": {
        // nor is not(or): its items negated under and.
        const flip = filter.type === "nor" ? !negated : negated;
        const items = filter.filters.map((f) => this.translate(f, flip));
        const conjunction = filter.type === "and" ? !negated : filter.type === "or" ? negated : !negated;
        return conjunction ? and(items) : or(items);
      }
      default:
        throw new TypeError(`unknown filter node ${String((filter as { type?: unknown }).type)}`);
    }
  }

  /** The collation a condition compares strings under (COLLATION_RESOLVE): its own, else the Field's, else exact. */
  #collationOf(c: Condition): string {
    return c.collation ?? this.#ctx.collation?.(c.path) ?? DEFAULT_COLLATION;
  }

  /** Whether the condition holds on a document, by the UnQuery evaluator; `collation` only for the named ones. */
  #holds(c: Condition, doc: unknown, collation?: string): boolean {
    const options = { ecson: this.#ctx.codec, ...(collation === undefined ? {} : { collation: () => collation }) };
    return createMatcher(bare(c), options)(doc);
  }

  #condition(c: Condition): Expr {
    // OPS_CORE: `ne` is the complement of `eq`, `in` the disjunction of `eq` over its list, `nin` its complement.
    switch (c.op) {
      case "ne":
        return negate(this.#condition({ ...c, op: "eq" }), c.path);
      case "in":
        return or((c.operand as unknown[]).map((value) => this.#condition({ ...c, op: "eq", operand: value })));
      case "nin":
        return negate(this.#condition({ ...c, op: "in" }), c.path);
    }
    const [first] = c.path;
    if (first === "_meta") return unsupported("filters on the Metadata are not supported by this provider (D302)", c.path);
    if (first === "_id") return this.#id(c);
    const property = typeof first === "string" ? this.#catalog.byName.get(first) : undefined;
    // D304: a Field without a property is missing in every Resource.
    if (property === undefined) return this.#holds(c, {});
    if (property.role !== "field") return unsupported(`the property ${JSON.stringify(property.name)} (${property.type}) is not a Field this provider filters on (D304)`, c.path);
    if (property.type === "relation") {
      // D306: present in every Resource; Notion filters a relation by page IDs, which the provider does not translate in a query.
      if (c.op === "exists" && c.path.length === 1) return c.operand === true;
      return unsupported("filters on a relation are not supported by this provider (D306)", c.path);
    }
    if (c.path.length > 1) {
      // A path below a scalar is missing in every Resource; below an array it depends on the elements.
      if (property.type === "multi_select") return unsupported("paths below a multi_select value are not supported (D302)", c.path);
      return this.#holds(c, {});
    }
    // Every Field property is read, so the Field is present in every Resource (D285).
    if (c.op === "exists") return c.operand === true;
    switch (property.type) {
      case "checkbox":
        return this.#enumerated(c, property, [false, true]);
      case "select":
        return this.#enumerated(c, property, [...property.options, null]);
      case "status":
        return this.#enumerated(c, property, [...property.options]);
      case "multi_select":
        return this.#multiSelect(c, property);
      default:
        return this.#scalar(c, property);
    }
  }

  /** D304: `_id` is the `unique_id` number; with the page ID as the ID, UNSUPPORTED. */
  #id(c: Condition): Expr {
    if (c.op === "exists") return c.operand === true;
    const property = this.#catalog.uniqueId;
    if (property === undefined) return unsupported("the Resource ID is the page ID, which Notion does not filter on (D304)", c.path);
    if (c.path.length > 1) return this.#holds(c, {});
    if (c.op !== "eq") return unsupported(`${c.op} on the Resource ID is not supported: Notion orders its IDs numerically (D304)`, c.path);
    const value = c.operand;
    if (typeof value !== "string") {
      if (OPAQUE.has(typeOf(value))) return unsupported("the operand has a type this provider cannot compare", c.path);
      return false; // the ID is a string, never null
    }
    const collation = this.#collationOf(c);
    if (collation !== DEFAULT_COLLATION) return unsupported(`the Resource ID is compared exactly; the collation ${JSON.stringify(collation)} is not supported on it (D304)`, c.path);
    const parsed = parseId(value, this.#catalog);
    if (parsed === undefined || !("number" in parsed)) return false;
    return leaf(property, "unique_id", "equals", parsed.number);
  }

  /** Whether Notion's option matching (P7: loose) could confuse two options of `property`. */
  #ambiguous(property: Property): boolean {
    const seen = new Set<string>();
    for (const option of property.options) {
      const key = foldCase(option.normalize("NFC").trim());
      if (seen.has(key)) return true;
      seen.add(key);
    }
    return false;
  }

  /** The collation the options of `property` are compared under: a named one, the evaluator knows it. */
  #optionCollation(c: Condition, property: Property): string {
    const collation = this.#collationOf(c);
    if (!isNamedCollation(collation)) throw unsupportedCollation(collation, IMPLEMENTATION, c.path);
    if (this.#ambiguous(property)) return unsupported(`two options of ${JSON.stringify(property.name)} differ only in case or spaces, which Notion's conditions do not tell apart (P7)`, c.path);
    return collation;
  }

  /** checkbox, select, status: the stored values a condition accepts, out of the finite `domain`. */
  #enumerated(c: Condition, property: Property, domain: readonly (string | boolean | null)[]): Expr {
    const collation = property.type === "checkbox" ? undefined : this.#optionCollation(c, property);
    const name = property.name;
    const accepted = domain.filter((value) => this.#holds(c, { [name]: value }, collation));
    const refused = domain.filter((value) => !accepted.includes(value));
    const equals = (value: string | boolean | null): Expr => (value === null ? leaf(property, property.type, "is_empty") : leaf(property, property.type, "equals", value));
    if (refused.length < accepted.length) return negate(or(refused.map(equals)), c.path);
    return or(accepted.map(equals));
  }

  /** multi_select: an array of options; a condition on its elements is `contains` each option an element matches. */
  #multiSelect(c: Condition, property: Property): Expr {
    const name = property.name;
    const contains = (option: string): Leaf => leaf(property, "multi_select", "contains", option);
    switch (c.op) {
      case "size":
        if (c.operand === 0) return leaf(property, "multi_select", "is_empty");
        return unsupported("Notion cannot count the options of a multi_select value (D302)", c.path);
      case "elemMatch":
        return unsupported("elemMatch on a multi_select value is not supported (D302)", c.path);
      case "all": {
        const collation = this.#optionCollation(c, property);
        const wanted = c.operand as unknown[];
        return and(wanted.map((w) => or(property.options.filter((o) => this.#holds({ ...c, operand: [w] }, { [name]: [o] }, collation)).map(contains))));
      }
      case "eq":
        if (Array.isArray(c.operand)) {
          if (c.operand.length === 0) return leaf(property, "multi_select", "is_empty");
          return unsupported("Notion cannot compare a whole multi_select value (D302)", c.path);
        }
        break;
    }
    const collation = this.#optionCollation(c, property);
    // The condition holds on an array of options when it holds on one of its elements (PATH_ARRAY_VALUE).
    return or(property.options.filter((o) => this.#holds(c, { [name]: [o] }, collation)).map(contains));
  }

  /** number, date and the text types. */
  #scalar(c: Condition, property: Property): Expr {
    const type = property.type;
    const value = c.operand;
    const valueType = typeOf(value);
    const nullable = type !== "title" && type !== "rich_text";
    switch (c.op) {
      case "eq":
        if (value === null) return nullable ? leaf(property, type, "is_empty") : false;
        if (value === undefined) return false; // eq undefined is a missing Field (NULL_UNDEFINED_OPERAND)
        if (type === "number" && valueType === "number") return leaf(property, type, "equals", value);
        if (TEXT_TYPES.has(type) && valueType === "string") return this.#textEquals(c, property, value as string);
        break;
      case "gt":
      case "gte":
      case "lt":
      case "lte":
        if (type === "number" && valueType === "number") return leaf(property, type, ({ gt: "greater_than", gte: "greater_than_or_equal_to", lt: "less_than", lte: "less_than_or_equal_to" } as const)[c.op], value);
        if (TEXT_TYPES.has(type) && valueType === "string") return unsupported(`Notion has no order on ${type} values (D302)`, c.path);
        break;
      case "like":
        if (TEXT_TYPES.has(type)) return this.#textLike(c, property, value as string);
        break;
      case "regex":
        if (TEXT_TYPES.has(type)) return unsupported("Notion has no regular expressions (D302)", c.path);
        break;
      case "all":
      case "size":
      case "elemMatch":
        return false; // ARRAY_SET_ARRAYS_ONLY: the value is never an array
    }
    return this.#byType(c, property);
  }

  /**
   * A condition whose operand no stored value of `property` can compare with (a string on a number, a number on a
   * text): its result depends on the type of the stored value only, so the evaluator gives it on one value of each.
   */
  #byType(c: Condition, property: Property): Expr {
    const type = property.type;
    const family: ReadonlySet<ValueType> = type === "number" ? NUMERIC : type === "date" ? TEMPORAL : new Set(["string"]);
    // The operand is one value (`in` and `nin` are expanded): an array or an object never equals nor orders with a scalar.
    const operandType = typeOf(c.operand);
    if (OPAQUE.has(operandType)) return unsupported("the operand has a type this provider cannot compare", c.path);
    if (family.has(operandType)) {
      if (type === "date") return unsupported("Notion's date conditions mix date-only and datetime values: only null and not null are supported on a date (D302)", c.path);
      return unsupported(`${c.op} with this operand is not supported on a ${type} property (D302)`, c.path);
    }
    const sample = type === "number" ? 0 : type === "date" ? this.#dateSample : "x";
    const name = property.name;
    const onValue = this.#holds(c, { [name]: sample });
    if (type === "title" || type === "rich_text") return onValue;
    const onNull = this.#holds(c, { [name]: null });
    if (onValue === onNull) return onValue;
    return leaf(property, type, onNull ? "is_empty" : "is_not_empty");
  }

  /** D303: text comparisons run under the `notion` collation only (P2), except the empty string. */
  #textCollation(c: Condition): string {
    const collation = this.#collationOf(c);
    if (collation !== NOTION_COLLATION && !isNamedCollation(collation)) throw unsupportedCollation(collation, IMPLEMENTATION, c.path);
    return collation;
  }

  #textEquals(c: Condition, property: Property, value: string): Expr {
    const collation = this.#textCollation(c);
    if (value === "") {
      // `equals ""` is no condition in Notion (P2). A string folds to "" only when it is "", except under
      // case-accent-insensitive, where a string of marks alone does.
      if (collation === "case-accent-insensitive") return unsupported('"" under case-accent-insensitive also matches strings of marks alone, which Notion cannot tell (D303)', c.path);
      // P12: url, email and phone_number never hold "" (an empty value is null).
      return property.type === "title" || property.type === "rich_text" ? leaf(property, property.type, "is_empty") : false;
    }
    if (collation !== NOTION_COLLATION) return unsupported(`Notion compares text ignoring case and trailing spaces; the collation ${JSON.stringify(collation)} is not supported on ${property.type}: declare the collation "notion" (D303)`, c.path);
    return leaf(property, property.type, "equals", value);
  }

  #textLike(c: Condition, property: Property, pattern: string): Expr {
    const tokens = likeTokens(pattern) as number[];
    if (tokens.includes(LIKE_ONE)) return unsupported("Notion has no condition for _ in a like pattern (D303)", c.path);
    const runs: string[] = [];
    let run: number[] | undefined;
    for (const token of tokens) {
      if (token === LIKE_ANY) {
        if (run !== undefined) runs.push(String.fromCodePoint(...run));
        run = undefined;
      } else (run ??= []).push(token);
    }
    if (run !== undefined) runs.push(String.fromCodePoint(...run));
    const anyFirst = tokens[0] === LIKE_ANY;
    const anyLast = tokens.at(-1) === LIKE_ANY;
    if (runs.length === 0) {
      if (tokens.length === 0) return this.#textEquals(c, property, "");
      // `%` alone matches every string: every text, and every url, email or phone_number that is not null.
      return property.type === "title" || property.type === "rich_text" ? true : leaf(property, property.type, "is_not_empty");
    }
    if (runs.length > 1) return unsupported("Notion has no condition for a like pattern with text between two %", c.path);
    const text = runs[0] as string;
    if (!anyFirst && !anyLast) return this.#textEquals(c, property, text);
    const collation = this.#textCollation(c);
    if (collation !== NOTION_COLLATION) return unsupported(`Notion compares text ignoring case; the collation ${JSON.stringify(collation)} is not supported on ${property.type}: declare the collation "notion" (D303)`, c.path);
    return leaf(property, property.type, anyFirst && anyLast ? "contains" : anyFirst ? "ends_with" : "starts_with", text);
  }
}

/** The Notion filter object of an expression (P16 limits checked by `checkShape`). */
function toNotion(expr: Leaf | Compound): Record<string, unknown> {
  if (expr.kind === "leaf") return { property: expr.property.id, [expr.type]: { [expr.op]: expr.value } };
  return { [expr.kind]: expr.items.map((item) => toNotion(item as Leaf | Compound)) };
}

/** P16: compound filters nest two levels deep, 100 filters each. */
function checkShape(expr: Leaf | Compound, depth = 0): void {
  if (expr.kind === "leaf") return;
  if (depth + 1 > MAX_DEPTH) unsupported(`the filter needs compound filters more than ${MAX_DEPTH} levels deep, which Notion does not take (D302)`, []);
  if (expr.items.length > MAX_ITEMS) unsupported(`the filter needs a compound filter of ${expr.items.length} conditions; Notion takes ${MAX_ITEMS} (D302)`, []);
  for (const item of expr.items) checkShape(item as Leaf | Compound, depth + 1);
}

/**
 * D302: the Notion filter of `filter` on `catalog`, in the order of D207: operators outside `operators` (UNSUPPORTED,
 * OPS_UNSUPPORTED_FAIL), the operands' own rules (INVALID_INPUT), then the translation (UNSUPPORTED with
 * `data.unqueryCode` for what Notion cannot do exactly). Pure.
 */
export function translateFilter(filter: Filter, ctx: FilterContext): TranslatedFilter {
  assertOperators(filter, ctx.operators, ctx.implementation);
  try {
    forEachCondition(filter, (c) => checkCondition(c, ctx.codec));
    const expr = new Translator(ctx).translate(filter, false);
    if (expr === true) return { kind: "all" };
    if (expr === false) return { kind: "none" };
    checkShape(expr);
    return { kind: "filter", filter: toNotion(expr) };
  } catch (error) {
    if (error instanceof UnQueryError) throw mapUnQueryError(error);
    throw error;
  }
}
