import { assert, harness } from "../../../test-support/harness.ts";
import { createCrudServer, CrudError, ID_KEY, idOf, type ExecCtx, type KeySpec, type PrimitiveRequest, type PrimitiveResult, type Resource, type Warning } from "@crud-api/core";
import { createCodec, Rel, type Codec } from "@ecson/core";
import type { Filter } from "@unquery/core";
import pg from "pg";
import { createPostgresProvider, type PostgresProvider, type PostgresProviderOptions } from "../src/index.ts";
import { resolveOptions } from "../src/options.ts";
import { cleanup, freshSchema, pool, skipReason } from "./support.ts";

const { test, timedTest } = harness(import.meta.url);
const integration = skipReason === undefined ? timedTest : (name: string, _timeout: number, fn: () => Promise<void>) => test.skip(name, fn);
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;
const codec: Codec = createCodec();
const TOP: KeySpec = Object.freeze({ kind: "composite", paths: [["store"], ["number"]] });

interface Ctx extends ExecCtx {
  readonly warnings: Warning[];
}

function ctxOf(extra: Partial<ExecCtx> = {}): Ctx {
  const warnings: Warning[] = [];
  return { warnings, warn: (warning) => void warnings.push(warning), codec, ...extra };
}

async function run(provider: PostgresProvider, request: PrimitiveRequest, ctx: Ctx = ctxOf()): Promise<PrimitiveResult> {
  return provider.execute(provider.prepare(request, ctx), ctx);
}

async function byIds(provider: PostgresProvider, collection: string, key: KeySpec, ids: string[]): Promise<Resource[]> {
  const result = await run(provider, { kind: "findByIds", collection, key, ids, projection: null });
  assert.equal(result.kind, "findByIds");
  return (result as Extract<PrimitiveResult, { kind: "findByIds" }>).resources;
}

async function rejectsWith(promise: Promise<unknown> | (() => unknown), code: string, check?: (error: CrudError) => void): Promise<void> {
  const fn = typeof promise === "function" ? async () => promise() : () => promise;
  await assert.rejects(fn, (error: unknown) => {
    assert.ok(error instanceof CrudError, `expected a CrudError, got ${String(error)}`);
    assert.equal(error.code, code, error.message);
    check?.(error);
    return true;
  });
}

/** A fresh schema, its provider, and SQL on it. */
async function setup(ddl: string, options: Partial<PostgresProviderOptions> = {}): Promise<{ provider: PostgresProvider; schema: string; sql: (text: string, values?: unknown[]) => Promise<pg.QueryResult> }> {
  const on = pool();
  const schema = await freshSchema(on);
  const sql = (text: string, values: unknown[] = []) => on.query(text.replaceAll("$schema", `"${schema}"`), values);
  if (ddl !== "") await sql(ddl);
  const provider = await createPostgresProvider({ pool: on, schema, ...options });
  return { provider, schema, sql };
}

test("options: the pool, the schema name and nativeTypes are checked", () => {
  assert.throws(() => resolveOptions({} as PostgresProviderOptions), TypeError);
  const fake = { connect: () => undefined } as unknown as pg.Pool;
  assert.throws(() => resolveOptions({ pool: fake, schema: "a".repeat(64) }), /63 bytes/);
  assert.throws(() => resolveOptions({ pool: fake, nativeTypes: ["$regexp"] }), /\$regexp/);
  assert.throws(() => resolveOptions({ pool: fake, sortInMemoryLimit: -1 }), RangeError);
  assert.equal(resolveOptions({ pool: fake }).schema, "public");
});

integration(`capabilities: defaults${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup("");
    const caps = provider.capabilities();
    assert.equal(provider.name, "postgres");
    assert.equal(caps.implicitCollections, false); // D237
    assert.equal(caps.systemCollections, true);
    assert.equal(caps.conditionalWrite, false);
    assert.equal(caps.lateWarnings, false);
    assert.equal(caps.projection, true);
    assert.deepEqual(caps.ids, { clientIds: true, generator: "core", kinds: ["uuid-hex", "uuid-base64url", "slug", "string"] });
    assert.deepEqual([...(caps.nativeTypes as ReadonlySet<string>)].sort(), ["$bigint", "$bytes", "$date", "$number", "$numberDecimal", "$plaindate", "$plaindatetime", "$plaintime", "$rel"]);
    assert.equal(caps.operators.size, 0); // filters come with @unquery/postgres
    assert.ok(Object.isFrozen(caps));
    await assert.rejects(createPostgresProvider({ pool: pool(), schema: "crud_test_missing" }), /does not exist/);
  } finally {
    await cleanup(pool());
  }
});

integration(`an _id table: insert, findByIds, replace, remove; every column read, NULL as null (D231)${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup(`CREATE TABLE $schema.orders (_id text PRIMARY KEY, total float8, tags text[], note jsonb, at timestamptz(3))`);
    const info = await provider.collection("orders", {});
    assert.deepEqual(info, { slug: "orders", key: ID_KEY, atomic: true });
    const at = new Date("2026-12-10T12:00:00.000Z");
    const inserted = await run(provider, { kind: "insert", collection: "orders", key: ID_KEY, resources: [{ _id: "a", total: 1.5, tags: ["x", null] }, { _id: "b", note: { $k: [1, "y"] }, at }] });
    assert.deepEqual(inserted, {
      kind: "insert",
      resources: [
        { _id: "a", total: 1.5, tags: ["x", null], note: null, at: null },
        { _id: "b", total: null, tags: null, note: { $k: [1, "y"] }, at },
      ],
    });
    assert.deepEqual(await byIds(provider, "orders", ID_KEY, ["b", "zz", "a", "b"]), [
      { _id: "b", total: null, tags: null, note: { $k: [1, "y"] }, at },
      { _id: "a", total: 1.5, tags: ["x", null], note: null, at: null },
    ]);
    // Projection push-down: only the projected columns (and the key, removed again).
    const projected = await run(provider, { kind: "findByIds", collection: "orders", key: ID_KEY, ids: ["a"], projection: { include: [["total"]], exclude: [] } });
    assert.deepEqual(projected, { kind: "findByIds", resources: [{ total: 1.5 }] });
    // replace: an omitted Field stores NULL (D231); the Resource ID comes from the target.
    const replaced = await run(provider, { kind: "replace", collection: "orders", key: ID_KEY, id: "a", resource: { tags: [] } });
    assert.deepEqual(replaced, { kind: "replace", resource: { _id: "a", total: null, tags: [], note: null, at: null } });
    await rejectsWith(run(provider, { kind: "replace", collection: "orders", key: ID_KEY, id: "missing", resource: { total: 1 } }), "NOT_FOUND");
    assert.deepEqual(await run(provider, { kind: "remove", collection: "orders", key: ID_KEY, ids: ["a", "missing", "a"] }), { kind: "remove", removed: 1 });
    assert.deepEqual(await byIds(provider, "orders", ID_KEY, ["a", "b"]), [{ _id: "b", total: null, tags: null, note: { $k: [1, "y"] }, at }]);
  } finally {
    await cleanup(pool());
  }
});

integration(`a composite primary key (store int4, number text) gives top-level composite IDs${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await setup(`CREATE TABLE $schema.receipts (store int4, number text, total float8, PRIMARY KEY (store, number))`);
    const info = await provider.collection("receipts", {});
    assert.deepEqual(info?.key, TOP);
    const resource = { store: 12, number: "345", total: 9 };
    const id = idOf(resource, TOP, { codec }) as string;
    assert.equal(id, "store=12&number=%22345%22");
    await run(provider, { kind: "insert", collection: "receipts", key: TOP, resources: [resource] });
    assert.deepEqual(await byIds(provider, "receipts", TOP, [id, "store=12&number=345", "store=x&number=1", "not an id"]), [resource]);
    assert.deepEqual((await sql(`SELECT store, number FROM $schema.receipts`)).rows, [{ store: 12, number: "345" }]);
    await rejectsWith(run(provider, { kind: "insert", collection: "receipts", key: TOP, resources: [{ store: 12, number: "345", _id: "x" }] }), "INVALID_INPUT"); // FIELDS_RESERVED
    assert.deepEqual(await run(provider, { kind: "replace", collection: "receipts", key: TOP, id, resource: { total: 10 } }), { kind: "replace", resource: { ...resource, total: 10 } });
    assert.deepEqual(await run(provider, { kind: "remove", collection: "receipts", key: TOP, ids: [id] }), { kind: "remove", removed: 1 });
    // D236: PostgreSQL keys are columns; a key inside an `_id` object cannot be kept.
    assert.throws(() => provider.prepare({ kind: "findByIds", collection: "receipts", key: { kind: "composite", paths: [["_id", "store"]] }, ids: [], projection: null }, ctxOf()), (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && error.rule === "ID_COMP_KEY");
  } finally {
    await cleanup(pool());
  }
});

integration(`tables without a usable primary key fail UNSUPPORTED with the reason${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await setup(`CREATE TABLE $schema.loose (a text)`);
    await sql(`CREATE TABLE $schema.floats (k float8 PRIMARY KEY)`);
    await sql(`CREATE TABLE $schema.numid (_id int4 PRIMARY KEY)`);
    for (const [slug, reason] of [["loose", /no primary key/], ["floats", /-0 equal to 0/], ["numid", /string/]] as const) {
      const info = await provider.collection(slug, {});
      assert.ok(info !== null);
      assert.throws(() => provider.prepare({ kind: "findByIds", collection: slug, key: info.key, ids: ["x"], projection: null }, ctxOf()), (error: unknown) => {
        assert.ok(error instanceof CrudError && error.code === "UNSUPPORTED", String(error));
        assert.match(error.message, reason);
        return true;
      });
    }
  } finally {
    await cleanup(pool());
  }
});

integration(`duplicate keys are CONFLICT with data.id, and a failing insert writes nothing${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await setup(`CREATE TABLE $schema.items (_id text PRIMARY KEY, n int4)`);
    await provider.collection("items", {});
    await run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "a", n: 1 }] });
    await rejectsWith(run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "b" }, { _id: "a" }] }), "CONFLICT", (error) => assert.deepEqual(error.data, { id: "a" }));
    await rejectsWith(run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "c" }, { _id: "c" }] }), "CONFLICT", (error) => assert.deepEqual(error.data, { id: "c" }));
    assert.deepEqual((await sql(`SELECT _id FROM $schema.items ORDER BY _id`)).rows, [{ _id: "a" }]);
  } finally {
    await cleanup(pool());
  }
});

integration(`a Field without a column fails in prepare, before any statement (D232)${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup(`CREATE TABLE $schema.items (_id text PRIMARY KEY, n int4)`);
    await provider.collection("items", {});
    const on = pool();
    let calls = 0;
    const [connect, query] = [on.connect, on.query];
    on.connect = ((...args: unknown[]) => (calls++, (connect as (...a: unknown[]) => unknown).apply(on, args))) as typeof on.connect;
    on.query = ((...args: unknown[]) => (calls++, (query as (...a: unknown[]) => unknown).apply(on, args))) as typeof on.query;
    try {
      for (const [resource, field, pattern] of [
        [{ _id: "a", missing: 1 }, "missing", /no column/],
        [{ _id: "a", ["x".repeat(64)]: 1 }, "x".repeat(64), /63 bytes/],
        [{ _id: "a", n: 1.5 }, "n", /int4/],
        [{ _id: "a", n: "1" }, "n", /a string value/],
      ] as const) {
        assert.throws(() => provider.prepare({ kind: "insert", collection: "items", key: ID_KEY, resources: [resource] }, ctxOf()), (error: unknown) => {
          assert.ok(error instanceof CrudError && error.code === "UNSUPPORTED" && error.rule === "REPR_NATIVE_STORAGE", String(error));
          assert.deepEqual(error.data, { field });
          assert.match(error.message, pattern);
          return true;
        });
      }
      assert.equal(calls, 0);
    } finally {
      on.connect = connect;
      on.query = query;
    }
  } finally {
    await cleanup(pool());
  }
});

integration(`constraint violations are INVALID_INPUT with the Resource ID (D232)${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await setup(`CREATE TABLE $schema.items (_id text PRIMARY KEY, n int4 NOT NULL CHECK (n > 0), code text UNIQUE)`);
    await provider.collection("items", {});
    await rejectsWith(run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "a" }] }), "INVALID_INPUT", (error) => {
      assert.deepEqual(error.data, { id: "a" });
      assert.match(error.message, /NOT NULL/);
    });
    // In a multi-row statement, the Resource that broke the constraint is named.
    await rejectsWith(run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "a", n: 1 }, { _id: "b", n: -1 }] }), "INVALID_INPUT", (error) => {
      assert.deepEqual(error.data, { id: "b" });
      assert.match(error.message, /CHECK/);
    });
    await run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "a", n: 1, code: "x" }] });
    await rejectsWith(run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "b", n: 1, code: "x" }] }), "INVALID_INPUT", (error) => assert.match(error.message, /unique/));
    await rejectsWith(run(provider, { kind: "replace", collection: "items", key: ID_KEY, id: "a", resource: { n: 0 } }), "INVALID_INPUT", (error) => assert.deepEqual(error.data, { id: "a" }));
    assert.deepEqual((await sql(`SELECT _id, n FROM $schema.items`)).rows, [{ _id: "a", n: 1 }]);
  } finally {
    await cleanup(pool());
  }
});

integration(`implicit creation: off is NOT_FOUND; on creates an _id-only table, and a create with another Field creates nothing${suffix}`, 30_000, async () => {
  try {
    const off = await setup("");
    const offServer = createCrudServer({ provider: off.provider, codec });
    const refused = await offServer.execute({ operation: "create", collection: "fresh", resources: { _id: "a" } });
    assert.equal(refused.ok, false);
    assert.equal(!refused.ok && refused.error.code, "NOT_FOUND");
    const on = await setup("", { implicitCollections: true });
    const server = createCrudServer({ provider: on.provider, codec });
    const unsupported = await server.execute({ operation: "create", collection: "other", resources: { _id: "a", name: "x" } });
    assert.equal(!unsupported.ok && unsupported.error.code, "UNSUPPORTED");
    assert.deepEqual(await on.provider.listCollections({}), []);
    const created = await server.execute({ operation: "create", collection: "fresh", resources: { _id: "a" } });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.deepEqual(await on.provider.listCollections({}), ["fresh"]);
    const columns = await on.sql(`SELECT attname, format_type(atttypid, atttypmod) AS type, attcollation::regcollation::text AS coll FROM pg_attribute WHERE attrelid = '$schema.fresh'::regclass AND attnum > 0`);
    assert.deepEqual(columns.rows, [{ attname: "_id", type: "text", coll: '"C"' }]);
    assert.deepEqual(await on.provider.createCollection("fresh", {}), { slug: "fresh", key: ID_KEY, atomic: true }); // idempotent
    await rejectsWith(on.provider.createCollection("x".repeat(64), {}), "UNSUPPORTED");
  } finally {
    await cleanup(pool());
  }
});

integration(`dropEmptyCollection: only empty tables of the implicit shape, never losing a concurrent insert${suffix}`, 30_000, async () => {
  try {
    const { provider, schema, sql } = await setup(`CREATE TABLE $schema.mine (_id text PRIMARY KEY, n int4)`);
    assert.equal(await provider.dropEmptyCollection("mine", {}), false); // the user's table: other columns
    assert.equal(await provider.dropEmptyCollection("absent", {}), false);
    await provider.createCollection("empty", {});
    assert.equal(await provider.dropEmptyCollection("empty", {}), true);
    assert.equal(await provider.collection("empty", {}), null);
    await provider.createCollection("raced", {});
    const client = await pool().connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO "${schema}".raced VALUES ('kept')`);
      const dropping = provider.dropEmptyCollection("raced", {}); // waits for the insert's lock
      await new Promise((resolve) => setTimeout(resolve, 200));
      await client.query("COMMIT");
      assert.equal(await dropping, false);
    } finally {
      client.release();
    }
    assert.deepEqual((await sql(`SELECT _id FROM $schema.raced`)).rows, [{ _id: "kept" }]);
  } finally {
    await cleanup(pool());
  }
});

integration(`listCollections hides system tables, views and partitions${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await setup(`CREATE TABLE $schema."@schema" (_id text PRIMARY KEY)`);
    await sql(`CREATE TABLE $schema."orders/@views" (_id text PRIMARY KEY)`);
    await sql(`CREATE TABLE $schema.orders (_id text PRIMARY KEY)`);
    await sql(`CREATE TABLE $schema."B" (_id text PRIMARY KEY)`);
    await sql(`CREATE VIEW $schema.v AS SELECT 1 AS one`);
    await sql(`CREATE TABLE $schema.parted (_id text PRIMARY KEY) PARTITION BY RANGE (_id)`);
    await sql(`CREATE TABLE $schema.part1 PARTITION OF $schema.parted FOR VALUES FROM ('a') TO ('m')`);
    assert.deepEqual(await provider.listCollections({}), ["B", "orders", "parted"]);
    assert.equal(await provider.collection("v", {}), null);
    assert.equal(await provider.collection("part1", {}), null);
  } finally {
    await cleanup(pool());
  }
});

integration(`another session's ALTER COLUMN TYPE between collection() and execute is INTERNAL and writes nothing (D229)${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await setup(`CREATE TABLE $schema.items (_id text PRIMARY KEY, n int4)`);
    await provider.collection("items", {});
    const ctx = ctxOf();
    const prepared = provider.prepare({ kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "a", n: 1 }] }, ctx);
    await sql(`ALTER TABLE $schema.items ALTER COLUMN n TYPE float4`);
    await assert.rejects(provider.execute(prepared, ctx), (error: unknown) => !(error instanceof CrudError) && /changed since the request was prepared/.test((error as Error).message));
    assert.deepEqual((await sql(`SELECT count(*)::int AS n FROM $schema.items`)).rows, [{ n: 0 }]);
    // A dropped table, too.
    await provider.collection("items", {});
    const again = provider.prepare({ kind: "findByIds", collection: "items", key: ID_KEY, ids: ["a"], projection: null }, ctx);
    await sql(`DROP TABLE $schema.items`);
    await assert.rejects(provider.execute(again, ctx), (error: unknown) => !(error instanceof CrudError) && /changed/.test((error as Error).message));
  } finally {
    await cleanup(pool());
  }
});

integration(`70 000 bound values in one insert are split and stay atomic${suffix}`, 120_000, async () => {
  try {
    const { provider, sql } = await setup(`CREATE TABLE $schema.many (_id text PRIMARY KEY, n int4)`);
    await provider.collection("many", {});
    await run(provider, { kind: "insert", collection: "many", key: ID_KEY, resources: [{ _id: "taken" }] });
    const resources = Array.from({ length: 35_000 }, (_, i) => ({ _id: `r${i}`, n: i }));
    // The last Resource conflicts: it is in the second statement, and the first statement's rows go too.
    await rejectsWith(run(provider, { kind: "insert", collection: "many", key: ID_KEY, resources: [...resources, { _id: "taken", n: 1 }] }), "CONFLICT");
    assert.deepEqual((await sql(`SELECT count(*)::int AS n FROM $schema.many`)).rows, [{ n: 1 }]);
    const progress: [number, number][] = [];
    const result = await run(provider, { kind: "insert", collection: "many", key: ID_KEY, resources }, ctxOf({ progress: (done, total) => void progress.push([done, total ?? -1]) }));
    assert.equal((result as Extract<PrimitiveResult, { kind: "insert" }>).resources.length, 35_000);
    assert.deepEqual((await sql(`SELECT count(*)::int AS n FROM $schema.many`)).rows, [{ n: 35_001 }]);
    assert.equal(progress.length, 2);
    assert.deepEqual(progress.at(-1), [35_000, 35_000]);
  } finally {
    await cleanup(pool());
  }
});

integration(`values: jsonb downgrades warn with the Resource ID, references round-trip, unsupported columns read when projected out${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await setup(`CREATE TABLE $schema.docs (_id uuid PRIMARY KEY, body jsonb, span interval)`);
    const info = await provider.collection("docs", {});
    assert.deepEqual(info?.idKinds, ["uuid-hex"]);
    const id = "0195f1c8-7f5e-7cc4-9a3e-3b1a2c4d5e6f";
    const ctx = ctxOf();
    const ref = new Rel({ collection: "orders", id: "1" });
    const inserted = await run(provider, { kind: "insert", collection: "docs", key: ID_KEY, resources: [{ _id: id, body: { at: new Date(0), ref } }] }, ctx);
    assert.deepEqual(ctx.warnings.map((w) => [w.code, w.field, w.id]), [["TYPE_DOWNGRADED", "body.at", id]]);
    const stored = (inserted as Extract<PrimitiveResult, { kind: "insert" }>).resources[0] as Resource;
    assert.equal(codec.stringify(stored, { canonical: true }), codec.stringify({ _id: id, body: { at: "1970-01-01T00:00:00.000Z", ref }, span: null }, { canonical: true }));
    assert.deepEqual(await byIds(provider, "docs", ID_KEY, ["0195F1C8-7F5E-7CC4-9A3E-3B1A2C4D5E6F", "not-a-uuid"]), []); // no such row, no error
    await sql(`UPDATE $schema.docs SET span = '1 day'`);
    await rejectsWith(byIds(provider, "docs", ID_KEY, [id]), "UNSUPPORTED", (error) => assert.match(error.message, /interval/));
    const projected = await run(provider, { kind: "findByIds", collection: "docs", key: ID_KEY, ids: [id], projection: { include: null, exclude: [["span"]] } });
    assert.equal((projected as Extract<PrimitiveResult, { kind: "findByIds" }>).resources.length, 1);
    await rejectsWith(run(provider, { kind: "replace", collection: "docs", key: ID_KEY, id, resource: { span: "1 day" } }), "UNSUPPORTED", (error) => assert.match(error.message, /interval/));
  } finally {
    await cleanup(pool());
  }
});

integration(`failWrites rolls the whole primitive back${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await setup(`CREATE TABLE $schema.items (_id text PRIMARY KEY)`, {
      failWrites: (_request, resource) => (resource._id === "bad" ? new CrudError("INVALID_INPUT", "simulated") : undefined),
    });
    await provider.collection("items", {});
    await rejectsWith(run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "ok" }, { _id: "bad" }] }), "INVALID_INPUT");
    await run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "ok" }, { _id: "fine" }] });
    await sql(`INSERT INTO $schema.items VALUES ('bad')`);
    await rejectsWith(run(provider, { kind: "remove", collection: "items", key: ID_KEY, ids: ["ok", "bad"] }), "INVALID_INPUT");
    assert.deepEqual((await sql(`SELECT count(*)::int AS n FROM $schema.items`)).rows, [{ n: 3 }]);
    await assert.rejects(provider.execute({ request: { kind: "remove", collection: "items", key: ID_KEY, ids: [] } }, ctxOf()), TypeError);
  } finally {
    await cleanup(pool());
  }
});

integration(`find is refused until filters and sorting exist${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup(`CREATE TABLE $schema.items (_id text PRIMARY KEY)`);
    await provider.collection("items", {});
    const find = (filter: Filter | null) =>
      provider.prepare({ kind: "find", collection: "items", key: ID_KEY, filter, sort: [], projection: null, page: { kind: "offset", offset: 0, limit: null }, count: false }, ctxOf());
    assert.throws(() => find(null), (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED");
    assert.throws(() => find({ field: ["a"], op: "eq", value: 1 } as never), (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && /filters/.test(error.message));
  } finally {
    await cleanup(pool());
  }
});
