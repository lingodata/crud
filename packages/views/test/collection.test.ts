// D160: the `<slug>/@views` virtual provider (VIEW_COLLECTION, VIEW_READ, VIEW_WRITE_UNSUPPORTED, VIEW_ID_CONFLICT),
// configuration Views and the `compiledViews` annotation (D156).
import { UNQUERY_JSON } from "@crud-api/core";
import { assert, harness } from "../../../test-support/harness.ts";
import { createView, failed, many, merge, ok, one, setup, type Setup, type SetupOptions } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

const PAID = Object.freeze({ _id: "paid", description: "Paid orders", query: { status: "paid" }, sort: "-total" });
const CONFIG = Object.freeze({ _id: "open", query: { status: "open" }, sort: "total" });

const withConfig = (extra: Parameters<typeof setup>[0] = {}): Setup => setup({ options: { views: { orders: [CONFIG] } }, ...extra });

describe("CRUD on <slug>/@views (VIEW_COLLECTION, VIEW_READ)", () => {
  test("create, get, list with fields, patch, replace, clone and delete; _meta.version from Metadata", async () => {
    const s = setup();
    const created = one(await createView(s, PAID)).resource;
    assert.deepEqual({ ...created, _meta: undefined }, { ...PAID, query: { status: "paid" }, _meta: undefined });
    assert.equal((created._meta as { version: number }).version, 1);
    assert.equal(s.stored().length, 1);

    const got = one(await s.exec({ operation: "get", collection: "orders/@views", id: "paid" })).resource;
    assert.equal(got.description, "Paid orders");

    const listed = many(await s.exec({ operation: "list", collection: "orders/@views", params: { fields: "description" } }));
    assert.deepEqual(listed.resources, [{ _id: "paid", description: "Paid orders" }]);
    assert.equal(listed.meta.matchedCount, 1);

    const patched = one(await s.exec({ operation: "patchById", collection: "orders/@views", id: "paid", patch: merge({ description: "Paid" }) })).resource;
    assert.equal(patched.description, "Paid");
    assert.equal((patched._meta as { version: number }).version, 2);

    const replaced = one(await s.exec({ operation: "replaceById", collection: "orders/@views", id: "paid", resource: { _id: "paid", query: { status: "paid" } } })).resource;
    assert.equal(replaced.description, undefined);
    assert.equal((replaced._meta as { version: number }).version, 3);

    const cloned = one(await s.exec({ operation: "clone", collection: "orders/@views", id: "paid", newId: "paid-copy" })).resource;
    assert.equal(cloned._id, "paid-copy");
    assert.deepEqual(cloned.query, { status: "paid" });

    ok(await s.exec({ operation: "deleteById", collection: "orders/@views", id: "paid" }));
    assert.deepEqual(s.stored().map((r) => r._id), ["paid-copy"]);
    failed(await s.exec({ operation: "get", collection: "orders/@views", id: "paid" }), "NOT_FOUND", "RES_MATCHING_REQUIRED");
  });

  test("list filters and sorts the Views (offset pages, Matched Count)", async () => {
    const s = setup();
    ok(await createView(s, [{ _id: "b", description: "two" }, { _id: "a", description: "one" }, { _id: "c", description: "three" }]));
    const page = many(await s.exec({ operation: "list", collection: "orders/@views", params: { sort: "-_id", limit: 2 } }));
    assert.deepEqual(page.resources.map((r) => r._id), ["c", "b"]);
    assert.equal(page.meta.matchedCount, 3);
    assert.equal(page.meta.hasNext, true);
    const filtered = many(await s.exec({ operation: "list", collection: "orders/@views", query: { format: UNQUERY_JSON, text: '{"description":"one"}' } }));
    assert.deepEqual(filtered.resources.map((r) => r._id), ["a"]);
    failed(await s.exec({ operation: "list", collection: "orders/@views", params: { cursor: "x" } }), "UNSUPPORTED");
  });

  test("refuses regex, which would backtrack in the Server's process; other operators still filter (D324)", async () => {
    const s = setup();
    ok(await createView(s, [{ _id: "a", description: "one" }, { _id: "b", description: "two" }]));
    const regex = { format: UNQUERY_JSON, text: '{"description":{"@regex":"^(a+)+$"}}' };
    const error = failed(await s.exec({ operation: "list", collection: "orders/@views", query: regex }), "UNSUPPORTED");
    assert.equal((error.data as { unqueryCode?: string } | undefined)?.unqueryCode, "OPS_UNSUPPORTED_FAIL");
    const like = many(await s.exec({ operation: "list", collection: "orders/@views", query: { format: UNQUERY_JSON, text: '{"description":{"@like":"t%"}}' } }));
    assert.deepEqual(like.resources.map((r) => r._id), ["b"]);
  });

  test("the @views of a missing Collection is NOT_FOUND, target collection", async () => {
    const s = setup();
    const error = failed(await s.exec({ operation: "list", collection: "missing/@views" }), "NOT_FOUND");
    assert.equal(error.target, "collection");
    failed(await createView(s, PAID, "missing"), "NOT_FOUND");
  });

  test("with a separate system storage, Views are stored there", async () => {
    const s = setup({ system: {} });
    ok(await createView(s, PAID));
    assert.equal(s.stored().length, 1);
    assert.deepEqual(s.provider.testing.snapshot("orders/@views") ?? [], []);
  });
});

describe("configuration Views (D156, VIEW_WRITE_UNSUPPORTED)", () => {
  test("readable and listed with the stored ones", async () => {
    const s = withConfig();
    ok(await createView(s, PAID));
    assert.deepEqual(one(await s.exec({ operation: "get", collection: "orders/@views", id: "open" })).resource, CONFIG);
    const listed = many(await s.exec({ operation: "list", collection: "orders/@views" }));
    assert.deepEqual(listed.resources.map((r) => r._id), ["open", "paid"]);
  });

  test("patch, replace, delete by ID and by query are UNSUPPORTED, writing nothing", async () => {
    const s = withConfig();
    ok(await createView(s, PAID));
    const before = s.stored();
    const rule = "VIEW_WRITE_UNSUPPORTED";
    failed(await s.exec({ operation: "patchById", collection: "orders/@views", id: "open", patch: merge({ description: "x" }) }), "UNSUPPORTED", rule);
    failed(await s.exec({ operation: "replaceById", collection: "orders/@views", id: "open", resource: { _id: "open" } }), "UNSUPPORTED", rule);
    failed(await s.exec({ operation: "deleteById", collection: "orders/@views", id: "open" }), "UNSUPPORTED", rule);
    const all = { format: UNQUERY_JSON, text: "{}" };
    failed(await s.exec({ operation: "deleteByQuery", collection: "orders/@views", query: all }), "UNSUPPORTED", rule);
    failed(await s.exec({ operation: "patchByQuery", collection: "orders/@views", query: all, patch: merge({ description: "x" }) }), "UNSUPPORTED", rule);
    failed(await s.exec({ operation: "replaceByQuery", collection: "orders/@views", query: all, resource: { description: "x" } }), "UNSUPPORTED", rule);
    assert.deepEqual(s.stored(), before);
  });

  test("creating a View with its name is CONFLICT; cloning it to a new name works", async () => {
    const s = withConfig();
    failed(await createView(s, { _id: "open" }), "CONFLICT", "RES_CONFLICT");
    assert.deepEqual(s.stored(), []);
    const copy = one(await s.exec({ operation: "clone", collection: "orders/@views", id: "open", newId: "open-2" })).resource;
    assert.deepEqual(copy.query, { status: "open" });
    assert.equal(s.stored().length, 1);
  });
});

describe("VIEW_ID_CONFLICT", () => {
  test("a View named like a Resource: create and replace-upsert fail, nothing written", async () => {
    for (const system of [undefined, {}]) {
      const s = setup(system === undefined ? {} : { system });
      failed(await createView(s, { _id: "o1" }), "CONFLICT", "VIEW_ID_CONFLICT");
      failed(await createView(s, [{ _id: "fine" }, { _id: "o2" }]), "CONFLICT", "VIEW_ID_CONFLICT");
      failed(await s.exec({ operation: "replaceById", collection: "orders/@views", id: "o3", resource: { _id: "o3" } }), "CONFLICT", "VIEW_ID_CONFLICT");
      assert.deepEqual(s.stored(), []);
    }
  });

  test("without system transactions a batch create with one View named like a Resource writes none (beforeWrite check)", async () => {
    const cases: SetupOptions[] = [{ memory: { transactions: false } }, { system: { transactions: false } }, { memory: { transactions: false }, system: { transactions: false } }];
    for (const options of cases) {
      const s = setup(options);
      const error = failed(await createView(s, [{ _id: "new2" }, { _id: "o2" }]), "CONFLICT", "VIEW_ID_CONFLICT");
      assert.match(error.message, /o2/);
      failed(await s.exec({ operation: "replaceById", collection: "orders/@views", id: "o3", resource: { _id: "o3" } }), "CONFLICT", "VIEW_ID_CONFLICT");
      ok(await createView(s, PAID));
      failed(await s.exec({ operation: "clone", collection: "orders/@views", id: "paid", newId: "o4" }), "CONFLICT", "VIEW_ID_CONFLICT");
      assert.deepEqual(s.stored().map((view) => view._id), ["paid"]);
    }
  });

  test("a Resource created, cloned or upserted with a stored View name fails, nothing written", async () => {
    for (const system of [undefined, {}]) {
      const s = setup(system === undefined ? {} : { system });
      ok(await createView(s, PAID));
      const before = s.data();
      failed(await s.exec({ operation: "create", collection: "orders", resources: { _id: "paid", total: 1 } }), "CONFLICT", "VIEW_ID_CONFLICT");
      failed(await s.exec({ operation: "create", collection: "orders", resources: [{ _id: "x1" }, { _id: "paid" }] }), "CONFLICT", "VIEW_ID_CONFLICT");
      failed(await s.exec({ operation: "clone", collection: "orders", id: "o1", newId: "paid" }), "CONFLICT", "VIEW_ID_CONFLICT");
      failed(await s.exec({ operation: "replaceById", collection: "orders", id: "paid", resource: { _id: "paid" } }), "CONFLICT", "VIEW_ID_CONFLICT");
      assert.deepEqual(s.data(), before);
    }
  });

  test("a Resource created with a configuration View name fails; other IDs and existing Resources are fine", async () => {
    const s = withConfig();
    failed(await s.exec({ operation: "create", collection: "orders", resources: { _id: "open" } }), "CONFLICT", "VIEW_ID_CONFLICT");
    failed(await s.exec({ operation: "clone", collection: "orders", id: "o1", newId: "open" }), "CONFLICT", "VIEW_ID_CONFLICT");
    failed(await s.exec({ operation: "replaceById", collection: "orders", id: "open", resource: { _id: "open" } }), "CONFLICT", "VIEW_ID_CONFLICT");
    ok(await s.exec({ operation: "create", collection: "orders", resources: { _id: "o9" } }));
    ok(await s.exec({ operation: "patchById", collection: "orders", id: "o1", patch: merge({ total: 11 }) }));
    assert.equal(s.data().find((r) => r._id === "open"), undefined);
  });
});

describe("compiledViews (D156)", () => {
  const WITH_SCHEMAS = {
    _id: "by-year",
    query: { year: "{{year}}" },
    params: { type: "object", properties: { year: { type: "integer" } }, required: ["year"] },
    schema: { type: "object", properties: { since: { type: "string", format: "date-time", estype: "date" } } },
  };

  test("get and list annotate the compiled params and schema of the returned Views", async () => {
    const s = setup();
    ok(await createView(s, [WITH_SCHEMAS, { _id: "plain" }]));
    const got = one(await s.exec({ operation: "get", collection: "orders/@views", id: "by-year", params: { compiledViews: true } }));
    const compiled = got.meta.annotations?.compiledViews as Record<string, { params?: unknown; schema?: unknown }>;
    assert.deepEqual(Object.keys(compiled), ["by-year"]);
    assert.ok(compiled["by-year"]?.params !== undefined && compiled["by-year"]?.schema !== undefined);
    // The ESType compilation of `estype: date` accepts the ECSON form besides the plain one.
    assert.notDeepEqual(compiled["by-year"]?.schema, WITH_SCHEMAS.schema);

    const listed = many(await s.exec({ operation: "list", collection: "orders/@views", params: { compiledViews: true } }));
    assert.deepEqual(Object.keys(listed.meta.annotations?.compiledViews as object), ["by-year", "plain"]);
    assert.deepEqual((listed.meta.annotations?.compiledViews as Record<string, unknown>).plain, {});
    assert.equal(many(await s.exec({ operation: "list", collection: "orders/@views" })).meta.annotations, undefined);
  });

  test("only true, only on @views", async () => {
    const s = setup();
    failed(await s.exec({ operation: "list", collection: "orders/@views", params: { compiledViews: false } }), "INVALID_INPUT");
    const listed = many(await s.exec({ operation: "list", collection: "orders", params: { compiledViews: true } }));
    assert.ok(listed.meta.warnings.some((w) => w.code === "PARAM_IGNORED"));
  });
});
