// D200: the native View format, MongoDB aggregation pipelines with bound values. Unit tests of `parsePipeline` (no
// server), then Views through a Server with `views()`, `schema()` and `metadata()` over MongoDB (CRUD_MONGODB_URL).
import { assert, harness } from "../../../test-support/harness.ts";
import { createCrudServer, CrudError, ID_KEY, isPlainObject, UNQUERY_JSON, type CrudServer, type PrepareCtx, type OperationResult, type RenderedQuery, type Resource } from "@crud-api/core";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";
import { views } from "@crud-api/views";
import * as ecson from "@ecson/bson";
import { createCodec, Rel, type Codec } from "@ecson/core";
import { BSONRegExp, DBRef, Double, Int32, Long, MongoClient, type CommandStartedEvent } from "mongodb";
import { createMongoProvider, MONGO_PIPELINE_FORMAT, VIEW_STAGES, type MongoProvider, type MongoTestHarness } from "../src/index.ts";
import { parsePipeline, usesNow, withNow } from "../src/views.ts";
import { cleanup, connect, freshDatabase, mongoUrl, skipReason } from "./support.ts";

const { test } = harness(import.meta.url);
const integration = skipReason === undefined ? test : test.skip;
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;

const codec: Codec = createCodec({ types: [ecson.bson] });

/** A text query: template text with `{ value }` segments where the tags were. */
const text = (...segments: (string | { value: unknown })[]): RenderedQuery => ({ kind: "text", segments });
/** A text query without tags: the pipeline's own JSON text. */
const plain = (pipeline: unknown): RenderedQuery => text(JSON.stringify(pipeline));
/** A text query with one bound value between two pieces of JSON text. */
const one = (before: string, value: unknown, after: string): RenderedQuery => text(before, { value }, after);
const parse = (query: RenderedQuery, allowed: ReadonlySet<string> = VIEW_STAGES) => parsePipeline(query, codec, allowed);

function refused(code: string, rule: string): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof CrudError, String(error));
    assert.equal(error.code, code, error.message);
    assert.equal(error.rule, rule, error.message);
    return true;
  };
}
const encoding = refused("INVALID_INPUT", "VIEW_TEMPLATE_ENCODING");

/** A client whose database fails on any use: a provider over it is created, but never reads nor writes. */
const offline = { db: () => new Proxy({}, { get: (_, name) => assert.fail(`the provider used the database (${String(name)})`) }) } as unknown as MongoClient;

// ---------------------------------------------------------------------------------------------------------------
// parsePipeline, without a server

test("text queries: each value is bound as BSON where its tag was, never as text (VIEW_TEMPLATE_ENCODING)", () => {
  const at = new Date("2026-12-01T00:00:00.000Z");
  const stages = parse(text('[{ "$match": { "status": ', { value: "paid" }, ', "at": { "$gte": ', { value: at }, ' }, "n": { "$in": ', { value: [1, 2n] }, " } } }]"));
  assert.equal(stages.length, 1);
  const match = (stages[0] as { $match: Record<string, unknown> }).$match;
  assert.deepEqual(match.status, { $eq: "paid" });
  assert.deepEqual((match.at as { $gte: Date }).$gte, at);
  const list = (match.n as { $in: unknown[] }).$in;
  assert.ok(list[0] instanceof Int32 && list[0].value === 1);
  assert.ok(list[1] instanceof Long && list[1].toBigInt() === 2n);
  // A value that is text holding JSON stays one string.
  assert.deepEqual(parse(one('[{ "$match": { "status": ', '"x", "$where": "1"', " } }]")), [{ $match: { status: { $eq: '"x", "$where": "1"' } } }]);
  // The pipeline's own literals: JSON numbers as MongoDB's shell would write them.
  const [group] = parse(plain([{ $group: { _id: "$status", n: { $sum: 1 }, avg: { $avg: 1.5 } } }]));
  const spec = (group as { $group: { _id: unknown; n: { $sum: unknown }; avg: { $avg: unknown } } }).$group;
  assert.equal(spec._id, "$status");
  assert.ok(spec.n.$sum instanceof Int32);
  assert.ok(spec.avg.$avg instanceof Double);
});

test("text queries: a value inside a string literal, as a member name, or an object fails VIEW_TEMPLATE_ENCODING", () => {
  assert.throws(() => parse(text('[{ "$match": { "status": "', { value: "paid" }, '" } }]')), encoding);
  assert.throws(() => parse(text('[{ "$match": { ', { value: "status" }, ': 1 } }]')), encoding);
  assert.throws(() => parse(one('[{ "$match": { "status": ', { $ne: 1 }, " } }]")), encoding);
  assert.throws(() => parse(one('[{ "$match": { "status": { "$in": ', ["a", { b: 1 }], " } } }]")), encoding);
});

test("object queries (json) are refused UNSUPPORTED, rule VIEW_TEMPLATE_ENCODING, before any walk (D200)", async () => {
  const json = (value: unknown): RenderedQuery => ({ kind: "json", value });
  assert.throws(() => parse(json([{ $match: { status: "paid" } }])), refused("UNSUPPORTED", "VIEW_TEMPLATE_ENCODING"));
  // Before the walk: even a refused stage or a malformed value reports the object query.
  assert.throws(() => parse(json([{ $out: "stolen" }])), refused("UNSUPPORTED", "VIEW_TEMPLATE_ENCODING"));
  assert.throws(() => parse(json("not a pipeline")), refused("UNSUPPORTED", "VIEW_TEMPLATE_ENCODING"));
  const provider = await createMongoProvider({ client: offline, database: "x", transactions: false });
  const base = { kind: "find", collection: "orders", key: ID_KEY, filter: null, sort: [], projection: null, page: { kind: "offset", offset: 0, limit: null }, count: false } as const;
  assert.throws(() => provider.prepare({ ...base, view: { format: MONGO_PIPELINE_FORMAT, query: json([]) } }, { warn: () => {}, codec }), refused("UNSUPPORTED", "VIEW_TEMPLATE_ENCODING"));
});

test("$match: a Field's whole condition is { $eq: v }, so a regex or a reference is a value, not a pattern or operators (D209)", () => {
  const rel = new Rel({ collection: "users", id: "u1", data: { name: "Ann" } });
  const owner = (stages: unknown[]) => (stages[0] as { $match: { owner: Record<string, unknown> } }).$match.owner;
  assert.ok(isPlainObject(owner(parse(one('[{ "$match": { "owner": ', rel, " } }]"))).$eq));
  assert.ok(owner(parse(one('[{ "$match": { "owner": ', new Rel({ collection: "users", id: "u1" }), " } }]"))).$eq instanceof DBRef);
  const pattern = owner(parse(one('[{ "$match": { "owner": ', /.*/, " } }]"))).$eq;
  assert.ok(pattern instanceof BSONRegExp && pattern.pattern === ".*");
  // In $and/$or/$nor members too; the operands of $eq, $gt, ... are values as they are.
  const [or] = parse(one('[{ "$match": { "$or": [{ "owner": ', /a/, ' }, { "x": 1 }] } }]'));
  assert.ok(((or as { $match: { $or: { owner: { $eq: unknown } }[] } }).$match.$or[0] as { owner: { $eq: unknown } }).owner.$eq instanceof BSONRegExp);
  assert.ok(owner(parse(one('[{ "$match": { "owner": { "$eq": ', /a/, " } } }]"))).$eq instanceof BSONRegExp);
  assert.ok(isPlainObject(owner(parse(one('[{ "$match": { "owner": { "$ne": ', rel, " } } }]"))).$ne));
  // Where MongoDB reads a regex as a pattern: refused.
  assert.throws(() => parse(one('[{ "$match": { "owner": { "$ne": ', /.*/, " } } }]")), encoding);
  assert.throws(() => parse(one('[{ "$match": { "owner": { "$in": [', /.*/, "] } } }]")), encoding);
  assert.throws(() => parse(one('[{ "$match": { "owner": { "$nin": ', [/.*/], " } } }]")), encoding);
  assert.throws(() => parse(one('[{ "$match": { "owner": { "$in": [', rel, "] } } }]")), encoding);
  assert.throws(() => parse(one('[{ "$match": { "owner": { "$not": ', /.*/, " } } }]")), encoding);
  assert.throws(() => parse(one('[{ "$match": { "owner": { "$all": ', [/.*/], " } } }]")), encoding);
  assert.throws(() => parse(one('[{ "$match": { "owner": { "$regex": ', "^a", " } } }]")), encoding);
  assert.throws(() => parse(one('[{ "$match": { "$and": [', "x", "] } }]")), encoding);
});

test("$match: an embedded document is a literal: no $eq inside it, and no bound value in it (D209)", () => {
  assert.deepEqual(parse(plain([{ $match: { a: { b: 1, c: "x" } } }])), [{ $match: { a: { b: new Int32(1), c: "x" } } }]);
  assert.throws(() => parse(one('[{ "$match": { "a": { "b": ', new Rel({ collection: "users", id: "u1" }), " } } }]")), encoding);
  assert.throws(() => parse(one('[{ "$match": { "a": [1, ', 2, "] } }]")), encoding);
  // $elemMatch holds a query document or operators.
  const [elem] = parse(one('[{ "$match": { "items": { "$elemMatch": { "sku": ', "a1", " } } } }]"));
  assert.deepEqual(elem, { $match: { items: { $elemMatch: { sku: { $eq: "a1" } } } } });
});

test("expressions: a bound value is { $literal: v }, so a $ string is never a field path and a flag never flips $project (D209)", () => {
  assert.deepEqual(parse(one('[{ "$project": { "code": ', "$secret", " } }]")), [{ $project: { code: { $literal: "$secret" } } }]);
  assert.deepEqual(parse(one('[{ "$addFields": { "x": { "$concat": ["a", ', "$secret", "] } } }]")), [{ $addFields: { x: { $concat: ["a", { $literal: "$secret" }] } } }]);
  assert.deepEqual(parse(one('[{ "$group": { "_id": ', "$$ROOT", " } }]")), [{ $group: { _id: { $literal: "$$ROOT" } } }]);
  assert.deepEqual(parse(one('[{ "$match": { "$expr": { "$eq": ["$a", ', ["$b"], "] } } }]")), [{ $match: { $expr: { $eq: ["$a", { $literal: ["$b"] }] } } }]);
  // $project: 0 or 1 bound is a value of the Field, not an exclusion or inclusion.
  const [flag] = parse(text('[{ "$project": { "tag": ', { value: 0 }, ', "name": 1 } }]'));
  const tag = (flag as { $project: { tag: { $literal: unknown }; name: unknown } }).$project;
  assert.ok(tag.tag.$literal instanceof Int32 && tag.tag.$literal.value === 0);
  assert.ok(tag.name instanceof Int32);
  // Inside $literal the value is as it is.
  assert.deepEqual(parse(one('[{ "$project": { "code": { "$literal": ', "$secret", " } } }]")), [{ $project: { code: { $literal: "$secret" } } }]);
  const rel = new Rel({ collection: "users", id: "u1" });
  assert.ok((parse(one('[{ "$addFields": { "owner": ', rel, " } }]"))[0] as { $addFields: { owner: { $literal: unknown } } }).$addFields.owner.$literal instanceof DBRef);
});

test("$$NOW in expressions becomes one instant bound in execute; $$CLUSTER_TIME is refused (D211)", () => {
  const stages = parse(plain([{ $match: { note: "$$NOW", $expr: { $lt: ["$at", "$$NOW"] } } }, { $addFields: { seen: "$$NOW", text: { $literal: "$$NOW" } } }]));
  assert.ok(usesNow(stages));
  assert.ok(!usesNow(parse(plain([{ $match: { note: "$$NOW" } }]))));
  const now = new Date(7);
  assert.deepEqual(withNow(stages, now), [
    { $match: { note: "$$NOW", $expr: { $lt: ["$at", { $literal: now }] } } },
    { $addFields: { seen: { $literal: now }, text: { $literal: "$$NOW" } } },
  ]);
  const no = refused("UNSUPPORTED", "VIEW_QUERY");
  assert.throws(() => parse(plain([{ $addFields: { t: "$$CLUSTER_TIME" } }])), no);
  assert.throws(() => parse(plain([{ $match: { $expr: { $lt: ["$ts", "$$CLUSTER_TIME"] } } }])), no);
  assert.throws(() => parse(plain([{ $addFields: { t: "$$NOW.x" } }])), no);
  // $fill: `partitionBy` and each output's `value` are expressions; other fixed positions refuse the time variables.
  const fill = parse(plain([{ $fill: { sortBy: { at: 1 }, partitionBy: { $toString: "$$NOW" }, output: { z: { value: "$$NOW" }, y: { method: "linear" } } } }]));
  assert.ok(usesNow(fill));
  assert.deepEqual(withNow(fill, now), [
    { $fill: { sortBy: { at: new Int32(1) }, partitionBy: { $toString: { $literal: now } }, output: { z: { value: { $literal: now } }, y: { method: "linear" } } } },
  ]);
  assert.throws(() => parse(plain([{ $fill: { sortBy: { at: 1 }, output: { z: { value: "$$CLUSTER_TIME" } } } }])), no);
  assert.throws(() => parse(plain([{ $fill: { partitionBy: { $toString: "$$CLUSTER_TIME" }, output: { z: { value: 0 } } } }])), no);
  assert.throws(() => parse(plain([{ $densify: { field: "at", range: { step: 1, unit: "day", bounds: ["$$NOW", "$$NOW"] } } }])), no);
  assert.throws(() => parse(plain([{ $unwind: "$$NOW" }])), no);
  assert.throws(() => parse(plain([{ $fill: { sortBy: { at: 1 }, output: { z: { method: "$$CLUSTER_TIME" } } } }])), no);
  // A bound value in $fill's expressions is a $literal.
  const [bound] = parse(one('[{ "$fill": { "sortBy": { "at": 1 }, "output": { "z": { "value": ', "$secret", " } } } }]"));
  assert.deepEqual((bound as { $fill: { output: { z: unknown } } }).$fill.output.z, { value: { $literal: "$secret" } });
  assert.throws(() => parse(one('[{ "$fill": { "sortBy": { "at": 1 }, "output": { "z": { "method": ', "linear", " } } } }]")), encoding);
});

test("$limit and $skip take a bound non-negative integer; other stage arguments take no bound value (D209)", () => {
  const stages = parse(text('[{ "$skip": ', { value: 2 }, ' }, { "$limit": ', { value: 5n }, " }]"));
  assert.ok((stages[0] as { $skip: unknown }).$skip instanceof Int32);
  assert.ok((stages[1] as { $limit: unknown }).$limit instanceof Long);
  for (const value of [-1, 1.5, "5", true]) assert.throws(() => parse(one('[{ "$limit": ', value, " }]")), encoding, String(value));
  assert.throws(() => parse(one('[{ "$unwind": ', "$items", " }]")), encoding);
  assert.throws(() => parse(one('[{ "$sort": { "n": ', -1, " } }]")), encoding);
  assert.throws(() => parse(one('[{ "$count": ', "n", " }]")), encoding);
  assert.throws(() => parse(one('[{ "$unset": ', "secret", " }]")), encoding);
  assert.throws(() => parse(one('[{ "$bucket": { "groupBy": "$n", "boundaries": ', [0, 5], " } }]")), encoding);
  assert.throws(() => parse(one('[{ "$setWindowFields": { "output": { "s": { "$sum": "$n", "window": { "documents": ', [-1, 0], " } } } } }]")), encoding);
  // Their expression members take one, as $literal.
  const [window] = parse(one('[{ "$setWindowFields": { "output": { "s": { "$sum": ', 1, ', "window": { "documents": [-1, 0] } } } } }]'));
  assert.deepEqual(Object.keys((window as { $setWindowFields: { output: { s: { $sum: object } } } }).$setWindowFields.output.s.$sum), ["$literal"]);
});

test("malformed pipelines fail INVALID_INPUT, rule VIEW_QUERY", () => {
  const invalid = refused("INVALID_INPUT", "VIEW_QUERY");
  assert.throws(() => parse(plain({ $match: {} })), invalid);
  assert.throws(() => parse(text("[{ ")), invalid);
  assert.throws(() => parse(plain([{ $match: {}, $limit: 1 }])), invalid);
  assert.throws(() => parse(plain([{}])), invalid);
  assert.throws(() => parse(plain(["$match"])), invalid);
  assert.throws(() => parse(plain([{ match: {} }])), invalid);
  assert.throws(() => parse(plain([{ $match: { "a\u0000b": 1 } }])), invalid);
  assert.throws(() => parse(plain([{ $facet: { a: { $match: {} } } }])), invalid);
  assert.throws(() => parse(plain([{ $facet: [{ $out: "x" }] }])), invalid);
  assert.throws(() => parse(plain([{ $lookup: [{ $out: "x" }] }]), new Set([...VIEW_STAGES, "$lookup"])), invalid);
  // The pipeline's own text that has no BSON form is a malformed pipeline (not REPR_NATIVE_STORAGE).
  assert.throws(() => parse(text('[{ "$match": { "a": "\\ud800" } }]')), invalid);
  assert.deepEqual(parse(plain([])), []);
});

test("stages outside the allow-list, server-side JavaScript and random operators fail UNSUPPORTED, rule VIEW_QUERY, at any depth", () => {
  const no = refused("UNSUPPORTED", "VIEW_QUERY");
  for (const stage of [
    { $lookup: { from: "users", localField: "u", foreignField: "_id", as: "user" } },
    { $graphLookup: { from: "users", startWith: "$u", connectFromField: "u", connectToField: "_id", as: "x" } },
    { $unionWith: "users" },
    { $documents: [{ a: 1 }] },
    { $collStats: {} },
    { $currentOp: {} },
    { $where: "true" },
    { $sample: { size: 1 } },
  ]) {
    assert.throws(() => parse(plain([stage])), no, JSON.stringify(stage));
  }
  // Nested in $facet sub-pipelines, expressions, $match documents and accumulators.
  assert.throws(() => parse(plain([{ $facet: { a: [{ $lookup: { from: "users", as: "u", pipeline: [] } }] } }])), no);
  assert.throws(() => parse(plain([{ $facet: { a: [{ $project: { x: { $function: { body: "return 1", args: [], lang: "js" } } } }] } }])), no);
  assert.throws(() => parse(plain([{ $match: { $where: "this.a > 1" } }])), no);
  assert.throws(() => parse(plain([{ $match: { $and: [{ a: 1 }, { $where: "true" }] } }])), no);
  assert.throws(() => parse(plain([{ $match: { $expr: { $function: { body: "return true", args: [], lang: "js" } } } }])), no);
  assert.throws(() => parse(plain([{ $group: { _id: null, x: { $accumulator: {} } } }])), no);
  assert.throws(() => parse(plain([{ $setWindowFields: { output: { x: { $function: {} } } } }])), no);
  assert.throws(() => parse(plain([{ $addFields: { r: { $rand: {} } } }])), no);
  assert.throws(() => parse(plain([{ $match: { $sampleRate: 0.5 } }])), no);
  assert.throws(() => parse(plain([{ $project: { x: { $literal: { $where: 1 } } } }])), no);
  // Names spelled with JSON escapes are the same names.
  assert.throws(() => parse(text('[{ "$match": { "\\u0024where": "true" } }]')), no);
});

test("D260: a writing stage fails UNSUPPORTED, rule VIEW_QUERY_READ_ONLY, when the View runs as when it is written, at any depth", () => {
  const readOnly = refused("UNSUPPORTED", "VIEW_QUERY_READ_ONLY");
  for (const stage of [{ $out: "stolen" }, { $merge: { into: "stolen" } }]) assert.throws(() => parse(plain([stage])), readOnly, JSON.stringify(stage));
  assert.throws(() => parse(text('[{ "$match": { "a": ', { value: 1 }, ' } }, { "$out": "stolen" }]')), readOnly);
  assert.throws(() => parse(plain([{ $facet: { a: [{ $match: {} }], b: [{ $merge: "x" }] } }])), readOnly);
  assert.throws(() => parse(plain([{ $lookup: { from: "users", as: "u", pipeline: [{ $out: "x" }] } }]), new Set([...VIEW_STAGES, "$lookup"])), readOnly);
  // Before the allow-list: a host that allows nothing still sees why.
  assert.throws(() => parse(plain([{ $out: "x" }]), new Set(["$match"])), readOnly);
  assert.throws(() => parse(text('[{ "\\u0024out": "stolen" }]')), readOnly);
});

test("viewStages replaces the allow-list: sub-pipelines are checked against it; $out and $merge are never allowed", async () => {
  const allowed = new Set([...VIEW_STAGES, "$lookup"]);
  assert.equal(parse(plain([{ $lookup: { from: "users", as: "u", pipeline: [{ $match: { a: 1 } }] } }]), allowed).length, 1);
  assert.throws(() => parse(plain([{ $lookup: { from: "users", as: "u", pipeline: [{ $unionWith: "x" }] } }]), allowed), refused("UNSUPPORTED", "VIEW_QUERY"));
  assert.throws(() => parse(plain([{ $limit: 1 }]), new Set(["$match"])), refused("UNSUPPORTED", "VIEW_QUERY"));
  for (const stage of ["$out", "$merge", "match", ""]) {
    await assert.rejects(createMongoProvider({ client: offline, database: "x", transactions: false, viewStages: [stage] }), RangeError, stage);
  }
});

test("capabilities: the pipeline format, for Views only (D203), combined with the Client's filter and sort", async () => {
  const provider = await createMongoProvider({ client: offline, database: "x", transactions: false });
  const capabilities = provider.capabilities();
  assert.deepEqual(capabilities.queryFormats, []);
  assert.deepEqual(capabilities.viewFormats, [MONGO_PIPELINE_FORMAT]);
  assert.deepEqual(capabilities.nativeCombination, { filter: true, sort: true });
});

test("prepare refuses a View with a forbidden stage, a native Search Query in the format and another view format, without I/O", async () => {
  const provider = await createMongoProvider({ client: offline, database: "x", transactions: false });
  const ctx: PrepareCtx = { warn: () => {}, codec };
  const base = { kind: "find", collection: "orders", key: ID_KEY, filter: null, sort: [], projection: null, page: { kind: "offset", offset: 0, limit: null }, count: false } as const;
  assert.throws(() => provider.prepare({ ...base, view: { format: MONGO_PIPELINE_FORMAT, query: plain([{ $out: "stolen" }]) } }, ctx), refused("UNSUPPORTED", "VIEW_QUERY_READ_ONLY"));
  assert.throws(() => provider.prepare({ ...base, view: { format: MONGO_PIPELINE_FORMAT, query: plain([{ $graphLookup: {} }]) } }, ctx), refused("UNSUPPORTED", "VIEW_QUERY"));
  assert.throws(() => provider.prepare({ ...base, native: { format: MONGO_PIPELINE_FORMAT, text: "[]" } }, ctx), refused("UNSUPPORTED", "SEARCH_QUERY_FORMATS"));
  assert.throws(() => provider.prepare({ ...base, view: { format: "application/x-other", query: plain([]) } }, ctx), refused("UNSUPPORTED", "VIEW_QUERY_FORMAT"));
});

test("checkViewQuery refuses a writing stage when the View is written (VIEW_QUERY_READ_ONLY, S110), at any depth, without I/O", async () => {
  const provider = await createMongoProvider({ client: offline, database: "x", transactions: false });
  const check = (query: RenderedQuery, format = MONGO_PIPELINE_FORMAT) => provider.checkViewQuery?.(format, query);
  const readOnly = refused("UNSUPPORTED", "VIEW_QUERY_READ_ONLY");
  const HOLE = { value: null };
  assert.throws(() => check(plain([{ $match: {} }, { $out: "stolen" }])), readOnly);
  assert.throws(() => check(plain([{ $merge: { into: "stolen" } }])), readOnly);
  assert.throws(() => check(text('[{ "$match": { "a": ', HOLE, ' } }, { "$out": ', HOLE, " }]")), readOnly);
  assert.throws(() => check(text('[{ "\\u0024merge": "stolen" }]')), readOnly); // a JSON escape spells the same name
  assert.throws(() => check(plain([{ $facet: { a: [{ $match: {} }], b: [{ $out: "x" }] } }])), readOnly);
  assert.throws(() => check(plain([{ $lookup: { from: "u", as: "u", pipeline: [{ $unionWith: { coll: "v", pipeline: [{ $merge: "x" }] } }] } }])), readOnly);
  assert.throws(() => check({ kind: "json", value: [{ $out: null }] }), readOnly); // an object query never runs, but says it writes
  // Read-only pipelines pass, and so does everything the execution refuses for another reason.
  check(plain([{ $match: { status: "paid" } }, { $group: { _id: "$status", n: { $sum: 1 } } }]));
  check(plain([{ $project: { x: { $literal: { $out: 1 } } } }])); // a literal value, not a stage
  check(plain([{ $lookup: { from: "u", as: "u" } }, { $sample: { size: 1 } }, { $match: { $where: "true" } }]));
  check(text('[{ "$limit": ', HOLE, " }]")); // null is not a count: a value problem, left to prepare
  check(text('[{ "$match": { "a": "', HOLE, '" } }]')); // inside a string literal: prepare's VIEW_TEMPLATE_ENCODING
  check(text("[{ not json"));
  check(plain([{ $out: "x" }]), "application/other"); // not this provider's format
});

test("a configuration View with a writing stage stops the Server (VIEW_QUERY_READ_ONLY, D156), without I/O", async () => {
  const provider = await createMongoProvider({ client: offline, database: "x", transactions: false });
  const out = { _id: "copy", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$match": {} }{{#archive}}, { "$out": "archive" }{{/archive}}]' };
  assert.throws(() => createCrudServer({ provider, extensions: [views({ views: { orders: [out] } }), schema(), metadata()] }), /copy.*VIEW_QUERY_READ_ONLY/);
  createCrudServer({ provider, extensions: [views({ views: { orders: [COUNTS, SINCE] } }), schema(), metadata()] });
});

// ---------------------------------------------------------------------------------------------------------------
// Through a Server, over MongoDB

const ORDERS: Resource[] = [
  { _id: "o1", status: "paid", total: 10, at: new Date("2026-01-10T00:00:00.000Z"), owner: "ann", address: { city: "Paris", zip: "75001" } },
  { _id: "o2", status: "paid", total: 30, at: new Date("2026-02-10T00:00:00.000Z"), owner: "bob", address: { city: "Lyon", zip: "69001" } },
  { _id: "o3", status: "open", total: 5, at: new Date("2026-03-10T00:00:00.000Z"), owner: /.*/ },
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
  { _id: "sample", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$sample": { "size": 2 } }]' },
  { _id: "rand", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$match": { "$expr": { "$lt": [{ "$rand": {} }, 0.5] } } }]' },
];
/** Views that write: refused when written (VIEW_QUERY_READ_ONLY), so the rig stores them directly, as Views stored before the check. */
const WRITING: ReadonlySet<unknown> = new Set(["out"]);
/** D209 positions, through the Server. */
const ANY = (name: string) => ({ type: "object", properties: { [name]: {} } });
const POSITIONS: Resource[] = [
  { _id: "owner", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$match": { "owner": {{owner}} } }]', params: ANY("owner") },
  { _id: "paris", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$match": { "address": { "city": "Paris", "zip": "75001" } } }]' },
  { _id: "city", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$match": { "address": { "city": {{city}}, "zip": "75001" } } }]', params: ANY("city") },
  { _id: "flag", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$match": { "_id": "o1" } }, { "$project": { "_id": 0, "status": 1, "flag": {{flag}} } }]', params: ANY("flag") },
  { _id: "label", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$match": { "_id": "o1" } }, { "$project": { "_id": 0, "label": {{label}} } }]', params: ANY("label") },
  { _id: "statuses", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$project": { "_id": 0, "status": 1 } }]' },
  {
    _id: "past",
    queryFormat: MONGO_PIPELINE_FORMAT,
    query: '[{ "$match": { "$expr": { "$lte": ["$at", "$$NOW"] } } }, { "$addFields": { "seen": "$$NOW" } }]',
  },
];
/** D212: pipelines MongoDB refuses while parsing them, and one failing while it runs. */
const BROKEN: Resource[] = [
  { _id: "bad-limit", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$limit": "x" }]' },
  { _id: "bad-operator", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$project": { "a": { "$nope": 1 } } }]' },
  { _id: "bad-query", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$match": { "a": { "$nope": 1 } } }]' },
  { _id: "runtime", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$project": { "a": { "$toInt": "$status" } } }]' },
  { _id: "bad-accumulator", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$group": { "_id": null, "n": { "$nope": 1 } } }]' },
  { _id: "facet-in-facet", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$facet": { "a": [{ "$facet": { "b": [] } }] } }]' },
  { _id: "bad-buckets", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$bucketAuto": { "groupBy": "$total", "buckets": 0 } }]' },
  { _id: "bad-fill", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$fill": { "sortBy": { "total": 1 }, "output": { "x": { "method": "nope" } } } }]' },
];

interface Rig {
  client: MongoClient;
  database: string;
  provider: MongoProvider & { readonly testing: MongoTestHarness };
  server: CrudServer;
}

/** `reader`: the client the provider reads with (the shared one by default; its database is the shared client's). */
async function rig(reader?: MongoClient): Promise<Rig> {
  const client = await connect();
  const database = freshDatabase(client);
  const provider = await createMongoProvider({ client: reader ?? client, database, testing: true });
  // `views()` before `metadata()` (the hash covers the View as stored); `schema()` anywhere (packages/views README).
  const server = createCrudServer({ provider, extensions: [views(), schema(), metadata()] });
  const created = await server.execute({ operation: "create", collection: "orders", resources: ORDERS });
  assert.ok(created.ok, created.ok ? "" : created.error.message);
  const allowed = FORBIDDEN.filter((view) => !WRITING.has(view._id));
  const stored = await server.execute({ operation: "create", collection: "orders/@views", resources: [BY_STATUS, SINCE, COUNTS, NO_ID, IN_STRING, ...allowed, ...POSITIONS, ...BROKEN] });
  assert.ok(stored.ok, stored.ok ? "" : stored.error.message);
  await provider.testing.seed("orders/@views", FORBIDDEN.filter((view) => WRITING.has(view._id)));
  return { client, database, provider, server };
}

function items(result: OperationResult): { resources: Resource[]; matchedCount?: number; hasNext?: boolean } {
  if (!result.ok) throw new assert.AssertionError({ message: `expected success, got ${result.error.code} (${result.error.rule}): ${result.error.message}` });
  return { resources: result.resources as Resource[], matchedCount: result.meta.matchedCount, hasNext: result.meta.hasNext };
}

function failed(result: OperationResult, code: string, rule: string): CrudError {
  if (result.ok) throw new assert.AssertionError({ message: `expected ${code} (${rule}), got success` });
  assert.equal(result.error.code, code, `${result.error.rule}: ${result.error.message}`);
  assert.equal(result.error.rule, rule, result.error.message);
  return result.error;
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

integration(`the Client's filter is exact over the View's items, whatever their numeric types (D224)${suffix}`, async () => {
  const { client, server } = await rig();
  try {
    // The paid orders, the View's items, hold numbers only.
    const narrowed = items(await byView(server, "by-status", { viewParams: { status: "paid" }, query: { format: UNQUERY_JSON, text: '{ "total": { "@gt": 15 } }' }, params: { sort: "_id" } }));
    assert.deepEqual(ids(narrowed.resources), ["o2", "o4"]);
    // The open orders mix a number (`o3`, 5) and a long (`o5`, 7n): a number range never matches the long, a bigint one does.
    const numbers = items(await byView(server, "by-status", { viewParams: { status: "open" }, query: { format: UNQUERY_JSON, text: '{ "total": { "@gt": 4 } }' }, params: { sort: "_id" } }));
    assert.deepEqual(ids(numbers.resources), ["o3"]);
    const bigints = items(await byView(server, "by-status", { viewParams: { status: "open" }, query: { format: UNQUERY_JSON, text: '{ "total": { "@gt": { "$bigint": "4" } } }' }, params: { sort: "_id" } }));
    assert.deepEqual(ids(bigints.resources), ["o5"]);
    const others = items(await byView(server, "by-status", { viewParams: { status: "open" }, query: { format: UNQUERY_JSON, text: '{ "total": { "@ne": 5 } }' }, params: { sort: "_id" } }));
    assert.deepEqual(ids(others.resources), ["o5"]);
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
    // D260: the writing ones cite VIEW_QUERY_READ_ONLY when they run, as when they are written.
    for (const view of FORBIDDEN) failed(await byView(server, view._id as string), "UNSUPPORTED", WRITING.has(view._id) ? "VIEW_QUERY_READ_ONLY" : "VIEW_QUERY");
    assert.deepEqual(await provider.testing.snapshot("orders"), before);
    const names = (await client.db(database).listCollections({}, { nameOnly: true }).toArray()).map((collection) => collection.name);
    assert.ok(!names.includes("stolen"), "$out wrote nothing");
  } finally {
    await cleanup(client);
  }
});

integration(`a View that writes is refused when it is written, UNSUPPORTED VIEW_QUERY_READ_ONLY; a read-only one with sections is accepted${suffix}`, async () => {
  const { client, database, server } = await rig();
  try {
    const writing: Resource[] = [
      { _id: "w-out", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$match": {} }, { "$out": "stolen" }]' },
      { _id: "w-merge", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$merge": { "into": "stolen" } }]' },
      { _id: "w-facet", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$facet": { "a": [{ "$out": "stolen" }] } }]' },
      // Hidden in a section (rendered once at write time) and in an inverted section (rendered when no section is taken).
      {
        _id: "w-section",
        queryFormat: MONGO_PIPELINE_FORMAT,
        query: '[{ "$match": { "status": {{status}} } }{{#archive}}, { "$merge": { "into": {{archive}} } }{{/archive}}]',
        params: { type: "object", properties: { status: { type: "string" }, archive: { type: "string" } } },
      },
      { _id: "w-inverted", queryFormat: MONGO_PIPELINE_FORMAT, query: '[{ "$match": {} }{{^keep}}, { "$out": "stolen" }{{/keep}}]', params: ANY("keep") },
    ];
    for (const view of writing) failed(await server.execute({ operation: "create", collection: "orders/@views", resources: view }), "UNSUPPORTED", "VIEW_QUERY_READ_ONLY");
    const patched = await server.execute({ operation: "patchById", collection: "orders/@views", id: "counts", patch: { type: "merge-patch", doc: { query: '[{ "$out": "stolen" }]' } } });
    failed(patched, "UNSUPPORTED", "VIEW_QUERY_READ_ONLY");
    const sectioned = {
      _id: "paid-limited",
      queryFormat: MONGO_PIPELINE_FORMAT,
      query: '[{ "$match": { "status": "paid" } }, { "$sort": { "_id": 1 } }{{#n}}, { "$limit": {{n}} }{{/n}}]',
      params: { type: "object", properties: { n: { type: "integer" } } },
    };
    const created = await server.execute({ operation: "create", collection: "orders/@views", resources: sectioned });
    assert.ok(created.ok, created.ok ? "" : created.error.message);
    assert.deepEqual(ids(items(await byView(server, "paid-limited", { viewParams: { n: 2 } })).resources), ["o1", "o2"]);
    assert.deepEqual(ids(items(await byView(server, "paid-limited")).resources).sort(), ["o1", "o2", "o4"]);
    const names = (await client.db(database).listCollections({}, { nameOnly: true }).toArray()).map((collection) => collection.name);
    assert.ok(!names.includes("stolen"), "nothing was written");
  } finally {
    await cleanup(client);
  }
});

integration(`a Search Query in the View-only pipeline format is NEGOTIATION, and the Server does not list the format for Search Queries${suffix}`, async () => {
  const { client, server } = await rig();
  try {
    const error = failed(await server.execute({ operation: "list", collection: "orders", query: { format: MONGO_PIPELINE_FORMAT, text: "[]" } }), "NEGOTIATION", "META_RES_PREFERENCE");
    assert.deepEqual(error.data?.supported, [UNQUERY_JSON, "text/vnd.unquery.sql"]);
    assert.deepEqual(server.description.queryFormats, [UNQUERY_JSON, "text/vnd.unquery.sql"]); // Accept-Query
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

integration(`bound values are values by position: a regex as a Field's condition, literal embedded documents, $project values (D209)${suffix}`, async () => {
  const { client, server } = await rig();
  try {
    // A regex parameter matches the Resource holding that regex, not every owner.
    assert.deepEqual(ids(items(await byView(server, "owner", { viewParams: { owner: /.*/ } })).resources), ["o3"]);
    assert.deepEqual(ids(items(await byView(server, "owner", { viewParams: { owner: "ann" } })).resources), ["o1"]);
    // An embedded document in $match is an exact literal; a bound value inside one has no place.
    assert.deepEqual(ids(items(await byView(server, "paris")).resources), ["o1"]);
    failed(await byView(server, "city", { viewParams: { city: "Paris" } }), "INVALID_INPUT", "VIEW_TEMPLATE_ENCODING");
    // $project: a bound 0 is the Field's value, never an exclusion that would show the other Fields.
    assert.deepEqual(items(await byView(server, "flag", { viewParams: { flag: 0 } })).resources, [{ status: "paid", flag: 0 }]);
    assert.deepEqual(items(await byView(server, "flag", { viewParams: { flag: true } })).resources, [{ status: "paid", flag: true }]);
    // A $ string in an expression is a string, never a field path.
    assert.deepEqual(items(await byView(server, "label", { viewParams: { label: "$total" } })).resources, [{ label: "$total" }]);
  } finally {
    await cleanup(client);
  }
});

integration(`MongoDB's parse errors of a View are INVALID_INPUT VIEW_QUERY; errors while it runs stay INTERNAL (D212)${suffix}`, async () => {
  const { client, server } = await rig();
  try {
    failed(await byView(server, "bad-limit"), "INVALID_INPUT", "VIEW_QUERY");
    failed(await byView(server, "bad-operator"), "INVALID_INPUT", "VIEW_QUERY");
    failed(await byView(server, "bad-query", { params: { count: true } }), "INVALID_INPUT", "VIEW_QUERY");
    // D212: MongoDB's own parse of the View's stages (explain), whatever the code: 15952, 40600, 40243, 6050202.
    for (const view of ["bad-accumulator", "facet-in-facet", "bad-buckets", "bad-fill"]) {
      const result = await byView(server, view, { params: { sort: "_id" } });
      assert.ok(!result.ok && result.error.code === "INVALID_INPUT" && result.error.rule === "VIEW_QUERY", `${view}: ${result.ok ? "success" : `${result.error.code} ${result.error.rule}: ${result.error.message}`}`);
      assert.ok(result.error.message.includes("the View's pipeline is not valid"), result.error.message);
    }
    // An error while the View runs, or of the Client's filter (a regex MongoDB's engine refuses), is not the View's.
    const runtime = await byView(server, "runtime");
    assert.ok(!runtime.ok && runtime.error.code === "INTERNAL", runtime.ok ? "success" : `${runtime.error.code}: ${runtime.error.message}`);
    const pattern = await byView(server, "by-status", { viewParams: { status: "paid" }, query: { format: UNQUERY_JSON, text: '{ "status": { "@regex": "[^]" } }' } });
    assert.ok(!pattern.ok && pattern.error.code === "INTERNAL" && pattern.error.rule !== "VIEW_QUERY", pattern.ok ? "success" : `${pattern.error.code} ${pattern.error.rule}: ${pattern.error.message}`);
  } finally {
    await cleanup(client);
  }
});

integration(`items equal on the sort keys and identical as a whole page consistently${suffix}`, async () => {
  const { client, server } = await rig();
  try {
    const full = items(await byView(server, "statuses", { params: { sort: "status" } })).resources;
    assert.deepEqual(full.map((row) => row.status), ["open", "open", "paid", "paid", "paid", "void"]);
    const pages: Resource[] = [];
    for (let offset = 0; offset < full.length; offset += 2) pages.push(...items(await byView(server, "statuses", { params: { sort: "status", limit: 2, offset } })).resources);
    assert.deepEqual(pages, full);
  } finally {
    await cleanup(client);
  }
});

integration(`$$NOW is one instant for every read of a find: Matched Count and pages agree (D211)${suffix}`, async () => {
  const monitored = await MongoClient.connect(mongoUrl() as string, { monitorCommands: true });
  const reads: CommandStartedEvent[] = [];
  monitored.on("commandStarted", (event) => {
    if (event.commandName === "aggregate") reads.push(event);
  });
  const { client, server } = await rig(monitored);
  try {
    reads.length = 0;
    const first = items(await byView(server, "past", { query: { format: UNQUERY_JSON, text: '{ "status": { "@ne": "void" } }' }, params: { sort: "-at", limit: 2 } }));
    assert.equal(first.matchedCount, 5); // every order is in the past but o6 is void
    assert.ok(reads.length >= 2, `${reads.length} aggregations`);
    // Every aggregation of the find carries the same instant as a literal, and MongoDB's own $$NOW appears in none.
    const instants = reads.map((event) => {
      const text = JSON.stringify(event.command.pipeline);
      assert.ok(!text.includes("$$NOW"), text);
      return JSON.stringify(event.command.pipeline[0]);
    });
    assert.equal(new Set(instants).size, 1, instants.join("\n"));
    const seen = first.resources.map((row) => (row.seen as Date).getTime());
    assert.equal(new Set(seen).size, 1);
    // Pages concatenate to the Matched Count.
    const rows = [...first.resources];
    for (let offset = 2; offset < 6; offset += 2) {
      rows.push(...items(await byView(server, "past", { query: { format: UNQUERY_JSON, text: '{ "status": { "@ne": "void" } }' }, params: { sort: "-at", limit: 2, offset } })).resources);
    }
    assert.equal(rows.length, first.matchedCount);
    assert.deepEqual(ids(rows), ["o5", "o4", "o3", "o2", "o1"]);
  } finally {
    await monitored.close();
    await cleanup(client);
  }
});
