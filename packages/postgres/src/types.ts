// D230: the column types PostgreSQL stores exactly, each read back as exactly one model type, and the column kinds
// they make (type, array, length, precision). Everything else is unsupported, with the reason in the error message.

/**
 * The model type a column holds (D230); the `type` of the translator's field mapping (unquery D55). `meta` is the
 * `_meta` column of the provider's `crud_meta` type (D235), whose members the translator maps one by one.
 */
export type ModelType = "string" | "number" | "bigint" | "decimal" | "boolean" | "bytes" | "date" | "plaindate" | "plaindatetime" | "plaintime" | "json" | "meta";

/** The supported PostgreSQL base types, by their canonical names. */
export type ScalarName =
  | "text"
  | "varchar"
  | "uuid"
  | "float8"
  | "float4"
  | "int2"
  | "int4"
  | "int8"
  | "numeric"
  | "bool"
  | "bytea"
  | "timestamptz"
  | "date"
  | "timestamp"
  | "time"
  | "jsonb"
  /** D235: the provider's composite type of the Metadata member `_meta` (not a Field type). */
  | "crud_meta";

interface Scalar {
  readonly name: ScalarName;
  readonly oid: number;
  /** The OID of the one-dimensional array type `T[]`; absent where D230 has no array of it (`jsonb`). */
  readonly arrayOid?: number;
  readonly model: ModelType;
}

/** The built-in type OIDs of `pg_type` (stable across PostgreSQL versions). */
const SCALARS: readonly Scalar[] = [
  { name: "bool", oid: 16, arrayOid: 1000, model: "boolean" },
  { name: "bytea", oid: 17, arrayOid: 1001, model: "bytes" },
  { name: "int8", oid: 20, arrayOid: 1016, model: "bigint" },
  { name: "int2", oid: 21, arrayOid: 1005, model: "number" },
  { name: "int4", oid: 23, arrayOid: 1007, model: "number" },
  { name: "text", oid: 25, arrayOid: 1009, model: "string" },
  { name: "float4", oid: 700, arrayOid: 1021, model: "number" },
  { name: "float8", oid: 701, arrayOid: 1022, model: "number" },
  { name: "varchar", oid: 1043, arrayOid: 1015, model: "string" },
  { name: "date", oid: 1082, arrayOid: 1182, model: "plaindate" },
  { name: "time", oid: 1083, arrayOid: 1183, model: "plaintime" },
  { name: "timestamp", oid: 1114, arrayOid: 1115, model: "plaindatetime" },
  { name: "timestamptz", oid: 1184, arrayOid: 1185, model: "date" },
  { name: "numeric", oid: 1700, arrayOid: 1231, model: "decimal" },
  { name: "uuid", oid: 2950, arrayOid: 2951, model: "string" },
  // D230: one-dimensional arrays are of the typed scalars only; a `jsonb` column holds JSON arrays itself.
  { name: "jsonb", oid: 3802, model: "json" },
];

const BY_OID: ReadonlyMap<number, Scalar> = new Map(SCALARS.map((scalar) => [scalar.oid, scalar]));
const BY_ARRAY_OID: ReadonlyMap<number, Scalar> = new Map(SCALARS.flatMap((scalar) => (scalar.arrayOid === undefined ? [] : [[scalar.arrayOid, scalar] as const])));
const BY_NAME: ReadonlyMap<ScalarName, Scalar> = new Map(SCALARS.map((scalar) => [scalar.name, scalar]));

/** OIDs of types PostgreSQL ships that D230 refuses, with the reason (the message of the UNSUPPORTED error). */
const REFUSED: ReadonlyMap<number, string> = new Map([
  [18, `"char" holds one byte, not a string`],
  [19, "name truncates strings to 63 bytes"],
  [114, "json keeps the text as written (duplicate members, spacing): use jsonb"],
  [1042, "char(n) pads strings with spaces"],
  [1186, "interval folds weeks into days and has no exact model type"],
  [1266, "timetz has no model type"],
]);

/** The PostgreSQL text of a column type, as `format_type` writes it, for messages. */
export type TypeName = string;

/** What a column holds: the model type, the PostgreSQL type, and the limits D230 checks per value. */
export interface ColumnKind {
  readonly model: ModelType;
  readonly scalar: ScalarName;
  /** A one-dimensional array `T[]` of `scalar` (elements of `model` or `null`). */
  readonly array: boolean;
  /**
   * The cast of a bound parameter: the base type without modifier (`varchar`, `numeric[]`), so that PostgreSQL's
   * assignment applies the column's modifier and fails where it would not fit (an explicit `varchar(3)` cast
   * truncates silently); the values were checked against the modifier in `prepare` before.
   */
  readonly cast: string;
  /** `varchar(n)`: at most `n` code points. */
  readonly length?: number;
  /** `numeric(p,s)`: `p` and `s` (`s` may be negative or above `p` since PostgreSQL 15). */
  readonly precision?: number;
  readonly scale?: number;
  /** `timestamptz(p)`, `timestamp(p)`, `time(p)`: fractional second digits kept (6 without modifier). */
  readonly fractionDigits?: number;
}

/** A column type D230 refuses, with why. */
export interface UnsupportedKind {
  readonly unsupported: string;
}

export const isSupported = (kind: ColumnKind | UnsupportedKind): kind is ColumnKind => !("unsupported" in kind);

/** `varchar(n)` and `numeric(p,s)` store their modifier with a 4-byte header (PostgreSQL's VARHDRSZ). */
const VARHDRSZ = 4;

function withModifier(scalar: Scalar, typmod: number, array: boolean): ColumnKind | UnsupportedKind {
  const cast = array ? `${scalar.name}[]` : scalar.name;
  const base = { model: scalar.model, scalar: scalar.name, array, cast };
  switch (scalar.name) {
    case "varchar":
      return typmod < 0 ? base : { ...base, length: typmod - VARHDRSZ };
    case "numeric": {
      if (typmod < 0) return base;
      const packed = typmod - VARHDRSZ;
      // PostgreSQL 15+: the scale is an 11-bit signed field (-1000..1000), the precision the upper 16 bits.
      const scale = ((packed & 0x7ff) ^ 1024) - 1024;
      return { ...base, precision: (packed >> 16) & 0xffff, scale };
    }
    case "timestamptz": {
      const fractionDigits = typmod < 0 ? 6 : typmod;
      // D230: a Date has milliseconds, so `timestamptz(p)` with p < 3 would round them.
      if (fractionDigits < 3) return { unsupported: `timestamptz(${fractionDigits}) rounds the milliseconds of a date` };
      return { ...base, fractionDigits };
    }
    case "timestamp":
    case "time":
      return { ...base, fractionDigits: typmod < 0 ? 6 : typmod };
    default:
      return base;
  }
}

/**
 * D230: the kind of a column of type `typeOid` (a scalar or its array type), modifier `typmod` and collation (for
 * strings: a nondeterministic collation compares loosely, so equal keys and filters would match twins), or why it is
 * unsupported. Domains, enums, composite and extension types (`citext`) are unsupported: their OIDs are not here.
 */
export function columnKind(typeOid: number, typmod: number, collationDeterministic: boolean): ColumnKind | UnsupportedKind {
  const scalar = BY_OID.get(typeOid);
  const element = scalar === undefined ? BY_ARRAY_OID.get(typeOid) : undefined;
  const found = scalar ?? element;
  if (found === undefined) return { unsupported: REFUSED.get(typeOid) ?? `the type with OID ${typeOid} has no exact model type here` };
  if (found.model === "string" && found.name !== "uuid" && !collationDeterministic) {
    return { unsupported: "a nondeterministic collation compares strings loosely" };
  }
  return withModifier(found, typmod, element !== undefined);
}

/** The scalar of a type OID (`T` for `T[]` too) and whether it is the array type; `undefined` for other types. */
export function scalarOf(typeOid: number): { readonly scalar: ScalarName; readonly array: boolean } | undefined {
  const scalar = BY_OID.get(typeOid);
  if (scalar !== undefined) return { scalar: scalar.name, array: false };
  const element = BY_ARRAY_OID.get(typeOid);
  return element === undefined ? undefined : { scalar: element.name, array: true };
}

/** The OID of a supported scalar (or of its array type). */
export function oidOf(name: ScalarName, array = false): number {
  const scalar = BY_NAME.get(name) as Scalar;
  const oid = array ? scalar.arrayOid : scalar.oid;
  if (oid === undefined) throw new TypeError(`${name} has no array type here (D230)`);
  return oid;
}

/** A column type in DDL form with its modifier (`varchar(3)`, `numeric(10,2)[]`), for messages and DDL. */
export function sqlTypeOf(kind: ColumnKind): string {
  let text: string = kind.scalar;
  if (kind.length !== undefined) text += `(${kind.length})`;
  else if (kind.precision !== undefined) text += `(${kind.precision},${kind.scale ?? 0})`;
  else if (kind.fractionDigits !== undefined && kind.fractionDigits !== 6) text += `(${kind.fractionDigits})`;
  return kind.array ? `${text}[]` : text;
}

/**
 * D235: the kind of a `_meta` column of the provider's `crud_meta` composite type; `cast` is the type's qualified name
 * (`"schema".crud_meta`), so a `_meta` value binds as one composite literal.
 */
export function metaKind(cast: string): ColumnKind {
  return Object.freeze({ model: "meta", scalar: "crud_meta", array: false, cast });
}

// ---------------------------------------------------------------------------------------------------------------
// D242: the `dbType` vocabulary of the Schema extension, PostgreSQL type names as written in DDL.

/** The names a `dbType` may use (lowercase, spaces collapsed), by the scalar they name. */
const DB_TYPE_NAMES: ReadonlyMap<string, ScalarName> = new Map([
  ["text", "text"],
  ["varchar", "varchar"],
  ["uuid", "uuid"],
  ["float8", "float8"],
  ["double precision", "float8"],
  ["float4", "float4"],
  ["real", "float4"],
  ["int2", "int2"],
  ["smallint", "int2"],
  ["int4", "int4"],
  ["integer", "int4"],
  ["int8", "int8"],
  ["bigint", "int8"],
  ["numeric", "numeric"],
  ["boolean", "bool"],
  ["bool", "bool"],
  ["bytea", "bytea"],
  ["timestamptz", "timestamptz"],
  ["date", "date"],
  ["timestamp", "timestamp"],
  ["time", "time"],
  ["jsonb", "jsonb"],
]);

/** PostgreSQL's largest `varchar(n)` and `numeric` precision, and the range of a `numeric` scale (PostgreSQL 15+). */
const MAX_VARCHAR = 10_485_760;
const MAX_NUMERIC_PRECISION = 1000;
const MAX_NUMERIC_SCALE = 1000;
/** Fractional second digits of `timestamptz(p)`, `timestamp(p)`, `time(p)`: PostgreSQL keeps at most 6. */
const MAX_FRACTION_DIGITS = 6;

const DB_TYPE_FORM = /^([a-z0-9 ]+?)(?:\((\d+)(?:,(-?\d+))?\))?$/;

/**
 * D242: the column kind a `dbType` names, or `undefined` when it is outside the vocabulary: the names of D230 as written
 * in DDL, case-insensitive, with their modifiers (`varchar(n)`, `numeric(p)`, `numeric(p,s)`, `timestamptz(p)` with
 * `p >= 3`, `timestamp(p)`, `time(p)`) and one-dimensional arrays `T[]` of the typed scalars. Pure; refuses what D230
 * refuses (`timestamptz(2)`, `jsonb[]`) and what PostgreSQL would refuse or change silently (`varchar(0)`,
 * `timestamp(7)`, which PostgreSQL reduces to 6).
 */
export function parseDbType(dbType: string): ColumnKind | undefined {
  const text = dbType.trim().toLowerCase().replace(/\s+/g, " ").replace(/ ?([(),[\]]) ?/g, "$1");
  const array = text.endsWith("[]");
  const match = DB_TYPE_FORM.exec(array ? text.slice(0, -2) : text);
  if (match === null) return undefined;
  const name = DB_TYPE_NAMES.get(match[1] as string);
  if (name === undefined || (array && name === "jsonb")) return undefined;
  const scalar = BY_NAME.get(name) as Scalar;
  const first = match[2] === undefined ? undefined : Number(match[2]);
  const second = match[3] === undefined ? undefined : Number(match[3]);
  const base = { model: scalar.model, scalar: name, array, cast: array ? `${name}[]` : name };
  if (first === undefined) {
    if (name === "timestamptz" || name === "timestamp" || name === "time") return Object.freeze({ ...base, fractionDigits: MAX_FRACTION_DIGITS });
    return Object.freeze(base);
  }
  switch (name) {
    case "varchar":
      return second === undefined && first >= 1 && first <= MAX_VARCHAR ? Object.freeze({ ...base, length: first }) : undefined;
    case "numeric": {
      const scale = second ?? 0;
      return first >= 1 && first <= MAX_NUMERIC_PRECISION && Math.abs(scale) <= MAX_NUMERIC_SCALE ? Object.freeze({ ...base, precision: first, scale }) : undefined;
    }
    case "timestamptz":
    case "timestamp":
    case "time": {
      // D230: a Date has milliseconds, so `timestamptz(p)` with p < 3 would round them.
      const least = name === "timestamptz" ? 3 : 0;
      return second === undefined && first >= least && first <= MAX_FRACTION_DIGITS ? Object.freeze({ ...base, fractionDigits: first }) : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * D242: the one spelling of a column type in the `dbType` vocabulary (`boolean`, `float8`, `numeric(10,2)`,
 * `timestamptz(3)`, `text[]`), the form `deriveSchema` returns and the one two types are compared by; `timestamptz`
 * means `timestamptz(6)`, as in PostgreSQL. Also the type text of the DDL `applySchema` runs.
 */
export function dbTypeText(kind: ColumnKind): string {
  let text: string = kind.scalar === "bool" ? "boolean" : kind.scalar;
  if (kind.length !== undefined) text += `(${kind.length})`;
  else if (kind.precision !== undefined) text += `(${kind.precision},${kind.scale ?? 0})`;
  else if (kind.fractionDigits !== undefined && kind.fractionDigits !== MAX_FRACTION_DIGITS) text += `(${kind.fractionDigits})`;
  return kind.array ? `${text}[]` : text;
}
