import { assert, harness } from "../../../test-support/harness.ts";
import { conformance } from "@crud-api/postgres";
import pg from "pg";
import { cleanup, freshSchema, pool, skipReason, viewsUrl } from "./support.ts";

const { test, timedTest } = harness(import.meta.url);
const integration = skipReason === undefined ? timedTest : (name: string, _timeout: number, fn: () => Promise<void>) => test.skip(name, fn);
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;

test("postgres declares the CRUD Base spec for the PostgreSQL provider", () => {
  assert.equal(conformance.spec, "crud-base");
  assert.equal(conformance.version, "0.2.0");
  assert.equal(conformance.provider, "@crud-api/postgres");
  assert.deepEqual(conformance.extensions, []);
  assert.ok(Object.isFrozen(conformance));
});

integration(`postgres server is reachable, UTF-8, and a fresh schema takes a table${suffix}`, 30_000, async () => {
  const on = pool();
  try {
    assert.deepEqual((await on.query("SELECT 1 AS one")).rows, [{ one: 1 }]);
    // D230: strings are stored as UTF-8 only; the provider checks the encoding when it is created.
    assert.equal((await on.query("SHOW server_encoding")).rows[0]?.server_encoding, "UTF8");
    const schema = await freshSchema(on);
    await on.query(`CREATE TABLE "${schema}".items (_id text PRIMARY KEY, n float8)`);
    await on.query(`INSERT INTO "${schema}".items VALUES ($1, $2)`, ["a", 1]);
    assert.deepEqual((await on.query(`SELECT * FROM "${schema}".items`)).rows, [{ _id: "a", n: 1 }]);
  } finally {
    await cleanup(on);
  }
});

integration(`the crud_views role logs in, without superuser or BYPASSRLS${suffix}`, 30_000, async () => {
  const client = new pg.Client({ connectionString: viewsUrl() });
  await client.connect();
  try {
    const { rows } = await client.query("SELECT current_user AS who, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
    assert.deepEqual(rows, [{ who: "crud_views", rolsuper: false, rolbypassrls: false }]);
  } finally {
    await client.end();
  }
});
