// Text collations in the MongoDB provider (D270; Schema SCHEMA_COLLATION_SOURCE, SCHEMA_COLLATION_DERIVE; UnQuery D63).
import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError } from "@crud-api/core";
import * as ecson from "@ecson/bson";
import { createCodec, type Codec } from "@ecson/core";
import { condition, type Filter } from "@unquery/core";
import { supportedOperators } from "@unquery/mongodb";
import { translateFilter } from "../src/filter.ts";
import { acceptsCollation, nativeCollationName, schemaCollation } from "../src/schema.ts";

const { test } = harness(import.meta.url);
const codec: Codec = createCodec({ types: [ecson.bson] });
const eq = (path: string, operand: unknown, collation?: string): Filter => condition([path], "eq", operand, undefined, collation);
const refused = (code: string, rule?: string) => (error: unknown) => error instanceof CrudError && error.code === code && (rule === undefined || error.rule === rule);

test("filter: without a declared collation the query runs under the binary collation", () => {
  const { match, collation } = translateFilter(eq("name", "ana"), codec, supportedOperators);
  assert.deepEqual(match, { name: { $eq: "ana" } });
  assert.deepEqual(collation, { locale: "simple" });
});

test("filter: a native mongodb: collation, declared or named by the condition, is the query's collation option", () => {
  assert.deepEqual(translateFilter(eq("name", "ana"), codec, supportedOperators, { collation: () => "mongodb:en/2" }).collation, { locale: "en", strength: 2 });
  assert.deepEqual(translateFilter(eq("name", "ana", "mongodb:pt"), codec, supportedOperators).collation, { locale: "pt" });
  // A condition without text takes no part in the choice.
  assert.deepEqual(translateFilter(eq("n", 1), codec, supportedOperators, { collation: () => "mongodb:en/2" }).collation, { locale: "simple" });
});

test("filter: a named collation, or two different collations in one query, fail with UNSUPPORTED", () => {
  assert.throws(() => translateFilter(eq("name", "ana"), codec, supportedOperators, { collation: () => "case-insensitive" }), refused("UNSUPPORTED"));
  const both: Filter = { type: "and", filters: [eq("a", "x", "mongodb:en/2"), eq("b", "y", "mongodb:pt/1")] } as unknown as Filter;
  assert.throws(() => translateFilter(both, codec, supportedOperators), refused("UNSUPPORTED"));
});

test("acceptsCollation: exact and mongodb:<locale>[/<strength>], no named collation", () => {
  for (const name of ["exact", "mongodb:en", "mongodb:en/2", "mongodb:simple"]) assert.equal(acceptsCollation(name), true, name);
  for (const name of ["case-insensitive", "case-accent-insensitive", "notion", "postgres:C", "mongodb:"]) assert.equal(acceptsCollation(name), false, name);
});

test("schemaCollation: the root native collation is the collection's default; a Field must agree", () => {
  const props = { _id: { type: "string" }, name: { type: "string" } };
  assert.equal(schemaCollation({ type: "object", properties: props }), undefined);
  assert.equal(schemaCollation({ type: "object", collation: "exact", properties: props }), undefined);
  assert.deepEqual(schemaCollation({ type: "object", collation: "mongodb:en/2", properties: props }), { locale: "en", strength: 2 });
  assert.deepEqual(schemaCollation({ type: "object", collation: "mongodb:en/2", properties: { name: { type: "string", collation: "mongodb:en/2" } } }), { locale: "en", strength: 2 });
  assert.throws(
    () => schemaCollation({ type: "object", properties: { name: { type: "string", collation: "mongodb:en/2" } } }),
    (error: unknown) => refused("UNSUPPORTED", "SCHEMA_COLLATION_SOURCE")(error) && (error as CrudError).data.field === "name",
  );
  assert.throws(
    () => schemaCollation({ type: "object", collation: "case-insensitive", properties: props }),
    (error: unknown) => refused("UNSUPPORTED", "SCHEMA_COLLATION_SOURCE")(error) && !("field" in (error as CrudError).data),
  );
});

test("nativeCollationName: the name a derived schema states", () => {
  assert.equal(nativeCollationName({ locale: "simple" }), undefined);
  assert.equal(nativeCollationName({ locale: "en" }), "mongodb:en");
  assert.equal(nativeCollationName({ locale: "en", strength: 2 }), "mongodb:en/2");
});

// ---------------------------------------------------------------------------------------------------------------
// Against MongoDB

import { createCrudServer, type OperationRequest, type OperationResult, type Resource } from "@crud-api/core";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";
import { createMongoProvider, type MongoProviderOptions } from "../src/index.ts";
import { cleanup, connect, freshDatabase, skipReason } from "./support.ts";

const integration = skipReason === undefined ? test : test.skip;
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;
const replicaSet = async (): Promise<boolean> => {
  if (skipReason !== undefined) return false;
  const hello = await (await connect()).db("admin").command({ hello: 1 });
  return typeof hello.setName === "string";
};
const onReplicaSet = (await replicaSet()) ? test : test.skip;
const rsSuffix = skipReason !== undefined ? ` (${skipReason})` : (await replicaSet()) ? "" : " (needs a replica set)";

const PEOPLE: Resource[] = [
  { _id: "1", name: "Ana", city: "x" },
  { _id: "2", name: "ana", city: "x" },
  { _id: "3", name: "ÁNA", city: "x" },
  { _id: "4", name: "ａｎａ", city: "x" }, // full-width: equal to "ana" under strength 2, never under Unicode case folding (D63)
  { _id: "5", name: "Bruno", city: "x" },
];

async function rig(options: Partial<MongoProviderOptions> = {}) {
  const client = await connect();
  const database = freshDatabase(client);
  const provider = await createMongoProvider({ client, database, ...options });
  const server = createCrudServer({ provider, extensions: [schema(), metadata()], codec });
  const exec = (request: OperationRequest): Promise<OperationResult> => server.execute(request);
  const db = client.db(database);
  return { client, provider, exec, db };
}
const ok = (result: OperationResult) => {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code} ${result.error.rule}: ${result.error.message}`);
  return result;
};
const idsOf = (result: OperationResult) => (ok(result).resources as Resource[]).map((r) => String(r._id));
const fails = (result: OperationResult, code: string, rule: string) => {
  assert.ok(!result.ok, "expected a failure");
  assert.equal(result.error.code, code, result.error.message);
  assert.equal(result.error.rule, rule, result.error.message);
  return result.error;
};

integration(`a native mongodb: collation in the schema drives the filter and the sort (SCHEMA_COLLATION_RESOLVE)${suffix}`, async () => {
  const { client, provider, exec } = await rig();
  try {
    await provider.createCollection?.("people", {});
    await exec({ operation: "create", collection: "people", resources: PEOPLE });
    ok(await exec({ operation: "create", collection: "@schema", resources: { _id: "people", schema: { type: "object", collation: "mongodb:en/2", properties: { _id: { type: "string" }, name: { type: "string" } } } } }));
    assert.deepEqual(idsOf(await exec({ operation: "list", collection: "people", query: { text: '{"name":"ana"}' } })), ["1", "2", "4"]);
    // A condition that names exact keeps it: the whole query runs under the binary collation.
    assert.deepEqual(idsOf(await exec({ operation: "list", collection: "people", query: { text: '{"name":{"@eq":"ana","@collate":"exact"}}' } })), ["2"]);
    // Sorted under en/2 (ties in ID order): the ana group, then ÁNA, then Bruno.
    assert.deepEqual(idsOf(await exec({ operation: "list", collection: "people", params: { sort: "name,_id" } })), ["1", "2", "4", "3", "5"]);
  } finally {
    await cleanup(client);
  }
});

integration(`a query whose text conditions resolve to different collations fails with UNSUPPORTED${suffix}`, async () => {
  const { client, provider, exec } = await rig();
  try {
    await provider.createCollection?.("people", {});
    await exec({ operation: "create", collection: "people", resources: PEOPLE });
    const s = { type: "object", properties: { _id: { type: "string" }, name: { type: "string", collation: "mongodb:en/2" }, city: { type: "string" } } };
    ok(await exec({ operation: "create", collection: "@schema", resources: { _id: "people", schema: s } }));
    assert.deepEqual(idsOf(await exec({ operation: "list", collection: "people", query: { text: '{"name":"ANA"}' } })), ["1", "2", "4"]);
    const result = await exec({ operation: "list", collection: "people", query: { text: '{"name":"ana","city":"x"}' } });
    assert.ok(!result.ok && result.error.code === "UNSUPPORTED");
    // The sort follows the Field's collation too, and must agree with the filter's.
    assert.ok(!(await exec({ operation: "list", collection: "people", query: { text: '{"city":"x"}' }, params: { sort: "name" } })).ok);
    // A second key that compares exactly and meets strings cannot sort under the query's en/2: never another order.
    const mixed = await exec({ operation: "list", collection: "people", params: { sort: "name,city" } });
    assert.ok(!mixed.ok && mixed.error.code === "UNSUPPORTED", mixed.ok ? "succeeded" : mixed.error.message);
    // The key's own path (`_id`) is the total order's last key, exempt.
    assert.deepEqual(idsOf(await exec({ operation: "list", collection: "people", params: { sort: "name" } })), ["1", "2", "4", "3", "5"]);
  } finally {
    await cleanup(client);
  }
});

integration(`a named collation fails the schema write with UNSUPPORTED naming the Field (SCHEMA_COLLATION_SOURCE)${suffix}`, async () => {
  const { client, provider, exec } = await rig();
  try {
    await provider.createCollection?.("people", {});
    const s = { type: "object", properties: { _id: { type: "string" }, name: { type: "string", collation: "case-insensitive" } } };
    const error = fails(await exec({ operation: "create", collection: "@schema", resources: { _id: "people", schema: s } }), "UNSUPPORTED", "SCHEMA_COLLATION_SOURCE");
    assert.deepEqual(error.data, { field: "name", collation: "case-insensitive" });
  } finally {
    await cleanup(client);
  }
});

onReplicaSet(`own schema: the root collation is the default of the collection created, and derive states it (SCHEMA_COLLATION_SOURCE, SCHEMA_COLLATION_DERIVE)${rsSuffix}`, async () => {
  const { client, exec, db } = await rig({ ownSchema: ["people"] });
  try {
    const s = { type: "object", collation: "mongodb:pt/1", properties: { _id: { type: "string" }, name: { type: "string", dbType: "string" } } };
    ok(await exec({ operation: "create", collection: "@schema", resources: { _id: "people", schema: s } }));
    const info = (await db.listCollections({ name: "people" }).toArray())[0] as { options?: { collation?: { locale?: string; strength?: number } } } | undefined;
    assert.equal(info?.options?.collation?.locale, "pt");
    assert.equal(info?.options?.collation?.strength, 1);
    const derived = ok(await exec({ operation: "replaceById", collection: "@schema", id: "people", resource: {}, params: { derive: true } }));
    const resource = (Array.isArray(derived.resources) ? derived.resources[0] : derived.resources) as Resource;
    assert.equal((resource.schema as Record<string, unknown>).collation, "mongodb:pt/1");
    // A Field-level collation must equal the Collection's.
    const other = { ...s, properties: { ...s.properties, name: { type: "string", dbType: "string", collation: "mongodb:en/2" } } };
    fails(await exec({ operation: "replaceById", collection: "@schema", id: "people", resource: { schema: other } }), "UNSUPPORTED", "SCHEMA_COLLATION_SOURCE");
  } finally {
    await cleanup(client);
  }
});
