import { assert, harness } from "../../../test-support/harness.ts";
import { createCrudServer, CrudError, ID_KEY, type ExecCtx, type OperationResult, type PrimitiveRequest, type PrimitiveResult, type Resource } from "@crud-api/core";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";
import { views } from "@crud-api/views";
import { createCodec, type Codec } from "@ecson/core";
import { condition } from "@unquery/core";
import pg from "pg";
import { createPostgresProvider, type PostgresProvider, type PostgresProviderOptions } from "../src/index.ts";
import { systemKind } from "../src/system.ts";
import { cleanup, freshSchema, pool, skipReason } from "./support.ts";

const { test, timedTest } = harness(import.meta.url);
const integration = skipReason === undefined ? timedTest : (name: string, _timeout: number, fn: () => Promise<void>) => test.skip(name, fn);
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;
const codec: Codec = createCodec();
const ctx = (): ExecCtx => ({ warn: () => {}, codec });

async function run(io: Pick<PostgresProvider, "prepare" | "execute">, request: PrimitiveRequest): Promise<PrimitiveResult> {
  const c = ctx();
  return io.execute(io.prepare(request, c), c);
}

const insert = (io: Pick<PostgresProvider, "prepare" | "execute">, collection: string, resources: Resource[]) => run(io, { kind: "insert", collection, key: ID_KEY, resources });

async function byIds(io: Pick<PostgresProvider, "prepare" | "execute">, collection: string, ids: string[]): Promise<Resource[]> {
  const result = await run(io, { kind: "findByIds", collection, key: ID_KEY, ids, projection: null });
  return result.kind === "findByIds" ? result.resources : [];
}

async function all(io: Pick<PostgresProvider, "prepare" | "execute">, collection: string): Promise<PrimitiveResult> {
  return run(io, { kind: "find", collection, key: ID_KEY, filter: null, sort: [{ path: ["_id"], direction: "asc" }], page: { kind: "cursor", cursor: null, limit: 10 }, projection: null, count: true });
}

async function setup(options: Partial<PostgresProviderOptions> = {}, ddl = ""): Promise<{ provider: PostgresProvider; schema: string; sql: (text: string) => Promise<pg.QueryResult> }> {
  const on = pool();
  const name = await freshSchema(on);
  const sql = (text: string) => on.query(text.replaceAll("$schema", `"${name}"`));
  if (ddl !== "") await sql(ddl);
  const provider = await createPostgresProvider({ pool: on, schema: name, views: false, ...options });
  return { provider, schema: name, sql };
}

const VIEW = {
  _id: "recent",
  description: "Recent orders",
  // A JSON tree whose member names start with `$` (an ECSON form kept as plain JSON by the Views extension).
  query: { at: { gte: { $date: "2026-01-01T00:00:00Z" } }, $$odd: [1, "two", null, { $x: true }] },
  sort: ["-at", "_id"],
  fields: "_id,at",
  params: { type: "object", properties: { since: { type: "string", format: "date-time" } } },
};

const OPERATION = {
  _id: "0195f1c8-7f5e-7cc4-9a3e-3b1a2c4d5e6f",
  status: "succeeded",
  operation: "create",
  collection: "orders",
  progress: { done: 2, total: 2 },
  createdAt: 1_765_000_000_000,
  updatedAt: 1_765_000_001_000,
  completedAt: 1_765_000_001_000,
  expiresAt: 1_765_086_401_000,
  pollInterval: 1000,
  owner: "gustavo",
  context: { protocol: "http", url: "http://x/orders", $weird: { a: [1] } },
  meta: '{"version":1}',
  output: '{"ok":true}',
};

test("system names: the three shapes of D241 and nothing else", () => {
  assert.equal(systemKind("@schema"), "schema");
  assert.equal(systemKind("@operations"), "operations");
  assert.equal(systemKind("orders/@views"), "views");
  for (const name of ["orders", "@views", "a/b/@views", "orders/@schema", "@foo", "orders/@viewsx"]) assert.equal(systemKind(name), undefined, name);
});

integration(`system tables: read as empty before the first write, which creates them; not listed${suffix}`, 30_000, async () => {
  try {
    const { provider, sql, schema: name } = await setup({}, `CREATE TABLE $schema.orders (_id text PRIMARY KEY)`);
    for (const slug of ["@schema", "orders/@views", "@operations"]) {
      assert.deepEqual(await provider.collection(slug, {}), { slug, key: ID_KEY, atomic: true });
      assert.deepEqual(await byIds(provider, slug, ["a"]), []);
      assert.deepEqual(await all(provider, slug), { kind: "find", resources: [], matchedCount: 0, nextCursor: null });
      assert.deepEqual(await run(provider, { kind: "remove", collection: slug, key: ID_KEY, ids: ["a"] }), { kind: "remove", removed: 0 });
      await assert.rejects(run(provider, { kind: "replace", collection: slug, key: ID_KEY, id: "a", resource: {} }), (error: unknown) => error instanceof CrudError && error.code === "NOT_FOUND");
    }
    const tables = await pool().query(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = $1 AND tablename LIKE '%@%'`, [name]);
    assert.deepEqual(tables.rows, [{ n: 0 }]); // nothing created by reads

    await insert(provider, "@schema", [{ _id: "orders", validation: "strict", schema: { type: "object", $schema: "https://json-schema.org/draft/2020-12/schema" } }]);
    await insert(provider, "orders/@views", [VIEW]);
    await insert(provider, "@operations", [OPERATION]);
    assert.deepEqual(await byIds(provider, "@schema", ["orders"]), [{ _id: "orders", validation: "strict", schema: { type: "object", $schema: "https://json-schema.org/draft/2020-12/schema" } }]);
    assert.deepEqual(await byIds(provider, "orders/@views", ["recent"]), [VIEW]);
    assert.deepEqual(await byIds(provider, "@operations", [OPERATION._id]), [OPERATION]);
    // Members left out stay out (D241: NULL reads absent in system tables).
    const pending = { _id: "p", status: "pending", operation: "create", collection: "orders", createdAt: 1, updatedAt: 1, expiresAt: 2, pollInterval: 1000 };
    await insert(provider, "@operations", [pending]);
    assert.deepEqual(await byIds(provider, "@operations", ["p"]), [pending]);
    await insert(provider, "orders/@views", [{ _id: "bare", query: "status = 'paid'" }]);
    assert.deepEqual(await byIds(provider, "orders/@views", ["bare"]), [{ _id: "bare", query: "status = 'paid'" }]);
    assert.deepEqual(await provider.listCollections({}), ["orders"]);
    // Filters there read NULL as missing, as the Resources read.
    const missing = await run(provider, { kind: "find", collection: "@operations", key: ID_KEY, filter: condition(["completedAt"], "exists", false), sort: [], page: { kind: "offset", offset: 0, limit: null }, projection: null, count: false });
    assert.deepEqual(missing.kind === "find" ? missing.resources.map((r) => r._id) : [], ["p"]);
    const columns = await sql(`SELECT attname, format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = '$schema."@operations"'::regclass AND attnum > 0 ORDER BY attnum`);
    assert.deepEqual(columns.rows.map((row) => `${row.attname} ${row.type}`), [
      "_id text", "status text", "operation text", "collection text", "progress jsonb", "createdAt double precision", "updatedAt double precision",
      "completedAt double precision", "expiresAt double precision", "pollInterval double precision", "owner text", "context jsonb", "meta text", "output text",
    ]);
  } finally {
    await cleanup(pool());
  }
});

integration(`system tables: two concurrent first writes both succeed, also inside transactions${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup();
    await Promise.all(["a", "b", "c"].map((id) => insert(provider, "@schema", [{ _id: id, validation: "lenient" }])));
    assert.deepEqual((await byIds(provider, "@schema", ["a", "b", "c"])).map((r) => r._id), ["a", "b", "c"]);
    const transaction = provider.transaction as NonNullable<PostgresProvider["transaction"]>;
    await Promise.all(["x", "y"].map((id) => transaction(async (tx) => void (await insert(tx, "orders/@views", [{ _id: id, query: "true" }])), {})));
    assert.deepEqual((await byIds(provider, "orders/@views", ["x", "y"])).map((r) => r._id), ["x", "y"]);
    // A failed transaction creates nothing.
    await assert.rejects(transaction(async (tx) => {
      await insert(tx, "@operations", [OPERATION]);
      throw new Error("abort");
    }, {}));
    assert.deepEqual(await all(provider, "@operations"), { kind: "find", resources: [], matchedCount: 0, nextCursor: null });
  } finally {
    await cleanup(pool());
  }
});

integration(`system tables: a member outside the columns, an unknown system name and a name over 63 bytes fail UNSUPPORTED${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup();
    const refused = (fn: () => unknown, field?: string) =>
      assert.throws(fn, (error: unknown) => {
        assert.ok(error instanceof CrudError && error.code === "UNSUPPORTED", String(error));
        if (field !== undefined) assert.deepEqual(error.data, { field });
        return true;
      });
    refused(() => provider.prepare({ kind: "insert", collection: "@schema", key: ID_KEY, resources: [{ _id: "a", extra: 1 }] }, ctx()), "extra");
    refused(() => provider.prepare({ kind: "insert", collection: "@operations", key: ID_KEY, resources: [{ _id: "a", createdAt: "now" }] }, ctx()), "createdAt");
    refused(() => provider.prepare({ kind: "insert", collection: "@operations", key: ID_KEY, resources: [{ _id: "a", _meta: { version: 1 } }] }, ctx()), "_meta");
    refused(() => provider.prepare({ kind: "findByIds", collection: "@foo", key: ID_KEY, ids: [], projection: null }, ctx()));
    const long = `${"s".repeat(57)}/@views`; // 64 bytes
    refused(() => provider.prepare({ kind: "findByIds", collection: long, key: ID_KEY, ids: [], projection: null }, ctx()));
    await assert.rejects(provider.collection(long, {}), (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED");
    assert.deepEqual(await provider.collection(`${"s".repeat(56)}/@views`, {}), { slug: `${"s".repeat(56)}/@views`, key: ID_KEY, atomic: true });
  } finally {
    await cleanup(pool());
  }
});

integration(`system tables: systemCollections: false serves system names as plain tables${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup({ systemCollections: false });
    assert.equal(provider.capabilities().systemCollections, false);
    assert.equal(await provider.collection("@schema", {}), null);
  } finally {
    await cleanup(pool());
  }
});

function ok(result: OperationResult): Resource[] {
  if (!result.ok) throw new assert.AssertionError({ message: `expected success, got ${result.error.code} (${result.error.rule}): ${result.error.message}` });
  return (Array.isArray(result.resources) ? result.resources : [result.resources]) as Resource[];
}

integration(`system tables: Views and Schema through the extensions (create, patch, list by View)${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await setup();
    await sql(`CREATE TABLE $schema.orders (_id text PRIMARY KEY, status text, total float8, "_meta" $schema.crud_meta)`); // after the types exist
    const server = createCrudServer({ provider, codec, extensions: [views(), schema(), metadata()] });
    ok(await server.execute({ operation: "create", collection: "orders", resources: [{ _id: "o1", status: "paid", total: 3 }, { _id: "o2", status: "open", total: 1 }, { _id: "o3", status: "paid", total: 2 }] }));
    const [view] = ok(await server.execute({ operation: "create", collection: "orders/@views", resources: { _id: "paid", query: { status: "paid" }, sort: "-total" } }));
    assert.equal((view as Resource)._id, "paid");
    assert.equal(((view as Resource)._meta as { version: number }).version, 1);
    // A patch reads the View back and validates it again: absent members must stay absent (D241).
    const [patched] = ok(await server.execute({ operation: "patchById", collection: "orders/@views", id: "paid", patch: { type: "merge-patch", doc: { description: "Paid orders" } } }));
    assert.equal((patched as Resource).description, "Paid orders");
    const listed = ok(await server.execute({ operation: "listByView", collection: "orders", view: "paid" }));
    assert.deepEqual(listed.map((r) => r._id), ["o1", "o3"]);
    const views_ = ok(await server.execute({ operation: "list", collection: "orders/@views" }));
    assert.deepEqual(views_.map((r) => r._id), ["paid"]);
    assert.deepEqual(await provider.listCollections({}), ["orders"]);
  } finally {
    await cleanup(pool());
  }
});
