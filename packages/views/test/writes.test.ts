// D160: the checks of a written View Resource (VIEW_RESOURCE_FIELDS, VIEW_SLUG, VIEW_QUERY, VIEW_QUERY_FORMAT,
// VIEW_TEMPLATE, VIEW_SORT_FIELDS, VIEW_PARAMS, VIEW_DEFINITION_VALIDATE) and the stored form.
import { UNQUERY_JSON, UNQUERY_SQL, type Resource } from "@crud-api/core";
import { MEMORY_PIPELINE_FORMAT } from "@crud-api/memory";
import { assert, harness } from "../../../test-support/harness.ts";
import { createView, failed, merge, ok, one, setup } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

describe("beforeWrite on <slug>/@views: one failure per check, in the order of D160", () => {
  const cases: [string, Resource, string, string, Record<string, unknown>?][] = [
    ["_id missing", { description: "x" }, "INVALID_INPUT", "VIEW_RESOURCE_FIELDS"],
    ["_id not a Slug", { _id: "Not A Slug" }, "INVALID_INPUT", "VIEW_SLUG"],
    ["an unknown Field", { _id: "v", title: "x" }, "INVALID_INPUT", "VIEW_RESOURCE_FIELDS"],
    ["description not a string", { _id: "v", description: 1 }, "INVALID_INPUT", "VIEW_RESOURCE_FIELDS"],
    ["query neither a string nor an object", { _id: "v", query: ["status"] }, "INVALID_INPUT", "VIEW_QUERY"],
    ["queryFormat not a string", { _id: "v", query: {}, queryFormat: 1 }, "INVALID_INPUT", "VIEW_QUERY_FORMAT"],
    ["queryFormat missing for a string query", { _id: "v", query: "status = 'paid'" }, "INVALID_INPUT", "VIEW_QUERY_FORMAT"],
    ["queryFormat without query (S76)", { _id: "v", queryFormat: UNQUERY_SQL }, "INVALID_INPUT", "VIEW_QUERY_FORMAT"],
    ["a format nobody supports", { _id: "v", query: "x", queryFormat: "application/sql" }, "NEGOTIATION", "VIEW_QUERY_FORMAT"],
    ["UnQuery SQL with an object query", { _id: "v", query: { status: "paid" }, queryFormat: UNQUERY_SQL }, "INVALID_INPUT", "VIEW_QUERY_FORMAT"],
    ["a template that does not parse", { _id: "v", query: "status = {{#a}}x", queryFormat: UNQUERY_SQL }, "INVALID_INPUT", "VIEW_TEMPLATE", { offset: 9 }],
    ["an UnQuery SQL query without tags that does not parse", { _id: "v", query: "status = = 'paid'", queryFormat: UNQUERY_SQL }, "INVALID_INPUT", "VIEW_QUERY"],
    ["an UnQuery JSON object without tags that does not parse", { _id: "v", query: { total: { "@nope": 1 } } }, "INVALID_INPUT", "VIEW_QUERY"],
    ["an UnQuery JSON string without tags that does not parse", { _id: "v", query: "{\"total\":", queryFormat: UNQUERY_JSON }, "INVALID_INPUT", "VIEW_QUERY"],
    ["sort not a field list", { _id: "v", sort: 3 }, "INVALID_INPUT", "VIEW_SORT_FIELDS"],
    ["fields with an index", { _id: "v", fields: "items[0]" }, "INVALID_INPUT", "VIEW_SORT_FIELDS"],
    ["params against the meta-schema", { _id: "v", params: { type: "object", properties: { a: { type: 3 } } } }, "INVALID_INPUT", "VIEW_DEFINITION_VALIDATE", { field: "params" }],
    ["params of another dialect", { _id: "v", params: { $schema: "http://json-schema.org/draft-07/schema#", type: "object" } }, "NEGOTIATION", "SCHEMA_DIALECT", { field: "params" }],
    ["params not of type object", { _id: "v", params: { type: "string" } }, "INVALID_INPUT", "VIEW_PARAMS", { field: "params" }],
    ["a parameter name that is not a Slug", { _id: "v", params: { type: "object", properties: { "a b": {} } } }, "INVALID_INPUT", "VIEW_PARAMS", { field: "params" }],
    ["required names an undeclared parameter", { _id: "v", params: { type: "object", properties: { a: {} }, required: ["b"] } }, "INVALID_INPUT", "VIEW_PARAMS", { field: "params" }],
    ["schema against the meta-schema", { _id: "v", schema: { type: "object", minProperties: -1 } }, "INVALID_INPUT", "VIEW_DEFINITION_VALIDATE", { field: "schema" }],
    ["schema ESType it cannot compile", { _id: "v", schema: { type: "string", estype: "nope" } }, "INVALID_INPUT", "VIEW_DEFINITION_VALIDATE", { field: "schema" }],
    ["params whose recursion branches (SCHEMA_RECURSION_BRANCHING, D326)", { _id: "v", params: { type: "object", properties: { n: { $ref: "#/$defs/node" } }, $defs: { node: { type: "object", properties: { child: { allOf: [{ $ref: "#/$defs/node" }, { $ref: "#/$defs/node" }] } } } } } }, "INVALID_INPUT", "VIEW_DEFINITION_VALIDATE", { field: "params", reason: "branching" }],
    ["schema whose recursion branches (SCHEMA_RECURSION_BRANCHING, D326)", { _id: "v", schema: { type: "object", properties: { n: { $ref: "#/$defs/node" } }, $defs: { node: { type: "object", properties: { child: { allOf: [{ $ref: "#/$defs/node" }, { $ref: "#/$defs/node" }] } } } } } }, "INVALID_INPUT", "VIEW_DEFINITION_VALIDATE", { field: "schema", reason: "branching" }],
  ];
  for (const [name, resource, code, rule, data] of cases) {
    test(name, async () => {
      const s = setup();
      const error = failed(await createView(s, resource), code, rule);
      for (const [member, value] of Object.entries(data ?? {})) assert.deepEqual(error.data[member], value, member);
      assert.deepEqual(s.stored(), []);
    });
  }

  test("a patch or patched clone that produces an invalid View is INVALID_INPUT (Views section 1.6, D160)", async () => {
    const s = setup();
    ok(await createView(s, { _id: "v" }));
    const patch = (doc: unknown) => s.exec({ operation: "patchById", collection: "orders/@views", id: "v", patch: merge(doc) });
    failed(await patch({ sort: 3 }), "INVALID_INPUT", "VIEW_SORT_FIELDS");
    failed(await patch({ params: { type: "string" } }), "INVALID_INPUT", "VIEW_PARAMS");
    failed(await patch({ query: 5 }), "INVALID_INPUT", "VIEW_QUERY");
    failed(await patch({ color: "red" }), "INVALID_INPUT", "VIEW_RESOURCE_FIELDS");
    failed(await patch({ queryFormat: UNQUERY_SQL, query: "{{#a}}" }), "INVALID_INPUT", "VIEW_TEMPLATE");
    failed(await s.exec({ operation: "patchByQuery", collection: "orders/@views", query: { format: UNQUERY_JSON, text: '{"_id": "v"}' }, patch: merge({ fields: 3 }) }), "INVALID_INPUT", "VIEW_SORT_FIELDS");
    failed(await s.exec({ operation: "clone", collection: "orders/@views", id: "v", newId: "w", patch: merge({ description: 3 }) }), "INVALID_INPUT", "VIEW_RESOURCE_FIELDS");
    assert.deepEqual(s.stored().map((view) => view._id), ["v"]);
  });

  test("a default that is not a valid ECSON value is INVALID_INPUT rule VIEW_PARAMS at write, not INTERNAL at run", async () => {
    const s = setup();
    for (const bad of [{ $date: "garbage" }, { $bigint: "x" }]) {
      const error = failed(await createView(s, { _id: "d", params: { type: "object", properties: { p: { default: bad } } } }), "INVALID_INPUT", "VIEW_PARAMS");
      assert.equal(error.data.field, "params");
    }
    ok(await createView(s, { _id: "d", params: { type: "object", properties: { p: { default: { $date: "2026-01-01T00:00:00.000Z" } } } } }));
    assert.deepEqual(s.stored().map((view) => view._id), ["d"]);
  });

  test("a patch that leaves params or schema invalid for the meta-schema is INVALID_INPUT (VIEW_DEFINITION_VALIDATE)", async () => {
    const s = setup();
    ok(await createView(s, { _id: "v" }));
    const params = failed(await s.exec({ operation: "patchById", collection: "orders/@views", id: "v", patch: merge({ params: { type: "object", properties: { a: { type: 3 } } } }) }), "INVALID_INPUT", "VIEW_DEFINITION_VALIDATE");
    assert.equal(params.data.field, "params");
    const schema = failed(await s.exec({ operation: "patchById", collection: "orders/@views", id: "v", patch: merge({ schema: { type: "object", minProperties: -1 } }) }), "INVALID_INPUT", "VIEW_DEFINITION_VALIDATE");
    assert.equal(schema.data.field, "schema");
    failed(await s.exec({ operation: "patchById", collection: "orders/@views", id: "v", patch: merge({ params: { $schema: "http://json-schema.org/draft-07/schema#", type: "object" } }) }), "NEGOTIATION", "SCHEMA_DIALECT");
  });

  test("a native format the data provider declares is accepted; without it, NEGOTIATION with data.supported", async () => {
    ok(await createView(setup(), { _id: "v", query: '{"filter":{"status":{{status}}}}', queryFormat: MEMORY_PIPELINE_FORMAT }));
    const error = failed(await createView(setup({ memory: { pipeline: false } }), { _id: "v", query: "{}", queryFormat: MEMORY_PIPELINE_FORMAT }), "NEGOTIATION", "VIEW_QUERY_FORMAT");
    assert.deepEqual(error.data.supported, [UNQUERY_JSON, UNQUERY_SQL]);
  });

  test("templates with tags are not parsed at write time", async () => {
    const s = setup();
    ok(await createView(s, { _id: "sql", query: "status = {{status}}", queryFormat: UNQUERY_SQL }));
    ok(await createView(s, { _id: "json", query: { status: "{{status}}" } }));
    ok(await createView(s, { _id: "text", query: '{"status": {{status}}}', queryFormat: UNQUERY_JSON }));
  });
});

describe("stored form", () => {
  test("an object query with @-operators and params with $schema round-trip exactly", async () => {
    const s = setup();
    const view = {
      _id: "big",
      query: { total: { "@gte": "{{min}}" }, status: "paid" },
      params: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { min: { type: "number", default: 10 } } },
      schema: { type: "object", properties: { total: { type: "number" } } },
      fields: ["total", "status"],
      sort: "-total",
    };
    const created = one(await createView(s, view)).resource;
    const { _meta: _, ...body } = created;
    assert.deepEqual(body, view);
    const { _meta: __, ...stored } = s.stored()[0] as Resource;
    assert.deepEqual(stored, view);
    const { _meta: ___, ...read } = one(await s.exec({ operation: "get", collection: "orders/@views", id: "big" })).resource;
    assert.deepEqual(read, view);
  });

  test("host values in params and schema are stored as their JSON tree (ECSON form)", async () => {
    const s = setup();
    const since = new Date("2026-01-01T00:00:00.000Z");
    const view = { _id: "since", params: { type: "object", properties: { since: { type: "string", format: "date-time", estype: "date", default: since } } } };
    const created = one(await createView(s, view)).resource;
    assert.deepEqual((created.params as { properties: { since: { default: unknown } } }).properties.since.default, { $date: "2026-01-01T00:00:00.000Z" });
  });
});
