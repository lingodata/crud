import { assert, harness } from "../../../test-support/harness.ts";
import { createCrudServer, CrudError, ID_KEY, type ExecCtx, type PrimitiveRequest, type PrimitiveResult, type ProviderTx, type Resource } from "@crud-api/core";
import { createCodec, type Codec } from "@ecson/core";
import pg from "pg";
import { createPostgresProvider, type PostgresProvider, type PostgresProviderOptions } from "../src/index.ts";
import { cleanup, freshSchema, pool, skipReason } from "./support.ts";

const { test, timedTest } = harness(import.meta.url);
const integration = skipReason === undefined ? timedTest : (name: string, _timeout: number, fn: () => Promise<void>) => test.skip(name, fn);
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;
const codec: Codec = createCodec();

const ctx = (): ExecCtx => ({ warn: () => {}, codec });

async function run(io: PostgresProvider | ProviderTx, request: PrimitiveRequest): Promise<PrimitiveResult> {
  const c = ctx();
  return io.execute(io.prepare(request, c), c);
}

const insert = (io: PostgresProvider | ProviderTx, collection: string, resources: Resource[]) => run(io, { kind: "insert", collection, key: ID_KEY, resources });
const replace = (io: PostgresProvider | ProviderTx, collection: string, id: string, resource: Resource) => run(io, { kind: "replace", collection, key: ID_KEY, id, resource });

async function byIds(io: PostgresProvider | ProviderTx, collection: string, ids: string[]): Promise<Resource[]> {
  const result = await run(io, { kind: "findByIds", collection, key: ID_KEY, ids, projection: null });
  return result.kind === "findByIds" ? result.resources : [];
}

async function setup(ddl: string, options: Partial<PostgresProviderOptions> = {}): Promise<{ provider: PostgresProvider; sql: (text: string) => Promise<pg.QueryResult> }> {
  const on = pool();
  const schema = await freshSchema(on);
  const sql = (text: string) => on.query(text.replaceAll("$schema", `"${schema}"`));
  if (ddl !== "") await sql(ddl);
  const provider = await createPostgresProvider({ pool: on, schema, views: false, ...options });
  return { provider, sql };
}

function transactionOf(provider: PostgresProvider): NonNullable<PostgresProvider["transaction"]> {
  assert.equal(typeof provider.transaction, "function");
  return provider.transaction as NonNullable<PostgresProvider["transaction"]>;
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return assert.fail("expected a rejection");
}

/** A promise resolved from outside. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

const CHANGED = /changed outside the transaction|changed since the request was prepared|created with other columns/;

integration(`transaction: declared by default; transactions: false removes it${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup("");
    assert.equal(provider.capabilities().transactions, true);
    assert.equal(typeof provider.transaction, "function");
    const off = await setup("", { transactions: false });
    assert.equal(off.provider.capabilities().transactions, false);
    assert.equal(off.provider.transaction, undefined);
  } finally {
    await cleanup(pool());
  }
});

integration(`transaction: commits every write of fn; a throw (a failing second insert) rolls back the first${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await setup(`CREATE TABLE $schema.items (_id text PRIMARY KEY, n int4)`);
    await provider.collection("items", {});
    const transaction = transactionOf(provider);
    const value = await transaction(async (tx) => {
      await insert(tx, "items", [{ _id: "a", n: 1 }]);
      await replace(tx, "items", "a", { n: 2 });
      // Its own writes are visible inside it, and not outside before the commit.
      assert.deepEqual(await byIds(tx, "items", ["a"]), [{ _id: "a", n: 2 }]);
      assert.deepEqual((await sql(`SELECT count(*)::int AS n FROM $schema.items`)).rows, [{ n: 0 }]);
      return "done";
    }, {});
    assert.equal(value, "done");
    assert.deepEqual(await byIds(provider, "items", ["a"]), [{ _id: "a", n: 2 }]);

    const error = await caught(
      transaction(async (tx) => {
        await insert(tx, "items", [{ _id: "b", n: 1 }]);
        await insert(tx, "items", [{ _id: "a", n: 9 }]); // CONFLICT
      }, {}),
    );
    assert.ok(error instanceof CrudError && error.code === "CONFLICT", String(error));
    assert.deepEqual(await byIds(provider, "items", ["a", "b"]), [{ _id: "a", n: 2 }]);

    // A plain throw of fn rolls back too, and comes back as it is.
    const plain = new RangeError("from fn");
    await caught(
      transaction(async (tx) => {
        await insert(tx, "items", [{ _id: "d" }]);
        throw plain;
      }, {}),
    ).then((e) => assert.equal(e, plain));
    assert.deepEqual(await byIds(provider, "items", ["d"]), []);
  } finally {
    await cleanup(pool());
  }
});

integration(`transaction: a failed primitive writes nothing and leaves the transaction usable (savepoint)${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup(`CREATE TABLE $schema.items (_id text PRIMARY KEY, n int4 NOT NULL)`);
    await provider.collection("items", {});
    await transactionOf(provider)(async (tx) => {
      await insert(tx, "items", [{ _id: "a", n: 1 }]);
      // A NOT NULL violation fails in PostgreSQL, which would abort the whole transaction without the savepoint.
      const error = await caught(insert(tx, "items", [{ _id: "b", n: 2 }, { _id: "c" }]));
      assert.ok(error instanceof CrudError && error.code === "INVALID_INPUT", String(error));
      await insert(tx, "items", [{ _id: "d", n: 4 }]);
    }, {});
    assert.deepEqual(await byIds(provider, "items", ["a", "b", "c", "d"]), [{ _id: "a", n: 1 }, { _id: "d", n: 4 }]);
  } finally {
    await cleanup(pool());
  }
});

integration(`transaction: fn runs once; a concurrent update is a serialization failure, a plain Error (INTERNAL)${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup(`CREATE TABLE $schema.items (_id text PRIMARY KEY, n int4)`);
    await provider.collection("items", {});
    await insert(provider, "items", [{ _id: "a", n: 1 }]);
    let runs = 0;
    const error = await caught(
      transactionOf(provider)(async (tx) => {
        runs += 1;
        assert.deepEqual(await byIds(tx, "items", ["a"]), [{ _id: "a", n: 1 }]); // the snapshot
        await replace(provider, "items", "a", { n: 2 }); // committed outside meanwhile
        await replace(tx, "items", "a", { n: 3 }); // would lose it: 40001
      }, {}),
    );
    assert.equal(runs, 1);
    assert.ok(error instanceof Error && !(error instanceof CrudError), String(error));
    assert.match((error as Error).message, CHANGED);
    assert.equal(((error as Error).cause as { code?: string }).code, "40001");
    assert.deepEqual(await byIds(provider, "items", ["a"]), [{ _id: "a", n: 2 }]);
  } finally {
    await cleanup(pool());
  }
});

integration(`transaction: a column type changed after its snapshot is seen before writing (D229, D240)${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await setup(`CREATE TABLE $schema.t (_id text PRIMARY KEY, x int4); CREATE TABLE $schema.u (_id text PRIMARY KEY)`);
    await provider.collection("t", {});
    await provider.collection("u", {});
    const error = await caught(
      transactionOf(provider)(async (tx) => {
        await byIds(tx, "u", ["a"]); // the transaction's snapshot, before the change
        await sql(`ALTER TABLE $schema.t ALTER COLUMN x TYPE float8`); // pg_catalog in the snapshot still says int4
        const c = ctx();
        // Prepared for int4 earlier; on float8 a bound int4 would pass, but the check refuses any stale catalog.
        await tx.execute(tx.prepare({ kind: "insert", collection: "t", key: ID_KEY, resources: [{ _id: "a", x: 1 }] }, c), c);
      }, {}),
    );
    assert.ok(error instanceof Error && !(error instanceof CrudError), String(error));
    assert.match((error as Error).message, CHANGED);
    assert.deepEqual((await sql(`SELECT count(*)::int AS n FROM $schema.t`)).rows, [{ n: 0 }]);
  } finally {
    await cleanup(pool());
  }
});

integration(`transaction: a change of collation, NOT NULL, generation, identity or primary key after its snapshot is seen before writing; GRANT and indexes are not changes (D262)${suffix}`, 60_000, async () => {
  try {
    const changes = [
      `ALTER TABLE $schema.t ALTER COLUMN s TYPE text COLLATE "C"`,
      `ALTER TABLE $schema.t ALTER COLUMN s SET NOT NULL`,
      `ALTER TABLE $schema.t ALTER COLUMN k DROP NOT NULL`,
      `ALTER TABLE $schema.t ALTER COLUMN g DROP EXPRESSION`,
      `ALTER TABLE $schema.t ALTER COLUMN k ADD GENERATED ALWAYS AS IDENTITY`,
      `ALTER TABLE $schema.t DROP CONSTRAINT t_pkey; ALTER TABLE $schema.t ADD CONSTRAINT t_pkey PRIMARY KEY (_id)`,
    ];
    const harmless = [`GRANT SELECT ON $schema.t TO PUBLIC`, `CREATE INDEX ON $schema.t (s)`, `ANALYZE $schema.t`];
    for (const ddl of [...changes, ...harmless]) {
      const { provider, sql } = await setup(`CREATE TABLE $schema.t (_id text PRIMARY KEY, s text COLLATE "POSIX", k int4 NOT NULL, n int4, g int4 GENERATED ALWAYS AS (n + 1) STORED); CREATE TABLE $schema.u (_id text PRIMARY KEY)`);
      await provider.collection("t", {});
      await provider.collection("u", {});
      const outcome = await transactionOf(provider)(async (tx) => {
        await byIds(tx, "u", ["a"]); // the transaction's snapshot, before the change
        await sql(ddl); // pg_catalog in the snapshot still shows the table as it was
        const c = ctx();
        try {
          await tx.execute(tx.prepare({ kind: "insert", collection: "t", key: ID_KEY, resources: [{ _id: "a", s: "x", k: 1, n: 1 }] }, c), c);
          return "written";
        } catch (error) {
          return error;
        }
      }, {});
      const count = (await sql(`SELECT count(*)::int AS n FROM $schema.t`)).rows[0].n;
      if (changes.includes(ddl)) {
        assert.ok(outcome instanceof Error && !(outcome instanceof CrudError), `${ddl}: ${String(outcome)}`);
        assert.match((outcome as Error).message, CHANGED, ddl);
        assert.equal(count, 0, ddl);
      } else {
        assert.equal(outcome, "written", `${ddl}: ${String(outcome)}`);
        assert.equal(count, 1, ddl);
      }
      await cleanup(pool());
    }
  } finally {
    await cleanup(pool());
  }
});

integration(`transaction: implicit creation inside it rolls back with it; two concurrent creations both succeed${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup(`CREATE TABLE $schema.other (_id text PRIMARY KEY)`, { implicitCollections: true });
    await provider.collection("other", {});
    const transaction = transactionOf(provider);
    await caught(
      transaction(async (tx) => {
        await tx.createCollection?.("fresh", {});
        await insert(tx, "fresh", [{ _id: "a" }]);
        throw new Error("abort");
      }, {}),
    );
    assert.equal(await provider.collection("fresh", {}), null);
    assert.deepEqual(await provider.listCollections({}), ["other"]);

    // B's snapshot predates A's creation, committed while B waits for the advisory lock.
    const created = deferred();
    const b = transaction(async (tx) => {
      await byIds(tx, "other", ["x"]);
      await created.promise;
      assert.deepEqual(await tx.createCollection?.("box", {}), { slug: "box", key: ID_KEY, atomic: true });
      await insert(tx, "box", [{ _id: "b" }]);
    }, {});
    await transaction(async (tx) => {
      await tx.createCollection?.("box", {});
      await insert(tx, "box", [{ _id: "a" }]);
    }, {});
    created.resolve();
    await b;
    await provider.collection("box", {});
    assert.deepEqual(await byIds(provider, "box", ["a", "b"]), [{ _id: "a" }, { _id: "b" }]);

    // Through the core: a create that fails creates nothing (D51).
    const server = createCrudServer({ provider, codec });
    const failed = await server.execute({ operation: "create", collection: "later", resources: [{ _id: "a" }, { _id: "a" }] });
    assert.equal(failed.ok, false);
    assert.equal(await provider.collection("later", {}), null);
    const ok = await server.execute({ operation: "create", collection: "later", resources: [{ _id: "a" }, { _id: "b" }] });
    assert.equal(ok.ok, true, JSON.stringify(ok));
  } finally {
    await cleanup(pool());
  }
});

integration(`transaction: a ProviderTx used after the end throws TypeError${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup(`CREATE TABLE $schema.items (_id text PRIMARY KEY)`, { implicitCollections: true });
    await provider.collection("items", {});
    let kept: ProviderTx | undefined;
    await transactionOf(provider)(async (tx) => {
      kept = tx;
    }, {});
    const tx = kept as ProviderTx;
    assert.throws(() => tx.prepare({ kind: "findByIds", collection: "items", key: ID_KEY, ids: [], projection: null }, ctx()), TypeError);
    const prepared = provider.prepare({ kind: "findByIds", collection: "items", key: ID_KEY, ids: ["a"], projection: null }, ctx());
    await assert.rejects(tx.execute(prepared, ctx()), TypeError);
    await assert.rejects(tx.createCollection?.("x", {}) ?? Promise.reject(new TypeError()), TypeError);
    // After a throw too.
    await caught(
      transactionOf(provider)(async (t) => {
        kept = t;
        throw new Error("x");
      }, {}),
    );
    await assert.rejects((kept as ProviderTx).execute(prepared, ctx()), TypeError);
  } finally {
    await cleanup(pool());
  }
});
