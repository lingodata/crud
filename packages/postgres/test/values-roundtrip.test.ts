import { assert, harness } from "../../../test-support/harness.ts";
import { createCodec, Rel, UnknownTag, type Codec } from "@ecson/core";
import { decodeRow } from "../src/decode.ts";
import { Params, qualified, quoteIdentifier, run, SESSION_SETTINGS } from "../src/sql.ts";
import { columnKind, isSupported, type ColumnKind } from "../src/types.ts";
import { encodeValue } from "../src/values.ts";
import { cleanup, freshSchema, pool, skipReason } from "./support.ts";

const { test, timedTest } = harness(import.meta.url);
const integration = skipReason === undefined ? timedTest : (name: string, _timeout: number, fn: () => Promise<void>) => test.skip(name, fn);
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;
const codec: Codec = createCodec();

/** One column per kind: name, DDL type, the value written, the pg_typeof expected. */
const COLUMNS: readonly [string, string, unknown, string][] = [
  ["s", "text", "héllo \u{1F600}", "text"],
  ["v", "varchar(3)", "ab ", "character varying"],
  ["u", "uuid", "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11", "uuid"],
  ["d8", "float8", -0, "double precision"],
  ["nan", "float8", Number.NaN, "double precision"],
  ["inf", "float8", -Infinity, "double precision"],
  ["tiny", "float8", 5e-324, "double precision"],
  ["f4", "float4", Math.fround(0.1), "real"],
  ["i2", "int2", -32768, "smallint"],
  ["i4", "int4", 2 ** 31 - 1, "integer"],
  ["i8", "int8", -(2n ** 63n), "bigint"],
  ["n", "numeric", new UnknownTag("$numberDecimal", "1.000"), "numeric"],
  ["np", "numeric(10,2)", new UnknownTag("$numberDecimal", "-12345678.90"), "numeric"],
  ["nn", "numeric(10,2)", new UnknownTag("$numberDecimal", "NaN"), "numeric"],
  ["b", "boolean", false, "boolean"],
  ["by", "bytea", new Uint8Array([0, 1, 254, 255]), "bytea"],
  ["tz", "timestamptz(3)", new Date("2024-02-29T23:59:59.999Z"), "timestamp with time zone"],
  ["tzbc", "timestamptz", new Date("-004713-11-24T00:00:00.000Z"), "timestamp with time zone"],
  ["tzbig", "timestamptz", new Date(8.64e15), "timestamp with time zone"],
  ["pd", "date", codec.decode({ $plaindate: "-000001-02-03" }), "date"],
  ["pdt", "timestamp", codec.decode({ $plaindatetime: "+012345-06-07T08:09:10.123456" }), "timestamp without time zone"],
  ["pt", "time", codec.decode({ $plaintime: "23:59:59.999999" }), "time without time zone"],
  ["at", "text[]", ["a", null, 'q"u\\o,te', "NULL", ""], "text[]"],
  ["ai", "int4[]", [], "integer[]"],
  ["an", "numeric[]", [new UnknownTag("$numberDecimal", "0.10"), null], "numeric[]"],
  ["ab", "bytea[]", [new Uint8Array([7]), null], "bytea[]"],
  ["atz", "timestamptz[]", [new Date("1999-12-31T23:59:59.001Z")], "timestamp with time zone[]"],
  ["j", "jsonb", { $x: [1, 0.1, 1e21, "s", null, true], nested: { ref: new Rel({ collection: "orders", id: "1" }) } }, "jsonb"],
  ["jn", "jsonb", null, "jsonb"],
];

/** The kind of a column from the catalog, as the provider reads it. */
async function kindsOf(schema: string, table: string): Promise<Map<string, ColumnKind>> {
  const { rows } = await pool().query(
    `SELECT a.attname, a.atttypid, a.atttypmod, coalesce(c.collisdeterministic, true) AS det
       FROM pg_attribute a LEFT JOIN pg_collation c ON c.oid = a.attcollation
      WHERE a.attrelid = (quote_ident($1) || '.' || quote_ident($2))::regclass AND a.attnum > 0 AND NOT a.attisdropped`,
    [schema, table],
  );
  const kinds = new Map<string, ColumnKind>();
  for (const row of rows as { attname: string; atttypid: number; atttypmod: number; det: boolean }[]) {
    const kind = columnKind(row.atttypid, row.atttypmod, row.det);
    assert.ok(isSupported(kind), `${row.attname}: ${JSON.stringify(kind)}`);
    kinds.set(row.attname, kind);
  }
  return kinds;
}

integration(`every column kind round-trips through encodeValue and decodeValue${suffix}`, 60_000, async () => {
  const on = pool();
  try {
    const schema = await freshSchema(on);
    await on.query(`CREATE TABLE ${qualified(schema, "kinds")} (${COLUMNS.map(([name, type]) => `${quoteIdentifier(name)} ${type}`).join(", ")})`);
    const kinds = await kindsOf(schema, "kinds");
    const params = new Params();
    const placeholders = COLUMNS.map(([name, , value]) => {
      const kind = kinds.get(name) as ColumnKind;
      return params.add(encodeValue(value, kind, [name], codec).text, kind.cast);
    });
    const client = await on.connect();
    try {
      await client.query(`BEGIN; ${SESSION_SETTINGS}`);
      await run(client, { text: `INSERT INTO ${qualified(schema, "kinds")} VALUES (${placeholders.join(", ")})`, values: params.values });
      const typeofs = COLUMNS.map(([name]) => `pg_typeof(${quoteIdentifier(name)})::text`).join(", ");
      const types = await run(client, { text: `SELECT ${typeofs} FROM ${qualified(schema, "kinds")}`, values: [] });
      assert.deepEqual(types.rows[0], COLUMNS.map(([, , , type]) => type));
      const read = await run(client, { text: `SELECT * FROM ${qualified(schema, "kinds")}`, values: [] });
      await client.query("COMMIT");
      const resource = decodeRow(read.fields, read.rows[0] as (string | null)[], codec);
      for (const [name, , value] of COLUMNS) {
        const got = resource[name];
        if (value instanceof Rel || (typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array) && !(value instanceof Date))) {
          // Temporal, decimals, references: through their ECSON form, canonical (jsonb orders members its own way).
          assert.equal(codec.stringify(got, { canonical: true }), codec.stringify(value, { canonical: true }), name);
        } else assert.deepEqual(got, value, name);
      }
      assert.ok(Object.is(resource.d8, -0));
    } finally {
      client.release();
    }
  } finally {
    await cleanup(on);
  }
});

integration(`float4 values Math.fround keeps read back as the same doubles${suffix}`, 60_000, async () => {
  const on = pool();
  try {
    const schema = await freshSchema(on);
    await on.query(`CREATE TABLE ${qualified(schema, "f")} (i int4, f float4)`);
    const kind = columnKind(700, -1, true) as ColumnKind;
    // Deterministic pseudo-random float4 values over the whole exponent range, plus the edges.
    const values: number[] = [Math.fround(3.4028234663852886e38), Math.fround(1.401298464324817e-45), Math.fround(1.1754943508222875e-38), Math.fround(16777217), -0, Number.NaN];
    let seed = 12345;
    const buffer = new DataView(new ArrayBuffer(4));
    while (values.length < 2000) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      buffer.setUint32(0, seed ^ (seed << 7));
      const value = buffer.getFloat32(0);
      if (Number.isFinite(value)) values.push(value);
    }
    const params = new Params();
    const rows = values.map((value, i) => `(${params.add(String(i), "int4")}, ${params.add(encodeValue(value, kind, ["f"], codec).text, kind.cast)})`);
    const client = await on.connect();
    try {
      await client.query(`BEGIN; ${SESSION_SETTINGS}`);
      await run(client, { text: `INSERT INTO ${qualified(schema, "f")} VALUES ${rows.join(", ")}`, values: params.values });
      const read = await run(client, { text: `SELECT i, f FROM ${qualified(schema, "f")} ORDER BY i`, values: [] });
      await client.query("COMMIT");
      read.rows.forEach((row, i) => assert.ok(Object.is(decodeRow(read.fields, row, codec).f, values[i]), `${values[i]} read as ${row[1]}`));
    } finally {
      client.release();
    }
  } finally {
    await cleanup(on);
  }
});
