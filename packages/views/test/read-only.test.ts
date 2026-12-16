// VIEW_QUERY_READ_ONLY (S110): the data provider's `checkViewQuery` runs when a View in one of its native formats is
// written, and for the configuration Views, on renderings with a placeholder at every tag.
import { createCrudServer, CrudError, UNQUERY_JSON, UNQUERY_SQL, type RenderedQuery, type Resource } from "@crud-api/core";
import { createMemoryProvider, MEMORY_PIPELINE_FORMAT, type MemoryProvider } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";
import { assert, harness } from "../../../test-support/harness.ts";
import { views, type ViewsOptions } from "../src/index.ts";
import { parseTemplate, placeholderSegments } from "../src/template.ts";
import { byView, createView, failed, many, merge, NOW, ok, ORDERS, setup } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

const P = MEMORY_PIPELINE_FORMAT;
const HOLE = { value: null };

/** A server over a memory provider whose `checkViewQuery` is replaced by `hook` (recorded calls in `calls`). */
function spied(hook: (format: string, query: RenderedQuery) => void = () => {}, options: ViewsOptions = {}) {
  const provider: MemoryProvider = createMemoryProvider({ collections: { orders: {} }, pipeline: true });
  provider.testing.seed("orders", ORDERS);
  const calls: [string, RenderedQuery][] = [];
  provider.checkViewQuery = (format, query) => {
    calls.push([format, query]);
    hook(format, query);
  };
  const server = createCrudServer({ provider, extensions: [schema(), views(options), metadata()], clock: () => NOW });
  return { provider, calls, exec: server.execute.bind(server), stored: () => provider.testing.snapshot("orders/@views") ?? [] };
}

const create = (s: ReturnType<typeof spied>, resources: Resource | Resource[]) => s.exec({ operation: "create", collection: "orders/@views", resources });

describe("placeholderSegments: the renderings checked at write time", () => {
  const template = parseTemplate('A{{x}}{{#s}}B{{y}}{{^t}}C{{/t}}{{/s}}{{^s}}D{{z}}{{#u}}E{{/u}}{{/s}}{{! c}}{{> p}}F');

  test("minimal: no section taken, inverted sections rendered, a placeholder at every tag", () => {
    assert.deepEqual(placeholderSegments(template, "minimal"), ["A", HOLE, "D", HOLE, "F"]);
  });

  test("maximal: every section rendered once, no inverted section", () => {
    assert.deepEqual(placeholderSegments(template, "maximal"), ["A", HOLE, "B", HOLE, "F"]);
  });

  test("a template without sections gives the same rendering both ways, triple mustaches and dotted names included", () => {
    const flat = parseTemplate("{{{a}}} and {{&b.c}} and {{.}}");
    assert.deepEqual(placeholderSegments(flat, "minimal"), [HOLE, " and ", HOLE, " and ", HOLE]);
    assert.deepEqual(placeholderSegments(flat, "maximal"), placeholderSegments(flat, "minimal"));
  });
});

describe("the hook when a View is written", () => {
  test("called with the format and a text rendering; once without sections", async () => {
    const s = spied();
    ok(await create(s, { _id: "v", queryFormat: P, query: '{"filter": {"status": {{status}}}}' }));
    assert.deepEqual(s.calls, [[P, { kind: "text", segments: ['{"filter": {"status": ', HOLE, "}}"] }]]);
  });

  test("with sections, the minimal and the maximal renderings", async () => {
    const s = spied();
    ok(await create(s, { _id: "v", queryFormat: P, query: '{"filter": {"status": {{status}}}{{#grouped}}, "group": {"count": "n"}{{/grouped}}{{^grouped}}, "x": 1{{/grouped}}}' }));
    assert.deepEqual(
      s.calls.map(([, query]) => query),
      [
        { kind: "text", segments: ['{"filter": {"status": ', HOLE, '}, "x": 1}'] },
        { kind: "text", segments: ['{"filter": {"status": ', HOLE, '}, "group": {"count": "n"}}'] },
      ],
    );
  });

  test("an object query with its exact tags as null; other strings and keys kept", async () => {
    const s = spied();
    ok(await create(s, { _id: "v", queryFormat: P, query: { filter: { status: "{{status}}", note: "a {{b}} c", "{{k}}": ["{{x}}", 1] } } }));
    assert.deepEqual(s.calls, [[P, { kind: "json", value: { filter: { status: null, note: "a {{b}} c", "{{k}}": [null, 1] } } }]]);
  });

  test("never called for UnQuery JSON or UnQuery SQL, nor for a View without query", async () => {
    const s = spied();
    ok(
      await create(s, [
        { _id: "a", query: { status: "{{status}}" } },
        { _id: "b", queryFormat: UNQUERY_JSON, query: '{"status": {{status}}}' },
        { _id: "c", queryFormat: UNQUERY_SQL, query: "status = {{status}}" },
        { _id: "d" },
      ]),
    );
    assert.deepEqual(s.calls, []);
  });

  test("its UNSUPPORTED refusal fails the write and nothing is stored; any other CrudError is left to the execution", async () => {
    const refuse = spied(() => {
      throw new CrudError("UNSUPPORTED", "writes", { rule: "VIEW_QUERY_READ_ONLY" });
    });
    failed(await create(refuse, [{ _id: "ok", queryFormat: UNQUERY_SQL, query: "status = 'paid'" }, { _id: "v", queryFormat: P, query: "{}" }]), "UNSUPPORTED", "VIEW_QUERY_READ_ONLY");
    assert.deepEqual(refuse.stored(), []);
    const lenient = spied(() => {
      throw new CrudError("INVALID_INPUT", "cannot parse", { rule: "VIEW_QUERY" });
    });
    ok(await create(lenient, { _id: "v", queryFormat: P, query: "{" }));
    assert.equal(lenient.stored().length, 1);
  });

  test("error order (D160): an unsupported format and a template that does not parse fail before the hook runs", async () => {
    const s = spied(() => assert.fail("the hook ran"));
    failed(await create(s, { _id: "v", queryFormat: "application/other", query: "{}" }), "NEGOTIATION", "VIEW_QUERY_FORMAT");
    failed(await create(s, { _id: "v", queryFormat: P, query: "{{#a}}" }), "INVALID_INPUT", "VIEW_TEMPLATE");
    assert.deepEqual(s.calls, []);
  });

  test("configuration Views are checked when the Server is built; the error names the View and the rule", () => {
    const view = { _id: "copy", queryFormat: P, query: "{}" };
    assert.throws(
      () =>
        spied(
          () => {
            throw new CrudError("UNSUPPORTED", "writes", { rule: "VIEW_QUERY_READ_ONLY" });
          },
          { views: { orders: [view] } },
        ),
      (error: unknown) => error instanceof Error && /copy/.test(error.message) && /VIEW_QUERY_READ_ONLY/.test(error.message),
    );
    const s = spied(undefined, { views: { orders: [view] } });
    assert.deepEqual(s.calls, [[P, { kind: "text", segments: ["{}"] }]]);
  });
});

describe("over the memory pipeline format: the writing member out", () => {
  test("refused when the View is written, also hidden in a section, an object query or a patch", async () => {
    const s = setup();
    failed(await createView(s, { _id: "copy", queryFormat: P, query: '{"filter": {"status": {{status}}}, "out": "archive"}' }), "UNSUPPORTED", "VIEW_QUERY_READ_ONLY");
    failed(await createView(s, { _id: "copy", queryFormat: P, query: '{"filter": {}{{#archive}}, "out": {{archive}}{{/archive}}}' }), "UNSUPPORTED", "VIEW_QUERY_READ_ONLY");
    failed(await createView(s, { _id: "copy", queryFormat: P, query: '{ {{^keep}}"out": "archive", {{/keep}}"filter": {} }' }), "UNSUPPORTED", "VIEW_QUERY_READ_ONLY");
    failed(await createView(s, { _id: "copy", queryFormat: P, query: { out: "{{target}}" } }), "UNSUPPORTED", "VIEW_QUERY_READ_ONLY");
    ok(await createView(s, { _id: "paid", queryFormat: P, query: '{"filter": {"status": "paid"}}' }));
    failed(await s.exec({ operation: "patchById", collection: "orders/@views", id: "paid", patch: merge({ query: '{"out": "archive"}' }) }), "UNSUPPORTED", "VIEW_QUERY_READ_ONLY");
    assert.deepEqual(s.stored().map((view) => view._id), ["paid"]);
  });

  test("a read-only query with sections and values is accepted and runs", async () => {
    const s = setup();
    const query = '{"filter": {"status": {{status}}}{{#grouped}}, "group": {"by": {"month": "month"}, "count": "n"}{{/grouped}}}';
    ok(await createView(s, { _id: "orders-by", queryFormat: P, query, params: { type: "object", properties: { status: { type: "string" }, grouped: { type: "boolean" } } } }));
    assert.deepEqual(many(await byView(s, "orders-by", { viewParams: { status: "open" } })).resources.map((r) => r._id), ["o3", "o5"]);
    assert.deepEqual(many(await byView(s, "orders-by", { viewParams: { status: "paid", grouped: true } })).resources, [
      { month: "jan", n: 2 },
      { month: "feb", n: 1 },
    ]);
  });

  test("a View stored before the check is refused when it runs", async () => {
    const s = setup({ seed: { "orders/@views": [{ _id: "copy", queryFormat: P, query: '{"out": "archive"}' }] } });
    failed(await byView(s, "copy"), "UNSUPPORTED", "VIEW_QUERY_READ_ONLY");
  });

  test("a View stored before the check with params whose recursion branches fails with INTERNAL when it runs (D326)", async () => {
    const s = setup({ seed: { "orders/@views": [{ _id: "deep", query: {}, params: { type: "object", properties: { n: { $ref: "#/$defs/node" } }, $defs: { node: { type: "object", properties: { child: { allOf: [{ $ref: "#/$defs/node" }, { $ref: "#/$defs/node" }] } } } } } }] } });
    failed(await byView(s, "deep"), "INTERNAL");
  });

  test("a configuration View with out stops the Server", () => {
    assert.throws(() => setup({ options: { views: { orders: [{ _id: "copy", queryFormat: P, query: '{"out": "archive"}' }] } } }), /copy.*VIEW_QUERY_READ_ONLY/);
  });
});
