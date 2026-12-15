// Text collations of the schema (Schema 0.3.0: SCHEMA_COLLATION, SCHEMA_COLLATION_RESOLVE, SCHEMA_COLLATION_SOURCE,
// SCHEMA_COLLATION_DERIVE; D270), end to end over @crud-api/memory.
import type { Resource } from "@crud-api/core";
import { assert, harness } from "../../../test-support/harness.ts";
import { resolveCollation } from "../src/index.ts";
import { create, failed, many, one, setup, type Setup } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

const PEOPLE: Resource[] = [
  { _id: "1", name: "Ana", city: "São Paulo" },
  { _id: "2", name: "ana", city: "Sao Paulo" },
  { _id: "3", name: "ÁNA", city: "SAO PAULO" },
  { _id: "4", name: "Bruno", city: "Recife" },
  { _id: "5", name: "alice", city: "recife" },
];

const schemaOf = (extra: Record<string, unknown> = {}, properties: Record<string, unknown> = {}) => ({
  type: "object",
  ...extra,
  properties: { _id: { type: "string" }, name: { type: "string" }, city: { type: "string" }, ...properties },
});

async function withSchema(schema: Record<string, unknown>): Promise<Setup> {
  const s = setup({ memory: { collections: { people: {} } }, seed: { people: PEOPLE } });
  one(await create(s, { _id: "people", schema }));
  return s;
}

const ids = async (s: Setup, text: string | undefined, sort?: string): Promise<string[]> =>
  many(await s.exec({ operation: "list", collection: "people", ...(text === undefined ? {} : { query: { text } }), ...(sort === undefined ? {} : { params: { sort } }) })).resources.map((r) => String(r._id));

describe("resolveCollation (SCHEMA_COLLATION_RESOLVE)", () => {
  test("the Field's, else the root's, else undefined (exact); the deepest property on the path wins", () => {
    const schema = {
      collation: "case-insensitive",
      properties: {
        name: { type: "string", collation: "exact" },
        home: { type: "object", collation: "case-accent-insensitive", properties: { city: { type: "string" }, zip: { type: "string", collation: "exact" } } },
        tags: { type: "array", items: { type: "string", collation: "case-accent-insensitive" } },
      },
    };
    assert.equal(resolveCollation(schema, ["name"]), undefined);
    assert.equal(resolveCollation(schema, ["nick"]), "case-insensitive");
    assert.equal(resolveCollation(schema, ["home", "city"]), "case-accent-insensitive");
    assert.equal(resolveCollation(schema, ["home", "zip"]), undefined);
    assert.equal(resolveCollation(schema, ["tags", 0]), "case-accent-insensitive");
    assert.equal(resolveCollation({ properties: { name: {} } }, ["name"]), undefined);
  });
});

describe("SCHEMA_COLLATION: the keyword", () => {
  test("a non-string or empty collation fails the schema write with INVALID_INPUT (SCHEMA_META_SCHEMA)", async () => {
    const s = setup({ memory: { collections: { people: {} } } });
    failed(await create(s, { _id: "people", schema: schemaOf({ collation: 1 }) }), "INVALID_INPUT", "SCHEMA_META_SCHEMA");
    failed(await create(s, { _id: "people", schema: schemaOf({}, { name: { type: "string", collation: "" } }) }), "INVALID_INPUT", "SCHEMA_META_SCHEMA");
    assert.equal(s.stored("people"), undefined);
  });

  test("absent, text compares exactly", async () => {
    const s = await withSchema(schemaOf());
    assert.deepEqual(await ids(s, '{"name":"ana"}'), ["2"]);
    assert.deepEqual(await ids(s, undefined, "name"), ["1", "4", "5", "2", "3"]); // code point order: A < B < a < Á
  });
});

describe("SCHEMA_COLLATION_RESOLVE: the Search Query and the Sorting Parameter follow the schema", () => {
  test("a root case-insensitive collation applies to every text Field", async () => {
    const s = await withSchema(schemaOf({ collation: "case-insensitive" }));
    assert.deepEqual(await ids(s, '{"name":"ana"}'), ["1", "2"]); // ÁNA keeps its accent
    assert.deepEqual(await ids(s, '{"city":{"@like":"rec%"}}'), ["4", "5"]);
    // Sorted by the folded text, ties in ID order: alice, ana (1, 2), ána, bruno.
    assert.deepEqual(await ids(s, undefined, "name"), ["5", "1", "2", "4", "3"]);
  });

  test("case-accent-insensitive also ignores the accents", async () => {
    const s = await withSchema(schemaOf({ collation: "case-accent-insensitive" }));
    assert.deepEqual(await ids(s, '{"name":"ana"}'), ["1", "2", "3"]);
    assert.deepEqual(await ids(s, '{"city":"sao paulo"}'), ["1", "2", "3"]);
  });

  test("a Field-level collation overrides the root's", async () => {
    const s = await withSchema(schemaOf({ collation: "case-insensitive" }, { name: { type: "string", collation: "exact" } }));
    assert.deepEqual(await ids(s, '{"name":"ana"}'), ["2"]);
    assert.deepEqual(await ids(s, '{"city":"RECIFE"}'), ["4", "5"]);
  });

  test("a condition that names a collation keeps it (UnQuery @collate)", async () => {
    const s = await withSchema(schemaOf({ collation: "case-accent-insensitive" }));
    assert.deepEqual(await ids(s, '{"name":{"@eq":"ana","@collate":"exact"}}'), ["2"]);
    const plain = await withSchema(schemaOf());
    assert.deepEqual(await ids(plain, '{"name":{"@eq":"ana","@collate":"case-insensitive"}}'), ["1", "2"]);
  });

  test("a Collection without a schema is not affected", async () => {
    const s = setup({ memory: { collections: { people: {} } }, seed: { people: PEOPLE } });
    assert.deepEqual(await ids(s, '{"name":"ana"}'), ["2"]);
  });
});

describe("SCHEMA_COLLATION_SOURCE: the Data source must honour the collation", () => {
  test("a native name the Data source does not know fails with UNSUPPORTED naming the Field, nothing stored", async () => {
    const s = setup({ memory: { collections: { people: {} } } });
    const error = failed(await create(s, { _id: "people", schema: schemaOf({}, { name: { type: "string", collation: "postgres:en-x-icu" } }) }), "UNSUPPORTED", "SCHEMA_COLLATION_SOURCE");
    assert.deepEqual(error.data, { field: "name", collation: "postgres:en-x-icu" });
    assert.equal(s.stored("people"), undefined);
  });

  test("at the root it names no Field", async () => {
    const s = setup({ memory: { collections: { people: {} } } });
    const error = failed(await create(s, { _id: "people", schema: schemaOf({ collation: "notion" }) }), "UNSUPPORTED", "SCHEMA_COLLATION_SOURCE");
    assert.deepEqual(error.data, { collation: "notion" });
  });

  test("a container with a fixed collation accepts only that one at the root", async () => {
    const s = setup({ memory: { schema: { ownSchema: { people: { name: "text" } }, collation: { people: "case-insensitive" } } } });
    const schema = (collation?: string) => ({ type: "object", ...(collation === undefined ? {} : { collation }), properties: { _id: { type: "string", dbType: "text" }, name: { type: "string", dbType: "text" } } });
    failed(await create(s, { _id: "people", schema: schema() }), "UNSUPPORTED", "SCHEMA_COLLATION_SOURCE");
    one(await create(s, { _id: "people", schema: schema("case-insensitive") }));
  });
});

describe("SCHEMA_COLLATION_DERIVE: a derived schema states the collation", () => {
  test("the container's collation is at the root of the derived schema", async () => {
    const s = setup({ memory: { schema: { ownSchema: { people: { name: "text" } }, collation: { people: "case-accent-insensitive" } } } });
    const { resource } = one(await create(s, { _id: "people" }, { derive: true }));
    assert.equal((resource.schema as Record<string, unknown>).collation, "case-accent-insensitive");
  });

  test("an exact container states none", async () => {
    const s = setup({ memory: { schema: { ownSchema: { people: { name: "text" } } } } });
    const { resource } = one(await create(s, { _id: "people" }, { derive: true }));
    assert.equal(Object.hasOwn(resource.schema as object, "collation"), false);
  });
});
