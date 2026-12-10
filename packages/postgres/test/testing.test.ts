import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError, ID_KEY, type ExecCtx, type KeySpec, type PrimitiveRequest, type PrimitiveResult, type Resource } from "@crud-api/core";
import { createCodec, Rel, type Codec } from "@ecson/core";
import pg from "pg";
import { createPostgresProvider, PROVISION_REASONS, type PostgresProvider, type PostgresProviderOptions, type PostgresTestHarness } from "../src/index.ts";
import { cleanup, freshSchema, pool, skipReason } from "./support.ts";

const { test, timedTest } = harness(import.meta.url);
const integration = skipReason === undefined ? timedTest : (name: string, _timeout: number, fn: () => Promise<void>) => test.skip(name, fn);
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;
const codec: Codec = createCodec();
const TOP: KeySpec = Object.freeze({ kind: "composite", paths: [["store"], ["number"]] });
const ctx = (): ExecCtx => ({ warn: () => {}, codec });

type Testing = PostgresProvider & { readonly testing: PostgresTestHarness };

async function run(provider: PostgresProvider, request: PrimitiveRequest): Promise<PrimitiveResult> {
  const c = ctx();
  return provider.execute(provider.prepare(request, c), c);
}

async function byIds(provider: PostgresProvider, collection: string, key: KeySpec, ids: string[]): Promise<Resource[]> {
  await provider.collection(collection, {});
  const result = await run(provider, { kind: "findByIds", collection, key, ids, projection: null });
  return result.kind === "findByIds" ? result.resources : [];
}

async function fresh(options: Partial<PostgresProviderOptions> = {}): Promise<{ provider: Testing; sql: (text: string) => Promise<pg.QueryResult> }> {
  const on = pool();
  const schema = await freshSchema(on);
  const provider = (await createPostgresProvider({ pool: on, schema, views: false, ...options, testing: true })) as Testing;
  return { provider, sql: (text: string) => on.query(text.replaceAll("$schema", `"${schema}"`)) };
}

const columnsOf = async (sql: (text: string) => Promise<pg.QueryResult>, table: string): Promise<string[]> =>
  (await sql(`SELECT attname, format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = '$schema."${table}"'::regclass AND attnum > 0 ORDER BY attnum`)).rows.map((row) => `${row.attname} ${row.type}`);

test("testing: the provision reasons are a closed, explained list", () => {
  assert.deepEqual(Object.keys(PROVISION_REASONS).sort(), ["fieldName", "inexactJson", "keyType", "mixedTypes", "nestedKey", "nestedNonJson"]);
  assert.ok(Object.isFrozen(PROVISION_REASONS));
});

integration(`testing: absent unless testing: true${suffix}`, 30_000, async () => {
  try {
    const on = pool();
    const provider = await createPostgresProvider({ pool: on, schema: await freshSchema(on), views: false });
    assert.equal(provider.testing, undefined);
  } finally {
    await cleanup(pool());
  }
});

integration(`testing.provision: one column per Field typed as D230 stores its values, then seed and findByIds${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await fresh();
    const at = new Date("2026-12-10T12:00:00.123Z");
    const ref = new Rel({ collection: "users", id: "u1" });
    const resources: Resource[] = [
      { _id: "a", name: "Ana", total: 1.5, big: 5n, ok: true, at, bytes: new Uint8Array([1, 2]), tags: ["x", null], nums: [], doc: { k: [1, "y"] }, ref, mixed: [1, "two"], nothing: null, _meta: { version: 1 } },
      { _id: "b", name: null, total: null, tags: [], nums: [1, 2], mixed: [], doc: "plain", nothing: null },
    ];
    assert.equal(await provider.testing.provision("orders", resources), null);
    const columns = await columnsOf(sql, "orders");
    assert.deepEqual(columns.slice(0, 13), [
      "_id text", "name text", "total double precision", "big bigint", "ok boolean", "at timestamp(3) with time zone", "bytes bytea", "tags text[]",
      "nums double precision[]", "doc jsonb", "ref jsonb", "mixed jsonb", "nothing jsonb",
    ]);
    assert.match(columns[13] as string, /^_meta .*crud_meta$/); // D235, as the tables the provider creates
    await provider.testing.seed("orders", resources);
    const read = await byIds(provider, "orders", ID_KEY, ["a", "b"]);
    assert.equal(codec.stringify(read[0], { canonical: true }), codec.stringify(resources[0], { canonical: true }));
    // D231: every column read, NULL as null.
    assert.deepEqual(read[1], { _id: "b", name: null, total: null, big: null, ok: null, at: null, bytes: null, tags: [], nums: [1, 2], doc: "plain", ref: null, mixed: [], nothing: null });
    // A downgraded tag goes to jsonb in its plain form (S107).
    const { provider: plain, sql: plainSql } = await fresh({ nativeTypes: ["$number"] });
    assert.equal(await plain.testing.provision("d", [{ _id: "a", at, n: 5n }]), null);
    assert.deepEqual((await columnsOf(plainSql, "d")).slice(0, 3), ["_id text", "at jsonb", "n jsonb"]);
  } finally {
    await cleanup(pool());
  }
});

integration(`testing.provision: content it cannot honour gives its reason and creates nothing${suffix}`, 30_000, async () => {
  try {
    const { provider } = await fresh();
    const reason = async (resources: Resource[], info?: { key: KeySpec; idKinds?: ["slug"] }) => (await provider.testing.provision("t", resources, info))?.reason;
    assert.equal(await reason([{ _id: "a", n: 1 }, { _id: "b", n: "1" }]), "mixedTypes");
    assert.equal(await reason([{ _id: "a", n: 1 }, { _id: "b", n: [1] }]), "mixedTypes");
    assert.equal(await reason([{ _id: "a", n: [1] }, { _id: "b", n: ["x"] }]), "mixedTypes");
    assert.equal(await reason([{ _id: "a", n: new Date(0) }, { _id: "b", n: { x: 1 } }]), "mixedTypes");
    assert.equal(await reason([{ _id: { store: 1, number: 2 } }], { key: { kind: "composite", paths: [["_id", "store"], ["_id", "number"]] } }), "nestedKey");
    assert.equal(await reason([{ store: 1.5, number: "a" }], { key: TOP }), "keyType");
    assert.equal(await reason([{ _id: "a" }], { key: ID_KEY, idKinds: ["slug"] }), "keyType");
    assert.equal(await reason([{ _id: "a", doc: { at: new Date(0) } }]), "nestedNonJson");
    assert.equal(await reason([{ _id: "a", list: [1, "x", 5n] }]), "nestedNonJson");
    assert.equal(await reason([{ _id: "a", ["x".repeat(64)]: 1 }]), "fieldName");
    assert.equal(await reason([{ _id: "a", "": 1 }]), "fieldName");
    assert.equal(await provider.collection("t", {}), null);
    // null fits any column: a number Field with nulls is float8.
    assert.equal(await reason([{ _id: "a", n: 1 }, { _id: "b", n: null }]), undefined);
    // System Collections have their fixed tables (D241).
    assert.equal(await provider.testing.provision("@schema", [{ _id: "x", anything: 1 }]), null);
  } finally {
    await cleanup(pool());
  }
});

integration(`testing.provision: keys from the IDs the core passes, ID kinds, declared columns, downgraded values${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await fresh();
    // ID_STRING, ID_COMP_KEY: the core refuses a non-string _id and a missing key member before writing, so they need no column.
    assert.equal(await provider.testing.provision("ids", [{ _id: "a" }, { _id: 5 }, { n: 1 }, { _id: null }]), null);
    assert.deepEqual((await columnsOf(sql, "ids")).slice(0, 2), ["_id text", "n double precision"]);
    assert.equal(await provider.testing.provision("stock", [{ store: 1, number: "a" }, { store: 2 }, { number: null }], { key: TOP }), null);
    assert.deepEqual((await columnsOf(sql, "stock")).slice(0, 2), ["store integer", "number text"]);
    // A Collection of UUIDs: the catalog reads the kinds back from the uuid key column (D236).
    assert.equal(await provider.testing.provision("cities", [{ _id: "0192f0c4-7a1e-7b3d-9c2a-1f2e3d4c5b6a" }], { key: ID_KEY, idKinds: ["uuid-hex"] }), null);
    assert.deepEqual((await provider.collection("cities", {}))?.idKinds, ["uuid-hex"]);
    // Declared columns win over the values (a registered schema applied).
    assert.equal(await provider.testing.provision("orders", [{ _id: "o1", at: "2026-01-02T03:04:05.000Z" }], undefined, { at: "timestamptz(3)", n: "int8" }), null);
    assert.deepEqual((await columnsOf(sql, "orders")).slice(0, 3), ["_id text", "at timestamp(3) with time zone", "n bigint"]);
    await assert.rejects(provider.testing.provision("bad", [{ _id: "a" }], undefined, { x: "money" }), TypeError);
    // D233: a downgraded bigint beyond 2^53 has no exact plain JSON form in jsonb.
    const plain = (await fresh({ nativeTypes: ["$date"] })).provider;
    assert.equal((await plain.testing.provision("t", [{ _id: "a", v: 9007199254740993n }]))?.reason, "inexactJson");
  } finally {
    await cleanup(pool());
  }
});

integration(`testing.seed: composite keys typed from their values; seeding replaces; the key must be the table's${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await fresh();
    assert.equal(await provider.testing.provision("stock", [{ store: 1, number: "345", qty: 5 }], { key: TOP }), null);
    assert.deepEqual((await columnsOf(sql, "stock")).slice(0, 3), ["store integer", "number text", "qty double precision"]);
    await provider.testing.seed("stock", [{ store: 1, number: "345", qty: 5 }, { store: 2, number: "1", qty: 1 }], { key: TOP });
    await provider.testing.seed("stock", [{ store: 1, number: "345", qty: 6 }, { store: 1, number: "345", qty: 7 }], { key: TOP });
    assert.deepEqual(await provider.testing.snapshot("stock"), [{ store: 1, number: "345", qty: 7 }, { store: 2, number: "1", qty: 1 }]);
    assert.deepEqual(await byIds(provider, "stock", TOP, ["store=1&number=%22345%22"]), [{ store: 1, number: "345", qty: 7 }]);
    await assert.rejects(provider.testing.seed("stock", [], { key: ID_KEY }), TypeError);
    await assert.rejects(provider.testing.seed("missing", [{ _id: "a" }]), TypeError);
    await assert.rejects(provider.testing.seed("stock", [{ store: 1, number: "x", other: 1 }]), (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED");
  } finally {
    await cleanup(pool());
  }
});

integration(`testing.snapshot: key order, undefined for an unknown table, [] for an unwritten system Collection; system seeds${suffix}`, 30_000, async () => {
  try {
    const { provider } = await fresh();
    await provider.testing.provision("letters", [{ _id: "a" }]);
    await provider.testing.seed("letters", [{ _id: "b" }, { _id: "C" }, { _id: "a" }, { _id: "B" }]);
    assert.deepEqual(await provider.testing.snapshot("letters"), [{ _id: "B" }, { _id: "C" }, { _id: "a" }, { _id: "b" }]); // code points
    assert.equal(await provider.testing.snapshot("nothing"), undefined);
    assert.deepEqual(await provider.testing.snapshot("@schema"), []);
    assert.deepEqual(await provider.testing.snapshot("letters/@views"), []);
    assert.deepEqual(await provider.testing.snapshot("letters/@other"), []);
    await provider.testing.seed("@schema", [{ _id: "s", schema: { $schema: "x", $ref: "#" } }]);
    assert.deepEqual(await provider.testing.snapshot("@schema"), [{ _id: "s", schema: { $schema: "x", $ref: "#" } }]);
  } finally {
    await cleanup(pool());
  }
});

integration(`testing.inspectNative: column types, array elements, jsonb values (downgraded, references), _meta members${suffix}`, 30_000, async () => {
  try {
    const { provider } = await fresh();
    const resource = { _id: "a", when: new Date(0), big: 5n, tags: ["x"], doc: { at: new Date(1), ref: new Rel({ collection: "users", id: "u1" }), n: 1 }, num: Number.NaN, _meta: { version: 2, events: { created: { timestamp: new Date(2) } } } };
    // provision refuses the nested date (nestedNonJson), so the table is made by hand here.
    assert.equal((await provider.testing.provision("t", [resource]))?.reason, "nestedNonJson");
    await provider.testing.provision("t", [{ ...resource, doc: {} }]);
    await provider.testing.seed("t", [resource]);
    const inspect = (path: string[]) => provider.testing.inspectNative("t", "a", path);
    assert.deepEqual(await inspect(["when"]), { ecsonTag: "$date", nativeType: "timestamp with time zone" });
    assert.deepEqual(await inspect(["big"]), { ecsonTag: "$bigint", nativeType: "bigint" });
    assert.deepEqual(await inspect(["num"]), { ecsonTag: "$number", nativeType: "double precision" });
    assert.deepEqual(await inspect(["tags"]), { ecsonTag: null, nativeType: "text[]" });
    assert.deepEqual(await inspect(["tags", "0"]), { ecsonTag: null, nativeType: "text" });
    assert.deepEqual(await inspect(["doc", "at"]), { ecsonTag: null, nativeType: "string" }); // downgraded (REPR_DOWNGRADE)
    assert.deepEqual(await inspect(["doc", "ref"]), { ecsonTag: "$rel", nativeType: "object" });
    assert.deepEqual(await inspect(["doc", "n"]), { ecsonTag: null, nativeType: "number" });
    assert.deepEqual(await inspect(["_meta", "version"]), { ecsonTag: null, nativeType: "double precision" });
    assert.deepEqual(await inspect(["_meta", "events", "created", "timestamp"]), { ecsonTag: "$date", nativeType: "timestamp with time zone" });
    await assert.rejects(inspect(["missing"]), /no value/);
    await assert.rejects(provider.testing.inspectNative("t", "zz", ["when"]), /no Resource/);
    await assert.rejects(provider.testing.inspectNative("none", "a", ["when"]), /no Collection/);
  } finally {
    await cleanup(pool());
  }
});

integration(`testing: failWrites simulates one Resource's failure (WRITE_PARTIAL), nothing written${suffix}`, 30_000, async () => {
  try {
    const failure = new CrudError("INVALID_INPUT", "simulated");
    const { provider } = await fresh({ failWrites: (_request, resource) => (resource._id === "b" ? failure : undefined) });
    await provider.testing.provision("items", [{ _id: "a" }]);
    await provider.collection("items", {});
    await assert.rejects(run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "a" }, { _id: "b" }] }), (error: unknown) => error === failure);
    assert.deepEqual(await provider.testing.snapshot("items"), []);
  } finally {
    await cleanup(pool());
  }
});
