import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError, type PrimitiveRequest, type PrimitiveResult } from "@crud-api/core";
import { createCodec } from "@ecson/core";
import { and, condition, CORE_OPERATORS, elementCondition, evaluate, nor, not, OPERATOR_SETS, or, type Filter, type Path } from "@unquery/core";
import { createNotionProvider, type NotionProvider } from "../src/index.ts";
import { FakeNotion } from "./fake/notion.ts";

// D302 to D304: find filters translated to Notion's own (exactly or UNSUPPORTED), against the fake (D293). Where no
// text is compared, every filter is checked against the UnQuery evaluator on the same Resources (a differential test).

const { test } = harness(import.meta.url);
const codec = createCodec();
const ctx = { warn: () => undefined, codec };
const KEY = { kind: "id" as const };
const D1 = new Date("2026-01-01T10:00:00.000Z");

type FindRequest = Extract<PrimitiveRequest, { kind: "find" }>;
type FindResult = Extract<PrimitiveResult, { kind: "find" }>;

const find = (filter: Filter | null, extra: Partial<FindRequest> = {}): FindRequest => ({
  kind: "find",
  collection: "items",
  key: KEY,
  filter,
  sort: [],
  projection: null,
  page: { kind: "offset", offset: 0, limit: null },
  count: false,
  ...extra,
});

const c = (path: Path, op: Parameters<typeof condition>[1], operand: unknown, collation?: string): Filter => condition(path, op, operand, codec, collation);

async function setup(): Promise<{ fake: FakeNotion; provider: NotionProvider; docs: Record<string, unknown>[] }> {
  const fake = new FakeNotion({ resultCap: 50 });
  const root = fake.createRootPage();
  const provider = await createNotionProvider({ token: "t", parent: root, fetch: fake.fetch, requestsPerSecond: 10_000, testing: true, operators: [...CORE_OPERATORS, ...OPERATOR_SETS.Array] });
  await provider.testing!.provision("items", [{ n: 1, s: "x", b: true, tags: ["a", "b", "c"], d: D1 }]);
  // select and status come from Notion's own schema only: added to the data source as a person would.
  const dataSource = [...fake.dataSources.values()][0]!;
  const response = await fake.fetch(`https://api.notion.com/v1/data_sources/${dataSource.id}`, {
    method: "PATCH",
    headers: { Authorization: "Bearer t", "content-type": "application/json" },
    body: JSON.stringify({ properties: { sel: { select: { options: [{ name: "red" }, { name: "green" }, { name: "blue" }] } }, st: { status: {} } } }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  await provider.collection("items", {});
  const rows = [
    { n: 1, s: "Apple", b: true, tags: ["a", "b"], sel: "red", st: "Done", d: D1 },
    { n: 2, s: "apple  ", b: false, tags: ["b"], sel: "green", st: "In progress", d: null },
    { n: null, s: "", b: false, tags: [], sel: null, st: "Not started", d: D1 },
    { n: -3.5, s: "banana", b: true, tags: ["c"], sel: "blue", st: "Done", d: null },
    { n: 2, s: "Cherry", b: false, tags: ["a", "c"], sel: "red", st: "In progress", d: null },
  ];
  await provider.execute(provider.prepare({ kind: "insert", collection: "items", key: KEY, resources: rows }, ctx), ctx);
  const all = (await provider.execute(provider.prepare(find(null), ctx), ctx)) as FindResult;
  return { fake, provider, docs: all.resources as Record<string, unknown>[] };
}

async function ids(provider: NotionProvider, request: FindRequest): Promise<string[]> {
  const result = (await provider.execute(provider.prepare(request, ctx), ctx)) as FindResult;
  return result.resources.map((r) => String(r._id));
}

const unsupported = (error: unknown): boolean => error instanceof CrudError && error.code === "UNSUPPORTED";

test("filters without text: the same Resources as the UnQuery evaluator (D302)", async () => {
  const { provider, docs } = await setup();
  assert.equal(docs.length, 5);
  const filters: Filter[] = [
    // number: equals and the orders; null and missing values; other types fold.
    c(["n"], "eq", 2),
    c(["n"], "ne", 2),
    c(["n"], "gt", 1),
    c(["n"], "gte", 1),
    c(["n"], "lt", 2),
    c(["n"], "lte", -3.5),
    not(c(["n"], "gt", 1)),
    not(c(["n"], "lte", 1)),
    c(["n"], "eq", null),
    c(["n"], "ne", null),
    c(["n"], "in", [1, 2, null]),
    c(["n"], "nin", [1, -3.5]),
    c(["n"], "exists", true),
    c(["n"], "exists", false),
    c(["n"], "eq", "2"),
    c(["n"], "ne", "2"),
    c(["n"], "gt", "a"),
    c(["n", "x"], "eq", 1),
    c(["n", "x"], "ne", 1),
    // checkbox
    c(["b"], "eq", true),
    c(["b"], "ne", true),
    c(["b"], "in", [true, false]),
    c(["b"], "nin", [false]),
    c(["b"], "eq", 1),
    // select (exact): null is a value of the domain
    c(["sel"], "eq", "red"),
    c(["sel"], "ne", "red"),
    c(["sel"], "eq", null),
    c(["sel"], "in", ["green", "blue"]),
    c(["sel"], "nin", ["green", null]),
    c(["sel"], "gt", "green"),
    c(["sel"], "eq", "RED"),
    c(["sel"], "eq", "RED", "case-insensitive"),
    c(["sel"], "eq", "purple"),
    c(["sel"], "like", "%e%"),
    // status
    c(["st"], "eq", "Done"),
    c(["st"], "ne", "Done"),
    c(["st"], "in", ["Done", "Not started"]),
    c(["st"], "eq", null),
    // multi_select
    c(["tags"], "eq", "a"),
    c(["tags"], "ne", "a"),
    c(["tags"], "in", ["a", "c"]),
    c(["tags"], "nin", ["a", "c"]),
    c(["tags"], "all", ["a", "c"]),
    c(["tags"], "eq", []),
    c(["tags"], "size", 0),
    c(["tags"], "gt", "a"),
    c(["tags"], "eq", 1),
    // date: null or not null
    c(["d"], "eq", null),
    c(["d"], "ne", null),
    c(["d"], "exists", true),
    // a Field out of the catalog is missing everywhere
    c(["nope"], "eq", 1),
    c(["nope"], "exists", false),
    c(["nope"], "ne", 1),
    // logical
    and([c(["n"], "gt", 0), c(["b"], "eq", false)]),
    or([c(["sel"], "eq", "blue"), c(["tags"], "eq", "a")]),
    nor([c(["sel"], "eq", "red"), c(["b"], "eq", true)]),
    not(and([c(["n"], "gte", 1), c(["tags"], "in", ["b"])])),
    not(or([c(["d"], "eq", null), c(["st"], "eq", "Done")])),
    and([]),
    or([]),
    and([c(["n"], "eq", 1), c(["n"], "eq", "x")]),
    or([c(["n"], "eq", 1), c(["nope"], "exists", false)]),
  ];
  for (const filter of filters) {
    const expected = docs.filter((doc) => evaluate(filter, doc, { ecson: codec })).map((doc) => String(doc._id));
    assert.deepEqual(await ids(provider, find(filter)), expected, JSON.stringify(filter));
  }
});

test("a filter that folds to false reads nothing; one that folds to true is no filter (D302)", async () => {
  const { fake, provider } = await setup();
  const before = fake.log.length;
  assert.deepEqual(await ids(provider, find(c(["n"], "eq", "x"), { count: true })), []);
  assert.deepEqual(await provider.execute(provider.prepare(find(c(["nope"], "eq", 1), { count: true }), ctx), ctx), { kind: "find", resources: [], matchedCount: 0 });
  assert.equal(fake.log.length, before, "no request for an empty plan");
  assert.equal((await ids(provider, find(c(["nope"], "exists", false)))).length, 5);
  const query = fake.log.slice(before).find((entry) => /\/query$/.test(entry.path));
  assert.ok(query !== undefined && (query.body as { filter?: unknown }).filter === undefined, "no Notion filter");
});

test("text compares under the collation notion only (D303)", async () => {
  const { provider } = await setup();
  const notion = { collation: () => "notion" };
  const t = (filter: Filter): Promise<string[]> => ids(provider, find(filter, notion));
  // Notion ignores case and trailing spaces.
  assert.deepEqual(await t(c(["s"], "eq", "apple")), ["1", "2"]);
  assert.deepEqual(await t(c(["s"], "ne", "APPLE")), ["3", "4", "5"]);
  assert.deepEqual(await t(c(["s"], "eq", "")), ["3"]);
  assert.deepEqual(await t(c(["s"], "ne", "")), ["1", "2", "4", "5"]);
  assert.deepEqual(await t(c(["s"], "in", ["banana", "cherry"])), ["4", "5"]);
  assert.deepEqual(await t(c(["s"], "like", "%an%")), ["4"]);
  assert.deepEqual(await t(c(["s"], "like", "app%")), ["1", "2"]);
  assert.deepEqual(await t(c(["s"], "like", "%RY")), ["5"]);
  assert.deepEqual(await t(not(c(["s"], "like", "%an%"))), ["1", "2", "3", "5"]);
  assert.deepEqual(await t(c(["s"], "like", "%")), ["1", "2", "3", "4", "5"]);
  // The condition's own collation wins over the Field's.
  assert.deepEqual(await ids(provider, find(c(["s"], "eq", "cherry", "notion"))), ["5"]);
  // `eq ""` is is_empty under the named collations too (no string but "" folds to it), except case-accent-insensitive.
  assert.deepEqual(await ids(provider, find(c(["s"], "eq", ""))), ["3"]);
  for (const filter of [
    c(["s"], "eq", "apple"),
    c(["s"], "eq", "apple", "case-insensitive"),
    c(["s"], "eq", "", "case-accent-insensitive"),
    c(["s"], "like", "a_ple", "notion"),
    c(["s"], "gt", "a", "notion"),
    not(c(["s"], "like", "app%", "notion")),
    c(["s"], "eq", "x", "fr-u-ks-level1"),
  ]) {
    assert.throws(() => provider.prepare(find(filter), ctx), unsupported, JSON.stringify(filter));
  }
});

test("UNSUPPORTED: what Notion cannot state exactly fails in prepare, before any request (D302, D304)", async () => {
  const { fake, provider } = await setup();
  const before = fake.log.length;
  for (const filter of [
    c(["d"], "eq", D1),
    c(["d"], "gt", D1),
    c(["tags"], "size", 2),
    c(["tags"], "elemMatch", elementCondition([], "eq", "a", codec)),
    c(["tags", 0], "eq", "a"),
    c(["_meta", "version"], "eq", 1),
    c(["sel"], "eq", "red", "fr-u-ks-level1"),
    c(["n"], "regex", "^1"),
  ]) {
    assert.throws(() => provider.prepare(find(filter), ctx), unsupported, JSON.stringify(filter));
  }
  assert.equal(fake.log.length, before);
});

test("_id: the unique_id number under exact (D304)", async () => {
  const { provider } = await setup();
  assert.deepEqual(await ids(provider, find(c(["_id"], "eq", "3"))), ["3"]);
  assert.deepEqual(await ids(provider, find(c(["_id"], "in", ["5", "1", "9"]))), ["1", "5"]);
  assert.deepEqual(await ids(provider, find(c(["_id"], "ne", "2"))), ["1", "3", "4", "5"]);
  assert.deepEqual(await ids(provider, find(c(["_id"], "eq", "x"))), []);
  assert.throws(() => provider.prepare(find(c(["_id"], "eq", "1", "case-insensitive")), ctx), unsupported);
});

test("Notion's limits: two compound levels and 100 filters each, else UNSUPPORTED (P16)", async () => {
  const { provider } = await setup();
  const wide = or(Array.from({ length: 100 }, (_, i) => c(["n"], "eq", i)));
  assert.deepEqual(await ids(provider, find(wide)), ["1", "2", "5"]);
  assert.throws(() => provider.prepare(find(or(Array.from({ length: 101 }, (_, i) => c(["n"], "eq", i)))), ctx), unsupported);
  const twoLevels = and([c(["b"], "eq", false), or([c(["n"], "eq", 2), c(["sel"], "eq", null)])]);
  assert.deepEqual(await ids(provider, find(twoLevels)), ["2", "3", "5"]);
  const threeLevels = and([c(["b"], "eq", false), or([c(["n"], "eq", 2), and([c(["sel"], "eq", "red"), c(["st"], "ne", "Done")])])]);
  assert.throws(() => provider.prepare(find(threeLevels), ctx), unsupported);
});

test("acceptsCollation: the native collation notion only (D303)", async () => {
  const { provider } = await setup();
  assert.equal(provider.acceptsCollation?.("notion"), true);
  for (const name of ["exact", "case-insensitive", "case-accent-insensitive", "postgres:C"]) assert.equal(provider.acceptsCollation?.(name), false, name);
});
