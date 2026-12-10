import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { createPostgresProvider, type PostgresProvider } from "../src/index.ts";
import { NOTEBOOKS_SQL, notebookPrefix } from "./notebooks-sql.ts";

/** The prefix of the schemas the reference Server creates (`crud_notebooks_` and 12 hex characters). */
export const NOTEBOOKS_PREFIX = "crud_notebooks_";

/** The non-superuser login role of `scripts/test-db.sh postgres up` that native SQL Views run as (D243, D246). */
export const VIEWS_ROLE = "crud_views";

export { notebookPrefix };

export interface PostgresReferenceStorage {
  readonly provider: PostgresProvider;
  /** The fresh schema the provider uses. */
  readonly schema: string;
  /** Drops the schema, then ends both pools even if the drop failed. */
  release(): Promise<void>;
}

/** `url` with the user and password of the Views role (`crud_views`, password `crud_views`). */
function viewsUrlOf(url: string): string {
  const parsed = new URL(url);
  parsed.username = VIEWS_ROLE;
  parsed.password = VIEWS_ROLE;
  return parsed.toString();
}

/**
 * Connects to the PostgreSQL server at `url` and creates a provider over a fresh schema holding the tables of
 * notebooks.sql (D245: implicit creation off, D237), as its own system storage (the system tables are created on first
 * write, D241). Native SQL Views run as `crud_views`, which gets `USAGE` on the schema and `SELECT` on its tables, never
 * as a superuser (no `allowSuperuser`, D243). A failure after connecting releases what was made.
 */
export async function startPostgresProvider(url: string): Promise<PostgresReferenceStorage> {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  const viewsPool = new pg.Pool({ connectionString: viewsUrlOf(url), max: 4 });
  const schema = `${NOTEBOOKS_PREFIX}${randomBytes(6).toString("hex")}`;
  const release = async (): Promise<void> => {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await Promise.allSettled([pool.end(), viewsPool.end()]);
    }
  };
  try {
    await pool.query(`CREATE SCHEMA "${schema}"`);
    // The provider first: its setup creates the crud_meta types (D235) the tables' _meta columns use.
    const provider = await createPostgresProvider({ pool, schema, implicitCollections: false, views: { pool: viewsPool } });
    const client = await pool.connect();
    try {
      await client.query(`SET search_path TO "${schema}"`);
      await client.query(readFileSync(NOTEBOOKS_SQL, "utf8"));
      await client.query(`GRANT USAGE ON SCHEMA "${schema}" TO ${VIEWS_ROLE}; GRANT SELECT ON ALL TABLES IN SCHEMA "${schema}" TO ${VIEWS_ROLE}`);
    } finally {
      await client.query("RESET search_path").catch(() => {});
      client.release();
    }
    return { provider, schema, release };
  } catch (error) {
    await release().catch(() => {}); // the creation error is the one to report
    throw error;
  }
}

/** The names of the schemas of the PostgreSQL server at `url` that start with `prefix`, sorted. */
export async function schemasNamed(url: string, prefix: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query<{ nspname: string }>("SELECT nspname FROM pg_catalog.pg_namespace WHERE starts_with(nspname, $1) ORDER BY nspname", [prefix]);
    return rows.map((row) => row.nspname);
  } finally {
    await client.end();
  }
}
