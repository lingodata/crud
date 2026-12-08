// D200: the native View format, MongoDB aggregation pipelines with bound values. Unit tests of `parsePipeline` (no
// server), then Views through a Server with `views()`, `schema()` and `metadata()` over MongoDB (CRUD_MONGODB_URL).
import { assert, harness } from "../../../test-support/harness.ts";
import { createCrudServer, CrudError, ID_KEY, UNQUERY_JSON, type CrudServer, type PrepareCtx, type OperationResult, type RenderedQuery, type Resource } from "@crud-api/core";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";
import { views } from "@crud-api/views";
import * as ecson from "@ecson/bson";
import { createCodec, Rel, type Codec } from "@ecson/core";
import { DBRef, Double, Int32, Long, type MongoClient } from "mongodb";
import { createMongoProvider, MONGO_PIPELINE_FORMAT, parsePipeline, VIEW_STAGES, type MongoProvider, type MongoTestHarness } from "../src/index.ts";
import { cleanup, connect, freshDatabase, skipReason } from "./support.ts";

const { test } = harness(import.meta.url);
const integration = skipReason === undefined ? test : test.skip;
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;

const codec: Codec = createCodec({ types: [ecson.bson] });

/** A text query: template text with `{ value }` segments where the tags were. */
const text = (...segments: (string | { value: unknown })[]): RenderedQuery => ({ kind: "text", segments });
const json = (value: unknown): RenderedQuery => ({ kind: "json", value });
const parse = (query: RenderedQuery, allowed: ReadonlySet<string> = VIEW_STAGES) => parsePipeline(query, codec, allowed);

function refused(code: string, rule: string): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof CrudError, String(error));
    assert.equal(error.code, code, error.message);
    assert.equal(error.rule, rule, error.message);
    return true;
  };
}

/** A client whose database fails on any use: a provider over it is created, but never reads nor writes. */
const offline = { db: () => new Proxy({}, { get: (_, name) => assert.fail(`the provider used the database (${String(name)})`) }) } as unknown as MongoClient;

// ---------------------------------------------------------------------------------------------------------------
// parsePipeline, without a server

test("text queries: each value is bound as BSON where its tag was, never as text (VIEW_TEMPLATE_ENCODING)", () => {
  const at = new Date("2026-12-01T00:00:00.000Z");
  const stages = parse(text('[{ "$match": { "status": ', { value: "paid" }, ', "at": { "$gte": ', { value: at }, ' }, "n": { "$in": ', { value: [1, 2n] }, " } } }]"));
  assert.equal(stages.length, 1);
  const match = (stages[0] as { $match: Record<string, unknown> }).$match;
  assert.equal(match.status, "paid");
  assert.deepEqual((match.at as { $gte: Date }).$gte, at);
  const list = (match.n as { $in: unknown[] }).$in;
  assert.ok(list[0] instanceof Int32 && list[0].value === 1);
  assert.ok(list[1] instanceof Long && list[1].toBigInt() === 2n);
  // A value that is text holding JSON stays one string.
  const injected = parse(text('[{ "$match": { "status": ', { value: '"x", "$where": "1"' }, " } }]"));
  assert.deepEqual(injected, [{ $match: { status: '"x", "$where": "1"' } }]);
});

test("text queries: a value inside a string literal, as a member name, or an object fails VIEW_TEMPLATE_ENCODING", () => {
  const encoding = refused("INVALID_INPUT", "VIEW_TEMPLATE_ENCODING");
  assert.throws(() => parse(text('[{ "$match": { "status": "', { value: "paid" }, '" } }]')), encoding);
  assert.throws(() => parse(text('[{ "$match": { ', { value: "status" }, ': 1 } }]')), encoding);
  assert.throws(() => parse(text('[{ "$match": { "status": ', { value: { $ne: 1 } }, " } }]")), encoding);
  assert.throws(() => parse(text('[{ "$match": { "status": { "$in": ', { value: ["a", { b: 1 }] }, " } } }]")), encoding);
});

test("json queries (object templates, VIEW_TEMPLATE_OBJECT): values in place become BSON, operator names stay", () => {
  const at = new Date(5);
  const stages = parse(json([{ $match: { at: { $lt: at }, n: 1.5, big: 3n } }, { $group: { _id: "$status", n: { $sum: 1 } } }]));
  const match = (stages[0] as { $match: Record<string, unknown> }).$match;
  assert.deepEqual((match.at as { $lt: Date }).$lt, at);
  assert.ok(match.n instanceof Double && match.n.value === 1.5);
  assert.ok(match.big instanceof Long);
  const group = (stages[1] as { $group: { _id: unknown; n: { $sum: unknown } } }).$group;
  assert.equal(group._id, "$status");
  assert.ok(group.n.$sum instanceof Int32);
});

test("a reference bound as a Field's whole condition is matched with $eq; in an expression it needs $literal", () => {
  const rel = new Rel({ collection: "users", id: "u1", data: { name: "Ann" } });
  const [stage] = parse(text('[{ "$match": { "owner": ', { value: rel }, " } }]"));
  const condition = (stage as { $match: { owner: { $eq: unknown } } }).$match.owner;
  assert.ok(Object.hasOwn(condition, "$eq"), "wrapped in $eq");
  const dbref = (parse(json([{ $match: { owner: new Rel({ collection: "users", id: "u1" }) } }]))[0] as { $match: { owner: { $eq: unknown } } }).$match.owner;
  assert.ok(dbref.$eq instanceof DBRef);
  // As an operand it is a value already.
  const [operand] = parse(text('[{ "$match": { "owner": { "$ne": ', { value: rel }, " } } }]"));
  assert.ok(!Object.hasOwn((operand as { $match: { owner: Record<string, unknown> } }).$match.owner.$ne as object, "$eq"));
  assert.throws(() => parse(text('[{ "$addFields": { "owner": ', { value: rel }, " } }]")), refused("INVALID_INPUT", "VIEW_TEMPLATE_ENCODING"));
  assert.ok(parse(text('[{ "$addFields": { "owner": { "$literal": ', { value: rel }, " } } }]")).length === 1);
});

test("a bound string starting with $ is a value in $match and in $literal, refused where it would be a field path", () => {
  assert.deepEqual(parse(text('[{ "$match": { "code": ', { value: "$secret" }, " } }]")), [{ $match: { code: "$secret" } }]);
  assert.deepEqual(parse(text('[{ "$project": { "code": { "$literal": ', { value: "$secret" }, " } } }]")), [{ $project: { code: { $literal: "$secret" } } }]);
  const encoding = refused("INVALID_INPUT", "VIEW_TEMPLATE_ENCODING");
  assert.throws(() => parse(text('[{ "$project": { "code": ', { value: "$secret" }, " } }]")), encoding);
  assert.throws(() => parse(text('[{ "$group": { "_id": ', { value: "$$ROOT" }, " } }]")), encoding);
  assert.throws(() => parse(text('[{ "$unwind": ', { value: "$items" }, " }]")), encoding);
  assert.throws(() => parse(text('[{ "$match": { "$expr": { "$eq": ["$a", ', { value: ["$b"] }, "] } } }]")), encoding);
  // Plain values are values everywhere.
  const stages = parse(text('[{ "$limit": ', { value: 5 }, ' }, { "$project": { "label": ', { value: "total" }, " } }]"));
  assert.ok((stages[0] as { $limit: unknown }).$limit instanceof Int32);
  assert.deepEqual(stages[1], { $project: { label: "total" } });
});

test("malformed pipelines fail INVALID_INPUT, rule VIEW_QUERY", () => {
  const invalid = refused("INVALID_INPUT", "VIEW_QUERY");
  assert.throws(() => parse(text('{ "$match": {} }')), invalid);
  assert.throws(() => parse(text("[{ ")), invalid);
  assert.throws(() => parse(json({ $match: {} })), invalid);
  assert.throws(() => parse(json([{ $match: {}, $limit: 1 }])), invalid);
  assert.throws(() => parse(json([{}])), invalid);
  assert.throws(() => parse(json(["$match"])), invalid);
  assert.throws(() => parse(json([{ match: {} }])), invalid);
  assert.throws(() => parse(json([{ $match: { "a\u0000b": 1 } }])), invalid);
  assert.throws(() => parse(json([{ $facet: { a: { $match: {} } } }])), invalid);
  assert.deepEqual(parse(json([])), []);
});

test("stages outside the allow-list and server-side JavaScript fail UNSUPPORTED, rule VIEW_QUERY, at any depth (D200)", () => {
  const no = refused("UNSUPPORTED", "VIEW_QUERY");
  for (const stage of [
    { $out: "stolen" },
    { $merge: { into: "stolen" } },
    { $lookup: { from: "users", localField: "u", foreignField: "_id", as: "user" } },
    { $graphLookup: { from: "users", startWith: "$u", connectFromField: "u", connectToField: "_id", as: "x" } },
    { $unionWith: "users" },
    { $documents: [{ a: 1 }] },
    { $collStats: {} },
    { $currentOp: {} },
    { $where: "true" },
  ]) {
    assert.throws(() => parse(json([stage])), no, JSON.stringify(stage));
  }
  // Nested in $facet sub-pipelines, expressions, $match documents and accumulators.
  assert.throws(() => parse(json([{ $facet: { a: [{ $lookup: { from: "users", as: "u", pipeline: [] } }] } }])), no);
  assert.throws(() => parse(json([{ $facet: { a: [{ $project: { x: { $function: { body: "return 1", args: [], lang: "js" } } } }] } }])), no);
  assert.throws(() => parse(json([{ $match: { $where: "this.a > 1" } }])), no);
  assert.throws(() => parse(json([{ $match: { $and: [{ a: 1 }, { $where: "true" }] } }])), no);
  assert.throws(() => parse(json([{ $match: { $expr: { $function: { body: "return true", args: [], lang: "js" } } } }])), no);
  assert.throws(() => parse(json([{ $group: { _id: null, x: { $accumulator: {} } } }])), no);
  assert.throws(() => parse(json([{ $setWindowFields: { output: { x: { $function: {} } } } }])), no);
  assert.throws(() => parse(text('[{ "$match": { "a": ', { value: 1 }, ' } }, { "$out": "stolen" }]')), no);
});

test("viewStages replaces the allow-list: sub-pipelines are checked against it; $out and $merge are never allowed", async () => {
  const allowed = new Set([...VIEW_STAGES, "$lookup"]);
  assert.equal(parse(json([{ $lookup: { from: "users", as: "u", pipeline: [{ $match: { a: 1 } }] } }]), allowed).length, 1);
  assert.throws(() => parse(json([{ $lookup: { from: "users", as: "u", pipeline: [{ $unionWith: "x" }] } }]), allowed), refused("UNSUPPORTED", "VIEW_QUERY"));
  assert.throws(() => parse(json([{ $limit: 1 }]), new Set(["$match"])), refused("UNSUPPORTED", "VIEW_QUERY"));
  for (const stage of ["$out", "$merge", "match", ""]) {
    await assert.rejects(createMongoProvider({ client: offline, database: "x", transactions: false, viewStages: [stage] }), RangeError, stage);
  }
});

test("capabilities: the pipeline format, combined with the Client's filter and sort", async () => {
  const provider = await createMongoProvider({ client: offline, database: "x", transactions: false });
  const capabilities = provider.capabilities();
  assert.deepEqual(capabilities.queryFormats, [MONGO_PIPELINE_FORMAT]);
  assert.deepEqual(capabilities.nativeCombination, { filter: true, sort: true });
});

test("prepare refuses a View with a forbidden stage, a native Search Query in the format and another view format, without I/O", async () => {
  const provider = await createMongoProvider({ client: offline, database: "x", transactions: false });
  const ctx: PrepareCtx = { warn: () => {}, codec };
  const base = { kind: "find", collection: "orders", key: ID_KEY, filter: null, sort: [], projection: null, page: { kind: "offset", offset: 0, limit: null }, count: false } as const;
  assert.throws(() => provider.prepare({ ...base, view: { format: MONGO_PIPELINE_FORMAT, query: json([{ $out: "stolen" }]) } }, ctx), refused("UNSUPPORTED", "VIEW_QUERY"));
  assert.throws(() => provider.prepare({ ...base, native: { format: MONGO_PIPELINE_FORMAT, text: "[]" } }, ctx), refused("UNSUPPORTED", "SEARCH_QUERY_FORMATS"));
  assert.throws(() => provider.prepare({ ...base, view: { format: "application/x-other", query: json([]) } }, ctx), refused("UNSUPPORTED", "VIEW_QUERY_FORMAT"));
});

// ---------------------------------------------------------------------------------------------------------------
// Through a Server, over MongoDB

const ORDERS: Resource[] = [
  { _id: "o1", status: "paid", total: 10, at: new Date("2026-01-10T00:00:00.000Z") },
  { _id: "o2", status: "paid", total: 30, at: new Date("2026-02-10T00:00:00.000Z") },
  { _id: "o3", status: "open", total: 5, at: new Date("2026-03-10T00:00:00.000Z") },
  { _id: "o4", status: "paid", total: 20, at: new Date("2026-04-10T00:00:00.000Z") },
  { _id: "o5", status: "open", total: 7n, at: new Date("2026-05-10T00:00:00.000Z") },
  { _id: "o6", status: "void", total: 1, at: new Date("2026-06-10T00:00:00.000Z") },
];

const BY_STATUS = {
  _id: "by-status",
  queryFormat: MONGO_PIPELINE_FORMAT,
  query: '[{ "$match": { "status": {{status}} } }]',
  params: { type: "object", properties: { status: { type: "string" } }, required: ["status"] },
};
const SINCE = {
  _id: "since",
  queryFormat: MONGO_PIPELINE_FORMAT,
  query: '[{ "$match": { "at": { "$gte": {{since}} } } }]',
  params: { type: "object", properties: { since: { type: "string", format: "date-time", estype: "date" } }, required: ["since"] },
};
const COUNTS = { _id: "counts", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$group": { "_id": "$status", "n": { "$sum": 1 } } }]' };
const NO_ID = {
  _id: "no-id",
  queryFormat: MONGO_PIPELINE_FORMAT,
  query: '[{ "$group": { "_id": "$status", "n": { "$sum": 1 } } }, { "$project": { "_id": 0, "status": "$_id", "n": 1 } }]',
};
const IN_STRING = {
  _id: "in-string",
  queryFormat: MONGO_PIPELINE_FORMAT,
  query: '[{ "$match": { "status": "{{status}}" } }]',
  params: { type: "object", properties: { status: { type: "string" } } },
};
const FORBIDDEN: Resource[] = [
  { _id: "out", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$match": {} }, { "$out": "stolen" }]' },
  { _id: "lookup", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$lookup": { "from": "secrets", "localField": "_id", "foreignField": "_id", "as": "s" } }]' },
  {
    _id: "facet-function",
    queryFormat: MONGO_PIPELINE_FORMAT,
    query: '[{ "$facet": { "a": [{ "$addFields": { "x": { "$function": { "body": "function() { return 1 }", "args": [], "lang": "js" } } } }] } }]',
  },
  { _id: "where", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$match": { "$where": "sleep(100) || true" } }]' },
];

interface Rig {
  client: MongoClient;
  database: string;
  provider: MongoProvider & { readonly testing: MongoTestHarness };
  server: CrudServer;
}

async function rig(): Promise<Rig> {
  const client = await connect();
  const database = freshDatabase(client);
  const provider = await createMongoProvider({ client, database, testing: true });
  // `views()` before `metadata()` (the hash covers the View as stored); `schema()` anywhere (packages/views README).
  const server = createCrudServer({ provider, extensions: [views(), schema(), metadata()] });
  const created = await server.execute({ operation: "create", collection: "orders", resources: ORDERS });
  assert.ok(created.ok, created.ok ? "" : created.error.message);
  const stored = await server.execute({ operation: "create", collection: "orders/@views", resources: [BY_STATUS, SINCE, COUNTS, NO_ID, IN_STRING, ...FORBIDDEN] });
  assert.ok(stored.ok, stored.ok ? "" : stored.error.message);
  return { client, database, provider, server };
}

function items(result: OperationResult): { resources: Resource[]; matchedCount?: number; hasNext?: boolean } {
  if (!result.ok) throw new assert.AssertionError({ message: `expected success, got ${result.error.code} (${result.error.rule}): ${result.error.message}` });
  return { resources: result.resources as Resource[], matchedCount: result.meta.matchedCount, hasNext: result.meta.hasNext };
}

function failed(result: OperationResult, code: string, rule: string): void {
  if (result.ok) throw new assert.AssertionError({ message: `expected ${code} (${rule}), got success` });
  assert.equal(result.error.code, code, `${result.error.rule}: ${result.error.message}`);
  assert.equal(result.error.rule, rule, result.error.message);
}

const byView = (server: CrudServer, view: string, extra: Record<string, unknown> = {}) =>
  server.execute({ operation: "listByView", collection: "orders", view, ...extra });

const ids = (resources: readonly Resource[]): unknown[] => resources.map((resource) => resource._id);

integration(`a View with a parameter lists the matching Resources, the value bound as BSON${suffix}`, async () => {
  const { client, server } = await rig();
  try {
    const paid = items(await byView(server, "by-status", { viewParams: { status: "paid" }, params: { sort: "_id" } }));
    assert.deepEqual(ids(paid.resources), ["o1", "o2", "o4"]);
    assert.deepEqual(paid.resources[0], { ...ORDERS[0], _meta: paid.resources[0]?._meta });
    // A date parameter (VIEW_PARAMS_CONVERT) is a BSON date, so it compares with the stored dates.
    const since = items(await byView(server, "since", { viewParams: { since: "2026-04-01T00:00:00Z" }, params: { sort: "-at" } }));
    assert.deepEqual(ids(since.resources), ["o6", "o5", "o4"]);
    // A value that is JSON text stays one string.
    assert.deepEqual(items(await byView(server, "by-status", { viewParams: { status: '"paid" }, "$where": "true' } })).resources, []);
  } finally {
    await cleanup(client);
  }
});

integration(`an aggregating View returns rows; the Client's filter and sort apply to them (VIEW_AGGREGATED, VIEW_COMBO_QUERY, VIEW_COMBO_SORT)${suffix}`, async () => {
  const { client, server } = await rig();
  try {
    const all = items(await byView(server, "counts", { params: { sort: "_id" } }));
    assert.deepEqual(all.resources, [
      { _id: "open", n: 2 },
      { _id: "paid", n: 3 },
      { _id: "void", n: 1 },
    ]);
    const having = items(await byView(server, "counts", { query: { format: UNQUERY_JSON, text: '{ "n": { "@gt": 1 } }' }, params: { sort: "-n" } }));
    assert.deepEqual(having.resources, [
      { _id: "paid", n: 3 },
      { _id: "open", n: 2 },
    ]);
    assert.equal(having.matchedCount, 2);
    // Rows without `_id`: pages concatenate to the full order.
    const pages: Resource[] = [];
    for (let offset = 0; offset < 3; offset++) pages.push(...items(await byView(server, "no-id", { params: { sort: "n", limit: 1, offset } })).resources);
    assert.deepEqual(pages, [
      { status: "void", n: 1 },
      { status: "open", n: 2 },
      { status: "paid", n: 3 },
    ]);
  } finally {
    await cleanup(client);
  }
});

integration(`the Client's filter is guarded over the View's items, not the Collection (R10)${suffix}`, async () => {
  const { client, server } = await rig();
  try {
    // `o5` holds a long total; the paid orders, the View's items, hold numbers only.
    const narrowed = items(await byView(server, "by-status", { viewParams: { status: "paid" }, query: { format: UNQUERY_JSON, text: '{ "total": { "@gt": 15 } }' }, params: { sort: "_id" } }));
    assert.deepEqual(ids(narrowed.resources), ["o2", "o4"]);
    // Over the open orders, a number and a long: MongoDB would compare across types, so the filter fails.
    failed(await byView(server, "by-status", { viewParams: { status: "open" }, query: { format: UNQUERY_JSON, text: '{ "total": { "@gt": 6 } }' } }), "UNSUPPORTED", "SEARCH_QUERY_UNQUERY");
  } finally {
    await cleanup(client);
  }
});

integration(`a value inside a string literal of a text View fails VIEW_TEMPLATE_ENCODING${suffix}`, async () => {
  const { client, server } = await rig();
  try {
    failed(await byView(server, "in-string", { viewParams: { status: "paid" } }), "INVALID_INPUT", "VIEW_TEMPLATE_ENCODING");
  } finally {
    await cleanup(client);
  }
});

integration(`$out, $lookup, $function nested in $facet and $where in $match fail before any I/O${suffix}`, async () => {
  const { client, database, provider, server } = await rig();
  try {
    const before = await provider.testing.snapshot("orders");
    for (const view of FORBIDDEN) failed(await byView(server, view._id as string), "UNSUPPORTED", "VIEW_QUERY");
    assert.deepEqual(await provider.testing.snapshot("orders"), before);
    const names = (await client.db(database).listCollections({}, { nameOnly: true }).toArray()).map((collection) => collection.name);
    assert.ok(!names.includes("stolen"), "$out wrote nothing");
  } finally {
    await cleanup(client);
  }
});

integration(`a native Search Query in the pipeline format fails UNSUPPORTED, rule SEARCH_QUERY_FORMATS${suffix}`, async () => {
  const { client, server } = await rig();
  try {
    failed(await server.execute({ operation: "list", collection: "orders", query: { format: MONGO_PIPELINE_FORMAT, text: "[]" } }), "UNSUPPORTED", "SEARCH_QUERY_FORMATS");
  } finally {
    await cleanup(client);
  }
});

integration(`a View over a composite key at the top level sees the Resources without MongoDB's _id${suffix}`, async () => {
  const client = await connect();
  const database = freshDatabase(client);
  try {
    const key = ["store", "number"];
    const provider = await createMongoProvider({ client, database, collections: { sales: { key: { kind: "composite", paths: key.map((name) => [name]) } } } });
    const server = createCrudServer({ provider, extensions: [views(), schema(), metadata()] });
    const sales = [
      { store: "a", number: 1, total: 3 },
      { store: "a", number: 2, total: 4 },
      { store: "b", number: 1, total: 5 },
    ];
    assert.ok((await server.execute({ operation: "create", collection: "sales", resources: sales })).ok);
    const view = { _id: "stores", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$group": { "_id": "$store", "total": { "$sum": "$total" }, "has_id": { "$max": { "$ifNull": ["$_id", false] } } } }]' };
    assert.ok((await server.execute({ operation: "create", collection: "sales/@views", resources: view })).ok);
    const rows = items(await server.execute({ operation: "listByView", collection: "sales", view: "stores", params: { sort: "_id" } }));
    assert.deepEqual(rows.resources, [
      { _id: "a", total: 7, has_id: false },
      { _id: "b", total: 5, has_id: false },
    ]);
  } finally {
    await cleanup(client);
  }
});
