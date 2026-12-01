// What the Protocol adapters and the provider conformance kit need from the engine (phase 3): query models and
// `and` (D87), Protocol Warnings and codes (D85), the Server description and the written Resource IDs (D86).
import { and, condition, parseJsonFilter } from "@unquery/core";
import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError } from "../src/errors.ts";
import type { Extension } from "../src/extensions.ts";
import type { OperationRequest } from "../src/operation.ts";
import type { Provider, TestHarness } from "../src/provider.ts";
import { createCrudServer } from "../src/server.ts";
import { codes, counterRandom, failed, ids, NOW, ok, okList, setup, sql, UQ_JSON, UQ_SQL } from "./engine/helpers.ts";
import { createMemoryProvider } from "../../memory/src/index.ts";

const { describe, test } = harness(import.meta.url);

const seed = { items: [{ _id: "a", n: 1 }, { _id: "b", n: 2 }, { _id: "c", n: 3 }] };
const strict = { strict: true } as const;

/** Counts the provider calls, to check that nothing was read or written. */
function spied(provider: Provider): { provider: Provider; calls: string[] } {
  const calls: string[] = [];
  const wrapped: Provider = {
    name: provider.name,
    capabilities: () => provider.capabilities(),
    collection: (slug, ctx) => (calls.push(`collection:${slug}`), provider.collection(slug, ctx)),
    prepare: (request, ctx) => provider.prepare(request, ctx),
    execute: (prepared, ctx) => (calls.push(`execute:${prepared.request.kind}`), provider.execute(prepared, ctx)),
  };
  return { provider: wrapped, calls };
}

describe("D87: Search Query models and `and`", () => {
  test("SUB_SEARCH_QUERY: a { filter } model matches like the same UnQuery JSON text", async () => {
    const { exec } = setup({ seed });
    const text = okList(await exec({ operation: "list", collection: "items", query: { text: '{"n":{"@gt":1}}' } }));
    const model = okList(await exec({ operation: "list", collection: "items", query: { filter: parseJsonFilter('{"n":{"@gt":1}}') } }));
    assert.deepEqual(ids(model.resources), ids(text.resources));
    assert.deepEqual(ids(model.resources), ["b", "c"]);
  });
  test("SUB_SEARCH_QUERY_WRITE: a { filter } model on a write by query", async () => {
    const { exec, snapshot } = setup({ seed });
    ok(await exec({ operation: "deleteByQuery", collection: "items", query: { filter: condition(["n"], "lte", 2) } }));
    assert.deepEqual(ids(snapshot()), ["c"]);
  });
  test("D26: limits and the provider's operators still apply to a { filter } model", async () => {
    const limited = setup({ seed, server: { limits: { query: { maxConditions: 1 } } } });
    const two = and([condition(["n"], "gt", 1), condition(["n"], "lt", 3)]);
    failed(await limited.exec({ operation: "list", collection: "items", query: { filter: two } }), "INVALID_INPUT", "SUB_SEARCH_QUERY");
    const eqOnly = setup({ seed, memory: { operators: ["eq"] } });
    failed(await eqOnly.exec({ operation: "list", collection: "items", query: { filter: condition(["n"], "gt", 1) } }), "UNSUPPORTED");
  });
  test("HTTP_QUERY_METHOD: `and` is combined with the parsed text with `and` (UnQuery JSON and SQL)", async () => {
    const { exec } = setup({ seed });
    const extra = condition(["_id"], "ne", "c");
    const json = okList(await exec({ operation: "list", collection: "items", query: { format: UQ_JSON, text: '{"n":{"@gt":1}}', and: extra } }));
    assert.deepEqual(ids(json.resources), ["b"]);
    const viaSql = okList(await exec({ operation: "list", collection: "items", query: { format: UQ_SQL, text: "n >= 1", and: extra } }));
    assert.deepEqual(ids(viaSql.resources), ["a", "b"]);
    const noFormat = okList(await exec({ operation: "list", collection: "items", query: { text: "{}", and: extra } }));
    assert.deepEqual(ids(noFormat.resources), ["a", "b"]);
  });
  test("HTTP_QUERY_METHOD: the combined Search Query is checked as a whole (limits, operators)", async () => {
    const limited = setup({ seed, server: { limits: { query: { maxConditions: 1 } } } });
    const r = await limited.exec({ operation: "list", collection: "items", query: { text: '{"n":1}', and: condition(["_id"], "eq", "a") } });
    failed(r, "INVALID_INPUT", "SUB_SEARCH_QUERY");
    const eqOnly = setup({ seed, memory: { operators: ["eq"] } });
    failed(await eqOnly.exec({ operation: "list", collection: "items", query: { text: '{"n":1}', and: condition(["n"], "gt", 0) } }), "UNSUPPORTED");
  });
  test("SEARCH_QUERY_FORMATS: a native format with `and` fails with UNSUPPORTED (principle 5)", async () => {
    const { exec } = setup({
      seed,
      memory: { queryFormats: ["application/x-ids"], nativeQuery: (_f, text) => ({ type: "condition", path: ["_id"], op: "in", operand: text.split(",") }) },
    });
    const query = { format: "application/x-ids", text: "a,c", and: condition(["n"], "gt", 1) };
    failed(await exec({ operation: "list", collection: "items", query }), "UNSUPPORTED", "SEARCH_QUERY_FORMATS");
    okList(await exec({ operation: "list", collection: "items", query: { format: "application/x-ids", text: "a,c" } }));
  });
});

describe("D85: Protocol Warnings of the request", () => {
  const warning = { code: "PARAM_IGNORED", parameter: "@x", message: "m" };

  test("HTTP_UNKNOWN_CONTROL: the adapter's Warnings come first in meta.warnings", async () => {
    const { exec } = setup({ seed });
    const r = ok(await exec({ operation: "list", collection: "items", params: { custom: { y: 1 } }, warnings: [warning] }));
    assert.deepEqual(codes(r.meta.warnings), ["PARAM_IGNORED:@x", "PARAM_IGNORED:y"]);
    assert.deepEqual(r.meta.warnings[0], warning);
  });
  test("they are reported on failures too", async () => {
    const { exec } = setup({ seed });
    const r = failed(await exec({ operation: "get", collection: "items", id: "zz", warnings: [warning] }), "NOT_FOUND");
    assert.deepEqual(codes(r.meta.warnings), ["PARAM_IGNORED:@x"]);
  });
  test("META_WARN_PREFERENCE: under strict they fail with STRICT_WARNINGS before any provider call", async () => {
    const memory = createMemoryProvider({});
    memory.testing.seed("items", seed.items);
    const { provider, calls } = spied(memory);
    const server = createCrudServer({ provider, clock: () => NOW, random: counterRandom() });
    const r = failed(
      await server.execute({ operation: "create", collection: "items", resources: { _id: "d" }, warnings: [warning], meta: { strict } }),
      "STRICT_WARNINGS",
      "META_WARN_PREFERENCE",
    );
    assert.deepEqual(r.error.data.warnings, [warning]);
    assert.deepEqual(r.meta.warnings, []);
    assert.equal(r.meta.modifiedCount, 0);
    assert.deepEqual(calls, []);
    assert.deepEqual(ids(memory.testing.snapshot("items") ?? []), ["a", "b", "c"]);
  });
  test("META_WARN_PREFERENCE_EXCEPT: an allowed code goes on", async () => {
    const { exec } = setup({ seed });
    const r = okList(await exec({ operation: "create", collection: "items", resources: { _id: "d" }, warnings: [warning], meta: { strict: { strict: true, allow: ["PARAM_IGNORED"] } } }));
    assert.deepEqual(ids(r.resources), ["d"]);
    assert.deepEqual(codes(r.meta.warnings), ["PARAM_IGNORED:@x"]);
  });
  test("D19: an unregistered code without namespace is a programming error of the adapter: INTERNAL", async () => {
    const { exec, errors } = setup({ seed });
    const r = failed(await exec({ operation: "list", collection: "items", warnings: [{ code: "CONDITION_IGNORED", parameter: "utm", message: "m" }] }), "INTERNAL");
    assert.equal(r.error.rule, undefined);
    assert.equal(errors.length, 1);
    failed(await exec({ operation: "list", collection: "items", warnings: [{ code: "PARAM_IGNORED", message: "no parameter" }] }), "INTERNAL");
    ok(await exec({ operation: "list", collection: "items", warnings: [{ code: "acme.NOTE", message: "m" }] })); // WARN_CUSTOM_CODES
  });
});

describe("D85: registerProtocol", () => {
  const condition_ = { code: "CONDITION_IGNORED", parameter: "utm_source", message: "m" };

  test("HTTP_CONDITIONS_BY_ID, WARN_EXTENSION_CODES: a registered Protocol code is accepted in the request's Warnings", async () => {
    const { server } = setup({ seed });
    failed(await server.execute({ operation: "get", collection: "items", id: "a", warnings: [condition_] }), "INTERNAL");
    server.registerProtocol({ name: "http", warningCodes: ["CONDITION_IGNORED"] });
    const r = ok(await server.execute({ operation: "get", collection: "items", id: "a", warnings: [condition_] }));
    assert.deepEqual(codes(r.meta.warnings), ["CONDITION_IGNORED:utm_source"]);
    failed(await server.execute({ operation: "get", collection: "items", id: "a", warnings: [condition_], meta: { strict } }), "STRICT_WARNINGS");
  });
  test("ERROR_EXTENSION_CODES: a registered Protocol error code passes through", async () => {
    const memory = { failWrites: () => new CrudError("TOO_LARGE", "too large", { rule: "HTTP_X" }) };
    const { server } = setup({ seed, memory });
    failed(await server.execute({ operation: "create", collection: "items", resources: { _id: "z" } }), "INTERNAL");
    server.registerProtocol({ name: "http", errorCodes: ["TOO_LARGE"] });
    failed(await server.execute({ operation: "create", collection: "items", resources: { _id: "z" } }), "TOO_LARGE");
  });
  test("WARN_EXTENSION_CODES: a Base code cannot be registered", () => {
    const { server } = setup({ seed });
    assert.throws(() => server.registerProtocol({ name: "http", warningCodes: ["PARAM_IGNORED"] }), /Base code/);
    assert.throws(() => server.registerProtocol({ name: "http", errorCodes: ["NOT_FOUND"] }), /Base code/);
  });
  test("registering the same Protocol twice is a no-op", async () => {
    const { server } = setup({ seed });
    server.registerProtocol({ name: "http", warningCodes: ["CONDITION_IGNORED"] });
    server.registerProtocol({ name: "http", warningCodes: ["CONDITION_IGNORED"] });
    ok(await server.execute({ operation: "get", collection: "items", id: "a", warnings: [condition_] }));
  });
  test("D20: a code owned by another Protocol or by an extension cannot be registered; a failed call registers nothing", async () => {
    const extension: Extension = { name: "acme", spec: "acme", versions: ["0.1.0"], warningCodes: ["ACME_NOTE"] };
    const { server } = setup({ seed, server: { extensions: [extension] } });
    server.registerProtocol({ name: "http", warningCodes: ["CONDITION_IGNORED"] });
    assert.throws(() => server.registerProtocol({ name: "mcp", warningCodes: ["CONDITION_IGNORED"] }), /already registered/);
    assert.throws(() => server.registerProtocol({ name: "mcp", warningCodes: ["MCP_NOTE", "ACME_NOTE"] }), /already registered/);
    failed(await server.execute({ operation: "get", collection: "items", id: "a", warnings: [{ code: "MCP_NOTE", message: "m" }] }), "INTERNAL");
    assert.throws(() => server.registerProtocol({ name: "", warningCodes: [] }), /name/);
    assert.throws(() => server.registerProtocol({ name: "x", warningCodes: ["lower"] }), /invalid/);
  });
});

describe("ServerDescription for adapters", () => {
  test("customParams, queryFormats (UnQuery JSON, UnQuery SQL, then the provider's) and representations", () => {
    const { server } = setup({
      seed,
      memory: { queryFormats: ["application/x-ids"], nativeQuery: () => null },
      server: { customParams: ["tenant"], representations: ["json"] },
    });
    assert.deepEqual(server.description.customParams, ["tenant"]);
    assert.deepEqual(server.description.queryFormats, [UQ_JSON, UQ_SQL, "application/x-ids"]);
    assert.deepEqual(server.description.representations, ["json"]);
    const plain = setup({ seed }).server.description;
    assert.deepEqual(plain.customParams, []);
    assert.deepEqual(plain.queryFormats, [UQ_JSON, UQ_SQL]);
    assert.deepEqual(plain.representations, ["ecson", "json"]);
    assert.ok(Object.isFrozen(plain.queryFormats));
  });
  test("REPR_NATIVE_STORAGE: TestHarness.inspectNative is optional", () => {
    const harnessWith: TestHarness = {
      seed: () => {},
      snapshot: () => undefined,
      inspectNative: (_collection, _id, _path) => ({ ecsonTag: "$date", nativeType: "Date" }),
    };
    const harnessWithout: TestHarness = { seed: () => {}, snapshot: () => undefined };
    assert.equal(typeof harnessWith.inspectNative, "function");
    assert.equal(harnessWithout.inspectNative, undefined);
  });
});

describe("D86: meta.ids, the Resource IDs written", () => {
  const both = ["representation", "minimal"] as const;
  const run = async (request: OperationRequest, opts: Parameters<typeof setup>[0] = { seed }) => {
    const out: (string[] | undefined)[] = [];
    for (const returnPreference of both) {
      const { exec } = setup(opts);
      const r = ok(await exec({ ...request, meta: { ...request.meta, returnPreference } }));
      out.push(r.meta.ids);
    }
    assert.deepEqual(out[0], out[1], "the same IDs with return=minimal");
    return out[0];
  };

  test("HTTP_LOCATION: create of one Resource, generated ID", async () => {
    const { exec } = setup({ seed });
    const r = okList(await exec({ operation: "create", collection: "items", resources: { n: 9 } }));
    assert.deepEqual(r.meta.ids, [r.resources[0]?._id]);
    assert.deepEqual(await run({ operation: "create", collection: "items", resources: { _id: "d" } }), ["d"]);
  });
  test("create of several Resources, in Subject order; provider-generated IDs", async () => {
    assert.deepEqual(await run({ operation: "create", collection: "items", resources: [{ _id: "e" }, { _id: "d" }] }), ["e", "d"]);
    assert.deepEqual(await run({ operation: "create", collection: "items", resources: [{ n: 1 }, { n: 2 }] }, { seed: { items: [] }, memory: { generator: "provider" } }), ["1", "2"]);
    assert.deepEqual(await run({ operation: "create", collection: "items", resources: [] }), []);
  });
  test("WRITE_PARTIAL: only the Resources written", async () => {
    const memory = { transactions: false, failWrites: (_r: unknown, res: { _id?: unknown }) => (res._id === "e" ? new CrudError("CONFLICT", "x", { rule: "RES_CONFLICT" }) : undefined) };
    const ids_ = await run({ operation: "create", collection: "items", resources: [{ _id: "d" }, { _id: "e" }, { _id: "f" }] }, { seed, memory });
    assert.deepEqual(ids_, ["d", "f"]);
  });
  test("composite keys in canonical text", async () => {
    const opts = { seed: {}, memory: { collections: { cities: { key: { kind: "composite" as const, paths: [["country"], ["city"]] } } } } };
    const created = await run({ operation: "create", collection: "cities", resources: { country: "BR", city: "SP" } }, opts);
    assert.equal(created?.length, 1);
    const s = setup(opts);
    ok(await s.exec({ operation: "create", collection: "cities", resources: { country: "BR", city: "SP" } }));
    const patched = ok(await s.exec({ operation: "patchById", collection: "cities", id: `"country"=BR&city=SP`, patch: { type: "merge-patch", doc: { n: 1 } } }));
    assert.deepEqual(patched.meta.ids, created);
  });
  test("HTTP_CLONE: clone, with a generated or given ID", async () => {
    const { exec } = setup({ seed });
    const r = okList(await exec({ operation: "clone", collection: "items", id: "a" }));
    assert.deepEqual(r.meta.ids, [r.resources[0]?._id]);
    assert.notEqual(r.meta.ids?.[0], "a");
    assert.deepEqual(await run({ operation: "clone", collection: "items", id: "a", newId: "a2" }), ["a2"]);
  });
  test("patchById, replaceById (replace and upsert), deleteById", async () => {
    assert.deepEqual(await run({ operation: "patchById", collection: "items", id: "b", patch: { type: "merge-patch", doc: { n: 5 } } }), ["b"]);
    assert.deepEqual(await run({ operation: "replaceById", collection: "items", id: "b", resource: { n: 5 } }), ["b"]);
    assert.deepEqual(await run({ operation: "replaceById", collection: "items", id: "new", resource: { n: 5 } }), ["new"]);
    assert.deepEqual(await run({ operation: "deleteById", collection: "items", id: "c" }), ["c"]);
  });
  test("absent on reads, writes by query and failures", async () => {
    const { exec } = setup({ seed });
    assert.equal(ok(await exec({ operation: "get", collection: "items", id: "a" })).meta.ids, undefined);
    assert.equal(ok(await exec({ operation: "list", collection: "items" })).meta.ids, undefined);
    assert.equal(ok(await exec({ operation: "patchByQuery", collection: "items", query: sql("n = 1"), patch: { type: "merge-patch", doc: { m: 1 } } })).meta.ids, undefined);
    assert.equal(failed(await exec({ operation: "deleteById", collection: "items", id: "zz" }), "NOT_FOUND").meta.ids, undefined);
  });
});
