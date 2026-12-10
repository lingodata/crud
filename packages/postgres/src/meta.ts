// D235 (META_FIELD; S109): the Metadata member `_meta` in a composite type the provider owns. Users cannot declare
// `_meta` (SCHEMA_NO_META_FIELD) and `jsonb` cannot hold an event's `timestamp` natively, so the provider creates, in
// its schema, `crud_meta_event (name, "timestamp" timestamptz(3), author, reason, comments)` and `crud_meta (version
// float8, hash, status, events crud_meta_event[], ancestor jsonb, origin jsonb)`; tables it creates get a nullable
// `_meta crud_meta` column. A `_meta` value is one composite literal: `events`, an object in the model, is the array of
// its events in member order (the event name in `name`), the references `ancestor` and `origin` take the reference form
// of `jsonb` (D234). Anything outside this shape is UNSUPPORTED (rule REPR_NATIVE_STORAGE).
//
// Decision (D235, D231): `_meta` is a control member, not a Field, so SQL NULL reads as absent, not as `null`: a NULL
// `_meta` column leaves `_meta` out of the Resource, a NULL member leaves the member out (Metadata writes no `status`
// until one is set, and a Resource written while Metadata is off has no `_meta`: reading `_meta: null` would show a
// reserved member the core drops on input, FIELDS_RESERVED_UNSUPPORTED). Accordingly a `null` member has no stored
// form (it would read back absent) and fails, and the filter mappings of the members read NULL as missing.

import { isPlainObject, tagOf } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import type { FieldMapping } from "@unquery/postgres";
import type { ClientBase, Pool } from "pg";
import { checkText, encodeJson, unsupported } from "./json.ts";
import { arrayLiteral, encodeValue } from "./values.ts";
import { qualified, quoteIdentifier, run } from "./sql.ts";
import { columnKind, type ColumnKind } from "./types.ts";

/** The Metadata member (META_FIELD) and the provider's composite types (D235). */
export const META_FIELD = "_meta";
export const META_TYPE = "crud_meta";
export const META_EVENT_TYPE = "crud_meta_event";

/** The members of `_meta`, in the attribute order of `crud_meta`. */
export const META_MEMBERS = ["version", "hash", "status", "events", "ancestor", "origin"] as const;
/** The members of an event besides its name, in the attribute order of `crud_meta_event` (after `name`). */
export const EVENT_MEMBERS = ["timestamp", "author", "reason", "comments"] as const;

/** The `_meta` members the translator compares, with their model types (`_meta.version` is a number, D235). */
export const META_SCALARS: Readonly<Record<string, "number" | "string">> = Object.freeze({ version: "number", hash: "string", status: "string" });

/** The composite types of a schema, once checked (D235). */
export interface MetaTypes {
  /** The OID of `crud_meta`: a column of it named `_meta` is the Metadata member. */
  readonly oid: number;
  /** `"schema".crud_meta`, the cast of a bound `_meta` literal. */
  readonly cast: string;
}

const TEXT = 25;
const FLOAT8 = 701;
const TIMESTAMPTZ = 1184;
const JSONB = 3802;

/** The DDL of the two types (D235); text members collate as `"C"` (code point order, D238). */
function createStatements(schema: string): { event: string; meta: string } {
  const event = qualified(schema, META_EVENT_TYPE);
  return {
    event: `CREATE TYPE ${event} AS (name text COLLATE "C", "timestamp" timestamptz(3), author text COLLATE "C", reason text COLLATE "C", comments text COLLATE "C")`,
    meta: `CREATE TYPE ${qualified(schema, META_TYPE)} AS (version float8, hash text COLLATE "C", status text COLLATE "C", events ${event}[], ancestor jsonb, origin jsonb)`,
  };
}

/** One attribute of a composite type: name, type OID, modifier, deterministic collation. */
type Attribute = [string, number, number, boolean];

/** The composite types named `crud_meta_event` and `crud_meta` in `schema` (stand-alone composites only), with their attributes. */
const TYPES_QUERY = `SELECT t.typname, t.oid::int8, t.typarray::int8,
    (SELECT json_agg(json_build_array(a.attname, a.atttypid::int8, a.atttypmod, coalesce(l.collisdeterministic, true)) ORDER BY a.attnum)
       FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_collation l ON l.oid = a.attcollation
      WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped)
  FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace JOIN pg_catalog.pg_class c ON c.oid = t.typrelid
 WHERE n.nspname = $1 AND t.typname IN ('${META_EVENT_TYPE}', '${META_TYPE}') AND t.typtype = 'c' AND c.relkind = 'c'`;

interface Found {
  readonly oid: number;
  readonly arrayOid: number;
  readonly attributes: readonly Attribute[];
}

async function findTypes(on: Pick<ClientBase, "query">, schema: string): Promise<Map<string, Found>> {
  const { rows } = await run(on, { text: TYPES_QUERY, values: [schema] });
  return new Map(rows.map((row) => [row[0] as string, { oid: Number(row[1]), arrayOid: Number(row[2]), attributes: JSON.parse(row[3] ?? "[]") as Attribute[] }]));
}

/** Whether `attributes` are exactly `expected` (name, type, modifier), every collation deterministic. */
function sameAttributes(attributes: readonly Attribute[], expected: readonly [string, number, number][]): boolean {
  return attributes.length === expected.length && attributes.every(([name, oid, typmod, deterministic], i) => {
    const [n, o, m] = expected[i] as [string, number, number];
    return name === n && oid === o && typmod === m && deterministic;
  });
}

/**
 * D235: the checked types of `schema`, or `undefined` when they do not exist. Types of the same names with another
 * shape fail (RangeError): `_meta` would not read back as written.
 */
export async function inspectMeta(on: Pick<ClientBase, "query">, schema: string): Promise<MetaTypes | undefined> {
  const found = await findTypes(on, schema);
  const event = found.get(META_EVENT_TYPE);
  const meta = found.get(META_TYPE);
  if (meta === undefined) return undefined;
  const shape = `${qualified(schema, META_EVENT_TYPE)} and ${qualified(schema, META_TYPE)} must be the types D235 describes (see the README)`;
  if (event === undefined) throw new RangeError(`${META_TYPE} exists without ${META_EVENT_TYPE}: ${shape}`);
  const eventShape: [string, number, number][] = [["name", TEXT, -1], ["timestamp", TIMESTAMPTZ, 3], ["author", TEXT, -1], ["reason", TEXT, -1], ["comments", TEXT, -1]];
  const metaShape: [string, number, number][] = [["version", FLOAT8, -1], ["hash", TEXT, -1], ["status", TEXT, -1], ["events", event.arrayOid, -1], ["ancestor", JSONB, -1], ["origin", JSONB, -1]];
  if (!sameAttributes(event.attributes, eventShape) || !sameAttributes(meta.attributes, metaShape)) throw new RangeError(`the types have another shape: ${shape}`);
  return Object.freeze({ oid: meta.oid, cast: qualified(schema, META_TYPE) });
}

/**
 * D235: creates the types of `schema` that do not exist, idempotent and safe under concurrency: one transaction holding
 * an advisory lock on the schema, each `CREATE TYPE` guarded by a catalog check made after the lock (READ COMMITTED: a
 * creation committed by a concurrent setup is seen).
 */
export async function setupMeta(pool: Pool, schema: string): Promise<void> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    await run(client, { text: "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", values: ["@crud-api/postgres types", schema] });
    const found = await findTypes(client, schema);
    const ddl = createStatements(schema);
    if (!found.has(META_EVENT_TYPE)) await client.query(ddl.event);
    if (!found.has(META_TYPE)) await client.query(ddl.meta);
    await client.query("COMMIT");
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollback) {
      broken = rollback instanceof Error ? rollback : new Error(String(rollback));
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

/** The `ALTER TABLE` that gives a table the `_meta` column (README, D235). */
export const addMetaColumn = (table: string, schema: string): string => `ALTER TABLE ${table} ADD COLUMN ${quoteIdentifier(META_FIELD)} ${qualified(schema, META_TYPE)}`;

// ---------------------------------------------------------------------------------------------------------------
// Writes

const TEXT_KIND = columnKind(TEXT, -1, true) as ColumnKind;
const FLOAT8_KIND = columnKind(FLOAT8, -1, true) as ColumnKind;
const TIMESTAMPTZ_KIND = columnKind(TIMESTAMPTZ, 3, true) as ColumnKind;

/** A composite literal of field texts: each non-null field quoted, `"` and `\` escaped; NULL an empty field. */
export function recordLiteral(fields: readonly (string | null)[]): string {
  return `(${fields.map((field) => (field === null ? "" : `"${field.replace(/[\\"]/g, "\\$&")}"`)).join(",")})`;
}

/** The members of a plain object, refusing any outside `allowed` and any `null` (it would read back absent). */
function membersOf(value: Record<string, unknown>, allowed: readonly string[], path: readonly string[]): void {
  for (const name of Object.keys(value)) {
    if (!allowed.includes(name)) throw unsupported([...path, name], `${path.join(".")} has no member ${JSON.stringify(name)} here (D235: ${allowed.join(", ")})`);
    if (value[name] === null) throw unsupported([...path, name], "a null member has no stored form: NULL reads as an absent member (D235)");
  }
}

/** A text member (`hash`, `status`, an event's `author`...): a string, or absent (NULL). */
function textMember(value: unknown, path: readonly string[], codec: Codec): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string") throw unsupported(path, `must be a string to be stored in ${META_TYPE} (D235)`);
  checkText(value, path);
  return encodeValue(value, TEXT_KIND, path, codec).text;
}

/** `ancestor`, `origin`: a reference (`$rel`, stored natively) in its `jsonb` form (D234), or absent. */
function referenceMember(value: unknown, path: readonly string[], native: ReadonlySet<string>, codec: Codec): string | null {
  if (value === undefined) return null;
  if (tagOf(value, codec) !== "$rel" || !native.has("$rel")) throw unsupported(path, "must be a reference ($rel) stored natively (D235, D124)");
  return encodeJson(value, path, native, codec).text;
}

function eventLiteral(name: string, event: unknown, path: readonly string[], codec: Codec): string {
  checkText(name, path, "an event name");
  if (!isPlainObject(event)) throw unsupported(path, "an event must be an object (D235)");
  membersOf(event, EVENT_MEMBERS, path);
  const timestamp = event.timestamp;
  let at: string | null = null;
  if (timestamp !== undefined) {
    if (tagOf(timestamp, codec) !== "$date") throw unsupported([...path, "timestamp"], "an event timestamp must be a $date stored natively (D235, D124)");
    at = encodeValue(timestamp, TIMESTAMPTZ_KIND, [...path, "timestamp"], codec).text;
  }
  return recordLiteral([name, at, textMember(event.author, [...path, "author"], codec), textMember(event.reason, [...path, "reason"], codec), textMember(event.comments, [...path, "comments"], codec)]);
}

/**
 * D235: a `_meta` value as the composite literal of `crud_meta` (bound as `$n::"schema".crud_meta`), or `null` for
 * NULL (`_meta: null`, D231). Pure; UNSUPPORTED (rule REPR_NATIVE_STORAGE, `data.field` the member) for any member,
 * event member or value outside the shape.
 */
export function encodeMeta(value: unknown, native: ReadonlySet<string>, codec: Codec): string | null {
  const path = [META_FIELD];
  if (value === null) return null;
  if (!isPlainObject(value)) throw unsupported(path, `must be an object to be stored in ${META_TYPE} (D235)`);
  membersOf(value, META_MEMBERS, path);
  let version: string | null = null;
  if (value.version !== undefined) {
    if (typeof value.version !== "number") throw unsupported([...path, "version"], `must be a number to be stored in ${META_TYPE} (D235)`);
    version = encodeValue(value.version, FLOAT8_KIND, [...path, "version"], codec).text;
  }
  let events: string | null = null;
  if (value.events !== undefined) {
    if (!isPlainObject(value.events)) throw unsupported([...path, "events"], "must be an object of events (D235)");
    const object = value.events;
    events = arrayLiteral(Object.keys(object).map((name) => eventLiteral(name, object[name], [...path, "events", name], codec)));
  }
  return recordLiteral([
    version,
    textMember(value.hash, [...path, "hash"], codec),
    textMember(value.status, [...path, "status"], codec),
    events,
    referenceMember(value.ancestor, [...path, "ancestor"], native, codec),
    referenceMember(value.origin, [...path, "origin"], native, codec),
  ]);
}

// ---------------------------------------------------------------------------------------------------------------
// Filters and sorting

/**
 * D235: the translator's mappings of the `_meta` members it compares, as composite field expressions
 * (`("_meta")."version"`), NULL read as missing (the Decision above). `_meta` itself lies above them, which the
 * translator refuses.
 */
export function metaMappings(): Record<string, FieldMapping> {
  const fields: Record<string, FieldMapping> = {};
  for (const [member, type] of Object.entries(META_SCALARS)) fields[`${META_FIELD}.${member}`] = { column: [META_FIELD, member], type, nullAs: "missing" };
  return fields;
}

/** The SQL expression of a scalar `_meta` member (`("_meta")."status"`) and the kind its values have. */
export function metaMember(member: string): { readonly expression: string; readonly kind: ColumnKind } | undefined {
  const type = Object.hasOwn(META_SCALARS, member) ? META_SCALARS[member] : undefined;
  if (type === undefined) return undefined;
  return { expression: `(${quoteIdentifier(META_FIELD)}).${quoteIdentifier(member)}`, kind: type === "number" ? FLOAT8_KIND : TEXT_KIND };
}
