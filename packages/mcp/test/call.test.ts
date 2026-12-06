import { createCrudServer, CrudError, UNQUERY_JSON, UNQUERY_SQL } from "@crud-api/core";
import type { CrudServer, CrudServerOptions, Extension, OperationRequest, OperationResult } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { metadata, metaHash } from "@crud-api/metadata";
import { relationships } from "@crud-api/relationships";
import { Rel } from "@ecson/core";
import type { MemoryOptions } from "@crud-api/memory";
import { McpProtocolError } from "../src/index.ts";
import { createMcpTools } from "./helpers.ts";
import type { CallToolResult, McpToolsOptions } from "../src/index.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const K = (name: string): string => `dev.lingodata/crud.${name}`;
const TRACEPARENT = "00-0190a5f27c3e7b1a9f4e2d8c6b1e4a90-00f067aa0ba902b7-01";
const CORRELATION = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90";
const AT = "2026-11-06T12:00:00.000Z";

interface Setup {
  server?: Partial<CrudServerOptions>;
  provider?: MemoryOptions;
  mcp?: McpToolsOptions;
  extensions?: readonly Extension[];
}

/** A Server over `orders` with three Resources; `seen` holds the last OperationRequest the engine received. */
function setup(options: Setup = {}): { call: (name: string, args?: Record<string, unknown>, meta?: Record<string, unknown>) => Promise<CallToolResult>; seen: () => OperationRequest | undefined; server: CrudServer } {
  const provider = createMemoryProvider({ collections: { orders: {} }, ...options.provider });
  provider.testing.seed("orders", [
    { _id: "r1", n: 1, status: "paid", at: new Date(AT) },
    { _id: "r2", n: 2, status: "open" },
    { _id: "r3", n: 3, status: "paid" },
  ]);
  let last: OperationRequest | undefined;
  const server = createCrudServer({
    provider,
    extensions: options.extensions ?? [],
    authorize: (request) => {
      last = request;
      return true;
    },
    ...options.server,
  });
  const tools = createMcpTools(server, options.mcp);
  return { call: (name, args, meta) => tools.callTool(name, args, meta), seen: () => last, server };
}

const extension = (spec: string): Extension => ({ name: spec, spec, versions: ["0.1.0"] });

/** The text item, parsed: it must hold the same value as `structuredContent`. */
function textOf(result: CallToolResult): unknown {
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0]?.type, "text");
  return JSON.parse(result.content[0]?.text as string);
}

function ok(result: CallToolResult): unknown {
  assert.equal(result.isError, false, JSON.stringify(result.structuredContent));
  assert.deepEqual(textOf(result), result.structuredContent);
  return result.structuredContent;
}

function failed(result: CallToolResult, code: string): Record<string, unknown> {
  assert.equal(result.isError, true, JSON.stringify(result.structuredContent));
  const problem = result.structuredContent as Record<string, unknown>;
  assert.equal(problem.code, code, JSON.stringify(problem));
  assert.deepEqual(textOf(result), problem);
  return problem;
}

const warningsOf = (result: CallToolResult): [string, unknown][] =>
  ((result._meta?.[K("warnings")] as { code: string; parameter?: unknown }[] | undefined) ?? []).map((w) => [w.code, w.parameter]);

async function rejection(promise: Promise<unknown>): Promise<McpProtocolError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof McpProtocolError, String(error));
    return error;
  }
  throw new Error("expected a JSON-RPC error");
}

describe("protocol errors (MCP_ERROR_PROTOCOL)", () => {
  test("an unknown tool is the JSON-RPC error -32602", async () => {
    const { call } = setup();
    const error = await rejection(call("crud.nope", { collection: "orders" }));
    assert.equal(error.code, -32602);
    assert.match(error.message, /Unknown tool: crud\.nope/);
  });

  test("tools a Server does not list are unknown: crud.listByView on a Base Server, Collection tools not configured", async () => {
    const { call } = setup();
    assert.equal((await rejection(call("crud.listByView", { collection: "orders", view: "v" }))).code, -32602);
    assert.equal((await rejection(call("orders.get", { id: "r1" }))).code, -32602);
    assert.equal((await rejection(call("toString", {}))).code, -32602);
  });

  test("arguments or _meta that are not objects make a malformed request", async () => {
    const { call } = setup();
    for (const args of [[], "x", null, 5]) {
      assert.equal((await rejection(call("crud.get", args as unknown as Record<string, unknown>))).code, -32602, JSON.stringify(args));
    }
    assert.equal((await rejection(call("crud.get", { collection: "orders", id: "r1" }, [] as unknown as Record<string, unknown>))).code, -32602);
  });

  test("arguments may be omitted", async () => {
    const { call } = setup();
    // crud.list without arguments still needs `collection`: a tool execution error, not a protocol error.
    failed(await call("crud.list", undefined), "INVALID_INPUT");
  });
});

describe("results (MCP_RESULT_STRUCTURED)", () => {
  test("crud.get: the Resource in ECSON, with the same value in a text item", async () => {
    const { call } = setup();
    const result = await call("crud.get", { collection: "orders", id: "r1" });
    assert.deepEqual(ok(result), { _id: "r1", n: 1, status: "paid", at: { $date: AT } });
    assert.match(result.content[0]?.text as string, /"\$date"/);
    assert.deepEqual(result._meta?.[K("specs")], { base: "0.2.0" });
  });

  test("crud.list: an array of Resources, without envelope, with the Matched Count", async () => {
    const { call } = setup();
    const result = await call("crud.list", { collection: "orders", sort: "n" });
    assert.deepEqual((ok(result) as { _id: string }[]).map((r) => r._id), ["r1", "r2", "r3"]);
    assert.equal(result._meta?.[K("matchedCount")], 3);
  });

  test("writes: the written Resources with representation, null with minimal", async () => {
    const { call } = setup();
    const created = await call("crud.create", { collection: "orders", resources: { _id: "r9", n: 9 } });
    assert.deepEqual(ok(created), [{ _id: "r9", n: 9 }]);
    const minimal = await call("crud.create", { collection: "orders", resources: [{ _id: "r8" }] }, { [K("prefer")]: "minimal" });
    assert.equal(ok(minimal), null);
    assert.equal(minimal.content[0]?.text, "null");
  });

  test("deletes default to null, with the Modified Count", async () => {
    const { call } = setup();
    const result = await call("crud.delete", { collection: "orders", query: { status: "paid" } });
    assert.equal(ok(result), null);
    assert.equal(result._meta?.[K("modifiedCount")], 2);
    assert.equal(result._meta?.[K("matchedCount")], 2);
  });

  test("crud.replace by ID sends upserted: true when it created the Resource, false otherwise", async () => {
    const { call } = setup();
    const created = await call("crud.replace", { collection: "orders", id: "r7", resource: { n: 7 } });
    assert.deepEqual(ok(created), [{ _id: "r7", n: 7 }]);
    assert.equal(created._meta?.[K("upserted")], true);
    const replaced = await call("crud.replace", { collection: "orders", id: "r1", resource: { n: 10 } });
    ok(replaced);
    assert.equal(replaced._meta?.[K("upserted")], false);
    const byQuery = await call("crud.replace", { collection: "orders", query: { n: 2 }, resource: { n: 20 } });
    ok(byQuery);
    assert.ok(!(K("upserted") in (byQuery._meta ?? {})));
  });

  test("nextCursor is sent only as a string", async () => {
    const { call } = setup({ provider: { offset: false } });
    const first = await call("crud.list", { collection: "orders", sort: "n", limit: 2 });
    assert.equal((ok(first) as unknown[]).length, 2);
    const cursor = first._meta?.[K("nextCursor")];
    assert.equal(typeof cursor, "string");
    const last = await call("crud.list", { collection: "orders", sort: "n", limit: 2, cursor });
    assert.deepEqual((ok(last) as { _id: string }[]).map((r) => r._id), ["r3"]);
    assert.ok(!(K("nextCursor") in (last._meta ?? {})));
  });

  test("no warnings key without Warnings", async () => {
    const { call } = setup();
    const result = await call("crud.get", { collection: "orders", id: "r2" });
    assert.ok(!(K("warnings") in (result._meta ?? {})));
  });

  test("a Server whose only Representation is plain JSON sends values in their plain JSON form (META_RES_FALLBACK)", async () => {
    const { call } = setup({ server: { representations: ["json"] } });
    assert.deepEqual(ok(await call("crud.get", { collection: "orders", id: "r1" })), { _id: "r1", n: 1, status: "paid", at: AT });
  });
});

describe("arguments (MCP_ARGS_FORMATS, MCP_ARGS_ECSON)", () => {
  test("query: a JSON object is UnQuery JSON, a string UnQuery SQL", async () => {
    const { call, seen } = setup();
    const json = await call("crud.list", { collection: "orders", query: { status: "paid", n: { "@gte": 2 } } });
    assert.deepEqual((ok(json) as { _id: string }[]).map((r) => r._id), ["r3"]);
    assert.deepEqual(seen()?.query, { format: UNQUERY_JSON, text: JSON.stringify({ status: "paid", n: { "@gte": 2 } }) });
    const sql = await call("crud.list", { collection: "orders", query: "status = 'open'" });
    assert.deepEqual((ok(sql) as { _id: string }[]).map((r) => r._id), ["r2"]);
    assert.deepEqual(seen()?.query, { format: UNQUERY_SQL, text: "status = 'open'" });
  });

  test("query operands are ECSON, decoded by the Server's codec", async () => {
    const { call } = setup();
    const result = await call("crud.list", { collection: "orders", query: { at: { "@gte": { $date: "2026-01-01T00:00:00.000Z" } } } });
    assert.deepEqual((ok(result) as { _id: string }[]).map((r) => r._id), ["r1"]);
  });

  test("fields and sort: strings or arrays of field paths", async () => {
    const { call } = setup();
    const asText = await call("crud.list", { collection: "orders", fields: "n", sort: "-n" });
    assert.deepEqual(ok(asText), [{ _id: "r3", n: 3 }, { _id: "r2", n: 2 }, { _id: "r1", n: 1 }]);
    const asArray = await call("crud.list", { collection: "orders", fields: ["n"], sort: ["-n"] });
    assert.deepEqual(ok(asArray), ok(asText));
    assert.deepEqual(ok(await call("crud.get", { collection: "orders", id: "r2", fields: ["status"] })), { _id: "r2", status: "open" });
  });

  test("sort: indexed paths are accepted; a path through an array reports SORT_ARRAY_PATH with field (SORTING_ARRAY_PATH)", async () => {
    const { call } = setup();
    for (const [id, lines] of [["r1", [{ q: 3 }]], ["r2", [{ q: 1 }, { q: 9 }]]] as const) {
      ok(await call("crud.patch", { collection: "orders", id, patch: { lines }, patchFormat: "merge-patch" }));
    }
    const indexed = await call("crud.list", { collection: "orders", sort: ["-lines[0].q"], fields: "_id" });
    assert.deepEqual(ok(indexed), [{ _id: "r1" }, { _id: "r2" }, { _id: "r3" }]);
    assert.equal(indexed._meta?.[K("warnings")], undefined);
    const crossing = await call("crud.list", { collection: "orders", sort: "lines.q,_id", fields: "_id" });
    assert.deepEqual(ok(crossing), [{ _id: "r1" }, { _id: "r2" }, { _id: "r3" }]);
    assert.deepEqual(
      (crossing._meta?.[K("warnings")] as { code: string; field?: unknown }[]).map((w) => [w.code, w.field]),
      [["SORT_ARRAY_PATH", "lines.q"]],
    );
    failed(await call("crud.list", { collection: "orders", fields: "lines[0]" }), "INVALID_INPUT"); // FIELD_LIST_NO_INDEX
  });

  test("page, limit and offset are integers", async () => {
    const { call, seen } = setup();
    const result = await call("crud.list", { collection: "orders", sort: "n", limit: 1, offset: 1 });
    assert.deepEqual((ok(result) as { _id: string }[]).map((r) => r._id), ["r2"]);
    const page = await call("crud.list", { collection: "orders", sort: "n", limit: 2, page: 2 });
    assert.deepEqual((ok(page) as { _id: string }[]).map((r) => r._id), ["r3"]);
    assert.deepEqual(seen()?.params, { sort: "n", limit: 2, page: 2 });
  });

  test("Resources are ECSON: typed values are decoded before the write", async () => {
    const { call } = setup();
    ok(await call("crud.create", { collection: "orders", resources: { _id: "d1", at: { $date: AT } } }));
    ok(await call("crud.replace", { collection: "orders", id: "d2", resource: { at: { $date: AT } } }));
    // A Date operand matches only a Date: the stored values are typed, not `{ $date }` objects.
    const found = await call("crud.list", { collection: "orders", query: { at: { $date: AT } }, sort: "_id", fields: "_id" });
    assert.deepEqual(ok(found), [{ _id: "d1" }, { _id: "d2" }, { _id: "r1" }]);
  });

  test("patches are ECSON: JSON Patch `value` members and Merge Patch documents are decoded", async () => {
    const { call } = setup();
    const json = await call("crud.patch", { collection: "orders", id: "r2", patch: [{ op: "add", path: "/at", value: { $date: AT } }] });
    assert.deepEqual(ok(json), [{ _id: "r2", n: 2, status: "open", at: { $date: AT } }]);
    const merge = await call("crud.patch", { collection: "orders", id: "r3", patch: { at: { $date: AT }, status: null }, patchFormat: "merge-patch" });
    assert.deepEqual(ok(merge), [{ _id: "r3", n: 3, at: { $date: AT } }]);
    const found = await call("crud.list", { collection: "orders", query: { at: { $date: AT } }, fields: "_id", sort: "_id" });
    assert.deepEqual(ok(found), [{ _id: "r1" }, { _id: "r2" }, { _id: "r3" }]);
  });

  test("crud.clone takes a patch, its format and the new ID", async () => {
    const { call } = setup();
    const result = await call("crud.clone", { collection: "orders", id: "r2", newId: "c1", patch: { n: 5 }, patchFormat: "merge-patch" });
    assert.deepEqual(ok(result), [{ _id: "c1", n: 5, status: "open" }]);
    // The patch is optional; its format is checked even without it.
    assert.deepEqual(ok(await call("crud.clone", { collection: "orders", id: "r2", newId: "c2", patchFormat: "merge-patch" })), [{ _id: "c2", n: 2, status: "open" }]);
    failed(await call("crud.clone", { collection: "orders", id: "r2", patchFormat: "yaml" }), "INVALID_INPUT");
  });

  test("crud.patch, crud.replace and crud.delete: id is the ById operation, query the ByQuery one", async () => {
    const { call, seen } = setup();
    ok(await call("crud.patch", { collection: "orders", id: "r1", patch: [{ op: "replace", path: "/n", value: 5 }] }));
    assert.equal(seen()?.operation, "patchById");
    const byQuery = await call("crud.patch", { collection: "orders", query: { status: "paid" }, patch: { n: 0 }, patchFormat: "merge-patch" });
    assert.equal(seen()?.operation, "patchByQuery");
    assert.equal(byQuery._meta?.[K("modifiedCount")], 2);
    ok(await call("crud.replace", { collection: "orders", query: { n: 2 }, resource: { n: 4 } }));
    assert.equal(seen()?.operation, "replaceByQuery");
    ok(await call("crud.delete", { collection: "orders", id: "r2" }));
    assert.equal(seen()?.operation, "deleteById");
  });

  test("crud.patch, crud.replace and crud.delete with both or neither of id and query fail with INVALID_INPUT (MCP_TOOLS)", async () => {
    const { call } = setup();
    const cases: [string, Record<string, unknown>][] = [
      ["crud.patch", { patch: { n: 1 }, patchFormat: "merge-patch" }],
      ["crud.replace", { resource: { n: 1 } }],
      ["crud.delete", {}],
    ];
    for (const [name, rest] of cases) {
      failed(await call(name, { collection: "orders", ...rest }), "INVALID_INPUT");
      const both = failed(await call(name, { collection: "orders", id: "r1", query: { n: 1 }, ...rest }), "INVALID_INPUT");
      assert.match(both.detail as string, /id.*query/);
    }
  });

  test("expectMatch and denyUpsert fail without writing (MCP_ARGS_PRECONDITIONS)", async () => {
    const { call } = setup();
    const mismatch = await call("crud.delete", { collection: "orders", query: { status: "paid" }, expectMatch: 1 });
    failed(mismatch, "EXPECT_MISMATCH");
    assert.equal(mismatch._meta?.[K("modifiedCount")], 0);
    failed(await call("crud.replace", { collection: "orders", id: "zz", resource: { n: 1 }, denyUpsert: true }), "UPSERT_DENIED");
    assert.equal((ok(await call("crud.list", { collection: "orders" })) as unknown[]).length, 3);
    assert.equal(ok(await call("crud.delete", { collection: "orders", query: { status: "paid" }, expectMatch: 2 })), null);
  });

  test("a Collection tool takes every argument except collection (MCP_COLLECTION_TOOLS)", async () => {
    const { call } = setup({ mcp: { collectionTools: ["orders"] } });
    assert.deepEqual(ok(await call("orders.get", { id: "r2", fields: "n" })), { _id: "r2", n: 2 });
    const extra = await call("orders.get", { id: "r2", collection: "users" });
    ok(extra);
    assert.deepEqual(warningsOf(extra), [["PARAM_IGNORED", "collection"]]);
    const both = failed(await call("orders.delete", { id: "r1", query: { n: 1 } }), "INVALID_INPUT");
    assert.match(both.detail as string, /^orders\.delete needs/);
  });
});

describe("arguments of the wrong type are tool execution errors (MCP_ERROR_PROTOCOL, review focus 4)", () => {
  const wrong: [string, Record<string, unknown>, string][] = [
    ["crud.list", { limit: "10" }, "INVALID_INPUT"],
    ["crud.list", { limit: 1.5 }, "INVALID_INPUT"],
    ["crud.list", { page: "2" }, "INVALID_INPUT"],
    ["crud.list", { offset: true }, "INVALID_INPUT"],
    ["crud.list", { offset: 1e300 }, "INVALID_INPUT"],
    ["crud.list", { query: 5 }, "INVALID_INPUT"],
    ["crud.list", { query: [] }, "INVALID_INPUT"],
    ["crud.list", { query: null }, "INVALID_INPUT"],
    ["crud.list", { query: "status = " }, "INVALID_INPUT"],
    ["crud.list", { fields: 5 }, "INVALID_INPUT"],
    ["crud.list", { fields: ["n", 1] }, "INVALID_INPUT"],
    ["crud.list", { sort: {} }, "INVALID_INPUT"],
    ["crud.list", { cursor: 3 }, "INVALID_INPUT"],
    ["crud.get", { id: 5 }, "INVALID_INPUT"],
    ["crud.get", {}, "INVALID_INPUT"],
    ["crud.create", { resources: "x" }, "INVALID_INPUT"],
    ["crud.create", { resources: null }, "INVALID_INPUT"],
    ["crud.create", {}, "INVALID_INPUT"],
    ["crud.create", { resources: { at: { $date: "not a date" } } }, "INVALID_INPUT"],
    ["crud.replace", { id: "r1", resource: [] }, "INVALID_INPUT"],
    ["crud.clone", { id: "r1", newId: 5 }, "INVALID_INPUT"],
    ["crud.patch", { id: "r1", patch: { n: 1 }, patchFormat: "xml" }, "INVALID_INPUT"],
    ["crud.patch", { id: "r1", patch: "x" }, "INVALID_PATCH"],
    ["crud.patch", { id: "r1", patch: { n: 1 } }, "INVALID_PATCH"],
    ["crud.patch", { id: "r1", patch: [{ op: "add", path: "/at", value: { $date: "nope" } }] }, "INVALID_PATCH"],
    ["crud.patch", { id: "r1", patch: { at: { $date: "nope" } }, patchFormat: "merge-patch" }, "INVALID_PATCH"],
    ["crud.patch", { query: { n: 1 }, patch: { n: 1 }, patchFormat: "merge-patch", expectMatch: "1" }, "INVALID_INPUT"],
    ["crud.replace", { id: "r1", resource: { n: 1 }, denyUpsert: "yes" }, "INVALID_INPUT"],
    // M4, D103 (2): type-checked by the adapter also where the operation does not use them (HTTP answers 400 for a
    // malformed Expect-Match on any endpoint).
    ["crud.patch", { id: "r1", patch: { n: 1 }, patchFormat: "merge-patch", expectMatch: "5" }, "INVALID_INPUT"],
    ["crud.patch", { id: "r1", patch: { n: 1 }, patchFormat: "merge-patch", expectMatch: 1.5 }, "INVALID_INPUT"],
    ["crud.delete", { id: "r1", expectMatch: null }, "INVALID_INPUT"],
    ["crud.replace", { query: { n: 1 }, resource: { n: 1 }, denyUpsert: "yes" }, "INVALID_INPUT"],
    ["crud.replace", { query: { n: 1 }, resource: { n: 1 }, denyUpsert: 1 }, "INVALID_INPUT"],
  ];
  for (const [name, args, code] of wrong) {
    test(`${name} ${JSON.stringify(args)} fails with ${code}`, async () => {
      const { call } = setup();
      const result = await call(name, { collection: "orders", ...args });
      failed(result, code);
      // Nothing was written.
      if (name !== "crud.get" && name !== "crud.list") assert.equal(result._meta?.[K("modifiedCount")], 0);
    });
  }

  test("collection missing or not a string", async () => {
    const { call } = setup();
    failed(await call("crud.get", { id: "r1" }), "INVALID_INPUT");
    failed(await call("crud.get", { collection: 5, id: "r1" }), "INVALID_INPUT");
    failed(await call("crud.get", { collection: "nope", id: "r1" }), "NOT_FOUND");
  });

  test("nothing is written when an argument is malformed", async () => {
    const { call } = setup();
    failed(await call("crud.delete", { collection: "orders", query: { n: 1 }, id: "r1" }), "INVALID_INPUT");
    failed(await call("crud.patch", { collection: "orders", query: 5, patch: { n: 0 }, patchFormat: "merge-patch" }), "INVALID_INPUT");
    assert.equal((ok(await call("crud.list", { collection: "orders", query: { n: { "@gte": 0 } } })) as unknown[]).length, 3);
  });
});

describe("unknown arguments and Custom Parameters (MCP_ARGS_CUSTOM)", () => {
  test("an argument that is neither of the tool nor a Custom Parameter is ignored with PARAM_IGNORED", async () => {
    const { call, seen } = setup();
    const result = await call("crud.get", { collection: "orders", id: "r1", colour: "red", __proto__x: 1 });
    ok(result);
    assert.deepEqual(warningsOf(result), [["PARAM_IGNORED", "colour"], ["PARAM_IGNORED", "__proto__x"]]);
    assert.equal(seen()?.params, undefined);
  });

  test("arguments of other tools are unknown too: fields on crud.delete, query on crud.get", async () => {
    const { call } = setup();
    const deleted = await call("crud.delete", { collection: "orders", id: "r1", fields: "n" });
    assert.deepEqual(warningsOf(deleted), [["PARAM_IGNORED", "fields"]]);
    const read = await call("crud.get", { collection: "orders", id: "r2", query: { n: 1 } });
    assert.deepEqual(warningsOf(read), [["PARAM_IGNORED", "query"]]);
  });

  test("a Base Parameter the operation does not recognize is reported by the engine: expectMatch on crud.patch by ID", async () => {
    const { call } = setup();
    const result = await call("crud.patch", { collection: "orders", id: "r1", patch: { n: 5 }, patchFormat: "merge-patch", expectMatch: 1 });
    ok(result);
    assert.deepEqual(warningsOf(result), [["PARAM_IGNORED", "expectMatch"]]);
  });

  test("a Custom Parameter of the Server reaches the engine, by name, without Warning", async () => {
    const { call, seen } = setup({ server: { customParams: ["tenant"] } });
    const result = await call("crud.list", { collection: "orders", tenant: { id: 7 } });
    ok(result);
    assert.deepEqual(warningsOf(result), []);
    assert.deepEqual(seen()?.params, { custom: { tenant: { id: 7 } } });
  });

  test("with the strict preference an unknown argument fails with STRICT_WARNINGS, the Warning in the Problem, not in _meta (MCP_STRICT_WARNINGS)", async () => {
    const { call } = setup();
    const result = await call("crud.delete", { collection: "orders", id: "r1", colour: "red" }, { [K("handling")]: "strict" });
    const problem = failed(result, "STRICT_WARNINGS");
    assert.deepEqual((problem.warnings as { code: string; parameter: string }[]).map((w) => [w.code, w.parameter]), [["PARAM_IGNORED", "colour"]]);
    assert.ok(!(K("warnings") in (result._meta ?? {})));
    assert.equal(result._meta?.[K("modifiedCount")], 0);
    assert.equal((ok(await call("crud.list", { collection: "orders" })) as unknown[]).length, 3);
  });

  test("an extension's Warning reaches _meta and a STRICT_WARNINGS Problem with only the members WARN_MEMBER_NAMES allows (D114)", async () => {
    const docs: Extension = {
      ...extension("docs"),
      warningCodes: ["DOC_HINT"],
      afterRead: ({ resources }, ctx) => {
        ctx.warn({ code: "DOC_HINT", message: "see the docs", docUrl: "a", Doc: "b", "1x": "c", doc_url: "d", "retry-after": 30 });
        return resources;
      },
    };
    const { call } = setup({ extensions: [docs] });
    const result = await call("crud.get", { collection: "orders", id: "r2" });
    ok(result);
    assert.deepEqual(result._meta?.[K("warnings")], [{ code: "DOC_HINT", message: "see the docs", doc_url: "d", "retry-after": 30 }]);
    const strict = await call("crud.get", { collection: "orders", id: "r2" }, { [K("handling")]: "strict" });
    const problem = failed(strict, "STRICT_WARNINGS");
    assert.deepEqual(problem.warnings, [{ code: "DOC_HINT", message: "see the docs", doc_url: "d", "retry-after": 30 }]);
  });

  test("allowedWarnings keeps the listed codes Warnings under strict", async () => {
    const { call } = setup();
    const result = await call("crud.get", { collection: "orders", id: "r1", colour: "red" }, { [K("handling")]: "strict", [K("allowedWarnings")]: ["PARAM_IGNORED"] });
    ok(result);
    assert.deepEqual(warningsOf(result), [["PARAM_IGNORED", "colour"]]);
  });

  test("expand without Relationships is ignored with PARAM_IGNORED, whatever its type (D103, D135)", async () => {
    const { call, server } = setup();
    assert.ok(!Object.hasOwn(server.description.specs, "relationships"));
    for (const expand of ["customer", ["customer"], 5, null]) {
      const read = await call("crud.get", { collection: "orders", id: "r1", expand });
      ok(read);
      assert.deepEqual(warningsOf(read), [["PARAM_IGNORED", "expand"]]);
    }
    const listed = await call("crud.list", { collection: "orders", expand: "customer" });
    ok(listed);
    assert.deepEqual(warningsOf(listed), [["PARAM_IGNORED", "expand"]]);
  });

  test("ifMatch without Metadata is ignored with PARAM_IGNORED (FIELDS_RESERVED_UNSUPPORTED, D126)", async () => {
    const { call, server } = setup();
    assert.ok(!Object.hasOwn(server.description.specs, "metadata"));
    for (const [name, args] of [
      ["crud.patch", { collection: "orders", id: "r1", patch: [], ifMatch: "abc" }],
      ["crud.replace", { collection: "orders", id: "r1", resource: { n: 9 }, ifMatch: "abc" }],
      ["crud.delete", { collection: "orders", id: "r1", ifMatch: "abc" }],
    ] as const) {
      const write = await call(name, args);
      ok(write);
      assert.deepEqual(warningsOf(write), [["PARAM_IGNORED", "ifMatch"]], name);
    }
    // Not a string: still ignored, since the argument is not mapped at all.
    const odd = await call("crud.delete", { collection: "orders", id: "r2", ifMatch: 5 });
    ok(odd);
    assert.deepEqual(warningsOf(odd), [["PARAM_IGNORED", "ifMatch"]]);
  });

  test("crud.listByView, listed by a Server with Views, maps view and viewParams to the operation (D164); a Server whose extension does not implement it answers UNSUPPORTED", async () => {
    const { call, seen } = setup({ extensions: [extension("views")] });
    const problem = failed(await call("crud.listByView", { collection: "orders", view: "v", viewParams: { year: 2026, from: { $date: AT } }, limit: 5 }), "UNSUPPORTED");
    assert.ok(!("status" in problem));
    const request = seen() as OperationRequest;
    assert.equal(request.operation, "listByView");
    assert.equal(request.view, "v");
    assert.deepEqual(request.viewParams, { year: 2026, from: new Date(AT) });
    assert.equal(request.params?.limit, 5);
  });
});

describe("request _meta (MCP_META_KEYS, MCP_META_TRACEPARENT)", () => {
  test("require, prefer, handling and allowedWarnings reach the operation", async () => {
    const { call, seen } = setup();
    ok(await call("crud.create", { collection: "orders", resources: { n: 1 } }, { [K("require")]: { base: "^0.2.0" }, [K("prefer")]: "minimal", [K("handling")]: "strict", [K("allowedWarnings")]: ["ID_IGNORED"] }));
    assert.deepEqual(seen()?.meta, { require: { base: "^0.2.0" }, returnPreference: "minimal", strict: { strict: true, allow: ["ID_IGNORED"] } });
    ok(await call("crud.get", { collection: "orders", id: "r1" }, { [K("handling")]: "lenient", [K("prefer")]: "representation" }));
    assert.deepEqual(seen()?.meta, { returnPreference: "representation", strict: { strict: false } });
  });

  test("a requirement the Server cannot meet fails with NEGOTIATION", async () => {
    const { call } = setup();
    const result = await call("crud.get", { collection: "orders", id: "r1" }, { [K("require")]: { base: "^9.0.0" } });
    failed(result, "NEGOTIATION");
    assert.ok(K("specs") in (result._meta ?? {}));
  });

  test("values of the wrong type fail with INVALID_INPUT", async () => {
    const { call } = setup();
    const bad: Record<string, unknown>[] = [
      { [K("require")]: "base ^0.2.0" },
      { [K("require")]: { base: 2 } },
      { [K("require")]: [] },
      { [K("prefer")]: "full" },
      { [K("prefer")]: true },
      { [K("handling")]: "loose" },
      { [K("allowedWarnings")]: "PARAM_IGNORED" },
      { [K("allowedWarnings")]: [1] },
    ];
    for (const meta of bad) failed(await call("crud.get", { collection: "orders", id: "r1" }, meta), "INVALID_INPUT");
  });

  test("async is ignored: the Asynchronous operations extension is not mapped", async () => {
    const { call, seen } = setup();
    ok(await call("crud.get", { collection: "orders", id: "r1" }, { [K("async")]: "require" }));
    ok(await call("crud.get", { collection: "orders", id: "r1" }, { [K("async")]: 5 }));
    assert.equal(seen()?.meta, undefined);
  });

  test("other keys are ignored", async () => {
    const { call, seen } = setup();
    ok(await call("crud.get", { collection: "orders", id: "r1" }, { [K("future")]: 1, "io.modelcontextprotocol/protocolVersion": "2026-07-28", progressToken: 4 }));
    assert.equal(seen()?.meta, undefined);
  });

  test("traceparent: its trace-id is the Correlation ID, and it is echoed in the result", async () => {
    const { call, seen } = setup();
    const result = await call("crud.get", { collection: "orders", id: "r1" }, { traceparent: TRACEPARENT });
    ok(result);
    assert.equal(seen()?.meta?.correlationId, CORRELATION);
    assert.equal(result._meta?.traceparent, TRACEPARENT);
    const failure = await call("crud.get", { collection: "orders", id: "zz" }, { traceparent: TRACEPARENT });
    failed(failure, "NOT_FOUND");
    assert.equal(failure._meta?.traceparent, TRACEPARENT);
  });

  test("an invalid traceparent is ignored, as W3C Trace Context says", async () => {
    const { call, seen } = setup();
    for (const traceparent of ["nope", 5, "00-00000000000000000000000000000000-00f067aa0ba902b7-01", "ff-0190a5f27c3e7b1a9f4e2d8c6b1e4a90-00f067aa0ba902b7-01", `${TRACEPARENT}-extra`]) {
      const result = await call("crud.get", { collection: "orders", id: "r1" }, { traceparent });
      ok(result);
      assert.equal(seen()?.meta, undefined, String(traceparent));
      // Not echoed: the result carries the Server's own, with the Correlation ID the engine generated (S40).
      assert.notEqual(result._meta?.traceparent, traceparent, String(traceparent));
      assert.match(String(result._meta?.traceparent), /^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/, String(traceparent));
    }
  });
});

describe("tool execution errors (MCP_ERROR_TOOL_RESULT, MCP_ERROR_META)", () => {
  test("a failed operation: isError, the Problem Details without status, the same object as text", async () => {
    const { call } = setup();
    const result = await call("crud.get", { collection: "orders", id: "zz" });
    const problem = failed(result, "NOT_FOUND");
    assert.equal(problem.type, "about:blank");
    assert.equal(problem.title, "Not found");
    assert.equal(typeof problem.detail, "string");
    assert.equal(problem.target, "resource");
    assert.ok(!("status" in problem));
    assert.deepEqual(result._meta?.[K("specs")], { base: "0.2.0" });
  });

  test("a failed write on several Resources carries the Modified Count and the other Metadata", async () => {
    // The engine's counts on failure are its own (WRITE_MODIFIED_COUNT, engine tests); the adapter sends what it gets.
    const { server } = setup();
    const warning = { code: "TYPE_DOWNGRADED", message: "stored as plain JSON", field: "at" };
    const execute = async (): Promise<OperationResult> => ({
      ok: false,
      error: new CrudError("INTERNAL", "disk full"),
      meta: { representation: "ecson", specs: { base: "0.2.0" }, correlationId: CORRELATION, warnings: [warning], matchedCount: 3, modifiedCount: 2, nextCursor: null },
    });
    const tools = createMcpTools({ ...server, execute });
    const result = await tools.callTool("crud.patch", { collection: "orders", query: { status: "paid" }, patch: { n: 0 }, patchFormat: "merge-patch" });
    failed(result, "INTERNAL");
    const { traceparent, ...meta } = result._meta ?? {};
    assert.deepEqual(meta, { [K("specs")]: { base: "0.2.0" }, [K("matchedCount")]: 3, [K("modifiedCount")]: 2, [K("warnings")]: [warning] });
    assert.match(String(traceparent), new RegExp(`^00-${CORRELATION.replace(/-/g, "")}-[0-9a-f]{16}-00$`)); // S40
  });

  test("an argument error carries the Metadata too: specs, Modified Count of writes, traceparent, Warnings found so far", async () => {
    const { call } = setup();
    const write = await call("crud.patch", { collection: "orders", patch: { n: 1 }, colour: "red" }, { traceparent: TRACEPARENT });
    failed(write, "INVALID_INPUT");
    const warnings = write._meta?.[K("warnings")] as { code: string; message: string; parameter: string }[];
    assert.equal(typeof warnings[0]?.message, "string");
    assert.deepEqual(write._meta, {
      [K("specs")]: { base: "0.2.0" },
      [K("modifiedCount")]: 0,
      [K("warnings")]: [{ code: "PARAM_IGNORED", message: warnings[0]?.message, parameter: "colour" }],
      traceparent: TRACEPARENT,
    });
    const read = await call("crud.list", { collection: "orders", limit: "1" });
    failed(read, "INVALID_INPUT");
    assert.deepEqual(read._meta, { [K("specs")]: { base: "0.2.0" } });
  });

  test("the Problem never carries the internal rule", async () => {
    const { call } = setup();
    const problem = failed(await call("crud.list", { collection: "orders", limit: "1" }), "INVALID_INPUT");
    assert.deepEqual(Object.keys(problem).sort(), ["code", "detail", "title", "type"]);
  });
});

describe("thrown values never escape callTool (MCP_ERROR_PROTOCOL, D104)", () => {
  const nested = (depth: number, leaf: unknown = 1): unknown => {
    let value = leaf;
    for (let i = 0; i < depth; i++) value = { a: value };
    return value;
  };

  test("a query nested 10000 levels deep is INVALID_INPUT, not a stack overflow", async () => {
    const { call } = setup();
    const problem = failed(await call("crud.list", { collection: "orders", query: nested(10000) }), "INVALID_INPUT");
    assert.equal(problem.ecsonCode, "DEPTH_LIMIT");
    failed(await call("crud.delete", { collection: "orders", query: nested(1001) }), "INVALID_INPUT");
    assert.equal((ok(await call("crud.list", { collection: "orders" })) as unknown[]).length, 3);
  });

  test("an execute that throws gives INTERNAL with a generic detail and the early Metadata", async () => {
    const { server } = setup();
    const execute = (): Promise<OperationResult> => Promise.reject(new TypeError("secret internals"));
    const result = await createMcpTools({ ...server, execute }).callTool("crud.delete", { collection: "orders", id: "r1" }, { traceparent: TRACEPARENT });
    const problem = failed(result, "INTERNAL");
    assert.ok(!JSON.stringify(result).includes("secret"));
    assert.equal(problem.detail, "the Server failed to answer the request");
    assert.deepEqual(result._meta, { [K("specs")]: { base: "0.2.0" }, [K("modifiedCount")]: 0, traceparent: TRACEPARENT });
  });

  test("a codec that cannot encode the result gives INTERNAL with the Metadata of the operation that ran", async () => {
    const { server, call } = setup();
    const codec = { ...server.codec, encode: (): never => { throw new TypeError("secret codec"); }, stringify: (): never => { throw new TypeError("secret codec"); } };
    const result = await createMcpTools({ ...server, codec }).callTool("crud.create", { collection: "orders", resources: { _id: "r5", n: 5 } });
    failed(result, "INTERNAL");
    assert.ok(!JSON.stringify(result).includes("secret"));
    // The write committed before the result could be encoded: the Modified Count says so.
    assert.equal(result._meta?.[K("modifiedCount")], 1);
    assert.deepEqual(ok(await call("crud.get", { collection: "orders", id: "r5" })), { _id: "r5", n: 5 });
  });

  test("a patch value at the ECSON depth limit is refused before writing (D108, was the known limit of D104)", async () => {
    const { call } = setup();
    const result = await call("crud.patch", { collection: "orders", id: "r2", patch: [{ op: "add", path: "/deep", value: nested(1000) }] });
    const problem = failed(result, "INVALID_INPUT");
    assert.equal(problem.ecsonCode, "DEPTH_LIMIT");
    assert.equal(result._meta?.[K("modifiedCount")], 0);
    assert.deepEqual(ok(await call("crud.get", { collection: "orders", id: "r2" })), { _id: "r2", n: 2, status: "open" });
    assert.equal((ok(await call("crud.list", { collection: "orders" })) as unknown[]).length, 3);
  });

  test("crud.create at the depth bound: INVALID_INPUT and nothing written; one level less is written and listable (D108)", async () => {
    const { call } = setup();
    // { _id, v: nested(999) } nests 1000 levels: ECSON reads it, but the list around it would nest 1001.
    const result = await call("crud.create", { collection: "orders", resources: { _id: "deep", v: nested(999) } });
    const problem = failed(result, "INVALID_INPUT");
    assert.equal(problem.ecsonCode, "DEPTH_LIMIT");
    assert.equal(result._meta?.[K("modifiedCount")], 0);
    failed(await call("crud.get", { collection: "orders", id: "deep" }), "NOT_FOUND");
    assert.equal((ok(await call("crud.list", { collection: "orders" })) as unknown[]).length, 3);
    // Checked without `ok`, whose `assert.deepEqual` recurses too deep for this tree on some runtimes.
    const created = await call("crud.create", { collection: "orders", resources: { _id: "deep", v: nested(998) } });
    assert.equal(created.isError, false);
    assert.equal(created._meta?.[K("modifiedCount")], 1);
    const list = await call("crud.list", { collection: "orders" });
    assert.equal(list.isError, false);
    assert.equal((list.structuredContent as unknown[]).length, 4);
  });
});

describe("Metadata: ifMatch (MCP_ARGS_PRECONDITIONS, MCP_ARGS_FORMATS, MCP_ERROR_TOOL_RESULT, D126)", () => {
  const withMetadata = (options: Setup = {}) => setup({ ...options, extensions: [metadata()], server: { clock: () => Date.parse(AT), ...options.server } });
  const stored = (server: CrudServer, id: string): Promise<Record<string, unknown>> =>
    server.execute({ operation: "get", collection: "orders", id }).then((r) => {
      assert.ok(r.ok);
      return r.resources as Record<string, unknown>;
    });
  // The seeded Resources carry no `_meta` (version 0); their hash is the one of their content.
  const hashOf = async (server: CrudServer, id: string): Promise<string> => metaHash(await stored(server, id));

  test("ifMatch reaches the operation as params.ifMatch, a string", async () => {
    const { call, seen, server } = withMetadata();
    const hash = await hashOf(server, "r1");
    ok(await call("crud.delete", { collection: "orders", id: "r1", ifMatch: hash }));
    assert.equal(seen()?.params?.["ifMatch"], hash);
    assert.deepEqual(warningsOf(await call("crud.get", { collection: "orders", id: "r2" })), []);
  });

  test("a matching ifMatch lets crud.patch, crud.replace and crud.delete write", async () => {
    const { call, server } = withMetadata();
    const patched = await call("crud.patch", { collection: "orders", id: "r1", patch: [{ op: "replace", path: "/n", value: 10 }], ifMatch: await hashOf(server, "r1") });
    ok(patched);
    assert.equal(patched._meta?.[K("modifiedCount")], 1);
    assert.deepEqual(warningsOf(patched), []);
    assert.equal((await stored(server, "r1")).n, 10);
    const replaced = await call("crud.replace", { collection: "orders", id: "r2", resource: { n: 20 }, ifMatch: await hashOf(server, "r2") });
    ok(replaced);
    assert.equal(replaced._meta?.[K("upserted")], false);
    assert.equal((await stored(server, "r2")).n, 20);
    ok(await call("crud.delete", { collection: "orders", id: "r3", ifMatch: await hashOf(server, "r3") }));
    assert.equal((await server.execute({ operation: "get", collection: "orders", id: "r3" })).ok, false);
  });

  test("a different hash is a PRECONDITION_FAILED tool result that wrote nothing, with the MCP_ERROR_META keys", async () => {
    const { call, server } = withMetadata();
    const before = await stored(server, "r1");
    for (const [name, args] of [
      ["crud.patch", { collection: "orders", id: "r1", patch: [{ op: "replace", path: "/n", value: 10 }], ifMatch: "AAAAAA" }],
      ["crud.replace", { collection: "orders", id: "r1", resource: { n: 10 }, ifMatch: "AAAAAA" }],
      ["crud.delete", { collection: "orders", id: "r1", ifMatch: "AAAAAA" }],
    ] as const) {
      const result = await call(name, args);
      const problem = failed(result, "PRECONDITION_FAILED");
      assert.ok(!("status" in problem), name);
      assert.ok(!("rule" in problem), name);
      assert.equal(result._meta?.[K("modifiedCount")], 0, name);
      assert.ok(typeof (result._meta?.[K("specs")] as Record<string, string>).metadata === "string", name);
    }
    assert.deepEqual(await stored(server, "r1"), before);
  });

  test("ifMatch on a Resource that does not exist fails with PRECONDITION_FAILED, also with crud.delete and crud.replace (no upsert)", async () => {
    const { call, server } = withMetadata();
    failed(await call("crud.delete", { collection: "orders", id: "gone", ifMatch: "AAAAAA" }), "PRECONDITION_FAILED");
    failed(await call("crud.replace", { collection: "orders", id: "gone", resource: { n: 1 }, ifMatch: "AAAAAA" }), "PRECONDITION_FAILED");
    assert.equal((await server.execute({ operation: "get", collection: "orders", id: "gone" })).ok, false);
    failed(await call("crud.delete", { collection: "orders", id: "gone" }), "NOT_FOUND");
  });

  test("crud.patch with query: every matched Resource must match", async () => {
    const { call, server } = withMetadata();
    const query = { status: "paid" };
    const wrong = await call("crud.patch", { collection: "orders", query, patch: { type: "x" }, patchFormat: "merge-patch", ifMatch: await hashOf(server, "r1") });
    failed(wrong, "PRECONDITION_FAILED");
    assert.equal((await stored(server, "r1")).type, undefined);
    assert.equal((await stored(server, "r3")).type, undefined);
    // r2 is the only open order, so its hash matches the single Resource found.
    const right = await call("crud.patch", { collection: "orders", query: { status: "open" }, patch: { type: "x" }, patchFormat: "merge-patch", ifMatch: await hashOf(server, "r2") });
    ok(right);
    assert.equal(right._meta?.[K("modifiedCount")], 1);
    assert.equal((await stored(server, "r2")).type, "x");
  });

  test("an ifMatch that is not a string is INVALID_INPUT (MCP_ARGS_FORMATS) and writes nothing", async () => {
    const { call, server } = withMetadata();
    for (const ifMatch of [5, true, null, ["a"], { hash: "a" }]) {
      const result = await call("crud.delete", { collection: "orders", id: "r1", ifMatch });
      failed(result, "INVALID_INPUT");
      assert.equal(result._meta?.[K("modifiedCount")], 0);
    }
    assert.equal((await server.execute({ operation: "get", collection: "orders", id: "r1" })).ok, true);
    // undefined counts as not sent.
    ok(await call("crud.delete", { collection: "orders", id: "r1", ifMatch: undefined }));
  });

  test("Collection tools map ifMatch too; tools that do not declare it still ignore it", async () => {
    const { call, server } = withMetadata({ mcp: { collectionTools: ["orders"] } });
    failed(await call("orders.delete", { id: "r1", ifMatch: "AAAAAA" }), "PRECONDITION_FAILED");
    ok(await call("orders.delete", { id: "r1", ifMatch: await hashOf(server, "r1") }));
    const read = await call("crud.get", { collection: "orders", id: "r2", ifMatch: "AAAAAA" });
    ok(read);
    assert.deepEqual(warningsOf(read), [["PARAM_IGNORED", "ifMatch"]]);
  });

  test("the hash of a created Resource is the one metaHash computes and ifMatch accepts it", async () => {
    const { call } = withMetadata();
    const created = ok(await call("crud.create", { collection: "orders", resources: { _id: "n1", name: "Ana", total: 10 } })) as Record<string, unknown>[];
    const resourceMeta = created[0]?._meta as { version: number; hash: string; events: { created: { timestamp: unknown } } };
    assert.equal(resourceMeta.version, 1);
    assert.equal(resourceMeta.hash, metaHash({ name: "Ana", total: 10 }));
    assert.deepEqual(resourceMeta.events.created.timestamp, { $date: AT });
    ok(await call("crud.delete", { collection: "orders", id: "n1", ifMatch: resourceMeta.hash }));
  });

  test("META_IGNORED Warnings and upserted reach the result _meta", async () => {
    const { call } = withMetadata();
    const replaced = await call("crud.replace", { collection: "orders", id: "r1", resource: { n: 1, _meta: { version: 99 } } });
    ok(replaced);
    assert.deepEqual(
      ((replaced._meta?.[K("warnings")] as { code: string; field?: string }[]) ?? []).map((w) => [w.code, w.field]),
      [["META_IGNORED", "_meta.version"]],
    );
    const upserted = await call("crud.replace", { collection: "orders", id: "new", resource: { n: 1 } });
    ok(upserted);
    assert.equal(upserted._meta?.[K("upserted")], true);
  });
});

describe("Relationships: expand (MCP_TOOLS, MCP_ARGS_FORMATS, MCP_COLLECTION_TOOLS, REL_EXPAND, D135)", () => {
  const rel = (value: unknown) => new Rel(value);
  function withRelationships(options: McpToolsOptions = {}) {
    const provider = createMemoryProvider();
    provider.testing.seed("users", [
      { _id: "u1", name: "Ana" },
      { _id: "u2", name: "Bia" },
    ]);
    provider.testing.seed("posts", [
      { _id: "p1", title: "One", author: rel({ collection: "users", id: "u1" }), site: rel("https://example.com/s") },
      { _id: "p2", title: "Two", author: rel({ collection: "users", id: "gone" }) },
    ]);
    // Expansion authorizes the referenced Resources as `get` requests of the Client (D129), so only `posts` is kept.
    let last: OperationRequest | undefined;
    const server = createCrudServer({
      provider,
      extensions: [relationships()],
      authorize: (request) => {
        if (request.collection === "posts") last = request;
        return true;
      },
    });
    const tools = createMcpTools(server, options);
    return { call: (name: string, args?: Record<string, unknown>) => tools.callTool(name, args), seen: () => last, server };
  }
  const authorOf = (value: unknown): { data: unknown } => (((value as Record<string, unknown>).author as Record<string, unknown>)?.$rel ?? {}) as { data: unknown };

  test("expand reaches the operation as params.expand, a string or an array, and the referenced Resource is in data", async () => {
    const { call, seen } = withRelationships();
    const asString = ok(await call("crud.get", { collection: "posts", id: "p1", expand: "author" }));
    assert.deepEqual(authorOf(asString).data, { _id: "u1", name: "Ana" });
    assert.equal(seen()?.params?.["expand"], "author");
    const asArray = ok(await call("crud.get", { collection: "posts", id: "p1", expand: ["author", "site"] }));
    assert.deepEqual(authorOf(asArray).data, { _id: "u1", name: "Ana" });
    assert.deepEqual(seen()?.params?.["expand"], ["author", "site"]);
    const unexpanded = await call("crud.get", { collection: "posts", id: "p1" });
    assert.ok(!("data" in authorOf(ok(unexpanded))));
    assert.deepEqual(warningsOf(unexpanded), []);
  });

  test("crud.list and the Collection tools take expand the same way", async () => {
    const { call, seen } = withRelationships({ collectionTools: ["posts"] });
    const listed = ok(await call("crud.list", { collection: "posts", expand: "author", sort: "_id" })) as Record<string, unknown>[];
    assert.deepEqual(authorOf(listed[0]).data, { _id: "u1", name: "Ana" });
    assert.equal(seen()?.params?.["expand"], "author");
    const got = ok(await call("posts.get", { id: "p1", expand: ["author"] }));
    assert.deepEqual(authorOf(got).data, { _id: "u1", name: "Ana" });
    const collection = ok(await call("posts.list", { expand: "author" })) as unknown[];
    assert.equal(collection.length, 2);
    assert.deepEqual(seen()?.params?.["expand"], "author");
  });

  test("REFERENCE_NOT_FOUND and EXPAND_IGNORED Warnings reach the result _meta", async () => {
    const { call } = withRelationships();
    const missing = await call("crud.get", { collection: "posts", id: "p2", expand: "author" });
    assert.equal(authorOf(ok(missing)).data, null);
    assert.deepEqual(warningsOf(missing), [["REFERENCE_NOT_FOUND", undefined]]);
    const external = await call("crud.get", { collection: "posts", id: "p1", expand: "site" });
    ok(external);
    assert.deepEqual(warningsOf(external), [["EXPAND_IGNORED", undefined]]);
  });

  test("an expand that is not a field list is INVALID_INPUT (MCP_ARGS_FORMATS), like fields", async () => {
    const { call } = withRelationships({ collectionTools: ["posts"] });
    for (const expand of [5, true, null, { a: 1 }, ["a", 1]]) {
      for (const [name, args] of [
        ["crud.get", { collection: "posts", id: "p1", expand }],
        ["crud.list", { collection: "posts", expand }],
        ["posts.get", { id: "p1", expand }],
        ["posts.list", { expand }],
      ] as const) {
        const problem = failed(await call(name, args), "INVALID_INPUT");
        assert.match(String(problem.detail), /argument expand must be a field list/, `${name} ${JSON.stringify(expand)}`);
      }
    }
  });

  test("the engine checks the paths: the - modifier is INVALID_INPUT (REL_EXPAND)", async () => {
    const { call } = withRelationships();
    failed(await call("crud.get", { collection: "posts", id: "p1", expand: "-author" }), "INVALID_INPUT");
  });

  test("expand on a tool that does not declare it is ignored with PARAM_IGNORED", async () => {
    const { call } = withRelationships();
    const created = await call("crud.create", { collection: "posts", resources: { _id: "p3" }, expand: "author" });
    ok(created);
    assert.deepEqual(warningsOf(created), [["PARAM_IGNORED", "expand"]]);
  });

  test("crud.create with data in a $rel stores only the reference", async () => {
    const { call, server } = withRelationships();
    const resources = { _id: "p3", author: { $rel: { collection: "users", id: "u1", data: { _id: "u1", name: "Ana" } } } };
    ok(await call("crud.create", { collection: "posts", resources }));
    const stored = await server.execute({ operation: "get", collection: "posts", id: "p3" });
    assert.ok(stored.ok);
    const author = (stored.resources as Record<string, unknown>).author;
    assert.ok(author instanceof Rel);
    assert.deepEqual(author.value, { collection: "users", id: "u1" });
  });

  test("capabilities list relationships and expand is declared on get and list only", async () => {
    const { server } = withRelationships();
    const tools = createMcpTools(server, { collectionTools: ["posts"] });
    const declaring = (await tools.listTools()).filter((tool) => "expand" in (tool.inputSchema.properties as Record<string, unknown>)).map((tool) => tool.name);
    assert.deepEqual(declaring, ["crud.get", "crud.list", "posts.get", "posts.list"]);
    assert.equal((tools.capabilities().extensions["dev.lingodata/crud"] as { specs: Record<string, string> }).specs.relationships, "0.1.0");
  });
});
