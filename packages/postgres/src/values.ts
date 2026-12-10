// REPR_NATIVE_STORAGE, REPR_DOWNGRADE (D230): the exact mapping from the host values the core hands the provider
// (ECSON) to the text of PostgreSQL parameters, one column kind at a time. A value is written only into a column of its
// own model type, checked per value against what PostgreSQL would silently change (a `varchar(n)` truncating trailing
// spaces, `numeric(p,s)` rounding, `float4` rounding, an integer column rounding, a timestamp out of range): any of
// these fails UNSUPPORTED (rule REPR_NATIVE_STORAGE, `data.field`) before a statement is sent. Only `jsonb` downgrades
// (D233); a typed column never receives the plain JSON form of another type (S107).

import { tagOf } from "@crud-api/core";
import { UnknownTag, type Codec } from "@ecson/core";
import { parseDecimal } from "@unquery/core";
import { utcMillis } from "./decode.ts";
import { checkText, encodeJson, unsupported, type DowngradedField } from "./json.ts";
import { storesNull } from "./nulls.ts";
import { sqlTypeOf, type ColumnKind } from "./types.ts";

export { unsupported, type DowngradedField } from "./json.ts";

/** The ECSON tags PostgreSQL stores natively (D230): a typed column of their own, or the reference form in `jsonb` (D234). */
export const POSTGRES_NATIVE_TAGS: ReadonlySet<string> = Object.freeze(
  new Set(["$number", "$bigint", "$numberDecimal", "$date", "$bytes", "$plaindate", "$plaindatetime", "$plaintime", "$rel"]),
);

/** PostgreSQL's identifiers: longer names are truncated silently (NAMEDATALEN - 1). */
export const MAX_IDENTIFIER_BYTES = 63;

/** PostgreSQL's largest field value (1 GB). */
export const MAX_VALUE_BYTES = 1024 * 1024 * 1024 - 1;

const INT2 = 2 ** 15;
const INT4 = 2 ** 31;
const INT8_MIN = -(2n ** 63n);
const INT8_MAX = 2n ** 63n - 1n;

/** PostgreSQL's first timestamp and date: 4714-11-24 BC (Julian day 0), the astronomical year -4713. */
const FIRST_DAY = { year: -4713, month: 11, day: 24 } as const;
const FIRST_MILLIS = utcMillis(FIRST_DAY.year, FIRST_DAY.month, FIRST_DAY.day);

const encoder = new TextEncoder();

/** The UTF-8 length of a string, computed only when it could exceed `limit`. */
function exceeds(text: string, limit: number): boolean {
  return text.length * 3 > limit && encoder.encode(text).length > limit;
}

/** D230: a name PostgreSQL would truncate (a Field, a table, a schema) fails before reaching it. */
export function checkIdentifier(name: string, path: readonly string[], what = "a Field name"): void {
  checkText(name, path, what);
  if (encoder.encode(name).length > MAX_IDENTIFIER_BYTES) throw unsupported(path, `${what} longer than PostgreSQL's ${MAX_IDENTIFIER_BYTES} bytes would be truncated`);
}

function typeText(value: unknown, codec: Codec): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value !== "object") return `a ${typeof value}`;
  const tag = tagOf(value, codec);
  return tag === undefined ? "an object" : `a ${tag}`;
}

function mismatch(value: unknown, kind: ColumnKind, path: readonly string[], codec: Codec): never {
  throw unsupported(path, `${typeText(value, codec)} value cannot be stored in a ${sqlTypeOf(kind)} column`);
}

// ---------------------------------------------------------------------------------------------------------------
// Scalars

function stringText(value: string, kind: ColumnKind, path: readonly string[]): string {
  checkText(value, path);
  if (kind.scalar === "uuid") {
    // D230: PostgreSQL returns uuids in lowercase canonical form, so only that form reads back as written.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) throw unsupported(path, "only a lowercase canonical uuid reads back as written from a uuid column");
    return value;
  }
  // D230: PostgreSQL counts characters (code points) and silently cuts an excess made of spaces.
  if (kind.length !== undefined && [...value].length > kind.length) throw unsupported(path, `a string longer than ${kind.length} characters does not fit a ${sqlTypeOf(kind)} column`);
  if (exceeds(value, MAX_VALUE_BYTES)) throw unsupported(path, "a string above PostgreSQL's 1 GB per value cannot be stored");
  return value;
}

/** A number as float8 input text: JavaScript's shortest round-trip form, `-0`, `NaN`, `Infinity`, `-Infinity`. */
export function float8Text(value: number): string {
  return Object.is(value, -0) ? "-0" : String(value);
}

function numberText(value: number, kind: ColumnKind, path: readonly string[]): string {
  switch (kind.scalar) {
    case "float8":
      return float8Text(value);
    case "float4":
      // D230: a float4 holds the double only when rounding to single precision keeps it.
      if (!Number.isNaN(value) && Math.fround(value) !== value) throw unsupported(path, `the number ${value} has no exact float4 form`);
      return float8Text(value);
    default: {
      const bound = kind.scalar === "int2" ? INT2 : INT4;
      // D230: an integer column rounds fractions (from float8) and has no -0, NaN or infinity.
      if (!Number.isInteger(value) || Object.is(value, -0) || value < -bound || value >= bound) {
        throw unsupported(path, `the number ${float8Text(value)} has no exact ${kind.scalar} form`);
      }
      return String(value);
    }
  }
}

function bigintText(value: bigint, path: readonly string[]): string {
  if (value < INT8_MIN || value > INT8_MAX) throw unsupported(path, "an integer outside int64 has no exact int8 form");
  return value.toString();
}

/** The text of a `$numberDecimal` (an UnknownTag, or a host value the codec encodes to the tag, as `@ecson/bson`'s Decimal128). */
function decimalTextOf(value: unknown, codec: Codec): string | undefined {
  if (value instanceof UnknownTag) return value.tag === "$numberDecimal" && typeof value.value === "string" ? value.value : undefined;
  const tree = codec.encode(value) as Record<string, unknown>;
  return typeof tree.$numberDecimal === "string" ? tree.$numberDecimal : undefined;
}

const NUMERIC_TEXT = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;
/** PostgreSQL's unconstrained numeric: 131 072 digits before the point, 16 383 after. */
const NUMERIC_INTEGER_DIGITS = 131_072;
const NUMERIC_FRACTION_DIGITS = 16_383;

/**
 * D230: a decimal is stored only when its text is already PostgreSQL's text of the stored value, so that the payload
 * read back (and the Metadata hash over it) does not change: no exponent, no leading zero, no `-0`, the scale kept
 * (`numeric` keeps the digits written), exactly `s` fraction digits in `numeric(p,s)` and within its precision.
 */
function decimalText(value: unknown, kind: ColumnKind, path: readonly string[], codec: Codec): string {
  const text = decimalTextOf(value, codec);
  // `$numberDecimal` is Decimal128 text (UnQuery D38); other text is not a decimal of the model.
  if (text === undefined || parseDecimal(text) === undefined) throw unsupported(path, "the decimal is not valid Decimal128 text");
  const constrained = kind.precision !== undefined;
  if (text === "NaN") return text;
  if (text === "Infinity" || text === "-Infinity") {
    if (constrained) throw unsupported(path, `an infinite decimal does not fit a ${sqlTypeOf(kind)} column`);
    return text;
  }
  const match = NUMERIC_TEXT.exec(text);
  if (match === null) throw unsupported(path, `the decimal ${text} is not in PostgreSQL's text form (no exponent, no leading zeros): it would read back as another text`);
  const integer = match[2] === "0" ? "" : (match[2] as string);
  const fraction = match[3] ?? "";
  if (match[1] === "-" && /^0*$/.test(integer + fraction)) throw unsupported(path, `the decimal ${text} would read back without its sign`);
  if (!constrained) {
    if (integer.length > NUMERIC_INTEGER_DIGITS || fraction.length > NUMERIC_FRACTION_DIGITS) throw unsupported(path, `the decimal ${text} has more digits than PostgreSQL's numeric holds`);
    return text;
  }
  const precision = kind.precision as number;
  const scale = kind.scale ?? 0;
  const fits = (): boolean => {
    // |value| < 10^(precision - scale), and the digits a negative scale rounds away are zeros.
    if (scale < 0) return fraction === "" && integer.length <= precision - scale && /^0*$/.test(integer.slice(integer.length + scale));
    if (fraction.length !== scale) return false;
    const room = precision - scale;
    return room >= 0 ? integer.length <= room : integer === "" && /^0*$/.test(fraction.slice(0, -room));
  };
  if (!fits()) {
    const why = scale >= 0 && fraction.length !== scale ? `needs exactly ${scale} fraction digits` : "is out of range";
    throw unsupported(path, `the decimal ${text} ${why} for a ${sqlTypeOf(kind)} column (PostgreSQL would round or refuse it)`);
  }
  return text;
}

function bytesText(value: unknown, path: readonly string[]): string {
  // D230: bytea reads back as a Uint8Array, so only a Uint8Array (not a Buffer or an ArrayBuffer) is stored as it is.
  if (!(value instanceof Uint8Array) || Object.getPrototypeOf(value) !== Uint8Array.prototype) throw unsupported(path, "bytes of a kind other than Uint8Array would read back as a Uint8Array");
  if (value.length > MAX_VALUE_BYTES) throw unsupported(path, "bytes above PostgreSQL's 1 GB per value cannot be stored");
  let hex = "\\x";
  for (const byte of value) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

const pad = (n: number, width = 2): string => String(n).padStart(width, "0");

/** An astronomical year as PostgreSQL input: `2024`, `12345`, `0001 BC` for year 0. */
function pgYear(year: number): { text: string; bc: string } {
  return year > 0 ? { text: pad(year, 4), bc: "" } : { text: pad(1 - year, 4), bc: " BC" };
}

function dateText(value: unknown, path: readonly string[]): string {
  if (!(value instanceof Date)) throw unsupported(path, "a $date that is not a Date has no timestamptz form");
  const time = value.getTime();
  if (Number.isNaN(time)) throw unsupported(path, "an invalid date has no timestamptz form");
  // D230: a Date reaches 271821 BC; PostgreSQL's timestamps start in 4714 BC (and end in 294276 AD, past a Date).
  if (time < FIRST_MILLIS) throw unsupported(path, "a date before 4714-11-24 BC is outside PostgreSQL's timestamp range");
  const { text, bc } = pgYear(value.getUTCFullYear());
  return `${text}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())} ${pad(value.getUTCHours())}:${pad(value.getUTCMinutes())}:${pad(value.getUTCSeconds())}.${pad(value.getUTCMilliseconds(), 3)}+00${bc}`;
}

const TEMPORAL_DATE = /^([+-]\d{6}|\d{4})-(\d{2})-(\d{2})$/;
const TEMPORAL_TIME = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?$/;

/** The ISO string of a Temporal value of `tag` (native Temporal or OpaqueTemporal, through the codec). */
function temporalString(value: unknown, tag: string, path: readonly string[], codec: Codec): string {
  const tree = tagOf(value, codec) === tag ? (codec.encode(value) as Record<string, unknown>)[tag] : undefined;
  if (typeof tree !== "string") throw unsupported(path, `the value is not a ${tag}`);
  return tree;
}

function pgDate(iso: string, path: readonly string[]): string {
  const match = TEMPORAL_DATE.exec(iso);
  // A calendar annotation (`[u-ca=hebrew]`) has no PostgreSQL form: dates are ISO only.
  if (match === null) throw unsupported(path, `the date ${iso} has no PostgreSQL form (ISO calendar only)`);
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const before = year < FIRST_DAY.year || (year === FIRST_DAY.year && (month < FIRST_DAY.month || (month === FIRST_DAY.month && day < FIRST_DAY.day)));
  if (before) throw unsupported(path, `the date ${iso} is before PostgreSQL's first day (4714-11-24 BC)`);
  const { text, bc } = pgYear(year);
  return `${text}-${match[2]}-${match[3]}${bc}`;
}

/** A time of day with at most `digits` fraction digits that are not zeros (PostgreSQL rounds the others). */
function pgTime(iso: string, digits: number, path: readonly string[], kind: ColumnKind): string {
  const match = TEMPORAL_TIME.exec(iso);
  if (match === null) throw unsupported(path, `the time ${iso} has no PostgreSQL form`);
  const fraction = (match[4] ?? "").replace(/0+$/, "");
  if (fraction.length > digits) throw unsupported(path, `the time ${iso} has more fraction digits than a ${sqlTypeOf(kind)} column keeps`);
  return `${match[1]}:${match[2]}:${match[3]}${fraction === "" ? "" : `.${fraction}`}`;
}

function plainText(value: unknown, kind: ColumnKind, path: readonly string[], codec: Codec): string {
  const digits = kind.fractionDigits ?? 6;
  switch (kind.model) {
    case "plaindate":
      return pgDate(temporalString(value, "$plaindate", path, codec), path);
    case "plaintime":
      return pgTime(temporalString(value, "$plaintime", path, codec), digits, path, kind);
    default: {
      const iso = temporalString(value, "$plaindatetime", path, codec);
      const at = iso.indexOf("T");
      if (at < 0) throw unsupported(path, `the date-time ${iso} has no PostgreSQL form`);
      const date = pgDate(iso.slice(0, at), path);
      const bc = date.endsWith(" BC") ? " BC" : "";
      return `${date.slice(0, date.length - bc.length)} ${pgTime(iso.slice(at + 1), digits, path, kind)}${bc}`;
    }
  }
}

/** One non-null value of `kind`'s model type as the parameter text of its scalar, or UNSUPPORTED. */
function scalarText(value: unknown, kind: ColumnKind, path: readonly string[], codec: Codec): string {
  switch (kind.model) {
    case "string":
      return typeof value === "string" ? stringText(value, kind, path) : mismatch(value, kind, path, codec);
    case "number":
      return typeof value === "number" ? numberText(value, kind, path) : mismatch(value, kind, path, codec);
    case "bigint":
      return typeof value === "bigint" ? bigintText(value, path) : mismatch(value, kind, path, codec);
    case "boolean":
      return typeof value === "boolean" ? String(value) : mismatch(value, kind, path, codec);
    case "decimal":
      return tagOf(value, codec) === "$numberDecimal" ? decimalText(value, kind, path, codec) : mismatch(value, kind, path, codec);
    case "bytes":
      return tagOf(value, codec) === "$bytes" ? bytesText(value, path) : mismatch(value, kind, path, codec);
    case "date":
      return tagOf(value, codec) === "$date" ? dateText(value, path) : mismatch(value, kind, path, codec);
    case "plaindate":
    case "plaindatetime":
    case "plaintime":
      return tagOf(value, codec) === `$${kind.model}` ? plainText(value, kind, path, codec) : mismatch(value, kind, path, codec);
    case "json":
      throw new TypeError("scalarText: jsonb values go through encodeJson");
    case "meta":
      throw new TypeError("scalarText: _meta goes through encodeMeta (D235)");
  }
}

/** A one-dimensional array literal of element texts (`null` as `NULL`), every element quoted and escaped. */
export function arrayLiteral(elements: readonly (string | null)[]): string {
  return `{${elements.map((element) => (element === null ? "NULL" : `"${element.replace(/[\\"]/g, "\\$&")}"`)).join(",")}}`;
}

/**
 * D230, D231: a host value as the parameter text for a column of `kind` (bound as `$n::<kind.cast>`), `null` for SQL
 * NULL, with the TYPE_DOWNGRADED Fields a `jsonb` column took (D233). Fails UNSUPPORTED (rule REPR_NATIVE_STORAGE,
 * `data.field` from `path`) when the column cannot hold the value exactly. `native`: the ECSON tags stored natively
 * (the provider's `nativeTypes`), which decides whether a reference in `jsonb` keeps its `$rel` form. Pure.
 */
export function encodeValue(value: unknown, kind: ColumnKind, path: readonly string[], codec: Codec, native: ReadonlySet<string> = POSTGRES_NATIVE_TAGS): { text: string | null; warnings: DowngradedField[] } {
  if (storesNull(value)) return { text: null, warnings: [] };
  if (kind.model === "json") return encodeJson(value, path, native, codec);
  if (!kind.array) return { text: scalarText(value, kind, path, codec), warnings: [] };
  if (!Array.isArray(value)) return mismatch(value, kind, path, codec);
  // D230: an array element is a value, so `null` is kept; `undefined` has no element form.
  const elements = Array.from(value as unknown[], (element) => {
    if (element === null) return null;
    if (element === undefined) throw unsupported(path, `undefined has no element form in a ${sqlTypeOf(kind)} column`);
    return scalarText(element, kind, path, codec);
  });
  return { text: arrayLiteral(elements), warnings: [] };
}
