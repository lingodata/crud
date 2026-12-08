import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError, ID_KEY, type ExecCtx, type KeySpec, type PrimitiveRequest, type PrimitiveResult, type Resource, type Warning } from "@crud-api/core";
import * as ecson from "@ecson/bson";
import { createCodec, Rel, type Codec } from "@ecson/core";
import { MongoClient } from "mongodb";
import { createMongoProvider, type MongoProviderOptions, type MongoProvider, type MongoTestHarness } from "../src/index.ts";
import { cleanup, connect, freshDatabase, skipReason } from "./support.ts";

const { test } = harness(import.meta.url);
const integration = skipReason === undefined ? test : test.skip;
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;

const codec: Codec = createCodec({ types: [ecson.bson] });
const IN_ID: KeySpec = Object.freeze({ kind: "composite", paths: [["_id", "store"], ["_id", "number"]] });
const TOP: KeySpec = Object.freeze({ kind: "composite", paths: [["store"], ["number"]] });

type Testing = MongoProvider & { readonly testing: MongoTestHarness };

function ctxOf(): ExecCtx & { warnings: Warning[] } {
  const warnings: Warning[] = [];
  return { warnings, warn: (warning) => void warnings.push(warning), codec };
}

async function run(provider: MongoProvider, request: PrimitiveRequest): Promise<PrimitiveResult> {
  const ctx = ctxOf();
  return provider.execute(provider.prepare(request, ctx), ctx);
}

async function fresh(options: Partial<MongoProviderOptions> = {}): Promise<{ client: MongoClient; provider: Testing }> {
  const client = await connect();
  const provider = await createMongoProvider({ client, database: freshDatabase(client), ...options, testing: true });
  return { client, provider };
}

test(`testing: absent unless options.testing is true${suffix}`, async () => {
  const provider = await createMongoProvider({ client: new MongoClient("mongodb://127.0.0.1:1"), database: "offline", transactions: false });
  assert.equal(provider.testing, undefined);
  const withTesting = await createMongoProvider({ client: new MongoClient("mongodb://127.0.0.1:1"), database: "offline", transactions: false, testing: true });
  assert.equal(typeof withTesting.testing.seed, "function");
  assert.equal(typeof withTesting.testing.inspectNative, "function");
});

integration(`testing.seed: a composite key from info, then findByIds and later primitives use it${suffix}`, async () => {
  const { client, provider } = await fresh();
  try {
    await provider.testing.seed("shops", [{ _id: { store: 1, number: 2 }, name: "a" }, { _id: { store: 3, number: 4 }, name: "b" }], { key: IN_ID });
    assert.deepEqual(await provider.collection("shops", {}), Object.freeze({ slug: "shops", key: IN_ID }));
    assert.ok((await provider.listCollections?.({}))?.includes("shops"));
    const found = await run(provider, { kind: "findByIds", collection: "shops", key: IN_ID, ids: ["_id.store=1&_id.number=2"], projection: null });
    assert.deepEqual(found.kind === "findByIds" ? found.resources : [], [{ _id: { store: 1, number: 2 }, name: "a" }]);
    // Seeding an existing ID replaces it; seeding again is idempotent.
    await provider.testing.seed("shops", [{ _id: { store: 1, number: 2 }, name: "A" }]);
    await provider.testing.seed("shops", [{ _id: { store: 1, number: 2 }, name: "A" }]);
    assert.deepEqual(await provider.testing.snapshot("shops"), [{ _id: { store: 1, number: 2 }, name: "A" }, { _id: { store: 3, number: 4 }, name: "b" }]);
    // A later insert uses the registered key: the existing ID conflicts.
    await assert.rejects(run(provider, { kind: "insert", collection: "shops", key: IN_ID, resources: [{ _id: { store: 3, number: 4 }, name: "c" }] }), (error: unknown) => error instanceof CrudError && error.code === "CONFLICT");
  } finally {
    await cleanup(client);
  }
});

integration(`testing.seed: a top-level composite key, and a declared Collection with its own key${suffix}`, async () => {
  const { client, provider } = await fresh({ collections: { stock: { key: TOP } } });
  try {
    // The declared key is the default of a seed without info.
    await provider.testing.seed("stock", [{ store: 1, number: 2, qty: 5 }]);
    assert.deepEqual(await provider.testing.snapshot("stock"), [{ store: 1, number: 2, qty: 5 }]);
    const found = await run(provider, { kind: "findByIds", collection: "stock", key: TOP, ids: ["store=1&number=2"], projection: null });
    assert.deepEqual(found.kind === "findByIds" ? found.resources : [], [{ store: 1, number: 2, qty: 5 }]);
  } finally {
    await cleanup(client);
  }
});

integration(`testing.seed: provider-generated IDs, refused Resources and atomic${suffix}`, async () => {
  const { client, provider } = await fresh({ generator: "provider" });
  try {
    await provider.testing.seed("things", [{ n: 1 }, { _id: "fixed", n: 2 }]);
    const snapshot = (await provider.testing.snapshot("things")) as Resource[];
    assert.equal(snapshot.length, 2);
    assert.ok(snapshot.every((resource) => typeof resource._id === "string"));
    assert.ok(snapshot.some((resource) => resource._id === "fixed"));
    // A composite key cannot be generated.
    await assert.rejects(provider.testing.seed("shops", [{ n: 1 }], { key: IN_ID }), TypeError);
    // A key MongoDB cannot keep exactly is refused before anything is registered.
    await assert.rejects(provider.testing.seed("bad", [], { key: { kind: "composite", paths: [["_id", "a.b"]] } }), RangeError);
    assert.equal(await provider.testing.snapshot("bad"), undefined);
    // atomic needs transactions.
    const available = provider.capabilities().transactions;
    if (available) {
      await provider.testing.seed("atomic", [], { atomic: true });
      assert.equal((await provider.collection("atomic", {}))?.atomic, true);
    } else {
      await assert.rejects(provider.testing.seed("atomic", [], { atomic: true }), TypeError);
      assert.equal(await provider.testing.snapshot("atomic"), undefined);
    }
  } finally {
    await cleanup(client);
  }
  const standalone = await createMongoProvider({ client: new MongoClient("mongodb://127.0.0.1:1"), database: "offline", transactions: false, testing: true });
  await assert.rejects(standalone.testing.seed("atomic", [], { atomic: true }), TypeError);
});

integration(`testing.snapshot: order by _id, undefined for an unknown Collection, [] for a system one${suffix}`, async () => {
  const { client, provider } = await fresh();
  try {
    await provider.testing.seed("letters", [{ _id: "b" }, { _id: "C" }, { _id: "a" }, { _id: "B" }]);
    // The simple collation: binary order, uppercase first.
    assert.deepEqual(await provider.testing.snapshot("letters"), [{ _id: "B" }, { _id: "C" }, { _id: "a" }, { _id: "b" }]);
    assert.equal(await provider.testing.snapshot("nothing"), undefined);
    assert.deepEqual(await provider.testing.snapshot("@schema"), []);
    assert.deepEqual(await provider.testing.snapshot("letters/@schema"), []);
    // Declared, or seeded empty: exists, empty.
    await provider.testing.seed("empty", []);
    assert.deepEqual(await provider.testing.snapshot("empty"), []);
    // System Collections accept seeds, with `$` names escaped as the provider stores them.
    await provider.testing.seed("@schema", [{ _id: "s", schema: { $schema: "x", $ref: "#" } }]);
    assert.deepEqual(await provider.testing.snapshot("@schema"), [{ _id: "s", schema: { $schema: "x", $ref: "#" } }]);
  } finally {
    await cleanup(client);
  }
});

integration(`testing.inspectNative: ECSON tag and MongoDB type of stored values${suffix}`, async () => {
  const { client, provider } = await fresh({ nativeTypes: ["$number", "$date", "$rel", "$bytes", "$oid"] });
  try {
    await provider.testing.seed("t", [
      {
        _id: "a",
        when: new Date(0),
        re: /x/g,
        ref: new Rel({ collection: "users", id: "u1" }),
        big: 5n,
        oid: new ecson.ObjectId("507f1f77bcf86cd799439011"),
        list: [{ n: 1.5 }, new Date(1)],
        nan: Number.NaN,
        int: 3,
        bytes: new Uint8Array([1]),
        nested: { $y: new Date(2) },
      },
    ]);
    const inspect = (path: string[]) => provider.testing.inspectNative("t", "a", path);
    assert.deepEqual(await inspect(["when"]), { ecsonTag: "$date", nativeType: "date" });
    // Not native here: stored in its plain JSON form.
    assert.deepEqual(await inspect(["re"]), { ecsonTag: null, nativeType: "string" });
    assert.deepEqual(await inspect(["ref"]), { ecsonTag: "$rel", nativeType: "object" });
    // D91: `$bigint` is not native here, so it is not told apart from a JSON number.
    assert.deepEqual((await inspect(["big"])).ecsonTag, null);
    assert.deepEqual(await inspect(["oid"]), { ecsonTag: "$oid", nativeType: "objectId" });
    assert.deepEqual(await inspect(["list", "1"]), { ecsonTag: "$date", nativeType: "date" });
    assert.deepEqual(await inspect(["list", "0", "n"]), { ecsonTag: null, nativeType: "double" });
    assert.deepEqual(await inspect(["nan"]), { ecsonTag: "$number", nativeType: "double" });
    assert.deepEqual(await inspect(["int"]), { ecsonTag: null, nativeType: "int" });
    assert.deepEqual(await inspect(["bytes"]), { ecsonTag: "$bytes", nativeType: "binData" });
    assert.deepEqual(await inspect(["nested", "$y"]), { ecsonTag: "$date", nativeType: "date" });
    await assert.rejects(inspect(["nope"]), /no value at nope/);
    await assert.rejects(provider.testing.inspectNative("t", "missing", ["when"]), /no Resource/);
    await assert.rejects(provider.testing.inspectNative("none", "a", ["when"]), /no Resource/);
  } finally {
    await cleanup(client);
  }
});

integration(`testing.inspectNative: $bigint native, composite key, and the Server codec${suffix}`, async () => {
  const { client, provider } = await fresh();
  try {
    await provider.testing.seed("shops", [{ _id: { store: 1, number: 2 }, big: 7n, at: new Date(0) }], { key: IN_ID });
    assert.deepEqual(await provider.testing.inspectNative("shops", "_id.store=1&_id.number=2", ["big"]), { ecsonTag: "$bigint", nativeType: "long" });
    assert.deepEqual(await provider.testing.inspectNative("shops", "_id.store=1&_id.number=2", ["_id", "store"]), { ecsonTag: null, nativeType: "int" });
    // After a primitive ran, the Server's codec reads the tags.
    await run(provider, { kind: "findByIds", collection: "shops", key: IN_ID, ids: ["_id.store=1&_id.number=2"], projection: null });
    assert.deepEqual(await provider.testing.inspectNative("shops", "_id.store=1&_id.number=2", ["at"]), { ecsonTag: "$date", nativeType: "date" });
  } finally {
    await cleanup(client);
  }
});

integration(`testing.seed: a key change on a populated Collection is refused${suffix}`, async () => {
  const { client, provider } = await fresh();
  try {
    await provider.testing.seed("shops", [{ _id: "a" }]);
    await assert.rejects(provider.testing.seed("shops", [], { key: IN_ID }), TypeError);
    assert.deepEqual((await provider.collection("shops", {}))?.key, ID_KEY);
    // Empty: the key may change.
    await provider.testing.seed("fresh", [], { key: TOP });
    await provider.testing.seed("fresh", [], { key: IN_ID });
    assert.deepEqual((await provider.collection("fresh", {}))?.key, IN_ID);
  } finally {
    await cleanup(client);
  }
});

integration(`testing.inspectNative: an ID the key rejects, and a seed registers in its own instance only${suffix}`, async () => {
  const client = await connect();
  const database = freshDatabase(client);
  try {
    const one = await createMongoProvider({ client, database, testing: true });
    const other = await createMongoProvider({ client, database, testing: true });
    await one.testing.seed("shops", [{ _id: { store: 1, number: 2 }, n: 1 }], { key: IN_ID });
    await assert.rejects(one.testing.inspectNative("shops", "not-a-composite-id", ["n"]), /no Resource/);
    // The other instance shares the database, not the in-process options: the default key, and the document's
    // `_id` object is no string Resource ID of it.
    assert.deepEqual((await other.collection("shops", {}))?.key, ID_KEY);
    assert.equal((await one.collection("shops", {}))?.key, IN_ID);
  } finally {
    await cleanup(client);
  }
});
