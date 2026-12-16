import { createCrudServer, type Extension, type Provider } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";
import { relationships } from "@crud-api/relationships";
import { compile } from "@estype/core";
import { assert, harness } from "../../../test-support/harness.ts";
import { ajvValidator, schema } from "../src/index.ts";
import { create, failed, ID_ONLY, many, one, setup, warnings } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

describe("the extension (D139)", () => {
  test("declares the specification, its codes, its Parameters and its order", () => {
    const extension = schema();
    assert.equal(extension.name, "schema");
    assert.equal(extension.spec, "schema");
    assert.deepEqual(extension.versions, ["0.4.0"]);
    assert.deepEqual(extension.requires, ["metadata"]);
    assert.deepEqual(extension.before, ["relationships", "metadata"]);
    assert.equal(extension.needsSystemStorage, true);
    assert.deepEqual(extension.reservedCollections, ["@schema"]);
    assert.deepEqual(extension.errorCodes, ["SCHEMA_INCOMPATIBLE"]);
    assert.deepEqual(extension.warningCodes, ["SCHEMA_VIOLATION", "VALIDATION_FORCED"]);
    assert.deepEqual(extension.parameters?.map((p) => [p.name, [...p.operations]]), [
      ["derive", ["create", "replaceById", "replaceByQuery"]],
      ["compiled", ["get", "list"]],
    ]);
    const [derive, compiled] = extension.parameters ?? [];
    assert.equal(derive?.appliesTo, undefined); // recognized on every Collection, refused outside @schema (S63)
    assert.ok(compiled?.appliesTo?.("@schema") === true && compiled.appliesTo("orders") === false);
    assert.equal(typeof extension.validator.checkSchema, "function");
  });

  test("keeps the validator it is given", () => {
    const validator = ajvValidator();
    assert.equal(schema({ validator }).validator, validator);
  });

  test("options are checked at construction", () => {
    assert.throws(() => schema({ strict: true } as never), TypeError);
    assert.throws(() => schema({ forceStrict: "yes" } as never), TypeError);
    assert.throws(() => schema({ validator: {} } as never), TypeError);
    assert.throws(() => schema({ validator: { checkSchema: () => [], compile: () => () => [], regExp: "re2" } } as never), TypeError);
    assert.throws(() => schema(5 as never), TypeError);
    assert.throws(() => schema(null as never), TypeError);
  });

  test("comes before Relationships and Metadata, and requires Metadata", () => {
    const provider = createMemoryProvider();
    assert.throws(() => createCrudServer({ provider, extensions: [metadata(), schema()] }), /before/);
    assert.throws(() => createCrudServer({ provider, extensions: [relationships(), schema(), metadata()] }), /before/);
    assert.throws(() => createCrudServer({ provider, extensions: [schema()] }), /requires/);
    createCrudServer({ provider, extensions: [schema(), relationships(), metadata()] });
  });

  test("attach refuses a data provider without listCollections (SCHEMA_LIST_ALL)", () => {
    const memory = createMemoryProvider();
    const provider: Provider = { ...memory, listCollections: undefined };
    assert.throws(() => createCrudServer({ provider, system: memory, extensions: [schema(), metadata()] }), /listCollections/);
  });

  test("one instance serves one Server", () => {
    const extension = schema();
    createCrudServer({ provider: createMemoryProvider(), extensions: [extension, metadata()] });
    assert.throws(() => createCrudServer({ provider: createMemoryProvider(), extensions: [extension, metadata()] }), /already attached/);
  });
});

describe("list on @schema (SCHEMA_COLLECTION, SCHEMA_LIST_ALL, SCHEMA_NULL, D140)", () => {
  const registered = async () => {
    const s = setup({ seed: { customers: [{ _id: "c1", name: "Ana" }] } });
    one(await create(s, { _id: "users", validation: "strict", schema: ID_ONLY }));
    return s;
  };

  test("returns one Resource per Collection, placeholders included, sorted by _id, with the Matched Count", async () => {
    const s = await registered();
    const { resources, meta } = many(await s.exec({ operation: "list", collection: "@schema" }));
    assert.deepEqual(
      resources.map((r) => [r._id, r.schema === null ? null : "schema"]),
      [
        ["customers", null],
        ["orders", null],
        ["users", "schema"],
      ],
    );
    assert.deepEqual(resources[0], { _id: "customers", schema: null }); // SCHEMA_NULL: no validation, no _meta
    assert.equal(meta.matchedCount, 3);
    assert.equal(meta.hasNext, false);
  });

  test("never lists @schema itself, nor other system Collections (D150)", async () => {
    const s = await registered();
    assert.ok((await s.provider.listCollections?.({}))?.includes("@schema"));
    const ids = many(await s.exec({ operation: "list", collection: "@schema" })).resources.map((r) => r._id);
    assert.ok(!ids.some((id) => String(id).startsWith("@")));
  });

  test("filters with the Search Query, also on placeholders", async () => {
    const s = await registered();
    const nulls = many(await s.exec({ operation: "list", collection: "@schema", query: { text: '{"schema":null}' } }));
    assert.deepEqual(nulls.resources.map((r) => r._id), ["customers", "orders"]);
    assert.equal(nulls.meta.matchedCount, 2);
    const strict = many(await s.exec({ operation: "list", collection: "@schema", query: { text: '{"validation":"strict"}' } }));
    assert.deepEqual(strict.resources.map((r) => r._id), ["users"]);
  });

  test("refuses regex, which would backtrack in the Server's process; other operators still filter (D324)", async () => {
    const s = await registered();
    const error = failed(await s.exec({ operation: "list", collection: "@schema", query: { text: '{"_id":{"@regex":"^(a+)+$"}}' } }), "UNSUPPORTED");
    assert.equal((error.data as { unqueryCode?: string } | undefined)?.unqueryCode, "OPS_UNSUPPORTED_FAIL");
    const like = many(await s.exec({ operation: "list", collection: "@schema", query: { text: '{"_id":{"@like":"u%"}}' } }));
    assert.deepEqual(like.resources.map((r) => r._id), ["users"]);
  });

  test("sorts, paginates by offset and projects", async () => {
    const s = await registered();
    const page = many(await s.exec({ operation: "list", collection: "@schema", params: { sort: "-_id", limit: 2 } }));
    assert.deepEqual(page.resources.map((r) => r._id), ["users", "orders"]);
    assert.equal(page.meta.hasNext, true);
    const next = many(await s.exec({ operation: "list", collection: "@schema", params: { sort: "-_id", limit: 2, offset: 2 } }));
    assert.deepEqual(next.resources.map((r) => r._id), ["customers"]);
    assert.equal(next.meta.hasNext, false);
    const ids = many(await s.exec({ operation: "list", collection: "@schema", params: { fields: "_id" } }));
    assert.deepEqual(ids.resources, [{ _id: "customers" }, { _id: "orders" }, { _id: "users" }]);
  });

  test("lists the stored schema of a Collection that no longer exists (S62)", async () => {
    const s = setup();
    s.provider.testing.seed("@schema", [{ _id: "gone", validation: "lenient", schema: ID_ONLY, _meta: { version: 1 } }]);
    const ids = many(await s.exec({ operation: "list", collection: "@schema" })).resources.map((r) => r._id);
    assert.deepEqual(ids, ["gone", "orders", "users"]);
  });

  test("works with a separate system storage", async () => {
    const s = setup({ system: {} });
    one(await create(s, { _id: "orders", schema: ID_ONLY }));
    assert.equal(s.provider.testing.snapshot("@schema")?.length ?? 0, 0);
    assert.equal(s.system.testing.snapshot("@schema")?.length, 1);
    const resources = many(await s.exec({ operation: "list", collection: "@schema" })).resources;
    assert.deepEqual(resources.map((r) => [r._id, r.validation]), [["orders", "lenient"], ["users", undefined]]);
  });
});

describe("get on @schema (SCHEMA_NULL, D140)", () => {
  test("of a placeholder and of a stored schema", async () => {
    const s = setup();
    assert.deepEqual(one(await s.exec({ operation: "get", collection: "@schema", id: "orders" })).resource, { _id: "orders", schema: null });
    one(await create(s, { _id: "users", schema: ID_ONLY }));
    const { resource } = one(await s.exec({ operation: "get", collection: "@schema", id: "users" }));
    assert.deepEqual(resource, s.stored("users"));
    assert.equal(resource.validation, "lenient");
  });

  test("of a Collection that does not exist, or a name that is not a Slug, is NOT_FOUND", async () => {
    const s = setup();
    failed(await s.exec({ operation: "get", collection: "@schema", id: "ghost" }), "NOT_FOUND", "RES_MATCHING_REQUIRED");
    failed(await s.exec({ operation: "get", collection: "@schema", id: "not a slug" }), "NOT_FOUND", "RES_MATCHING_REQUIRED");
  });
});

describe("reads (D144)", () => {
  const S = { type: "object", properties: { _id: { type: "string" }, born: { estype: "date" } } };

  test("reads of a data Collection with a registered schema are annotated with its Collection and version", async () => {
    const s = setup({ seed: { orders: [{ _id: "o1" }] } });
    const before = one(await s.exec({ operation: "get", collection: "orders", id: "o1" }));
    assert.equal(before.meta.annotations, undefined);
    one(await create(s, { _id: "orders", schema: ID_ONLY }));
    const got = one(await s.exec({ operation: "get", collection: "orders", id: "o1" }));
    assert.deepEqual(got.meta.annotations, { schema: { collection: "orders", version: 1 } });
    const listed = many(await s.exec({ operation: "list", collection: "orders" }));
    assert.deepEqual(listed.meta.annotations, { schema: { collection: "orders", version: 1 } });
    const users = many(await s.exec({ operation: "list", collection: "users" }));
    assert.equal(users.meta.annotations, undefined);
  });

  test("listByView of a data Collection with a registered schema gets no schema annotation, list still does (D157)", async () => {
    const provider = createMemoryProvider({ collections: { orders: {}, users: {} } });
    provider.testing.seed("orders", [{ _id: "o1" }]);
    const fake: Extension = {
      name: "views",
      spec: "views",
      versions: ["0.3.0"],
      operations: [{ name: "listByView", resolve: async () => ({ filter: null, sort: [], projection: null }) }],
    };
    const server = createCrudServer({ provider, extensions: [schema(), fake, metadata()] });
    one(await server.execute({ operation: "create", collection: "@schema", resources: { _id: "orders", schema: ID_ONLY } }));
    const listed = many(await server.execute({ operation: "list", collection: "orders" }));
    assert.deepEqual(listed.meta.annotations, { schema: { collection: "orders", version: 1 } });
    const byView = many(await server.execute({ operation: "listByView", collection: "orders", view: "v" }));
    assert.deepEqual(byView.resources, [{ _id: "o1" }]);
    assert.equal(byView.meta.annotations, undefined);
  });

  test("the version is null when the stored schema has none", async () => {
    const s = setup({ seed: { orders: [{ _id: "o1" }] } });
    s.provider.testing.seed("@schema", [{ _id: "orders", validation: "lenient", schema: ID_ONLY, _meta: {} }]);
    assert.deepEqual(one(await s.exec({ operation: "get", collection: "orders", id: "o1" })).meta.annotations, { schema: { collection: "orders", version: null } });
  });

  test("compiled: true annotates the compiled schemas of the returned Resources (HTTP_SCHEMA_RAW)", async () => {
    const s = setup();
    one(await create(s, { _id: "orders", schema: S }));
    const got = one(await s.exec({ operation: "get", collection: "@schema", id: "orders", params: { compiled: true } }));
    assert.deepEqual(got.meta.annotations, { compiled: { orders: compile(S) } });
    const listed = many(await s.exec({ operation: "list", collection: "@schema", params: { compiled: true } }));
    assert.deepEqual(listed.meta.annotations, { compiled: { orders: compile(S) } });
    const plain = many(await s.exec({ operation: "list", collection: "@schema" }));
    assert.equal(plain.meta.annotations, undefined);
  });

  test("compiled: true on a placeholder is NOT_FOUND with target schema (SCHEMA_NOT_FOUND_TARGET)", async () => {
    const s = setup();
    const error = failed(await s.exec({ operation: "get", collection: "@schema", id: "orders", params: { compiled: true } }), "NOT_FOUND", "SCHEMA_NOT_FOUND_TARGET");
    assert.equal(error.target, "schema");
  });

  test("compiled accepts only true", async () => {
    const s = setup();
    failed(await s.exec({ operation: "get", collection: "@schema", id: "orders", params: { compiled: false } }), "INVALID_INPUT");
  });

  test("compiled on a data Collection is PARAM_IGNORED (D138); derive on one is INVALID_INPUT, also false (SCHEMA_DERIVE_COLLECTION, S63)", async () => {
    const s = setup({ seed: { orders: [{ _id: "o1" }] } });
    const read = one(await s.exec({ operation: "get", collection: "orders", id: "o1", params: { compiled: true } }));
    assert.deepEqual(warnings(read.meta), [{ code: "PARAM_IGNORED", parameter: "compiled" }]);
    for (const value of [true, false]) {
      failed(await s.exec({ operation: "create", collection: "orders", resources: { _id: "o2" }, params: { derive: value } }), "INVALID_INPUT", "SCHEMA_DERIVE_COLLECTION");
    }
    failed(await s.exec({ operation: "replaceByQuery", collection: "orders", query: { text: "{}" }, resource: { name: "x" }, params: { derive: true } }), "INVALID_INPUT", "SCHEMA_DERIVE_COLLECTION");
    assert.equal((await s.exec({ operation: "get", collection: "orders", id: "o2" })).ok, false);
  });
});
