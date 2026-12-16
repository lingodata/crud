import { assert, harness } from "../../../test-support/harness.ts";
import {
  compareResources,
  CrudError,
  ID_KEY,
  sortKeys,
  type ExecCtx,
  type KeySpec,
  type Page,
  type PrimitiveRequest,
  type PrimitiveResult,
  type Projection,
  type Resource,
  type SortKey,
  type Warning,
} from "@crud-api/core";
import * as ecson from "@ecson/bson";
import { createCodec, Rel, type Codec } from "@ecson/core";
import { condition, type Filter } from "@unquery/core";
import { Decimal128, Double, Int32, Long, MongoClient, MongoServerError, type CommandStartedEvent } from "mongodb";
import { createMongoProvider, type MongoProvider, type MongoProviderOptions } from "../src/index.ts";
import { timeLimitError } from "../src/errors.ts";
import { DEFAULT_MAX_TIME_MS } from "../src/options.ts";
import { cleanup, connect, freshDatabase, mongoUrl, skipReason } from "./support.ts";

const { test } = harness(import.meta.url);
const integration = skipReason === undefined ? test : test.skip;
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;

const codec: Codec = createCodec({ types: [ecson.bson] });
const TOP: KeySpec = Object.freeze({ kind: "composite", paths: [["store"], ["number"]] });
const IN_ID: KeySpec = Object.freeze({ kind: "composite", paths: [["_id", "store"], ["_id", "number"]] });

interface Ctx extends ExecCtx {
  readonly warnings: Warning[];
}

function ctxOf(): Ctx {
  const warnings: Warning[] = [];
  return { warnings, warn: (warning) => void warnings.push(warning), codec };
}

interface FindOptions {
  readonly key?: KeySpec;
  readonly sort?: readonly SortKey[];
  readonly page?: Page;
  readonly count?: boolean;
  readonly projection?: Projection | null;
  readonly filter?: Filter | null;
}

type Found = Extract<PrimitiveResult, { kind: "find" }>;

function request(collection: string, options: FindOptions = {}): PrimitiveRequest {
  const key = options.key ?? ID_KEY;
  return {
    kind: "find",
    collection,
    key,
    filter: options.filter ?? null,
    sort: options.sort ?? sortKeys(null, key),
    projection: options.projection ?? null,
    page: options.page ?? { kind: "offset", offset: 0, limit: null },
    count: options.count ?? false,
  };
}

async function find(provider: MongoProvider, collection: string, options: FindOptions = {}, ctx: Ctx = ctxOf()): Promise<Found> {
  const result = await provider.execute(provider.prepare(request(collection, options), ctx), ctx);
  assert.equal(result.kind, "find");
  return result as Found;
}

async function fresh(options: Partial<MongoProviderOptions> = {}): Promise<{ client: MongoClient; database: string; provider: MongoProvider }> {
  const client = await connect();
  const database = freshDatabase(client);
  const provider = await createMongoProvider({ client, database, ...options });
  return { client, database, provider };
}

async function insert(provider: MongoProvider, collection: string, resources: Resource[], key: KeySpec = ID_KEY): Promise<void> {
  const ctx = ctxOf();
  await provider.execute(provider.prepare({ kind: "insert", collection, key, resources }, ctx), ctx);
}

async function rejects(promise: Promise<unknown>, check: (error: CrudError) => boolean): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof CrudError, `expected a CrudError, got ${String(caught)}`);
  assert.ok(check(caught), `unexpected ${caught.code} ${caught.rule ?? ""}: ${caught.message}`);
}

const ids = (resources: readonly Resource[]): unknown[] => resources.map((resource) => resource._id);

/** The order `compareResources` gives the same Resources (the expected order of every sort). */
const expectedOrder = (resources: readonly Resource[], keys: readonly SortKey[]): unknown[] => ids([...resources].sort(compareResources(keys, { codec })));

/** Field `v` sorted ascending then descending, by the provider and by `compareResources`; also checks the plan's page concatenation. */
async function assertSorted(provider: MongoProvider, collection: string, total: number, key: KeySpec = ID_KEY): Promise<void> {
  for (const direction of ["asc", "desc"] as const) {
    const keys = sortKeys([{ path: ["v"], modifier: direction === "desc" }], key);
    const all = await find(provider, collection, { key, sort: keys, count: true });
    assert.equal(all.resources.length, total);
    assert.equal(all.matchedCount, total);
    assert.deepEqual(ids(all.resources), expectedOrder(all.resources, keys), direction);
  }
}

// ---------------------------------------------------------------------------------------------------------------

const MIXED: Resource[] = [
  { _id: "null", v: null },
  { _id: "missing" },
  { _id: "two", v: 2 },
  { _id: "one", v: 1n },
  { _id: "b", v: "b" },
  { _id: "a", v: "a" },
  { _id: "object", v: { a: 1 } },
  { _id: "array", v: [1, 2] },
  { _id: "true", v: true },
  { _id: "date", v: new Date(5) },
  { _id: "bytes", v: new Uint8Array([9]) },
  { _id: "rel", v: new Rel({ collection: "users", id: "u1" }) },
];

integration(`mixed types in one Field sort as compareResources, ascending and descending${suffix}`, async () => {
  const { client, provider } = await fresh();
  try {
    await insert(provider, "mixed", MIXED);
    await assertSorted(provider, "mixed", MIXED.length);
    const asc = await find(provider, "mixed", { sort: sortKeys([{ path: ["v"], modifier: false }], ID_KEY) });
    assert.deepEqual(ids(asc.resources), ["missing", "null", "one", "two", "a", "b", "object", "array", "bytes", "true", "date", "rel"]);
  } finally {
    await cleanup(client);
  }
});

integration(`offset and cursor pages concatenate to the full order, natively and in memory${suffix}`, async () => {
  for (const sortInMemoryLimit of [10_000, 0]) {
    const { client, provider } = await fresh({ sortInMemoryLimit });
    try {
      // In memory: mixed types; natively (limit 0): only native kinds.
      const fixture = sortInMemoryLimit === 0 ? MIXED.filter((r) => !["object", "array", "bytes", "rel"].includes(r._id as string)) : MIXED;
      await insert(provider, "pages", fixture);
      const keys = sortKeys([{ path: ["v"], modifier: true }], ID_KEY);
      const full = ids((await find(provider, "pages", { sort: keys })).resources);
      assert.equal(full.length, fixture.length);
      for (const limit of [1, 2, 5]) {
        const byOffset: unknown[] = [];
        for (let offset = 0; offset < fixture.length + limit; offset += limit) {
          byOffset.push(...ids((await find(provider, "pages", { sort: keys, page: { kind: "offset", offset, limit } })).resources));
        }
        assert.deepEqual(byOffset, full, `offset pages of ${limit}`);
        const byCursor: unknown[] = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
          const found: Found = await find(provider, "pages", { sort: keys, page: { kind: "cursor", cursor, limit } });
          byCursor.push(...ids(found.resources));
          assert.ok(found.nextCursor === null || typeof found.nextCursor === "string");
          cursor = found.nextCursor ?? null;
          pages++;
        } while (cursor !== null);
        assert.deepEqual(byCursor, full, `cursor pages of ${limit}`);
        assert.equal(pages, Math.ceil(fixture.length / limit));
      }
      // By `_id` only, without a count: one aggregation, pages concatenate too.
      const byId: unknown[] = [];
      let cursor: string | null = null;
      do {
        const found: Found = await find(provider, "pages", { page: { kind: "cursor", cursor, limit: 3 } });
        byId.push(...ids(found.resources));
        cursor = found.nextCursor ?? null;
      } while (cursor !== null);
      assert.deepEqual(byId, ids([...fixture].sort((a, b) => ((a._id as string) < (b._id as string) ? -1 : 1))));
      const last = await find(provider, "pages", { page: { kind: "cursor", cursor: null, limit: fixture.length } });
      assert.equal(last.nextCursor, null);
      const none = await find(provider, "pages", { page: { kind: "cursor", cursor: null, limit: 0 } });
      assert.deepEqual(none.resources, []);
      assert.equal(typeof none.nextCursor, "string");
    } finally {
      await cleanup(client);
    }
  }
});

integration(`numbers of every BSON type sort natively, by exact value as compareResources${suffix}`, async () => {
  // sortInMemoryLimit 0: any value MongoDB does not order exactly would fail with SORTING_TYPES.
  const { client, database, provider } = await fresh({ sortInMemoryLimit: 0 });
  try {
    const values: unknown[] = [
      new Int32(1),
      new Int32(-1),
      new Int32(0),
      new Double(-0),
      new Double(0),
      new Double(1),
      new Double(1.5),
      new Double(Number.NaN),
      new Double(Number.POSITIVE_INFINITY),
      new Double(Number.NEGATIVE_INFINITY),
      new Double(2 ** 53),
      Long.fromBigInt(2n ** 53n),
      Long.fromBigInt(2n ** 53n + 1n),
      Long.fromBigInt(2n ** 63n - 1n),
      Long.fromBigInt(-(2n ** 63n)),
      new Double(2 ** 63),
      new Double(-(2 ** 63)),
      new Double(9007199254740993.5),
      new Double(1e300),
      new Double(-1e-300),
      Long.fromBigInt(1n),
    ];
    const numbers = client.db(database).collection<{ _id: string; v: unknown }>("numbers");
    await numbers.insertMany(values.map((v, i) => ({ _id: `n${String(i).padStart(2, "0")}`, v })));
    await assertSorted(provider, "numbers", values.length);
    // Decimals: MongoDB compares them with doubles after rounding to 34 digits; they take the in-memory path.
    await numbers.insertOne({ _id: "decimal", v: Decimal128.fromString("0.1000000000000000055511151231257827") });
    await rejects(find(provider, "numbers", { sort: sortKeys([{ path: ["v"], modifier: false }], ID_KEY) }), (e) => e.code === "UNSUPPORTED" && e.rule === "SORTING_TYPES");
    const inMemory = await createMongoProvider({ client, database });
    await numbers.insertOne({ _id: "decimal2", v: Decimal128.fromString("-3") });
    await assertSorted(inMemory, "numbers", values.length + 2);
  } finally {
    await cleanup(client);
  }
});

integration(`strings, ObjectIds, booleans and dates sort natively; strings by code point${suffix}`, async () => {
  const { client, provider } = await fresh({ sortInMemoryLimit: 0 });
  try {
    await insert(provider, "kinds", [
      { _id: "emoji", v: "\u{1F600}" },
      { _id: "replacement", v: "�" },
      { _id: "upper", v: "B" },
      { _id: "lower", v: "a" },
      { _id: "prefix", v: "ab" },
      { _id: "empty", v: "" },
      { _id: "oid2", v: new ecson.ObjectId("ffffffffffffffffffffffff") },
      { _id: "oid1", v: new ecson.ObjectId("507f1f77bcf86cd799439011") },
      { _id: "false", v: false },
      { _id: "true", v: true },
      { _id: "late", v: new Date(10) },
      { _id: "early", v: new Date(-10) },
      { _id: "n", v: 3 },
      { _id: "null", v: null },
      { _id: "missing" },
    ]);
    await assertSorted(provider, "kinds", 15);
    const asc = await find(provider, "kinds", { sort: sortKeys([{ path: ["v"], modifier: false }], ID_KEY) });
    const order = ids(asc.resources);
    assert.ok(order.indexOf("replacement") < order.indexOf("emoji"), "U+FFFD before U+1F600 (code points, not UTF-16 units)");
  } finally {
    await cleanup(client);
  }
});

integration(`a collection with a case-insensitive default collation still sorts "B" before "a"${suffix}`, async () => {
  const { client, database, provider } = await fresh({ sortInMemoryLimit: 0 });
  try {
    await client.db(database).createCollection("ci", { collation: { locale: "en", strength: 1 } });
    await insert(provider, "ci", [
      { _id: "a", v: "a" },
      { _id: "B", v: "B" },
    ]);
    const byField = await find(provider, "ci", { sort: sortKeys([{ path: ["v"], modifier: false }], ID_KEY), count: true });
    assert.deepEqual(ids(byField.resources), ["B", "a"]);
    const byId = await find(provider, "ci");
    assert.deepEqual(ids(byId.resources), ["B", "a"]);
  } finally {
    await cleanup(client);
  }
});

integration(`SORTING_ARRAY_PATH: items[0].price and items.price as the spec's example, one Warning over every matched Resource${suffix}`, async () => {
  const { client, provider } = await fresh();
  try {
    await insert(provider, "orders", [
      { _id: "a", items: [{ price: 5 }, { price: 9 }] },
      { _id: "b", items: { price: 7 } },
      { _id: "c", items: [{ price: 1 }] },
    ]);
    const indexed = await find(provider, "orders", { sort: sortKeys([{ path: ["items", 0, "price"], modifier: false }], ID_KEY) });
    assert.deepEqual(ids(indexed.resources), ["b", "c", "a"]);
    const ctx = ctxOf();
    const crossing = await find(provider, "orders", { sort: sortKeys([{ path: ["items", "price"], modifier: false }], ID_KEY) }, ctx);
    assert.deepEqual(ids(crossing.resources), ["a", "c", "b"]);
    assert.deepEqual(
      ctx.warnings.map((w) => [w.code, w.field]),
      [["SORT_ARRAY_PATH", "items.price"]],
    );
    // The crossing Resources are not on the page: the Warning is still reported, once.
    const paged = ctxOf();
    const page = await find(
      provider,
      "orders",
      { sort: sortKeys([{ path: ["items", "price"], modifier: true }, { path: ["items", "price"], modifier: false }], ID_KEY), page: { kind: "offset", offset: 0, limit: 1 } },
      paged,
    );
    assert.deepEqual(ids(page.resources), ["b"]);
    assert.deepEqual(
      paged.warnings.map((w) => [w.code, w.field]),
      [["SORT_ARRAY_PATH", "items.price"]],
    );
    // A page past the end still reports it.
    const past = ctxOf();
    await find(provider, "orders", { sort: sortKeys([{ path: ["items", "price"], modifier: false }], ID_KEY), page: { kind: "offset", offset: 10, limit: 1 } }, past);
    assert.equal(past.warnings.length, 1);
  } finally {
    await cleanup(client);
  }
});

integration(`matchedCount: the total of matched Resources, only when asked and declared${suffix}`, async () => {
  const { client, database, provider } = await fresh();
  try {
    await insert(provider, "c", MIXED);
    const counted = await find(provider, "c", { count: true, page: { kind: "offset", offset: 2, limit: 3 } });
    assert.equal(counted.matchedCount, MIXED.length);
    assert.equal(counted.resources.length, 3);
    const uncounted = await find(provider, "c", { page: { kind: "offset", offset: 2, limit: 3 } });
    assert.equal(uncounted.matchedCount, undefined);
    assert.equal(uncounted.nextCursor, undefined);
    const empty = await find(provider, "nothing", { count: true, sort: sortKeys([{ path: ["v"], modifier: false }], ID_KEY) });
    assert.deepEqual(empty, { kind: "find", resources: [], matchedCount: 0 });
    const noCount = await createMongoProvider({ client, database, count: false });
    assert.equal((await find(noCount, "c", { count: true })).matchedCount, undefined);
  } finally {
    await cleanup(client);
  }
});

integration(`sortInMemoryLimit: more matched Resources than the limit with values MongoDB cannot sort fail (SORTING_TYPES)${suffix}`, async () => {
  const { client, provider } = await fresh({ sortInMemoryLimit: 2 });
  try {
    await insert(provider, "objects", [
      { _id: "x", v: { a: 1 } },
      { _id: "y", v: { a: 2 } },
      { _id: "z", v: { b: 0 } },
    ]);
    await rejects(find(provider, "objects", { sort: sortKeys([{ path: ["v"], modifier: false }], ID_KEY) }), (e) => e.code === "UNSUPPORTED" && e.rule === "SORTING_TYPES");
    // A failing sort reports no SORT_ARRAY_PATH Warning, even when a path crosses an array.
    await insert(provider, "objects", [{ _id: "w", v: { c: 0 }, w: [{ a: 1 }] }]);
    const ctx = ctxOf();
    await rejects(
      find(provider, "objects", { sort: sortKeys([{ path: ["w", "a"], modifier: false }, { path: ["v"], modifier: false }], ID_KEY) }, ctx),
      (e) => e.rule === "SORTING_TYPES",
    );
    assert.deepEqual(ctx.warnings, []);
    // The same Resources by Resource ID: native, no limit involved.
    assert.deepEqual(ids((await find(provider, "objects", { count: true })).resources), ["w", "x", "y", "z"]);
  } finally {
    await cleanup(client);
  }
});

integration(`a top-level composite key: _id and paths through it are missing, as on the Resource${suffix}`, async () => {
  const { client, provider } = await fresh({ sortInMemoryLimit: 0 });
  try {
    // The stored `_id` is the canonical ID text ("10,1" sorts before "2,1"); the Resources have no `_id`.
    await insert(provider, "top", [
      { store: 2, number: 1, items: [{ x: 1 }] },
      { store: 10, number: 1 },
      { store: 3, number: 1 },
    ], TOP);
    for (const path of [["_id"], ["_id", "x"], ["_id", 0], ["_id", "x", "y"]]) {
      for (const modifier of [false, true]) {
        const keys = sortKeys([{ path, modifier }], TOP);
        const ctx = ctxOf();
        const found = await find(provider, "top", { key: TOP, sort: keys, count: true }, ctx);
        const order = found.resources.map((r) => r.store);
        assert.deepEqual(order, [...found.resources].sort(compareResources(keys, { codec })).map((r) => r.store), JSON.stringify(path));
        assert.deepEqual(order, [2, 3, 10], JSON.stringify(path));
        assert.deepEqual(ctx.warnings, [], "a path through the hidden _id never crosses an array");
      }
    }
  } finally {
    await cleanup(client);
  }
});

integration(`composite keys sort by their key paths as compareResources${suffix}`, async () => {
  const { client, provider } = await fresh({ sortInMemoryLimit: 0 });
  try {
    await insert(provider, "top", [
      { store: "b", number: 1, v: 1 },
      { store: "a", number: 10, v: 1 },
      { store: "a", number: 9, v: 2 },
    ], TOP);
    const top = await find(provider, "top", { key: TOP });
    assert.deepEqual(top.resources.map((r) => [r.store, r.number]), [["a", 9], ["a", 10], ["b", 1]]);
    await assertSorted(provider, "top", 3, TOP);
    await insert(provider, "inside", [
      { _id: { store: "b", number: 1 }, v: "x" },
      { _id: { store: "a", number: 10 }, v: "x" },
      { _id: { store: "a", number: 9 }, v: null },
    ], IN_ID);
    const inside = await find(provider, "inside", { key: IN_ID });
    assert.deepEqual(inside.resources.map((r) => r._id), [{ store: "a", number: 9 }, { store: "a", number: 10 }, { store: "b", number: 1 }]);
    await assertSorted(provider, "inside", 3, IN_ID);
  } finally {
    await cleanup(client);
  }
});

integration(`projection push-down: the Projection applied, with names MongoDB would read as paths kept whole${suffix}`, async () => {
  const { client, provider } = await fresh();
  try {
    await insert(provider, "p", [
      { _id: "1", name: "x", other: 1, nested: { a: 1, b: 2 }, "dot.ted": 3, v: 2 },
      { _id: "2", name: "y", other: 2, nested: { a: 3, b: 4 }, "dot.ted": 4, v: 1 },
    ]);
    const sort = sortKeys([{ path: ["v"], modifier: false }], ID_KEY);
    const included = await find(provider, "p", { sort, projection: { include: [["_id"], ["name"], ["nested", "a"]], exclude: [] } });
    assert.deepEqual(included.resources, [
      { _id: "2", name: "y", nested: { a: 3 } },
      { _id: "1", name: "x", nested: { a: 1 } },
    ]);
    const excluded = await find(provider, "p", { sort, projection: { include: null, exclude: [["other"], ["nested", "b"], ["v"]] } });
    assert.deepEqual(excluded.resources, [
      { _id: "2", name: "y", nested: { a: 3 }, "dot.ted": 4 },
      { _id: "1", name: "x", nested: { a: 1 }, "dot.ted": 3 },
    ]);
    const dotted = await find(provider, "p", { sort, projection: { include: [["_id"], ["dot.ted"]], exclude: [] } });
    assert.deepEqual(dotted.resources, [
      { _id: "2", "dot.ted": 4 },
      { _id: "1", "dot.ted": 3 },
    ]);
    const byId = await find(provider, "p", { projection: { include: [["name"]], exclude: [] }, page: { kind: "offset", offset: 0, limit: 1 } });
    assert.deepEqual(byId.resources, [{ name: "x" }]);
  } finally {
    await cleanup(client);
  }
});

test("prepare find: page checks and refusals as @crud-api/memory, before any I/O", async () => {
  const { MongoClient } = await import("mongodb");
  const offline = (options: Partial<MongoProviderOptions> = {}): Promise<MongoProvider> =>
    createMongoProvider({ client: new MongoClient("mongodb://127.0.0.1:1"), database: "offline", transactions: false, ...options });
  const provider = await offline();
  const ctx = ctxOf();
  const prepare = (options: FindOptions, on: MongoProvider = provider): unknown => on.prepare(request("c", options), ctx);
  assert.ok(Object.isFrozen(prepare({})));
  assert.throws(() => prepare({ page: { kind: "offset", offset: 0, limit: -1 } }), RangeError);
  assert.throws(() => prepare({ page: { kind: "offset", offset: -1, limit: 1 } }), RangeError);
  const capped = await offline({ maxLimit: 10 });
  assert.throws(() => prepare({ page: { kind: "offset", offset: 0, limit: 11 } }, capped), /at most 10/);
  assert.throws(() => prepare({ page: { kind: "offset", offset: 0, limit: null } }, capped), RangeError);
  prepare({ page: { kind: "offset", offset: 0, limit: 10 } }, capped);
  const isUnsupported = (rule?: string) => (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && error.rule === rule;
  const noOffset = await offline({ offset: false });
  assert.throws(() => prepare({ page: { kind: "offset", offset: 1, limit: 1 } }, noOffset), isUnsupported("PAGINATION_OFFSET"));
  prepare({ page: { kind: "offset", offset: 0, limit: 1 } }, noOffset);
  const noCursor = await offline({ cursor: false });
  assert.throws(() => prepare({ page: { kind: "cursor", cursor: null, limit: 1 } }, noCursor), isUnsupported("PAGINATION_CURSOR"));
  for (const cursor of ["", "!!", "eDE", btoa("o-1"), btoa("o01"), btoa(`o${2 ** 60}`)]) {
    assert.throws(
      () => prepare({ page: { kind: "cursor", cursor, limit: 1 } }),
      (error: unknown) => error instanceof CrudError && error.code === "INVALID_INPUT" && error.rule === "PAGINATION_CURSOR",
      cursor,
    );
  }
  // A filter is translated in `prepare`: an operator outside `operators` fails there (UnQuery OPS_UNSUPPORTED_FAIL).
  const onlyEq = await offline({ operators: ["eq"] });
  assert.throws(
    () => prepare({ filter: condition(["a"], "ne", 1) }, onlyEq),
    (error: unknown) => isUnsupported("SEARCH_QUERY_UNQUERY")(error) && (error as CrudError).data.unqueryCode === "OPS_UNSUPPORTED_FAIL",
  );
  assert.ok(Object.isFrozen(prepare({ filter: condition(["a"], "eq", 1) }, onlyEq)));
  assert.throws(() => provider.prepare({ ...(request("c") as object), native: { format: "text/x", text: "" } } as PrimitiveRequest, ctx), isUnsupported("SEARCH_QUERY_FORMATS"));
  assert.throws(
    () => provider.prepare({ ...(request("c") as object), view: { format: "application/x", query: { kind: "json", value: [] } } } as PrimitiveRequest, ctx),
    isUnsupported("VIEW_QUERY_FORMAT"),
  );
  await assert.rejects(offline({ sortInMemoryLimit: -1 }), RangeError);
  await offline({ sortInMemoryLimit: 0 });
});

integration(`D210: a find that reads several times does so in one snapshot session on a replica set, also with transactions: false; one read, or a standalone server, reads plainly${suffix}`, async () => {
  const shared = await connect();
  const database = freshDatabase(shared);
  const monitored = await MongoClient.connect(mongoUrl() as string, { monitorCommands: true });
  try {
    const replicaSet = typeof (await monitored.db("admin").command({ hello: 1 })).setName === "string";
    const reads: CommandStartedEvent[] = [];
    monitored.on("commandStarted", (event) => {
      if (event.commandName === "aggregate" || event.commandName === "find") reads.push(event);
    });
    const level = (event: CommandStartedEvent): unknown => (event.command.readConcern as { level?: unknown } | undefined)?.level;
    // Snapshot sessions need no transactions: the topology decides, not the `transactions` option.
    for (const transactions of [undefined, false]) {
      const provider = await createMongoProvider({ client: monitored, database, ...(transactions === undefined ? {} : { transactions }) });
      assert.equal(provider.capabilities().transactions, transactions === undefined && replicaSet);
      await insert(provider, transactions === undefined ? "s" : "t", [{ _id: "a", v: 2 }, { _id: "b", v: 1 }, { _id: "c", v: 3 }]);
      // Statistics, then the page: two reads.
      reads.length = 0;
      const sorted = await find(provider, transactions === undefined ? "s" : "t", { sort: sortKeys([{ path: ["v"], modifier: false }], ID_KEY), count: true });
      assert.deepEqual(ids(sorted.resources), ["b", "a", "c"]);
      assert.equal(sorted.matchedCount, 3);
      assert.ok(reads.length >= 2, `${reads.length} reads`);
      const sessions = new Set(reads.map((event) => JSON.stringify(event.command.lsid)));
      if (replicaSet) {
        assert.deepEqual(reads.map(level), reads.map(() => "snapshot"));
        assert.equal(sessions.size, 1, "one session for every read");
        const atClusterTime = reads.map((event) => (event.command.readConcern as { atClusterTime?: { toString(): string } }).atClusterTime?.toString());
        assert.ok(atClusterTime.slice(1).every((time) => time !== undefined && time === atClusterTime[1]), "the later reads at the first one's time");
      } else {
        assert.ok(reads.every((event) => level(event) === undefined), "no snapshot on a standalone server");
      }
      // One read (no sort, no count): no snapshot session.
      reads.length = 0;
      assert.equal((await find(provider, transactions === undefined ? "s" : "t")).resources.length, 3);
      assert.equal(reads.length, 1);
      assert.equal(level(reads[0] as CommandStartedEvent), undefined);
    }
  } finally {
    await monitored.close();
    await cleanup(shared);
  }
});

test("D333: maxTimeMS is a non-negative integer, default 30 000; MaxTimeMSExpired is UNSUPPORTED with data.maxTimeMS", async () => {
  assert.equal(DEFAULT_MAX_TIME_MS, 30_000);
  for (const maxTimeMS of [-1, 1.5, Number.NaN]) {
    await assert.rejects(createMongoProvider({ client: new MongoClient("mongodb://localhost:1"), database: "x", maxTimeMS }), RangeError);
  }
  const expired = new MongoServerError({ code: 50, codeName: "MaxTimeMSExpired", errmsg: "operation exceeded time limit" });
  const mapped = timeLimitError(expired, 250);
  assert.ok(mapped instanceof CrudError && mapped.code === "UNSUPPORTED" && mapped.rule === undefined);
  assert.deepEqual(mapped.data, { maxTimeMS: 250 });
  assert.equal(mapped.cause, expired);
  const other = new MongoServerError({ code: 2, errmsg: "bad value" });
  assert.equal(timeLimitError(other, 250), other);
});

integration(`D333: every read of a find carries maxTimeMS (none with 0), and a read past it fails with UNSUPPORTED${suffix}`, async () => {
  const shared = await connect();
  const database = freshDatabase(shared);
  const monitored = await MongoClient.connect(mongoUrl() as string, { monitorCommands: true });
  try {
    const reads: CommandStartedEvent[] = [];
    monitored.on("commandStarted", (event) => {
      if (event.commandName === "aggregate") reads.push(event);
    });
    const sorted = { sort: sortKeys([{ path: ["v"], modifier: false }], ID_KEY), count: true } as const;
    const provider = await createMongoProvider({ client: monitored, database });
    await insert(provider, "s", [{ _id: "a", v: 2 }, { _id: "b", v: 1 }]);
    await find(provider, "s", sorted);
    assert.ok(reads.length >= 2);
    assert.deepEqual(reads.map((event) => event.command.maxTimeMS), reads.map(() => 30_000));
    reads.length = 0;
    await find(await createMongoProvider({ client: monitored, database, maxTimeMS: 0 }), "s", sorted);
    assert.ok(reads.length >= 2 && reads.every((event) => !("maxTimeMS" in event.command)));
    // A real expiry: MongoDB checks the limit while it works, so a slow enough read over many documents passes 1 ms.
    await shared.db(database).collection<{ _id: string }>("big").insertMany(Array.from({ length: 50_000 }, (_, i) => ({ _id: `r${i}`, v: i % 997, t: `text ${i}`.repeat(20) })));
    const slow = await createMongoProvider({ client: shared, database, maxTimeMS: 1 });
    await assert.rejects(
      find(slow, "big", { ...sorted, filter: condition(["t"], "like", "%9999%") }),
      (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && (error.data as { maxTimeMS?: number }).maxTimeMS === 1,
    );
  } finally {
    await monitored.close();
    await cleanup(shared);
  }
});
