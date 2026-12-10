// D241 (design 6.10, D6, D198): the system Collections the Schema, Views and Async extensions keep their documents in,
// as tables of the same name in the provider's schema, with columns the provider fixes from each extension's stored
// shape: `@schema` (packages/schema `writes.ts`: `_id`, `validation`, `schema`, `_meta`), `<slug>/@views`
// (packages/views `writes.ts`: `_id`, `description`, `query`, `queryFormat`, `sort`, `fields`, `params`, `schema`,
// `_meta`) and `@operations` (packages/async `OperationDocument`: dates and `pollInterval` as `float8`, `progress` and
// `context` as `jsonb`, `meta` and `output` ECSON text). A member outside these columns is UNSUPPORTED like any Field
// (D232), so a change of an extension's shape fails loudly. A table is created on the first write, under the advisory
// lock of its name and inside the write's transaction (the caller's when one is open, D240), and reads as empty
// before. The extensions call the primitives without `collection()`, so `prepare` always works on the fixed shape and
// `execute` checks the table against it (D229).
//
// Decision (D241): in a system table SQL NULL reads as an absent member, not as `null` (D231 is about data tables):
// the extensions write their documents with members left out (a View without `description`, an operation without
// `completedAt`), and read them back expecting the same shape (the Views extension refuses `sort: null` when a View is
// patched), as every other provider returns them.

import { CrudError, type CollectionInfo, ID_KEY } from "@crud-api/core";
import type { ClientBase } from "pg";
import { catalogOf, type Catalog, type Column } from "./catalog.ts";
import { META_FIELD, META_TYPE, type MetaTypes } from "./meta.ts";
import { checkTableName, isSystemCollection } from "./names.ts";
import { qualified, quoteIdentifier, run } from "./sql.ts";
import { columnKind, metaKind } from "./types.ts";

/** The system Collections D241 gives a table shape. */
export type SystemKind = "schema" | "views" | "operations";

/** The kind of a system Collection name, or `undefined` for a data name or a system name without a shape. */
export function systemKind(slug: string): SystemKind | undefined {
  if (slug === "@schema") return "schema";
  if (slug === "@operations") return "operations";
  const at = slug.indexOf("/@");
  // `<slug>/@views`: Slugs never contain `@` or `/` (COLLECTION_SLUG).
  if (at > 0 && slug.slice(at) === "/@views" && !/[@/]/.test(slug.slice(0, at))) return "views";
  return undefined;
}

interface SqlType {
  readonly sql: string;
  readonly oid: number;
  readonly name: string;
}

const TEXT: SqlType = { sql: 'text COLLATE "C"', oid: 25, name: "text" };
const JSONB: SqlType = { sql: "jsonb", oid: 3802, name: "jsonb" };
const FLOAT8: SqlType = { sql: "float8", oid: 701, name: "double precision" };

/** The columns after `_id` of each system table, in order (`_meta` last where the extension's Resources have it). */
const COLUMNS: Readonly<Record<SystemKind, readonly (readonly [string, SqlType])[]>> = {
  schema: [
    ["validation", TEXT],
    ["schema", JSONB],
  ],
  views: [
    ["description", TEXT],
    ["query", JSONB], // a JSON tree, or the template text as a JSON string
    ["queryFormat", TEXT],
    ["sort", JSONB], // a field list: a string or an array of strings
    ["fields", JSONB],
    ["params", JSONB],
    ["schema", JSONB],
  ],
  operations: [
    ["status", TEXT],
    ["operation", TEXT],
    ["collection", TEXT],
    ["progress", JSONB],
    ["createdAt", FLOAT8],
    ["updatedAt", FLOAT8],
    ["completedAt", FLOAT8],
    ["expiresAt", FLOAT8],
    ["pollInterval", FLOAT8],
    ["owner", TEXT],
    ["context", JSONB],
    ["meta", TEXT],
    ["output", TEXT],
  ],
};

/** Whether the Resources of a system Collection carry `_meta`: those written through CRUD operations (Metadata). */
const WITH_META: Readonly<Record<SystemKind, boolean>> = { schema: true, views: true, operations: false };

const column = (name: string, attnum: number, type: SqlType, notNull = false): Column =>
  Object.freeze({ name, attnum, typeOid: type.oid, typmod: -1, typeName: type.name, notNull, writable: true, kind: Object.freeze(columnKind(type.oid, -1, true)) });

/**
 * D241: the catalog of the system table `slug`, as the provider creates it (`fingerprint` null: `execute` compares
 * the table's columns with it). UNSUPPORTED for a system name D241 has no shape for, or one PostgreSQL would truncate
 * (63 bytes, `orders/@views` with a 57-byte Slug).
 */
export function systemCatalog(schema: string, slug: string, meta: MetaTypes | undefined, metaColumn: boolean): Catalog {
  const kind = systemKind(slug);
  if (kind === undefined) throw new CrudError("UNSUPPORTED", `the system Collection ${slug} has no table shape here (D241: @schema, <slug>/@views, @operations)`, { rule: "REPR_NATIVE_STORAGE" });
  checkTableName(slug);
  const columns = [column("_id", 1, TEXT, true), ...COLUMNS[kind].map(([name, type], i) => column(name, i + 2, type))];
  if (WITH_META[kind] && meta !== undefined && metaColumn) {
    columns.push(Object.freeze({ name: META_FIELD, attnum: columns.length + 1, typeOid: meta.oid, typmod: -1, typeName: META_TYPE, notNull: false, writable: true, kind: metaKind(meta.cast) }));
  }
  return catalogOf(schema, slug, columns, ["_id"], null, null, meta, true);
}

/** The CollectionInfo of a system Collection: it always exists, keyed by `_id` (as `@crud-api/memory`). */
export function systemInfo(slug: string): CollectionInfo {
  return Object.freeze({ slug, key: ID_KEY, atomic: true });
}

/** Whether `slug` is served as a system table under the options (`systemCollections`). */
export const isSystemTable = (slug: string, systemCollections: boolean): boolean => systemCollections && isSystemCollection(slug);

/**
 * D241: creates the system table of `catalog` if it does not exist, inside the transaction of `client`, under the
 * advisory lock of its name (the one `createTable` takes, so two first writes both succeed). The caller then checks the
 * table's columns against `catalog` (`lockAndCheck`), so a table of another shape is never written through.
 */
export async function createSystemTable(client: ClientBase, catalog: Catalog): Promise<void> {
  await run(client, { text: "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", values: [`@crud-api/postgres ${catalog.schema}`, catalog.table] });
  const definitions = catalog.columns.map((c) => {
    if (c.name === "_id") return `${quoteIdentifier(c.name)} ${TEXT.sql} PRIMARY KEY`;
    if (c.name === META_FIELD) return `${quoteIdentifier(c.name)} ${(catalog.meta as MetaTypes).cast}`;
    const type = [TEXT, JSONB, FLOAT8].find((t) => t.oid === c.typeOid) as SqlType;
    return `${quoteIdentifier(c.name)} ${type.sql}`;
  });
  await client.query(`CREATE TABLE IF NOT EXISTS ${qualified(catalog.schema, catalog.table)} (${definitions.join(", ")})`);
}

/** Whether the table of `catalog` exists now (`to_regclass` reads the current catalog, also in an older snapshot). */
export async function tableExists(client: ClientBase, catalog: Catalog): Promise<boolean> {
  const { rows } = await run(client, { text: "SELECT to_regclass($1) IS NOT NULL", values: [catalog.qualified] });
  return rows[0]?.[0] === "t";
}
