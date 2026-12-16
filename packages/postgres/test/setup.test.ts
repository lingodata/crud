import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ID_KEY } from "@crud-api/core";
import { assert, harness } from "../../../test-support/harness.ts";
import { createPostgresProvider, setupCommand, setupPostgresCollections } from "../src/index.ts";
import { cleanup, freshSchema, pool, skipReason } from "./support.ts";

const { test, timedTest } = harness(import.meta.url);
const integration = skipReason === undefined ? timedTest : (name: string, _timeout: number, fn: () => Promise<void>) => test.skip(name, fn);
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;

/** A schema with the tables `books` and `authors`, created outside the provider. */
async function tables(): Promise<{ schema: string; sql: (text: string) => Promise<{ rows: Record<string, unknown>[] }> }> {
  const on = pool();
  const schema = await freshSchema(on);
  const sql = (text: string) => on.query(text.replaceAll("$schema", `"${schema}"`));
  await sql(`CREATE TABLE $schema.books (_id text PRIMARY KEY, title text); CREATE TABLE $schema.authors (_id text PRIMARY KEY)`);
  return { schema, sql };
}

async function metaColumnType(sql: (text: string) => Promise<{ rows: Record<string, unknown>[] }>, schema: string, table: string): Promise<string | undefined> {
  const { rows } = await sql(`SELECT format_type(a.atttypid, a.atttypmod) AS t FROM pg_attribute a WHERE a.attrelid = '"${schema}"."${table}"'::regclass AND a.attname = '_meta' AND NOT a.attisdropped`);
  return rows[0]?.t as string | undefined;
}

/** A role name unique to the run, dropped by `dropRole`. */
const roleName = (): string => `crud_setup_${randomBytes(4).toString("hex")}`;

async function dropRole(sql: (text: string) => Promise<unknown>, schema: string, role: string): Promise<void> {
  await sql(`DROP OWNED BY "${role}"`).catch(() => {});
  await sql(`DROP ROLE IF EXISTS "${role}"`);
  void schema;
}

test("setupCommand quotes the tables, the schema and the features", () => {
  assert.equal(setupCommand("public", ["books"], ["metadata"]), `crud-api-postgres setup books --metadata`);
  assert.equal(setupCommand("shop", ["my books"], ["metadata"]), `crud-api-postgres setup 'my books' --schema shop --metadata`);
  assert.equal(setupCommand("shop", [], ["views"]), `crud-api-postgres setup --schema shop --views-role <role>`);
});

integration(`D320: adds the _meta types and column, then nothing${suffix}`, 60_000, async () => {
  try {
    const { schema, sql } = await tables();
    const first = await setupPostgresCollections(pool(), { schema, tables: ["books"], features: ["metadata"] });
    assert.deepEqual(first.added.map((item) => `${item.kind} ${item.target}`), [`type "${schema}"."crud_meta_event"`, `type "${schema}"."crud_meta"`, `column "${schema}"."books"._meta`]);
    assert.deepEqual(first.conflicts, []);
    assert.equal(await metaColumnType(sql, schema, "books"), `${schema}.crud_meta`);
    assert.equal(await metaColumnType(sql, schema, "authors"), undefined);
    const second = await setupPostgresCollections(pool(), { schema, tables: ["books"], features: ["metadata"] });
    assert.deepEqual([second.added, second.missing, second.conflicts], [[], [], []]);
  } finally {
    await cleanup(pool());
  }
});

integration(`D320: a dry run lists the SQL and changes nothing${suffix}`, 60_000, async () => {
  try {
    const { schema, sql } = await tables();
    const result = await setupPostgresCollections(pool(), { schema, tables: ["books", "authors"], features: ["metadata"], dryRun: true });
    assert.deepEqual(result.added, []);
    assert.equal(result.missing.length, 4);
    assert.equal(result.missing[2]?.sql, `ALTER TABLE "${schema}"."books" ADD COLUMN "_meta" "${schema}"."crud_meta"`);
    assert.match(result.missing[0]?.sql ?? "", /^CREATE TYPE .*crud_meta_event" AS/);
    const { rows } = await sql(`SELECT count(*)::int AS n FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = '${schema}' AND t.typname LIKE 'crud_meta%'`);
    assert.equal(rows[0]?.n, 0);
  } finally {
    await cleanup(pool());
  }
});

integration(`D320: a _meta of another type and types of another shape are reported, never changed${suffix}`, 60_000, async () => {
  try {
    const { schema, sql } = await tables();
    await sql(`ALTER TABLE $schema.books ADD COLUMN _meta jsonb`);
    const column = await setupPostgresCollections(pool(), { schema, tables: ["books", "authors"], features: ["metadata"] });
    assert.deepEqual(column.conflicts, [{ target: `"${schema}"."books"._meta`, found: "jsonb", expected: `"${schema}"."crud_meta"` }]);
    assert.deepEqual(column.added.map((item) => item.kind), ["type", "type", "column"]); // the other items still applied
    assert.equal(await metaColumnType(sql, schema, "books"), "jsonb");
    assert.equal(await metaColumnType(sql, schema, "authors"), `${schema}.crud_meta`);

    const other = await freshSchema(pool());
    await pool().query(`CREATE TABLE "${other}".books (_id text PRIMARY KEY); CREATE TYPE "${other}".crud_meta_event AS (name text); CREATE TYPE "${other}".crud_meta AS (version int4)`);
    const shape = await setupPostgresCollections(pool(), { schema: other, tables: ["books"], features: ["metadata"] });
    assert.equal(shape.conflicts.length, 1);
    assert.equal(shape.conflicts[0]?.target, `"${other}"."crud_meta"`);
    assert.deepEqual(shape.added, []); // no _meta column of a wrong type
    assert.equal(await metaColumnType((text) => pool().query(text), other, "books"), undefined);
  } finally {
    await cleanup(pool());
  }
});

integration(`D320: a missing table fails and nothing is applied${suffix}`, 60_000, async () => {
  try {
    const { schema, sql } = await tables();
    await assert.rejects(setupPostgresCollections(pool(), { schema, tables: ["books", "nope"], features: ["metadata"] }), /nope/);
    assert.equal(await metaColumnType(sql, schema, "books"), undefined);
    await assert.rejects(setupPostgresCollections(pool(), { schema: "crud_no_such_schema", features: ["metadata"] }), /schema/);
  } finally {
    await cleanup(pool());
  }
});

integration(`D320: concurrent setups add the column once${suffix}`, 60_000, async () => {
  try {
    const { schema } = await tables();
    const results = await Promise.all([1, 2, 3].map(() => setupPostgresCollections(pool(), { schema, tables: ["books"], features: ["metadata"] })));
    assert.equal(results.flatMap((result) => result.added).filter((item) => item.kind === "column").length, 1);
  } finally {
    await cleanup(pool());
  }
});

integration(`D321: creates the views role with USAGE and SELECT, then nothing${suffix}`, 60_000, async () => {
  const role = roleName();
  const { schema, sql } = await tables();
  try {
    const first = await setupPostgresCollections(pool(), { schema, tables: ["books"], features: ["views"], viewsRole: role, viewsPassword: "s3cr'et" });
    assert.deepEqual(first.added.map((item) => item.kind), ["role", "grant", "grant"]);
    assert.ok(first.added.every((item) => !item.sql.includes("s3cr")), "the password never appears in the result");
    const { rows } = await sql(`SELECT r.rolcanlogin AS login, r.rolsuper AS su, r.rolbypassrls AS rls, has_schema_privilege('${role}', '${schema}', 'USAGE') AS usage,
      has_table_privilege('${role}', '"${schema}"."books"', 'SELECT') AS books, has_table_privilege('${role}', '"${schema}"."authors"', 'SELECT') AS authors FROM pg_roles r WHERE r.rolname = '${role}'`);
    assert.deepEqual(rows[0], { login: true, su: false, rls: false, usage: true, books: true, authors: false });
    const second = await setupPostgresCollections(pool(), { schema, tables: ["books"], features: ["views"], viewsRole: role });
    assert.deepEqual([second.added, second.missing, second.conflicts], [[], [], []]);
  } finally {
    await dropRole(sql, schema, role);
    await cleanup(pool());
  }
});

integration(`D321: a superuser views role and a write grant are reported, never changed${suffix}`, 60_000, async () => {
  const role = roleName();
  const { schema, sql } = await tables();
  try {
    await sql(`CREATE ROLE "${role}" LOGIN BYPASSRLS; GRANT USAGE ON SCHEMA $schema TO "${role}"; GRANT SELECT, INSERT ON $schema.books TO "${role}"`);
    const result = await setupPostgresCollections(pool(), { schema, tables: ["books"], features: ["views"], viewsRole: role });
    assert.deepEqual(result.added, []);
    assert.deepEqual(result.conflicts.map((conflict) => `${conflict.target}: ${conflict.found}`), [`role "${role}": BYPASSRLS`, `"${schema}"."books": INSERT`]);
    const { rows } = await sql(`SELECT rolbypassrls AS rls, has_table_privilege('${role}', '"${schema}"."books"', 'INSERT') AS ins FROM pg_roles WHERE rolname = '${role}'`);
    assert.deepEqual(rows[0], { rls: true, ins: true });
    await assert.rejects(setupPostgresCollections(pool(), { schema, features: ["views"] }), /viewsRole/);
  } finally {
    await dropRole(sql, schema, role);
    await cleanup(pool());
  }
});

integration(`D320: autoSetup adds _meta on collection(); off, the table is left alone${suffix}`, 60_000, async () => {
  try {
    const { schema, sql } = await tables();
    const off = await createPostgresProvider({ pool: pool(), schema, views: false });
    await off.collection("books", { warn: () => {} } as never);
    assert.equal(await metaColumnType(sql, schema, "books"), undefined);
    const on = await createPostgresProvider({ pool: pool(), schema, views: false, autoSetup: true });
    assert.notEqual(await on.collection("books", { warn: () => {} } as never), null);
    assert.equal(await metaColumnType(sql, schema, "books"), `${schema}.crud_meta`);
    // The column is the Metadata member: a write carrying `_meta` prepares.
    on.prepare({ kind: "insert", collection: "books", key: ID_KEY, resources: [{ _id: "a", _meta: { version: 1 } }] }, { warn: () => {} });
  } finally {
    await cleanup(pool());
  }
});

/** Runs the CLI with node against the test server. */
function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("node", ["--conditions=@crud-api/source", CLI, ...args], { env: { ...process.env, DATABASE_URL: process.env.CRUD_POSTGRES_URL ?? "", ...env } }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : ((error as { code?: number }).code ?? null), stdout, stderr });
    });
  });
}

const CLI = fileURLToPath(new URL("../bin/crud-api-postgres.mjs", import.meta.url));

integration(`D320: the CLI prints the SQL of a dry run, adds, then adds nothing${suffix}`, 60_000, async () => {
  try {
    const { schema, sql } = await tables();
    const dry = await cli(["setup", "books", "--schema", schema, "--dry-run"]);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, new RegExp(`ALTER TABLE "${schema}"."books" ADD COLUMN "_meta" "${schema}"."crud_meta";`));
    assert.equal(await metaColumnType(sql, schema, "books"), undefined);
    const added = await cli(["setup", "books", "--schema", schema]);
    assert.equal(added.code, 0, added.stderr);
    assert.match(added.stdout, /got 3 item\(s\)/);
    const again = await cli(["setup", "books", "--schema", schema, "--metadata"]);
    assert.match(again.stdout, /nothing was added/);
    await sql(`ALTER TABLE $schema.authors ADD COLUMN _meta jsonb`);
    const conflict = await cli(["setup", "authors", "--schema", schema]);
    assert.equal(conflict.code, 1);
    assert.match(conflict.stderr, /conflict: .*authors.*_meta is jsonb/);
    assert.equal((await cli(["setup", "--schema"])).code, 2);
    assert.equal((await cli(["setup", "--nope"])).code, 2);
  } finally {
    await cleanup(pool());
  }
});

test("D320: the CLI names the connection variables when no server answers", async () => {
  const refused = await cli(["setup"], { DATABASE_URL: "", PGHOST: "127.0.0.1", PGPORT: "1" });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /cannot connect to PostgreSQL \(ECONNREFUSED\); set DATABASE_URL or the PG\* variables/);
});
