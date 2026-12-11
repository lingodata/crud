// D162: the memory provider's native "pipeline" format (filter, group) and the native combination of a view find (D155).
import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError, ID_KEY, type Page, type PrimitiveRequest, type PrimitiveResult, type RenderedQuery, type Resource, type Warning } from "@crud-api/core";
import { createCodec } from "@ecson/core";
import { parseJsonFilter } from "@unquery/core";
import { createMemoryProvider, MEMORY_PIPELINE_FORMAT, type MemoryOptions, type MemoryProvider } from "../src/index.ts";

const { describe, test } = harness(import.meta.url);

type Find = Extract<PrimitiveRequest, { kind: "find" }>;

const offset = (o: number, limit: number | null = null): Page => ({ kind: "offset", offset: o, limit });
const cursor = (c: string | null, limit: number | null = null): Page => ({ kind: "cursor", cursor: c, limit });

function find(extra: Partial<Find> = {}): Find {
  return { kind: "find", collection: "orders", key: ID_KEY, filter: null, sort: [], projection: null, page: offset(0), count: false, ...extra };
}

async function run(p: MemoryProvider, request: PrimitiveRequest, codec = createCodec()): Promise<PrimitiveResult & { warnings: Warning[] }> {
  const warnings: Warning[] = [];
  const ctx = { warn: (w: Warning) => warnings.push(w), codec };
  const result = await p.execute(p.prepare(request, ctx), ctx);
  return { ...result, warnings };
}

async function crudFails(fn: () => unknown, code: string): Promise<CrudError> {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof CrudError, `expected CrudError, got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  throw new assert.AssertionError({ message: "expected the call to fail" });
}

const rowsOf = (result: PrimitiveResult): Resource[] => {
  assert.equal(result.kind, "find");
  return (result as Extract<PrimitiveResult, { kind: "find" }>).resources;
};

const ORDERS: Resource[] = [
  { _id: "1", month: "jan", total: 10, status: "paid" },
  { _id: "2", month: "jan", total: 20, status: "paid" },
  { _id: "3", month: "feb", total: 5, status: "open" },
  { _id: "4", month: "feb", total: 15, status: "paid" },
  { _id: "5", month: "mar", total: 30, status: "open" },
];

function seeded(options: MemoryOptions = { pipeline: true }, docs: Resource[] = ORDERS): MemoryProvider {
  const p = createMemoryProvider(options);
  p.testing.seed("orders", docs);
  return p;
}

const GROUP = {
  group: { by: { month: "month" }, count: "orders", sum: { total: "total" }, avg: { mean: "total" }, min: { lowest: "total" }, max: { highest: "total" } },
};
const view = (query: RenderedQuery): Pick<Find, "view"> => ({ view: { format: MEMORY_PIPELINE_FORMAT, query } });
const viewJson = (value: unknown): Pick<Find, "view"> => view({ kind: "json", value });
const nativeText = (text: string): Pick<Find, "native"> => ({ native: { format: MEMORY_PIPELINE_FORMAT, text } });

const GROUPED = [
  { month: "jan", orders: 2, total: 30, mean: 15, lowest: 10, highest: 20 },
  { month: "feb", orders: 2, total: 20, mean: 10, lowest: 5, highest: 15 },
  { month: "mar", orders: 1, total: 30, mean: 30, lowest: 30, highest: 30 },
];

describe("capabilities (D162)", () => {
  test("pipeline: true declares the format and a native combination of filter and sort", () => {
    const caps = createMemoryProvider({ pipeline: true }).capabilities();
    assert.deepEqual(caps.queryFormats, [MEMORY_PIPELINE_FORMAT]);
    assert.deepEqual(caps.nativeCombination, { filter: true, sort: true });
  });

  test("the format is appended to the declared ones; each combination can be turned off", () => {
    const formats = ["text/x-other"];
    const caps = createMemoryProvider({ pipeline: { filter: false }, queryFormats: formats, nativeQuery: () => null }).capabilities();
    assert.deepEqual(caps.queryFormats, ["text/x-other", MEMORY_PIPELINE_FORMAT]);
    assert.deepEqual(caps.nativeCombination, { filter: false, sort: true });
    assert.deepEqual(createMemoryProvider({ pipeline: { sort: false } }).capabilities().nativeCombination, { filter: true, sort: false });
  });

  test("without pipeline nothing is declared and a view find is UNSUPPORTED", async () => {
    for (const options of [{}, { pipeline: false }]) {
      const p = seeded(options);
      const caps = p.capabilities();
      assert.deepEqual(caps.queryFormats, []);
      assert.equal("nativeCombination" in caps, false);
      const error = await crudFails(() => run(p, find(viewJson({}))), "UNSUPPORTED");
      assert.equal(error.rule, "VIEW_QUERY_FORMAT");
      await crudFails(() => run(p, find(nativeText("{}"))), "UNSUPPORTED");
    }
  });

  test("a view find in another format is UNSUPPORTED", async () => {
    const request = find({ view: { format: "text/x-other", query: { kind: "json", value: {} } } });
    assert.equal((await crudFails(() => run(seeded(), request), "UNSUPPORTED")).rule, "VIEW_QUERY_FORMAT");
  });
});

describe("filter", () => {
  test("a native list with a pipeline text returns the matching Resources", async () => {
    const result = await run(seeded(), find({ ...nativeText('{"filter":{"status":"paid"}}'), count: true }));
    assert.deepEqual(rowsOf(result).map((r) => r._id), ["1", "2", "4"]);
    assert.equal((result as { matchedCount?: number }).matchedCount, 3);
  });

  test("no filter and no group: every Resource, in _id order whatever the insertion order", async () => {
    const p = seeded({ pipeline: true }, [ORDERS[4] as Resource, ORDERS[0] as Resource, ORDERS[2] as Resource]);
    assert.deepEqual(rowsOf(await run(p, find(viewJson({})))).map((r) => r._id), ["1", "3", "5"]);
  });

  test("a json query with a Date operand matches by date", async () => {
    const day = new Date("2026-05-01T00:00:00.000Z");
    const p = seeded({ pipeline: true }, [
      { _id: "a", at: new Date("2026-05-01T00:00:00.000Z") },
      { _id: "b", at: new Date("2026-06-01T00:00:00.000Z") },
    ]);
    const result = await run(p, find(viewJson({ filter: { at: day } })));
    assert.deepEqual(rowsOf(result).map((r) => r._id), ["a"]);
    // the ECSON form of the same operand
    assert.deepEqual(rowsOf(await run(p, find(viewJson({ filter: { at: { $date: "2026-05-01T00:00:00.000Z" } } })))).map((r) => r._id), ["a"]);
  });

  test("an operator the provider does not declare is UNSUPPORTED, never approximated", async () => {
    const p = seeded({ pipeline: true, operators: ["eq"] });
    await crudFails(() => run(p, find(viewJson({ filter: { total: { "@gt": 1 } } }))), "UNSUPPORTED");
  });
});

describe("group", () => {
  test("one row per distinct tuple, in first-appearance order, without _id", async () => {
    const rows = rowsOf(await run(seeded(), find(viewJson(GROUP))));
    assert.deepEqual(rows, GROUPED);
    assert.ok(rows.every((row) => !("_id" in row)));
  });

  test("filter then group", async () => {
    const rows = rowsOf(await run(seeded(), find(viewJson({ filter: { status: "paid" }, ...GROUP }))));
    assert.deepEqual(rows, [
      { month: "jan", orders: 2, total: 30, mean: 15, lowest: 10, highest: 20 },
      { month: "feb", orders: 1, total: 15, mean: 15, lowest: 15, highest: 15 },
    ]);
  });

  test("missing by values are null, grouped together; non-numbers are ignored; missing is ignored by min and max", async () => {
    const p = seeded({ pipeline: true }, [
      { _id: "1", total: 10 },
      { _id: "2", total: "ten" },
      { _id: "3", month: null },
      { _id: "4", month: "x", total: "a" },
    ]);
    const rows = rowsOf(await run(p, find(viewJson(GROUP))));
    assert.deepEqual(rows, [
      { month: null, orders: 3, total: 10, mean: 10, lowest: 10, highest: "ten" },
      { month: "x", orders: 1, total: 0, mean: null, lowest: "a", highest: "a" },
    ]);
  });

  test("by values of other types are distinct tuples; paths use dot notation", async () => {
    const p = seeded({ pipeline: true }, [
      { _id: "1", a: { b: 1 }, d: new Date("2026-01-01T00:00:00.000Z") },
      { _id: "2", a: { b: 1 }, d: new Date("2026-01-01T00:00:00.000Z") },
      { _id: "3", a: { b: "1" }, d: new Date("2026-01-02T00:00:00.000Z") },
    ]);
    const rows = rowsOf(await run(p, find(viewJson({ group: { by: { b: "a.b", d: "d" }, count: "n" } }))));
    assert.deepEqual(rows, [
      { b: 1, d: new Date("2026-01-01T00:00:00.000Z"), n: 2 },
      { b: "1", d: new Date("2026-01-02T00:00:00.000Z"), n: 1 },
    ]);
  });

  test("a Collection with no Resources gives no rows", async () => {
    assert.deepEqual(rowsOf(await run(seeded({ pipeline: true }, []), find(viewJson(GROUP)))), []);
  });
});

describe("combination with the Client's query (VIEW_COMBO_QUERY, VIEW_COMBO_SORT, VIEW_AGGREGATED)", () => {
  test("the Client's filter applies to the rows", async () => {
    const rows = rowsOf(await run(seeded(), find({ ...viewJson(GROUP), filter: parseJsonFilter({ orders: { "@gte": 2 } }) })));
    assert.deepEqual(rows.map((r) => r.month), ["jan", "feb"]);
  });

  test("the Client's sort orders the rows", async () => {
    const rows = rowsOf(await run(seeded(), find({ ...viewJson(GROUP), sort: [{ path: ["total"], direction: "desc" }, { path: ["month"], direction: "asc" }] })));
    assert.deepEqual(rows.map((r) => r.month), ["jan", "mar", "feb"]);
  });

  test("no sort keys keep the native order", async () => {
    assert.deepEqual(rowsOf(await run(seeded(), find(viewJson(GROUP)))).map((r) => r.month), ["jan", "feb", "mar"]);
  });

  test("offset pages and Matched Count count the rows", async () => {
    const p = seeded();
    const result = await run(p, find({ ...viewJson(GROUP), page: offset(2, 2), count: true }));
    assert.deepEqual(rowsOf(result), [GROUPED[2]]);
    assert.equal((result as { matchedCount?: number }).matchedCount, 3);
  });

  test("cursor pages return each row once", async () => {
    const p = seeded();
    const seen: unknown[] = [];
    let next: string | null = null;
    let pages = 0;
    do {
      const result = (await run(p, find({ ...viewJson(GROUP), page: cursor(next, 2) }))) as Extract<PrimitiveResult, { kind: "find" }>;
      seen.push(...result.resources.map((r) => r.month));
      next = result.nextCursor ?? null;
      pages++;
    } while (next !== null && pages < 5);
    assert.deepEqual(seen, ["jan", "feb", "mar"]);
    assert.equal(pages, 2);
  });

  test("projection push-down applies to the rows", async () => {
    const p = seeded({ pipeline: true, projection: true });
    const projection: Find["projection"] = { include: [["month"], ["orders"]], exclude: [] };
    const rows = rowsOf(await run(p, find({ ...viewJson(GROUP), projection })));
    assert.deepEqual(rows[0], { month: "jan", orders: 2 });
  });

  test("a native list sorts and pages its items too", async () => {
    const rows = rowsOf(await run(seeded(), find({ ...nativeText('{"filter":{"status":"paid"}}'), sort: [{ path: ["total"], direction: "desc" }], page: offset(1, 1) })));
    assert.deepEqual(rows.map((r) => r._id), ["4"]);
  });
});

describe("text queries (VIEW_TEMPLATE_ENCODING)", () => {
  test("a value segment outside a string literal is bound with its type", async () => {
    const p = seeded({ pipeline: true }, [{ _id: "a", year: 2026 }, { _id: "b", year: "2026" }, { _id: "c", year: 2025 }]);
    const query: RenderedQuery = { kind: "text", segments: ['{"filter":{"year":', { value: 2026 }, "}}"] };
    assert.deepEqual(rowsOf(await run(p, find(view(query)))).map((r) => r._id), ["a"]);
  });

  test("a Date value is bound as a Date", async () => {
    const p = seeded({ pipeline: true }, [{ _id: "a", at: new Date("2026-05-01T00:00:00.000Z") }, { _id: "b", at: "2026-05-01T00:00:00.000Z" }]);
    const query: RenderedQuery = { kind: "text", segments: ['{"filter":{"at":', { value: new Date("2026-05-01T00:00:00.000Z") }, "}}"] };
    assert.deepEqual(rowsOf(await run(p, find(view(query)))).map((r) => r._id), ["a"]);
  });

  test("a string value never changes the query, whatever it contains", async () => {
    const p = seeded({ pipeline: true }, [{ _id: "a", name: 'x"}, "status": {"@exists": true' }, { _id: "b", name: "x", status: 1 }]);
    const query: RenderedQuery = { kind: "text", segments: ['{"filter":{"name":', { value: 'x"}, "status": {"@exists": true' }, "}}"] };
    assert.deepEqual(rowsOf(await run(p, find(view(query)))).map((r) => r._id), ["a"]);
  });

  test("a value segment inside a string literal is INVALID_INPUT", async () => {
    const query: RenderedQuery = { kind: "text", segments: ['{"filter":{"name":"a', { value: "x" }, '"}}'] };
    const error = await crudFails(() => run(seeded(), find(view(query))), "INVALID_INPUT");
    assert.equal(error.rule, "VIEW_TEMPLATE_ENCODING");
  });

  test("a value segment after an escaped quote is still inside the literal", async () => {
    const query: RenderedQuery = { kind: "text", segments: ['{"filter":{"name":"a\\"', { value: "x" }, '"}}'] };
    assert.equal((await crudFails(() => run(seeded(), find(view(query))), "INVALID_INPUT")).rule, "VIEW_TEMPLATE_ENCODING");
  });

  test("S82: a plain-object value segment, also inside a list, is INVALID_INPUT: it would become filter operators", async () => {
    for (const value of [{ "@ne": "zzz" }, { a: 1 }, ["open", { "@exists": true }], [[{}]]]) {
      const query: RenderedQuery = { kind: "text", segments: ['{"filter":{"status":', { value }, "}}"] };
      assert.equal((await crudFails(() => run(seeded(), find(view(query))), "INVALID_INPUT")).rule, "VIEW_TEMPLATE_ENCODING");
    }
    const dated: RenderedQuery = { kind: "text", segments: ['{"filter":{"status":{"@in":', { value: ["open", new Date(0)] }, "}}}"] };
    assert.deepEqual(rowsOf(await run(seeded(), find(view(dated)))).map((r) => r._id), ["3", "5"]);
  });

  test("a value segment as a key is INVALID_INPUT", async () => {
    const error = await crudFails(() => run(seeded(), find(view({ kind: "text", segments: ["{", { value: "filter" }, ":{}}"] }))), "INVALID_INPUT");
    assert.equal(error.rule, "VIEW_TEMPLATE_ENCODING");
  });

  test("a text without value segments is parsed as it is", async () => {
    const query: RenderedQuery = { kind: "text", segments: ['{"filter":{"status":"open"}}'] };
    assert.deepEqual(rowsOf(await run(seeded(), find(view(query)))).map((r) => r._id), ["3", "5"]);
  });

  test("a text that is not JSON is INVALID_INPUT: VIEW_QUERY for a view, SEARCH_QUERY_FORMATS for a native list", async () => {
    const p = seeded();
    assert.equal((await crudFails(() => run(p, find(view({ kind: "text", segments: ["{nope"] }))), "INVALID_INPUT")).rule, "VIEW_QUERY");
    assert.equal((await crudFails(() => run(p, find(nativeText("{nope"))), "INVALID_INPUT")).rule, "SEARCH_QUERY_FORMATS");
  });
});

describe("malformed pipelines (VIEW_QUERY, SEARCH_QUERY_FORMATS)", () => {
  const bad: [string, unknown][] = [
    ["an unknown member", { sort: [] }],
    ["a non-object pipeline", [1]],
    ["a non-object filter", { filter: "status" }],
    ["a filter UnQuery rejects", { filter: { status: { "@nope": 1 } } }],
    ["a non-object group", { group: "month" }],
    ["an unknown group member", { group: { median: { m: "total" } } }],
    ["a non-string path in by", { group: { by: { month: 1 } } }],
    ["an empty path", { group: { by: { month: "" } } }],
    ["a non-string count", { group: { count: ["n"] } }],
    ["a non-object sum", { group: { sum: "total" } }],
    ["a repeated output name", { group: { by: { n: "month" }, count: "n" } }],
  ];
  for (const [name, value] of bad) {
    test(`${name} is INVALID_INPUT`, async () => {
      const p = seeded();
      assert.equal((await crudFails(() => run(p, find(viewJson(value))), "INVALID_INPUT")).rule, "VIEW_QUERY");
      assert.equal((await crudFails(() => run(p, find(nativeText(JSON.stringify(value)))), "INVALID_INPUT")).rule, "SEARCH_QUERY_FORMATS");
    });
  }
});

describe("transactions", () => {
  test("a view find inside a transaction sees its writes", async () => {
    const p = seeded();
    const ctx = { warn: () => undefined, codec: createCodec() };
    const result = await p.transaction?.(async (tx) => {
      await tx.execute(p.prepare({ kind: "insert", collection: "orders", key: ID_KEY, resources: [{ _id: "6", month: "mar", total: 1, status: "paid" }] }, ctx), ctx);
      const found = await tx.execute(p.prepare(find(viewJson(GROUP)), ctx), ctx);
      return rowsOf(found);
    }, {});
    assert.deepEqual((result as Resource[])[2], { month: "mar", orders: 2, total: 31, mean: 15.5, lowest: 1, highest: 30 });
  });
});

describe("VIEW_QUERY_READ_ONLY: the writing member out (S110)", () => {
  const text = (...segments: (string | { value: unknown })[]): RenderedQuery => ({ kind: "text", segments });
  const readOnly = (error: unknown): boolean => {
    assert.ok(error instanceof CrudError, String(error));
    assert.equal(error.code, "UNSUPPORTED", error.message);
    assert.equal(error.rule, "VIEW_QUERY_READ_ONLY", error.message);
    return true;
  };

  test("checkViewQuery refuses out in a text or object query, placeholders included", () => {
    const p = seeded();
    assert.throws(() => p.checkViewQuery?.(MEMORY_PIPELINE_FORMAT, text('{"filter": {"status": ', { value: null }, '}, "out": "copy"}')), readOnly);
    assert.throws(() => p.checkViewQuery?.(MEMORY_PIPELINE_FORMAT, { kind: "json", value: { out: null } }), readOnly);
  });

  test("checkViewQuery accepts read-only pipelines and leaves every other problem to prepare", () => {
    const p = seeded();
    p.checkViewQuery?.(MEMORY_PIPELINE_FORMAT, text('{"filter": {"status": ', { value: null }, "}}"));
    p.checkViewQuery?.(MEMORY_PIPELINE_FORMAT, { kind: "json", value: GROUP });
    p.checkViewQuery?.(MEMORY_PIPELINE_FORMAT, text("not json"));
    p.checkViewQuery?.(MEMORY_PIPELINE_FORMAT, text('{"nope": 1}'));
    p.checkViewQuery?.(MEMORY_PIPELINE_FORMAT, text('{"filter": {"status": "', { value: null }, '"}}')); // inside a string: prepare's
    p.checkViewQuery?.("application/other", text('{"out": "x"}')); // another format: not this provider's
    assert.equal(createMemoryProvider().checkViewQuery?.(MEMORY_PIPELINE_FORMAT, text('{"out": "x"}')), undefined); // pipeline off
  });

  test("prepare refuses out too: a View UNSUPPORTED VIEW_QUERY_READ_ONLY, a native Search Query SEARCH_QUERY_FORMATS", async () => {
    const error = await crudFails(() => run(seeded(), find(viewJson({ filter: { status: "paid" }, out: "copy" }))), "UNSUPPORTED");
    assert.equal(error.rule, "VIEW_QUERY_READ_ONLY");
    const native = await crudFails(() => run(seeded(), find(nativeText('{"out": "copy"}'))), "UNSUPPORTED");
    assert.equal(native.rule, "SEARCH_QUERY_FORMATS");
  });
});
