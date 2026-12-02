// The pipeline of design 6.3, steps 1 to 8, and the error handling of design 6.9.
import { assert, harness } from "../../../../test-support/harness.ts";
import { CrudError } from "../../src/errors.ts";
import type { Extension } from "../../src/extensions.ts";
import { codes, failed, json, ok, okList, setup, sql } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

const seed = { items: [{ _id: "a", n: 1 }, { _id: "b", n: 2 }, { _id: "c", n: 3 }] };

describe("step 1: specification versions", () => {
  test("META_CRUD_RANGE_MATCH, META_CRUD_SPECS: selected versions in the Output", async () => {
    const { exec } = setup({ seed, server: { specs: { base: ["0.1.0", "0.2.0"] } } });
    assert.deepEqual(ok(await exec({ operation: "list", collection: "items" })).meta.specs, { base: "0.2.0" });
    assert.deepEqual(ok(await exec({ operation: "list", collection: "items", meta: { require: { base: "~0.1.0" } } })).meta.specs, { base: "0.1.0" });
  });
  test("META_CRUD_RANGE_MATCH: an unsatisfiable range fails with NEGOTIATION listing the versions; meta has defaults", async () => {
    const { exec } = setup({ seed });
    const r = failed(await exec({ operation: "list", collection: "items", meta: { require: { base: "^1.0.0" } } }), "NEGOTIATION", "META_CRUD_RANGE_MATCH");
    assert.deepEqual(r.error.data.supported, { base: ["0.2.0"] });
    assert.deepEqual(r.meta.specs, { base: "0.2.0" });
    assert.equal(r.meta.representation, "ecson");
    const missing = failed(await exec({ operation: "list", collection: "items", meta: { require: { async: "^0.1.0" } } }), "NEGOTIATION");
    assert.equal(missing.error.data.unsatisfied, "async");
  });
});

describe("step 2: representation and Search Query format", () => {
  test("META_RES_PREFERENCE, META_RES_TIE: negotiated Output representation", async () => {
    const { exec } = setup({ seed });
    const r = (accept: { value: string; q: number }[]) => exec({ operation: "list", collection: "items", meta: { accept } });
    assert.equal(ok(await r([{ value: "json", q: 1 }])).meta.representation, "json");
    assert.equal(ok(await r([{ value: "*", q: 1 }])).meta.representation, "ecson");
    failed(await r([{ value: "xml", q: 1 }]), "NEGOTIATION", "META_RES_PREFERENCE");
  });
  test("META_RES_FALLBACK: no declared format reads the Search Query as UnQuery JSON", async () => {
    const { exec } = setup({ seed });
    const r = okList(await exec({ operation: "list", collection: "items", query: { text: '{"n":{"@gt":1}}' } }));
    assert.deepEqual(r.resources.map((x) => x._id), ["b", "c"]);
  });
  test("SEARCH_QUERY_UNQUERY: UnQuery SQL", async () => {
    const { exec } = setup({ seed });
    const r = okList(await exec({ operation: "list", collection: "items", query: sql("n <= 2") }));
    assert.deepEqual(r.resources.map((x) => x._id), ["a", "b"]);
  });
  test("META_RES_PREFERENCE: an unsupported Search Query format fails with NEGOTIATION before authorization", async () => {
    let asked = false;
    const { exec } = setup({ seed, server: { authorize: () => ((asked = true), true) } });
    failed(await exec({ operation: "list", collection: "items", query: { format: "application/sql", text: "x" } }), "NEGOTIATION");
    assert.equal(asked, false);
  });
  test("SEARCH_QUERY_FORMATS: a native format declared by the provider is passed as text", async () => {
    const { exec } = setup({
      seed,
      memory: { queryFormats: ["application/x-ids"], nativeQuery: (_f, text) => ({ type: "condition", path: ["_id"], op: "in", operand: text.split(",") }) },
    });
    const r = okList(await exec({ operation: "list", collection: "items", query: { format: "application/x-ids", text: "a,c" } }));
    assert.deepEqual(r.resources.map((x) => x._id), ["a", "c"]);
  });
});

describe("step 3: authorization", () => {
  test("ACCESS_DENIED when authorize returns false; the request is passed", async () => {
    const { exec } = setup({ seed, server: { authorize: async (request) => request.operation !== "deleteById" } });
    ok(await exec({ operation: "get", collection: "items", id: "a" }));
    failed(await exec({ operation: "deleteById", collection: "items", id: "a" }), "ACCESS_DENIED");
  });
});

describe("step 4: Collection", () => {
  test("COLLECTION_NOT_FOUND: NOT_FOUND with target collection", async () => {
    const { exec } = setup({ seed });
    const r = failed(await exec({ operation: "list", collection: "nope" }), "NOT_FOUND", "COLLECTION_NOT_FOUND");
    assert.equal(r.error.target, "collection");
  });
  test("COLLECTION_SLUG: a name that is not a Slug is NOT_FOUND, also for system Collections the provider accepts", async () => {
    const { exec } = setup({ seed });
    for (const collection of ["@schema", "items/@views", "a b"]) {
      const r = failed(await exec({ operation: "list", collection }), "NOT_FOUND", "COLLECTION_SLUG");
      assert.equal(r.error.target, "collection");
    }
  });
  test("design 6.3 step 4: a reserved Collection claimed by an extension is routed to it (phase 2: UNSUPPORTED, D62)", async () => {
    const ext: Extension = { name: "schema", spec: "schema", versions: ["0.1.0"], reservedCollections: ["@schema"] };
    const { exec } = setup({ seed, server: { extensions: [ext] } });
    failed(await exec({ operation: "list", collection: "@schema" }), "UNSUPPORTED");
  });
  test("COLLECTION_CREATE_IMPLICIT: create on a missing Collection creates it when the provider can", async () => {
    const { exec, provider } = setup({ seed, memory: { implicitCollections: true } });
    okList(await exec({ operation: "create", collection: "fresh", resources: { _id: "x" } }));
    assert.deepEqual(provider.testing.snapshot("fresh"), [{ _id: "x" }]);
    failed(await exec({ operation: "list", collection: "other" }), "NOT_FOUND", "COLLECTION_NOT_FOUND");
  });
  test("COLLECTION_CREATE_IMPLICIT: a create that fails its checks creates no Collection (D51)", async () => {
    const { exec, provider } = setup({ seed, memory: { implicitCollections: true } });
    failed(await exec({ operation: "create", collection: "fresh", resources: { $bad: 1 } }), "INVALID_INPUT");
    failed(await exec({ operation: "create", collection: "fresh", resources: { a: 1 }, params: { custom: { x: 1 } }, meta: { strict: { strict: true } } }), "STRICT_WARNINGS");
    assert.equal(provider.testing.snapshot("fresh"), undefined);
  });
  test("COLLECTION_CREATE_IMPLICIT, D51: a create rolled back by a late Warning or a failing insert creates no Collection", async () => {
    const strict = { strict: true } as const;
    const late = setup({ seed, memory: { implicitCollections: true, nativeTypes: [], lateWarnings: true } });
    const r = failed(await late.exec({ operation: "create", collection: "fresh", resources: { _id: "x", d: new Date(0) }, meta: { strict } }), "STRICT_WARNINGS");
    assert.equal(r.meta.modifiedCount, 0);
    assert.equal(late.provider.testing.snapshot("fresh"), undefined);
    const after = failed(await late.exec({ operation: "get", collection: "fresh", id: "x" }), "NOT_FOUND", "COLLECTION_NOT_FOUND");
    assert.equal(after.error.target, "collection");
    const failing = setup({ seed, memory: { implicitCollections: true, failWrites: () => new CrudError("UNSUPPORTED", "no") } });
    failed(await failing.exec({ operation: "create", collection: "fresh", resources: [{ _id: "x" }, { _id: "y" }] }), "UNSUPPORTED");
    assert.equal(failing.provider.testing.snapshot("fresh"), undefined);
  });
  test("COLLECTION_CREATE_IMPLICIT, D51: without a transaction, a create that writes nothing removes the Collection again", async () => {
    const memory = { implicitCollections: true, transactions: false, failWrites: () => new CrudError("UNSUPPORTED", "no") };
    const single = setup({ seed, memory });
    failed(await single.exec({ operation: "create", collection: "fresh", resources: { _id: "x" } }), "UNSUPPORTED");
    assert.equal(single.provider.testing.snapshot("fresh"), undefined);
    // partial: every Resource failed, the operation succeeds with nothing written and no Collection
    const partial = setup({ seed, memory });
    const r = okList(await partial.exec({ operation: "create", collection: "fresh", resources: [{ _id: "x" }, { _id: "y" }] }));
    assert.deepEqual(r.resources, []);
    assert.equal(partial.provider.testing.snapshot("fresh"), undefined);
    failed(await partial.exec({ operation: "list", collection: "fresh" }), "NOT_FOUND", "COLLECTION_NOT_FOUND");
    // a create that writes keeps it
    const fine = setup({ seed, memory: { implicitCollections: true, transactions: false } });
    okList(await fine.exec({ operation: "create", collection: "fresh", resources: { _id: "x" } }));
    assert.deepEqual(fine.provider.testing.snapshot("fresh"), [{ _id: "x" }]);
  });
  test("COLLECTION_CREATE_IMPLICIT: without the capability, create fails with NOT_FOUND target collection", async () => {
    const { exec } = setup({ seed });
    const r = failed(await exec({ operation: "create", collection: "fresh", resources: { a: 1 } }), "NOT_FOUND", "COLLECTION_NOT_FOUND");
    assert.equal(r.error.target, "collection");
  });
});

describe("step 5: operation", () => {
  test("an unknown operation is UNSUPPORTED", async () => {
    const { exec } = setup({ seed });
    failed(await exec({ operation: "listByView" as never, collection: "items" }), "UNSUPPORTED");
  });
});

describe("step 6: Parameters", () => {
  test("PARAM_CUSTOM_UNKNOWN: unknown Parameters are ignored with PARAM_IGNORED", async () => {
    const { exec } = setup({ seed });
    const r = ok(await exec({ operation: "get", collection: "items", id: "a", params: { sort: "n", expectMatch: 1, custom: { trace: true } } }));
    assert.deepEqual(codes(r.meta.warnings), ["PARAM_IGNORED:sort", "PARAM_IGNORED:expectMatch", "PARAM_IGNORED:trace"]);
  });
  test("PARAM_CUSTOM: Custom Parameters listed in customParams are recognized", async () => {
    const { exec } = setup({ seed, server: { customParams: ["trace"] } });
    const r = ok(await exec({ operation: "get", collection: "items", id: "a", params: { custom: { trace: true, other: 1 } } }));
    assert.deepEqual(codes(r.meta.warnings), ["PARAM_IGNORED:other"]);
  });
  test("PARAM_CUSTOM_UNKNOWN: strict preference fails the operation with STRICT_WARNINGS and the Warnings in data", async () => {
    const { exec } = setup({ seed });
    const r = failed(await exec({ operation: "get", collection: "items", id: "a", params: { custom: { x: 1 } }, meta: { strict: { strict: true } } }), "STRICT_WARNINGS");
    assert.deepEqual(codes(r.error.data.warnings as never), ["PARAM_IGNORED:x"]);
    assert.deepEqual(r.meta.warnings, []);
  });
  test("META_WARN_PREFERENCE_EXCEPT: allowed codes remain Warnings", async () => {
    const { exec } = setup({ seed });
    const r = ok(await exec({ operation: "get", collection: "items", id: "a", params: { custom: { x: 1 } }, meta: { strict: { strict: true, allow: ["PARAM_IGNORED"] } } }));
    assert.deepEqual(codes(r.meta.warnings), ["PARAM_IGNORED:x"]);
  });
  test("D59: fields on a delete is ignored with PARAM_IGNORED", async () => {
    const { exec } = setup({ seed });
    const r = ok(await exec({ operation: "deleteById", collection: "items", id: "a", params: { fields: "n" } }));
    assert.deepEqual(codes(r.meta.warnings), ["PARAM_IGNORED:fields"]);
  });
  test("FIELD_LIST_PATHS, FIELD_LIST_NO_INDEX: malformed field lists are INVALID_INPUT", async () => {
    const { exec } = setup({ seed });
    failed(await exec({ operation: "get", collection: "items", id: "a", params: { fields: "a,,b" } }), "INVALID_INPUT", "FIELD_LIST_PATHS");
    failed(await exec({ operation: "list", collection: "items", params: { fields: "tags[0]" } }), "INVALID_INPUT", "FIELD_LIST_NO_INDEX");
    failed(await exec({ operation: "get", collection: "items", id: "a", params: { fields: ["name", "tags[0]"] } }), "INVALID_INPUT", "FIELD_LIST_NO_INDEX");
  });
  test("FIELD_LIST_NO_INDEX, SORTING_ARRAY_PATH: the Sorting Parameter accepts indexes", async () => {
    const { exec } = setup({ seed });
    okList(await exec({ operation: "list", collection: "items", params: { sort: "tags[0]" } }));
  });
  test("SORTING_NULLS: a sorted list fails with UNSUPPORTED when the provider cannot order nulls lowest or sort by Fields", async () => {
    for (const memory of [{ sortNullsLowest: false }, { sortFields: false }]) {
      const { exec } = setup({ seed, memory });
      failed(await exec({ operation: "list", collection: "items", params: { sort: "n" } }), "UNSUPPORTED", "SORTING_NULLS");
      okList(await exec({ operation: "list", collection: "items" })); // default sorting by ID still works
    }
  });
  test("PAGINATION_EXCLUSIVE: INVALID_INPUT", async () => {
    const { exec } = setup({ seed });
    failed(await exec({ operation: "list", collection: "items", params: { page: 1, offset: 0, limit: 1 } }), "INVALID_INPUT", "PAGINATION_EXCLUSIVE");
  });
  test("PAGINATION_LIMIT_MAX: the smaller maxLimit of server and provider wins, with LIMIT_REDUCED", async () => {
    const a = setup({ seed, server: { limits: { maxLimit: 2 } }, memory: { maxLimit: 5 } });
    const r = okList(await a.exec({ operation: "list", collection: "items", params: { limit: 10 } }));
    assert.equal(r.resources.length, 2);
    assert.deepEqual(codes(r.meta.warnings), ["LIMIT_REDUCED:limit"]);
    const b = setup({ seed, server: { limits: { maxLimit: 5 } }, memory: { maxLimit: 1 } });
    assert.equal(okList(await b.exec({ operation: "list", collection: "items", params: { limit: 3 } })).resources.length, 1);
  });
  test("PAGINATION_LIMIT_MAX: the server default limit comes before the provider's", async () => {
    const { exec } = setup({ seed, server: { limits: { defaultLimit: 1 } }, memory: { defaultLimit: 2 } });
    assert.equal(okList(await exec({ operation: "list", collection: "items" })).resources.length, 1);
    const p = setup({ seed, memory: { defaultLimit: 2 } });
    assert.equal(okList(await p.exec({ operation: "list", collection: "items" })).resources.length, 2);
  });
  test("strict: LIMIT_REDUCED fails a list", async () => {
    const { exec } = setup({ seed, server: { limits: { maxLimit: 1 } } });
    failed(await exec({ operation: "list", collection: "items", params: { limit: 5 }, meta: { strict: { strict: true } } }), "STRICT_WARNINGS");
  });
  test("PAGINATION_OFFSET, PAGINATION_CURSOR: unsupported pagination is UNSUPPORTED", async () => {
    const { exec } = setup({ seed, memory: { cursor: false } });
    failed(await exec({ operation: "list", collection: "items", params: { cursor: "abc" } }), "UNSUPPORTED", "PAGINATION_CURSOR");
    const o = setup({ seed, memory: { offset: false } });
    failed(await o.exec({ operation: "list", collection: "items", params: { offset: 1 } }), "UNSUPPORTED", "PAGINATION_OFFSET");
  });
  test("PARAM_EXPECT_MATCH, PARAM_DENY_UPSERT: malformed values are INVALID_INPUT", async () => {
    const { exec } = setup({ seed });
    failed(await exec({ operation: "deleteByQuery", collection: "items", query: sql("n > 0"), params: { expectMatch: -1 } }), "INVALID_INPUT", "PARAM_EXPECT_MATCH");
    failed(await exec({ operation: "replaceById", collection: "items", id: "a", resource: {}, params: { denyUpsert: "yes" as never } }), "INVALID_INPUT", "PARAM_DENY_UPSERT");
  });
});

describe("step 7: Subject", () => {
  test("ID_INVALID: an invalid Resource ID is INVALID_INPUT; a valid one that is not a Slug is looked up", async () => {
    const { exec } = setup({ seed });
    failed(await exec({ operation: "get", collection: "items", id: "a b" }), "NOT_FOUND", "RES_MATCHING_REQUIRED"); // ID_STRING
    failed(await exec({ operation: "get", collection: "items", id: "" }), "INVALID_INPUT", "ID_INVALID");
    failed(await exec({ operation: "get", collection: "items", id: "a\u007f" }), "INVALID_INPUT", "ID_INVALID");
    failed(await exec({ operation: "get", collection: "items", id: 1 as never }), "INVALID_INPUT", "ID_INVALID");
    failed(await exec({ operation: "get", collection: "items" }), "INVALID_INPUT", "SUB_ID");
  });
  test("ID_COMP_KEY_URLENCODED: a composite ID must be the key pairs in order", async () => {
    const key = { kind: "composite" as const, paths: [["country"], ["city"]] };
    const s = setup({ seed: {} });
    s.provider.testing.seed("cities", [{ country: "BR", city: "SP", pop: 12 }], { key });
    failed(await s.exec({ operation: "get", collection: "cities", id: "city=SP&country=BR" }), "INVALID_INPUT", "ID_COMP_KEY_URLENCODED");
    assert.deepEqual(ok(await s.exec({ operation: "get", collection: "cities", id: "country=BR&city=SP" })).resources, { country: "BR", city: "SP", pop: 12 });
    assert.deepEqual(ok(await s.exec({ operation: "get", collection: "cities", id: "%22country%22=BR&city=SP" })).resources, { country: "BR", city: "SP", pop: 12 });
  });
  test("SUB_RESOURCES_CREATE, SUB_RESOURCE_REPLACE: Resources are objects", async () => {
    const { exec } = setup({ seed });
    failed(await exec({ operation: "create", collection: "items", resources: [1 as never] }), "INVALID_INPUT", "SUB_RESOURCES_CREATE");
    failed(await exec({ operation: "create", collection: "items", resources: [[] as never] }), "INVALID_INPUT", "SUB_RESOURCES_CREATE");
    failed(await exec({ operation: "replaceById", collection: "items", id: "a" }), "INVALID_INPUT", "SUB_RESOURCE_REPLACE");
    failed(await exec({ operation: "replaceByQuery", collection: "items", query: sql("n > 0"), resource: "x" as never }), "INVALID_INPUT", "SUB_RESOURCE_REPLACE");
  });
  test("FIELDS_NAMES, FIELDS_NO_PREFIXES: invalid Field names at any depth fail before anything is written", async () => {
    const { exec, snapshot } = setup({ seed });
    failed(await exec({ operation: "create", collection: "items", resources: [{ ok: 1 }, { a: { "": 1 } }] }), "INVALID_INPUT", "FIELDS_NAMES");
    failed(await exec({ operation: "create", collection: "items", resources: { a: [{ "@op": 1 }] } }), "INVALID_INPUT", "FIELDS_NO_PREFIXES");
    failed(await exec({ operation: "replaceById", collection: "items", id: "a", resource: { $x: 1 } }), "INVALID_INPUT", "FIELDS_NO_PREFIXES");
    assert.equal(snapshot().length, 3);
  });
  test("FIELDS_RESERVED_UNSUPPORTED: _meta dropped with FIELD_IGNORED", async () => {
    const { exec, snapshot } = setup({ seed });
    const r = okList(await exec({ operation: "create", collection: "items", resources: { _id: "m", _meta: { version: 9 }, x: 1 } }));
    assert.deepEqual(r.resources, [{ _id: "m", x: 1 }]);
    assert.deepEqual(codes(r.meta.warnings), ["FIELD_IGNORED:_meta"]);
    assert.deepEqual(snapshot().find((d) => d._id === "m"), { _id: "m", x: 1 });
  });
  test("FIELDS_RESERVED_UNSUPPORTED: kept when an enabled extension handles the reserved Field", async () => {
    const ext: Extension = { name: "metadata", spec: "metadata", versions: ["0.1.0"], reservedFields: ["_meta"] };
    const { exec } = setup({ seed, server: { extensions: [ext] } });
    const r = okList(await exec({ operation: "create", collection: "items", resources: { _id: "m", _meta: { v: 1 } } }));
    assert.deepEqual(r.resources, [{ _id: "m", _meta: { v: 1 } }]);
    assert.deepEqual(r.meta.warnings, []);
  });
  test("SUB_JSON_PATCH, SUB_MERGE_PATCH: malformed patches fail with INVALID_PATCH before any read", async () => {
    const { exec } = setup({ seed });
    failed(await exec({ operation: "patchById", collection: "items", id: "zzz", patch: { type: "json-patch", ops: [{ op: "nope", path: "/a" }] } }), "INVALID_PATCH", "SUB_JSON_PATCH");
    failed(await exec({ operation: "patchById", collection: "items", id: "zzz", patch: { type: "merge-patch", doc: [1] } }), "INVALID_PATCH", "SUB_MERGE_PATCH");
    failed(await exec({ operation: "patchById", collection: "items", id: "zzz" }), "INVALID_PATCH", "SUB_JSON_PATCH");
    failed(await exec({ operation: "patchByQuery", collection: "items", query: sql("n > 0"), patch: { type: "xml" } as never }), "INVALID_PATCH");
  });
});

describe("step 8: Search Query", () => {
  test("SUB_SEARCH_QUERY_WRITE: ByQuery operations need a Search Query", async () => {
    const { exec } = setup({ seed });
    for (const operation of ["patchByQuery", "replaceByQuery", "deleteByQuery"] as const) {
      failed(
        await exec({ operation, collection: "items", patch: { type: "merge-patch", doc: {} }, resource: {} }),
        "INVALID_INPUT",
        "SUB_SEARCH_QUERY_WRITE",
      );
    }
  });
  test("SUB_EMPTY: a list without Search Query matches every Resource", async () => {
    const { exec } = setup({ seed });
    assert.equal(okList(await exec({ operation: "list", collection: "items", query: null })).resources.length, 3);
  });
  test("SUB_SEARCH_QUERY: an invalid Search Query is INVALID_INPUT with the UnQuery code", async () => {
    const { exec } = setup({ seed });
    const r = failed(await exec({ operation: "list", collection: "items", query: sql("n >") }), "INVALID_INPUT", "SUB_SEARCH_QUERY");
    assert.equal(typeof r.error.data.unqueryCode, "string");
  });
  test("UnQuery OPS_UNSUPPORTED_FAIL: operators outside the provider's declaration are UNSUPPORTED", async () => {
    const { exec } = setup({ seed, memory: { operators: ["eq"] } });
    const r = failed(await exec({ operation: "list", collection: "items", query: json('{"n":{"@gt":1}}') }), "UNSUPPORTED");
    assert.equal(r.error.data.unqueryCode, "OPS_UNSUPPORTED_FAIL");
  });
  test("limits.query: UnQuery resource limits apply", async () => {
    const { exec } = setup({ seed, server: { limits: { query: { maxConditions: 1 } } } });
    failed(await exec({ operation: "list", collection: "items", query: sql("n > 1 AND n < 3") }), "INVALID_INPUT");
  });
});

describe("design 6.9: errors and Result metadata", () => {
  test("META_CORRELATION_ID: echoed, or a new UUIDv7", async () => {
    const { exec } = setup({ seed });
    assert.equal(ok(await exec({ operation: "list", collection: "items", meta: { correlationId: "abc" } })).meta.correlationId, "abc");
    const generated = ok(await exec({ operation: "list", collection: "items" })).meta.correlationId;
    assert.match(generated, /^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    assert.equal(failed(await exec({ operation: "get", collection: "nope", id: "x", meta: { correlationId: "c1" } }), "NOT_FOUND").meta.correlationId, "c1");
  });
  test("a thrown non-CrudError becomes INTERNAL with a generic detail; the original goes to onError", async () => {
    const s = setup({ seed });
    const boom = new Error("database password is hunter2");
    s.provider.execute = async () => {
      throw boom;
    };
    const r = failed(await s.exec({ operation: "list", collection: "items" }), "INTERNAL");
    assert.doesNotMatch(r.error.message, /hunter2/);
    assert.deepEqual(s.errors, [boom]);
  });
  test("a provider CrudError keeps its code; an unknown non-namespaced code becomes INTERNAL", async () => {
    const s = setup({ seed });
    s.provider.execute = async () => {
      throw new CrudError("acme.QUOTA_EXCEEDED", "quota");
    };
    failed(await s.exec({ operation: "list", collection: "items" }), "acme.QUOTA_EXCEEDED");
    s.provider.execute = async () => {
      throw new CrudError("WHATEVER", "x");
    };
    failed(await s.exec({ operation: "list", collection: "items" }), "INTERNAL");
  });
  test("design 6.9: a throwing or rejecting onError never makes execute throw", async () => {
    for (const onError of [() => { throw new Error("onError bug"); }, () => Promise.reject(new Error("async onError bug"))]) {
      const s = setup({ seed, server: { onError: onError as (e: unknown) => void } });
      s.provider.execute = async () => {
        throw new Error("boom");
      };
      failed(await s.exec({ operation: "list", collection: "items" }), "INTERNAL");
      const w = setup({ seed: { items: [] }, memory: { transactions: false }, server: { onError: onError as (e: unknown) => void } });
      const execute = w.provider.execute.bind(w.provider);
      w.provider.execute = async (p, c) => {
        if (p.request.kind === "insert" && p.request.resources[0]?._id === "x1") throw new Error("boom");
        return execute(p, c);
      };
      const r = okList(await w.exec({ operation: "create", collection: "items", resources: [{ _id: "x1" }, { _id: "x2" }] }));
      assert.deepEqual(r.meta.warnings.map((x) => [x.code, x.error]), [["WRITE_FAILED", "INTERNAL"]]);
    }
  });
  test("a throwing authorize hook is INTERNAL", async () => {
    const { exec, errors } = setup({ seed, server: { authorize: () => { throw new TypeError("bug"); } } });
    failed(await exec({ operation: "list", collection: "items" }), "INTERNAL");
    assert.equal(errors.length, 1);
  });
  test("META_MODIFIED_COUNT, WRITE_MODIFIED_COUNT: every write result carries modifiedCount, also on failure", async () => {
    const { exec } = setup({ seed });
    assert.equal(failed(await exec({ operation: "patchById", collection: "items", id: "zz", patch: { type: "merge-patch", doc: {} } }), "NOT_FOUND").meta.modifiedCount, 0);
    assert.equal(failed(await exec({ operation: "create", collection: "items", resources: { $x: 1 } }), "INVALID_INPUT").meta.modifiedCount, 0);
    assert.equal(failed(await exec({ operation: "get", collection: "items", id: "zz" }), "NOT_FOUND").meta.modifiedCount, undefined);
  });
});
