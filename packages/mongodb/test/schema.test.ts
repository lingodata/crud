// D199: Collections whose Data source has its own schema, a `$jsonSchema` validator. Unit tests of the pure hooks (no
// server), then schema writes through a Server with `schema()` and `metadata()` over MongoDB (CRUD_MONGODB_URL): on a
// replica set the validator and the `@schema` Resource change in one command; on a standalone server they cannot.
import { assert, harness } from "../../../test-support/harness.ts";
import { createCrudServer, CrudError, ID_KEY, type CrudServer, type ExecCtx, type OperationRequest, type OperationResult, type PrimitiveRequest, type Resource } from "@crud-api/core";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";
import * as ecson from "@ecson/bson";
import { createCodec, UnknownTag, type Codec } from "@ecson/core";
import { condition } from "@unquery/core";
import { MongoClient, type Document } from "mongodb";
import { createMongoProvider, setupMongoDatabase, type MongoProvider, type MongoProviderOptions } from "../src/index.ts";
import { acceptsDbType, convertValue, DB_TYPES, inferDbType, validatorSchema } from "../src/schema.ts";
import { MONGO_NATIVE_TAGS } from "../src/values.ts";
import { cleanup, close, connect, freshDatabase, skipReason } from "./support.ts";

const { test } = harness(import.meta.url);

/** Whether the server of `CRUD_MONGODB_URL` runs transactions (a replica set or `mongos`). */
async function replicaSet(): Promise<boolean> {
  const client = await connect();
  try {
    const hello = await client.db("admin").command({ hello: 1 });
    return typeof hello.setName === "string" || hello.msg === "isdbgrid";
  } finally {
    await close();
  }
}

const deployment = skipReason === undefined ? ((await replicaSet()) ? "replica set" : "standalone") : undefined;
const replicaSetSkip = skipReason ?? (deployment === "replica set" ? undefined : "needs a replica set");
const standaloneSkip = skipReason ?? (deployment === "standalone" ? undefined : "needs a standalone server");
const onReplicaSet = replicaSetSkip === undefined ? test : test.skip;
const onStandalone = standaloneSkip === undefined ? test : test.skip;
const rs = replicaSetSkip === undefined ? "" : ` (${replicaSetSkip})`;
const sa = standaloneSkip === undefined ? "" : ` (${standaloneSkip})`;

const codec: Codec = createCodec({ types: [ecson.bson] });
const NOW = Date.UTC(2026, 11, 8, 12);

function refused(code: string, rule?: string): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof CrudError, String(error));
    assert.equal(error.code, code, error.message);
    if (rule !== undefined) assert.equal(error.rule, rule, error.message);
    return true;
  };
}

function failed(result: OperationResult, code: string, rule?: string) {
  if (result.ok) throw new assert.AssertionError({ message: `expected ${code}${rule !== undefined ? ` (${rule})` : ""}, got success` });
  assert.equal(result.error.code, code, `${result.error.rule}: ${result.error.message}`);
  if (rule !== undefined) assert.equal(result.error.rule, rule, result.error.message);
  return result.error;
}

function one(result: OperationResult): Resource {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code} ${result.error.rule}: ${result.error.message}`);
  const resources = result.resources;
  return (Array.isArray(resources) ? resources[0] : resources) as Resource;
}

// ---------------------------------------------------------------------------------------------------------------
// Pure hooks (no server).

test("dbType vocabulary: the $jsonSchema bsonType aliases, number included", () => {
  assert.deepEqual(
    [...DB_TYPES].sort(),
    ["array", "binData", "bool", "date", "decimal", "double", "int", "long", "maxKey", "minKey", "null", "number", "object", "objectId", "regex", "string", "timestamp"],
  );
});

test("inferDbType (SCHEMA_DB_TYPE_INFER)", () => {
  assert.equal(inferDbType({ type: "string", estype: "date" }), "date");
  assert.equal(inferDbType({ type: "string", format: "date-time" }), "date");
  assert.equal(inferDbType({ type: "integer", estype: "bigint" }), "long");
  assert.equal(inferDbType({ type: "string" }), "string");
  assert.equal(inferDbType({ type: "integer" }), "number");
  assert.equal(inferDbType({ type: "number" }), "number");
  assert.equal(inferDbType({ type: "boolean" }), "bool");
  assert.equal(inferDbType({ type: "object" }), "object");
  assert.equal(inferDbType({ type: "array" }), "array");
  assert.equal(inferDbType({}), undefined);
  assert.equal(inferDbType({ type: ["string", "null"] }), undefined);
  // Values stored in a form no `type` names: no dbType, so the validator never refuses what the provider stores.
  assert.equal(inferDbType({ type: "string", estype: "regexp" }), undefined);
  assert.equal(inferDbType({ type: "object", estype: "rel" }), undefined);
  assert.equal(inferDbType({ type: "string", format: "date-time", estype: "instant" }), "string"); // stored as its plain JSON text (D192)
});

test("convertValue (SCHEMA_VALUE_NO_ESTYPE): conversions, type checks and INVALID_INPUT", () => {
  const invalid = refused("INVALID_INPUT", "SCHEMA_VALUE_NO_ESTYPE");
  assert.deepEqual(convertValue("date", "2026-12-08T10:00:00Z"), new Date("2026-12-08T10:00:00Z"));
  assert.deepEqual(convertValue("date", 0), new Date(0));
  assert.throws(() => convertValue("date", "2026-02-31T00:00:00Z"), invalid);
  assert.throws(() => convertValue("date", "yesterday"), invalid);
  assert.equal(convertValue("long", "-9223372036854775808"), -(2n ** 63n));
  assert.equal(convertValue("long", 12), 12n);
  assert.throws(() => convertValue("long", "9223372036854775808"), invalid); // outside int64
  assert.throws(() => convertValue("long", 1.5), invalid);
  const decimal = convertValue("decimal", "1.10");
  assert.ok(decimal instanceof UnknownTag && decimal.tag === "$numberDecimal" && decimal.value === "1.10");
  assert.throws(() => convertValue("decimal", "one"), invalid);
  const id = convertValue("objectId", "507F1F77BCF86CD799439011");
  assert.ok(id instanceof UnknownTag && id.tag === "$oid" && id.value === "507f1f77bcf86cd799439011");
  assert.throws(() => convertValue("objectId", "507f"), invalid);
  const kept = new ecson.ObjectId("507f1f77bcf86cd799439011");
  assert.equal(convertValue("objectId", kept), kept);
  // Type checks: as the provider stores the value (D192: integers within int32 are int).
  assert.equal(convertValue("int", 7), 7);
  assert.throws(() => convertValue("int", 2 ** 31), invalid);
  assert.equal(convertValue("double", 1.5), 1.5);
  assert.throws(() => convertValue("double", 1), invalid);
  assert.equal(convertValue("number", 1), 1);
  assert.equal(convertValue("number", 1n), 1n);
  assert.equal(convertValue("string", "a"), "a");
  assert.throws(() => convertValue("string", 1), invalid);
  assert.equal(convertValue("bool", false), false);
  assert.deepEqual(convertValue("object", { a: 1 }), { a: 1 });
  assert.throws(() => convertValue("object", [1]), invalid);
  assert.deepEqual(convertValue("array", [1]), [1]);
  assert.equal(convertValue("null", null), null);
  assert.throws(() => convertValue("null", 0), invalid);
  assert.equal(convertValue("string", null), null); // null fits every Field of the validator
});

test("the vocabulary follows nativeTypes: without $date and $bigint, date and long are neither accepted, inferred nor produced", () => {
  const native = new Set([...MONGO_NATIVE_TAGS].filter((tag) => tag !== "$date" && tag !== "$bigint"));
  const invalid = refused("INVALID_INPUT", "SCHEMA_VALUE_NO_ESTYPE");
  assert.equal(acceptsDbType("date", native), false);
  assert.equal(acceptsDbType("long", native), false);
  assert.equal(acceptsDbType("decimal", native), true);
  assert.equal(acceptsDbType("binData", new Set(["$binary"])), true); // either bytes tag
  assert.equal(acceptsDbType("binData", new Set()), false);
  assert.equal(acceptsDbType("string", new Set()), true);
  // Inferred as their plain JSON form.
  assert.equal(inferDbType({ type: "string", estype: "date" }, native), "string");
  assert.equal(inferDbType({ type: "string", format: "date-time" }, native), "string");
  assert.equal(inferDbType({ type: "integer", estype: "bigint" }, native), "number");
  // Never converted to a value that would be downgraded.
  assert.throws(() => convertValue("date", "2026-12-08T10:00:00Z", native), invalid);
  assert.throws(() => convertValue("long", "12", native), invalid);
  assert.throws(() => convertValue("number", 12n, native), invalid);
  assert.equal(convertValue("number", 12, native), 12);
  assert.throws(() => convertValue("double", -0, new Set()), invalid); // -0 without $number is stored as 0 (int)
  assert.throws(() => convertValue("number", Number.NaN, new Set()), invalid);
  assert.ok(Object.is(convertValue("double", -0), -0));
  // Values downgraded whatever the tags (D192) are of no BSON dbType.
  assert.throws(() => convertValue("regex", /a/g), invalid);
  assert.ok(convertValue("regex", /a/i) instanceof RegExp);
  assert.throws(() => convertValue("binData", new ecson.Binary(new Uint8Array([1]), 0)), invalid);
  assert.throws(() => validatorSchema({ properties: { born: { type: "string", dbType: "date" } } }, native), refused("SCHEMA_INCOMPATIBLE", "SCHEMA_DB_TYPE_CLIENT"));
});

test("acceptsDbType refuses a dbType that contradicts the Field's estype (SCHEMA_DB_TYPE_CLIENT)", async () => {
  const offline = new MongoClient("mongodb://127.0.0.1:1", { serverSelectionTimeoutMS: 1 });
  const provider = await createMongoProvider({ client: offline, database: "x", transactions: false });
  const hooks = provider.schema;
  assert.ok(hooks !== undefined);
  assert.equal(hooks.acceptsDbType("date", { type: "string", estype: "date" }), true);
  assert.equal(hooks.acceptsDbType("string", { type: "string", estype: "date" }), false);
  assert.equal(hooks.acceptsDbType("number", { type: "integer", estype: "bigint" }), true);
  assert.equal(hooks.acceptsDbType("string", { type: "integer", estype: "bigint" }), false);
  assert.equal(hooks.acceptsDbType("object", { type: "object", estype: "rel" }), true); // not listed: any dbType
  assert.equal(hooks.acceptsDbType("varchar", {}), false);
  assert.throws(
    () => provider.prepare({ kind: "applySchema", collection: "a", key: ID_KEY, schema: { properties: { at: { type: "string", estype: "date", dbType: "string" } } } }, { warn: () => {} }),
    refused("SCHEMA_INCOMPATIBLE", "SCHEMA_DB_TYPE_CLIENT"),
  );
  const narrow = await createMongoProvider({ client: offline, database: "x", transactions: false, nativeTypes: ["$number"] });
  assert.equal(narrow.schema?.acceptsDbType("date", {}), false);
  assert.equal(narrow.schema?.inferDbType({ type: "string", format: "date-time" }), "string");
  assert.throws(() => narrow.schema?.convertValue("date", 0), refused("INVALID_INPUT", "SCHEMA_VALUE_NO_ESTYPE"));
});

test("validatorSchema: top-level dbTypes as [dbType, null], _id and nested properties left out; dry run SCHEMA_DB_TYPE_CLIENT", () => {
  const written = {
    type: "object",
    properties: {
      _id: { type: "string", dbType: "string" },
      name: { type: "string", dbType: "string" },
      age: { type: "integer", dbType: "number" },
      tags: { type: "array" },
      address: { type: "object", dbType: "object", properties: { city: { type: "string", dbType: "string" } } },
      gone: { type: "null", dbType: "null" },
    },
    required: ["name"],
    additionalProperties: false,
  };
  assert.deepEqual(validatorSchema(written), {
    bsonType: "object",
    properties: {
      name: { bsonType: ["string", "null"] },
      age: { bsonType: ["number", "null"] },
      address: { bsonType: ["object", "null"] },
      gone: { bsonType: ["null"] },
    },
  });
  assert.throws(() => validatorSchema({ properties: { n: { dbType: "varchar(9)" } } }), (error: unknown) => {
    refused("SCHEMA_INCOMPATIBLE", "SCHEMA_DB_TYPE_CLIENT")(error);
    assert.deepEqual((error as CrudError).data, { field: "n", dbType: "varchar(9)" });
    return true;
  });
});

test("a find on @schema with a filter is UNSUPPORTED in prepare (the union read takes none)", async () => {
  const offline = new MongoClient("mongodb://127.0.0.1:1", { serverSelectionTimeoutMS: 1 });
  const provider = await createMongoProvider({ client: offline, database: "x", transactions: false });
  const find: PrimitiveRequest = {
    kind: "find",
    collection: "@schema",
    key: ID_KEY,
    filter: condition(["_id"], "eq", "a"),
    sort: [],
    projection: null,
    page: { kind: "offset", offset: 0, limit: null },
    count: false,
  };
  assert.throws(() => provider.prepare(find, { warn: () => {}, codec }), refused("UNSUPPORTED"));
  assert.ok(provider.prepare({ ...find, collection: "orders" }, { warn: () => {}, codec })); // other Collections take filters
  assert.throws(() => provider.prepare({ kind: "applySchema", collection: "a", key: ID_KEY, schema: { properties: { n: { dbType: "text" } } } }, { warn: () => {} }), refused("SCHEMA_INCOMPATIBLE", "SCHEMA_DB_TYPE_CLIENT"));
  assert.equal(typeof provider.schema?.ownSchema, "function"); // always present
});

// ---------------------------------------------------------------------------------------------------------------
// Through a Server (schema() and metadata()).

interface Rig {
  readonly client: MongoClient;
  readonly database: string;
  readonly provider: MongoProvider;
  readonly server: CrudServer;
  readonly exec: (request: OperationRequest) => Promise<OperationResult>;
  /** The options of the MongoDB collection (`listCollections`), or undefined when it does not exist. */
  readonly options: (name: string) => Promise<Document | undefined>;
  /** The documents of the `@schema` MongoDB collection. */
  readonly stored: () => Promise<Document[]>;
}

async function rig(options: Partial<MongoProviderOptions> = {}): Promise<Rig> {
  const client = await connect();
  const database = freshDatabase(client);
  const provider = await createMongoProvider({ client, database, ownSchema: ["accounts", "people"], ...options });
  const server = createCrudServer({ provider, extensions: [schema(), metadata()], codec, clock: () => NOW });
  const db = client.db(database);
  return {
    client,
    database,
    provider,
    server,
    exec: (request) => server.execute(request),
    options: async (name) => ((await db.listCollections({ name }).toArray())[0] as { options?: Document } | undefined)?.options,
    stored: () => db.collection("@schema").find({}).toArray(),
  };
}

const SENT = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    _id: { type: "string" },
    name: { type: "string" },
    age: { type: "integer" },
    born: { type: "string", format: "date-time" },
    home: { $ref: "#/$defs/place" },
  },
  $defs: { place: { type: "object", properties: { city: { type: "string" } } } },
};

const INFERRED = {
  ...SENT,
  properties: {
    _id: { type: "string", dbType: "string" },
    name: { type: "string", dbType: "string" },
    age: { type: "integer", dbType: "number" },
    born: { type: "string", format: "date-time", dbType: "date" },
    home: { $ref: "#/$defs/place" },
  },
};

const VALIDATOR = {
  bsonType: "object",
  properties: { name: { bsonType: ["string", "null"] }, age: { bsonType: ["number", "null"] }, born: { bsonType: ["date", "null"] } },
};

const createSchema = (s: Rig, resource: Resource, params?: OperationRequest["params"]) =>
  s.exec({ operation: "create", collection: "@schema", resources: resource, ...(params !== undefined ? { params } : {}) });

const ctx = (): ExecCtx => ({ warn: () => {}, codec });

onReplicaSet(`a schema write of an own-schema Collection sets the validator and keeps its @schema Resource in it${rs}`, async () => {
  const s = await rig();
  try {
    const created = one(await createSchema(s, { _id: "accounts", validation: "lenient", schema: SENT }));
    assert.deepEqual(created.schema, INFERRED);
    assert.equal(created.validation, "strict"); // SCHEMA_FORCED_STRICT
    // The collection did not exist: created by the command, with the validator.
    const options = await s.options("accounts");
    assert.deepEqual(options?.validator?.$jsonSchema, VALIDATOR);
    assert.equal(options?.validationLevel, "strict");
    assert.equal(options?.validationAction, "error");
    assert.equal(options?.validator?.$comment?._id, "accounts");
    assert.equal(options?.validator?.$comment?.schema?.$$schema, SENT.$schema); // `$` names escaped (D204)
    assert.deepEqual((await setupMongoDatabase(s.client.db(s.database))).conflicts, []); // D322: the provider's own validator never diverges
    assert.deepEqual(await s.stored(), []); // never in the @schema collection

    const got = one(await s.exec({ operation: "get", collection: "@schema", id: "accounts" }));
    assert.deepEqual(got, created);
    assert.equal((got._meta as { version: number }).version, 1);
    const listed = await s.exec({ operation: "list", collection: "@schema" });
    assert.ok(listed.ok);
    assert.deepEqual((listed.resources as Resource[]).find((resource) => resource._id === "accounts"), created);

    // A second write changes the existing collection's validator (collMod): name becomes optional text, age a long.
    const next = { ...SENT, properties: { ...SENT.properties, age: { type: "integer", estype: "bigint" } } };
    const replaced = one(await s.exec({ operation: "replaceById", collection: "@schema", id: "accounts", resource: { schema: next } }));
    assert.equal((replaced._meta as { version: number }).version, 2);
    assert.deepEqual((await s.options("accounts"))?.validator?.$jsonSchema.properties.age, { bsonType: ["long", "null"] });
    assert.deepEqual(one(await s.exec({ operation: "get", collection: "@schema", id: "accounts" })), replaced);

    // Writes on the Collection: values converted to the dbType (SCHEMA_VALUE_NO_ESTYPE) and stored natively.
    one(await s.exec({ operation: "create", collection: "accounts", resources: { _id: "a1", name: "Ana", age: 7, born: "2000-01-02T03:04:05Z" }, meta: { input: "json" } }));
    const raw = await s.client.db(s.database).collection("accounts").findOne({ _id: "a1" as never });
    assert.ok(raw?.born instanceof Date);
  } finally {
    await cleanup(s.client);
  }
});

onReplicaSet(`a stored document whose Field does not fit the new dbType fails SCHEMA_INCOMPATIBLE, changing nothing${rs}`, async () => {
  const s = await rig();
  try {
    // `people` exists with data before its first schema.
    one(await s.exec({ operation: "create", collection: "people", resources: [{ _id: "p3", name: true }, { _id: "p1", name: "Ana", age: 3 }, { _id: "p2", name: "Bo", age: "old" }] }));
    // Several documents do not fit: the first by `_id` is named.
    const error = failed(await createSchema(s, { _id: "people", schema: SENT }), "SCHEMA_INCOMPATIBLE", "SCHEMA_SOURCE_INCOMPATIBLE");
    assert.deepEqual(error.data, { field: "age", dbType: "number", id: "p2" });
    one(await s.exec({ operation: "deleteById", collection: "people", id: "p3" }));
    assert.equal((await s.options("people"))?.validator, undefined);
    assert.deepEqual(await s.stored(), []);
    assert.equal(one(await s.exec({ operation: "get", collection: "@schema", id: "people" })).schema, null); // still a placeholder

    // Once the data fits, the schema applies; a later incompatible change leaves validator and Resource as they were.
    one(await s.exec({ operation: "replaceById", collection: "people", id: "p2", resource: { name: "Bo", age: 4 } }));
    const first = one(await createSchema(s, { _id: "people", schema: SENT }));
    const before = await s.options("people");
    const next = { ...SENT, properties: { ...SENT.properties, name: { type: "boolean" } } };
    const again = failed(await s.exec({ operation: "replaceById", collection: "@schema", id: "people", resource: { schema: next } }), "SCHEMA_INCOMPATIBLE", "SCHEMA_SOURCE_INCOMPATIBLE");
    assert.deepEqual(again.data, { field: "name", dbType: "bool", id: "p1" });
    assert.deepEqual(await s.options("people"), before);
    assert.deepEqual(one(await s.exec({ operation: "get", collection: "@schema", id: "people" })), first);
  } finally {
    await cleanup(s.client);
  }
});

onReplicaSet(`the Data source enforces the validator; deriveSchema reflects it; deleting fails SCHEMA_SOURCE_DELETE${rs}`, async () => {
  const s = await rig();
  try {
    one(await createSchema(s, { _id: "accounts", schema: SENT }));
    // A write that bypasses the Schema extension (the provider itself) is refused by MongoDB.
    const insert: PrimitiveRequest = { kind: "insert", collection: "accounts", key: ID_KEY, resources: [{ _id: "x", name: 5 }] };
    await assert.rejects(s.provider.execute(s.provider.prepare(insert, ctx()), ctx()), (error: unknown) => {
      refused("INVALID_INPUT")(error);
      assert.deepEqual((error as CrudError).data, { id: "x" });
      return true;
    });
    assert.equal(await s.client.db(s.database).collection("accounts").countDocuments(), 0);

    assert.deepEqual(await s.provider.schema?.deriveSchema?.("accounts", {}), {
      type: "object",
      properties: {
        _id: { type: "string", dbType: "string" },
        name: { type: "string", dbType: "string" },
        age: { type: "number", dbType: "number" },
        born: { type: "string", format: "date-time", dbType: "date" },
      },
    });
    assert.equal(await s.provider.schema?.deriveSchema?.("orders", {}), null); // no validator
    const derived = one(await s.exec({ operation: "replaceById", collection: "@schema", id: "accounts", resource: {}, params: { derive: true } }));
    assert.deepEqual(derived.schema, await s.provider.schema?.deriveSchema?.("accounts", {}));

    failed(await s.exec({ operation: "deleteById", collection: "@schema", id: "accounts" }), "UNSUPPORTED", "SCHEMA_SOURCE_DELETE");
    // The provider refuses too: it never drops a validator.
    const remove: PrimitiveRequest = { kind: "remove", collection: "@schema", key: ID_KEY, ids: ["accounts"] };
    await assert.rejects(s.provider.execute(s.provider.prepare(remove, ctx()), ctx()), refused("UNSUPPORTED", "SCHEMA_SOURCE_DELETE"));
    assert.equal((await s.options("accounts"))?.validator?.$comment?._id, "accounts");
  } finally {
    await cleanup(s.client);
  }
});

onReplicaSet(`a Collection without its own schema keeps its @schema Resource in the @schema collection${rs}`, async () => {
  const s = await rig();
  try {
    assert.equal(await s.provider.schema?.ownSchema("orders", {}), false);
    const orders = one(await createSchema(s, { _id: "orders", schema: { type: "object", properties: { _id: { type: "string" }, n: { type: "integer" } } } }));
    assert.equal(orders.validation, "lenient");
    assert.deepEqual((await s.options("orders"))?.validator, undefined);
    assert.deepEqual((await s.stored()).map((document) => document._id), ["orders"]);
    one(await createSchema(s, { _id: "accounts", schema: SENT }));
    // Both sources in one read, in `_id` order.
    const listed = await s.exec({ operation: "list", collection: "@schema", params: { fields: "_id" } });
    assert.ok(listed.ok);
    assert.deepEqual((listed.resources as Resource[]).map((resource) => resource._id), ["accounts", "orders"]);
    one(await s.exec({ operation: "deleteById", collection: "@schema", id: "orders" }));
    assert.deepEqual(await s.stored(), []);
  } finally {
    await cleanup(s.client);
  }
});

onReplicaSet(`a validator another tool set makes a Collection own-schema; two own-schema Collections in one write are UNSUPPORTED${rs}`, async () => {
  const s = await rig({ ownSchema: [] });
  try {
    await s.client.db(s.database).createCollection("tools", { validator: { $jsonSchema: { bsonType: "object", properties: { n: { bsonType: "int" } } } } });
    assert.equal(await s.provider.schema?.ownSchema("tools", {}), true);
    assert.deepEqual(await s.provider.schema?.deriveSchema?.("tools", {}), { type: "object", properties: { _id: { type: "string", dbType: "string" }, n: { type: "integer", dbType: "int" } } });
    assert.equal(one(await s.exec({ operation: "get", collection: "@schema", id: "tools" })).schema, null); // no Resource kept yet
    await s.client.db(s.database).createCollection("more", { validator: { $jsonSchema: { bsonType: "object" } } });
    const both = [
      { _id: "tools", schema: { type: "object", properties: { _id: { type: "string" } } } },
      { _id: "more", schema: { type: "object", properties: { _id: { type: "string" } } } },
    ];
    const before = [await s.options("tools"), await s.options("more")];
    failed(await s.exec({ operation: "create", collection: "@schema", resources: both }), "UNSUPPORTED", "SCHEMA_SOURCE_APPLY");
    assert.deepEqual([await s.options("tools"), await s.options("more")], before);
    one(await createSchema(s, both[0] as Resource));
    assert.deepEqual((await s.options("tools"))?.validator?.$jsonSchema, { bsonType: "object", properties: {} });
  } finally {
    await cleanup(s.client);
  }
});

onReplicaSet(`an own-schema write with another write in one transaction is UNSUPPORTED, changing nothing${rs}`, async () => {
  const s = await rig();
  try {
    const mixed = [
      { _id: "accounts", schema: SENT },
      { _id: "orders", schema: { type: "object", properties: { _id: { type: "string" } } } },
    ];
    failed(await s.exec({ operation: "create", collection: "@schema", resources: mixed }), "UNSUPPORTED", "SCHEMA_SOURCE_APPLY");
    assert.equal(await s.options("accounts"), undefined);
    assert.deepEqual(await s.stored(), []);
    // Inside a transaction, the provider refuses it too.
    const transaction = s.provider.transaction;
    assert.ok(transaction !== undefined);
    await assert.rejects(
      transaction(async (tx) => {
        await tx.createCollection?.("accounts", {});
        await tx.execute(tx.prepare({ kind: "applySchema", collection: "accounts", key: ID_KEY, schema: INFERRED }, ctx()), ctx());
        await tx.execute(tx.prepare({ kind: "insert", collection: "@schema", key: ID_KEY, resources: [{ _id: "accounts", validation: "strict", schema: INFERRED }] }, ctx()), ctx());
        await tx.execute(tx.prepare({ kind: "insert", collection: "orders", key: ID_KEY, resources: [{ _id: "o1" }] }, ctx()), ctx());
      }, {}),
      refused("UNSUPPORTED", "SCHEMA_SOURCE_APPLY"),
    );
    assert.equal(await s.options("accounts"), undefined);
    assert.equal(await s.options("orders"), undefined);
    // Outside a transaction, applySchema and the write of the Resource are refused.
    await assert.rejects(s.provider.execute(s.provider.prepare({ kind: "applySchema", collection: "accounts", key: ID_KEY, schema: INFERRED }, ctx()), ctx()), refused("UNSUPPORTED", "SCHEMA_SOURCE_APPLY"));
    const write: PrimitiveRequest = { kind: "insert", collection: "@schema", key: ID_KEY, resources: [{ _id: "accounts", schema: INFERRED }] };
    await assert.rejects(s.provider.execute(s.provider.prepare(write, ctx()), ctx()), refused("UNSUPPORTED", "SCHEMA_SOURCE_APPLY"));
  } finally {
    await cleanup(s.client);
  }
});

onReplicaSet(`with nativeTypes lacking $date and $bigint, schema writes and Resource writes keep working${rs}`, async () => {
  const s = await rig({ nativeTypes: [...MONGO_NATIVE_TAGS].filter((tag) => tag !== "$date" && tag !== "$bigint") });
  try {
    const sent = { type: "object", properties: { _id: { type: "string" }, born: { type: "string", format: "date-time" }, at: { type: "string", estype: "date" }, big: { type: "integer", estype: "bigint" } } };
    const created = one(await createSchema(s, { _id: "accounts", schema: sent }));
    const properties = (created.schema as { properties: Record<string, { dbType?: string }> }).properties;
    assert.deepEqual([properties.born?.dbType, properties.at?.dbType, properties.big?.dbType], ["string", "string", "number"]);
    assert.deepEqual((await s.options("accounts"))?.validator?.$jsonSchema.properties, {
      born: { bsonType: ["string", "null"] },
      at: { bsonType: ["string", "null"] },
      big: { bsonType: ["number", "null"] },
    });
    // The values the provider stores in their plain JSON form fit the validator.
    one(await s.exec({ operation: "create", collection: "accounts", resources: { _id: "a1", born: "2000-01-02T03:04:05Z", at: "2000-01-02T03:04:05Z", big: 12 }, meta: { input: "json" } }));
    const raw = await s.client.db(s.database).collection("accounts").findOne({ _id: "a1" as never });
    assert.equal(typeof raw?.born, "string");
    assert.equal(typeof raw?.at, "string");
    // A client dbType the configuration cannot store is refused when the schema is written.
    const dated = { type: "object", properties: { _id: { type: "string" }, born: { type: "string", format: "date-time", dbType: "date" } } };
    failed(await s.exec({ operation: "replaceById", collection: "@schema", id: "accounts", resource: { schema: dated } }), "SCHEMA_INCOMPATIBLE", "SCHEMA_DB_TYPE_CLIENT");
  } finally {
    await cleanup(s.client);
  }
});

onReplicaSet(`a Collection that becomes own-schema after its schema was stored: its next write moves the Resource into the validator${rs}`, async () => {
  const s = await rig({ ownSchema: [] });
  const db = s.client.db(s.database);
  try {
    const plain = { type: "object", properties: { _id: { type: "string" }, n: { type: "integer" } } };
    const first = one(await createSchema(s, { _id: "tools", schema: plain }));
    assert.deepEqual((await s.stored()).map((document) => document._id), ["tools"]);
    // Another tool sets a validator: `tools` now has its own schema, its Resource is still in the collection.
    await db.command({ collMod: "tools", validator: { $jsonSchema: { bsonType: "object" } } });
    assert.deepEqual(one(await s.exec({ operation: "get", collection: "@schema", id: "tools" })), first);
    failed(await createSchema(s, { _id: "tools", schema: plain }), "CONFLICT");
    failed(await s.exec({ operation: "deleteById", collection: "@schema", id: "tools" }), "UNSUPPORTED", "SCHEMA_SOURCE_DELETE");

    const replaced = one(await s.exec({ operation: "replaceById", collection: "@schema", id: "tools", resource: { schema: plain } }));
    assert.equal((replaced._meta as { version: number }).version, 2);
    assert.deepEqual(replaced.schema, { ...plain, properties: { _id: { type: "string", dbType: "string" }, n: { type: "integer", dbType: "number" } } });
    assert.deepEqual(await s.stored(), []); // moved into the validator
    assert.equal((await s.options("tools"))?.validator?.$comment?._meta?.version, 2);
    assert.deepEqual(one(await s.exec({ operation: "get", collection: "@schema", id: "tools" })), replaced);

    // Should the removal of the old document have failed, reads still prefer the validator: no duplicate.
    await db.collection("@schema").insertOne({ _id: "tools" as never, validation: "lenient", schema: plain });
    assert.deepEqual(one(await s.exec({ operation: "get", collection: "@schema", id: "tools" })), replaced);
    const listed = await s.exec({ operation: "list", collection: "@schema" });
    assert.ok(listed.ok);
    assert.deepEqual(listed.resources, [replaced]);
  } finally {
    await cleanup(s.client);
  }
});

onReplicaSet(`testing: seed and snapshot of @schema hold the Resources kept in validators, in _id order${rs}`, async () => {
  const s = await rig({ ownSchema: [], testing: true });
  const db = s.client.db(s.database);
  try {
    const testing = s.provider.testing;
    assert.ok(testing !== undefined);
    await db.createCollection("tools", { validator: { $jsonSchema: { bsonType: "object", properties: { n: { bsonType: ["int", "null"] } } } }, validationLevel: "moderate" });
    const tools = { _id: "tools", validation: "strict", schema: { type: "object", properties: { _id: { type: "string" }, n: { type: "integer", dbType: "int" } } } };
    const orders = { _id: "orders", validation: "lenient", schema: { type: "object", properties: { _id: { type: "string" } } } };
    const zebra = { _id: "zebra", validation: "lenient", schema: { type: "object", properties: { _id: { type: "string" } } } };
    await testing.seed("@schema", [zebra, tools, orders]);
    // `tools` kept in its validator (its `$jsonSchema` and level unchanged), the others in the collection.
    const options = await s.options("tools");
    assert.deepEqual(options?.validator?.$jsonSchema, { bsonType: "object", properties: { n: { bsonType: ["int", "null"] } } });
    assert.equal(options?.validationLevel, "moderate");
    assert.equal(options?.validator?.$comment?._id, "tools");
    assert.deepEqual((await s.stored()).map((document) => document._id).sort(), ["orders", "zebra"]);
    assert.deepEqual(await testing.snapshot("@schema"), [orders, tools, zebra]);
    // The same as a find on `@schema`.
    assert.deepEqual(one(await s.exec({ operation: "get", collection: "@schema", id: "tools" })), tools);
  } finally {
    await cleanup(s.client);
  }
});

onReplicaSet(`the union read of @schema pages, counts and projects across both sources${rs}`, async () => {
  const s = await rig({ maxLimit: 1, ownSchema: [] });
  const db = s.client.db(s.database);
  try {
    const id = { type: "object", properties: { _id: { type: "string" } } };
    for (const name of ["beta", "delta"]) await db.createCollection(name, { validator: { $jsonSchema: { bsonType: "object" } } });
    for (const name of ["alpha", "beta", "gamma", "delta"]) one(await createSchema(s, { _id: name, schema: id }));
    assert.deepEqual((await s.stored()).map((document) => document._id).sort(), ["alpha", "gamma"]);
    // The Schema extension reads page after page (maxLimit 1).
    const listed = await s.exec({ operation: "list", collection: "@schema", params: { fields: "_id" } });
    assert.ok(listed.ok);
    assert.deepEqual((listed.resources as Resource[]).map((resource) => resource._id), ["alpha", "beta", "delta", "gamma"]);
    // The primitive itself: offset pages with a count, cursor pages.
    const base = { kind: "find", collection: "@schema", key: ID_KEY, filter: null, sort: [{ path: ["_id"], direction: "asc" }], projection: null, count: true } as const;
    const find = async (page: Extract<PrimitiveRequest, { kind: "find" }>["page"]) => {
      const result = await s.provider.execute(s.provider.prepare({ ...base, page }, ctx()), ctx());
      assert.equal(result.kind, "find");
      return result as Extract<typeof result, { kind: "find" }>;
    };
    const second = await find({ kind: "offset", offset: 1, limit: 1 });
    assert.deepEqual([second.resources.map((resource) => resource._id), second.matchedCount], [["beta"], 4]);
    const ids: unknown[] = [];
    for (let cursor: string | null = null, i = 0; i < 5; i++) {
      const page = await find({ kind: "cursor", cursor, limit: 1 });
      ids.push(...page.resources.map((resource) => resource._id));
      cursor = page.nextCursor ?? null;
      if (cursor === null) break;
    }
    assert.deepEqual(ids, ["alpha", "beta", "delta", "gamma"]);
    // findByIds over both sources, with a projection, in request order.
    const byIds = await s.provider.execute(
      s.provider.prepare({ kind: "findByIds", collection: "@schema", key: ID_KEY, ids: ["delta", "alpha", "nope"], projection: { include: [["_id"], ["validation"]], exclude: [] } }, ctx()),
      ctx(),
    );
    assert.deepEqual(byIds, { kind: "findByIds", resources: [{ _id: "delta", validation: "strict" }, { _id: "alpha", validation: "lenient" }] });
  } finally {
    await cleanup(s.client);
  }
});

onReplicaSet(`testing: snapshot of @schema without a seed, after a first own-schema write on a fresh database${rs}`, async () => {
  const s = await rig({ testing: true });
  try {
    const testing = s.provider.testing;
    assert.ok(testing !== undefined);
    assert.deepEqual(await testing.snapshot("@schema"), []);
    const created = one(await createSchema(s, { _id: "accounts", schema: SENT }));
    const names = (await s.client.db(s.database).listCollections({}, { nameOnly: true }).toArray()).map((entry) => entry.name);
    assert.ok(!names.includes("@schema"), "the first own-schema write creates only the validator");
    const listed = await s.exec({ operation: "list", collection: "@schema" });
    assert.ok(listed.ok);
    assert.deepEqual(listed.resources, [created]);
    assert.deepEqual(await testing.snapshot("@schema"), [created]);
  } finally {
    await cleanup(s.client);
  }
});

onReplicaSet(`the union read of @schema orders ties by _id, whichever source holds each Resource${rs}`, async () => {
  const s = await rig({ ownSchema: ["beta"] });
  try {
    const id = { type: "object", properties: { _id: { type: "string" } } };
    // `zeta` and `alpha` in the collection, `beta` in its validator; `zeta` and `beta` tie on `validation`.
    one(await createSchema(s, { _id: "zeta", validation: "strict", schema: id }));
    one(await createSchema(s, { _id: "alpha", schema: id }));
    one(await createSchema(s, { _id: "beta", schema: id }));
    const base = { kind: "find", collection: "@schema", key: ID_KEY, filter: null, sort: [{ path: ["validation"], direction: "asc" }], projection: null, count: false } as const;
    const page = async (offset: number) => {
      const result = await s.provider.execute(s.provider.prepare({ ...base, page: { kind: "offset", offset, limit: 1 } }, ctx()), ctx());
      return result.kind === "find" ? result.resources.map((resource) => resource._id) : [];
    };
    assert.deepEqual([...(await page(0)), ...(await page(1)), ...(await page(2))], ["alpha", "beta", "zeta"]);
  } finally {
    await cleanup(s.client);
  }
});

onStandalone(`on a standalone server the schema write of an own-schema Collection fails UNSUPPORTED, changing nothing${sa}`, async () => {
  const s = await rig();
  try {
    assert.equal(s.provider.transaction, undefined);
    failed(await createSchema(s, { _id: "accounts", schema: SENT }), "UNSUPPORTED", "SCHEMA_SOURCE_APPLY");
    assert.equal(await s.options("accounts"), undefined);
    assert.deepEqual(await s.stored(), []);
    // Other Collections are not affected.
    one(await createSchema(s, { _id: "orders", schema: { type: "object", properties: { _id: { type: "string" } } } }));
    assert.deepEqual((await s.stored()).map((document) => document._id), ["orders"]);
  } finally {
    await cleanup(s.client);
  }
});
