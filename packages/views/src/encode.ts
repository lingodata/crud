// D159: the encoders of the query formats. A value of a Parameter is inserted into a query template only through one of
// these, so it stays one value of the query and cannot become syntax (VIEW_TEMPLATE_ENCODING).
import { CrudError, isPlainObject, jsonTree } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { OpaqueTemporal } from "@ecson/core";

const RULE = "VIEW_TEMPLATE_ENCODING";

function refuse(message: string): never {
  throw new CrudError("INVALID_INPUT", `the value cannot be inserted into an UnQuery SQL query: ${message}`, { rule: RULE });
}

/**
 * S82: a plain object (also inside a list) has no encoding as one value in a JSON query: UnQuery JSON reads an object
 * with `@` keys as operators, and a native JSON query reads any object as structure. Checked on the host value, before
 * `jsonTree`, so ECSON typed values (a `Date`, a Decimal) stay values. INVALID_INPUT, rule VIEW_TEMPLATE_ENCODING.
 */
export function assertNoObject(value: unknown): void {
  if (Array.isArray(value)) {
    for (const element of value) assertNoObject(element);
    return;
  }
  if (isPlainObject(value)) throw new CrudError("INVALID_INPUT", "an object cannot be inserted into a JSON query: it would change the query", { rule: RULE });
}

/**
 * The JSON text of a value for a UnQuery JSON query template: `JSON.stringify` of its JSON tree (D141, ECSON form for
 * host values). A plain object is refused (`assertNoObject`).
 */
export function encodeJson(value: unknown, codec: Codec): string {
  assertNoObject(value);
  return JSON.stringify(jsonTree(value, codec));
}

const PLAIN_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The ISO text of a plain date value: an `OpaqueTemporal` of kind PlainDate or a native `Temporal.PlainDate`; `undefined` for anything else. */
function plainDateText(value: unknown): string | undefined {
  if (value instanceof OpaqueTemporal) return value.kind === "PlainDate" ? value.value : undefined;
  const native = (globalThis as { Temporal?: { PlainDate?: new (...args: never[]) => unknown } }).Temporal?.PlainDate;
  if (native !== undefined && value instanceof native) return String(value);
  return undefined;
}

function scalar(value: unknown): string {
  if (typeof value === "string") {
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) refuse(`a string with a control character (U+${code.toString(16).toUpperCase().padStart(4, "0")}) has no SQL literal`);
    }
    return `'${value.replaceAll("'", "''")}'`;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) refuse("a number that is not finite has no SQL literal");
    return String(value); // [-]digits[.digits][e[+-]digits]: the grammar of the UnQuery SQL number
  }
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (value instanceof Date) {
    const time = value.getTime();
    if (Number.isNaN(time)) refuse("an invalid Date has no SQL literal");
    const year = value.getUTCFullYear();
    if (year < 0 || year > 9999) refuse("a Date outside the years 0000 to 9999 has no SQL literal");
    return `TIMESTAMP '${value.toISOString()}'`;
  }
  const date = plainDateText(value);
  if (date !== undefined) {
    if (!PLAIN_DATE.test(date)) refuse("a plain date must be an ISO date (YYYY-MM-DD) without a calendar annotation");
    return `DATE '${date}'`;
  }
  if (value === null || value === undefined) refuse("a missing or null value has no SQL literal");
  if (Array.isArray(value)) refuse("a list inside a list has no SQL literal");
  refuse(`a value of type ${typeof value === "object" ? "object" : typeof value} has no SQL literal`);
}

/**
 * S84: the tag is the whole operand of `IN` or `NOT IN`, the only place where the UnQuery SQL grammar accepts a list:
 * the text before it ends with the keyword `IN` (any case, as the grammar reads keywords) and whitespace. The keyword
 * needs the boundary of the grammar: not preceded by a letter, a digit, `_` or `-`. `before` is the tail of the
 * rendered text (`renderText`), whitespace runs collapsed by `renderText`; a `NOT` before `IN` needs no check.
 */
function afterIn(before: string): boolean {
  return /(?:^|[^A-Za-z0-9_-])in[ \t\r\n]*$/i.test(before);
}

/**
 * The UnQuery SQL literal of a value (the `literal` rule of the SQL grammar): a string as `'...'` with `''` for a quote
 * (control characters U+0000 to U+001F and U+007F are refused), a number, the keywords `TRUE` and `FALSE`, a `Date` as
 * `TIMESTAMP '<ISO instant>'`, a plain date as `DATE '<ISO date>'`. A non-empty list of those is written as `('a', 'b')`
 * only right after `IN` or `NOT IN` (`before`, the rendered text before the tag, S84; VIEW_TEMPLATE_ENCODING); a list
 * anywhere else is refused, as are an empty list, a nested list and an item that is not a scalar. Anything else (an
 * object, a bigint, NaN, null) is INVALID_INPUT, rule VIEW_TEMPLATE_ENCODING. The renderer never calls it with `null` or
 * a missing value (S73).
 */
export function encodeSqlLiteral(value: unknown, before = ""): string {
  if (Array.isArray(value)) {
    if (!afterIn(before)) refuse("a list can only be inserted as the whole operand right after IN or NOT IN");
    if (value.length === 0) refuse("an empty list has no SQL literal");
    return `(${value.map((element) => scalar(element)).join(", ")})`;
  }
  return scalar(value);
}

const NAME = String.raw`([^\s{}!#^/>=&<][^\s{}]*)`;
const TRIPLE = new RegExp(String.raw`^\{\{\{\s*${NAME}\s*\}\}\}$`);
const SINGLE = new RegExp(String.raw`^\{\{&?\s*${NAME}\s*\}\}$`);

/** The name when the whole string is exactly one interpolation tag (`{{ name }}`, `{{{name}}}`, `{{&name}}`, dotted names), otherwise `null` (VIEW_TEMPLATE_OBJECT). */
export function exactTag(text: string): string | null {
  const match = TRIPLE.exec(text) ?? SINGLE.exec(text);
  return match === null ? null : (match[1] as string);
}
