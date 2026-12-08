// D161: `listByView` (SUB_VIEW, RES_VIEW_NOT_FOUND, VIEW_PARAMS_VALIDATE, VIEW_PARAMS_CONVERT, VIEW_COMBO_*,
// VIEW_AGGREGATED), the rendering of D159 through the engine, and the configuration of D156.
import { createCrudServer, UNQUERY_JSON, UNQUERY_SQL, type Provider, type Resource } from "@crud-api/core";
import { createMemoryProvider, MEMORY_PIPELINE_FORMAT } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";
import { assert, harness } from "../../../test-support/harness.ts";
import { views } from "../src/index.ts";
import { byView, createView, failed, ids, many, NOW, ok, ORDERS, setup, type Setup } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

const BY_YEAR = {
  _id: "by-year",
  queryFormat: UNQUERY_SQL,
  query: "year = {{year}}{{#status}} AND status = {{status}}{{/status}}",
  params: { type: "object", properties: { year: { type: "integer" }, status: { type: "string" } }, required: ["year"] },
};
const PAID = { _id: "paid", query: { status: "paid" }, sort: "total", fields: "total,status,month" };
const BY_STATUS = { _id: "by-status", query: { status: "{{status}}" }, params: { type: "object", properties: { status: { type: "string", default: "open" } } } };

async function withViews(...resources: Resource[]): Promise<Setup> {
  const s = setup();
  ok(await createView(s, resources));
  return s;
}

describe("the Subject (SUB_VIEW, RES_VIEW_NOT_FOUND, VIEW_PARAMS_VALIDATE)", () => {
  test("a missing or non-string view is SUB_VIEW", async () => {
    const s = await withViews(PAID);
    failed(await s.exec({ operation: "listByView", collection: "orders" }), "INVALID_INPUT", "SUB_VIEW");
    failed(await byView(s, 3), "INVALID_INPUT", "SUB_VIEW");
  });

  test("an unknown View, also a non-Slug name, is NOT_FOUND with target view", async () => {
    const s = await withViews(PAID);
    for (const name of ["nope", "Not A Slug", "o1"]) {
      const error = failed(await byView(s, name), "NOT_FOUND", "RES_VIEW_NOT_FOUND");
      assert.equal(error.target, "view");
    }
  });

  test("viewParams must be a plain object; an undeclared parameter names itself", async () => {
    const s = await withViews(PAID, BY_YEAR);
    failed(await byView(s, "by-year", { viewParams: [2026] as unknown as Record<string, unknown> }), "INVALID_INPUT", "VIEW_PARAMS_VALIDATE");
    const error = failed(await byView(s, "by-year", { viewParams: { year: 2026, month: 1 } }), "INVALID_INPUT", "VIEW_PARAMS_VALIDATE");
    assert.equal(error.data.parameter, "month");
    // A View without params declares none.
    assert.equal(failed(await byView(s, "paid", { viewParams: { year: 2026 } }), "INVALID_INPUT", "VIEW_PARAMS_VALIDATE").data.parameter, "year");
  });

  test("a missing required parameter and a value of the wrong type are reported in data.errors", async () => {
    const s = await withViews(BY_YEAR);
    const missing = failed(await byView(s, "by-year"), "INVALID_INPUT", "VIEW_PARAMS_VALIDATE");
    assert.ok(Array.isArray(missing.data.errors) && missing.data.errors.length > 0);
    const wrong = failed(await byView(s, "by-year", { viewParams: { year: "2026" } }), "INVALID_INPUT", "VIEW_PARAMS_VALIDATE");
    assert.ok((wrong.data.errors as { instanceLocation: string }[]).some((unit) => unit.instanceLocation === "/year"));
  });

  test("the default of an omitted parameter applies", async () => {
    const s = await withViews(BY_STATUS);
    assert.deepEqual(ids(await byView(s, "by-status")), ["o3", "o5"]);
    assert.deepEqual(ids(await byView(s, "by-status", { viewParams: { status: "paid" } })), ["o1", "o2", "o4"]);
  });

  test("an estype date parameter reaches the template as the same Date from an ISO string and from a Date (VIEW_PARAMS_CONVERT)", async () => {
    const at = (iso: string) => new Date(iso);
    const s = setup({
      memory: { collections: { orders: {}, events: {} } },
      seed: { events: [{ _id: "e1", at: at("2026-01-10T00:00:00.000Z") }, { _id: "e2", at: at("2026-06-10T00:00:00.000Z") }, { _id: "e3", at: at("2026-09-10T00:00:00.000Z") }] },
    });
    const since = { _id: "since", query: { at: { "@gte": "{{since}}" } }, params: { type: "object", properties: { since: { type: "string", format: "date-time", estype: "date" } }, required: ["since"] } };
    ok(await createView(s, since, "events"));
    assert.deepEqual(ids(await byView(s, "since", { viewParams: { since: "2026-06-01T00:00:00.000Z" } }, "events")), ["e2", "e3"]);
    assert.deepEqual(ids(await byView(s, "since", { viewParams: { since: at("2026-06-01T00:00:00.000Z") } }, "events")), ["e2", "e3"]);
  });
});

describe("rendering per format (D159)", () => {
  test("UnQuery SQL: an omitted optional parameter drops its section", async () => {
    const s = await withViews(BY_YEAR);
    assert.deepEqual(ids(await byView(s, "by-year", { viewParams: { year: 2026 } })), ["o1", "o2", "o3", "o5"]);
    assert.deepEqual(ids(await byView(s, "by-year", { viewParams: { year: 2026, status: "paid" } })), ["o1", "o2"]);
  });

  test("UnQuery SQL: a value written to break out of its literal matches nothing extra", async () => {
    const s = await withViews(BY_YEAR);
    assert.deepEqual(ids(await byView(s, "by-year", { viewParams: { year: 2026, status: "x' OR status = 'paid" } })), []);
  });

  test("S84: a list is a list of literals right after IN or NOT IN, and fails anywhere else (VIEW_TEMPLATE_ENCODING)", async () => {
    const params = { type: "object", properties: { statuses: { type: "array", items: { type: "string" } }, status: { type: "string" } } };
    const view = (query: string) => ({ _id: "v", queryFormat: UNQUERY_SQL, query, params });
    const run = async (query: string, viewParams: Record<string, unknown>) => {
      const s = await withViews(view(query));
      return byView(s, "v", { viewParams });
    };
    const statuses = ["paid", "x' OR status = 'open"];
    assert.deepEqual(ids(await run("status IN {{statuses}}", { statuses })), ["o1", "o2", "o4"]);
    assert.deepEqual(ids(await run("status in {{statuses}}", { statuses: ["open"] })), ["o3", "o5"]);
    assert.deepEqual(ids(await run("status NOT IN {{{statuses}}}", { statuses: ["paid"] })), ["o3", "o5"]);
    assert.deepEqual(ids(await run("status not  in\n  {{&statuses}} AND year = 2026", { statuses: ["open"] })), ["o1", "o2"]);
    assert.deepEqual(ids(await run(`status IN${" ".repeat(500)}\n\t{{statuses}}`, { statuses: ["open"] })), ["o3", "o5"]);
    assert.deepEqual(ids(await run("status IN {{! a comment }}{{statuses}}", { statuses: ["open"] })), ["o3", "o5"]);
    assert.deepEqual(ids(await run("{{#status}}status IN {{statuses}}{{/status}}", { statuses: ["open"], status: "x" })), ["o3", "o5"]);
    failed(await run(`${"x".repeat(100)}IN {{statuses}}`, { statuses: ["open"] }), "INVALID_INPUT", "VIEW_TEMPLATE_ENCODING");
    for (const query of ["status = {{statuses}}", "status IN ({{statuses}})", "status IN ('paid', {{statuses}})", "year IN (2026, 2025) AND status LIKE {{statuses}}", "status IN {{status}}{{statuses}}"]) {
      const error = failed(await run(query, { statuses: ["paid"], status: "paid" }), "INVALID_INPUT", "VIEW_TEMPLATE_ENCODING");
      assert.ok(error.message.length > 0, query);
    }
    for (const list of [[], [["paid"]], [{ a: 1 }] as unknown[]]) {
      failed(await run("status IN {{statuses}}", { statuses: list }), "INVALID_INPUT");
    }
  });

  test("UnQuery JSON object: exact tags take the value with its type; a missing one is VIEW_TEMPLATE_OBJECT (S72)", async () => {
    const s = await withViews(BY_STATUS, { _id: "year", query: { year: "{{year}}", status: "{{status}} and more" }, params: { type: "object", properties: { year: { type: "integer" } } } });
    assert.deepEqual(ids(await byView(s, "by-status", { viewParams: { status: "paid" } })), ["o1", "o2", "o4"]);
    failed(await byView(s, "year"), "INVALID_INPUT", "VIEW_TEMPLATE_OBJECT");
    // Other strings are not templates: no Resource has that status.
    assert.deepEqual(ids(await byView(s, "year", { viewParams: { year: 2026 } })), []);
  });

  test("UnQuery JSON string: values are JSON-encoded, so they cannot add members", async () => {
    const s = await withViews({ _id: "text", queryFormat: UNQUERY_JSON, query: '{"status": {{status}}}', params: { type: "object", properties: { status: { type: "string" } } } });
    assert.deepEqual(ids(await byView(s, "text", { viewParams: { status: "open" } })), ["o3", "o5"]);
    assert.deepEqual(ids(await byView(s, "text", { viewParams: { status: '"}, "a": {"@exists": true' } })), []);
  });

  test("native text: every value is bound, also one that spans a JSON string literal", async () => {
    const view = { _id: "pipe", queryFormat: MEMORY_PIPELINE_FORMAT, query: '{"filter": {"status": {{status}}}}', params: { type: "object", properties: { status: { type: "string" } } } };
    const s = await withViews(view);
    assert.deepEqual(ids(await byView(s, "pipe", { viewParams: { status: "paid" } })), ["o1", "o2", "o4"]);
    assert.deepEqual(ids(await byView(s, "pipe", { viewParams: { status: '"}, "x": {"@exists": true}, "y": {"' } })), []);
  });

  test("native object: exact tags replaced by the values (S74)", async () => {
    const view = { _id: "pipe", queryFormat: MEMORY_PIPELINE_FORMAT, query: { filter: { status: "{{status}}" } }, params: { type: "object", properties: { status: { type: "string" } } } };
    const s = await withViews(view);
    assert.deepEqual(ids(await byView(s, "pipe", { viewParams: { status: "open" } })), ["o3", "o5"]);
  });

  test("S82: a plain-object value (also inside a list) is VIEW_TEMPLATE_ENCODING in UnQuery JSON and native JSON forms, so it never becomes operators", async () => {
    const loose = { type: "object", properties: { s: { minLength: 1 } } }; // no `type`: objects pass the schema
    const s = await withViews(
      { _id: "object", query: { status: "{{s}}" }, params: loose },
      { _id: "in", query: { status: { "@in": "{{s}}" } }, params: loose },
      { _id: "text", queryFormat: UNQUERY_JSON, query: '{"status": {{s}}}', params: loose },
      { _id: "listed", queryFormat: UNQUERY_JSON, query: '{"status": {"@in": [{{#s}}{{.}},{{/s}}"none"]}}', params: loose },
      { _id: "pipe-text", queryFormat: MEMORY_PIPELINE_FORMAT, query: '{"filter": {"status": {{s}}}}', params: loose },
      { _id: "pipe-object", queryFormat: MEMORY_PIPELINE_FORMAT, query: { filter: { status: "{{s}}" } }, params: loose },
    );
    for (const view of ["object", "text", "pipe-text", "pipe-object"]) {
      failed(await byView(s, view, { viewParams: { s: { "@ne": "zzz" } } }), "INVALID_INPUT", "VIEW_TEMPLATE_ENCODING");
      failed(await byView(s, view, { viewParams: { s: { plain: 1 } } }), "INVALID_INPUT", "VIEW_TEMPLATE_ENCODING");
    }
    for (const view of ["in", "listed"]) failed(await byView(s, view, { viewParams: { s: ["paid", { "@ne": "zzz" }] } }), "INVALID_INPUT", "VIEW_TEMPLATE_ENCODING");
    for (const view of ["in", "pipe-text"]) failed(await byView(s, view, { viewParams: { s: [[{ "@exists": true }]] } }), "INVALID_INPUT", "VIEW_TEMPLATE_ENCODING");
    // Scalars, lists of scalars and ECSON typed values (a Date) are still values.
    assert.deepEqual(ids(await byView(s, "object", { viewParams: { s: "open" } })), ["o3", "o5"]);
    assert.deepEqual(ids(await byView(s, "in", { viewParams: { s: ["open", "x"] } })), ["o3", "o5"]);
    assert.deepEqual(ids(await byView(s, "listed", { viewParams: { s: ["open"] } })), ["o3", "o5"]);
    assert.deepEqual(ids(await byView(s, "pipe-text", { viewParams: { s: "open" } })), ["o3", "o5"]);
    for (const view of ["object", "text", "pipe-text", "pipe-object"]) assert.deepEqual(ids(await byView(s, view, { viewParams: { s: new Date(NOW) } })), []);
  });

  test("S82: a plain-object section context still renders its scalar members", async () => {
    const s = await withViews({ _id: "ctx", queryFormat: UNQUERY_JSON, query: '{"status": {{#s}}{{name}}{{/s}}}', params: { type: "object", properties: { s: { type: "object" } } } });
    assert.deepEqual(ids(await byView(s, "ctx", { viewParams: { s: { name: "open" } } })), ["o3", "o5"]);
  });

  test("S86: a template whose rendering exceeds the budget fails fast with INVALID_INPUT rule VIEW_TEMPLATE, not a crash", async () => {
    const errors: unknown[] = [];
    const s = setup({ onError: (error) => errors.push(error) });
    const list = { type: "object", properties: { l: { type: "array", items: { type: "string" } } } };
    assert.ok((await createView(s, [
      { _id: "boom", queryFormat: UNQUERY_SQL, query: "status IN ('x'{{#l}}{{#l}}{{#l}}{{#l}}, {{.}}{{/l}}{{/l}}{{/l}}{{/l}})", params: list },
      { _id: "boom-pipe", queryFormat: MEMORY_PIPELINE_FORMAT, query: '{"filter": {"status": {"@in": [{{#l}}{{#l}}{{#l}}{{#l}}{{.}}, {{/l}}{{/l}}{{/l}}{{/l}}"x"]}}}', params: list },
    ])).ok);
    const l = Array.from({ length: 60 }, (_, i) => `v${i}`);
    for (const view of ["boom", "boom-pipe"]) {
      const error = failed(await byView(s, view, { viewParams: { l } }), "INVALID_INPUT", "VIEW_TEMPLATE");
      assert.equal(error.data.view, view);
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(ids(await byView(s, "boom", { viewParams: { l: ["paid"] } })), ["o1", "o2", "o4"]);
  });

  test("S86: a large parameter repeated by many exact tags of an object query, or bound segments, fails fast with VIEW_TEMPLATE", async () => {
    const errors: unknown[] = [];
    const s = setup({ onError: (error) => errors.push(error) });
    const list = { type: "object", properties: { l: { type: "array", items: { type: "string" } } } };
    const tags = Array.from({ length: 4000 }, () => ({ status: { "@in": "{{l}}" } }));
    assert.ok((await createView(s, [
      { _id: "wide", queryFormat: UNQUERY_JSON, query: { "@or": tags }, params: list },
      { _id: "wide-pipe", queryFormat: MEMORY_PIPELINE_FORMAT, query: `{"filter": {"@or": [${Array(4000).fill('{"status": {"@in": {{l}}}}').join(", ")}]}}`, params: list },
    ])).ok);
    const l = Array.from({ length: 50_000 }, (_, i) => `value-${i}`);
    const started = performance.now();
    for (const view of ["wide", "wide-pipe"]) failed(await byView(s, view, { viewParams: { l } }), "INVALID_INPUT", "VIEW_TEMPLATE");
    assert.ok(performance.now() - started < 5000);
    assert.deepEqual(errors, []);
    assert.deepEqual(ids(await byView(s, "wide", { viewParams: { l: ["paid"] } })), ["o1", "o2", "o4"]);
  });

  test("S86: a query whose sections nest deeper than 64 is VIEW_TEMPLATE at write", async () => {
    const s = setup();
    const deep = (n: number) => "{{#a}}".repeat(n) + "status = 'paid'" + "{{/a}}".repeat(n);
    failed(await createView(s, { _id: "deep", queryFormat: UNQUERY_SQL, query: deep(20_000), params: { type: "object", properties: { a: { type: "boolean" } } } }), "INVALID_INPUT", "VIEW_TEMPLATE");
    failed(await createView(s, { _id: "deep", queryFormat: UNQUERY_SQL, query: deep(65) }), "INVALID_INPUT", "VIEW_TEMPLATE");
    assert.ok((await createView(s, { _id: "deep", queryFormat: UNQUERY_SQL, query: deep(64), params: { type: "object", properties: { a: { type: "boolean" } } } })).ok);
    assert.deepEqual(ids(await byView(s, "deep", { viewParams: { a: true } })), ["o1", "o2", "o4"]);
  });

  test("a rendered query that does not parse cites VIEW_QUERY with data.view and the UnQuery code, not SUB_SEARCH_QUERY", async () => {
    const s = await withViews(
      { _id: "gap", queryFormat: UNQUERY_SQL, query: "year = {{y}}", params: { type: "object", properties: { y: { type: "integer" } } } },
      { _id: "null-text", queryFormat: UNQUERY_JSON, query: '{"status": {{s}}}', params: { type: "object", properties: { s: { type: ["string", "null"] } } } },
    );
    for (const [view, viewParams] of [["gap", {}], ["null-text", { s: null }]] as const) {
      const error = failed(await byView(s, view, { viewParams }), "INVALID_INPUT", "VIEW_QUERY");
      assert.equal(error.data.view, view);
      assert.equal(typeof error.data.unqueryCode, "string");
    }
  });

  test("a format the data provider declares in viewFormats only: a View is written and runs in it, a Search Query in it is NEGOTIATION", async () => {
    const memory = createMemoryProvider({ collections: { orders: {} }, pipeline: true });
    memory.testing.seed("orders", ORDERS);
    const caps = memory.capabilities();
    // The memory provider checks its own queryFormats; the core and the extension see the format as View-only.
    const provider: Provider = { ...memory, capabilities: () => ({ ...caps, queryFormats: [], viewFormats: [MEMORY_PIPELINE_FORMAT] }) };
    const server = createCrudServer({ provider, extensions: [schema(), views(), metadata()], clock: () => NOW });
    const view = { _id: "paid", queryFormat: MEMORY_PIPELINE_FORMAT, query: '{"filter": {"status": "paid"}}' };
    ok(await server.execute({ operation: "create", collection: "orders/@views", resources: view }));
    assert.deepEqual(ids(await server.execute({ operation: "listByView", collection: "orders", view: "paid" })), ["o1", "o2", "o4"]);
    failed(await server.execute({ operation: "list", collection: "orders", query: { format: MEMORY_PIPELINE_FORMAT, text: "{}" } }), "NEGOTIATION");
    assert.deepEqual(server.description.queryFormats, [UNQUERY_JSON, UNQUERY_SQL]);
  });

  test("a format the data provider no longer declares is NEGOTIATION", async () => {
    const s = setup({ memory: { pipeline: false } });
    s.system.testing.seed("orders/@views", [{ _id: "pipe", queryFormat: MEMORY_PIPELINE_FORMAT, query: "{}" }]);
    failed(await byView(s, "pipe"), "NEGOTIATION", "VIEW_QUERY_FORMAT");
  });
});

describe("aggregated Views (VIEW_AGGREGATED) and combination (VIEW_COMBO_*)", () => {
  const SALES = {
    _id: "sales",
    queryFormat: MEMORY_PIPELINE_FORMAT,
    query: '{"filter": {"year": {{year}}}, "group": {"by": {"month": "month"}, "count": "orders", "sum": {"total": "total"}}}',
    params: { type: "object", properties: { year: { type: "integer" } }, required: ["year"] },
    schema: { type: "object", properties: { month: { type: "string" }, orders: { type: "integer" }, total: { type: "number" } } },
  };

  test("pipeline group: rows without _id, and annotations.view only when the View has a schema", async () => {
    const s = await withViews(SALES, PAID);
    const sales = many(await byView(s, "sales", { viewParams: { year: 2026 } }));
    assert.deepEqual(sales.resources, [
      { month: "jan", orders: 2, total: 30 },
      { month: "feb", orders: 1, total: 5 },
      { month: "mar", orders: 1, total: 30 },
    ]);
    assert.deepEqual(sales.meta.annotations?.view, { collection: "orders", name: "sales" });
    assert.equal(many(await byView(s, "paid")).meta.annotations, undefined);
  });

  test("a Client filter narrows aggregated rows (HAVING), sort and pages apply to them, Matched Count counts them", async () => {
    const s = await withViews(SALES);
    const page = many(
      await byView(s, "sales", { viewParams: { year: 2026 }, query: { format: UNQUERY_JSON, text: '{"total": {"@gte": 30}}' }, params: { sort: "-month", limit: 1, offset: 1 } }),
    );
    assert.deepEqual(page.resources, [{ month: "jan", orders: 2, total: 30 }]);
    assert.equal(page.meta.matchedCount, 2);
    assert.equal(page.meta.hasNext, false);
  });

  test("UnQuery View: Client filter and-ed, Client sort after the View's, fields intersected, pagination", async () => {
    const s = await withViews({ ...PAID, sort: "month" });
    // Paid: o1 (jan, 10), o2 (jan, 20), o4 (feb, 15); by month, then -total among equal months.
    assert.deepEqual(ids(await byView(s, "paid", { params: { sort: "-total" } })), ["o4", "o2", "o1"]);
    assert.deepEqual(ids(await byView(s, "paid", { query: { format: UNQUERY_JSON, text: '{"month": "jan"}' }, params: { sort: "-total" } })), ["o2", "o1"]);
    // S85: `year` is not among the View's fields, so the Client may neither filter nor sort by it.
    failed(await byView(s, "paid", { query: { format: UNQUERY_JSON, text: '{"year": 2026}' } }), "UNSUPPORTED", "VIEW_COMBO_UNSUPPORTED");
    failed(await byView(s, "paid", { params: { sort: "year" } }), "UNSUPPORTED", "VIEW_COMBO_UNSUPPORTED");
    const narrowed = many(await byView(s, "paid", { params: { fields: "total,year", sort: "-total", limit: 1, offset: 1 } }));
    assert.deepEqual(narrowed.resources, [{ _id: "o2", total: 20 }]);
    assert.equal(narrowed.meta.matchedCount, 3);
    assert.equal(narrowed.meta.hasNext, true);
  });

  test("a configuration View runs as a stored one", async () => {
    const s = setup({ options: { views: { orders: [{ _id: "open", query: { status: "open" }, sort: "-total" }] } } });
    assert.deepEqual(ids(await byView(s, "open")), ["o5", "o3"]);
  });
});

describe("configuration (D156)", () => {
  const server = (options: Parameters<typeof views>[0], provider = createMemoryProvider({ collections: { orders: {} } })) =>
    createCrudServer({ provider, extensions: [schema(), views(options), metadata()] });

  test("options other than views, or of other types, are a TypeError at construction", () => {
    assert.throws(() => views({ other: 1 } as never), TypeError);
    assert.throws(() => views({ views: [] } as never), TypeError);
    assert.throws(() => views({ views: { orders: {} } } as never), TypeError);
    assert.throws(() => views({ views: { orders: [1] } } as never), TypeError);
    assert.throws(() => views({ views: { "Not A Slug": [] } } as never), TypeError);
  });

  test("an invalid configuration View throws at createCrudServer, naming the Collection and the View", () => {
    assert.throws(() => server({ views: { orders: [{ _id: "bad", sort: 3 }] } }), /orders.*bad|bad.*orders/);
    assert.throws(() => server({ views: { orders: [{ _id: "a" }, { _id: "a" }] } }), /orders/);
  });

  test("a configuration View of a missing Collection is unreachable; nothing else is affected", async () => {
    const provider = createMemoryProvider({ collections: { orders: {} } });
    provider.testing.seed("orders", [{ _id: "o1", status: "paid" }]);
    const crud = createCrudServer({ provider, extensions: [schema(), views({ views: { missing: [{ _id: "x" }], orders: [{ _id: "paid", query: { status: "paid" } }] } }), metadata()] });
    assert.equal(failed(await crud.execute({ operation: "list", collection: "missing/@views" }), "NOT_FOUND").target, "collection");
    assert.equal(failed(await crud.execute({ operation: "listByView", collection: "missing", view: "x" }), "NOT_FOUND").target, "collection");
    ok(await crud.execute({ operation: "create", collection: "orders", resources: { _id: "o2", status: "paid" } }));
    assert.deepEqual(ids(await crud.execute({ operation: "listByView", collection: "orders", view: "paid" })), ["o1", "o2"]);
    assert.deepEqual(many(await crud.execute({ operation: "list", collection: "orders/@views" })).resources.map((r) => r._id), ["paid"]);
  });

  test("views() needs schema (requires) and one instance per Server", () => {
    const provider = createMemoryProvider({ collections: { orders: {} } });
    assert.throws(() => createCrudServer({ provider, extensions: [views(), metadata()] }), /requires extension schema/);
    const shared = views();
    createCrudServer({ provider, extensions: [schema(), shared, metadata()] });
    assert.throws(() => createCrudServer({ provider, extensions: [schema(), shared, metadata()] }), /already attached/);
  });
});
