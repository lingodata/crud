// D320, D321 (building-a-provider 4.16, D296): what the provider needs in a schema it did not create, added only on
// request, never silently. `setupPostgresCollections` reads the catalog under the advisory lock the `_meta` types have
// always been created under, computes the items missing for the features asked and applies them in one transaction
// (all or nothing); an item that exists with another shape is reported in `conflicts`, never changed. The CLI
// `crud-api-postgres setup` and the provider's `autoSetup` (the `_meta` column only) call it.

import type { ClientBase, Pool, PoolClient } from "pg";
import { describeMeta, META_EVENT_TYPE, META_FIELD, META_TYPE, metaTypeStatements } from "./meta.ts";
import { qualified, quoteIdentifier, run, type Rows } from "./sql.ts";

/** The features a schema may need setting up for: the `_meta` types and column (D235), the read-only role of Views (D243). */
export type PostgresFeature = "metadata" | "views";

export const POSTGRES_FEATURES: readonly PostgresFeature[] = Object.freeze(["metadata", "views"]);

/** One thing the setup adds, with the SQL that adds it (a new role's password masked). */
export interface SetupItem {
  readonly kind: "type" | "column" | "role" | "grant";
  readonly target: string;
  readonly sql: string;
}

/** Something that exists with another shape than the provider needs: reported, never changed. */
export interface SetupConflict {
  readonly target: string;
  readonly found: string;
  readonly expected: string;
}

export interface PostgresSetupOptions {
  /** The provider's schema; default `public`. */
  readonly schema?: string;
  /** The tables to set up: `metadata` gives them the `_meta` column, `views` grants the views role `SELECT` on them. */
  readonly tables?: readonly string[];
  readonly features: readonly PostgresFeature[];
  /** The login role native SQL Views run as; required with `views`. */
  readonly viewsRole?: string;
  /** The password of the views role, used only when the setup creates it. */
  readonly viewsPassword?: string;
  /** Report what is missing without changing anything. */
  readonly dryRun?: boolean;
}

export interface PostgresSetupResult {
  /** The items added (none in a dry run or when nothing was missing). */
  readonly added: readonly SetupItem[];
  /** The items missing before the run (what a dry run would add). */
  readonly missing: readonly SetupItem[];
  readonly conflicts: readonly SetupConflict[];
}

/** A missing item and the statement that adds it (which may carry a password the item never shows). */
interface Step {
  readonly item: SetupItem;
  readonly statement: string;
}

/** D235: the advisory lock the setup runs under (the key `setupMeta` used, so older providers serialize with it). */
const LOCK = "@crud-api/postgres types";

/** Privileges the views role must not have on a table it reads (S110: Views are read-only). */
const WRITE_PRIVILEGES = ["INSERT", "UPDATE", "DELETE", "TRUNCATE"] as const;

/** A shell word for the setup command quoted in errors. */
const shellWord = (word: string): string => (/^[\w.@%+=:,/-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

/** D320: the CLI command that sets up `tables` of `schema` for `features`, quoted by the errors that name what is missing. */
export function setupCommand(schema: string, tables: readonly string[], features: readonly PostgresFeature[]): string {
  const words = ["crud-api-postgres", "setup", ...tables.map(shellWord)];
  if (schema !== "public") words.push("--schema", shellWord(schema));
  if (features.includes("metadata")) words.push("--metadata");
  if (features.includes("views")) words.push("--views-role", "<role>");
  return words.join(" ");
}

async function rows(on: Pick<ClientBase, "query">, text: string, values: readonly string[]): Promise<Rows["rows"]> {
  return (await run(on, { text, values })).rows;
}

/** The items missing and the conflicts, read on `client` (under the lock). Throws for a missing schema or table. */
async function plan(client: PoolClient, schema: string, options: PostgresSetupOptions): Promise<{ steps: Step[]; conflicts: SetupConflict[] }> {
  const steps: Step[] = [];
  const conflicts: SetupConflict[] = [];
  const add = (kind: SetupItem["kind"], target: string, statement: string, sql = statement): void => void steps.push({ item: Object.freeze({ kind, target, sql }), statement });
  if ((await rows(client, "SELECT FROM pg_catalog.pg_namespace WHERE nspname = $1", [schema])).length === 0) throw new RangeError(`the schema ${JSON.stringify(schema)} does not exist`);
  const tables = [...new Set(options.tables ?? [])];
  const found = await rows(
    client,
    `SELECT c.relname, c.oid::int8, c.relowner::int8, (SELECT a.atttypid::int8 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = $3 AND NOT a.attisdropped),
            (SELECT format_type(a.atttypid, a.atttypmod) FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = $3 AND NOT a.attisdropped)
       FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname IN (SELECT jsonb_array_elements_text($2::jsonb)) AND c.relkind IN ('r', 'p')`,
    [schema, JSON.stringify(tables), META_FIELD],
  );
  const byName = new Map(found.map((row) => [row[0] as string, { oid: Number(row[1]), metaType: row[3] === null ? undefined : Number(row[3]), metaTypeName: row[4] }]));
  const absent = tables.filter((table) => !byName.has(table));
  if (absent.length > 0) throw new RangeError(`no table ${absent.map((table) => qualified(schema, table)).join(", ")} (the setup adds to existing tables only)`);

  if (options.features.includes("metadata")) {
    const state = await describeMeta(client, schema);
    const ddl = metaTypeStatements(schema);
    const metaName = qualified(schema, META_TYPE);
    if (state.problem !== undefined) {
      conflicts.push({ target: metaName, found: state.problem, expected: `the composite types ${qualified(schema, META_EVENT_TYPE)} and ${metaName} of D235 (see the README)` });
    } else {
      if (!state.event) add("type", qualified(schema, META_EVENT_TYPE), ddl.event);
      if (!state.meta) add("type", metaName, ddl.meta);
      for (const table of tables) {
        const column = byName.get(table) as { metaType?: number; metaTypeName: string | null };
        const target = `${qualified(schema, table)}.${META_FIELD}`;
        if (column.metaType === undefined) add("column", target, `ALTER TABLE ${qualified(schema, table)} ADD COLUMN ${quoteIdentifier(META_FIELD)} ${metaName}`);
        else if (state.types === undefined || column.metaType !== state.types.oid) conflicts.push({ target, found: String(column.metaTypeName), expected: metaName });
      }
    }
  }

  if (options.features.includes("views")) {
    const role = options.viewsRole as string;
    const quotedRole = quoteIdentifier(role);
    const target = `role ${quotedRole}`;
    const existing = (await rows(client, "SELECT rolsuper, rolbypassrls, rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = $1", [role]))[0];
    if (existing === undefined) {
      const create = `CREATE ROLE ${quotedRole} LOGIN NOSUPERUSER NOBYPASSRLS`;
      add("role", target, options.viewsPassword === undefined ? create : `${create} PASSWORD ${client.escapeLiteral(options.viewsPassword)}`, options.viewsPassword === undefined ? create : `${create} PASSWORD '***'`);
    } else {
      if (existing[0] === "t") conflicts.push({ target, found: "SUPERUSER", expected: "NOSUPERUSER" });
      if (existing[1] === "t") conflicts.push({ target, found: "BYPASSRLS", expected: "NOBYPASSRLS" });
      if (existing[2] !== "t") conflicts.push({ target, found: "NOLOGIN", expected: "LOGIN" });
    }
    const can = async (fn: string, object: string, privilege: string): Promise<boolean> => existing !== undefined && (await rows(client, `SELECT ${fn}($1, $2, $3)`, [role, object, privilege]))[0]?.[0] === "t";
    if (!(await can("has_schema_privilege", schema, "USAGE"))) add("grant", `USAGE ON SCHEMA ${quoteIdentifier(schema)}`, `GRANT USAGE ON SCHEMA ${quoteIdentifier(schema)} TO ${quotedRole}`);
    for (const table of tables) {
      const name = qualified(schema, table);
      if (!(await can("has_table_privilege", name, "SELECT"))) add("grant", `SELECT ON ${name}`, `GRANT SELECT ON ${name} TO ${quotedRole}`);
      if (existing === undefined) continue;
      for (const privilege of WRITE_PRIVILEGES) if (await can("has_table_privilege", name, privilege)) conflicts.push({ target: name, found: privilege, expected: "SELECT only" });
      const owns = (await rows(client, "SELECT pg_has_role($1, c.relowner, 'MEMBER') FROM pg_catalog.pg_class c WHERE c.oid = $2::regclass", [role, name]))[0]?.[0] === "t";
      if (owns) conflicts.push({ target: name, found: "owner", expected: "SELECT only" });
    }
  }
  return { steps, conflicts };
}

/**
 * D320, D321: adds what `features` need in `schema` (and its `tables`) and it lacks, in one transaction under an
 * advisory lock, the catalog read after the lock (a concurrent setup's additions are seen, never repeated). Idempotent:
 * nothing missing, nothing sent. Conflicts are reported and left alone; the other items are still added. A missing
 * schema or table throws before anything changes.
 */
export async function setupPostgresCollections(pool: Pool, options: PostgresSetupOptions): Promise<PostgresSetupResult> {
  const schema = options.schema ?? "public";
  for (const feature of options.features) if (!POSTGRES_FEATURES.includes(feature)) throw new RangeError(`unknown setup feature ${JSON.stringify(feature)}`);
  if (options.features.includes("views") && (options.viewsRole === undefined || options.viewsRole === "")) throw new RangeError("the views feature needs viewsRole, the role native SQL Views run as");
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    await run(client, { text: "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", values: [LOCK, schema] });
    const { steps, conflicts } = await plan(client, schema, options);
    const missing = steps.map((step) => step.item);
    if (options.dryRun === true || steps.length === 0) {
      await client.query("ROLLBACK");
      return { added: [], missing, conflicts };
    }
    for (const step of steps) await client.query(step.statement);
    await client.query("COMMIT");
    return { added: missing, missing, conflicts };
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
