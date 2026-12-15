// Text collations in the PostgreSQL provider (D270; Schema SCHEMA_COLLATION_SOURCE, SCHEMA_COLLATION_DERIVE,
// SCHEMA_COLLATION_RESOLVE; UnQuery D62), without a server.
import { assert, harness } from "../../../test-support/harness.ts";
import { createCrudServer, CrudError, ID_KEY, type OperationRequest, type OperationResult, type PrimitiveRequest, type Resource } from "@crud-api/core";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";
import { createCodec } from "@ecson/core";
import { catalogOf, type Column } from "../src/catalog.ts";
import { acceptsCollation, derivedCollation, nativeCollation } from "../src/collation.ts";
import { derivedSchema, planSchema } from "../src/schema.ts";
import { nativeOrderItems } from "../src/sort.ts";
import { Params } from "../src/sql.ts";
import { createPostgresProvider } from "../src/index.ts";
import { columnKind } from "../src/types.ts";
import { cleanup, freshSchema, pool, skipReason } from "./support.ts";

const { test, timedTest } = harness(import.meta.url);
const integration = skipReason === undefined ? timedTest : (name: string, _timeout: number, fn: () => Promise<void>) => test.skip(name, fn);
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;

const applySchema = (schema: Record<string, unknown>): Extract<PrimitiveRequest, { kind: "applySchema" }> => ({ kind: "applySchema", collection: "people", key: ID_KEY, schema });
const refused = (rule: string, data: Record<string, unknown>) => (error: unknown) =>
  error instanceof CrudError && error.code === "UNSUPPORTED" && error.rule === rule && JSON.stringify(error.data) === JSON.stringify(data);
const column = (name: string, typeOid: number, collation?: string): Column => ({
  name,
  attnum: 1,
  typeOid,
  typmod: -1,
  typeName: String(typeOid),
  notNull: false,
  writable: true,
  kind: columnKind(typeOid, -1, true),
  ...(collation === undefined ? {} : { collation }),
});

test("acceptsCollation: the named collations and postgres:<name>", () => {
  for (const name of ["exact", "case-insensitive", "case-accent-insensitive", "postgres:C", "postgres:en-x-icu"]) assert.equal(acceptsCollation(name), true, name);
  for (const name of ["notion", "mongodb:en/2", "postgres:"]) assert.equal(acceptsCollation(name), false, name);
  assert.equal(nativeCollation("postgres:pt-BR-x-icu"), "pt-BR-x-icu");
  assert.equal(nativeCollation("case-insensitive"), undefined);
});

test("planSchema: a native collation is the column's COLLATE; named ones need nothing in the table", () => {
  const plan = planSchema(
    applySchema({
      type: "object",
      collation: "postgres:en-x-icu",
      properties: { name: { type: "string" }, nick: { type: "string", collation: "case-insensitive" }, code: { type: "string", collation: "postgres:C" }, n: { type: "integer" } },
    }),
  );
  assert.deepEqual(
    plan.columns.map((c) => [c.name, c.collation ?? null]),
    [["name", "en-x-icu"], ["nick", null], ["code", "C"], ["n", null]], // the root's collation reaches text columns only
  );
});

test("planSchema: a collation PostgreSQL cannot honour fails with UNSUPPORTED, naming the Field or none at the root", () => {
  assert.throws(() => planSchema(applySchema({ type: "object", collation: "notion", properties: {} })), refused("SCHEMA_COLLATION_SOURCE", { collation: "notion" }));
  assert.throws(
    () => planSchema(applySchema({ type: "object", properties: { name: { type: "string", collation: "mongodb:en/2" } } })),
    refused("SCHEMA_COLLATION_SOURCE", { field: "name", collation: "mongodb:en/2" }),
  );
  assert.throws(
    () => planSchema(applySchema({ type: "object", properties: { n: { type: "integer", collation: "postgres:C" } } })),
    refused("SCHEMA_COLLATION_SOURCE", { field: "n", collation: "postgres:C" }),
  );
});

test("ORDER BY under each collation (SCHEMA_COLLATION_RESOLVE)", () => {
  const catalog = catalogOf("s", "people", [column("_id", 25), column("name", 25), column("u", 2950)], ["_id"], null, null);
  assert.deepEqual(nativeOrderItems(catalog, ["name"], "asc"), ['"name" COLLATE "C" ASC NULLS FIRST']);
  assert.deepEqual(nativeOrderItems(catalog, ["name"], "asc", "postgres:en-x-icu"), ['"name" COLLATE "en-x-icu" ASC NULLS FIRST']);
  const ci = nativeOrderItems(catalog, ["name"], "desc", "case-insensitive");
  assert.deepEqual(ci, ['casefold(normalize("name", NFC) COLLATE "und-x-icu") COLLATE "C" DESC NULLS LAST']);
  const params = new Params(3);
  const [cai] = nativeOrderItems(catalog, ["name"], "asc", "case-accent-insensitive", params);
  assert.ok(cai?.includes("regexp_replace") && cai.includes("$3::text"), cai);
  assert.equal(params.values.length, 1); // the class of nonspacing marks, bound once
  assert.deepEqual(nativeOrderItems(catalog, ["u"], "asc", "case-insensitive"), ['"u"::text COLLATE "C" ASC NULLS FIRST']); // a uuid has no collation
  assert.throws(() => nativeOrderItems(catalog, ["name"], "asc", "notion"), (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED");
});

test("derivedSchema: a column under a collation that is not code point order states postgres:<name>", () => {
  assert.equal(derivedCollation("C"), undefined);
  assert.equal(derivedCollation("POSIX"), undefined);
  assert.equal(derivedCollation(undefined), undefined);
  assert.equal(derivedCollation("default"), undefined); // the database default: compared under "C" anyway
  const catalog = catalogOf("s", "people", [column("_id", 25, "C"), column("name", 25, "en-x-icu"), column("code", 1043, "C"), column("n", 23)], ["_id"], null, null);
  const schema = derivedSchema(catalog) as { properties: Record<string, Record<string, unknown>> };
  assert.equal(schema.properties.name?.collation, "postgres:en-x-icu");
  assert.equal(Object.hasOwn(schema.properties.code ?? {}, "collation"), false);
  assert.equal(Object.hasOwn(schema.properties.n ?? {}, "collation"), false);
});

// ---------------------------------------------------------------------------------------------------------------
// Through a Server (schema() and metadata()) over PostgreSQL (CRUD_POSTGRES_URL).

async function rig() {
  const on = pool();
  const name = await freshSchema(on);
  const provider = await createPostgresProvider({ pool: on, schema: name, views: false });
  const server = createCrudServer({ provider, codec: createCodec(), extensions: [schema(), metadata()] });
  const exec = (request: OperationRequest): Promise<OperationResult> => server.execute(request);
  /** The collation of each text column of the table, by name (`pg_attribute.attcollation`). */
  const collations = async (table: string): Promise<Record<string, string>> => {
    const { rows } = await on.query(
      `SELECT a.attname, co.collname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_collation co ON co.oid = a.attcollation WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
      [name, table],
    );
    return Object.fromEntries(rows.map((row: { attname: string; collname: string }) => [row.attname, row.collname]));
  };
  return { provider, exec, collations };
}
const ok = (result: OperationResult) => {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code} ${result.error.rule}: ${result.error.message}`);
  return result;
};
const idsOf = (result: OperationResult) => (ok(result).resources as Resource[]).map((r) => String(r._id));
const PEOPLE = [
  { _id: "1", name: "b", nick: "ana", tag: "ana" },
  { _id: "2", name: "A", nick: "ANA", tag: "ANA" },
  { _id: "3", name: "a", nick: "Ána", tag: "Ána" },
  { _id: "4", name: "c", nick: "bob", tag: "bob" },
];

integration(`a postgres: collation is the column's COLLATE, drives the sort, and derive states it (SCHEMA_COLLATION_SOURCE, SCHEMA_COLLATION_DERIVE)${suffix}`, 30_000, async () => {
  try {
    const { provider, exec, collations } = await rig();
    await provider.createCollection("people", {});
    const s = {
      type: "object",
      properties: {
        _id: { type: "string", dbType: "text" },
        name: { type: "string", dbType: "text", collation: "postgres:en-x-icu" },
        nick: { type: "string", dbType: "text", collation: "case-insensitive" },
        tag: { type: "string", dbType: "text", collation: "case-accent-insensitive" },
      },
    };
    ok(await exec({ operation: "create", collection: "@schema", resources: { _id: "people", schema: s } }));
    const native = await collations("people");
    assert.equal(native.name, "en-x-icu");
    assert.notEqual(native.nick, "en-x-icu"); // a named collation needs nothing in the table
    ok(await exec({ operation: "create", collection: "people", resources: PEOPLE }));
    // en-x-icu puts lowercase before uppercase; code point order ("C") would give A, a, b, c.
    assert.deepEqual(idsOf(await exec({ operation: "list", collection: "people", params: { sort: "name" } })), ["3", "2", "1", "4"]);
    // The column's COLLATE is the derived collation; the named ones are not in the catalog.
    const derived = (await provider.schema?.deriveSchema?.("people", {})) as { properties: Record<string, Record<string, unknown>> };
    assert.equal(derived.properties.name?.collation, "postgres:en-x-icu");
    assert.equal(Object.hasOwn(derived.properties.nick ?? {}, "collation"), false);
    // Changing the Field's collation is an ALTER COLUMN on the filled table.
    ok(await exec({ operation: "replaceById", collection: "@schema", id: "people", resource: { schema: { ...s, properties: { ...s.properties, name: { type: "string", dbType: "text", collation: "postgres:C" } } } } }));
    assert.equal((await collations("people")).name, "C");
    assert.deepEqual(idsOf(await exec({ operation: "list", collection: "people", params: { sort: "name" } })), ["2", "3", "1", "4"]);
  } finally {
    await cleanup(pool());
  }
});

integration(`named collations compare in the filter and the sort as UnQuery defines them (SCHEMA_COLLATION_RESOLVE)${suffix}`, 30_000, async () => {
  try {
    const { provider, exec } = await rig();
    await provider.createCollection("people", {});
    const s = {
      type: "object",
      properties: {
        _id: { type: "string", dbType: "text" },
        name: { type: "string", dbType: "text" },
        nick: { type: "string", dbType: "text", collation: "case-insensitive" },
        tag: { type: "string", dbType: "text", collation: "case-accent-insensitive" },
      },
    };
    ok(await exec({ operation: "create", collection: "@schema", resources: { _id: "people", schema: s } }));
    ok(await exec({ operation: "create", collection: "people", resources: PEOPLE }));
    assert.deepEqual(idsOf(await exec({ operation: "list", collection: "people", query: { text: '{"nick":"ana"}' }, params: { sort: "_id" } })), ["1", "2"]);
    assert.deepEqual(idsOf(await exec({ operation: "list", collection: "people", query: { text: '{"tag":"ana"}' }, params: { sort: "_id" } })), ["1", "2", "3"]);
    // A condition's own @collate wins over the Field's.
    assert.deepEqual(idsOf(await exec({ operation: "list", collection: "people", query: { text: '{"nick":{"@eq":"ana","@collate":"exact"}}' } })), ["1"]);
    assert.deepEqual(idsOf(await exec({ operation: "list", collection: "people", query: { text: '{"name":{"@eq":"A","@collate":"case-insensitive"}}' }, params: { sort: "_id" } })), ["2", "3"]);
    // Sorted under the Field's collation, ties in ID order: ana and ANA are equal; case folding keeps the accent, so
    // "ána" comes after "bob" in code point order.
    assert.deepEqual(idsOf(await exec({ operation: "list", collection: "people", params: { sort: "nick,_id" } })), ["1", "2", "4", "3"]);
    assert.deepEqual(idsOf(await exec({ operation: "list", collection: "people", params: { sort: "-tag,_id" } })), ["4", "1", "2", "3"]);
  } finally {
    await cleanup(pool());
  }
});

integration(`a postgres: collation the database does not know, or a nondeterministic one, fails before any DDL (SCHEMA_COLLATION_SOURCE)${suffix}`, 30_000, async () => {
  const loose = `crud_loose_${process.pid}`;
  const on = pool();
  try {
    await on.query(`CREATE COLLATION public."${loose}" (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`);
    const { provider, exec, collations } = await rig();
    await provider.createCollection("people", {});
    const base = { _id: { type: "string", dbType: "text" }, name: { type: "string", dbType: "text" } };
    ok(await exec({ operation: "create", collection: "@schema", resources: { _id: "people", schema: { type: "object", properties: base } } }));
    for (const name of ["no-such-collation", loose]) {
      const schema = { type: "object", properties: { ...base, name: { type: "string", dbType: "text", collation: `postgres:${name}` }, extra: { type: "string", dbType: "text" } } };
      const result = await exec({ operation: "replaceById", collection: "@schema", id: "people", resource: { schema } });
      assert.equal(result.ok, false, name);
      if (result.ok) continue;
      assert.equal(result.error.code, "UNSUPPORTED", name);
      assert.equal(result.error.rule, "SCHEMA_COLLATION_SOURCE", name);
      assert.deepEqual(result.error.data, { field: "name", collation: `postgres:${name}` });
      // Nothing changed: no new column, the old collation.
      assert.deepEqual(Object.keys(await collations("people")), ["_id", "name"], name);
    }
  } finally {
    await on.query(`DROP COLLATION IF EXISTS public."${loose}"`).catch(() => undefined);
    await cleanup(pool());
  }
});
