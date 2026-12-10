// D237: Collections are the tables of the configured schema. `collection` loads a table's catalog into the cache
// `prepare` reads (D229); `createCollection` (explicit, and implicit creation) creates `_id text COLLATE "C" PRIMARY
// KEY` and nothing else, under an advisory lock on the name; `dropEmptyCollection` checks emptiness and drops in one
// transaction holding `ACCESS EXCLUSIVE`, so a concurrent insert is never lost (exact, unlike MongoDB's D197).

import type { CollectionInfo } from "@crud-api/core";
import type { ClientBase, Pool } from "pg";
import { describeColumns, hasImplicitShape, implicitCatalog, loadCatalog, sameColumns, type Catalog } from "./catalog.ts";
import { sqlState, UNDEFINED_TABLE } from "./errors.ts";
import { checkTableName, isDataTableName } from "./names.ts";
import { META_FIELD, type MetaTypes } from "./meta.ts";
import { inTransaction, qualified, quoteIdentifier, run, type Scope } from "./sql.ts";

const ID_KEY = Object.freeze({ kind: "id" as const });

export interface CollectionsDeps {
  readonly pool: Pool;
  readonly schema: string;
  /** D229: the catalog snapshot of each Collection, read by `prepare`. */
  readonly catalogs: Map<string, Catalog>;
  /** D235: the provider's checked `crud_meta` types, if they exist. */
  readonly meta?: MetaTypes;
  /** D235: tables the provider creates get `_meta crud_meta` (option `metaColumn`, when the types exist). */
  readonly metaColumn: boolean;
}

/**
 * The CollectionInfo of a table: its key (D236; `_id` when it has no usable one, whose problem `prepare` reports on
 * every operation), atomic writes on several Resources (every primitive runs in one transaction), and the ID kinds a
 * `uuid` key column takes.
 */
export function infoOf(catalog: Catalog): CollectionInfo {
  const info: { slug: string; key: CollectionInfo["key"]; atomic: boolean; idKinds?: CollectionInfo["idKinds"] } = {
    slug: catalog.table,
    key: "problem" in catalog.key ? ID_KEY : catalog.key.key,
    atomic: true,
  };
  if ("key" in catalog.key && catalog.key.idKinds !== undefined) info.idKinds = catalog.key.idKinds;
  return Object.freeze(info);
}

/** The Collection `slug`, its catalog loaded into the cache, or null when no such table exists (COLLECTION_NOT_FOUND). */
export async function collectionOf(deps: CollectionsDeps, slug: string): Promise<CollectionInfo | null> {
  const catalog = await loadCatalog(deps.pool, deps.schema, slug, deps.meta);
  if (catalog === null) {
    deps.catalogs.delete(slug);
    return null;
  }
  deps.catalogs.set(slug, catalog);
  return infoOf(catalog);
}

/** D237: the schema's tables, without system tables (names with `@`), partitions, views or foreign tables. */
export async function listCollections(deps: CollectionsDeps): Promise<string[]> {
  const { rows } = await run(deps.pool, {
    text: `SELECT c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY c.relname COLLATE "C"`,
    values: [deps.schema],
  });
  return rows.map((row) => row[0] as string).filter(isDataTableName);
}

/**
 * D237: creates the table of `slug` inside the transaction of `client` (`CREATE TABLE IF NOT EXISTS` under a
 * transaction-scoped advisory lock on the schema and name, so two concurrent creations both succeed), and loads its
 * catalog. Idempotent: an existing table is returned as it is.
 */
export async function createTable(client: ClientBase, deps: CollectionsDeps, slug: string, stale = false): Promise<CollectionInfo> {
  checkTableName(slug);
  await run(client, { text: "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", values: [`@crud-api/postgres ${deps.schema}`, slug] });
  const meta = deps.meta !== undefined && deps.metaColumn ? `, ${quoteIdentifier(META_FIELD)} ${deps.meta.cast}` : "";
  await client.query(`CREATE TABLE IF NOT EXISTS ${qualified(deps.schema, slug)} ("_id" text COLLATE "C" PRIMARY KEY${meta})`);
  let catalog = await loadCatalog(client, deps.schema, slug, deps.meta);
  if (catalog === null && stale) {
    // D240: inside a caller's REPEATABLE READ transaction whose snapshot predates a creation committed by another
    // session while this one waited for the advisory lock, `pg_catalog` does not show the table yet, but statements
    // reach it. It is used when its current columns are the ones this creation makes (`lockAndCheck` checks them
    // again before each statement); otherwise the data changed under the transaction (INTERNAL, as D179).
    const implicit = implicitCatalog(deps.schema, slug, deps.meta, deps.metaColumn);
    if (!sameColumns(await describeColumns(client, implicit), implicit.columns)) throw new Error(`postgres provider: ${implicit.qualified} was created with other columns while the transaction ran; rolled back`);
    catalog = implicit;
  }
  if (catalog === null) throw new Error(`postgres provider: ${qualified(deps.schema, slug)} exists and is not a table`);
  deps.catalogs.set(slug, catalog);
  return infoOf(catalog);
}

/** D237: `createTable` in its own transaction, or in the caller's (`scope`, D240). */
export function createCollection(deps: CollectionsDeps, slug: string, scope?: Scope): Promise<CollectionInfo> {
  return inTransaction(deps.pool, scope, "write", (client) => createTable(client, deps, slug, scope !== undefined));
}

/**
 * D237, D51: drops the table of `slug` when it holds no row, in one transaction holding `ACCESS EXCLUSIVE` (a
 * concurrent insert either committed before, and the table stays, or waits and then fails on the dropped table).
 * Decision: only a table of the shape `createCollection` makes is dropped; a table with other columns is the user's.
 */
export async function dropEmptyCollection(deps: CollectionsDeps, slug: string): Promise<boolean> {
  try {
    return await inTransaction(deps.pool, undefined, "write", async (client) => {
      await client.query(`LOCK TABLE ${qualified(deps.schema, slug)} IN ACCESS EXCLUSIVE MODE`);
      const catalog = await loadCatalog(client, deps.schema, slug, deps.meta);
      if (catalog === null || !hasImplicitShape(catalog)) return false;
      const { rows } = await run(client, { text: `SELECT EXISTS (SELECT FROM ${catalog.qualified})`, values: [] });
      if (rows[0]?.[0] !== "f") return false;
      await client.query(`DROP TABLE ${catalog.qualified}`);
      deps.catalogs.delete(slug);
      return true;
    });
  } catch (error) {
    if (sqlState(error) === UNDEFINED_TABLE) return false; // no such table
    throw error;
  }
}
