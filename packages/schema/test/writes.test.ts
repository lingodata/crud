import { CrudError, type Resource } from "@crud-api/core";
import { DIALECT_URI } from "@estype/core";
import { UnknownTag } from "@ecson/core";
import { assert, harness } from "../../../test-support/harness.ts";
import { SUPPORTED_DIALECTS } from "../src/index.ts";
import { create, failed, ID_ONLY, many, merge, NOW, one, setup, warnings } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

const DRAFT = "https://json-schema.org/draft/2020-12/schema";
const withId = (properties: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  type: "object",
  properties: { _id: { type: "string" }, ...properties },
  ...extra,
});

describe("create on @schema (SCHEMA_RESOURCE_FIELDS, SCHEMA_VALIDATION_DEFAULT, SCHEMA_CREATE_NULL, D141, D145)", () => {
  test("stores { _id, validation: lenient, schema, _meta } with version 1", async () => {
    const s = setup();
    const { resource, meta } = one(await create(s, { _id: "orders", schema: ID_ONLY }));
    assert.deepEqual(resource, s.stored("orders"));
    assert.deepEqual(Object.keys(resource), ["_id", "schema", "validation", "_meta"]);
    assert.equal(resource.validation, "lenient");
    assert.deepEqual(resource.schema, ID_ONLY);
    const metaField = resource._meta as { version: number; events: { created: { timestamp: Date } } };
    assert.equal(metaField.version, 1);
    assert.deepEqual(metaField.events.created.timestamp, new Date(NOW));
    assert.deepEqual(meta.ids, ["orders"]);
    assert.equal(meta.modifiedCount, 1);
  });

  test("keeps validation strict when sent", async () => {
    const s = setup();
    assert.equal(one(await create(s, { _id: "orders", validation: "strict", schema: ID_ONLY })).resource.validation, "strict");
  });

  test("creates several schemas at once", async () => {
    const s = setup();
    const { resources } = many(await s.exec({ operation: "create", collection: "@schema", resources: [{ _id: "orders", schema: ID_ONLY }, { _id: "users", schema: ID_ONLY }] }));
    assert.deepEqual(resources.map((r) => r._id), ["orders", "users"]);
  });

  const invalid: [string, Resource, string, string][] = [
    ["without _id", { schema: ID_ONLY }, "INVALID_INPUT", "SCHEMA_CREATE_ID"],
    ["with an _id that is not a Slug", { _id: "not a slug", schema: ID_ONLY }, "INVALID_INPUT", "SCHEMA_COLLECTION"],
    ["with another Field", { _id: "orders", schema: ID_ONLY, title: "Orders" }, "INVALID_INPUT", "SCHEMA_RESOURCE_FIELDS"],
    ["without schema", { _id: "orders" }, "INVALID_INPUT", "SCHEMA_RESOURCE_FIELDS"],
    ["with schema: null", { _id: "orders", schema: null }, "INVALID_INPUT", "SCHEMA_RESOURCE_FIELDS"],
    ["with a schema that is not an object", { _id: "orders", schema: "object" }, "INVALID_INPUT", "SCHEMA_RESOURCE_FIELDS"],
    ["with a schema that is an array", { _id: "orders", schema: [ID_ONLY] }, "INVALID_INPUT", "SCHEMA_RESOURCE_FIELDS"],
    ["with a bad validation", { _id: "orders", schema: ID_ONLY, validation: "loose" }, "INVALID_INPUT", "SCHEMA_RESOURCE_FIELDS"],
  ];
  for (const [name, resource, code, rule] of invalid) {
    test(`fails ${name} (${rule}) and stores nothing`, async () => {
      const s = setup();
      failed(await create(s, resource), code, rule);
      assert.equal(s.system.testing.snapshot("@schema")?.length ?? 0, 0);
    });
  }

  // Each Resource breaks the named check and every later one, so only the order makes the expected failure.
  test("the order of the checks of D141 and D145: _id, Slug, Fields, Collection, derive, schema, validation", async () => {
    const s = setup();
    failed(await create(s, { schema: null, validation: "loose", extra: 1 }), "INVALID_INPUT", "SCHEMA_CREATE_ID");
    failed(await create(s, { _id: "a.b", schema: null, validation: "loose", extra: 1 }), "INVALID_INPUT", "SCHEMA_COLLECTION");
    const fields = failed(await create(s, { _id: "ghost", schema: null, validation: "loose", extra: 1 }), "INVALID_INPUT", "SCHEMA_RESOURCE_FIELDS");
    assert.match(fields.message, /no Field extra/);
    failed(await create(s, { _id: "ghost", schema: null, validation: "loose" }, { derive: true }), "NOT_FOUND", "SCHEMA_COLLECTION_MISSING");
    failed(await create(s, { _id: "orders", schema: null, validation: "loose" }, { derive: true }), "INVALID_INPUT", "SCHEMA_DERIVE_NO_SCHEMA");
    const schema = failed(await create(s, { _id: "orders", schema: null, validation: "loose" }), "INVALID_INPUT", "SCHEMA_RESOURCE_FIELDS");
    assert.match(schema.message, /^schema must be/);
    const validation = failed(await create(s, { _id: "orders", schema: { $schema: "http://json-schema.org/draft-07/schema#" }, validation: "loose" }), "INVALID_INPUT", "SCHEMA_RESOURCE_FIELDS");
    assert.match(validation.message, /^validation must be/);
  });

  test("a placeholder is not a conflict; a registered schema is (SCHEMA_CREATE_NULL)", async () => {
    const s = setup();
    one(await create(s, { _id: "orders", schema: ID_ONLY }));
    failed(await create(s, { _id: "orders", schema: ID_ONLY }), "CONFLICT", "RES_CONFLICT");
    failed(await s.exec({ operation: "create", collection: "@schema", resources: [{ _id: "users", schema: ID_ONLY }, { _id: "users", schema: ID_ONLY }] }), "CONFLICT", "RES_CONFLICT");
  });

  test("a Collection that does not exist is NOT_FOUND with target collection (SCHEMA_COLLECTION_MISSING)", async () => {
    const s = setup();
    const error = failed(await create(s, { _id: "ghost", schema: ID_ONLY }), "NOT_FOUND", "SCHEMA_COLLECTION_MISSING");
    assert.equal(error.target, "collection");
    assert.equal(await s.provider.collection("ghost", {}), null);
  });

  test("with implicitCollections the Collection is created with the schema (SCHEMA_COLLECTION_CREATE)", async () => {
    const s = setup({ memory: { implicitCollections: true } });
    one(await create(s, { _id: "ghost", schema: ID_ONLY }));
    assert.notEqual(await s.provider.collection("ghost", {}), null);
    assert.equal(s.stored("ghost")?.validation, "lenient");
  });

  test("a schema write that fails creates no Collection: the creation is inside the transaction (D140)", async () => {
    const failWrites = (request: { collection: string }) => (request.collection === "@schema" ? new CrudError("CONFLICT", "simulated") : undefined);
    const s = setup({ memory: { implicitCollections: true, failWrites } });
    failed(await create(s, { _id: "ghost", schema: ID_ONLY }), "CONFLICT");
    assert.equal(await s.provider.collection("ghost", {}), null);
  });
});

describe("written schemas (SCHEMA_DIALECT, SCHEMA_META_SCHEMA, SCHEMA_REF_COLLECTION, SCHEMA_ID_FIELD, SCHEMA_NO_META_FIELD, D142)", () => {
  test("$schema of another dialect is NEGOTIATION with the supported list", async () => {
    const s = setup();
    const error = failed(await create(s, { _id: "orders", schema: withId({}, { $schema: "http://json-schema.org/draft-07/schema#" }) }), "NEGOTIATION", "SCHEMA_DIALECT");
    assert.deepEqual(error.data.supported, [...SUPPORTED_DIALECTS]);
    const embedded = withId({}, { $defs: { x: { $schema: "http://json-schema.org/draft-07/schema" } } });
    failed(await create(s, { _id: "orders", schema: embedded }), "NEGOTIATION", "SCHEMA_DIALECT");
  });

  // Each schema breaks the named check and every later one of D142.
  test("the order of the checks of D142: dialect, meta-schema, ESType compile, refCollection, _id, _meta", async () => {
    const s = setup();
    const money = { estype: "acme.money" };
    const ref = { type: "object", refCollection: "users" };
    const meta = { _meta: { type: "object" } };
    const draft7 = "http://json-schema.org/draft-07/schema#";
    failed(await create(s, { _id: "orders", schema: { $schema: draft7, properties: { n: { type: 5 }, p: money, c: ref, ...meta } } }), "NEGOTIATION", "SCHEMA_DIALECT");
    const units = failed(await create(s, { _id: "orders", schema: { properties: { n: { type: 5 }, p: money, c: ref, ...meta } } }), "INVALID_INPUT", "SCHEMA_META_SCHEMA");
    assert.ok(Array.isArray(units.data.errors) && units.data.estypeCode === undefined);
    const compiled = failed(await create(s, { _id: "orders", schema: { properties: { p: money, c: ref, ...meta } } }), "INVALID_INPUT", "SCHEMA_META_SCHEMA");
    assert.equal(compiled.data.estypeCode, "COMPILE_NO_DEFAULT");
    failed(await create(s, { _id: "orders", schema: { properties: { c: ref, ...meta } } }), "INVALID_INPUT", "SCHEMA_REF_COLLECTION");
    failed(await create(s, { _id: "orders", schema: { properties: meta } }), "INVALID_INPUT", "SCHEMA_ID_FIELD");
    failed(await create(s, { _id: "orders", schema: { properties: { _id: { type: "string" }, ...meta } } }), "INVALID_INPUT", "SCHEMA_NO_META_FIELD");
  });

  test("2020-12 and the ESType dialect are accepted, with or without an empty fragment", async () => {
    for (const dialect of [DRAFT, `${DRAFT}#`, DIALECT_URI, `${DIALECT_URI}#`]) {
      const s = setup();
      one(await create(s, { _id: "orders", schema: withId({}, { $schema: dialect }) }));
    }
  });

  test("a schema that breaks the meta-schema is INVALID_INPUT with the output units", async () => {
    const s = setup();
    const error = failed(await create(s, { _id: "orders", schema: withId({ n: { type: 5 } }) }), "INVALID_INPUT", "SCHEMA_META_SCHEMA");
    const errors = error.data.errors as { keywordLocation: string }[];
    assert.ok(errors.length > 0);
    assert.ok(errors.every((unit) => typeof unit.keywordLocation === "string"));
    failed(await create(s, { _id: "orders", schema: withId({ c: { estype: "rel", refCollection: "not a slug" } }) }), "INVALID_INPUT", "SCHEMA_META_SCHEMA");
    failed(await create(s, { _id: "orders", schema: withId({ n: { dbType: "" } }) }), "INVALID_INPUT", "SCHEMA_META_SCHEMA");
  });

  test("a schema ESType cannot compile is INVALID_INPUT with estypeCode and path", async () => {
    const s = setup();
    const error = failed(await create(s, { _id: "orders", schema: withId({ price: { estype: "acme.money" } }) }), "INVALID_INPUT", "SCHEMA_META_SCHEMA");
    assert.equal(error.data.estypeCode, "COMPILE_NO_DEFAULT");
    assert.deepEqual(error.data.path, ["properties", "price"]);
  });

  // D143 amended: a schema the validator cannot compile would leave its Collection unwritable, so the write refuses it.
  const uncompilable: [string, Record<string, unknown>, string][] = [
    ["an invalid pattern", withId({ n: { type: "string", pattern: "(" } }), "SyntaxError"],
    ["an unresolvable $ref", withId({ n: { $ref: "#/$defs/missing" } }), "MissingRefError"],
    ["a $ref cycle", withId({ n: { $ref: "#/$defs/x" } }, { $defs: { x: { $ref: "#/$defs/x" } } }), "RangeError"],
    ["a nested $id clash", withId({ n: { $id: "https://json-schema.org/draft/2020-12/schema" } }), "Error"],
  ];
  for (const [name, schema, reason] of uncompilable) {
    test(`a schema the validator cannot compile (${name}) is INVALID_INPUT with the reason and stores nothing`, async () => {
      const s = setup();
      const error = failed(await create(s, { _id: "orders", schema }), "INVALID_INPUT", "SCHEMA_META_SCHEMA");
      assert.deepEqual(error.data, { reason });
      assert.equal(s.stored("orders"), undefined);
      one(await s.exec({ operation: "create", collection: "orders", resources: { _id: "o1" } })); // the Collection stays writable
    });
  }

  test("refCollection only with estype rel", async () => {
    const s = setup();
    failed(await create(s, { _id: "orders", schema: withId({ c: { type: "object", refCollection: "users" } }) }), "INVALID_INPUT", "SCHEMA_REF_COLLECTION");
    failed(await create(s, { _id: "orders", schema: withId({}, { $defs: { c: { refCollection: "users" } } }) }), "INVALID_INPUT", "SCHEMA_REF_COLLECTION");
    one(await create(s, { _id: "orders", schema: withId({ c: { type: "object", estype: "rel", refCollection: "users" } }) }));
  });

  test("_id must be described with an explicit type (S59, S60)", async () => {
    const s = setup();
    for (const schema of [true, false, { type: "object" }, { properties: {} }, { properties: { _id: {} } }, { properties: { _id: true } }]) {
      failed(await create(s, { _id: "orders", schema }), "INVALID_INPUT", "SCHEMA_ID_FIELD");
    }
    one(await create(s, { _id: "orders", schema: { properties: { _id: { type: ["string", "integer"] } } } }));
  });

  test("_meta must not be described", async () => {
    const s = setup();
    failed(await create(s, { _id: "orders", schema: withId({ _meta: { type: "object" } }) }), "INVALID_INPUT", "SCHEMA_NO_META_FIELD");
    failed(await create(s, { _id: "orders", schema: withId({}, { required: ["_id", "_meta"] }) }), "INVALID_INPUT", "SCHEMA_NO_META_FIELD");
  });

  test("dbType without provider schema hooks is SCHEMA_INCOMPATIBLE (SCHEMA_DB_TYPE_CLIENT, D148)", async () => {
    const s = setup();
    const error = failed(await create(s, { _id: "orders", schema: withId({ n: { type: "string", dbType: "text" } }) }), "SCHEMA_INCOMPATIBLE", "SCHEMA_DB_TYPE_CLIENT");
    assert.equal(error.data.dbType, "text");
  });

  test("a dbType the Data source does not accept is SCHEMA_INCOMPATIBLE; one it accepts is stored", async () => {
    const s = setup({ memory: { schema: {} } });
    failed(await create(s, { _id: "orders", schema: withId({ n: { type: "string", dbType: "varchar(120)" } }) }), "SCHEMA_INCOMPATIBLE", "SCHEMA_DB_TYPE_CLIENT");
    failed(await create(s, { _id: "orders", schema: withId({}, { $defs: { n: { dbType: "varchar(120)" } } }) }), "SCHEMA_INCOMPATIBLE", "SCHEMA_DB_TYPE_CLIENT");
    const schema = withId({ n: { type: "string", dbType: "text" } });
    assert.deepEqual(one(await create(s, { _id: "orders", schema })).resource.schema, schema); // SCHEMA_DERIVE_EXPLICIT: no inference here
  });

  test("a schema whose recursion branches is INVALID_INPUT with the reason and the place, and nothing is written (SCHEMA_RECURSION_BRANCHING, D326)", async () => {
    const s = setup();
    const node = { type: "object", properties: { child: { allOf: [{ $ref: "#/$defs/node" }, { $ref: "#/$defs/node" }] } } };
    const branching = withId({ child: { $ref: "#/$defs/node" } }, { $defs: { node } });
    const error = failed(await create(s, { _id: "orders", schema: branching }), "INVALID_INPUT", "SCHEMA_RECURSION_BRANCHING");
    assert.equal(error.data.reason, "branching");
    assert.equal(typeof error.data.location, "string");
    failed(await create(s, { _id: "orders", schema: withId({ child: { $ref: "#/$defs/node" } }, { $defs: { node: { type: "object", properties: { child: { anyOf: [{ $ref: "#/$defs/node" }, { $ref: "#/$defs/again" }] } } }, again: { $ref: "#/$defs/node" } } }) }), "INVALID_INPUT", "SCHEMA_RECURSION_BRANCHING");
    assert.equal(s.stored("orders"), undefined);
  });

  test("a schema that recurses along a single path is accepted: a tree, any JSON value (SCHEMA_RECURSION_BRANCHING)", async () => {
    const s = setup();
    const tree = withId({ children: { type: "array", items: { $ref: "#/$defs/node" } } }, { $defs: { node: { type: "object", properties: { children: { type: "array", items: { $ref: "#/$defs/node" } } } } } });
    one(await create(s, { _id: "orders", schema: tree }));
    const json = { anyOf: [{ type: ["null", "boolean", "number", "string"] }, { type: "array", items: { $ref: "#/$defs/json" } }, { type: "object", additionalProperties: { $ref: "#/$defs/json" } }] };
    one(await create(s, { _id: "users", schema: withId({ value: { $ref: "#/$defs/json" } }, { $defs: { json } }) }));
  });
});

describe("JSON Schema keywords round-trip (D141)", () => {
  const SCHEMA = {
    $schema: DRAFT,
    $id: "https://example.com/orders",
    type: "object",
    properties: { _id: { type: "string" }, item: { $ref: "#/$defs/item" }, tags: { type: "array", items: { $ref: "#/$defs/tag" } } },
    $defs: { item: { type: "object", properties: { $price: { type: "number" } } }, tag: { type: "string", enum: ["$a", "@b"] } },
  };

  test("a plain object with $schema, $id, $ref and $defs is stored and returned as sent", async () => {
    const s = setup();
    const { resource } = one(await s.exec({ operation: "create", collection: "@schema", resources: { _id: "orders", schema: SCHEMA }, meta: { input: "json" } }));
    assert.deepEqual(resource.schema, SCHEMA);
    assert.deepEqual(s.stored("orders")?.schema, SCHEMA);
    assert.deepEqual(one(await s.exec({ operation: "get", collection: "@schema", id: "orders" })).resource.schema, SCHEMA);
  });

  test("an UnknownTag ($ref decoded from ECSON) becomes its single-member object", async () => {
    const s = setup();
    const ecson = { ...SCHEMA, properties: { ...SCHEMA.properties, item: new UnknownTag("$ref", "#/$defs/item") } };
    const { resource } = one(await create(s, { _id: "orders", schema: ecson }));
    assert.deepEqual(resource.schema, SCHEMA);
    const top = new UnknownTag("$ref", "#/$defs/x");
    failed(await create(s, { _id: "users", schema: top }), "INVALID_INPUT", "SCHEMA_ID_FIELD"); // an object schema, checked as any
  });

  test("$-prefixed names outside schema are still FIELDS_NO_PREFIXES", async () => {
    const s = setup();
    failed(await create(s, { _id: "orders", schema: ID_ONLY, $x: 1 }), "INVALID_INPUT", "FIELDS_NO_PREFIXES");
    failed(await s.exec({ operation: "create", collection: "orders", resources: { _id: "o1", schema: { $ref: 1 } } }), "INVALID_INPUT", "FIELDS_NO_PREFIXES");
  });
});

describe("replace and patch on @schema (SCHEMA_VERSION, S61, D145)", () => {
  const V2 = withId({ n: { type: "number" } });

  test("replaceById of a placeholder writes the first version, not an upsert", async () => {
    const s = setup();
    const { resource, meta } = one(await s.exec({ operation: "replaceById", collection: "@schema", id: "orders", resource: { schema: ID_ONLY } }));
    assert.equal(meta.upserted, false);
    assert.equal((resource._meta as { version: number }).version, 1);
    assert.deepEqual(resource, s.stored("orders"));
  });

  test("the first version over a placeholder is a creation: version 1 and events.created, no updated (D138)", async () => {
    const s = setup();
    const requests = [
      { operation: "replaceById" as const, collection: "@schema", id: "orders", resource: { schema: ID_ONLY } },
      { operation: "patchById" as const, collection: "@schema", id: "users", patch: merge({ schema: ID_ONLY }) },
    ];
    for (const request of requests) {
      const meta = one(await s.exec(request)).resource._meta as { version: number; events: Record<string, { timestamp: Date }> };
      assert.equal(meta.version, 1, request.operation);
      assert.deepEqual(Object.keys(meta.events), ["created"], request.operation);
      assert.deepEqual(meta.events.created?.timestamp, new Date(NOW));
    }
  });

  test("replaceById of a Collection that does not exist is NOT_FOUND collection", async () => {
    const s = setup();
    failed(await s.exec({ operation: "replaceById", collection: "@schema", id: "ghost", resource: { schema: ID_ONLY } }), "NOT_FOUND", "SCHEMA_COLLECTION_MISSING");
  });

  test("replaceById bumps the version only on a change of schema or validation", async () => {
    const s = setup();
    one(await create(s, { _id: "orders", schema: ID_ONLY }));
    const same = one(await s.exec({ operation: "replaceById", collection: "@schema", id: "orders", resource: { schema: ID_ONLY } }));
    assert.equal((same.resource._meta as { version: number }).version, 1);
    const changed = one(await s.exec({ operation: "replaceById", collection: "@schema", id: "orders", resource: { schema: V2 } }));
    assert.equal((changed.resource._meta as { version: number }).version, 2);
    const strict = one(await s.exec({ operation: "replaceById", collection: "@schema", id: "orders", resource: { schema: V2, validation: "strict" } }));
    assert.equal((strict.resource._meta as { version: number }).version, 3);
  });

  test("replaceByQuery replaces every matched schema, placeholders included", async () => {
    const s = setup();
    one(await create(s, { _id: "orders", schema: ID_ONLY }));
    const { resources, meta } = many(await s.exec({ operation: "replaceByQuery", collection: "@schema", query: { text: "{}" }, resource: { schema: V2 } }));
    assert.equal(meta.matchedCount, 2);
    assert.deepEqual(resources.map((r) => [r._id, (r._meta as { version: number }).version]), [["orders", 2], ["users", 1]]);
  });

  test("patchById of a placeholder writes the first version", async () => {
    const s = setup();
    const { resource } = one(await s.exec({ operation: "patchById", collection: "@schema", id: "orders", patch: merge({ schema: ID_ONLY, validation: "strict" }) }));
    assert.equal(resource.validation, "strict");
    assert.equal((resource._meta as { version: number }).version, 1);
  });

  test("a patch that leaves an invalid schema Resource is INVALID_PATCH", async () => {
    const s = setup();
    failed(await s.exec({ operation: "patchById", collection: "@schema", id: "orders", patch: merge({ validation: "strict" }) }), "INVALID_PATCH", "SCHEMA_RESOURCE_FIELDS");
    one(await create(s, { _id: "orders", schema: ID_ONLY }));
    failed(await s.exec({ operation: "patchById", collection: "@schema", id: "orders", patch: merge({ title: "x" }) }), "INVALID_PATCH", "SCHEMA_RESOURCE_FIELDS");
    failed(await s.exec({ operation: "patchById", collection: "@schema", id: "orders", patch: merge({ schema: null }) }), "INVALID_PATCH", "SCHEMA_RESOURCE_FIELDS");
    failed(await s.exec({ operation: "patchById", collection: "@schema", id: "orders", patch: merge({ schema: { properties: { _id: { type: 1 } } } }) }), "INVALID_INPUT", "SCHEMA_META_SCHEMA");
  });

  test("a patch may set $ keys inside schema", async () => {
    const s = setup();
    one(await create(s, { _id: "orders", schema: ID_ONLY }));
    const ops = [{ op: "add", path: "/schema/$defs", value: { x: { $ref: "#/properties/_id" } } }];
    const { resource } = one(await s.exec({ operation: "patchById", collection: "@schema", id: "orders", patch: { type: "json-patch", ops } }));
    assert.deepEqual((resource.schema as { $defs: unknown }).$defs, { x: { $ref: "#/properties/_id" } });
  });

  test("patchByQuery patches stored schemas and placeholders", async () => {
    const s = setup();
    one(await create(s, { _id: "orders", schema: ID_ONLY }));
    const { resources } = many(await s.exec({ operation: "patchByQuery", collection: "@schema", query: { text: "{}" }, patch: merge({ schema: V2 }) }));
    assert.deepEqual(resources.map((r) => r._id), ["orders", "users"]);
  });
});

describe("clone on @schema (SCHEMA_CLONE_ID, S61)", () => {
  test("with newId copies the schema onto a Collection without one", async () => {
    const s = setup();
    one(await create(s, { _id: "orders", validation: "strict", schema: ID_ONLY }));
    const { resource } = one(await s.exec({ operation: "clone", collection: "@schema", id: "orders", newId: "users" }));
    assert.equal(resource._id, "users");
    assert.equal(resource.validation, "strict");
    assert.deepEqual(resource.schema, ID_ONLY);
    assert.deepEqual(s.stored("users"), resource);
  });

  test("the patch may give the ID of the copy", async () => {
    const s = setup();
    one(await create(s, { _id: "orders", schema: ID_ONLY }));
    one(await s.exec({ operation: "clone", collection: "@schema", id: "orders", patch: merge({ _id: "users" }) }));
    assert.equal(s.stored("users")?._id, "users");
  });

  test("without the ID of the copy is INVALID_INPUT", async () => {
    const s = setup();
    one(await create(s, { _id: "orders", schema: ID_ONLY }));
    failed(await s.exec({ operation: "clone", collection: "@schema", id: "orders" }), "INVALID_INPUT", "SCHEMA_CLONE_ID");
    failed(await s.exec({ operation: "clone", collection: "@schema", id: "orders", patch: merge({ validation: "strict" }) }), "INVALID_INPUT", "SCHEMA_CLONE_ID");
  });

  test("onto a registered schema is CONFLICT; onto a missing Collection NOT_FOUND collection", async () => {
    const s = setup();
    one(await create(s, { _id: "orders", schema: ID_ONLY }));
    one(await create(s, { _id: "users", schema: ID_ONLY }));
    failed(await s.exec({ operation: "clone", collection: "@schema", id: "orders", newId: "users" }), "CONFLICT", "RES_CONFLICT");
    failed(await s.exec({ operation: "clone", collection: "@schema", id: "orders", newId: "ghost" }), "NOT_FOUND", "SCHEMA_COLLECTION_MISSING");
  });

  test("of a placeholder copies schema: null, which is not a schema", async () => {
    const s = setup();
    failed(await s.exec({ operation: "clone", collection: "@schema", id: "orders", newId: "users" }), "INVALID_INPUT", "SCHEMA_RESOURCE_FIELDS");
  });
});

describe("delete on @schema (SCHEMA_DELETE, S61, D145)", () => {
  test("deleteById of a stored schema leaves the placeholder, the Collection and its Resources", async () => {
    const s = setup({ seed: { orders: [{ _id: "o1" }] } });
    one(await create(s, { _id: "orders", schema: ID_ONLY }));
    const result = await s.exec({ operation: "deleteById", collection: "@schema", id: "orders" });
    assert.equal(result.ok && result.meta.modifiedCount, 1);
    assert.equal(s.stored("orders"), undefined);
    assert.deepEqual(one(await s.exec({ operation: "get", collection: "@schema", id: "orders" })).resource, { _id: "orders", schema: null });
    assert.deepEqual(s.provider.testing.snapshot("orders"), [{ _id: "o1" }]);
  });

  test("deleteById of a placeholder succeeds, stores nothing and counts one removal", async () => {
    const s = setup();
    const result = one(await s.exec({ operation: "deleteById", collection: "@schema", id: "orders", meta: { returnPreference: "representation" } }));
    assert.deepEqual(result.resource, { _id: "orders", schema: null });
    assert.equal(result.meta.modifiedCount, 1);
    assert.equal(s.system.testing.snapshot("@schema")?.length ?? 0, 0);
  });

  test("deleteById of a Collection that does not exist is NOT_FOUND", async () => {
    const s = setup();
    failed(await s.exec({ operation: "deleteById", collection: "@schema", id: "ghost" }), "NOT_FOUND", "RES_MATCHING_REQUIRED");
  });

  test("deleteByQuery removes the matched schemas and counts placeholders", async () => {
    const s = setup();
    one(await create(s, { _id: "orders", schema: ID_ONLY }));
    const result = await s.exec({ operation: "deleteByQuery", collection: "@schema", query: { text: "{}" } });
    assert.equal(result.ok && result.meta.modifiedCount, 2);
    assert.equal(s.system.testing.snapshot("@schema")?.length ?? 0, 0);
  });
});

describe("changing a schema touches no Resource of the Collection (SCHEMA_NO_REVALIDATION)", () => {
  test("no primitive of the data provider runs", async () => {
    const s = setup({ system: {}, seed: { orders: [{ _id: "o1", n: "x" }] } });
    const kinds: string[] = [];
    const execute = s.provider.execute.bind(s.provider);
    s.provider.execute = (prepared, ctx) => {
      kinds.push(prepared.request.collection);
      return execute(prepared, ctx);
    };
    one(await create(s, { _id: "orders", validation: "strict", schema: withId({ n: { type: "number" } }) }));
    one(await s.exec({ operation: "replaceById", collection: "@schema", id: "orders", resource: { schema: ID_ONLY } }));
    one(await s.exec({ operation: "deleteById", collection: "@schema", id: "orders" }));
    assert.deepEqual(kinds, []);
    assert.deepEqual(warnings(one(await s.exec({ operation: "get", collection: "orders", id: "o1" })).meta), []);
  });
});
