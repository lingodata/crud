import { assert, harness } from "../../../test-support/harness.ts";
import { compareResources, ID_KEY, sortKeys, type ExecCtx, type KeySpec, type PrimitiveRequest, type PrimitiveResult, type Resource, type SortKey, type Warning } from "@crud-api/core";
import { createCodec, Rel, UnknownTag, type Codec } from "@ecson/core";
import type pg from "pg";
import type { Column } from "../src/catalog.ts";
import { createPostgresProvider, type PostgresProvider, type PostgresProviderOptions } from "../src/index.ts";
import { keyMode, orderItems } from "../src/sort.ts";
import { columnKind } from "../src/types.ts";
import { cleanup, freshSchema, pool, skipReason } from "./support.ts";

const { test, timedTest } = harness(import.meta.url);
const integration = skipReason === undefined ? timedTest : (name: string, _timeout: number, fn: () => Promise<void>) => test.skip(name, fn);
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;

const codec: Codec = createCodec();
const dec = (text: string): UnknownTag => new UnknownTag("$numberDecimal", text);

function ctxOf(): ExecCtx & { warnings: Warning[] } {
  const warnings: Warning[] = [];
  return { warnings, warn: (warning) => void warnings.push(warning), codec };
}

async function find(provider: PostgresProvider, collection: string, sort: readonly SortKey[], key: KeySpec = ID_KEY): Promise<Resource[]> {
  const request: PrimitiveRequest = { kind: "find", collection, key, filter: null, sort, projection: null, page: { kind: "offset", offset: 0, limit: null }, count: false };
  const ctx = ctxOf();
  const result = (await provider.execute(provider.prepare(request, ctx), ctx)) as Extract<PrimitiveResult, { kind: "find" }>;
  return result.resources;
}

async function setup(ddl: string, options: Partial<PostgresProviderOptions> = {}): Promise<{ provider: PostgresProvider; sql: (text: string) => Promise<pg.QueryResult> }> {
  const on = pool();
  const schema = await freshSchema(on);
  const sql = (text: string) => on.query(text.replaceAll("$schema", `"${schema}"`));
  await sql(ddl);
  return { provider: await createPostgresProvider({ pool: on, schema, views: false, ...options }), sql };
}

const ids = (resources: readonly Resource[]): unknown[] => resources.map((resource) => resource._id);

// ---------------------------------------------------------------------------------------------------------------
// Without a server

const column = (name: string, typeOid: number, typmod = -1): Column => ({ name, attnum: 1, typeOid, typmod, typeName: String(typeOid), notNull: false, writable: true, kind: columnKind(typeOid, typmod, true) });

test("sort: the ORDER BY items of each native kind (D238)", () => {
  assert.deepEqual(orderItems(column("s", 25), "asc"), ['"s" COLLATE "C" ASC NULLS FIRST']);
  assert.deepEqual(orderItems(column("u", 2950), "desc"), ['"u"::text COLLATE "C" DESC NULLS LAST']);
  assert.deepEqual(orderItems(column("f", 701), "asc"), [`("f" = 'NaN'::float8) DESC NULLS FIRST`, '"f" ASC NULLS FIRST']);
  assert.deepEqual(orderItems(column("d", 1700), "desc"), [`("d" = 'NaN'::numeric) ASC NULLS LAST`, '"d" DESC NULLS LAST']);
  assert.deepEqual(orderItems(column("i", 23), "asc"), ['"i" ASC NULLS FIRST']);
});

test("sort: how each path is served (D238, SORTING_ARRAY_PATH)", () => {
  const columns = [column("s", 25), column("f", 701), column("bin", 17), column("tags", 1009), column("j", 3802), column("span", 1186)];
  const catalog = { byName: new Map(columns.map((c) => [c.name, c])) };
  assert.equal(keyMode(catalog, ["s"]), "native");
  assert.equal(keyMode(catalog, ["f"]), "native");
  assert.equal(keyMode(catalog, ["bin"]), "memory");
  assert.equal(keyMode(catalog, ["tags"]), "memory");
  assert.equal(keyMode(catalog, ["tags", 0]), "memory");
  assert.equal(keyMode(catalog, ["tags", "x"]), "missing"); // crosses the array
  assert.equal(keyMode(catalog, ["tags", 0, "x"]), "missing");
  assert.equal(keyMode(catalog, ["j"]), "memory");
  assert.equal(keyMode(catalog, ["j", "a", 0]), "memory");
  assert.equal(keyMode(catalog, ["s", "x"]), "missing"); // below a typed scalar
  assert.equal(keyMode(catalog, ["nope"]), "missing"); // a Field without a column (D231)
  assert.throws(() => keyMode(catalog, ["span"]), (error: unknown) => (error as { code?: string; rule?: string }).code === "UNSUPPORTED" && (error as { rule?: string }).rule === "SORTING_TYPES");
});

// ---------------------------------------------------------------------------------------------------------------
// Against PostgreSQL: every order equals `compareResources` over the Resources the provider reads back

const KINDS = `CREATE TABLE $schema.kinds (
  _id text COLLATE "C" PRIMARY KEY, s text, v varchar(8), u uuid, f float8, r float4, i int4, b int8, d numeric, ok boolean,
  ts timestamptz(3), pd date, pdt timestamp, pt time, bin bytea, tags text[], nums float8[], j jsonb)`;

const ROWS: Resource[] = [
  { _id: "a", s: "\u{1F600}", v: "b", u: "ffffffff-0000-0000-0000-000000000000", f: Number.NaN, r: 1.5, i: 3, b: 10n, d: dec("NaN"), ok: true, ts: new Date(1000), pd: codec.decode({ $plaindate: "2024-01-02" }), pdt: codec.decode({ $plaindatetime: "2024-01-02T00:00:00" }), pt: codec.decode({ $plaintime: "23:59:59" }), bin: new Uint8Array([2]), tags: ["b"], nums: [1, null], j: { k: 2 } },
  { _id: "b", s: "�", v: "a", u: "00000000-0000-0000-0000-00000000000a", f: -0, r: -2, i: -1, b: -10n, d: dec("1.0"), ok: false, ts: new Date(-1000), pd: codec.decode({ $plaindate: "-000001-01-01" }), pdt: codec.decode({ $plaindatetime: "1999-12-31T23:59:59.5" }), pt: codec.decode({ $plaintime: "00:00:00" }), bin: new Uint8Array([1, 0]), tags: ["a", "c"], nums: [Number.NaN], j: [1] },
  { _id: "c", s: "a", f: 0, r: 0, i: 0, b: 0n, d: dec("1.00"), ok: true, ts: new Date(0), bin: new Uint8Array([]), tags: [], j: "x" },
  { _id: "d", s: "B", v: "B", f: Number.POSITIVE_INFINITY, d: dec("-5"), j: 3, tags: [null] },
  { _id: "e", s: "ä", f: Number.NEGATIVE_INFINITY, d: dec("100"), j: null, nums: [] },
  { _id: "f" },
  { _id: "g", s: "", f: 1.5, i: 3, b: 9007199254740993n, d: dec("0.5"), ok: false, j: true, bin: new Uint8Array([1]) },
  { _id: "h", s: "a", f: 5e-324, r: 3.5, i: -1, j: { k: 1, l: [new Rel({ collection: "x", id: "1" })] }, tags: ["a"] },
];

const COLUMNS = ["s", "v", "u", "f", "r", "i", "b", "d", "ok", "ts", "pd", "pdt", "pt", "bin", "tags", "nums", "j"];

integration(`sort: every column kind, both directions, equals compareResources (D238)${suffix}`, 60_000, async () => {
  try {
    const { provider } = await setup(KINDS);
    await provider.collection("kinds", {});
    const ctx = ctxOf();
    await provider.execute(provider.prepare({ kind: "insert", collection: "kinds", key: ID_KEY, resources: ROWS }, ctx), ctx);
    const all = await find(provider, "kinds", []);
    assert.deepEqual(ids(all), ROWS.map((row) => row._id)); // an empty sort reads in key order
    const paths: (readonly (string | number)[])[] = [...COLUMNS.map((name) => [name]), ["j", "k"], ["j", 0], ["tags", 0], ["tags", 1], ["nope"], ["s", "x"]];
    for (const path of paths) {
      for (const direction of ["asc", "desc"] as const) {
        const keys = sortKeys([{ path, modifier: direction === "desc" }], ID_KEY); // SORTING_DEFAULT: `_id` last, as the core passes it
        const expected = ids([...all].sort(compareResources(keys, { codec })));
        assert.deepEqual(ids(await find(provider, "kinds", keys)), expected, `${path.join(".")} ${direction}`);
      }
    }
    // Several keys mixing native and in-memory ones.
    for (const keys of [sortKeys([{ path: ["ok"], modifier: false }, { path: ["s"], modifier: true }], ID_KEY), sortKeys([{ path: ["i"], modifier: false }, { path: ["bin"], modifier: true }], ID_KEY)]) {
      assert.deepEqual(ids(await find(provider, "kinds", keys)), ids([...all].sort(compareResources(keys, { codec }))));
    }
  } finally {
    await cleanup(pool());
  }
});

integration(`sort: strings in code point order whatever the collation (en_US.utf8 default)${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await setup(`CREATE TABLE $schema.words (_id text COLLATE "C" PRIMARY KEY, w text)`);
    const { rows } = await sql(`SELECT datcollate FROM pg_database WHERE datname = current_database()`);
    // The server's own order differs, so a missing COLLATE "C" would show.
    const native = await sql(`SELECT w FROM (VALUES ('a'), ('B'), ('ä'), (E'\\U0001F600'), (E'\\uFFFD')) AS t(w) ORDER BY w`);
    if (rows[0]?.datcollate !== "C") assert.notDeepEqual(native.rows.map((row) => row.w), ["B", "a", "ä", "�", "\u{1F600}"]);
    await provider.collection("words", {});
    const ctx = ctxOf();
    const words = ["a", "B", "ä", "\u{1F600}", "�"];
    await provider.execute(provider.prepare({ kind: "insert", collection: "words", key: ID_KEY, resources: words.map((w, i) => ({ _id: String(i), w })) }, ctx), ctx);
    const sorted = await find(provider, "words", sortKeys([{ path: ["w"], modifier: false }], ID_KEY));
    assert.deepEqual(sorted.map((resource) => resource.w), ["B", "a", "ä", "�", "\u{1F600}"]);
  } finally {
    await cleanup(pool());
  }
});

integration(`sort: a composite key ties by its columns in key order${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup(`CREATE TABLE $schema.lines (store text, number int4, n float8, PRIMARY KEY (store, number))`);
    const info = await provider.collection("lines", {});
    const key = info?.key as KeySpec;
    const rows = [
      { store: "b", number: 2, n: 1 },
      { store: "a", number: 10, n: 1 },
      { store: "a", number: 9, n: null },
      { store: "B", number: 1, n: 2 },
    ];
    const ctx = ctxOf();
    await provider.execute(provider.prepare({ kind: "insert", collection: "lines", key, resources: rows }, ctx), ctx);
    const all = await find(provider, "lines", [], key);
    assert.deepEqual(all.map((r) => `${r.store}${r.number}`), ["B1", "a9", "a10", "b2"]);
    const keys = sortKeys([{ path: ["n"], modifier: true }], key);
    assert.deepEqual((await find(provider, "lines", keys, key)).map((r) => `${r.store}${r.number}`), [...all].sort(compareResources(keys, { codec })).map((r) => `${r.store}${r.number}`));
  } finally {
    await cleanup(pool());
  }
});
