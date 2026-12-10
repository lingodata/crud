// D233, D234: `jsonb` columns. A `jsonb` column holds a plain JSON tree exactly, plus references in the form
// `{ "$rel": <plain payload> }` (as `@crud-api/mongodb`'s non-DBRef references, D193). These invariants are what make
// the translator's `json` mapping exact (unquery D56): only plain JSON values, numbers that read back as the same
// double, member names starting with `$` escaped, references in one form. Decision: member order is not kept
// (`jsonb` orders members by length, then bytes); JSON objects are unordered (RFC 8259 section 4).

import { CrudError, isPlainObject, tagOf } from "@crud-api/core";
import { createCodec, Rel, type Codec, type JsonValue } from "@ecson/core";
import { formatPath } from "@unquery/core";
import type { NativeValue } from "@unquery/postgres";

/** The one single-`$` member name a stored tree has: a reference (D234). */
export const REL_MEMBER = "$rel";

/** The default codec of `@ecson/core`, with the References type set: reads a reference the Server's codec does not know as a `Rel`. */
const REFERENCES_CODEC: Codec = createCodec();

/** A downgraded value (REPR_DOWNGRADE): the caller makes it a TYPE_DOWNGRADED Warning. */
export interface DowngradedField {
  readonly field: string;
  readonly message: string;
}

/** The field path text of the core warnings (`formatPath`), or quoted segments when a name has no path text. */
export function fieldText(path: readonly string[]): string {
  try {
    return formatPath(path);
  } catch {
    return path.map((name) => JSON.stringify(name)).join(".");
  }
}

/** REPR_NATIVE_STORAGE: a value PostgreSQL cannot hold exactly (D230, D232), naming the Field holding it. */
export function unsupported(path: readonly string[], message: string, cause?: unknown): CrudError {
  if (path.length === 0) return new CrudError("UNSUPPORTED", message, { rule: "REPR_NATIVE_STORAGE", cause });
  const field = fieldText(path);
  return new CrudError("UNSUPPORTED", `${field}: ${message}`, { rule: "REPR_NATIVE_STORAGE", data: { field }, cause });
}

/** Own data property, so that a `__proto__` member never reaches the prototype setter. */
export function define(target: Record<string, unknown>, name: string, value: unknown): void {
  Object.defineProperty(target, name, { value, writable: true, enumerable: true, configurable: true });
}

// D233 (as D204): member names starting with `$` are stored with one more leading `$` and lose one when read, so
// `{ "$rel": ... }` (D234) never collides with data. Field names never start with `$` (FIELDS_NO_PREFIXES), but
// reference payloads and the Resources extensions own (JSON Schemas with `$schema`, `$ref`) may hold such names.
/** A member name of a plain object as stored in `jsonb`. */
export const escapeName = (name: string): string => (name.startsWith("$") ? `$${name}` : name);
/** A stored member name as read, or `undefined` for a single-`$` name, which this provider never writes. */
export const unescapeName = (name: string): string | undefined => (name.startsWith("$$") ? name.slice(1) : name.startsWith("$") ? undefined : name);

/** PostgreSQL text cannot hold U+0000, and UTF-8 has no form for a lone surrogate (D230). */
export function checkText(text: string, path: readonly string[], what = "a string"): void {
  if (!text.isWellFormed()) throw unsupported(path, `${what} that is not well formed (lone surrogate) has no UTF-8 form`);
  if (text.includes("\u0000")) throw unsupported(path, `${what} holding U+0000 cannot be stored by PostgreSQL`);
}

// A decimal literal as `digits × 10^exp`, `digits` without leading or trailing zeros ("" for zero).
interface Decimal {
  readonly negative: boolean;
  readonly digits: string;
  readonly exp: number;
}

const JSON_NUMBER = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/;

function decimalOf(text: string): Decimal | undefined {
  const match = JSON_NUMBER.exec(text);
  if (match === null) return undefined;
  const fraction = match[3] ?? "";
  const exponent = Number(match[4] ?? "0");
  if (!Number.isSafeInteger(exponent)) return undefined;
  let digits = `${match[2]}${fraction}`.replace(/^0+/, "");
  let exp = exponent - fraction.length;
  const trailing = /0+$/.exec(digits);
  if (trailing !== null) {
    digits = digits.slice(0, trailing.index);
    exp += trailing[0].length;
  }
  return { negative: match[1] === "-" && digits !== "", digits, exp: digits === "" ? 0 : exp };
}

/**
 * D233: the double a JSON number literal stands for, when the literal is numerically the double's own shortest text
 * (JavaScript's `String(n)`), else `undefined`: `1e400` (no finite double), `0.1000000000000000000001` (another
 * number than the double `0.1`), `9007199254740993` (between two doubles). So PostgreSQL's `numeric` equality and
 * order on the stored literal are the doubles' own. `-0` reads as `0`, as PostgreSQL's `numeric` does.
 */
export function jsonNumber(text: string): number | undefined {
  const literal = decimalOf(text);
  if (literal === undefined) return undefined;
  const value = Number(text);
  if (!Number.isFinite(value)) return undefined;
  const shortest = decimalOf(String(Math.abs(value))) as Decimal;
  if (literal.digits !== shortest.digits || literal.exp !== shortest.exp) return undefined;
  return value + 0; // -0 + 0 is 0
}

interface Walk {
  readonly codec: Codec;
  readonly native: ReadonlySet<string>;
  /** REPR_DOWNGRADE of one value; absent inside a reference, where a value must not change (it fails instead). */
  readonly downgrade?: (path: readonly string[], message: string) => void;
}

function numberText(value: number, path: readonly string[]): string {
  // D233: `-0`, NaN and the infinities have no JSON form, and their plain forms (0, null) are other values.
  if (!Number.isFinite(value) || Object.is(value, -0)) throw unsupported(path, `the number ${Object.is(value, -0) ? "-0" : String(value)} has no exact form in a jsonb column`);
  return String(value);
}

function bigintText(value: bigint, path: readonly string[]): string {
  const text = value.toString();
  // D233: the plain form of a bigint is a JSON number; stored only where it reads back as the same number.
  if (jsonNumber(text) === undefined) throw unsupported(path, `the integer ${text} has no exact form in a jsonb column (no double holds it)`);
  return text;
}

function referenceText(value: unknown, path: readonly string[], walk: Walk): string {
  let rel: unknown = value;
  if (!(value instanceof Rel)) {
    // A `$rel` the Server's codec reads as unknown (References type set off): read again with the References set.
    try {
      rel = REFERENCES_CODEC.decode(walk.codec.encode(value));
    } catch (error) {
      throw unsupported(path, "the reference has no valid ECSON form", error);
    }
    if (!(rel instanceof Rel)) throw unsupported(path, "the reference has no valid ECSON form");
  }
  // D234, REL_WRITE_REFERENCE: a reference is stored without its `data` snapshots; no value inside it may change.
  const payload = (rel as Rel).withoutData().value;
  return `{"${REL_MEMBER}":${toJson(payload, path, { codec: walk.codec, native: walk.native })}}`;
}

/** One host value as JSON text; `path` names the Field holding it (member names, no indexes, as field paths). */
function toJson(value: unknown, path: readonly string[], walk: Walk): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") {
    checkText(value, path);
    return JSON.stringify(value);
  }
  if (typeof value === "number") return numberText(value, path);
  if (Array.isArray(value)) return `[${value.map((element) => toJson(element, path, walk)).join(",")}]`;
  if (isPlainObject(value)) {
    const members: string[] = [];
    for (const name of Object.keys(value)) {
      const member = [...path, name];
      checkText(name, member, "a member name");
      members.push(`${JSON.stringify(escapeName(name))}:${toJson(value[name], member, walk)}`);
    }
    return `{${members.join(",")}}`;
  }
  const tag = tagOf(value, walk.codec);
  if (tag === undefined) throw unsupported(path, "a value outside the ECSON model has no jsonb form");
  if (tag === "$rel" && walk.native.has(tag)) return referenceText(value, path, walk);
  if (walk.downgrade === undefined) throw unsupported(path, `${tag} has no plain form inside a reference`);
  if (typeof value === "bigint") {
    const text = bigintText(value, path);
    walk.downgrade(path, `${tag} has no native type in a jsonb column: stored as a JSON number`);
    return text;
  }
  if (value instanceof Date && Number.isNaN(value.getTime())) throw unsupported(path, "an invalid date has no exact form in a jsonb column");
  // D233, REPR_DOWNGRADE: every other tag is stored in its plain JSON form (core `downgrade`'s `toPlain`) when that
  // form is a plain JSON tree this column holds exactly; otherwise UNSUPPORTED.
  let plain: unknown;
  try {
    plain = walk.codec.toPlain(value);
  } catch (error) {
    throw unsupported(path, `${tag} has no plain JSON form`, error);
  }
  const text = typeof plain === "bigint" ? bigintText(plain, path) : toJson(plain, path, { codec: walk.codec, native: walk.native });
  walk.downgrade(path, `${tag} has no native type in a jsonb column: stored in its plain JSON form`);
  return text;
}

/**
 * D233, D234: a value as the text of a `jsonb` parameter, with the TYPE_DOWNGRADED Fields it took (REPR_DOWNGRADE):
 * plain JSON values as they are (`$` names escaped), references as `{ "$rel": <payload> }` without `data` when `$rel`
 * is native, other tags in their plain JSON form, and UNSUPPORTED where that form would read back as another value.
 * `path` names the Field (the column). Pure; never mutates `value`.
 */
export function encodeJson(value: unknown, path: readonly string[], native: ReadonlySet<string>, codec: Codec): { text: string; warnings: DowngradedField[] } {
  const warnings: DowngradedField[] = [];
  const text = toJson(value, path, {
    codec,
    native,
    downgrade: (at, message) => {
      const field = fieldText(at);
      if (!warnings.some((warning) => warning.field === field)) warnings.push({ field, message: `${field}: ${message}` });
    },
  });
  return { text, warnings };
}

/** Whether an ECSON tree holds only plain values: no member name with a single leading `$` (a typed value). */
function plainTree(tree: JsonValue): boolean {
  if (Array.isArray(tree)) return tree.every(plainTree);
  if (tree === null || typeof tree !== "object") return true;
  return Object.entries(tree).every(([name, value]) => (!name.startsWith("$") || name.startsWith("$$")) && plainTree(value));
}

/**
 * D234, unquery D55: the stored form of a typed operand inside a `jsonb` column, for the translator (`nativeValue`):
 * a reference as `{ "$rel": <payload> }`, the form `encodeJson` writes. The payload of the ECSON tree is already the
 * stored one: ECSON escapes member names as D233 does (`$a` as `$$a`), and a payload holding a typed value (an id that
 * is a `bigint`) has no stored form, since `encodeJson` refuses it. A reference carrying `data` keeps it here, so it
 * equals no stored reference (stored ones never carry it), as the evaluator finds on the Resources read back. Every
 * other tag is never stored natively in `jsonb` (D233): `undefined`, so no stored value equals it.
 */
export const nativeValue: NativeValue = ({ tag, payload }) => (tag === REL_MEMBER && plainTree(payload) ? { [REL_MEMBER]: payload } : undefined);

/** D234: a reference payload read from `jsonb`, decoded by the codec (its References set decides between `Rel` and `UnknownTag`). */
export function readReference(payload: unknown, path: readonly string[], codec: Codec): unknown {
  try {
    return codec.decode({ [REL_MEMBER]: codec.encode(payload) });
  } catch (error) {
    throw unsupported(path, "the stored reference has no valid ECSON form", error);
  }
}
