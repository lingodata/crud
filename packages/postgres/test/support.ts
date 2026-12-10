import { randomBytes } from "node:crypto";
import pg from "pg";

/** The URL of the PostgreSQL server the integration tests run against (`CRUD_POSTGRES_URL`), if any. */
export function postgresUrl(): string | undefined {
  const url = process.env.CRUD_POSTGRES_URL;
  return url === undefined || url === "" ? undefined : url;
}

/** Why the integration tests are skipped: set when no server URL is given. */
export const skipReason: string | undefined = postgresUrl() === undefined ? "CRUD_POSTGRES_URL not set" : undefined;

/**
 * The URL of the same server as the login role `crud_views` (password `crud_views`, no superuser), which
 * `scripts/test-db.sh postgres up` creates for native SQL Views (D243, D246): `CRUD_POSTGRES_URL` with its user and
 * password replaced.
 */
export function viewsUrl(): string | undefined {
  const url = postgresUrl();
  if (url === undefined) return undefined;
  const parsed = new URL(url);
  parsed.username = "crud_views";
  parsed.password = "crud_views";
  return parsed.toString();
}

let shared: pg.Pool | undefined;
const registered = new Set<string>();

/**
 * The pool shared by the tests of the process, created on the first call; each test file calls `cleanup` at its end,
 * which ends it (Deno's node:test has no `after`).
 */
export function pool(): pg.Pool {
  const url = postgresUrl();
  if (url === undefined) throw new Error(skipReason);
  shared ??= new pg.Pool({ connectionString: url, max: 10 });
  return shared;
}

/** Ends the shared pool, if one was created. */
export async function close(): Promise<void> {
  const pending = shared;
  shared = undefined;
  if (pending !== undefined) await pending.end();
}

/** A new schema (`crud_test_` and 12 hex characters), created in the database and registered to be dropped by `dropSchemas`. */
export async function freshSchema(on: pg.Pool): Promise<string> {
  const name = `crud_test_${randomBytes(6).toString("hex")}`;
  registered.add(name);
  await on.query(`CREATE SCHEMA "${name}"`);
  return name;
}

/** Drops every schema registered by `freshSchema` (`CASCADE`); a name is forgotten only once its drop succeeded, failures are rethrown after all drops settled. */
export async function dropSchemas(on: pg.Pool): Promise<void> {
  const names = [...registered];
  const results = await Promise.allSettled(
    names.map(async (name) => {
      await on.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
      registered.delete(name);
    }),
  );
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
  if (errors.length > 0) throw new AggregateError(errors, `could not drop ${errors.length} of ${names.length} test schemas`);
}

/** End of a test file: drops the registered schemas, then ends the pool even if a drop failed. */
export async function cleanup(on: pg.Pool): Promise<void> {
  try {
    await dropSchemas(on);
  } finally {
    await close();
  }
}
