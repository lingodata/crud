import { assert, harness } from "../../../test-support/harness.ts";
import type { Resource } from "@crud-api/core";
import { createCodec, Rel, type Codec } from "@ecson/core";
import * as ecson from "@ecson/bson";
import { bsonTypeName, fromBson, MONGO_NATIVE_TAGS, prepareDocument, READ_OPTIONS } from "../src/values.ts";
import { cleanup, connect, freshDatabase, skipReason } from "./support.ts";

const { test } = harness(import.meta.url);
const integration = skipReason === undefined ? test : test.skip;
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;

const codec: Codec = createCodec({ types: [ecson.bson] });

/** Every native kind of D192 and D193, plus the JSON values, with the `$type` alias MongoDB reports for each. */
function fixture(): { resource: Resource; types: Record<string, string> } {
  const resource: Resource = {
    int: 1,
    double: 1.5,
    beyondInt32: 2 ** 31,
    negativeZero: -0,
    nan: Number.NaN,
    infinity: Number.POSITIVE_INFINITY,
    negativeInfinity: Number.NEGATIVE_INFINITY,
    long: 2n ** 63n - 1n,
    minLong: -(2n ** 63n),
    date: new Date(0),
    regexp: /a.b/imsu,
    bytes: new Uint8Array([1, 2]),
    dbref: new Rel({ collection: "users", id: "u1" }),
    dbrefOid: new Rel({ collection: "users", id: new ecson.ObjectId("507f1f77bcf86cd799439011") }),
    uri: new Rel("urn:isbn:1"),
    ids: new Rel({ collection: "tags", ids: ["a", 2, new Date(0)] }),
    withData: new Rel({ collection: "users", id: "u1", data: { name: "Ana" } }),
    dotted: new Rel({ collection: "a.b", id: "x" }),
    oid: new ecson.ObjectId("507f1f77bcf86cd799439011"),
    decimal: new ecson.Decimal128("9.99"),
    binary: new ecson.Binary(new Uint8Array([1, 2, 3]), 5),
    uuid: new ecson.Binary(new Uint8Array(16).fill(7), 4),
    timestamp: new ecson.Timestamp({ t: 1, i: 2 }),
    minKey: new ecson.MinKey(),
    maxKey: new ecson.MaxKey(),
    string: "s\u0000t",
    bool: true,
    nothing: null,
    array: [1, "x", [new Date(0)]],
    object: { "a.b": 1, "x y": 2 },
  };
  Object.defineProperty(resource, "__proto__", { value: { n: 1 }, writable: true, enumerable: true, configurable: true });
  const types: Record<string, string> = {
    int: "int",
    double: "double",
    beyondInt32: "double",
    negativeZero: "double",
    nan: "double",
    infinity: "double",
    negativeInfinity: "double",
    long: "long",
    minLong: "long",
    date: "date",
    regexp: "regex",
    bytes: "binData",
    dbref: "object",
    dbrefOid: "object",
    uri: "object",
    ids: "object",
    withData: "object",
    dotted: "object",
    oid: "objectId",
    decimal: "decimal",
    binary: "binData",
    uuid: "binData",
    timestamp: "timestamp",
    minKey: "minKey",
    maxKey: "maxKey",
    string: "string",
    bool: "bool",
    nothing: "null",
    array: "array",
    object: "object",
  };
  Object.defineProperty(types, "__proto__", { value: "object", writable: true, enumerable: true, configurable: true });
  return { resource, types };
}

integration(`values round trip every native kind through MongoDB${suffix}`, async () => {
  const client = await connect();
  try {
    const items = client.db(freshDatabase(client)).collection("items");
    const { resource, types } = fixture();
    const { document, warnings } = prepareDocument(resource, MONGO_NATIVE_TAGS, codec);
    assert.deepEqual(warnings, []);
    await items.insertOne({ _id: "r1" as never, ...document });

    const read = await items.findOne({ _id: "r1" as never }, READ_OPTIONS);
    assert.ok(read !== null);
    const { _id, ...stored } = read;
    assert.equal(_id, "r1");
    const back = fromBson(stored, codec);
    assert.deepEqual(back, resource);
    assert.deepEqual(codec.encode(back), codec.encode(resource));
    assert.ok(Object.is((back as Resource).negativeZero, -0));

    // The $type of each Field as MongoDB reports it, and bsonTypeName of the unpromoted driver value agrees (the driver
    // refuses useBigInt64 without promoteValues, so int64 reads as Long there).
    const names = Object.keys(types);
    const projection: Record<string, unknown> = { _id: 0 };
    names.forEach((name, i) => (projection[`t${i}`] = { $type: { $getField: { field: { $literal: name }, input: "$$ROOT" } } }));
    const [reported] = await items.aggregate([{ $match: { _id: "r1" } }, { $project: projection }]).toArray();
    const raw = await items.findOne({ _id: "r1" as never }, { promoteValues: false, promoteBuffers: false, bsonRegExp: true });
    assert.ok(reported !== undefined && raw !== null);
    names.forEach((name, i) => {
      assert.equal(reported[`t${i}`], types[name], name);
      assert.equal(bsonTypeName(raw[name]), types[name], name);
    });
  } finally {
    await cleanup(client);
  }
});

integration(`values store a downgraded value in its plain JSON form and a 100-level document${suffix}`, async () => {
  const client = await connect();
  try {
    const items = client.db(freshDatabase(client)).collection("items");
    const { document, warnings } = prepareDocument({ r: /x/g, d: new Date(Number.NaN), b: new ecson.Binary(new Uint8Array([1]), 0) }, MONGO_NATIVE_TAGS, codec);
    assert.deepEqual(
      warnings.map((warning) => warning.field),
      ["r", "d", "b"],
    );
    await items.insertOne({ _id: "r2" as never, ...document });
    const read = await items.findOne({ _id: "r2" as never }, { ...READ_OPTIONS, projection: { _id: 0 } });
    assert.deepEqual(fromBson(read, codec), { r: "/x/g", d: null, b: "AQ==" });

    // The deepest document prepareDocument accepts (100 levels) is stored.
    let deep: unknown = 1;
    for (let i = 0; i < 99; i += 1) deep = { a: deep };
    await items.insertOne({ _id: "r3" as never, ...prepareDocument({ v: deep }, MONGO_NATIVE_TAGS, codec).document });
    const deepRead = await items.findOne({ _id: "r3" as never }, { ...READ_OPTIONS, projection: { _id: 0 } });
    assert.deepEqual(fromBson(deepRead, codec), { v: deep });
  } finally {
    await cleanup(client);
  }
});

integration(`values store member names starting with $ escaped, and they read back exactly${suffix}`, async () => {
  const client = await connect();
  try {
    const items = client.db(freshDatabase(client)).collection("items");
    const resource: Resource = {
      ref: new Rel({ collection: "u", id: "1", data: { o: { $ref: "x", $id: 1 } } }),
      rel: new Rel({ collection: "u", id: "1", data: { o: { $rel: "urn:a:1" } } }),
      notUri: new Rel({ collection: "u", id: "1", data: { o: { $rel: "x" } } }),
      schema: { $id: "a", $ref: "b", $defs: { $$x: 1 } },
      pipeline: [{ $match: { a: 1 } }],
    };
    const { document } = prepareDocument(resource, MONGO_NATIVE_TAGS, codec);
    await items.insertOne({ _id: "e1" as never, ...document });
    const read = await items.findOne({ _id: "e1" as never }, { ...READ_OPTIONS, projection: { _id: 0 } });
    assert.deepEqual(fromBson(read, codec), resource);
    assert.deepEqual(codec.encode(fromBson(read, codec)), codec.encode(resource));
    // Stored escaped, never at the top level, so a replacement with the same document is accepted too.
    const raw = (await items.findOne({ _id: "e1" as never }, { projection: { _id: 0, schema: 1, pipeline: 1 } })) as Record<string, unknown>;
    assert.deepEqual(raw, { schema: { $$id: "a", $$ref: "b", $$defs: { $$$x: 1 } }, pipeline: [{ $$match: { a: 1 } }] });
    assert.ok(Object.keys(document).every((name) => !name.startsWith("$")));
    await items.replaceOne({ _id: "e1" as never }, document);
    const replaced = await items.findOne({ _id: "e1" as never }, { ...READ_OPTIONS, projection: { _id: 0 } });
    assert.deepEqual(fromBson(replaced, codec), resource);
  } finally {
    await cleanup(client);
  }
});
