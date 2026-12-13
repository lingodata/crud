import { assert, harness } from "../../../test-support/harness.ts";
import { createCrudServer, CrudError, ID_KEY, type ExecCtx, type PrimitiveRequest, type PrimitiveResult, type Resource } from "@crud-api/core";
import { metadata } from "@crud-api/metadata";
import { createCodec, Rel, type Codec } from "@ecson/core";
import { condition, type Filter } from "@unquery/core";
import pg from "pg";
import { createPostgresProvider, type PostgresProvider, type PostgresProviderOptions } from "../src/index.ts";
import { decodeMeta, parseRecord } from "../src/decode.ts";
import { encodeMeta, recordLiteral } from "../src/meta.ts";
import { POSTGRES_NATIVE_TAGS } from "../src/values.ts";
import { cleanup, freshSchema, pool, skipReason } from "./support.ts";

const { test, timedTest } = harness(import.meta.url);
const integration = skipReason === undefined ? timedTest : (name: string, _timeout: number, fn: () => Promise<void>) => test.skip(name, fn);
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;
const codec: Codec = createCodec();
const ctx = (): ExecCtx => ({ warn: () => {}, codec });

async function run(provider: PostgresProvider, request: PrimitiveRequest): Promise<PrimitiveResult> {
  const c = ctx();
  return provider.execute(provider.prepare(request, c), c);
}

async function byIds(provider: PostgresProvider, collection: string, ids: string[]): Promise<Resource[]> {
  const result = await run(provider, { kind: "findByIds", collection, key: ID_KEY, ids, projection: null });
  return result.kind === "findByIds" ? result.resources : [];
}

async function find(provider: PostgresProvider, collection: string, filter: Filter | null, sort: { path: (string | number)[]; direction: "asc" | "desc" }[] = []): Promise<string[]> {
  const result = await run(provider, { kind: "find", collection, key: ID_KEY, filter, sort, page: { kind: "offset", offset: 0, limit: null }, projection: null, count: false });
  return result.kind === "find" ? result.resources.map((resource) => resource._id as string) : [];
}

async function setup(options: Partial<PostgresProviderOptions> = {}, ddl = ""): Promise<{ provider: PostgresProvider; schema: string; sql: (text: string) => Promise<pg.QueryResult> }> {
  const on = pool();
  const schema = await freshSchema(on);
  const sql = (text: string) => on.query(text.replaceAll("$schema", `"${schema}"`));
  if (ddl !== "") await sql(ddl);
  const provider = await createPostgresProvider({ pool: on, schema, views: false, ...options });
  return { provider, schema, sql };
}

function unsupported(field: string, pattern?: RegExp): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof CrudError && error.code === "UNSUPPORTED", String(error));
    assert.deepEqual(error.data, { field });
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  };
}

const AT = new Date("2026-12-10T12:34:56.789Z");

/** The Metadata README example, with provenance and text that needs escaping in composite and array literals. */
const META = {
  version: 2,
  hash: "5fWJ6A",
  status: "draft",
  events: {
    created: { timestamp: new Date("2026-12-09T08:00:00.001Z"), author: "gustavo@example.com" },
    updated: { timestamp: AT, author: 'a "quoted", (parens) {braces} \\ back', reason: "", comments: "multi\nline ✓" },
    'odd,"name"\\': { timestamp: AT },
  },
  ancestor: new Rel({ collection: "orders", id: "o1" }),
  origin: new Rel({ collection: "imports", id: "x,\"y\"" }),
};

test("_meta literals: composite text escaping round-trips through parseRecord", () => {
  const fields = ["a", null, "", 'q"uote', "back\\slash", "(p,c)", " sp "];
  assert.deepEqual(parseRecord(recordLiteral(fields)), fields);
  assert.deepEqual(parseRecord("(1,,\"x\"\"y\",\\,z)"), ["1", null, 'x"y', ",z"]);
  assert.deepEqual(parseRecord("()"), [null]);
  const text = encodeMeta(META, POSTGRES_NATIVE_TAGS, codec) as string;
  assert.equal(typeof text, "string");
  assert.equal(encodeMeta(null, POSTGRES_NATIVE_TAGS, codec), null);
});

test("_meta: members outside D235's shape, null members and values of other types fail UNSUPPORTED in encodeMeta", () => {
  const cases: [unknown, string, RegExp?][] = [
    [{ version: 1, foo: 1 }, "_meta.foo", /no member/],
    [{ status: null }, "_meta.status", /null member/],
    [{ version: "1" }, "_meta.version"],
    [{ events: { created: { timestamp: AT, extra: "x" } } }, "_meta.events.created.extra"],
    [{ events: { created: { timestamp: "2026-12-10T00:00:00Z" } } }, "_meta.events.created.timestamp", /\$date/],
    [{ events: { created: { author: 5 } } }, "_meta.events.created.author"],
    [{ events: [] }, "_meta.events"],
    [{ ancestor: { collection: "a", id: "b" } }, "_meta.ancestor", /reference/],
  ];
  for (const [value, field, pattern] of cases) assert.throws(() => encodeMeta(value, POSTGRES_NATIVE_TAGS, codec), unsupported(field, pattern));
  assert.throws(() => encodeMeta("x", POSTGRES_NATIVE_TAGS, codec), unsupported("_meta"));
  // A reference is stored natively only when `$rel` is native.
  assert.throws(() => encodeMeta({ origin: META.origin }, new Set(["$date"]), codec), unsupported("_meta.origin"));
  // NULL members are left out on read; an empty events object stays.
  assert.deepEqual(decodeMeta("(1,,,{},,)", codec), { version: 1, events: {} });
});

integration(`_meta: setup is idempotent and safe when concurrent; another shape fails creation${suffix}`, 30_000, async () => {
  try {
    const on = pool();
    const schema = await freshSchema(on);
    await Promise.all([createPostgresProvider({ pool: on, schema, views: false }), createPostgresProvider({ pool: on, schema, views: false }), createPostgresProvider({ pool: on, schema, views: false })]);
    await createPostgresProvider({ pool: on, schema, views: false });
    const types = await on.query(`SELECT typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = $1 AND t.typtype = 'c' ORDER BY 1`, [schema]);
    assert.deepEqual(types.rows.map((row) => row.typname), ["crud_meta", "crud_meta_event"]);

    // setup: false creates nothing; tables then get no _meta column.
    const bare = await setup({ setup: false, implicitCollections: true });
    const none = await on.query(`SELECT count(*)::int AS n FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = $1 AND t.typname LIKE 'crud_meta%'`, [bare.schema]);
    assert.deepEqual(none.rows, [{ n: 0 }]);
    await bare.provider.createCollection("plain", {});
    const columns = await bare.sql(`SELECT attname FROM pg_attribute WHERE attrelid = '$schema.plain'::regclass AND attnum > 0 ORDER BY attnum`);
    assert.deepEqual(columns.rows.map((row) => row.attname), ["_id"]);

    // metaColumn: false keeps the types but not the column.
    const nometa = await setup({ metaColumn: false });
    await nometa.provider.createCollection("plain", {});
    const plain = await nometa.sql(`SELECT attname FROM pg_attribute WHERE attrelid = '$schema.plain'::regclass AND attnum > 0 ORDER BY attnum`);
    assert.deepEqual(plain.rows.map((row) => row.attname), ["_id"]);

    const wrong = await freshSchema(on);
    await on.query(`CREATE TYPE "${wrong}".crud_meta_event AS (name text); CREATE TYPE "${wrong}".crud_meta AS (version int4)`);
    await assert.rejects(createPostgresProvider({ pool: on, schema: wrong, views: false }), /another shape/);
  } finally {
    await cleanup(pool());
  }
});

integration(`_meta: the Metadata example round-trips (events in order, Dates, references); NULL reads absent${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await setup();
    await provider.createCollection("docs", {});
    await provider.collection("docs", {});
    const inserted = await run(provider, { kind: "insert", collection: "docs", key: ID_KEY, resources: [{ _id: "a", _meta: META }, { _id: "b" }, { _id: "c", _meta: {} }, { _id: "d", _meta: null }] });
    const expected = [{ _id: "a", _meta: META }, { _id: "b" }, { _id: "c", _meta: {} }, { _id: "d" }];
    assert.deepEqual(inserted.kind === "insert" ? inserted.resources : [], expected);
    const read = await byIds(provider, "docs", ["a", "b", "c", "d"]);
    assert.deepEqual(read, expected);
    const meta = (read[0] as Resource)._meta as typeof META;
    assert.deepEqual(Object.keys(meta.events), ["created", "updated", 'odd,"name"\\']); // order kept
    assert.ok(meta.events.created.timestamp instanceof Date && meta.ancestor instanceof Rel);
    // Stored natively: a timestamptz(3) inside the composite, references in their jsonb form.
    const native = await sql(`SELECT pg_typeof(("_meta").events[1]."timestamp")::text AS t, ("_meta").ancestor::text AS a FROM $schema.docs WHERE _id = 'a'`);
    assert.deepEqual(native.rows, [{ t: "timestamp with time zone", a: '{"$rel": {"id": "o1", "collection": "orders"}}' }]);
  } finally {
    await cleanup(pool());
  }
});

integration(`_meta: a table without the column refuses it with the ALTER TABLE hint; after it, it works${suffix}`, 30_000, async () => {
  try {
    const { provider, sql, schema } = await setup({}, `CREATE TABLE $schema.orders (_id text PRIMARY KEY, total float8)`);
    await provider.collection("orders", {});
    assert.throws(
      () => provider.prepare({ kind: "insert", collection: "orders", key: ID_KEY, resources: [{ _id: "a", _meta: { version: 1 } }] }, ctx()),
      unsupported("_meta", new RegExp(`ALTER TABLE "${schema}"."orders" ADD COLUMN "_meta" "${schema}"."crud_meta"`)),
    );
    await sql(`ALTER TABLE $schema.orders ADD COLUMN "_meta" $schema.crud_meta`);
    await provider.collection("orders", {});
    await run(provider, { kind: "insert", collection: "orders", key: ID_KEY, resources: [{ _id: "a", total: 1, _meta: { version: 1 } }] });
    assert.deepEqual(await byIds(provider, "orders", ["a"]), [{ _id: "a", total: 1, _meta: { version: 1 } }]);
    // A _meta column of another type is not the Metadata member; crud_meta under another name is no Field type.
    await sql(`CREATE TABLE $schema.loose (_id text PRIMARY KEY, "_meta" jsonb, other $schema.crud_meta)`);
    await provider.collection("loose", {});
    assert.throws(() => provider.prepare({ kind: "insert", collection: "loose", key: ID_KEY, resources: [{ _id: "a", _meta: { version: 1 } }] }, ctx()), /crud_meta type/);
    assert.throws(() => provider.prepare({ kind: "insert", collection: "loose", key: ID_KEY, resources: [{ _id: "a", other: { version: 1 } }] }, ctx()), /_meta column only/);
  } finally {
    await cleanup(pool());
  }
});

integration(`_meta: filters on version, hash and status (NULL missing); events, references and _meta itself refused; sorting${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup();
    await provider.createCollection("docs", {});
    await provider.collection("docs", {});
    const event = (ms: number) => ({ created: { timestamp: new Date(ms) } });
    await run(provider, {
      kind: "insert",
      collection: "docs",
      key: ID_KEY,
      resources: [
        { _id: "a", _meta: { version: 3, hash: "h3", status: "draft", events: event(30) } },
        { _id: "b", _meta: { version: 1, hash: "h1", events: event(10) } },
        { _id: "c" },
        { _id: "d", _meta: { version: 2, hash: "H2", status: "final", events: event(20) } },
      ],
    });
    assert.deepEqual(await find(provider, "docs", condition(["_meta", "version"], "gte", 2), [{ path: ["_id"], direction: "asc" }]), ["a", "d"]);
    assert.deepEqual(await find(provider, "docs", condition(["_meta", "status"], "exists", false), [{ path: ["_id"], direction: "asc" }]), ["b", "c"]);
    assert.deepEqual(await find(provider, "docs", condition(["_meta", "hash"], "in", ["h1", "H2"]), [{ path: ["_id"], direction: "asc" }]), ["b", "d"]);
    // D263: a member the composite type does not have is missing in every Resource read, as the evaluator reads it.
    assert.deepEqual(await find(provider, "docs", condition(["_meta", "nothing"], "exists", true)), []);
    assert.deepEqual(await find(provider, "docs", condition(["_meta", "nothing"], "exists", false), [{ path: ["_id"], direction: "asc" }]), ["a", "b", "c", "d"]);
    assert.deepEqual(await find(provider, "docs", condition(["_meta", "nothing"], "eq", null), [{ path: ["_id"], direction: "asc" }]), ["a", "b", "c", "d"]);
    assert.deepEqual(await find(provider, "docs", condition(["_meta", "version", "x"], "exists", true)), []);
    for (const path of [["_meta"], ["_meta", "events", "created", "timestamp"], ["_meta", "ancestor"], ["_meta", "origin", "id"]]) {
      await assert.rejects(find(provider, "docs", condition(path, "exists", true)), (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED");
    }
    // Native on the typed members (missing lowest), in memory on events.
    assert.deepEqual(await find(provider, "docs", null, [{ path: ["_meta", "version"], direction: "desc" }]), ["a", "d", "b", "c"]);
    assert.deepEqual(await find(provider, "docs", null, [{ path: ["_meta", "hash"], direction: "asc" }]), ["c", "d", "b", "a"]); // "H2" < "h1" in code points
    assert.deepEqual(await find(provider, "docs", null, [{ path: ["_meta", "events", "created", "timestamp"], direction: "asc" }]), ["c", "b", "d", "a"]);
  } finally {
    await cleanup(pool());
  }
});

integration(`_meta: through the Metadata extension (create, patch, status event, unchanged write)${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await setup({ implicitCollections: true });
    let now = Date.parse("2026-12-10T10:00:00.000Z");
    const server = createCrudServer({ provider, codec, extensions: [metadata()], clock: () => now });
    const created = await server.execute({ operation: "create", collection: "customers", resources: { _id: "ana", name: "Ana", total: 10, _meta: { status: "draft" } }, meta: { principal: "gustavo@example.com" } });
    // Implicit creation makes only `_id` and `_meta`: the other Fields have no column, so nothing is created.
    assert.equal(!created.ok && created.error.code, "UNSUPPORTED");
    await provider.createCollection("customers", {});
    await sql(`ALTER TABLE $schema.customers ADD COLUMN name text, ADD COLUMN total float8`);
    const ok = await server.execute({ operation: "create", collection: "customers", resources: { _id: "ana", name: "Ana", total: 10, _meta: { status: "draft" } }, meta: { principal: "gustavo@example.com" } });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    const first = await server.execute({ operation: "get", collection: "customers", id: "ana" });
    assert.ok(first.ok);
    const meta1 = (first.resources as Resource)._meta as Record<string, unknown>;
    assert.equal(meta1.version, 1);
    assert.equal(meta1.status, "draft");
    assert.deepEqual(Object.keys(meta1.events as object), ["created", "draft"]);
    now += 1000;
    const patched = await server.execute({ operation: "patchById", collection: "customers", id: "ana", patch: { type: "merge-patch", doc: { total: 11, _meta: { status: "final" } } } });
    assert.equal(patched.ok, true, JSON.stringify(patched));
    const second = await server.execute({ operation: "get", collection: "customers", id: "ana" });
    const meta2 = ((second.ok && second.resources) as Resource)._meta as Record<string, unknown>;
    assert.equal(meta2.version, 2);
    assert.equal(meta2.status, "final");
    assert.deepEqual(Object.keys(meta2.events as object), ["created", "draft", "updated", "final"]);
    assert.deepEqual(((meta2.events as Record<string, { timestamp: Date }>).final as { timestamp: Date }).timestamp, new Date(now));
    assert.notEqual(meta2.hash, meta1.hash);
    // An unchanged write keeps `_meta` as stored (D121).
    now += 1000;
    await server.execute({ operation: "patchById", collection: "customers", id: "ana", patch: { type: "merge-patch", doc: { total: 11 } } });
    const third = await server.execute({ operation: "get", collection: "customers", id: "ana" });
    assert.deepEqual(((third.ok && third.resources) as Resource)._meta, meta2);
  } finally {
    await cleanup(pool());
  }
});
