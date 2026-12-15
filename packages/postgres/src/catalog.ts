// D229: real columns and the catalog snapshot. `collection(slug)` loads the table's catalog (columns with type OID,
// modifier, collation and nullability; primary key; a fingerprint computed by PostgreSQL) into the provider's cache,
// and `prepare`, pure, works on that snapshot only. `execute` first takes the table lock its statement needs, then
// compares the fingerprint: a change since `prepare` (another session's `ALTER COLUMN TYPE` would turn an exact bound
// value into an assignment cast) aborts with a plain Error (INTERNAL), never a write through a stale cast.

import type { ClientBase } from "pg";
import { catalogChanged, sqlState, UNDEFINED_TABLE } from "./errors.ts";
import { keyOf, type KeyOf } from "./keys.ts";
import { qualified, run } from "./sql.ts";
import type { ReadForm } from "./decode.ts";
import type { MetaTypes } from "./meta.ts";
import { columnKind, isSupported, metaKind, type ColumnKind, type UnsupportedKind } from "./types.ts";

/** D235: the Metadata member and the provider's composite type (as `meta.ts` names them). */
const META_FIELD = "_meta";
const META_TYPE = "crud_meta";

/** A column of a table, as the catalog describes it. */
export interface Column {
  readonly name: string;
  readonly attnum: number;
  readonly typeOid: number;
  readonly typmod: number;
  /** `format_type` of the column, for messages. */
  readonly typeName: string;
  readonly notNull: boolean;
  /** False for a generated column or an identity column `GENERATED ALWAYS`: PostgreSQL computes it. */
  readonly writable: boolean;
  /** D270: the collation of a collatable column (`pg_collation.collname`, as `COLLATE` names it); absent when the type has none. */
  readonly collation?: string;
  readonly kind: ColumnKind | UnsupportedKind;
}

/** The snapshot of a table that `prepare` works on. */
export interface Catalog {
  readonly schema: string;
  readonly table: string;
  /** `"schema"."table"`, quoted. */
  readonly qualified: string;
  readonly columns: readonly Column[];
  readonly byName: ReadonlyMap<string, Column>;
  /** The primary key's column names in key order, and its constraint name (empty, null: no primary key). */
  readonly primaryKey: readonly string[];
  readonly primaryKeyName: string | null;
  /** The Collection key of D236, or why the table has none (UNSUPPORTED on every operation). */
  readonly key: KeyOf;
  /** PostgreSQL's fingerprint of the table definition (D229); `null` for the shape implicit creation will make. */
  readonly fingerprint: string | null;
  /** D235: the provider's `crud_meta` type, if it exists: the type of the `_meta` column and how reads recognize it. */
  readonly meta?: MetaTypes;
  /** D235: the table has a `_meta` column of `crud_meta` (`meta`). */
  readonly hasMeta: boolean;
  /** D241: a system table of the fixed shape `system.ts` gives it; SQL NULL reads absent there. */
  readonly system: boolean;
}

/** How the rows of `catalog` read (D235, D241). */
export function readFormOf(catalog: Catalog): ReadForm {
  return { ...(catalog.meta === undefined ? {} : { metaOid: catalog.meta.oid }), omitNull: catalog.system };
}

/** Something that runs a query: a client, or the pool (which checks one out for the query). */
export type Queryable = Pick<ClientBase, "query">;

/**
 * The fingerprint of the relation `c` (D229): its OID, every attribute (number, name, type, modifier, NOT NULL,
 * collation, dropped, generated, identity) and its primary key columns, hashed by PostgreSQL.
 */
const FINGERPRINT = `md5(concat_ws('|', c.oid::text,
  (SELECT string_agg(format('%s %I %s %s %s %s %s %s %s', a.attnum, a.attname, a.atttypid, a.atttypmod, a.attnotnull, a.attcollation, a.attisdropped, a.attgenerated, a.attidentity), ',' ORDER BY a.attnum)
     FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0),
  (SELECT array_to_string(k.conkey, ',') FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'p')))`;

/** D237: a Collection is an ordinary or partitioned table of the schema (never a partition, a view or a foreign table). */
const RELATION = `FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p') AND NOT c.relispartition`;

const CATALOG_QUERY = `SELECT ${FINGERPRINT},
  (SELECT k.conname FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'p'),
  (SELECT json_agg(a.attname ORDER BY o.i) FROM pg_catalog.pg_constraint k, unnest(k.conkey) WITH ORDINALITY AS o(attnum, i)
     JOIN pg_catalog.pg_attribute a ON a.attnum = o.attnum WHERE k.conrelid = c.oid AND k.contype = 'p' AND a.attrelid = c.oid),
  (SELECT json_agg(json_build_array(a.attnum, a.attname, a.atttypid::int8, a.atttypmod, a.attnotnull, coalesce(l.collisdeterministic, true), l.collname,
      a.attgenerated = '' AND a.attidentity <> 'a', format_type(a.atttypid, a.atttypmod)) ORDER BY a.attnum)
     FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_collation l ON l.oid = a.attcollation
    WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped)
  ${RELATION}`;

const FINGERPRINT_QUERY = `SELECT ${FINGERPRINT} ${RELATION}`;

/**
 * D262: whether a row version of the table's catalog that the transaction's snapshot still sees (its attributes, its
 * primary key constraint) was deleted or replaced by a transaction that has committed since: then the definition
 * changed after the snapshot (NOT NULL, collation, generation, identity, type, name, dropped, primary key). The 32-bit
 * `xmax` becomes the full transaction ID through the snapshot's `xmax`, from which it lies within 2^31. The table lock
 * held makes the answer final: any change has committed or aborted, or waits for this transaction. An aborted change
 * and this transaction's own DDL (in progress) are not changes; GRANT, ANALYZE, VACUUM and new indexes leave these rows
 * alone.
 */
const CHANGED_SINCE_SNAPSHOT_QUERY = `SELECT EXISTS (SELECT 1 FROM (
    SELECT a.xmax FROM pg_catalog.pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0
    UNION ALL SELECT k.xmax FROM pg_catalog.pg_constraint k WHERE k.conrelid = $1::regclass AND k.contype = 'p'
  ) v, (SELECT pg_catalog.pg_snapshot_xmax(pg_catalog.pg_current_snapshot())::text::numeric AS r) s
  WHERE v.xmax::text <> '0'
    AND pg_catalog.pg_xact_status((s.r + ((v.xmax::text::numeric - s.r % 4294967296 + 6442450944) % 4294967296 - 2147483648))::text::xid8) = 'committed')`;

type ColumnRow = [number, string, number, number, boolean, boolean, string | null, boolean, string];

/** The catalog snapshot of `columns` and `primaryKey`; `fingerprint` as PostgreSQL computed it. */
export function catalogOf(schema: string, table: string, columns: readonly Column[], primaryKey: readonly string[], primaryKeyName: string | null, fingerprint: string | null, meta?: MetaTypes, system = false): Catalog {
  return Object.freeze({
    system,
    ...(meta === undefined ? {} : { meta }),
    hasMeta: columns.some((column) => column.name === META_FIELD && isSupported(column.kind) && column.kind.model === "meta"),
    schema,
    table,
    qualified: qualified(schema, table),
    columns: Object.freeze([...columns]),
    byName: new Map(columns.map((column) => [column.name, column])),
    primaryKey: Object.freeze([...primaryKey]),
    primaryKeyName,
    key: keyOf(columns, primaryKey),
    fingerprint,
  });
}

/** Loads the catalog of `schema.table`, or `null` when no such table exists (D229, D237). */
export async function loadCatalog(on: Queryable, schema: string, table: string, meta?: MetaTypes): Promise<Catalog | null> {
  const { rows } = await run(on, { text: CATALOG_QUERY, values: [schema, table] });
  const row = rows[0];
  if (row === undefined) return null;
  const [fingerprint, primaryKeyName, keyJson, columnsJson] = row;
  const columns = (JSON.parse(columnsJson ?? "[]") as ColumnRow[]).map(([attnum, name, typeOid, typmod, notNull, deterministic, collation, writable, typeName]) =>
    Object.freeze({ name, attnum, typeOid, typmod, typeName, notNull, writable, kind: kindOf(name, typeOid, typmod, deterministic, meta), ...(collation === null ? {} : { collation }) }),
  );
  return catalogOf(schema, table, columns, JSON.parse(keyJson ?? "[]") as string[], primaryKeyName ?? null, fingerprint as string, meta);
}

/**
 * D230, D235: the kind of a column. `_meta` is the Metadata member, never a Field: only a column of the provider's
 * `crud_meta` type holds it; `crud_meta` holds nothing else.
 */
function kindOf(name: string, typeOid: number, typmod: number, deterministic: boolean, meta: MetaTypes | undefined): ColumnKind | UnsupportedKind {
  const isMetaType = meta !== undefined && typeOid === meta.oid;
  if (name === META_FIELD) return isMetaType ? metaKind(meta.cast) : Object.freeze({ unsupported: `the Metadata member _meta is kept in a column of the provider's ${META_TYPE} type (D235)` });
  if (isMetaType) return Object.freeze({ unsupported: `${META_TYPE} is the type of the _meta column only (D235)` });
  return Object.freeze(columnKind(typeOid, typmod, deterministic));
}

/**
 * D237, D235: the table implicit creation and `createCollection` make: `_id text COLLATE "C" PRIMARY KEY`, plus
 * `_meta crud_meta` when `metaColumn` (the `meta` argument: the provider's checked types).
 */
export function implicitCatalog(schema: string, table: string, meta?: MetaTypes, metaColumn = meta !== undefined): Catalog {
  const id: Column = Object.freeze({ name: "_id", attnum: 1, typeOid: 25, typmod: -1, typeName: "text", notNull: true, writable: true, kind: Object.freeze(columnKind(25, -1, true)) });
  const columns = [id];
  if (meta !== undefined && metaColumn) columns.push(Object.freeze({ name: META_FIELD, attnum: 2, typeOid: meta.oid, typmod: -1, typeName: META_TYPE, notNull: false, writable: true, kind: metaKind(meta.cast) }));
  return catalogOf(schema, table, columns, ["_id"], null, null, meta);
}

/**
 * Whether a loaded catalog has the shape `createCollection` makes, with or without the `_meta` column (D237, D235):
 * only such a table is ever dropped.
 */
export function hasImplicitShape(catalog: Catalog): boolean {
  const [id, ...others] = catalog.columns;
  const metaOnly = others.length === 0 || (others.length === 1 && catalog.hasMeta);
  return metaOnly && id?.name === "_id" && id.typeOid === 25 && id.typmod === -1 && catalog.primaryKey.length === 1 && catalog.primaryKey[0] === "_id";
}

/** Whether two catalogs have the same columns (names, types, modifiers, in order) and the same primary key. */
export function sameShape(a: Catalog, b: Catalog): boolean {
  return (
    a.columns.length === b.columns.length &&
    a.columns.every((column, i) => column.name === b.columns[i]?.name && column.typeOid === b.columns[i]?.typeOid && column.typmod === b.columns[i]?.typmod) &&
    a.primaryKey.join("\u0000") === b.primaryKey.join("\u0000")
  );
}

/** A column as a statement's RowDescription reports it (`pg`'s FieldDef members the check reads). */
interface DescribedField {
  readonly name: string;
  readonly columnID: number;
  readonly dataTypeID: number;
  readonly dataTypeModifier: number;
}

/**
 * The columns of the table as the server's current relation cache has them, from the RowDescription of
 * `SELECT * FROM t LIMIT 0`. Unlike a query on `pg_catalog`, which inside a REPEATABLE READ transaction reads the
 * transaction's snapshot (possibly older than a committed `ALTER TABLE`), the RowDescription is what the next statement
 * will run against once the table lock is held.
 */
export async function describeColumns(client: ClientBase, catalog: Pick<Catalog, "qualified">): Promise<readonly DescribedField[]> {
  const result = await client.query({ text: `SELECT * FROM ${catalog.qualified} LIMIT 0`, rowMode: "array" });
  return result.fields as readonly DescribedField[];
}

/** Whether described columns are exactly `columns`: same names, numbers, types and modifiers, in order. */
export function sameColumns(fields: readonly DescribedField[], columns: readonly Column[]): boolean {
  return (
    fields.length === columns.length &&
    fields.every((field, i) => {
      const column = columns[i] as Column;
      return field.name === column.name && field.columnID === column.attnum && field.dataTypeID === column.typeOid && field.dataTypeModifier === column.typmod;
    })
  );
}

/**
 * D229: inside the transaction of `client`, takes the table lock of the statement (`ROW EXCLUSIVE` for writes,
 * `ACCESS SHARE` for reads; both wait for an `ALTER TABLE` and block it until commit), then checks that the table is
 * still the one `prepare` saw: same fingerprint, or for an implicit creation the implicit shape. Throws a plain Error
 * (INTERNAL) otherwise.
 *
 * `stale`: the transaction may hold a snapshot taken before the lock (a caller's REPEATABLE READ transaction, D240),
 * so `pg_catalog` would show the table as it was then: a column type changed since would still match, and a value
 * bound for the old type would reach the new one through an assignment cast. Decision: there the check compares the
 * RowDescription of the locked table (names, numbers, types and modifiers of the columns), which is current, and
 * (D262) asks whether a catalog row the snapshot sees was changed by a transaction committed since
 * (`CHANGED_SINCE_SNAPSHOT_QUERY`), which also catches a change of collation, NOT NULL, generation, identity or
 * primary key alone.
 */
export async function lockAndCheck(client: ClientBase, catalog: Catalog, mode: "ROW EXCLUSIVE" | "ACCESS SHARE", stale = false): Promise<void> {
  try {
    await client.query(`LOCK TABLE ${catalog.qualified} IN ${mode} MODE`);
  } catch (error) {
    if (sqlState(error) === UNDEFINED_TABLE) throw catalogChanged(catalog.qualified, error); // dropped since
    throw error;
  }
  if (stale) {
    if (!sameColumns(await describeColumns(client, catalog), catalog.columns)) throw catalogChanged(catalog.qualified);
    const { rows } = await run(client, { text: CHANGED_SINCE_SNAPSHOT_QUERY, values: [catalog.qualified] });
    if (rows[0]?.[0] === "t") throw catalogChanged(catalog.qualified);
    return;
  }
  if (catalog.fingerprint === null) {
    const current = await loadCatalog(client, catalog.schema, catalog.table, catalog.meta);
    if (current === null || !sameShape(current, catalog)) throw catalogChanged(catalog.qualified);
    return;
  }
  const { rows } = await run(client, { text: FINGERPRINT_QUERY, values: [catalog.schema, catalog.table] });
  if (rows[0]?.[0] !== catalog.fingerprint) throw catalogChanged(catalog.qualified);
}
