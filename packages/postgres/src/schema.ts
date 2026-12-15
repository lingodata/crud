// D242 (SCHEMA_SOURCE_APPLY; S100, S108): every table has its own schema, its catalog, so the Schema extension writes
// a schema and the table's columns together. The provider's schema hooks (`ownSchema`, `acceptsDbType`,
// `inferDbType`, `convertValue`, `deriveSchema`) and the `applySchema` primitive: `prepare` is the dry run (every
// top-level property gets one column type of the `dbType` vocabulary, `types.ts`), `execute` runs inside the
// transaction that also writes the `@schema` Resource (D148), locks the table `ACCESS EXCLUSIVE`, reads its catalog and
// applies the difference with transactional DDL, so a failure of either write rolls both back. Nothing is checked
// outside the lock, so MongoDB's documented race (D199) does not exist here.

import { CrudError, idOf, isPlainObject, type Ctx, type KeySpec, type PrimitiveRequest, type ProviderSchemaHooks, type ResourceId } from "@crud-api/core";
import { createCodec, UnknownTag, type Codec } from "@ecson/core";
import type { ClientBase } from "pg";
import { describeColumns, loadCatalog, readFormOf, sameColumns, type Catalog, type Column } from "./catalog.ts";
import { acceptsCollation, derivedCollation, NATIVE_PREFIX, nativeCollation } from "./collation.ts";
import type { CollectionsDeps } from "./collections.ts";
import { decodeRow } from "./decode.ts";
import { catalogChanged, CHECK_VIOLATION, NOT_NULL_VIOLATION, sqlState, UNDEFINED_TABLE } from "./errors.ts";
import { assertKey, keyColumns } from "./keys.ts";
import { META_FIELD } from "./meta.ts";
import { isDataTableName, isSystemCollection } from "./names.ts";
import { qualified, quoteIdentifier, run } from "./sql.ts";
import { dbTypeText, isSupported, parseDbType, type ColumnKind, type ModelType } from "./types.ts";
import { checkIdentifier, encodeValue, POSTGRES_NATIVE_TAGS } from "./values.ts";

/** The default codec of `@ecson/core`: the host values `convertValue` makes (Temporal values) and checks. */
const DEFAULT_CODEC: Codec = createCodec();

/** The one `dbType` inference gives a property without a type (SCHEMA_DB_TYPE_INFER): any value, as a JSON tree (D233). */
const JSONB = "jsonb";

type Field = Readonly<Record<string, unknown>>;

// ---------------------------------------------------------------------------------------------------------------
// Pure hooks: the dbType vocabulary, compatibility, inference and conversion.

/**
 * The model type of the column each `estype` with a column type of its own needs (D230): the converted value of such
 * a Field is a host value of that type. The other `estype`s (`instant`, `zoneddatetime`, `duration`, `regexp`, `set`,
 * `map`, `rel`...) have no typed column: only `jsonb` holds them, references natively (D234), the others in their
 * plain JSON form (D233).
 */
const ESTYPE_MODELS: Readonly<Record<string, ModelType>> = Object.freeze({
  date: "date",
  bigint: "bigint",
  numberDecimal: "decimal",
  bytes: "bytes",
  plaindate: "plaindate",
  plaindatetime: "plaindatetime",
  plaintime: "plaintime",
  number: "number",
});

/** The `dbType` inferred for each `estype` (SCHEMA_DB_TYPE_INFER); a `Date` keeps milliseconds, so `timestamptz(3)`. */
const ESTYPE_DB_TYPES: Readonly<Record<string, string>> = Object.freeze({
  date: "timestamptz(3)",
  bigint: "int8",
  numberDecimal: "numeric",
  bytes: "bytea",
  plaindate: "date",
  plaindatetime: "timestamp",
  plaintime: "time",
  number: "float8",
  rel: JSONB,
});

/** The JSON types of `type` (a name or a list), `null` left out (D231: SQL NULL reads as `null` in every column). */
function jsonTypes(field: Field): string[] {
  const type = field.type;
  const types = typeof type === "string" ? [type] : Array.isArray(type) ? type.filter((t): t is string => typeof t === "string") : [];
  return types.filter((t) => t !== "null");
}

/** Whether the plain JSON form of a value of `model` is of the JSON type `type` (`$bigint` is an integer, a date a text). */
function plainFormIs(model: ModelType, type: string): boolean {
  switch (model) {
    case "number":
    case "bigint":
      return type === "number" || type === "integer";
    case "boolean":
      return type === "boolean";
    case "json":
      return true;
    case "meta":
      return false;
    default:
      return type === "string"; // strings, decimals, bytes (base64), dates and Temporal values
  }
}

/**
 * SCHEMA_DB_TYPE_CLIENT: whether a column of `kind` holds the values `field` describes. With `estype`, the converted
 * value is a host value of one model type (`ESTYPE_MODELS`), so the column must hold that type; without, the plain JSON
 * form of what the column holds must be of every JSON type of `type` (`int8` with `type: "string"` would read back as a
 * number): `null` is left out (D231), and a Field without `type` takes any column (`convertValue` converts its values).
 * `jsonb` holds every value. An array column needs `type: "array"` and items its element type allows.
 */
function compatible(kind: ColumnKind, field: Field, element = false): boolean {
  if (kind.model === "json" && (!kind.array || element)) return true;
  if (typeof field.estype === "string") {
    if (kind.array && !element) return false; // an array Field with `estype` holds a set or a map
    return ESTYPE_MODELS[field.estype] === kind.model;
  }
  const types = jsonTypes(field);
  if (kind.array && !element) {
    if (!types.every((type) => type === "array")) return false;
    return isPlainObject(field.items) ? compatible(kind, field.items, true) : true;
  }
  return types.every((type) => plainFormIs(kind.model, type));
}

/** ProviderSchemaHooks.acceptsDbType (SCHEMA_DB_TYPE_CLIENT): a `dbType` of the vocabulary that fits the Field (pure). */
export function acceptsDbType(dbType: string, field: Field): boolean {
  const kind = parseDbType(dbType);
  return kind !== undefined && compatible(kind, field);
}

/**
 * ProviderSchemaHooks.inferDbType (SCHEMA_DB_TYPE_INFER, D242): `estype` date and `string` with `format: "date-time"`
 * give `timestamptz(3)`, bigint `int8`, plaindate, plaindatetime, plaintime `date`, `timestamp`, `time`, numberDecimal
 * `numeric`, bytes `bytea`, `rel` `jsonb`; `string` gives `text`, `number` and `integer` `float8` (every JavaScript
 * number; `int8` would read back as a `bigint`), `boolean` `boolean`, `object`, several types and no type `jsonb`; an
 * array of an inferable scalar `T[]`, other arrays `jsonb`. The other `estype`s give none: they have no column type,
 * and `applySchema` asks for an explicit `dbType` (`jsonb`, which keeps their plain JSON form) rather than choosing it
 * silently.
 */
export function inferDbType(field: Field): string | undefined {
  if (typeof field.estype === "string") return ESTYPE_DB_TYPES[field.estype];
  const types = jsonTypes(field);
  if (types.length === 0) return JSONB;
  if (types.every((type) => type === "number" || type === "integer")) return "float8";
  if (types.length > 1) return JSONB;
  switch (types[0]) {
    case "string":
      return field.format === "date-time" ? "timestamptz(3)" : "text";
    case "boolean":
      return "boolean";
    case "array": {
      const element = isPlainObject(field.items) ? inferDbType(field.items) : undefined;
      // D230: one-dimensional arrays of typed scalars only; an array of arrays is a JSON tree.
      return element === undefined || element === JSONB || element.endsWith("[]") ? JSONB : `${element}[]`;
    }
    default:
      return JSONB; // object
  }
}

const ISO_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/** An ISO 8601 date-time with an offset, whose date exists (`Date.parse` would roll 2026-02-31 over to March); as `@crud-api/memory`. */
function parseDateTime(text: string): Date | undefined {
  const match = ISO_DATE_TIME.exec(text);
  if (match === null) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const last = new Date(0);
  last.setUTCFullYear(year, month, 0);
  if (month < 1 || month > 12 || day < 1 || day > last.getUTCDate()) return undefined;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Base64 text (RFC 4648 section 4, padded), the plain JSON form of ESType's bytes, as bytes. */
function fromBase64(text: string): Uint8Array | undefined {
  if (!BASE64.test(text)) return undefined;
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** One value (not `null`) as a host value of the column's model type, from its JSON form; other values unchanged. */
function toModel(kind: ColumnKind, value: unknown): unknown {
  switch (kind.model) {
    case "date":
      if (typeof value === "string") return parseDateTime(value) ?? value;
      return Number.isSafeInteger(value) ? new Date(value as number) : value;
    case "bigint":
      if (typeof value === "string" && /^-?[0-9]+$/.test(value)) return BigInt(value);
      return Number.isSafeInteger(value) ? BigInt(value as number) : value;
    case "decimal":
      return typeof value === "string" ? new UnknownTag("$numberDecimal", value) : value;
    case "bytes":
      return typeof value === "string" ? (fromBase64(value) ?? value) : value;
    case "plaindate":
    case "plaindatetime":
    case "plaintime":
      if (typeof value !== "string") return value;
      try {
        return DEFAULT_CODEC.decode({ [`$${kind.model}`]: value });
      } catch {
        return value; // not an ISO text of that type: refused below
      }
    default:
      return value;
  }
}

/**
 * ProviderSchemaHooks.convertValue (SCHEMA_VALUE_NO_ESTYPE): the JSON value as the host value the column of `dbType`
 * stores, element by element for an array: `timestamptz` from an ISO 8601 date-time with an offset or epoch
 * milliseconds; `int8` from integer text or a safe integer; `numeric` from its text (kept as written, D230); `bytea`
 * from base64 text; `date`, `timestamp`, `time` from their ISO text; every other value only checked. Then the value
 * must be one the column holds exactly (`values.ts`: a `varchar(n)` length, an integer range, a `numeric(p,s)` scale,
 * the fraction digits of a `time(p)`), so that what passes validation is what the column stores. `null` stays `null`
 * (D231). INVALID_INPUT otherwise. Pure.
 */
export function convertValue(dbType: string, value: unknown, native: ReadonlySet<string> = POSTGRES_NATIVE_TAGS): unknown {
  if (value === null) return null;
  const kind = parseDbType(dbType);
  if (kind === undefined) throw new CrudError("INVALID_INPUT", `the dbType ${dbType} is not one of PostgreSQL's types here (D242)`, { rule: "SCHEMA_VALUE_NO_ESTYPE" });
  const converted = kind.array && Array.isArray(value) ? value.map((element: unknown) => (element === null || element === undefined ? element : toModel(kind, element))) : kind.array ? value : toModel(kind, value);
  try {
    encodeValue(converted, kind, [], DEFAULT_CODEC, native);
  } catch (error) {
    if (!(error instanceof CrudError)) throw error;
    throw new CrudError("INVALID_INPUT", `the value cannot be converted to ${dbType}: ${error.message}`, { rule: "SCHEMA_VALUE_NO_ESTYPE" });
  }
  return converted;
}

// ---------------------------------------------------------------------------------------------------------------
// SCHEMA_DERIVE: the schema of a table, from its catalog.

/**
 * The JSON Schema keywords of a column of each model type in a derived schema. Decision: the ES types get their
 * `estype` (with the `type` of their plain form, SCHEMA_ESTYPE_TYPE), so both the ECSON and the plain JSON form of a
 * value pass validation and convert to what the column holds; a `float8` is `estype: "number"` because it holds `NaN`,
 * the infinities and `-0`. A `numeric` takes any value (`convertValue` converts its text and checks the rest): ESType
 * converts `numberDecimal` only with a codec that knows `$numberDecimal` (the BSON set), and `type: "string"` would
 * refuse the ECSON form. A `jsonb` column takes any value.
 */
function derivedField(kind: ColumnKind): Record<string, unknown> {
  switch (kind.model) {
    case "string":
      return { type: "string" };
    case "number":
      return kind.scalar === "int2" || kind.scalar === "int4" ? { type: "integer" } : { type: "number", estype: "number" };
    case "bigint":
      return { type: "integer", estype: "bigint" };
    case "boolean":
      return { type: "boolean" };
    case "bytes":
      return { type: "string", estype: "bytes" };
    case "date":
      return { type: "string", format: "date-time", estype: "date" };
    case "plaindate":
      return { type: "string", format: "date", estype: "plaindate" };
    case "plaindatetime":
    case "plaintime":
      return { type: "string", estype: kind.model };
    default:
      return {};
  }
}

/** A nullable column takes `null` too (D231: a `null` written stores SQL NULL, which reads as `null`). */
function nullable(schema: Record<string, unknown>): Record<string, unknown> {
  return typeof schema.type === "string" ? { ...schema, type: [schema.type, "null"] } : schema;
}

/**
 * SCHEMA_DERIVE: `{ type: "object", properties, required }` with one property per column of a supported type, in
 * column order (key columns included; `_meta` left out, SCHEMA_NO_META_FIELD), each with its `dbType`, nullable ones
 * taking `null`, `required` the NOT NULL columns. Columns of unsupported types are left out (they are not Fields,
 * D230). A composite-key table has no `_id` column: `_id` is described as a string with no column, since a schema must
 * describe it (SCHEMA_ID_FIELD). `null` for a table that does not exist or is not a Collection (no usable key, D236).
 */
export function derivedSchema(catalog: Catalog): Record<string, unknown> | null {
  if ("problem" in catalog.key) return null;
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const define = (name: string, value: unknown): void => {
    Object.defineProperty(properties, name, { value, writable: true, enumerable: true, configurable: true });
  };
  if (!catalog.byName.has("_id")) define("_id", { type: "string" });
  for (const column of catalog.columns) {
    if (column.name === META_FIELD || !isSupported(column.kind)) continue;
    const kind = column.kind;
    let schema = kind.array ? { type: "array", items: nullable(derivedField({ ...kind, array: false })) } : derivedField(kind);
    if (!column.notNull) schema = nullable(schema);
    // SCHEMA_COLLATION_DERIVE (D270): a string column under a collation that is not code point order states it.
    const collation = kind.model === "string" && kind.scalar !== "uuid" ? derivedCollation(column.collation) : undefined;
    define(column.name, { ...schema, dbType: dbTypeText(kind), ...(collation === undefined ? {} : { collation }) });
    if (column.notNull) required.push(column.name);
  }
  return required.length === 0 ? { type: "object", properties } : { type: "object", properties, required };
}

// ---------------------------------------------------------------------------------------------------------------
// applySchema: the dry run (prepare) and the DDL (execute).

/** A column the written schema describes. */
export interface DescribedColumn {
  readonly name: string;
  readonly kind: ColumnKind;
  /** `dbTypeText(kind)`. */
  readonly dbType: string;
  /** `required` (NOT NULL). */
  readonly notNull: boolean;
  /**
   * D270 (SCHEMA_COLLATION_SOURCE): the PostgreSQL collation of a string column, from a native `postgres:<name>` on
   * the Field or at the root of the schema (`COLLATE "<name>"` in the DDL); absent for `exact` and the UnQuery named
   * collations, which are expressions over the stored text and leave the column as it is.
   */
  readonly collation?: string;
}

/** What `prepare` makes of an `applySchema` request: the columns the schema describes. */
export interface SchemaPlan {
  readonly columns: readonly DescribedColumn[];
}

/** PostgreSQL's limit of columns per table, dropped columns included (their numbers are never reused). */
export const MAX_COLUMNS = 1600;

function incompatible(message: string, rule: string, data: Record<string, unknown>): CrudError {
  return new CrudError("SCHEMA_INCOMPATIBLE", message, { rule, data });
}

/** Keywords whose values are data, not subschemas: a `dbType` member inside them is not a keyword. */
const DATA_KEYWORDS: ReadonlySet<string> = new Set(["const", "enum", "default", "examples"]);

/**
 * Decision: a `dbType` below the top-level properties (nested properties, `items`, `$defs`, the root) names no column
 * (a column is a top-level Field, D229), so only `jsonb`, which says what a column holding the tree is, is accepted
 * there; any other fails SCHEMA_INCOMPATIBLE (SCHEMA_DB_TYPE_CLIENT).
 */
function checkNested(node: unknown, top: ReadonlySet<unknown>): void {
  if (Array.isArray(node)) {
    for (const item of node) checkNested(item, top);
    return;
  }
  if (!isPlainObject(node)) return;
  if (!top.has(node) && typeof node.dbType === "string" && parseDbType(node.dbType)?.model !== "json") {
    throw incompatible(`the dbType ${node.dbType} is below the top-level properties, where PostgreSQL has no column (only jsonb is accepted there)`, "SCHEMA_DB_TYPE_CLIENT", { dbType: node.dbType });
  }
  for (const [name, value] of Object.entries(node)) if (!DATA_KEYWORDS.has(name)) checkNested(value, top);
}

/**
 * `applySchema` in `prepare` (pure; the dry run of D138): one column per top-level property, `_meta` aside (the
 * extension refuses it, SCHEMA_NO_META_FIELD). A property's `dbType` must be accepted (SCHEMA_INCOMPATIBLE,
 * SCHEMA_DB_TYPE_CLIENT, `data.field`, `data.dbType`); one without is inferred (the extension stored the inferred one
 * already, SCHEMA_DB_TYPE_INFER), and an `estype` with no column type fails SCHEMA_INCOMPATIBLE asking for one.
 * Decisions: a property `true` is a `jsonb` column (any value), `false` describes no column; a schema without
 * `properties` (or a boolean schema) describes none; a `required` name without a property fails (no column type for
 * it). Field names follow D230 (63 bytes, UNSUPPORTED).
 */
export function planSchema(request: Extract<PrimitiveRequest, { kind: "applySchema" }>): SchemaPlan {
  const schema: unknown = request.schema;
  const properties = isPlainObject(schema) && isPlainObject(schema.properties) ? schema.properties : {};
  const required = new Set(isPlainObject(schema) && Array.isArray(schema.required) ? schema.required.filter((name): name is string => typeof name === "string") : []);
  checkNested(schema, new Set(Object.values(properties)));
  const rootCollation = isPlainObject(schema) && typeof schema.collation === "string" ? schema.collation : undefined;
  if (rootCollation !== undefined && !acceptsCollation(rootCollation)) throw unsupportedCollation(rootCollation, undefined);
  const columns: DescribedColumn[] = [];
  for (const [name, property] of Object.entries(properties)) {
    if (name === META_FIELD || property === false || (property !== true && !isPlainObject(property))) continue;
    checkIdentifier(name, [name]);
    const field: Field = property === true ? {} : property;
    const written = field.dbType;
    const dbType = typeof written === "string" ? written : inferDbType(field);
    if (dbType === undefined) {
      throw incompatible(`${name}: no PostgreSQL column type holds estype ${String(field.estype)} natively; declare dbType jsonb to keep its plain JSON form`, "SCHEMA_DB_TYPE_INFER", { field: name });
    }
    const kind = parseDbType(dbType);
    if (kind === undefined || !compatible(kind, field)) {
      throw incompatible(`the Data source does not accept the dbType ${dbType} (${name})`, "SCHEMA_DB_TYPE_CLIENT", { field: name, dbType });
    }
    const collation = columnCollation(name, kind, field, rootCollation);
    columns.push(Object.freeze({ name, kind, dbType: dbTypeText(kind), notNull: required.has(name), ...(collation === undefined ? {} : { collation }) }));
  }
  const described = new Set(columns.map((column) => column.name));
  for (const name of required) {
    if (!described.has(name) && name !== META_FIELD) throw incompatible(`${name} is required but has no property, so no column type`, "SCHEMA_SOURCE_INCOMPATIBLE", { field: name });
  }
  // D265: more columns than a PostgreSQL table holds, whatever the table, before any DDL; `execute` checks the exact
  // count, dropped columns included, under the lock.
  if (columns.length > MAX_COLUMNS) throw tooManyColumns(columns.length);
  return Object.freeze({ columns: Object.freeze(columns) });
}

/** SCHEMA_COLLATION_SOURCE: UNSUPPORTED naming the Field (or none for the root) and the collation. */
function unsupportedCollation(collation: string, field: string | undefined): CrudError {
  const where = field === undefined ? "the Collection" : `the Field ${field}`;
  return new CrudError("UNSUPPORTED", `the Data source cannot compare the text of ${where} under the collation "${collation}": PostgreSQL honours exact, the UnQuery named collations and its own postgres:<name> collations`, {
    rule: "SCHEMA_COLLATION_SOURCE",
    data: field === undefined ? { collation } : { field, collation },
  });
}

/**
 * D270: the PostgreSQL collation of a described column: the Field's `collation`, else the root's; a native
 * `postgres:<name>` on a string column (not uuid: a uuid has no collation) is the column's `COLLATE`; `exact` and the
 * named collations need nothing in the table (an expression compares them); any other name fails UNSUPPORTED
 * (SCHEMA_COLLATION_SOURCE). A native collation on a column that cannot hold one fails the same way.
 */
function columnCollation(name: string, kind: ColumnKind, field: Field, root: string | undefined): string | undefined {
  const declared = typeof field.collation === "string" ? field.collation : root;
  if (declared === undefined) return undefined;
  if (!acceptsCollation(declared)) throw unsupportedCollation(declared, name);
  const native = nativeCollation(declared);
  if (native === undefined) return undefined; // exact or a named collation: an expression, nothing in the table
  if (kind.model !== "string" || kind.scalar === "uuid") {
    if (typeof field.collation !== "string") return undefined; // the root's collation reaches text columns only
    throw unsupportedCollation(declared, name);
  }
  return native;
}

/**
 * D265 (SCHEMA_SOURCE_INCOMPATIBLE): a schema whose columns a PostgreSQL table cannot hold is a change the Data source
 * cannot apply, SCHEMA_INCOMPATIBLE, before any DDL (not UNSUPPORTED: the rule names this error for any change the Data
 * source cannot apply, and the limit is one of the Data source, like an unconvertible value).
 */
function tooManyColumns(needed: number): CrudError {
  return incompatible(`the table would need ${needed} column numbers, more than the ${MAX_COLUMNS} a PostgreSQL table holds (dropped columns keep theirs)`, "SCHEMA_SOURCE_INCOMPATIBLE", { limit: MAX_COLUMNS });
}

/**
 * Exact widenings (D242): the column's values keep their model type and read back identically after the cast, so the
 * type changes whatever the column holds. `int8` is not a widening of `int4` (a number would read back as a bigint).
 */
function widens(from: ColumnKind, to: ColumnKind): boolean {
  if (from.array !== to.array) return false;
  switch (from.scalar) {
    case "int2":
      return to.scalar === "int4" || to.scalar === "float8";
    case "int4":
    case "float4":
      return to.scalar === "float8";
    case "varchar":
      return to.scalar === "text" || (to.scalar === "varchar" && (to.length === undefined || (from.length !== undefined && to.length >= from.length)));
    case "numeric":
      return to.scalar === "numeric" && (to.precision === undefined || (from.precision !== undefined && to.scale === from.scale && to.precision >= from.precision));
    case "timestamptz":
    case "timestamp":
    case "time":
      return to.scalar === from.scalar && (to.fractionDigits ?? 6) >= (from.fractionDigits ?? 6);
    default:
      return false;
  }
}

/** What `applySchema`'s `execute` needs from the provider. */
export interface ApplyDeps {
  readonly collections: CollectionsDeps;
  readonly codec: Codec;
}

/** The constraint `requireEmpty` adds and drops at once (the table is locked `ACCESS EXCLUSIVE`, so nobody else sees it). */
const EMPTY_CHECK = "crud_schema_empty_check";

/**
 * `applySchema` in `execute` (SCHEMA_SOURCE_APPLY, SCHEMA_SOURCE_INCOMPATIBLE, D242), inside the caller's transaction
 * on `client`: locks the table `ACCESS EXCLUSIVE` (a concurrent write waits, then meets the new columns: its own
 * catalog check fails, D229), reads the catalog and applies the difference:
 * - a described column that does not exist: `ADD COLUMN`, nullable unless required;
 * - a column of another type: `ALTER COLUMN TYPE` when the change is an exact widening (`widens`), or when the column
 *   holds no value (`USING NULL`); otherwise SCHEMA_INCOMPATIBLE with `data.field`, `data.dbType` and `data.id`;
 * - `required` added: `SET NOT NULL`, SCHEMA_INCOMPATIBLE with `data.id` when a row holds NULL; removed: `DROP NOT NULL`;
 * - a column the schema does not describe: `DROP COLUMN`, as PostgreSQL's own `ALTER TABLE` does, even when stored
 *   Resources hold values in it (author ruling on S108: the loss follows the Data source's behaviour and is the user's
 *   responsibility, SCHEMA_NO_REVALIDATION).
 * Decisions: key columns are never changed: a property naming one must give its type (SCHEMA_INCOMPATIBLE otherwise),
 * one left out keeps it; `_id` of a composite-key table has no column (FIELDS_RESERVED) and is ignored; `_meta`, columns
 * of unsupported types and generated columns the schema does not describe are left as they are (they are not Fields
 * the API writes), and a generated column the schema changes fails SCHEMA_INCOMPATIBLE. Any failure throws, and the
 * primitive's savepoint rolls back every statement it ran (D240). The catalog read is checked against the locked
 * table's RowDescription, since the transaction's snapshot may predate a change committed by another session (as
 * `lockAndCheck`); data checks use what PostgreSQL validates with its latest snapshot under the lock (`SET NOT NULL`,
 * a CHECK constraint), so a row committed after the snapshot is never missed, only possibly unnamed (`data.id` absent).
 */
export async function executeSchemaPlan(client: ClientBase, request: Extract<PrimitiveRequest, { kind: "applySchema" }>, plan: SchemaPlan, deps: ApplyDeps): Promise<void> {
  const { collections, codec } = deps;
  const slug = request.collection;
  const table = qualified(collections.schema, slug);
  try {
    await client.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
  } catch (error) {
    if (sqlState(error) === UNDEFINED_TABLE) throw catalogChanged(table, error);
    throw error;
  }
  const current = await loadCatalog(client, collections.schema, slug, collections.meta);
  if (current === null || !sameColumns(await describeColumns(client, current), current.columns)) throw catalogChanged(table);
  const key = assertKey(request.key, current);
  const keyNames = new Set(current.primaryKey);
  const alter = (action: string): Promise<unknown> => client.query(`ALTER TABLE ${current.qualified} ${action}`);

  // D265: every ADD COLUMN takes a new column number, after the dropped ones; refused before any DDL.
  const added = plan.columns.filter((wanted) => !current.byName.has(wanted.name) && !(wanted.name === "_id" && !keyNames.has("_id") && current.primaryKey.length > 0)).length;
  if (added > 0) {
    const { rows } = await run(client, { text: "SELECT max(attnum) FROM pg_catalog.pg_attribute WHERE attrelid = $1::regclass AND attnum > 0", values: [current.qualified] });
    const last = Number(rows[0]?.[0] ?? 0);
    if (last + added > MAX_COLUMNS) throw tooManyColumns(last + added);
  }

  // D270 (SCHEMA_COLLATION_SOURCE): a native collation must name a deterministic collation the database knows and
  // finds on its search path; refused before any DDL, so an unknown name never reaches `COLLATE` as an internal error.
  // A nondeterministic one would compare loosely, and the column would become unreadable (D230).
  const natives = [...new Set(plan.columns.flatMap((column) => (column.collation === undefined ? [] : [column.collation])))];
  if (natives.length > 0) {
    const { rows } = await run(client, {
      text: `SELECT collname, collisdeterministic FROM pg_catalog.pg_collation
              WHERE collname IN (SELECT pg_catalog.jsonb_array_elements_text($1::jsonb)) AND pg_catalog.pg_collation_is_visible(oid)
                AND collencoding IN (-1, pg_catalog.pg_char_to_encoding(pg_catalog.getdatabaseencoding()))`,
      values: [JSON.stringify(natives)],
    });
    const usable = new Set(rows.filter((row) => row[1] === "t").map((row) => String(row[0])));
    for (const column of plan.columns) {
      if (column.collation !== undefined && !usable.has(column.collation)) throw unsupportedCollation(`${NATIVE_PREFIX}${column.collation}`, column.name);
    }
  }

  /** The Resource ID of the first row (in key order) matching `condition`, as the transaction's snapshot sees it. */
  async function firstId(condition: string): Promise<ResourceId | undefined> {
    const columns = keyColumns(current as Catalog);
    const order = columns.map((column) => `${quoteIdentifier(column.name)}${isSupported(column.kind) && column.kind.model === "string" && column.kind.scalar !== "uuid" ? ' COLLATE "C"' : ""}`);
    const { fields, rows } = await run(client, {
      text: `SELECT ${columns.map((column) => quoteIdentifier(column.name)).join(", ")} FROM ${(current as Catalog).qualified} WHERE ${condition} ORDER BY ${order.join(", ")} LIMIT 1`,
      values: [],
    });
    const row = rows[0];
    return row === undefined ? undefined : idOf(decodeRow(fields, row, codec, readFormOf(current as Catalog)), key as KeySpec, { codec });
  }

  const refusal = (message: string, data: Record<string, unknown>, id: ResourceId | undefined): CrudError =>
    incompatible(`${message}${id === undefined ? "" : ` (${id})`}`, "SCHEMA_SOURCE_INCOMPATIBLE", id === undefined ? data : { ...data, id });

  /** The column holds no value (only SQL NULL), else SCHEMA_INCOMPATIBLE. */
  async function requireEmpty(column: Column, why: string, data: Record<string, unknown>): Promise<void> {
    const name = quoteIdentifier(column.name);
    const id = await firstId(`${name} IS NOT NULL`);
    if (id !== undefined) throw refusal(why, data, id);
    // A row committed after this transaction's snapshot is invisible to the query above, not to the validation of a
    // constraint, which reads the latest committed rows (no other writer can run under the lock).
    try {
      await alter(`ADD CONSTRAINT ${quoteIdentifier(EMPTY_CHECK)} CHECK (${name} IS NULL)`);
    } catch (error) {
      if (sqlState(error) === CHECK_VIOLATION) throw refusal(why, data, undefined);
      throw error;
    }
    await alter(`DROP CONSTRAINT ${quoteIdentifier(EMPTY_CHECK)}`);
  }

  async function setNotNull(name: string, dbType: string): Promise<void> {
    const data = { field: name, dbType };
    const id = await firstId(`${quoteIdentifier(name)} IS NULL`);
    const why = `${name} cannot be required: a stored Resource has no value for it`;
    if (id !== undefined) throw refusal(why, data, id);
    try {
      await alter(`ALTER COLUMN ${quoteIdentifier(name)} SET NOT NULL`); // validated with the latest committed rows
    } catch (error) {
      if (sqlState(error) === NOT_NULL_VIOLATION) throw refusal(why, data, undefined);
      throw error;
    }
  }

  const described = new Set<string>();
  for (const wanted of plan.columns) {
    described.add(wanted.name);
    const { name, kind, dbType } = wanted;
    const existing = current.byName.get(name);
    if (name === "_id" && existing === undefined && !keyNames.has("_id") && current.primaryKey.length > 0) continue; // composite key
    if (keyNames.has(name)) {
      const same = existing !== undefined && isSupported(existing.kind) && dbTypeText(existing.kind) === dbType;
      if (!same) throw incompatible(`${name} is a key column of ${current.qualified} (${existing?.typeName ?? "?"}): its type cannot change to ${dbType}`, "SCHEMA_SOURCE_INCOMPATIBLE", { field: name, dbType });
      continue;
    }
    const collate = wanted.collation === undefined ? "" : ` COLLATE ${quoteIdentifier(wanted.collation)}`; // D270
    if (existing === undefined) {
      await alter(`ADD COLUMN ${quoteIdentifier(name)} ${dbType}${collate}`);
      if (wanted.notNull) await setNotNull(name, dbType);
      continue;
    }
    // D270: a column whose collation is not the one the schema asks for changes it (`ALTER COLUMN TYPE ... COLLATE`,
    // a rewrite that keeps every value); a schema that asks for none leaves the column's collation as it is.
    const recollate = wanted.collation !== undefined && existing.collation !== wanted.collation;
    const retype = !isSupported(existing.kind) || dbTypeText(existing.kind) !== dbType || recollate;
    if (!existing.writable && (retype || existing.notNull !== wanted.notNull)) {
      throw incompatible(`${name} is computed by PostgreSQL (a generated or identity column): the schema cannot change it`, "SCHEMA_SOURCE_INCOMPATIBLE", { field: name, dbType });
    }
    if (retype) {
      if (isSupported(existing.kind) && (dbTypeText(existing.kind) === dbType || widens(existing.kind, kind))) {
        await alter(`ALTER COLUMN ${quoteIdentifier(name)} TYPE ${dbType}${collate}`);
      } else {
        await requireEmpty(existing, `${name} cannot change from ${existing.typeName} to ${dbType}: a stored Resource has a value for it`, { field: name, dbType });
        await alter(`ALTER COLUMN ${quoteIdentifier(name)} TYPE ${dbType}${collate} USING NULL::${dbType}`);
      }
    }
    if (wanted.notNull && !existing.notNull) await setNotNull(name, dbType);
    else if (!wanted.notNull && existing.notNull) await alter(`ALTER COLUMN ${quoteIdentifier(name)} DROP NOT NULL`);
  }
  for (const column of current.columns) {
    if (described.has(column.name) || keyNames.has(column.name) || column.name === META_FIELD || !isSupported(column.kind) || !column.writable) continue;
    // S108 (author ruling): removing a property drops its column, values included, as ALTER TABLE ... DROP COLUMN does.
    await alter(`DROP COLUMN ${quoteIdentifier(column.name)}`);
  }
  // Later primitives of the transaction prepare against the new shape (the cache is reloaded by every `collection()`).
  const updated = await loadCatalog(client, collections.schema, slug, collections.meta);
  if (updated !== null) collections.catalogs.set(slug, updated);
}

// ---------------------------------------------------------------------------------------------------------------
// The hooks.

/** ProviderSchemaHooks over `deps` (D242); `native` is the provider's `nativeTypes` (references in `jsonb`, D234). */
export function schemaHooks(deps: CollectionsDeps, native: ReadonlySet<string>): ProviderSchemaHooks {
  return Object.freeze({
    // Every data Collection is a table with its own schema, also before its table exists (the Schema extension asks
    // before creating it, SCHEMA_COLLECTION_CREATE); system Collections are the provider's (D241).
    ownSchema: (slug: string, _ctx: Ctx) => !isSystemCollection(slug) && isDataTableName(slug),
    acceptsDbType,
    inferDbType,
    convertValue: (dbType: string, value: unknown) => convertValue(dbType, value, native),
    async deriveSchema(slug: string, ctx: Ctx): Promise<Record<string, unknown> | null> {
      ctx.signal?.throwIfAborted();
      if (isSystemCollection(slug) || !isDataTableName(slug)) return null;
      const catalog = await loadCatalog(deps.pool, deps.schema, slug, deps.meta);
      return catalog === null ? null : derivedSchema(catalog);
    },
  });
}
