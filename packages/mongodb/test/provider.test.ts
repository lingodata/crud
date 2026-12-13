import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError, ID_KEY, type ExecCtx, type KeySpec, type PrimitiveRequest, type PrimitiveResult, type Resource, type Warning } from "@crud-api/core";
import * as ecson from "@ecson/bson";
import { createCodec, type Codec } from "@ecson/core";
import { supportedOperators } from "@unquery/mongodb";
import { BSON, Code, Decimal128, Long, MongoBulkWriteError, MongoClient, MongoServerError } from "mongodb";
import { createMongoProvider, type MongoProvider, type MongoProviderOptions } from "../src/index.ts";
import { MAX_BSON_SIZE } from "../src/values.ts";
import { cleanup, connect, freshDatabase, skipReason } from "./support.ts";

const { test } = harness(import.meta.url);
const integration = skipReason === undefined ? test : test.skip;
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;

const codec: Codec = createCodec({ types: [ecson.bson] });
const IN_ID: KeySpec = Object.freeze({ kind: "composite", paths: [["_id", "store"], ["_id", "number"]] });
const TOP: KeySpec = Object.freeze({ kind: "composite", paths: [["store"], ["number"]] });

interface Ctx extends ExecCtx {
  readonly warnings: Warning[];
}

function ctxOf(extra: Partial<ExecCtx> = {}): Ctx {
  const warnings: Warning[] = [];
  return { warnings, warn: (warning) => void warnings.push(warning), codec, ...extra };
}

async function run(provider: MongoProvider, request: PrimitiveRequest, ctx: Ctx = ctxOf()): Promise<PrimitiveResult> {
  return provider.execute(provider.prepare(request, ctx), ctx);
}

async function ids(provider: MongoProvider, collection: string, key: KeySpec, wanted: string[]): Promise<Resource[]> {
  const result = await run(provider, { kind: "findByIds", collection, key, ids: wanted, projection: null });
  assert.equal(result.kind, "findByIds");
  return result.kind === "findByIds" ? result.resources : [];
}

/** A provider on a fresh database of the shared client; the test cleans up with `cleanup(client)`. */
async function fresh(options: Partial<MongoProviderOptions> = {}): Promise<{ client: MongoClient; database: string; provider: MongoProvider }> {
  const client = await connect();
  const database = freshDatabase(client);
  const provider = await createMongoProvider({ client, database, ...options });
  return { client, database, provider };
}

async function rejects(promise: Promise<unknown>, check: (error: CrudError) => void): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof CrudError, `expected a CrudError, got ${String(caught)}`);
  check(caught);
}

// ---------------------------------------------------------------------------------------------------------------
// Pure: prepare and options, with a client that never connects.

function offline(options: Partial<MongoProviderOptions> = {}): Promise<MongoProvider> {
  return createMongoProvider({ client: new MongoClient("mongodb://127.0.0.1:1"), database: "offline", transactions: false, ...options });
}

test("capabilities: defaults, and transactions false without detection when forced", async () => {
  const provider = await offline();
  const caps = provider.capabilities();
  assert.equal(provider.name, "mongodb");
  assert.equal(caps.transactions, false);
  assert.equal(caps.conditionalWrite, false);
  assert.equal(caps.implicitCollections, true);
  assert.equal(caps.systemCollections, true);
  assert.equal(caps.projection, true);
  assert.equal(caps.count, true);
  assert.deepEqual(caps.pagination, { offset: true, cursor: true });
  assert.deepEqual(caps.sort, { fields: true, nullsLowest: true });
  assert.deepEqual(caps.queryFormats, []); // no native Search Query format
  assert.deepEqual(caps.viewFormats, ["application/vnd.mongodb.pipeline+json"]); // D200, D203: Views only
  assert.deepEqual(caps.nativeCombination, { filter: true, sort: true });
  assert.deepEqual(caps.operators, supportedOperators); // every operator @unquery/mongodb translates
  assert.ok(Object.isFrozen(caps.operators));
  assert.deepEqual(caps.ids, { clientIds: true, generator: "core", kinds: ["uuid-hex", "uuid-base64url", "slug", "string"] });
  assert.ok(caps.nativeTypes !== "all" && caps.nativeTypes.has("$oid") && caps.nativeTypes.size === 12);
  assert.ok(Object.isFrozen(caps));
  assert.equal(provider.transaction, undefined);
  assert.equal(provider.dropEmptyCollection, undefined);
});

test("options: invalid values fail at creation", async () => {
  await assert.rejects(offline({ nativeTypes: ["$date", "$set"] }), RangeError);
  await assert.rejects(offline({ maxLimit: 0 }), RangeError);
  await assert.rejects(offline({ sortInMemoryLimit: 1.5 }), RangeError);
  await assert.rejects(offline({ database: "" }), RangeError);
  // Only operators the translator expresses exactly (UnQuery PROVIDER_EXACT_OR_FAIL); Geospatial is not one of them.
  await assert.rejects(offline({ operators: ["eq", "geoWithin"] }), RangeError);
  assert.deepEqual((await offline({ operators: ["eq", "in"] })).capabilities().operators, new Set(["eq", "in"]));
  // A key partly inside `_id` and partly at the top level: `_id` alone would not make it unique.
  await assert.rejects(offline({ collections: { mixed: { key: { kind: "composite", paths: [["_id", "a"], ["b"]] } } } }), RangeError);
  await assert.rejects(offline({ collections: { dotted: { key: { kind: "composite", paths: [["_id", "a.b"]] } } } }), RangeError);
});

test("prepare: frozen, pure, and refusals before any I/O", async () => {
  const provider = await offline();
  const ctx = ctxOf();
  const prepared = provider.prepare({ kind: "insert", collection: "c", key: ID_KEY, resources: [{ _id: "a", n: 1 }] }, ctx);
  assert.ok(Object.isFrozen(prepared));
  // ifVersion: no conditional writes (capabilities.conditionalWrite false).
  assert.throws(
    () => provider.prepare({ kind: "replace", collection: "c", key: ID_KEY, id: "a", resource: { _id: "a" }, ifVersion: 1 }, ctx),
    (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED",
  );
  // generator core: the core sends every ID.
  assert.throws(() => provider.prepare({ kind: "insert", collection: "c", key: ID_KEY, resources: [{ n: 1 }] }, ctx), TypeError);
  assert.throws(() => provider.prepare({ kind: "replace", collection: "c", key: ID_KEY, id: "a", resource: { _id: "b" } }, ctx), TypeError);
  // D194: an `_id` object with members other than the key's.
  assert.throws(
    () => provider.prepare({ kind: "insert", collection: "c", key: IN_ID, resources: [{ _id: { store: 1, number: 2, extra: 3 } }] }, ctx),
    (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && error.rule === "ID_COMP_KEY",
  );
  // A top-level composite key: `_id` is the provider's and cannot be sent.
  assert.throws(
    () => provider.prepare({ kind: "insert", collection: "c", key: TOP, resources: [{ _id: "x", store: 1, number: 2 }] }, ctx),
    (error: unknown) => error instanceof CrudError && error.rule === "FIELDS_RESERVED",
  );
  // A key value that would be downgraded is no longer the Resource ID: refused.
  const noDates = await offline({ nativeTypes: ["$number"] });
  assert.throws(
    () => noDates.prepare({ kind: "insert", collection: "c", key: TOP, resources: [{ store: new Date(0), number: 2 }] }, ctx),
    (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && (error.data as { field?: unknown }).field === "store",
  );
});

test("prepare: TYPE_DOWNGRADED Warnings carry the Resource ID", async () => {
  const provider = await offline();
  const ctx = ctxOf();
  provider.prepare({ kind: "insert", collection: "c", key: ID_KEY, resources: [{ _id: "a", r: /x/g }] }, ctx);
  assert.equal(ctx.warnings.length, 1);
  assert.equal(ctx.warnings[0]?.code, "TYPE_DOWNGRADED");
  assert.equal(ctx.warnings[0]?.field, "r");
  assert.equal(ctx.warnings[0]?.id, "a");
});

test("prepare: the 16 MiB limit holds with the `_id` the provider adds", async () => {
  const provider = await offline();
  const base = { store: 12, number: 345, s: "" };
  const fill = MAX_BSON_SIZE - BSON.calculateObjectSize(base);
  const resource = { ...base, s: "x".repeat(fill) };
  assert.equal(BSON.calculateObjectSize(resource), MAX_BSON_SIZE);
  assert.throws(
    () => provider.prepare({ kind: "insert", collection: "c", key: TOP, resources: [resource] }, ctxOf()),
    (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && error.rule === "REPR_NATIVE_STORAGE",
  );
});

test("execute: only prepared requests of this provider (branded), an aborted signal", async () => {
  const provider = await offline();
  const request: PrimitiveRequest = { kind: "findByIds", collection: "c", key: ID_KEY, ids: [], projection: null };
  await assert.rejects(provider.execute({ request }, ctxOf()), TypeError);
  await assert.rejects(provider.execute(Object.fromEntries(Object.entries(provider.prepare(request, ctxOf()))) as never, ctxOf()), TypeError);
  const controller = new AbortController();
  controller.abort(new Error("stop"));
  await assert.rejects(provider.execute(provider.prepare(request, ctxOf()), ctxOf({ signal: controller.signal })), /stop/);
});

// ---------------------------------------------------------------------------------------------------------------
// Integration

integration(`an _id Collection: create, insert, findByIds, replace, remove${suffix}`, async () => {
  const { client, provider } = await fresh();
  try {
    assert.equal(await provider.collection("items", {}), null);
    const info = await provider.createCollection?.("items", {});
    assert.deepEqual(info, { slug: "items", key: ID_KEY });
    assert.deepEqual(await provider.createCollection?.("items", {}), info); // NamespaceExists ignored
    assert.deepEqual(await provider.collection("items", {}), info);
    assert.deepEqual(await provider.listCollections?.({}), ["items"]);

    const inserted = await run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "a", n: 1 }, { _id: "b", n: 2n, at: new Date(0) }] });
    assert.deepEqual(inserted, { kind: "insert", resources: [{ _id: "a", n: 1 }, { _id: "b", n: 2n, at: new Date(0) }] });
    // Request order, duplicates once, missing IDs left out.
    assert.deepEqual(await ids(provider, "items", ID_KEY, ["b", "x", "a", "b"]), [{ _id: "b", n: 2n, at: new Date(0) }, { _id: "a", n: 1 }]);

    const replaced = await run(provider, { kind: "replace", collection: "items", key: ID_KEY, id: "a", resource: { n: 10 } });
    assert.deepEqual(replaced, { kind: "replace", resource: { _id: "a", n: 10 } });
    assert.deepEqual(await ids(provider, "items", ID_KEY, ["a"]), [{ _id: "a", n: 10 }]);

    const removed = await run(provider, { kind: "remove", collection: "items", key: ID_KEY, ids: ["a", "b", "x", "a"] });
    assert.deepEqual(removed, { kind: "remove", removed: 2 });
    assert.deepEqual(await ids(provider, "items", ID_KEY, ["a", "b"]), []);
  } finally {
    await cleanup(client);
  }
});

integration(`string IDs compare exactly, whatever the collection's default collation${suffix}`, async () => {
  const { client, database, provider } = await fresh();
  try {
    await client.db(database).createCollection("ci", { collation: { locale: "en", strength: 2 } });
    await run(provider, { kind: "insert", collection: "ci", key: ID_KEY, resources: [{ _id: "a", n: 1 }] });
    assert.deepEqual(await ids(provider, "ci", ID_KEY, ["A"]), []);
    await rejects(run(provider, { kind: "replace", collection: "ci", key: ID_KEY, id: "A", resource: { _id: "A" } }), (error) => assert.equal(error.code, "NOT_FOUND"));
    assert.deepEqual(await run(provider, { kind: "remove", collection: "ci", key: ID_KEY, ids: ["A"] }), { kind: "remove", removed: 0 });
    assert.deepEqual(await ids(provider, "ci", ID_KEY, ["a"]), [{ _id: "a", n: 1 }]);
  } finally {
    await cleanup(client);
  }
});

integration(`a composite key inside _id is stored in key order and read by its Resource ID${suffix}`, async () => {
  const { client, database, provider } = await fresh({ collections: { orders: { key: IN_ID } } });
  try {
    assert.deepEqual(await provider.collection("orders", {}), { slug: "orders", key: IN_ID }); // declared, not created yet
    assert.deepEqual(await provider.listCollections?.({}), ["orders"]);
    const inserted = await run(provider, { kind: "insert", collection: "orders", key: IN_ID, resources: [{ _id: { number: 345, store: 12 }, total: 99.9 }] });
    const expected = { _id: { store: 12, number: 345 }, total: 99.9 };
    assert.deepEqual(inserted, { kind: "insert", resources: [expected] });
    assert.deepEqual(Object.keys((inserted as { resources: Resource[] }).resources[0]?._id as object), ["store", "number"]);
    const raw = await client.db(database).collection("orders").findOne({});
    assert.deepEqual(Object.keys(raw?._id as object), ["store", "number"]);

    const found = await ids(provider, "orders", IN_ID, ["_id.store=12&_id.number=345"]);
    assert.deepEqual(found, [expected]);
    assert.deepEqual(Object.keys(found[0]?._id as object), ["store", "number"]);
    // A value of another type is another Resource ID (the dotted equality would match 12 inside an array too).
    await client.db(database).collection("orders").insertOne({ _id: { store: [7], number: 1 } as never });
    assert.deepEqual(await ids(provider, "orders", IN_ID, ["_id.store=7&_id.number=1"]), []);

    await rejects(run(provider, { kind: "insert", collection: "orders", key: IN_ID, resources: [{ _id: { store: 12, number: 345 } }] }), (error) => {
      assert.equal(error.code, "CONFLICT");
      assert.deepEqual(error.data, { id: "_id.store=12&_id.number=345" });
    });
    const replaced = await run(provider, { kind: "replace", collection: "orders", key: IN_ID, id: "_id.store=12&_id.number=345", resource: { total: 1 } });
    assert.deepEqual(replaced, { kind: "replace", resource: { _id: { store: 12, number: 345 }, total: 1 } });
    assert.deepEqual(await run(provider, { kind: "remove", collection: "orders", key: IN_ID, ids: ["_id.store=12&_id.number=345"] }), { kind: "remove", removed: 1 });

    // D194: a stored `_id` in another member order (written by another tool) fails reads, never matches silently.
    await client.db(database).collection("orders").insertOne({ _id: { number: 2, store: 1 } as never, total: 0 });
    await rejects(ids(provider, "orders", IN_ID, ["_id.store=1&_id.number=2"]), (error) => {
      assert.equal(error.code, "UNSUPPORTED");
      assert.equal(error.rule, "ID_KEY");
    });
    // An `_id` matched by the key's equalities but without a host value fails too, never skipped.
    await client.db(database).collection("orders").insertOne({ _id: { store: 5, number: 6, code: new Code("x") } as never });
    await rejects(ids(provider, "orders", IN_ID, ["_id.store=5&_id.number=6"]), (error) => {
      assert.equal(error.code, "UNSUPPORTED");
      assert.equal(error.rule, "ID_KEY");
    });
  } finally {
    await cleanup(client);
  }
});

integration(`D205: replace, remove and findByIds by a composite _id never reach a numeric-type twin, without a read first${suffix}`, async () => {
  const KEY: KeySpec = Object.freeze({ kind: "composite", paths: [["_id", "a"]] });
  const failure = new CrudError("INTERNAL", "never called");
  const { client, database } = await fresh();
  try {
    // MongoDB's `_id` equality finds `{ a: 12 }` equal to each of these; the model reads three other Resource IDs.
    const raw = client.db(database).collection("twins");
    const twins = [
      { _id: { a: Long.fromBigInt(12n) }, kind: "long" },
      { _id: { a: Decimal128.fromString("13") }, kind: "decimal" },
      { _id: { a: [Long.fromBigInt(14n)] }, kind: "array of long" },
      { _id: { a: { b: Long.fromBigInt(15n) } }, kind: "document of long" },
    ];
    await raw.insertMany(twins as never[]);
    const targets = ["_id.a=12", "_id.a=13", "_id.a=[14]", '_id.a={"b":15}'];
    // Every path of the provider: the plain one, failWrites (checks the stored Resources first), progress (one by one).
    const paths: [Partial<MongoProviderOptions>, Partial<ExecCtx>][] = [[{}, {}], [{ failWrites: () => undefined }, {}], [{}, { progress: () => {} }]];
    for (const [options, extra] of paths) {
      const provider: MongoProvider = await createMongoProvider({ client, database, collections: { twins: { key: KEY } }, ...options });
      const ctx = ctxOf(extra);
      assert.deepEqual(await ids(provider, "twins", KEY, targets), []);
      assert.deepEqual(await run(provider, { kind: "remove", collection: "twins", key: KEY, ids: targets }, ctx), { kind: "remove", removed: 0 });
      for (const id of targets) {
        await rejects(run(provider, { kind: "replace", collection: "twins", key: KEY, id, resource: { kind: "replaced" } }, ctx), (error) => assert.equal(error.code, "NOT_FOUND"));
      }
    }
    const strict = await createMongoProvider({ client, database, collections: { twins: { key: KEY } }, failWrites: () => failure });
    assert.deepEqual(await run(strict, { kind: "remove", collection: "twins", key: KEY, ids: targets }), { kind: "remove", removed: 0 });
    assert.deepEqual(await raw.find({}, { projection: { _id: 0, kind: 1 } }).toArray(), twins.map(({ kind }) => ({ kind })));

    // The twins themselves, by their own Resource IDs: found, replaced and removed.
    const provider = await createMongoProvider({ client, database, collections: { twins: { key: KEY } } });
    const own = ["_id.a=" + codec.stringify(12n), "_id.a=" + codec.stringify(new ecson.Decimal128("13"))];
    assert.deepEqual((await ids(provider, "twins", KEY, own)).map((resource) => resource.kind), ["long", "decimal"]);
    const replaced = await run(provider, { kind: "replace", collection: "twins", key: KEY, id: own[0] as string, resource: { kind: "replaced" } });
    assert.deepEqual(replaced, { kind: "replace", resource: { _id: { a: 12n }, kind: "replaced" } });
    assert.deepEqual(await run(provider, { kind: "remove", collection: "twins", key: KEY, ids: own }), { kind: "remove", removed: 2 });
    assert.equal(await raw.countDocuments({}), 2);
  } finally {
    await cleanup(client);
  }
});

integration(`a top-level composite key stores _id as the canonical ID text and never returns it${suffix}`, async () => {
  const { client, database, provider } = await fresh({ collections: { orders: { key: TOP } } });
  try {
    const resource = { store: 12, number: 345, total: 99.9 };
    assert.deepEqual(await run(provider, { kind: "insert", collection: "orders", key: TOP, resources: [resource] }), { kind: "insert", resources: [resource] });
    const raw = await client.db(database).collection("orders").findOne({});
    assert.equal(raw?._id, "store=12&number=345");
    assert.deepEqual(await ids(provider, "orders", TOP, ["store=12&number=345"]), [resource]);
    // Another text of the same Resource ID (D30) finds it too.
    assert.deepEqual(await ids(provider, "orders", TOP, ["store=12&number=%33%34%35"]), [resource]);
    await rejects(run(provider, { kind: "insert", collection: "orders", key: TOP, resources: [{ store: 12, number: 345 }] }), (error) => {
      assert.equal(error.code, "CONFLICT");
      assert.equal(error.rule, "RES_CONFLICT");
      assert.deepEqual(error.data, { id: "store=12&number=345" });
    });
    // D194: an `_id` text that is not the ID of the key Fields.
    await client.db(database).collection("orders").insertOne({ _id: "store=1&number=2" as never, store: 1, number: 3 });
    await rejects(ids(provider, "orders", TOP, ["store=1&number=2"]), (error) => assert.equal(error.code, "UNSUPPORTED"));
  } finally {
    await cleanup(client);
  }
});

integration(`conflicts: an existing ID or one twice in the request, before writing any${suffix}`, async () => {
  const { client, provider } = await fresh();
  try {
    await run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "a" }] });
    await rejects(run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "a" }] }), (error) => {
      assert.equal(error.code, "CONFLICT");
      assert.equal(error.rule, "RES_CONFLICT");
      assert.deepEqual(error.data, { id: "a" });
    });
    await rejects(run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "b" }, { _id: "c" }, { _id: "a" }] }), (error) =>
      assert.deepEqual(error.data, { id: "a" }),
    );
    await rejects(run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "d" }, { _id: "d" }] }), (error) =>
      assert.deepEqual(error.data, { id: "d" }),
    );
    assert.deepEqual(await ids(provider, "items", ID_KEY, ["b", "c", "d"]), []);
  } finally {
    await cleanup(client);
  }
});

integration(`a duplicate on another unique index is INVALID_INPUT naming the Resource (S106, D261); one on _id is RES_CONFLICT, single or bulk${suffix}`, async () => {
  const { client, database, provider } = await fresh();
  try {
    await client.db(database).collection("users").createIndex({ email: 1 }, { unique: true });
    await run(provider, { kind: "insert", collection: "users", key: ID_KEY, resources: [{ _id: "a", email: "e" }, { _id: "z", email: "f" }] });
    const constraint = (id: string) => (error: CrudError) => {
      assert.equal(error.code, "INVALID_INPUT");
      assert.equal(error.rule, "REPR_NATIVE_STORAGE");
      assert.deepEqual(error.data, { id });
      assert.match(error.message, /unique index .*email_1/);
      assert.ok(error.cause instanceof MongoServerError && error.cause.code === 11000);
    };
    // insertMany (bulk: the document that hit it), insertOne (progress), replaceOne.
    await rejects(run(provider, { kind: "insert", collection: "users", key: ID_KEY, resources: [{ _id: "b", email: "x" }, { _id: "c", email: "e" }] }), constraint("c"));
    const progress = ctxOf({ progress: () => {} });
    await rejects(run(provider, { kind: "insert", collection: "users", key: ID_KEY, resources: [{ _id: "c", email: "e" }] }, progress), constraint("c"));
    await rejects(run(provider, { kind: "replace", collection: "users", key: ID_KEY, id: "z", resource: { _id: "z", email: "e" } }), constraint("z"));
    // insertOne (keyPattern) and insertMany (index name) both report a duplicate `_id` as RES_CONFLICT.
    await rejects(run(provider, { kind: "insert", collection: "users", key: ID_KEY, resources: [{ _id: "a" }] }, progress), (error) => assert.deepEqual(error.data, { id: "a" }));
    await rejects(run(provider, { kind: "insert", collection: "users", key: ID_KEY, resources: [{ _id: "a" }] }), (error) => assert.deepEqual(error.data, { id: "a" }));
  } finally {
    await cleanup(client);
  }
});

integration(`replace of a missing Resource is NOT_FOUND${suffix}`, async () => {
  const { client, provider } = await fresh();
  try {
    await provider.createCollection?.("items", {});
    await rejects(run(provider, { kind: "replace", collection: "items", key: ID_KEY, id: "nope", resource: { _id: "nope" } }), (error) => {
      assert.equal(error.code, "NOT_FOUND");
      assert.equal(error.target, "resource");
      assert.equal(error.rule, "RES_MATCHING_REQUIRED");
    });
    assert.deepEqual(await ids(provider, "items", ID_KEY, ["nope"]), []);
  } finally {
    await cleanup(client);
  }
});

integration(`system Collections: readable empty before creation, left out of listCollections${suffix}`, async () => {
  const { client, database, provider } = await fresh();
  try {
    assert.deepEqual(await provider.collection("@schema", {}), { slug: "@schema", key: ID_KEY });
    assert.deepEqual(await ids(provider, "@schema", ID_KEY, ["items"]), []);
    await run(provider, { kind: "insert", collection: "@schema", key: ID_KEY, resources: [{ _id: "items", schema: { $id: "x", type: "object" } }] });
    await run(provider, { kind: "insert", collection: "items/@views", key: ID_KEY, resources: [{ _id: "v" }] });
    await run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "i" }] });
    await client.db(database).createCollection("system.js").catch(() => undefined);
    assert.deepEqual(await provider.listCollections?.({}), ["items"]);
    assert.deepEqual(await ids(provider, "@schema", ID_KEY, ["items"]), [{ _id: "items", schema: { $id: "x", type: "object" } }]);

    const without = await createMongoProvider({ client, database, transactions: false, systemCollections: false });
    assert.equal(await without.collection("@operations", {}), null);
    assert.equal(await without.collection("@schema", {}), null); // exists in MongoDB, still no Collection
    assert.equal(without.capabilities().systemCollections, false);
  } finally {
    await cleanup(client);
  }
});

integration(`generator provider: distinct ObjectId hex IDs in request order${suffix}`, async () => {
  const { client, provider } = await fresh({ generator: "provider" });
  try {
    assert.equal(provider.capabilities().ids.generator, "provider");
    const result = await run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ n: 1 }, { n: 2 }, { _id: "given", n: 3 }, { n: 4 }] });
    assert.equal(result.kind, "insert");
    const resources = result.kind === "insert" ? result.resources : [];
    assert.deepEqual(resources.map((r) => r.n), [1, 2, 3, 4]);
    const generated = resources.map((r) => r._id as string);
    assert.equal(generated[2], "given");
    for (const id of [generated[0], generated[1], generated[3]]) assert.match(id as string, /^[0-9a-f]{24}$/);
    assert.equal(new Set(generated).size, 4);
    assert.deepEqual(await ids(provider, "items", ID_KEY, generated), resources);
    assert.throws(() => provider.prepare({ kind: "insert", collection: "c", key: TOP, resources: [{ n: 1 }] }, ctxOf()), TypeError);
  } finally {
    await cleanup(client);
  }
});

integration(`failWrites: a failure of the second of three Resources writes none${suffix}`, async () => {
  const failure = new CrudError("INTERNAL", "simulated");
  let armed = true;
  const { client, provider } = await fresh({ failWrites: (_request, resource) => (armed && resource.fail === true ? failure : undefined) });
  try {
    const three = [{ _id: "a" }, { _id: "b", fail: true }, { _id: "c" }];
    await assert.rejects(run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: three }), (error) => error === failure);
    assert.deepEqual(await ids(provider, "items", ID_KEY, ["a", "b", "c"]), []);

    armed = false;
    await run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: three });
    armed = true;
    await assert.rejects(run(provider, { kind: "replace", collection: "items", key: ID_KEY, id: "a", resource: { _id: "a", fail: true } }), (error) => error === failure);
    assert.deepEqual(await ids(provider, "items", ID_KEY, ["a"]), [{ _id: "a" }]);
    // Remove checks every existing Resource before removing any.
    await assert.rejects(run(provider, { kind: "remove", collection: "items", key: ID_KEY, ids: ["a", "c", "b"] }), (error) => error === failure);
    assert.equal((await ids(provider, "items", ID_KEY, ["a", "b", "c"])).length, 3);
    // NOT_FOUND precedes failWrites on replace, as in the memory provider.
    await rejects(run(provider, { kind: "replace", collection: "items", key: ID_KEY, id: "z", resource: { _id: "z", fail: true } }), (error) => assert.equal(error.code, "NOT_FOUND"));
  } finally {
    await cleanup(client);
  }
});

integration(`progress: reported after each Resource of a write on several${suffix}`, async () => {
  const { client, provider } = await fresh();
  try {
    const calls: [number, number | undefined][] = [];
    const ctx = ctxOf({ progress: (done, total) => void calls.push([done, total]) });
    await run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "a" }, { _id: "b" }, { _id: "c" }] }, ctx);
    assert.deepEqual(calls, [[1, 3], [2, 3], [3, 3]]);
    calls.length = 0;
    assert.deepEqual(await run(provider, { kind: "remove", collection: "items", key: ID_KEY, ids: ["a", "x", "c"] }, ctx), { kind: "remove", removed: 2 });
    assert.deepEqual(calls, [[1, 2], [2, 2]]);
    calls.length = 0;
    await run(provider, { kind: "insert", collection: "items", key: ID_KEY, resources: [{ _id: "d" }] }, ctx);
    assert.deepEqual(calls, []); // a write on one Resource reports none
  } finally {
    await cleanup(client);
  }
});

integration(`transactions: detected with hello, and forcing true needs a replica set${suffix}`, async () => {
  const client = await connect();
  try {
    const hello = await client.db("admin").command({ hello: 1 });
    const available = typeof hello.setName === "string" || hello.msg === "isdbgrid";
    const database = freshDatabase(client);
    const detected = await createMongoProvider({ client, database });
    assert.equal(detected.capabilities().transactions, available);
    const off = await createMongoProvider({ client, database, transactions: false });
    assert.equal(off.capabilities().transactions, false);
    if (available) assert.equal((await createMongoProvider({ client, database, transactions: true })).capabilities().transactions, true);
    else await assert.rejects(createMongoProvider({ client, database, transactions: true }), /replica set/);
  } finally {
    await cleanup(client);
  }
});
