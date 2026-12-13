// D242: own schema through transactional DDL. Unit tests of the pure hooks (the dbType vocabulary, compatibility,
// inference, conversion, the dry run), then schema writes through a Server with `schema()` and `metadata()` over
// PostgreSQL (CRUD_POSTGRES_URL), the provider being its own system storage: the `@schema` Resource and the table's
// columns change in one transaction, or neither does.
import { assert, harness } from "../../../test-support/harness.ts";
import { createCrudServer, CrudError, ID_KEY, type CrudServer, type ExecCtx, type OperationRequest, type OperationResult, type PrimitiveRequest, type Resource, type ResultMeta } from "@crud-api/core";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";
import { createCodec, UnknownTag, type Codec } from "@ecson/core";
import pg from "pg";
import { createPostgresProvider, type PostgresProvider, type PostgresProviderOptions } from "../src/index.ts";
import { acceptsDbType, convertValue, inferDbType, planSchema } from "../src/schema.ts";
import { dbTypeText, parseDbType } from "../src/types.ts";
import { cleanup, freshSchema, pool, skipReason } from "./support.ts";

const { test, timedTest } = harness(import.meta.url);
const integration = skipReason === undefined ? timedTest : (name: string, _timeout: number, fn: () => Promise<void>) => test.skip(name, fn);
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;
const codec: Codec = createCodec();
const NOW = Date.UTC(2026, 11, 10, 12);
const ctx = (): ExecCtx => ({ warn: () => {}, codec });

function refused(code: string, rule?: string, data?: Record<string, unknown>): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof CrudError, String(error));
    assert.equal(error.code, code, error.message);
    if (rule !== undefined) assert.equal(error.rule, rule, error.message);
    if (data !== undefined) assert.deepEqual(error.data, data);
    return true;
  };
}

const applySchema = (collection: string, schema: Record<string, unknown>): Extract<PrimitiveRequest, { kind: "applySchema" }> => ({ kind: "applySchema", collection, key: ID_KEY, schema });

// ---------------------------------------------------------------------------------------------------------------
// Pure hooks (no server).

test("dbType vocabulary: PostgreSQL names as written in DDL, case-insensitive, one canonical spelling", () => {
  const canonical = (dbType: string): string | undefined => {
    const kind = parseDbType(dbType);
    return kind === undefined ? undefined : dbTypeText(kind);
  };
  const pairs: [string, string][] = [
    ["text", "text"], ["TEXT", "text"], ["varchar", "varchar"], ["varchar(40)", "varchar(40)"], ["VarChar ( 40 )", "varchar(40)"], ["uuid", "uuid"],
    ["float8", "float8"], ["double  precision", "float8"], ["float4", "float4"], ["real", "float4"], ["int2", "int2"], ["smallint", "int2"],
    ["int4", "int4"], ["integer", "int4"], ["int8", "int8"], ["bigint", "int8"], ["numeric", "numeric"], ["numeric(10)", "numeric(10,0)"],
    ["numeric(10, 2)", "numeric(10,2)"], ["numeric(3,-2)", "numeric(3,-2)"], ["boolean", "boolean"], ["bool", "boolean"], ["bytea", "bytea"],
    ["timestamptz", "timestamptz"], ["timestamptz(6)", "timestamptz"], ["timestamptz(3)", "timestamptz(3)"], ["date", "date"],
    ["timestamp", "timestamp"], ["timestamp(0)", "timestamp(0)"], ["time(3)", "time(3)"], ["jsonb", "jsonb"], ["text[]", "text[]"],
    ["int4 []", "int4[]"], ["timestamptz(3)[]", "timestamptz(3)[]"], ["numeric(5,1)[]", "numeric(5,1)[]"],
  ];
  for (const [dbType, expected] of pairs) assert.equal(canonical(dbType), expected, dbType);
  for (const dbType of ["", "json", "jsonb[]", "char(3)", "citext", "interval", "timetz", "money", "text[][]", "varchar(0)", "varchar(10485761)", "numeric(0)", "numeric(1001)", "numeric(5,1001)", "timestamptz(2)", "timestamp(7)", "time(-1)", "int4(2)", "text(3)", "string", "decimal", "public.text", "text; drop table x"]) {
    assert.equal(parseDbType(dbType), undefined, dbType);
  }
  assert.equal(parseDbType("int8")?.model, "bigint");
  assert.equal(parseDbType("timestamptz(3)")?.model, "date");
});

test("acceptsDbType (SCHEMA_DB_TYPE_CLIENT): the column holds the values the Field describes; null types fine (D231)", () => {
  // Without estype: the plain JSON form of what the column holds must be of every JSON type of `type`.
  assert.equal(acceptsDbType("text", { type: ["string", "null"] }), true);
  assert.equal(acceptsDbType("varchar(3)", { type: "string" }), true);
  assert.equal(acceptsDbType("int8", { type: "string" }), false); // would read back as a number
  assert.equal(acceptsDbType("int8", { type: "integer" }), true);
  assert.equal(acceptsDbType("numeric(10,2)", { type: "string" }), true);
  assert.equal(acceptsDbType("numeric", { type: "number" }), false);
  assert.equal(acceptsDbType("int4", { type: "number" }), true);
  assert.equal(acceptsDbType("float8", { type: "string" }), false);
  assert.equal(acceptsDbType("text", { type: ["string", "number"] }), false);
  assert.equal(acceptsDbType("timestamptz(3)", { type: "string", format: "date-time" }), true);
  assert.equal(acceptsDbType("boolean", { type: "boolean" }), true);
  assert.equal(acceptsDbType("bytea", { type: "string" }), true); // base64 text converts
  assert.equal(acceptsDbType("int8", {}), true); // untyped: convertValue converts
  assert.equal(acceptsDbType("jsonb", { type: ["string", "number", "object"] }), true); // jsonb holds every value
  assert.equal(acceptsDbType("jsonb", { type: "integer", estype: "bigint" }), true);
  // With estype: the converted host value's model type.
  assert.equal(acceptsDbType("timestamptz(3)", { type: "string", estype: "date" }), true);
  assert.equal(acceptsDbType("text", { type: "string", estype: "date" }), false);
  assert.equal(acceptsDbType("int8", { type: "integer", estype: "bigint" }), true);
  assert.equal(acceptsDbType("float8", { type: "integer", estype: "bigint" }), false);
  assert.equal(acceptsDbType("numeric", { type: "string", estype: "numberDecimal" }), true);
  assert.equal(acceptsDbType("date", { type: "string", estype: "plaindate" }), true);
  assert.equal(acceptsDbType("timestamp", { type: "string", estype: "plaindate" }), false);
  assert.equal(acceptsDbType("text", { type: "object", estype: "rel" }), false);
  assert.equal(acceptsDbType("text", { type: "string", estype: "instant" }), false);
  // Arrays: `type: "array"` and items the element type allows.
  assert.equal(acceptsDbType("text[]", { type: "array", items: { type: ["string", "null"] } }), true);
  assert.equal(acceptsDbType("int4[]", { type: "array", items: { type: "string" } }), false);
  assert.equal(acceptsDbType("text[]", { type: "string" }), false);
  assert.equal(acceptsDbType("timestamptz(3)[]", { type: "array", items: { type: "string", estype: "date" } }), true);
  assert.equal(acceptsDbType("text[]", { type: "array", estype: "set" }), false);
  // Outside the vocabulary.
  assert.equal(acceptsDbType("varchar", { type: "string" }), true);
  assert.equal(acceptsDbType("char(3)", { type: "string" }), false);
  assert.equal(acceptsDbType("string", { type: "string" }), false);
});

test("inferDbType (SCHEMA_DB_TYPE_INFER, D242)", () => {
  const table: [Record<string, unknown>, string | undefined][] = [
    [{ type: "string", estype: "date" }, "timestamptz(3)"],
    [{ type: "string", format: "date-time" }, "timestamptz(3)"],
    [{ type: "integer", estype: "bigint" }, "int8"],
    [{ type: "string", estype: "plaindate" }, "date"],
    [{ type: "string", estype: "plaindatetime" }, "timestamp"],
    [{ type: "string", estype: "plaintime" }, "time"],
    [{ type: "string", estype: "numberDecimal" }, "numeric"],
    [{ type: "string", estype: "bytes" }, "bytea"],
    [{ type: "number", estype: "number" }, "float8"],
    [{ type: "object", estype: "rel" }, "jsonb"],
    [{ type: "string", estype: "instant" }, undefined], // no column type: an explicit dbType (jsonb) is asked for
    [{ type: "array", estype: "set" }, undefined],
    [{ type: "string" }, "text"],
    [{ type: "string", format: "date" }, "text"],
    [{ type: ["string", "null"] }, "text"],
    [{ type: "number" }, "float8"],
    [{ type: "integer" }, "float8"], // every JavaScript number; int8 would read back as a bigint
    [{ type: ["integer", "number", "null"] }, "float8"],
    [{ type: "boolean" }, "boolean"],
    [{ type: "object" }, "jsonb"],
    [{}, "jsonb"],
    [{ type: "null" }, "jsonb"],
    [{ type: ["string", "number"] }, "jsonb"],
    [{ type: "array", items: { type: "string" } }, "text[]"],
    [{ type: "array", items: { type: ["integer", "null"] } }, "float8[]"],
    [{ type: "array", items: { type: "string", estype: "date" } }, "timestamptz(3)[]"],
    [{ type: "array", items: { type: "object" } }, "jsonb"],
    [{ type: "array", items: { type: "array", items: { type: "string" } } }, "jsonb"],
    [{ type: "array" }, "jsonb"],
  ];
  for (const [field, expected] of table) assert.equal(inferDbType(field), expected, JSON.stringify(field));
  // What is inferred is accepted.
  for (const [field, expected] of table) if (expected !== undefined) assert.equal(acceptsDbType(expected, field), true, JSON.stringify(field));
});

test("convertValue (SCHEMA_VALUE_NO_ESTYPE): JSON forms to the column's host values, checked against the column", () => {
  const invalid = refused("INVALID_INPUT", "SCHEMA_VALUE_NO_ESTYPE");
  assert.deepEqual(convertValue("timestamptz(3)", "2026-12-10T10:00:00.123-03:00"), new Date("2026-12-10T13:00:00.123Z"));
  assert.deepEqual(convertValue("timestamptz", 0), new Date(0));
  assert.throws(() => convertValue("timestamptz", "2026-02-31T00:00:00Z"), invalid);
  assert.throws(() => convertValue("timestamptz", "2026-12-10T10:00:00"), invalid); // no offset
  assert.equal(convertValue("int8", "-9223372036854775808"), -(2n ** 63n));
  assert.equal(convertValue("bigint", 12), 12n);
  assert.throws(() => convertValue("int8", "9223372036854775808"), invalid);
  assert.throws(() => convertValue("int8", 1.5), invalid);
  const decimal = convertValue("numeric(10,2)", "1.50");
  assert.ok(decimal instanceof UnknownTag && decimal.tag === "$numberDecimal" && decimal.value === "1.50");
  assert.throws(() => convertValue("numeric(10,2)", "1.5"), invalid); // PostgreSQL would read back 1.50
  assert.throws(() => convertValue("numeric", "1e3"), invalid);
  assert.throws(() => convertValue("numeric", 1.5), invalid);
  assert.deepEqual(convertValue("bytea", "AQID"), new Uint8Array([1, 2, 3]));
  assert.throws(() => convertValue("bytea", "AQI"), invalid);
  const bytes = new Uint8Array([9]);
  assert.equal(convertValue("bytea", bytes), bytes);
  assert.equal(String(convertValue("date", "2026-12-10")), "2026-12-10");
  assert.equal(String(convertValue("timestamp(3)", "2026-12-10T10:00:00.123")), "2026-12-10T10:00:00.123");
  assert.throws(() => convertValue("timestamp(0)", "2026-12-10T10:00:00.5"), invalid); // PostgreSQL would round it
  assert.equal(String(convertValue("time", "10:00:00")), "10:00:00");
  assert.throws(() => convertValue("date", "10/12/2026"), invalid);
  // Checked only, against what the column holds exactly.
  assert.equal(convertValue("text", "a"), "a");
  assert.throws(() => convertValue("text", 1), invalid);
  assert.throws(() => convertValue("text", "a\u0000"), invalid);
  assert.throws(() => convertValue("varchar(2)", "abc"), invalid);
  assert.equal(convertValue("int2", 7), 7);
  assert.throws(() => convertValue("int2", 40_000), invalid);
  assert.throws(() => convertValue("int4", 1.5), invalid);
  assert.ok(Object.is(convertValue("float8", -0), -0));
  assert.throws(() => convertValue("float4", 0.1), invalid);
  assert.equal(convertValue("boolean", true), true);
  assert.throws(() => convertValue("uuid", "0195F1C8-7F5E-7CC4-9A3E-3B1A2C4D5E6F"), invalid); // only the lowercase form reads back
  assert.deepEqual(convertValue("jsonb", { a: [1, "x", null] }), { a: [1, "x", null] });
  assert.throws(() => convertValue("jsonb", { a: -0 }), invalid);
  // Arrays, element by element; null elements stay.
  assert.deepEqual(convertValue("int8[]", ["1", 2, null]), [1n, 2n, null]);
  assert.deepEqual(convertValue("timestamptz(3)[]", [0]), [new Date(0)]);
  assert.throws(() => convertValue("text[]", "a"), invalid);
  // D231: null stays null in every column.
  assert.equal(convertValue("int8", null), null);
  assert.equal(convertValue("text[]", null), null);
  assert.throws(() => convertValue("char(3)", "abc"), invalid);
});

test("applySchema dry run: dbTypes accepted or SCHEMA_INCOMPATIBLE; nested dbTypes, estypes without a column and required names without a property refused", () => {
  const plan = planSchema(
    applySchema("a", {
      type: "object",
      properties: { _id: { type: "string", dbType: "text" }, name: { type: ["string", "null"], dbType: "TEXT" }, any: true, none: false, home: { type: "object", properties: { city: { type: "string", dbType: "jsonb" } } } },
      required: ["name"],
    }),
  );
  assert.deepEqual(plan.columns.map((c) => [c.name, c.dbType, c.notNull]), [["_id", "text", false], ["name", "text", true], ["any", "jsonb", false], ["home", "jsonb", false]]);
  assert.throws(() => planSchema(applySchema("a", { properties: { n: { type: "string", dbType: "int8" } } })), refused("SCHEMA_INCOMPATIBLE", "SCHEMA_DB_TYPE_CLIENT", { field: "n", dbType: "int8" }));
  assert.throws(() => planSchema(applySchema("a", { properties: { n: { dbType: "char(3)" } } })), refused("SCHEMA_INCOMPATIBLE", "SCHEMA_DB_TYPE_CLIENT", { field: "n", dbType: "char(3)" }));
  assert.throws(() => planSchema(applySchema("a", { properties: { home: { type: "object", properties: { city: { type: "string", dbType: "text" } } } } })), refused("SCHEMA_INCOMPATIBLE", "SCHEMA_DB_TYPE_CLIENT", { dbType: "text" }));
  assert.throws(() => planSchema(applySchema("a", { properties: { tags: { type: "array", items: { type: "string", dbType: "text" } } } })), refused("SCHEMA_INCOMPATIBLE", "SCHEMA_DB_TYPE_CLIENT"));
  assert.throws(() => planSchema(applySchema("a", { $defs: { x: { dbType: "int4" } }, properties: {} })), refused("SCHEMA_INCOMPATIBLE", "SCHEMA_DB_TYPE_CLIENT"));
  planSchema(applySchema("a", { properties: { e: { enum: [{ dbType: "int4" }] } } })); // data, not a keyword
  assert.throws(() => planSchema(applySchema("a", { properties: { at: { type: "string", estype: "instant" } } })), refused("SCHEMA_INCOMPATIBLE", "SCHEMA_DB_TYPE_INFER", { field: "at" }));
  assert.equal(planSchema(applySchema("a", { properties: { at: { type: "string", estype: "instant", dbType: "jsonb" } } })).columns[0]?.dbType, "jsonb");
  assert.throws(() => planSchema(applySchema("a", { properties: {}, required: ["ghost"] })), refused("SCHEMA_INCOMPATIBLE", "SCHEMA_SOURCE_INCOMPATIBLE", { field: "ghost" }));
  assert.throws(() => planSchema(applySchema("a", { properties: { ["n".repeat(64)]: { type: "string" } } })), refused("UNSUPPORTED", "REPR_NATIVE_STORAGE"));
  assert.deepEqual(planSchema(applySchema("a", { type: "object" })).columns, []);
  // D265: more columns than a table holds is a change the Data source cannot apply, before any DDL.
  const many = Object.fromEntries(Array.from({ length: 1601 }, (_, i) => [`c${i}`, { type: "integer", dbType: "int2" }]));
  assert.throws(() => planSchema(applySchema("a", { properties: many })), refused("SCHEMA_INCOMPATIBLE", "SCHEMA_SOURCE_INCOMPATIBLE", { limit: 1600 }));
});

// ---------------------------------------------------------------------------------------------------------------
// Through a Server (schema() and metadata()), the provider as its own system storage.

interface Rig {
  readonly provider: PostgresProvider;
  readonly server: CrudServer;
  readonly schema: string;
  readonly sql: (text: string, values?: unknown[]) => Promise<pg.QueryResult>;
  readonly exec: (request: OperationRequest) => Promise<OperationResult>;
  /** The table's columns as `name type [NOT NULL]`, `_meta` left out. */
  readonly columns: (table: string) => Promise<string[]>;
}

async function rig(options: Partial<PostgresProviderOptions> = {}, ddl = ""): Promise<Rig> {
  const on = pool();
  const name = await freshSchema(on);
  const sql = (text: string, values?: unknown[]) => on.query(text.replaceAll("$schema", `"${name}"`), values);
  const provider = await createPostgresProvider({ pool: on, schema: name, views: false, ...options });
  if (ddl !== "") await sql(ddl); // after the provider's setup, which creates the crud_meta types (D235)
  const server = createCrudServer({ provider, codec, extensions: [schema(), metadata()], clock: () => NOW });
  return {
    provider,
    server,
    schema: name,
    sql,
    exec: (request) => server.execute(request),
    columns: async (table) => {
      const { rows } = await on.query(
        `SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped AND a.attname <> '_meta' ORDER BY a.attnum`,
        [name, table],
      );
      return rows.map((row: { attname: string; type: string; attnotnull: boolean }) => `${row.attname} ${row.type}${row.attnotnull ? " NOT NULL" : ""}`);
    },
  };
}

function one(result: OperationResult): Resource {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code} ${result.error.rule}: ${result.error.message}`);
  const resources = result.resources;
  return (Array.isArray(resources) ? resources[0] : resources) as Resource;
}

function failed(result: OperationResult, code: string, rule?: string): CrudError {
  if (result.ok) throw new assert.AssertionError({ message: `expected ${code}${rule !== undefined ? ` (${rule})` : ""}, got success` });
  assert.equal(result.error.code, code, `${result.error.rule}: ${result.error.message}`);
  if (rule !== undefined) assert.equal(result.error.rule, rule, result.error.message);
  return result.error;
}

const warnings = (meta: ResultMeta) => meta.warnings.map(({ message: _, ...rest }) => rest);
const version = (resource: Resource): unknown => (resource._meta as { version?: unknown } | undefined)?.version;

const SENT = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    _id: { type: "string" },
    name: { type: ["string", "null"], dbType: "TEXT" },
    age: { type: "integer" },
    born: { type: "string", format: "date-time" },
    big: { type: "integer", estype: "bigint" },
    tags: { type: "array", items: { type: "string" } },
    home: { type: "object", properties: { city: { type: "string" } } },
    note: { type: "string" },
  },
  required: ["name"],
};

const INFERRED = {
  ...SENT,
  properties: {
    _id: { type: "string", dbType: "text" },
    name: { type: ["string", "null"], dbType: "TEXT" }, // stored as sent (SCHEMA_DERIVE_EXPLICIT)
    age: { type: "integer", dbType: "float8" },
    born: { type: "string", format: "date-time", dbType: "timestamptz(3)" },
    big: { type: "integer", estype: "bigint", dbType: "int8" },
    tags: { type: "array", items: { type: "string" }, dbType: "text[]" },
    home: { type: "object", properties: { city: { type: "string" } }, dbType: "jsonb" },
    note: { type: "string", dbType: "text" },
  },
};

const withProperties = (properties: Record<string, unknown>, required: string[] = ["name"]): Record<string, unknown> => ({ ...SENT, properties: { ...SENT.properties, ...properties }, required });
const without = (...fields: string[]): Record<string, unknown> => {
  const properties = Object.fromEntries(Object.entries(SENT.properties as Record<string, unknown>).filter(([name]) => !fields.includes(name)));
  return { ...SENT, properties };
};
const replaceSchema = (s: Rig, id: string, schemaValue: Record<string, unknown>) => s.exec({ operation: "replaceById", collection: "@schema", id, resource: { schema: schemaValue } });

integration(`a schema write adds the columns, stores the inferred dbTypes and forces strict; writes then convert and store natively${suffix}`, 30_000, async () => {
  try {
    const s = await rig();
    await s.provider.createCollection("accounts", {});
    const created = await s.exec({ operation: "create", collection: "@schema", resources: { _id: "accounts", validation: "lenient", schema: SENT } });
    const resource = one(created);
    assert.deepEqual(resource.schema, INFERRED);
    assert.equal(resource.validation, "strict"); // SCHEMA_FORCED_STRICT
    assert.ok(created.ok);
    assert.deepEqual(warnings(created.meta), [{ code: "VALIDATION_FORCED", id: "accounts" }]);
    assert.deepEqual(await s.columns("accounts"), [
      "_id text NOT NULL", "name text NOT NULL", "age double precision", "born timestamp(3) with time zone", "big bigint", "tags text[]", "home jsonb", "note text",
    ]);
    const got = one(await s.exec({ operation: "get", collection: "@schema", id: "accounts" }));
    assert.deepEqual(got, resource);
    assert.equal(version(got), 1);
    // `null` types are accepted with a typed column (D231): a null name would be refused by NOT NULL only.
    assert.equal(await s.provider.schema?.ownSchema("accounts", {}), true);
    assert.equal(await s.provider.schema?.ownSchema("@schema", {}), false);
    assert.equal(await s.provider.schema?.ownSchema("not-yet", {}), true); // asked before SCHEMA_COLLECTION_CREATE

    // Plain JSON values converted to the columns' host values (SCHEMA_VALUE_NO_ESTYPE, ESType for big).
    one(await s.exec({ operation: "create", collection: "accounts", resources: { _id: "a1", name: "Ana", age: 7, born: "2000-01-02T03:04:05.006-03:00", big: 12, tags: ["x"], home: { city: "Rio" } }, meta: { input: "json" } }));
    const raw = await s.sql(`SELECT born::text, big::text, age::text, tags::text, home::text FROM $schema.accounts WHERE _id = 'a1'`);
    assert.deepEqual(raw.rows, [{ born: "2000-01-02 06:04:05.006+00", big: "12", age: "7", tags: "{x}", home: '{"city": "Rio"}' }]);
    const a1 = one(await s.exec({ operation: "get", collection: "accounts", id: "a1" }));
    assert.deepEqual(a1.born, new Date("2000-01-02T06:04:05.006Z"));
    assert.equal(a1.big, 12n);
    assert.equal(a1.note, null); // D231
    // A value the dbType cannot convert fails validation (strict).
    failed(await s.exec({ operation: "create", collection: "accounts", resources: { _id: "a2", name: "Bo", born: "yesterday" }, meta: { input: "json" } }), "INVALID_INPUT", "SCHEMA_STRICT");
    // A Field the schema allows but no column holds fails UNSUPPORTED in the provider (D232).
    const extra = failed(await s.exec({ operation: "create", collection: "accounts", resources: { _id: "a3", name: "Cy", extra: 1 } }), "UNSUPPORTED", "REPR_NATIVE_STORAGE");
    assert.deepEqual(extra.data, { field: "extra" });

    // A later schema adds a column: the next write of that Field succeeds.
    one(await replaceSchema(s, "accounts", withProperties({ extra: { type: "integer", dbType: "int4" } })));
    one(await s.exec({ operation: "create", collection: "accounts", resources: { _id: "a3", name: "Cy", extra: 1 } }));
    assert.equal(one(await s.exec({ operation: "get", collection: "accounts", id: "a3" })).extra, 1);
  } finally {
    await cleanup(pool());
  }
});

integration(`type changes: a filled float8 to int4 fails SCHEMA_INCOMPATIBLE changing nothing; int2 to int4 widens; an empty column takes any type${suffix}`, 30_000, async () => {
  try {
    const s = await rig({}, `CREATE TABLE $schema.counts (_id text PRIMARY KEY, n int2, v varchar(3), empty float8)`);
    await s.provider.createCollection("accounts", {});
    const first = one(await s.exec({ operation: "create", collection: "@schema", resources: { _id: "accounts", schema: SENT } }));
    one(await s.exec({ operation: "create", collection: "accounts", resources: [{ _id: "a2", name: "Bo", age: 3 }, { _id: "a1", name: "Ana", age: 7 }] }));
    const error = failed(await replaceSchema(s, "accounts", withProperties({ age: { type: "integer", dbType: "int4" } })), "SCHEMA_INCOMPATIBLE", "SCHEMA_SOURCE_INCOMPATIBLE");
    assert.deepEqual(error.data, { field: "age", dbType: "int4", id: "a1" }); // the first by Resource ID
    assert.ok((await s.columns("accounts")).includes("age double precision"));
    assert.deepEqual(one(await s.exec({ operation: "get", collection: "@schema", id: "accounts" })), first);
    assert.equal(version(first), 1);

    await s.sql(`INSERT INTO $schema.counts VALUES ('c1', 5, 'abc', NULL)`);
    one(await s.exec({ operation: "create", collection: "@schema", resources: { _id: "counts", schema: { type: "object", properties: { _id: { type: "string" }, n: { type: "integer", dbType: "int2" }, v: { type: "string", dbType: "varchar(3)" }, empty: { type: "number" } } } } }));
    assert.deepEqual(await s.columns("counts"), ["_id text NOT NULL", "n smallint", "v character varying(3)", "empty double precision"]);
    // Exact widenings keep the values; the empty column becomes text.
    one(await replaceSchema(s, "counts", { type: "object", properties: { _id: { type: "string" }, n: { type: "integer", dbType: "integer" }, v: { type: "string", dbType: "text" }, empty: { type: "string" } } }));
    assert.deepEqual(await s.columns("counts"), ["_id text NOT NULL", "n integer", "v text", "empty text"]);
    const c1 = one(await s.exec({ operation: "get", collection: "counts", id: "c1" }));
    assert.deepEqual(c1, { _id: "c1", n: 5, v: "abc", empty: null });
    // Narrowing a filled column back is refused: int4 to int2 is no widening.
    const back = failed(await replaceSchema(s, "counts", { type: "object", properties: { _id: { type: "string" }, n: { type: "integer", dbType: "int2" }, v: { type: "string" }, empty: { type: "string" } } }), "SCHEMA_INCOMPATIBLE", "SCHEMA_SOURCE_INCOMPATIBLE");
    assert.deepEqual(back.data, { field: "n", dbType: "int2", id: "c1" });
    // A key column's type never changes.
    const key = failed(await replaceSchema(s, "counts", { type: "object", properties: { _id: { type: "string", dbType: "varchar(9)" }, n: { type: "integer", dbType: "int4" } } }), "SCHEMA_INCOMPATIBLE", "SCHEMA_SOURCE_INCOMPATIBLE");
    assert.deepEqual(key.data, { field: "_id", dbType: "varchar(9)" });
    assert.deepEqual(await s.columns("counts"), ["_id text NOT NULL", "n integer", "v text", "empty text"]);
  } finally {
    await cleanup(pool());
  }
});

integration(`removing a property drops its column, empty or filled (S108 ruling); required sets NOT NULL${suffix}`, 30_000, async () => {
  try {
    const s = await rig();
    await s.provider.createCollection("accounts", {});
    one(await s.exec({ operation: "create", collection: "@schema", resources: { _id: "accounts", schema: SENT } }));
    one(await s.exec({ operation: "create", collection: "accounts", resources: [{ _id: "a1", name: "Ana", tags: ["x"], age: 1 }, { _id: "a2", name: "Bo" }] }));
    // S108 (author ruling): a filled column is dropped with its values, as ALTER TABLE ... DROP COLUMN does.
    const filled = one(await replaceSchema(s, "accounts", without("tags")));
    assert.equal(version(filled), 2);
    assert.ok(!(await s.columns("accounts")).some((column) => column.startsWith("tags ")));
    assert.ok(!("tags" in one(await s.exec({ operation: "get", collection: "accounts", id: "a1" }))));
    const dropped = one(await replaceSchema(s, "accounts", without("tags", "note")));
    assert.equal(version(dropped), 3);
    assert.ok(!(await s.columns("accounts")).some((column) => column.startsWith("note ")));

    // required: a2 has no age, so NOT NULL cannot be set; once it has one, it is.
    const required = { ...without("tags", "note"), required: ["name", "age"] };
    const missing = failed(await replaceSchema(s, "accounts", required), "SCHEMA_INCOMPATIBLE", "SCHEMA_SOURCE_INCOMPATIBLE");
    assert.deepEqual(missing.data, { field: "age", dbType: "float8", id: "a2" });
    // A patch would validate the nulls a2 reads back with (D231) against types without "null": replaced instead.
    one(await s.exec({ operation: "replaceById", collection: "accounts", id: "a2", resource: { name: "Bo", age: 2 } }));
    one(await replaceSchema(s, "accounts", required));
    assert.ok((await s.columns("accounts")).includes("age double precision NOT NULL"));
    // The Schema extension refuses first; the table refuses a write that bypasses it (D232: INVALID_INPUT with the ID).
    failed(await s.exec({ operation: "create", collection: "accounts", resources: { _id: "a3", name: "Cy" } }), "INVALID_INPUT", "SCHEMA_STRICT");
    const insert: PrimitiveRequest = { kind: "insert", collection: "accounts", key: ID_KEY, resources: [{ _id: "a3", name: "Cy" }] };
    await s.provider.collection("accounts", {});
    await assert.rejects(s.provider.execute(s.provider.prepare(insert, ctx()), ctx()), refused("INVALID_INPUT", undefined, { id: "a3" }));
    // Not required any more: DROP NOT NULL.
    one(await replaceSchema(s, "accounts", without("tags", "note")));
    assert.ok((await s.columns("accounts")).includes("age double precision"));
  } finally {
    await cleanup(pool());
  }
});

integration(`a failure of the @schema write after the DDL rolls the DDL back; applySchema outside a transaction is UNSUPPORTED${suffix}`, 30_000, async () => {
  try {
    let armed = false;
    const s = await rig({
      failWrites: (request) => (armed && request.collection === "@schema" ? new CrudError("UNSUPPORTED", "the @schema write fails on purpose") : undefined),
    });
    await s.provider.createCollection("accounts", {});
    const first = one(await s.exec({ operation: "create", collection: "@schema", resources: { _id: "accounts", schema: SENT } }));
    const before = await s.columns("accounts");
    armed = true;
    failed(await replaceSchema(s, "accounts", withProperties({ added: { type: "boolean" }, age: { type: "string" } }, [])), "UNSUPPORTED");
    armed = false;
    assert.deepEqual(await s.columns("accounts"), before);
    assert.deepEqual(one(await s.exec({ operation: "get", collection: "@schema", id: "accounts" })), first);

    // SCHEMA_SOURCE_APPLY (D148): the provider changes a table's schema only inside a transaction.
    const prepared = s.provider.prepare(applySchema("accounts", { properties: { _id: { type: "string" } } }), ctx());
    await assert.rejects(s.provider.execute(prepared, ctx()), refused("UNSUPPORTED", "SCHEMA_SOURCE_APPLY"));
    assert.deepEqual(await s.columns("accounts"), before);
  } finally {
    await cleanup(pool());
  }
});

integration(`D265: an applySchema past the 1600 column numbers of a table, dropped columns included, is SCHEMA_INCOMPATIBLE before any DDL${suffix}`, 120_000, async () => {
  try {
    const columns = Array.from({ length: 1595 }, (_, i) => `c${i}`);
    const s = await rig({}, `CREATE TABLE $schema.wide (_id text PRIMARY KEY, ${columns.map((c) => `${c} int2`).join(", ")}); ALTER TABLE $schema.wide ${columns.slice(0, 5).map((c) => `DROP COLUMN ${c}`).join(", ")}`);
    await s.provider.collection("wide", {});
    // Column numbers 1 to 1596 are taken (5 of them by dropped columns): 4 more fit, 5 do not.
    const schemaWith = (extra: number) => ({
      properties: Object.fromEntries([["_id", { type: "string", dbType: "text" }], ...columns.slice(5).map((c) => [c, { type: "integer", dbType: "int2" }]), ...Array.from({ length: extra }, (_, i) => [`n${i}`, { type: "integer", dbType: "int2" }])]),
    });
    const apply = (extra: number) =>
      s.provider.transaction!(async (tx) => {
        const c = ctx();
        await tx.execute(tx.prepare(applySchema("wide", schemaWith(extra)), c), c);
      }, {});
    const before = await s.columns("wide");
    await assert.rejects(apply(5), refused("SCHEMA_INCOMPATIBLE", "SCHEMA_SOURCE_INCOMPATIBLE", { limit: 1600 }));
    assert.deepEqual(await s.columns("wide"), before);
    await apply(4);
    assert.equal((await s.columns("wide")).length, before.length + 4);
  } finally {
    await cleanup(pool());
  }
});

integration(`a concurrent insert waits for the table lock, then meets the new column${suffix}`, 30_000, async () => {
  try {
    const s = await rig();
    await s.provider.createCollection("accounts", {});
    const transaction = s.provider.transaction as NonNullable<PostgresProvider["transaction"]>;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    const change = transaction(async (tx) => {
      const c = ctx();
      await tx.execute(tx.prepare(applySchema("accounts", { properties: { _id: { type: "string" }, note: { type: "string", dbType: "text" } }, required: ["note"] }), c), c);
      locked();
      await gate;
    }, {});
    await holding;
    // Prepared against the catalog as committed, without the column.
    assert.notEqual(await s.provider.collection("accounts", {}), null);
    const c = ctx();
    const prepared = s.provider.prepare({ kind: "insert", collection: "accounts", key: ID_KEY, resources: [{ _id: "c1" }] }, c);
    let settled = false;
    const insert = s.provider.execute(prepared, c).finally(() => (settled = true));
    insert.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(settled, false); // waiting for ACCESS EXCLUSIVE
    release();
    await change;
    // D229: the table changed since prepare, so nothing was written (INTERNAL, as D197).
    await assert.rejects(insert, (error: unknown) => error instanceof Error && !(error instanceof CrudError) && /changed since/.test(error.message));
    assert.deepEqual((await s.sql(`SELECT count(*)::int AS n FROM $schema.accounts`)).rows, [{ n: 0 }]);
    // Prepared again, the write meets the new NOT NULL column.
    await s.provider.collection("accounts", {});
    await assert.rejects(s.provider.execute(s.provider.prepare({ kind: "insert", collection: "accounts", key: ID_KEY, resources: [{ _id: "c1" }] }, ctx()), ctx()), refused("INVALID_INPUT", undefined, { id: "c1" }));
    await s.provider.execute(s.provider.prepare({ kind: "insert", collection: "accounts", key: ID_KEY, resources: [{ _id: "c1", note: "x" }] }, ctx()), ctx());
    assert.deepEqual((await s.sql(`SELECT _id, note FROM $schema.accounts`)).rows, [{ _id: "c1", note: "x" }]);
  } finally {
    await cleanup(pool());
  }
});

integration(`a column is dropped even with a value committed after the transaction's snapshot (S108 ruling); NOT NULL still checks the latest rows${suffix}`, 30_000, async () => {
  try {
    const s = await rig({}, `CREATE TABLE $schema.late (_id text PRIMARY KEY, extra text, gone text)`);
    const transaction = s.provider.transaction as NonNullable<PostgresProvider["transaction"]>;
    await s.provider.collection("late", {});
    await transaction(async (tx) => {
      const c = ctx();
      // The first statement takes the REPEATABLE READ snapshot.
      await tx.execute(tx.prepare({ kind: "findByIds", collection: "late", key: ID_KEY, ids: ["x"], projection: null }, c), c);
      await s.sql(`INSERT INTO $schema.late VALUES ('l1', 'value', NULL)`); // another session, committed
      // S108 (author ruling): `extra` is dropped with the value l1 holds in it.
      await tx.execute(tx.prepare(applySchema("late", { properties: { _id: { type: "string" }, gone: { type: "string" } } }), c), c);
      // NOT NULL: PostgreSQL validates it against the latest committed rows, so l1's NULL is seen.
      await assert.rejects(
        tx.execute(tx.prepare(applySchema("late", { properties: { _id: { type: "string" }, gone: { type: "string" } }, required: ["gone"] }), c), c),
        refused("SCHEMA_INCOMPATIBLE", "SCHEMA_SOURCE_INCOMPATIBLE", { field: "gone", dbType: "text" }),
      );
    }, {});
    assert.deepEqual((await s.sql(`SELECT _id FROM $schema.late`)).rows, [{ _id: "l1" }]);
    assert.deepEqual(await s.columns("late"), ["_id text NOT NULL", "gone text"]);
  } finally {
    await cleanup(pool());
  }
});

integration(`deleting the schema of a table is UNSUPPORTED (SCHEMA_SOURCE_DELETE); a missing table is NOT_FOUND unless implicitCollections${suffix}`, 30_000, async () => {
  try {
    const s = await rig();
    await s.provider.createCollection("accounts", {});
    failed(await s.exec({ operation: "deleteById", collection: "@schema", id: "accounts" }), "UNSUPPORTED", "SCHEMA_SOURCE_DELETE"); // the placeholder
    one(await s.exec({ operation: "create", collection: "@schema", resources: { _id: "accounts", schema: SENT } }));
    failed(await s.exec({ operation: "deleteById", collection: "@schema", id: "accounts" }), "UNSUPPORTED", "SCHEMA_SOURCE_DELETE");
    assert.equal(version(one(await s.exec({ operation: "get", collection: "@schema", id: "accounts" }))), 1);
    // SCHEMA_COLLECTION_CREATE: the extension creates a missing Collection only with implicitCollections (D145).
    failed(await s.exec({ operation: "create", collection: "@schema", resources: { _id: "fresh", schema: SENT } }), "NOT_FOUND", "SCHEMA_COLLECTION_MISSING");
    assert.equal(await s.provider.collection("fresh", {}), null);

    const implicit = await createPostgresProvider({ pool: pool(), schema: s.schema, views: false, implicitCollections: true });
    const server = createCrudServer({ provider: implicit, codec, extensions: [schema(), metadata()], clock: () => NOW });
    one(await server.execute({ operation: "create", collection: "@schema", resources: { _id: "fresh", schema: SENT } }));
    assert.deepEqual(await s.columns("fresh"), ["_id text NOT NULL", "name text NOT NULL", "age double precision", "born timestamp(3) with time zone", "big bigint", "tags text[]", "home jsonb", "note text"]);
    // A failing schema write creates nothing: the table and its columns roll back with it.
    failed(await server.execute({ operation: "create", collection: "@schema", resources: { _id: "other", schema: withProperties({ n: { type: "string", dbType: "int8" } }) } }), "SCHEMA_INCOMPATIBLE", "SCHEMA_DB_TYPE_CLIENT");
    failed(await server.execute({ operation: "create", collection: "@schema", resources: { _id: "other", schema: withProperties({ at: { type: "string", estype: "instant" } }) } }), "SCHEMA_INCOMPATIBLE", "SCHEMA_DB_TYPE_INFER");
    assert.equal(await implicit.collection("other", {}), null);
  } finally {
    await cleanup(pool());
  }
});

integration(`deriveSchema reads the catalog of a hand-made table; the derived schema applies as a no-op and takes its values${suffix}`, 30_000, async () => {
  try {
    const s = await rig(
      {},
      `CREATE TABLE $schema.people (_id uuid PRIMARY KEY, name varchar(40) NOT NULL, born timestamptz(3), score float8, n int4, big int8, price numeric(10,2),
         ok boolean, tags text[], doc jsonb, raw bytea, day date, code char(3), _meta $schema.crud_meta);
       CREATE TABLE $schema.pairs (a text, b int4, v text, PRIMARY KEY (a, b));
       CREATE TABLE $schema.nokey (v text)`,
    );
    const derived = await s.provider.schema?.deriveSchema?.("people", {});
    assert.deepEqual(derived, {
      type: "object",
      properties: {
        _id: { type: "string", dbType: "uuid" },
        name: { type: "string", dbType: "varchar(40)" },
        born: { type: ["string", "null"], format: "date-time", estype: "date", dbType: "timestamptz(3)" },
        score: { type: ["number", "null"], estype: "number", dbType: "float8" },
        n: { type: ["integer", "null"], dbType: "int4" },
        big: { type: ["integer", "null"], estype: "bigint", dbType: "int8" },
        price: { dbType: "numeric(10,2)" },
        ok: { type: ["boolean", "null"], dbType: "boolean" },
        tags: { type: ["array", "null"], items: { type: ["string", "null"] }, dbType: "text[]" },
        doc: { dbType: "jsonb" },
        raw: { type: ["string", "null"], estype: "bytes", dbType: "bytea" },
        day: { type: ["string", "null"], format: "date", estype: "plaindate", dbType: "date" },
      },
      required: ["_id", "name"],
    });
    assert.deepEqual(await s.provider.schema?.deriveSchema?.("pairs", {}), {
      type: "object",
      properties: { _id: { type: "string" }, a: { type: "string", dbType: "text" }, b: { type: "integer", dbType: "int4" }, v: { type: ["string", "null"], dbType: "text" } },
      required: ["a", "b"],
    });
    assert.equal(await s.provider.schema?.deriveSchema?.("nokey", {}), null); // not a Collection (D236)
    assert.equal(await s.provider.schema?.deriveSchema?.("ghost", {}), null);
    assert.equal(await s.provider.schema?.deriveSchema?.("@schema", {}), null);

    const before = await s.columns("people");
    const stored = one(await s.exec({ operation: "create", collection: "@schema", resources: { _id: "people" }, params: { derive: true } }));
    assert.deepEqual(stored.schema, derived);
    assert.deepEqual(await s.columns("people"), before); // code char(3) is left as it is
    const pairs = one(await s.exec({ operation: "create", collection: "@schema", resources: { _id: "pairs" }, params: { derive: true } }));
    assert.deepEqual((pairs.schema as { properties: Record<string, unknown> }).properties._id, { type: "string", dbType: "text" }); // inferred; no column
    assert.deepEqual(await s.columns("pairs"), ["a text NOT NULL", "b integer NOT NULL", "v text"]);

    // Plain JSON values through ESType and the dbTypes; nulls written to nullable columns (D231).
    const id = "0195f1c8-7f5e-7cc4-9a3e-3b1a2c4d5e6f";
    one(
      await s.exec({
        operation: "create",
        collection: "people",
        resources: { _id: id, name: "Ana", born: "2026-12-10T10:00:00.123Z", score: 1.5, n: null, big: 12, price: "1.50", ok: true, tags: ["a", null], doc: { x: [1] }, raw: "AQID", day: "2026-12-10" },
        meta: { input: "json" },
      }),
    );
    const raw = await s.sql(`SELECT born::text, big::text, price::text, encode(raw, 'hex') AS raw, day::text, n FROM $schema.people`);
    assert.deepEqual(raw.rows, [{ born: "2026-12-10 10:00:00.123+00", big: "12", price: "1.50", raw: "010203", day: "2026-12-10", n: null }]);
    const person = one(await s.exec({ operation: "get", collection: "people", id, params: { fields: "_id,big,price,tags" } }));
    assert.deepEqual([person.big, String((person.price as UnknownTag).value), person.tags], [12n, "1.50", ["a", null]]);
    one(await s.exec({ operation: "replaceById", collection: "people", id, resource: { name: "Ana", born: null, price: null } }));
  } finally {
    await cleanup(pool());
  }
});
