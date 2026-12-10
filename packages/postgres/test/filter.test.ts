import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError, ID_KEY, type ExecCtx, type PrimitiveRequest, type PrimitiveResult, type Resource, type Warning } from "@crud-api/core";
import { createCodec, Rel, UnknownTag, type Codec } from "@ecson/core";
import { and, condition, createMatcher, elementCondition, nor, not, or, toModelJson, type Filter, type Operator, type Path } from "@unquery/core";
import { supportedOperators } from "@unquery/postgres";
import type pg from "pg";
import { loadCatalog, type Catalog } from "../src/catalog.ts";
import { decodeRow } from "../src/decode.ts";
import { fieldMappings, translateFilter } from "../src/filter.ts";
import { createPostgresProvider, type PostgresProvider, type PostgresProviderOptions } from "../src/index.ts";
import { nativeValue } from "../src/json.ts";
import { resolveOptions } from "../src/options.ts";
import { inTransaction, run as runSql } from "../src/sql.ts";
import { cleanup, freshSchema, pool, skipReason } from "./support.ts";

const { test, timedTest } = harness(import.meta.url);
const integration = skipReason === undefined ? timedTest : (name: string, _timeout: number, fn: () => Promise<void>) => test.skip(name, fn);
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;

const codec: Codec = createCodec();

const c = (path: string, op: Operator, operand: unknown): Filter => condition(path.split(".").map((name) => (/^[0-9]+$/.test(name) ? Number(name) : name)) as Path, op, operand, codec);
const e = (path: string, op: Operator, operand: unknown): Filter => elementCondition(path === "" ? [] : (path.split(".") as Path), op, operand, codec);
const dec = (text: string): UnknownTag => new UnknownTag("$numberDecimal", text);

/** A filter as text, for assertion messages. */
const label = (filter: Filter): string => {
  try {
    return JSON.stringify(toModelJson(filter, codec));
  } catch {
    return String(filter.type);
  }
};

function ctxOf(): ExecCtx & { warnings: Warning[] } {
  const warnings: Warning[] = [];
  return { warnings, warn: (warning) => void warnings.push(warning), codec };
}

async function run(provider: PostgresProvider, request: PrimitiveRequest): Promise<PrimitiveResult> {
  const ctx = ctxOf();
  return provider.execute(provider.prepare(request, ctx), ctx);
}

/** The rows a filter selects, read as the provider reads them (D231), in `_id` order; every row without a filter. */
async function select(catalog: Catalog, filter: Filter | null): Promise<Resource[]> {
  const where = filter === null ? null : translateFilter(filter, catalog, codec, supportedOperators);
  return inTransaction(pool(), undefined, "read", async (client) => {
    const result = await runSql(client, { text: `SELECT * FROM ${catalog.qualified}${where === null ? "" : ` WHERE ${where.text}`} ORDER BY "_id"`, values: where?.values ?? [] });
    return result.rows.map((row) => decodeRow(result.fields, row, codec) as Resource);
  });
}

function unsupported(code?: string): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof CrudError, String(error));
    assert.equal(error.code, "UNSUPPORTED", error.message);
    assert.equal(error.rule, "SEARCH_QUERY_UNQUERY");
    if (code !== undefined) assert.equal(error.data.unqueryCode, code, error.message);
    return true;
  };
}

async function setup(ddl: string, options: Partial<PostgresProviderOptions> = {}): Promise<{ provider: PostgresProvider; schema: string; sql: (text: string) => Promise<pg.QueryResult> }> {
  const on = pool();
  const schema = await freshSchema(on);
  const sql = (text: string) => on.query(text.replaceAll("$schema", `"${schema}"`));
  await sql(ddl);
  const provider = await createPostgresProvider({ pool: on, schema, views: false, ...options });
  return { provider, schema, sql };
}

// ---------------------------------------------------------------------------------------------------------------
// Without a server

test("filter: operators default to the translator's, a subset is checked", () => {
  const fake = { connect: () => undefined } as unknown as pg.Pool;
  assert.deepEqual([...resolveOptions({ pool: fake }).operators].sort(), [...supportedOperators].sort());
  assert.deepEqual([...resolveOptions({ pool: fake, operators: ["eq"] }).operators], ["eq"]);
  assert.throws(() => resolveOptions({ pool: fake, operators: ["near" as Operator] }), RangeError);
});

test("filter: nativeValue gives the stored reference form, and nothing for other tags (D234)", () => {
  const ref = new Rel({ collection: "orders", id: "1" });
  const tree = codec.encode(ref) as { $rel: unknown };
  assert.deepEqual(nativeValue({ tag: "$rel", payload: tree.$rel as never, value: ref, encode: () => undefined }), { $rel: { collection: "orders", id: "1" } });
  // An id that is a typed value has no stored form (`encodeJson` refuses it inside a reference).
  assert.equal(nativeValue({ tag: "$rel", payload: { collection: "orders", id: { $bigint: "1" } }, value: null, encode: () => undefined }), undefined);
  // Member names escaped by ECSON stay as stored (D233).
  assert.deepEqual(nativeValue({ tag: "$rel", payload: { collection: "orders", id: "1", data: { $$a: 1 } }, value: null, encode: () => undefined }), { $rel: { collection: "orders", id: "1", data: { $$a: 1 } } });
  assert.equal(nativeValue({ tag: "$date", payload: "1970-01-01T00:00:00.000Z", value: new Date(0), encode: () => undefined }), undefined);
});

test("filter: mappings follow the catalog (D231: nullAs null; uuid, arrays, jsonb)", () => {
  const kind = (model: string, scalar: string, array = false) => ({ model, scalar, array, cast: scalar }) as never;
  const fields = fieldMappings({
    columns: [
      { name: "s", typeName: "text", kind: kind("string", "text") },
      { name: "u", typeName: "uuid", kind: kind("string", "uuid") },
      { name: "t", typeName: "text[]", kind: kind("string", "text", true) },
      { name: "j", typeName: "jsonb", kind: kind("json", "jsonb") },
      { name: "span", typeName: "interval", kind: { unsupported: "interval" } },
    ],
  });
  assert.deepEqual(fields, {
    s: { column: "s", type: "string", nullAs: "null" },
    u: { column: "u", type: "string", nullAs: "null", sqlType: "uuid" },
    t: { column: "t", type: "string", nullAs: "null", array: true },
    j: { column: "j", type: "json", nullAs: "null" },
  });
});

test("filter: D207 order: operators first, then operands (INVALID_INPUT), then unsupported columns", () => {
  const target = { columns: [{ name: "span", typeName: "interval", kind: { unsupported: "interval has no exact model type" } }] };
  assert.throws(() => translateFilter(c("a", "ne", 1), target, codec, new Set<Operator>(["eq"])), unsupported("OPS_UNSUPPORTED_FAIL"));
  assert.throws(
    () => translateFilter({ type: "condition", path: ["span"], op: "gt", operand: {} }, target, codec, supportedOperators),
    (error: unknown) => error instanceof CrudError && error.code === "INVALID_INPUT" && error.data.unqueryCode === "ORDER_TYPES",
  );
  assert.throws(() => translateFilter(c("span", "eq", "1 day"), target, codec, supportedOperators), unsupported("PROVIDER_EXACT_OR_FAIL"));
  // A Field without a column is missing in every row (D231): folded at translation time.
  assert.deepEqual(translateFilter(c("nope", "exists", true), target, codec, supportedOperators), { text: "FALSE", values: [] });
  assert.deepEqual(translateFilter(c("nope", "eq", null), target, codec, supportedOperators, 3), { text: "TRUE", values: [] });
});

// ---------------------------------------------------------------------------------------------------------------
// Against PostgreSQL, compared with the evaluator over the Resources as the provider reads them back (D231)

const MIX = `CREATE TABLE $schema.mix (
  _id text COLLATE "C" PRIMARY KEY, s text, v varchar(10), u uuid, f float8, r float4, i int4, b int8, d numeric, ok boolean,
  bin bytea, ts timestamptz(3), pd date, pdt timestamp, pt time, tags text[], nums float8[], j jsonb)`;

const ref = new Rel({ collection: "orders", id: "1" });
const other = new Rel({ collection: "orders", id: "2" });

const ROWS: Resource[] = [
  {
    _id: "r1", s: "abc", v: "x", u: "0195f1c8-7f5e-7cc4-9a3e-3b1a2c4d5e6f", f: 5, r: 0.5, i: 5, b: 5n, d: dec("5.0"), ok: true,
    bin: new Uint8Array([1, 2]), ts: new Date(0), pd: codec.decode({ $plaindate: "2024-01-02" }), pdt: codec.decode({ $plaindatetime: "2024-01-02T03:04:05" }),
    pt: codec.decode({ $plaintime: "03:04:05" }), tags: ["x", "y"], nums: [1, 2], j: { a: 1, list: [{ k: 1 }, { k: 2 }], ref, $odd: "kept" },
  },
  { _id: "r2", s: "ABD", v: "", f: -0, r: -1.5, i: -3, b: -9007199254740993n, d: dec("NaN"), ok: false, bin: new Uint8Array([]), ts: new Date(86_400_000), tags: [], nums: [Number.NaN, null], j: [1, 2, { a: 1 }] },
  { _id: "r3", s: "50% off", f: Number.NaN, i: 0, b: 0n, d: dec("-0.5"), tags: ["x", null], nums: [5], j: null },
  { _id: "r4", s: "50x off", f: Number.POSITIVE_INFINITY, d: dec("100"), j: "str", u: "00000000-0000-0000-0000-000000000000" },
  { _id: "r5" },
  { _id: "r6", s: "", f: 1e-300, r: 0, j: { a: "1", list: [] }, tags: ["y"], ok: true },
  { _id: "r7", s: "\u{1F600}", f: Number.NEGATIVE_INFINITY, j: ref },
  { _id: "r8", s: "abd", f: 5.000000000000001, i: 5, b: 9007199254740993n, j: { a: null, list: [{ k: 3 }] } },
];

/** Every filter of the sweep; each is also checked negated. */
function filters(): Filter[] {
  const plainDate = codec.decode({ $plaindate: "2024-01-02" });
  return [
    // exists, null, undefined, ne (D231: every column present; SQL NULL is null)
    c("s", "exists", true),
    c("s", "exists", false),
    c("j", "exists", true),
    c("nope", "exists", true),
    c("s", "eq", null),
    c("f", "eq", null),
    c("j", "eq", null),
    c("tags", "eq", null),
    c("s", "ne", null),
    c("s", "eq", undefined),
    c("nope", "eq", undefined),
    c("s", "ne", "abc"),
    c("f", "ne", 5),
    // comparisons per kind
    c("s", "eq", "abc"),
    c("s", "gt", "abc"),
    c("s", "lte", "abd"),
    c("s", "gte", "�"),
    c("s", "in", ["abc", "", null]),
    c("s", "nin", ["abc", "50% off"]),
    c("v", "eq", ""),
    c("u", "eq", "0195f1c8-7f5e-7cc4-9a3e-3b1a2c4d5e6f"),
    c("u", "gt", "0"),
    c("u", "eq", "0195F1C8-7F5E-7CC4-9A3E-3B1A2C4D5E6F"),
    c("f", "eq", 5),
    c("f", "eq", 0),
    c("f", "eq", Number.NaN),
    c("f", "gt", 0),
    c("f", "lt", Number.POSITIVE_INFINITY),
    c("f", "gte", Number.NEGATIVE_INFINITY),
    c("f", "in", [5, Number.NaN, null]),
    c("r", "eq", 0.5),
    c("r", "lt", 0),
    c("i", "eq", 5),
    c("i", "gt", -3.5),
    c("b", "eq", 5n),
    c("b", "lt", 0n),
    c("b", "gt", 9007199254740992n),
    c("d", "eq", dec("5")),
    c("d", "gt", dec("0")),
    c("d", "eq", dec("NaN")),
    c("ok", "eq", true),
    c("ok", "ne", false),
    c("bin", "eq", new Uint8Array([1, 2])),
    c("bin", "eq", new Uint8Array([])),
    c("ts", "eq", new Date(0)),
    c("ts", "gt", new Date(0)),
    c("pd", "eq", plainDate),
    c("pdt", "lt", codec.decode({ $plaindatetime: "2025-01-01T00:00:00" })),
    c("pt", "gte", codec.decode({ $plaintime: "03:04:05" })),
    // NO_COERCION: an operand of another model type matches nothing, its complement everything
    c("f", "eq", 5n),
    c("f", "ne", 5n),
    c("b", "eq", 5),
    c("s", "eq", 5),
    c("i", "eq", "5"),
    c("d", "eq", 5),
    c("ts", "eq", "1970-01-01T00:00:00.000Z"),
    // like and regex (strings only)
    c("s", "like", "50\\%%"),
    c("s", "like", "50%"),
    c("s", "like", "a_c"),
    c("s", "regex", /^ab/i),
    c("s", "regex", /^ab/),
    c("f", "regex", /5/),
    // arrays
    c("tags", "eq", "x"),
    c("tags", "eq", null),
    c("tags", "size", 0),
    c("tags", "all", ["x", "y"]),
    c("tags", "in", ["y"]),
    c("tags.0", "eq", "x"),
    c("tags.1", "exists", true),
    c("nums", "elemMatch", e("", "gt", 1)),
    c("nums", "eq", Number.NaN),
    c("nums", "gt", 1),
    // jsonb (D233, D234)
    c("j", "eq", ref),
    c("j", "eq", other),
    c("j.ref", "eq", ref),
    c("j", "eq", "str"),
    c("j.a", "eq", 1),
    c("j.a", "eq", "1"),
    c("j.a", "eq", null),
    c("j.a", "exists", true),
    c("j.a", "gt", 0),
    c("j.list.k", "eq", 2),
    c("j.list", "size", 0),
    c("j.list", "elemMatch", e("k", "gte", 2)),
    c("j", "elemMatch", e("a", "eq", 1)),
    c("j.0", "eq", 1),
    c("j", "eq", 5n),
    c("j.a", "eq", dec("1")),
    // a Field without a column (D231): missing in every row
    c("nope", "eq", 1),
    c("nope", "eq", null),
    c("nope", "ne", 1),
    c("s.x", "exists", true),
    // logical
    and([c("s", "exists", true), c("f", "gt", 0)]),
    or([c("s", "eq", "abc"), c("j", "eq", ref)]),
    nor([c("f", "eq", null), c("ok", "eq", true)]),
  ];
}

integration(`filter: every operator matches what the evaluator matches on the Resources read back (D56, D231)${suffix}`, 60_000, async () => {
  try {
    const { provider, schema } = await setup(MIX);
    await provider.collection("mix", {});
    await run(provider, { kind: "insert", collection: "mix", key: ID_KEY, resources: ROWS });
    const catalog = (await loadCatalog(pool(), schema, "mix")) as Catalog;
    const all = await select(catalog, null);
    assert.equal(all.length, ROWS.length);
    assert.equal(all[4]?.s, null); // D231: SQL NULL reads as null, every column present
    assert.ok(Object.hasOwn(all[4] as object, "j"));
    let checked = 0;
    for (const filter of filters()) {
      for (const f of [filter, not(filter)]) {
        const expected = all.filter(createMatcher(f, { ecson: codec })).map((resource) => resource._id);
        const actual = (await select(catalog, f)).map((resource) => resource._id);
        assert.deepEqual(actual, expected, label(f));
        checked++;
      }
    }
    assert.equal(checked, filters().length * 2);
  } finally {
    await cleanup(pool());
  }
});

integration(`filter: operators option and columns of unsupported types on a real catalog${suffix}`, 30_000, async () => {
  try {
    const { provider, schema } = await setup(`CREATE TABLE $schema.items (_id text PRIMARY KEY, s text, span interval)`, { operators: ["eq", "exists"] });
    const operators = provider.capabilities().operators;
    assert.deepEqual([...operators].sort(), ["eq", "exists"]);
    const catalog = (await loadCatalog(pool(), schema, "items")) as Catalog;
    assert.throws(() => translateFilter(c("s", "ne", "a"), catalog, codec, operators), unsupported("OPS_UNSUPPORTED_FAIL"));
    assert.throws(() => translateFilter(c("span", "eq", "1 day"), catalog, codec, operators), unsupported("PROVIDER_EXACT_OR_FAIL"));
    assert.throws(() => translateFilter({ type: "condition", path: ["s"], op: "exists", operand: "yes" }, catalog, codec, operators), (error: unknown) => error instanceof CrudError && error.code === "INVALID_INPUT");
    assert.deepEqual(translateFilter(c("s", "eq", "a"), catalog, codec, operators, 4), { text: 'COALESCE("s" COLLATE "C" = $4::text, false)', values: ["a"] });
  } finally {
    await cleanup(pool());
  }
});

integration(`filter: the catalog snapshot gives the mappings (loadCatalog)${suffix}`, 30_000, async () => {
  try {
    const { schema } = await setup(MIX);
    const catalog = await loadCatalog(pool(), schema, "mix");
    assert.ok(catalog !== null);
    const fields = fieldMappings(catalog);
    assert.deepEqual(fields.ts, { column: "ts", type: "date", nullAs: "null" });
    assert.deepEqual(fields.u, { column: "u", type: "string", nullAs: "null", sqlType: "uuid" });
    assert.deepEqual(fields.nums, { column: "nums", type: "number", nullAs: "null", array: true });
    assert.deepEqual(fields.d, { column: "d", type: "decimal", nullAs: "null" });
  } finally {
    await cleanup(pool());
  }
});
