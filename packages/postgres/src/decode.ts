// D228, D230, D233: reads are exact. Every query asks the driver for PostgreSQL's text output (no default parser:
// `pg` would read `jsonb` with `JSON.parse`, `numeric[]` with `parseFloat`, `timestamptz` to milliseconds), and this
// module decodes it by the type OID of each result column. A stored value without an exact host value fails
// UNSUPPORTED (rule REPR_NATIVE_STORAGE), never rounded. The text forms are those of the session settings the
// provider sets on every transaction (`SESSION_SETTINGS` in `sql.ts`: ISO dates, UTC, shortest floats, hex bytea).

import { parseDecimal } from "@unquery/core";
import type { Codec } from "@ecson/core";
import { checkText, define, jsonNumber, readReference, REL_MEMBER, unescapeName, unsupported } from "./json.ts";
import { OMIT, readNull } from "./nulls.ts";
import { columnKind, scalarOf, type ScalarName, type UnsupportedKind } from "./types.ts";

// ---------------------------------------------------------------------------------------------------------------
// Array literals

/**
 * The elements of a one-dimensional array literal (`{a,"b c",NULL,"x\"y"}`), unquoted and unescaped, `null` for an
 * unquoted `NULL`. A multidimensional array or one whose lower bound is not 1 (`[0:1]={1,2}`, the decoration
 * PostgreSQL writes then) has no model value: UNSUPPORTED (D230).
 */
export function parseArrayLiteral(text: string, path: readonly string[] = []): (string | null)[] {
  if (text.startsWith("[")) throw unsupported(path, "an array whose lower bound is not 1 has no exact model value");
  if (!text.startsWith("{") || !text.endsWith("}")) throw unsupported(path, `the array literal ${JSON.stringify(text.slice(0, 40))} is not one PostgreSQL writes`);
  const elements: (string | null)[] = [];
  const end = text.length - 1;
  let at = 1;
  if (at === end) return elements;
  for (;;) {
    const char = text[at];
    if (char === "{") throw unsupported(path, "a multidimensional array has no exact model value");
    let element = "";
    let quoted = false;
    if (char === '"') {
      quoted = true;
      at++;
      while (at < end && text[at] !== '"') {
        if (text[at] === "\\") at++;
        element += text[at] ?? "";
        at++;
      }
      if (text[at] !== '"') throw unsupported(path, "an unterminated quoted array element");
      at++;
    } else {
      while (at < end && text[at] !== ",") {
        if (text[at] === "\\") at++;
        element += text[at] ?? "";
        at++;
      }
    }
    elements.push(!quoted && element.toUpperCase() === "NULL" ? null : element);
    if (at === end) return elements;
    if (text[at] !== ",") throw unsupported(path, "a malformed array literal");
    at++;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Strict JSON (D233)

const NUMBER_TOKEN = /-?[0-9][0-9.eE+-]*/y;

/**
 * D233: a JSON text (PostgreSQL's `jsonb` output) as a host value, refusing what this provider never writes: a number
 * literal that is not exactly the double it reads as (`jsonNumber`), a string with a lone surrogate, and a member
 * name with a single leading `$` other than a whole `{ "$rel": <payload> }` object (D234), which reads as a reference.
 * Member names lose the `$` their escaping added. Objects are built with own data properties (`__proto__` is a member).
 */
export function decodeJson(text: string, codec: Codec, path: readonly string[] = []): unknown {
  let at = 0;
  const fail = (message: string): never => {
    throw unsupported(path, `the stored JSON ${message}`);
  };
  const space = (): void => {
    while (at < text.length && (text[at] === " " || text[at] === "\n" || text[at] === "\t" || text[at] === "\r")) at++;
  };
  const string = (): string => {
    // A JSON string token, read by JSON.parse once delimited: escapes and surrogate pairs as the grammar says.
    const start = at++;
    while (at < text.length && text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
    if (at >= text.length) fail("has an unterminated string");
    at++;
    let value: unknown;
    try {
      value = JSON.parse(text.slice(start, at));
    } catch {
      return fail("has a malformed string");
    }
    if (!(value as string).isWellFormed()) fail("holds a lone surrogate");
    return value as string;
  };
  const value = (depth: number): unknown => {
    space();
    const char = text[at];
    if (char === "{") {
      at++;
      const names: string[] = [];
      const values: unknown[] = [];
      space();
      if (text[at] === "}") at++;
      else {
        for (;;) {
          space();
          if (text[at] !== '"') fail("has a malformed object");
          names.push(string());
          space();
          if (text[at++] !== ":") fail("has a malformed object");
          values.push(value(depth + 1));
          space();
          const next = text[at++];
          if (next === "}") break;
          if (next !== ",") fail("has a malformed object");
        }
      }
      if (names.length === 1 && names[0] === REL_MEMBER) return readReference(values[0], path, codec); // D234
      const object: Record<string, unknown> = {};
      names.forEach((name, i) => {
        const member = unescapeName(name);
        if (member === undefined) fail(`has the member ${JSON.stringify(name)}, which this provider never writes (D233)`);
        define(object, member as string, values[i]);
      });
      return object;
    }
    if (char === "[") {
      at++;
      const elements: unknown[] = [];
      space();
      if (text[at] === "]") {
        at++;
        return elements;
      }
      for (;;) {
        elements.push(value(depth + 1));
        space();
        const next = text[at++];
        if (next === "]") return elements;
        if (next !== ",") fail("has a malformed array");
      }
    }
    if (char === '"') return string();
    if (text.startsWith("true", at)) return (at += 4), true;
    if (text.startsWith("false", at)) return (at += 5), false;
    if (text.startsWith("null", at)) return (at += 4), null;
    NUMBER_TOKEN.lastIndex = at;
    const match = NUMBER_TOKEN.exec(text);
    if (match === null) return fail("is not valid JSON");
    const literal = (match as RegExpExecArray)[0];
    at += literal.length;
    const number = jsonNumber(literal);
    if (number === undefined) fail(`has the number ${literal.length > 40 ? `${literal.slice(0, 40)}...` : literal}, which no double holds exactly`);
    return number;
  };
  const result = value(0);
  space();
  if (at !== text.length) fail("is not valid JSON");
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// Dates and times

/** PostgreSQL's year (`n` or `n BC`) as an ISO 8601 astronomical year (1 BC is 0). */
const astronomical = (year: number, bc: boolean): number => (bc ? 1 - year : year);

/** The year of a Temporal string: four digits within 0..9999, else a sign and six digits (RFC 9557). */
const temporalYear = (year: number): string => (year >= 0 && year <= 9999 ? String(year).padStart(4, "0") : `${year < 0 ? "-" : "+"}${String(Math.abs(year)).padStart(6, "0")}`);

/** Temporal's ISO dates span -271821-04-19 to +275760-09-13; PostgreSQL's dates go further (5874897 AD). */
function inTemporalRange(year: number, month: number, day: number): boolean {
  const at = year * 10_000 + month * 100 + day;
  return at >= -271821 * 10_000 + 419 && at <= 275760 * 10_000 + 913;
}

/** A fraction of a second without trailing zeros, as Temporal writes it ("" when whole). */
const fraction = (digits: string | undefined): string => {
  const trimmed = (digits ?? "").replace(/0+$/, "");
  return trimmed === "" ? "" : `.${trimmed}`;
};

const DATE = /^(\d{4,})-(\d{2})-(\d{2})( BC)?$/;
const TIME = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/;
const TIMESTAMP = /^(\d{4,})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?( BC)?$/;
const TIMESTAMPTZ = /^(\d{4,})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?([+-])(\d{2})(?::(\d{2}))?(?::(\d{2}))?( BC)?$/;

function decodeTemporal(tag: "$plaindate" | "$plaindatetime" | "$plaintime", iso: string, codec: Codec, path: readonly string[]): unknown {
  try {
    return codec.decode({ [tag]: iso });
  } catch (error) {
    throw unsupported(path, `the stored ${tag.slice(1)} ${iso} has no host value`, error);
  }
}

function decodeDate(text: string, codec: Codec, path: readonly string[]): unknown {
  const match = DATE.exec(text);
  if (match === null) throw unsupported(path, `the date ${text} has no host value`); // infinity, -infinity
  const year = astronomical(Number(match[1]), match[4] !== undefined);
  const [month, day] = [Number(match[2]), Number(match[3])];
  if (!inTemporalRange(year, month, day)) throw unsupported(path, `the date ${text} is outside the range of a Temporal date`);
  return decodeTemporal("$plaindate", `${temporalYear(year)}-${match[2]}-${match[3]}`, codec, path);
}

function decodeTimestamp(text: string, codec: Codec, path: readonly string[]): unknown {
  const match = TIMESTAMP.exec(text);
  if (match === null) throw unsupported(path, `the timestamp ${text} has no host value`);
  const year = astronomical(Number(match[1]), match[8] !== undefined);
  // The last Temporal day ends at +275760-09-13T23:59:59.999999999; PostgreSQL's timestamps start in 4714 BC.
  if (!inTemporalRange(year, Number(match[2]), Number(match[3]))) throw unsupported(path, `the timestamp ${text} is outside the range of a Temporal date-time`);
  return decodeTemporal("$plaindatetime", `${temporalYear(year)}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${fraction(match[7])}`, codec, path);
}

function decodeTime(text: string, codec: Codec, path: readonly string[]): unknown {
  const match = TIME.exec(text);
  // `24:00:00` is a PostgreSQL time and no Temporal one.
  if (match === null || Number(match[1]) > 23) throw unsupported(path, `the time ${text} has no host value`);
  return decodeTemporal("$plaintime", `${match[1]}:${match[2]}:${match[3]}${fraction(match[4])}`, codec, path);
}

/** UTC milliseconds of a proleptic Gregorian date-time, or NaN outside the range of a Date (`setUTCFullYear` keeps years 0..99). */
export function utcMillis(year: number, month: number, day: number, hours = 0, minutes = 0, seconds = 0, millis = 0): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hours, minutes, seconds, millis);
  return date.getTime();
}

function decodeTimestamptz(text: string, path: readonly string[]): Date {
  const match = TIMESTAMPTZ.exec(text);
  if (match === null) throw unsupported(path, `the timestamptz ${text} has no Date`); // infinity, -infinity
  const digits = (match[7] ?? "").padEnd(6, "0");
  // D230: a Date holds milliseconds; microseconds that are not whole milliseconds would be lost.
  if (!digits.endsWith("000")) throw unsupported(path, `the timestamptz ${text} has microseconds a Date cannot hold`);
  const year = astronomical(Number(match[1]), match[12] !== undefined);
  const sign = match[8] === "-" ? -1 : 1;
  const offset = sign * ((Number(match[9]) * 60 + Number(match[10] ?? "0")) * 60 + Number(match[11] ?? "0")) * 1000;
  const local = utcMillis(year, Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6]), Number(digits.slice(0, 3)));
  const time = local - offset;
  if (Number.isNaN(local) || Math.abs(time) > 8.64e15) throw unsupported(path, `the timestamptz ${text} is outside the range of a Date`);
  return new Date(time);
}

// ---------------------------------------------------------------------------------------------------------------
// Values

function decodeBytes(text: string, path: readonly string[]): Uint8Array {
  if (!/^\\x(?:[0-9a-fA-F]{2})*$/.test(text)) throw unsupported(path, "bytea text not in hex form");
  const bytes = new Uint8Array((text.length - 2) / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(text.slice(2 + i * 2, 4 + i * 2), 16);
  return bytes;
}

function decodeNumber(text: string, path: readonly string[]): number {
  const value = Number(text);
  if (Number.isNaN(value) && text !== "NaN") throw unsupported(path, `the number ${text} has no host value`);
  return value;
}

function decodeScalar(text: string, scalar: ScalarName, codec: Codec, path: readonly string[]): unknown {
  switch (scalar) {
    case "text":
    case "varchar":
    case "uuid":
      checkText(text, path);
      return text;
    case "bool":
      if (text === "t") return true;
      if (text === "f") return false;
      throw unsupported(path, `the boolean ${text} has no host value`);
    case "int2":
    case "int4":
    case "float8":
      return decodeNumber(text, path);
    // A float4 written with its shortest float4 text (at most 9 digits), read back through the nearest double.
    case "float4":
      return Math.fround(decodeNumber(text, path));
    case "int8":
      return BigInt(text);
    case "numeric": {
      // `$numberDecimal` is Decimal128 text (UnQuery D38): a numeric with more digits has no exact model value.
      if (parseDecimal(text) === undefined) throw unsupported(path, `the numeric ${text.length > 40 ? `${text.slice(0, 40)}...` : text} has no exact Decimal128 value`);
      try {
        return codec.decode({ $numberDecimal: text });
      } catch (error) {
        throw unsupported(path, `the numeric ${text} has no host value`, error);
      }
    }
    case "bytea":
      return decodeBytes(text, path);
    case "timestamptz":
      return decodeTimestamptz(text, path);
    case "date":
      return decodeDate(text, codec, path);
    case "timestamp":
      return decodeTimestamp(text, codec, path);
    case "time":
      return decodeTime(text, codec, path);
    case "jsonb":
      return decodeJson(text, codec, path);
  }
}

/**
 * D230: the host value of PostgreSQL's text output `text` for a result column of type `typeOid` (SQL NULL as D231
 * says), or UNSUPPORTED when it has none: a type outside D230 (`typeName` names it), a timestamp with microseconds,
 * `±infinity`, a numeric beyond Decimal128, a multidimensional array... `path` names the Field.
 */
export function decodeValue(text: string | null, typeOid: number, codec: Codec, path: readonly string[] = [], typeName?: string): unknown {
  if (text === null) return readNull();
  const found = scalarOf(typeOid);
  if (found === undefined) {
    const reason = (columnKind(typeOid, -1, true) as UnsupportedKind).unsupported;
    throw unsupported(path, `the stored value has no host value${typeName === undefined ? "" : ` (${typeName})`}: ${reason}`);
  }
  if (!found.array) return decodeScalar(text, found.scalar, codec, path);
  return parseArrayLiteral(text, path).map((element) => (element === null ? null : decodeScalar(element, found.scalar, codec, path)));
}

/** A result column, as the driver describes it. */
export interface ResultField {
  readonly name: string;
  readonly dataTypeID: number;
}

// ---------------------------------------------------------------------------------------------------------------
// `_meta` (D235)

/**
 * The field texts of a composite literal as PostgreSQL writes it (`(1,"a b",,"x""y")`): an unquoted empty field is
 * NULL, a quoted one may be empty; inside quotes `""` is a quote; a backslash escapes the next character anywhere.
 */
export function parseRecord(text: string, path: readonly string[] = []): (string | null)[] {
  if (!text.startsWith("(") || !text.endsWith(")")) throw unsupported(path, `the composite ${JSON.stringify(text.slice(0, 40))} is not one PostgreSQL writes`);
  const end = text.length - 1;
  const fields: (string | null)[] = [];
  let at = 1;
  for (;;) {
    let value = "";
    let quoted = false;
    while (at < end && text[at] !== ",") {
      const char = text[at] as string;
      if (char === '"') {
        quoted = true;
        at++;
        for (;;) {
          if (at >= end) throw unsupported(path, "an unterminated quoted composite field");
          const inner = text[at] as string;
          if (inner === '"' && text[at + 1] === '"') {
            value += '"';
            at += 2;
          } else if (inner === '"') {
            at++;
            break;
          } else if (inner === "\\") {
            value += text[at + 1] ?? "";
            at += 2;
          } else {
            value += inner;
            at++;
          }
        }
      } else if (char === "\\") {
        value += text[at + 1] ?? "";
        at += 2;
      } else {
        value += char;
        at++;
      }
    }
    fields.push(!quoted && value === "" ? null : value);
    if (at >= end) return fields;
    at++; // the comma
  }
}

const META_MEMBERS = ["version", "hash", "status", "events", "ancestor", "origin"] as const;
const EVENT_MEMBERS = ["timestamp", "author", "reason", "comments"] as const;

/**
 * D235: a `crud_meta` value read: members in the order of the type, NULL members left out (the Decision in
 * `meta.ts`), `events` back to an object in stored order, event timestamps as Dates, `ancestor` and `origin` as
 * references (D234).
 */
export function decodeMeta(text: string, codec: Codec, path: readonly string[] = ["_meta"]): Record<string, unknown> {
  const fields = parseRecord(text, path);
  if (fields.length !== META_MEMBERS.length) throw unsupported(path, `the stored crud_meta has ${fields.length} members, not ${META_MEMBERS.length}`);
  const meta: Record<string, unknown> = {};
  META_MEMBERS.forEach((member, i) => {
    const field = fields[i] as string | null;
    if (field === null) return;
    const at = [...path, member];
    switch (member) {
      case "version":
        return define(meta, member, decodeNumber(field, at));
      case "hash":
      case "status":
        checkText(field, at);
        return define(meta, member, field);
      case "events": {
        const events: Record<string, unknown> = {};
        for (const element of parseArrayLiteral(field, at)) {
          const record = element === null ? null : parseRecord(element, at);
          const name = record?.[0];
          if (record === null || record.length !== EVENT_MEMBERS.length + 1 || name === null || name === undefined) throw unsupported(at, "a stored event has no name");
          checkText(name, at, "an event name");
          if (Object.hasOwn(events, name)) throw unsupported(at, `the stored event ${JSON.stringify(name)} appears twice`);
          const event: Record<string, unknown> = {};
          EVENT_MEMBERS.forEach((eventMember, j) => {
            const value = record[j + 1] as string | null;
            if (value === null) return;
            if (eventMember === "timestamp") return define(event, eventMember, decodeTimestamptz(value, [...at, name, eventMember]));
            checkText(value, [...at, name, eventMember]);
            define(event, eventMember, value);
          });
          define(events, name, event);
        }
        return define(meta, member, events);
      }
      default:
        return define(meta, member, decodeJson(field, codec, at));
    }
  });
  return meta;
}

/** How the rows of a table read (`readFormOf` in `catalog.ts`). */
export interface ReadForm {
  /** D235: the OID of the provider's `crud_meta`: a `_meta` column of it reads as the Metadata member. */
  readonly metaOid?: number;
  /** D241: SQL NULL leaves the Field out instead of reading as `null` (system tables). */
  readonly omitNull?: boolean;
}

/** A row read in array mode as a Resource: every column a Field (D231), in column order. */
export function decodeRow(fields: readonly ResultField[], row: readonly (string | null)[], codec: Codec, form: ReadForm = {}): Record<string, unknown> {
  const resource: Record<string, unknown> = {};
  fields.forEach((field, i) => {
    const text = row[i] ?? null;
    if (form.metaOid !== undefined && field.dataTypeID === form.metaOid && field.name === "_meta") {
      // D235: a control member, not a Field: NULL leaves it out.
      if (text !== null) define(resource, field.name, decodeMeta(text, codec, [field.name]));
      return;
    }
    if (text === null && form.omitNull === true) return; // D241
    const value = decodeValue(text, field.dataTypeID, codec, [field.name]);
    if (value !== OMIT) define(resource, field.name, value); // D231
  });
  return resource;
}
