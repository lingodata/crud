import { assert, harness } from "../../../test-support/harness.ts";
import { crossesArray, CrudError, getPath, type Resource, type SortKey, type SortPath } from "@crud-api/core";
import * as ecson from "@ecson/bson";
import { createCodec, Rel, type Codec } from "@ecson/core";
import { MISSING } from "@unquery/core";
import { crossesArrayExpression, MAX_NATIVE_KEYS, NATIVE_RANKS, NON_NATIVE_RANK, planSort, rankExpression, resolveExpression } from "../src/sort.ts";
import { fromBson, prepareDocument, READ_OPTIONS, MONGO_NATIVE_TAGS } from "../src/values.ts";
import { cleanup, connect, freshDatabase, skipReason } from "./support.ts";

const { test } = harness(import.meta.url);
const integration = skipReason === undefined ? test : test.skip;
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;

const codec: Codec = createCodec({ types: [ecson.bson] });
const key = (path: SortPath): SortKey => ({ path, direction: "asc" });

test("planSort: native for native ranks, in memory up to the limit, else UNSUPPORTED (SORTING_TYPES)", () => {
  const keys = [key(["a"]), key(["_id"])];
  assert.deepEqual(planSort(keys, { n: 5, ranks: [[0, 1, 2, 6, 7, 8], [2]] }, 0), { kind: "native" });
  assert.deepEqual(planSort(keys, { n: 5, ranks: [[1, NON_NATIVE_RANK], [2]] }, 5), { kind: "memory" });
  assert.throws(
    () => planSort(keys, { n: 6, ranks: [[1, NON_NATIVE_RANK], [2]] }, 5),
    (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && error.rule === "SORTING_TYPES" && /\ba\b/.test(error.message),
  );
  // More keys than MongoDB's $sort takes (two fields each, plus the tie-break): in memory.
  const many = Array.from({ length: MAX_NATIVE_KEYS + 1 }, (_, i) => key([`f${i}`]));
  assert.deepEqual(planSort(many, { n: 1, ranks: many.map(() => [1]) }, 1), { kind: "memory" });
  assert.throws(() => planSort(many, { n: 2, ranks: many.map(() => [1]) }, 1), (error: unknown) => error instanceof CrudError && error.rule === "SORTING_TYPES");
  assert.deepEqual([...NATIVE_RANKS].sort(), [0, 1, 2, 6, 7, 8]);
});

/** Values of every kind the provider stores, with each BSON type MongoDB sorts differently from the spec. */
function documents(): Resource[] {
  return [
    { _id: "obj", a: { b: 1, "c.d": 2, $x: 3, "": 8, e: [{ f: 4 }, { f: 5 }] } },
    { _id: "empty", "": { "": [10] } },
    { _id: "arr", a: [{ b: 1 }, { b: 2 }] },
    { _id: "nested", a: { e: { f: 6 } } },
    { _id: "deep", a: [[{ b: 9 }]] },
    { _id: "null", a: null },
    { _id: "none" },
    { _id: "num", a: 7 },
    { _id: "str", a: "s" },
    { _id: "dbref", a: new Rel({ collection: "users", id: "u1" }) },
    { _id: "relDoc", a: new Rel({ collection: "a.b", id: "x" }) },
    { _id: "bytes", a: new Uint8Array([1]) },
    { _id: "oid", a: new ecson.ObjectId("507f1f77bcf86cd799439011") },
    { _id: "decimal", a: new ecson.Decimal128("1.5") },
    { _id: "binary", a: new ecson.Binary(new Uint8Array([1]), 5) },
    { _id: "regexp", a: /x/ },
    { _id: "timestamp", a: new ecson.Timestamp({ t: 1, i: 2 }) },
    { _id: "minKey", a: new ecson.MinKey() },
    { _id: "maxKey", a: new ecson.MaxKey() },
    { _id: "bool", a: false },
    { _id: "date", a: new Date(1) },
  ];
}

const PATHS: SortPath[] = [
  ["a"],
  ["a", "b"],
  ["a", 0],
  ["a", 1, "b"],
  ["a", 0, "b"],
  ["a", 0, 0, "b"],
  ["a", 5],
  ["a", 2 ** 31 - 1],
  ["a", 2 ** 31],
  ["a", Number.MAX_SAFE_INTEGER],
  ["a", ""],
  [""],
  ["", ""],
  ["", "", 0],
  ["", "", "x"],
  ["a", "c.d"],
  ["a", "$x"],
  ["a", "e", "f"],
  ["a", "e", 1, "f"],
  ["a", "collection"],
  ["a", "id"],
  ["a", "$ref"],
  ["a", "$id"],
  ["a", "$rel"],
  ["_id"],
];

integration(`resolveExpression and crossesArrayExpression read paths as getPath and crossesArray${suffix}`, async () => {
  const client = await connect();
  try {
    const collection = client.db(freshDatabase(client)).collection("c");
    const resources = documents();
    await collection.insertMany(resources.map((resource) => prepareDocument(resource, MONGO_NATIVE_TAGS, codec).document));
    const project: Record<string, unknown> = { _id: 1 };
    PATHS.forEach((path, i) => {
      project[`v${i}`] = resolveExpression(path);
      project[`x${i}`] = crossesArrayExpression(path);
    });
    const rows = await collection.aggregate([{ $project: project }, { $sort: { _id: 1 } }], READ_OPTIONS).toArray();
    assert.equal(rows.length, resources.length);
    for (const row of rows) {
      const resource = resources.find((r) => r._id === row._id) as Resource;
      PATHS.forEach((path, i) => {
        const expected = getPath(resource, path);
        const at = `${String(row._id)} ${JSON.stringify(path)}`;
        if (expected === MISSING) assert.ok(!Object.hasOwn(row, `v${i}`), `${at}: missing expected, got ${String(row[`v${i}`])}`);
        else assert.deepEqual(fromBson(row[`v${i}`], codec), expected, at);
        assert.equal(row[`x${i}`], crossesArray(resource, path), `${at}: crosses`);
      });
    }
  } finally {
    await cleanup(client);
  }
});

integration(`rankExpression: core ranks for the native kinds, NON_NATIVE_RANK for the others${suffix}`, async () => {
  const client = await connect();
  try {
    const collection = client.db(freshDatabase(client)).collection("c");
    await collection.insertMany(documents().map((resource) => prepareDocument(resource, MONGO_NATIVE_TAGS, codec).document));
    await collection.insertOne({ _id: "long", a: 5n } as never);
    const rows = await collection.aggregate([{ $project: { r: rankExpression(resolveExpression(["a"])) } }]).toArray();
    const rank = Object.fromEntries(rows.map((row) => [row._id, row.r]));
    const expected: Record<string, number> = { null: 0, none: 0, empty: 0, num: 1, long: 1, str: 2, oid: 6, bool: 7, date: 8 };
    for (const [id, r] of Object.entries(rank)) assert.equal(r, expected[id] ?? NON_NATIVE_RANK, id);
  } finally {
    await cleanup(client);
  }
});

test("hiddenId: a path through the provider's _id resolves to missing and never crosses", () => {
  assert.equal(resolveExpression(["_id"], { hiddenId: true }), "$$REMOVE");
  assert.equal(resolveExpression(["_id", "x", 0], { hiddenId: true }), "$$REMOVE");
  assert.deepEqual(crossesArrayExpression(["_id", "x"], { hiddenId: true }), { $literal: false });
  assert.notEqual(resolveExpression(["_id"]), "$$REMOVE");
  assert.notEqual(resolveExpression(["a", "_id"], { hiddenId: true }), "$$REMOVE");
});
