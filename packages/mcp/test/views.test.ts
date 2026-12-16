// The MCP mapping of the Views extension (MCP section 2.3, D164). Most tests run over a real Server with the Schema,
// Views and Metadata extensions (and the memory provider's pipeline format); the ones that need a particular engine
// answer (pages, failures) wrap `execute`, as schema.test.ts does.
import { createCrudServer, CrudError, UNQUERY_SQL } from "@crud-api/core";
import type { CrudServer, OperationRequest, OperationResult, Resource } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";
import { views } from "@crud-api/views";
import type { ViewsOptions } from "@crud-api/views";
import { MCP_VERSION, McpProtocolError } from "../src/index.ts";
import { createMcpTools } from "./helpers.ts";
import type { CallToolResult, McpTools, McpToolsOptions, Tool } from "../src/index.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const META = { "io.modelcontextprotocol/protocolVersion": MCP_VERSION, "io.modelcontextprotocol/clientCapabilities": {} };

const ORDERS: Resource[] = [
  { _id: "o1", month: "jan", total: 10, status: "paid", year: 2026 },
  { _id: "o2", month: "jan", total: 20, status: "paid", year: 2026 },
  { _id: "o3", month: "feb", total: 5, status: "open", year: 2026 },
  { _id: "o4", month: "feb", total: 15, status: "paid", year: 2025 },
];
const EVENTS: Resource[] = [
  { _id: "e1", at: new Date("2026-01-10T00:00:00.000Z") },
  { _id: "e2", at: new Date("2026-06-10T00:00:00.000Z") },
  { _id: "e3", at: new Date("2026-09-10T00:00:00.000Z") },
];

const BY_YEAR: Resource = {
  _id: "by-year",
  description: "Orders of a year",
  queryFormat: UNQUERY_SQL,
  query: "year = {{year}}",
  sort: "total",
  params: { type: "object", properties: { year: { type: "integer" }, status: { type: "string" } }, required: ["year"] },
};
const PAID: Resource = { _id: "paid", query: { status: "paid" }, sort: "total" };
const SINCE: Resource = {
  _id: "since",
  query: { at: { "@gte": "{{since}}" } },
  params: { type: "object", properties: { since: { type: "string", format: "date-time", estype: "date" } }, required: ["since"] },
};

interface Rig {
  server: CrudServer;
  mcp: McpTools;
  /** Every OperationRequest the engine received through the Server `mcp` was made from. */
  seen: OperationRequest[];
  call(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
}

type Engine = (request: OperationRequest, real: CrudServer) => OperationResult | Promise<OperationResult>;

function rig(options: { mcp?: McpToolsOptions; views?: ViewsOptions; engine?: Engine; seed?: boolean; customParams?: string[] } = {}): Rig {
  const provider = createMemoryProvider({ collections: { orders: {}, events: {}, customers: {} }, pipeline: true });
  if (options.seed !== false) {
    provider.testing.seed("orders", ORDERS);
    provider.testing.seed("events", EVENTS);
  }
  const real = createCrudServer({ provider, extensions: [schema(), views(options.views), metadata()], ...(options.customParams !== undefined ? { customParams: options.customParams } : {}) });
  const seen: OperationRequest[] = [];
  const server: CrudServer = {
    ...real,
    execute: async (request) => {
      seen.push(request);
      return options.engine === undefined ? real.execute(request) : options.engine(request, real);
    },
  };
  const mcp = createMcpTools(server, options.mcp);
  return { server, mcp, seen, call: (name, args) => mcp.callTool(name, args) };
}

/** A Server without the Views extension. */
function withoutViews(options: McpToolsOptions = {}): McpTools {
  const provider = createMemoryProvider({ collections: { orders: {} } });
  return createMcpTools(createCrudServer({ provider, extensions: [schema(), metadata()] }), options);
}

function ok(result: CallToolResult): unknown {
  assert.equal(result.isError, false, JSON.stringify(result.structuredContent));
  return result.structuredContent;
}

function problem(result: CallToolResult): { code: string; detail: string; [member: string]: unknown } {
  assert.equal(result.isError, true, JSON.stringify(result.structuredContent));
  return result.structuredContent as { code: string; detail: string };
}

const ids = (result: CallToolResult): unknown[] => (ok(result) as Resource[]).map((resource) => resource._id);

async function rejection(promise: Promise<unknown>): Promise<McpProtocolError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof McpProtocolError, String(error));
    return error;
  }
  throw new assert.AssertionError({ message: "expected a rejection" });
}

const byName = (tools: readonly Tool[]): Record<string, Tool> => Object.fromEntries(tools.map((tool) => [tool.name, tool]));
const args = (tool: Tool): string[] => Object.keys(tool.inputSchema.properties).sort();
const LIST_ARGUMENTS = ["cursor", "fields", "limit", "offset", "page", "query", "sort"];

/** Creates View Resources on `<collection>/@views` through the generic tool (MCP_VIEWS_COLLECTION). */
async function create(rigged: Rig, resources: Resource | Resource[], collection = "orders"): Promise<void> {
  ok(await rigged.call("crud.create", { collection: `${collection}/@views`, resources }));
}

describe("crud.listByView (MCP_TOOLS, MCP_ARGS_FORMATS, MCP_ARGS_ECSON)", () => {
  test("runs the View with the viewParams; the Client's sort, page and Search Query combine with it", async () => {
    const r = rig();
    await create(r, [BY_YEAR, PAID]);
    assert.deepEqual(ids(await r.call("crud.listByView", { collection: "orders", view: "by-year", viewParams: { year: 2026 } })), ["o3", "o1", "o2"]);
    // The Client's sort orders only the ties of the View's (VIEW_COMBO_SORT); the page counts the combined items.
    assert.deepEqual(ids(await r.call("crud.listByView", { collection: "orders", view: "by-year", viewParams: { year: 2026 }, sort: "-total", limit: 2 })), ["o3", "o1"]);
    assert.deepEqual(ids(await r.call("crud.listByView", { collection: "orders", view: "paid", query: { month: "jan" } })), ["o1", "o2"]);
    const request = r.seen.at(-1) as OperationRequest;
    assert.equal(request.operation, "listByView");
    assert.equal(request.collection, "orders");
    assert.equal(request.view, "paid");
  });

  test("a View without params runs without viewParams", async () => {
    const r = rig();
    await create(r, PAID);
    assert.deepEqual(ids(await r.call("crud.listByView", { collection: "orders", view: "paid" })), ["o1", "o4", "o2"]);
  });

  test("viewParams is decoded as ECSON: a {$date} reaches the template as the Date of its ISO string", async () => {
    const r = rig();
    await create(r, SINCE, "events");
    const viaEcson = await r.call("crud.listByView", { collection: "events", view: "since", viewParams: { since: { $date: "2026-06-01T00:00:00.000Z" } } });
    assert.deepEqual(ids(viaEcson), ["e2", "e3"]);
    const sent = (r.seen.at(-1) as OperationRequest).viewParams as { since: unknown };
    assert.ok(sent.since instanceof Date);
    // The ISO string is converted by the engine to the same Date (VIEW_PARAMS_CONVERT).
    assert.deepEqual(ids(await r.call("crud.listByView", { collection: "events", view: "since", viewParams: { since: "2026-06-01T00:00:00.000Z" } })), ["e2", "e3"]);
  });

  test("viewParams that ECSON cannot read is INVALID_INPUT, and the engine is not asked", async () => {
    const r = rig();
    await create(r, BY_YEAR);
    const before = r.seen.length;
    const error = problem(await r.call("crud.listByView", { collection: "orders", view: "by-year", viewParams: { year: { $date: "not a date" } } }));
    assert.equal(error.code, "INVALID_INPUT");
    assert.equal(r.seen.length, before);
  });

  test("a view that is not a string and viewParams that is not an object are INVALID_INPUT, before the engine runs", async () => {
    const r = rig();
    await create(r, BY_YEAR);
    const before = r.seen.length;
    for (const view of [3, null, true, ["by-year"], { name: "by-year" }]) {
      assert.equal(problem(await r.call("crud.listByView", { collection: "orders", view })).code, "INVALID_INPUT", JSON.stringify(view));
    }
    for (const viewParams of [[2026], "year=2026", 7, null]) {
      assert.equal(problem(await r.call("crud.listByView", { collection: "orders", view: "by-year", viewParams })).code, "INVALID_INPUT", JSON.stringify(viewParams));
    }
    assert.equal(r.seen.length, before);
  });

  test("a missing view is INVALID_INPUT; an unknown View is the engine's NOT_FOUND (target view)", async () => {
    const r = rig();
    assert.match(problem(await r.call("crud.listByView", { collection: "orders" })).detail, /view/);
    const missing = problem(await r.call("crud.listByView", { collection: "orders", view: "nope" }));
    assert.equal(missing.code, "NOT_FOUND");
    assert.equal(missing.target, "view");
  });

  test("an invalid parameter is the engine's INVALID_INPUT with data.errors (VIEW_PARAMS_VALIDATE)", async () => {
    const r = rig();
    await create(r, BY_YEAR);
    const error = problem(await r.call("crud.listByView", { collection: "orders", view: "by-year", viewParams: { year: "2026" } }));
    assert.equal(error.code, "INVALID_INPUT");
    assert.ok(Array.isArray(error.errors) && error.errors.length > 0);
  });

  test("arguments of other tools are ignored with PARAM_IGNORED", async () => {
    const r = rig();
    await create(r, PAID);
    const result = await r.call("crud.listByView", { collection: "orders", view: "paid", resources: [] });
    ok(result);
    const warnings = (result._meta?.["dev.lingodata/crud.warnings"] ?? []) as { code: string; parameter: string }[];
    assert.deepEqual(warnings.map((warning) => [warning.code, warning.parameter]), [["PARAM_IGNORED", "resources"]]);
  });

  test("the Collection tool orders.listByView maps the same arguments", async () => {
    const r = rig({ mcp: { collectionTools: ["orders"] } });
    await create(r, BY_YEAR);
    assert.deepEqual(ids(await r.call("orders.listByView", { view: "by-year", viewParams: { year: 2025 } })), ["o4"]);
    assert.equal(problem(await r.call("orders.listByView", { view: 1 })).code, "INVALID_INPUT");
    assert.equal(r.seen.at(-1)?.collection, "orders");
  });
});

describe("the generic tools on <collection>/@views (MCP_VIEWS_COLLECTION)", () => {
  test("crud.list and crud.create run on the Views of a Collection; the View name is the ID", async () => {
    const r = rig();
    await create(r, [BY_YEAR, PAID]);
    assert.deepEqual(ids(await r.call("crud.list", { collection: "orders/@views", fields: "_id,description", sort: "_id" })), ["by-year", "paid"]);
    const got = ok(await r.call("crud.get", { collection: "orders/@views", id: "by-year" })) as Resource;
    assert.equal(got.description, "Orders of a year");
    assert.equal(r.seen.at(-1)?.collection, "orders/@views");
  });

  test("the collection argument of the generic tools mentions <collection>/@views with Views, not without", async () => {
    const withViews = byName(await rig().mcp.listTools());
    for (const name of ["crud.get", "crud.list", "crud.create", "crud.delete"]) {
      assert.match((withViews[name] as Tool).inputSchema.properties.collection?.description as string, /<collection>\/@views/, name);
    }
    const without = byName(await withoutViews().listTools());
    assert.doesNotMatch(without["crud.get"]?.inputSchema.properties.collection?.description as string, /@views/);
  });
});

describe("crud.views.* (MCP_VIEWS_TOOLS)", () => {
  const NAMES = ["crud.views.get", "crud.views.list", "crud.views.create", "crud.views.clone", "crud.views.patch", "crud.views.replace", "crud.views.delete"];

  test("tools/list has them after crud.schema.*, with a required collection argument and the annotations of their twins", async () => {
    const tools = await rig().mcp.listTools();
    const names = tools.map((tool) => tool.name);
    assert.deepEqual(names.slice(names.indexOf("crud.views.get")), NAMES);
    assert.equal(names.indexOf("crud.views.get"), names.indexOf("crud.schema.delete") + 1);
    assert.ok(!names.includes("crud.views.listByView"));
    const by = byName(tools);
    for (const name of NAMES) {
      const tool = by[name] as Tool;
      const twin = by[name.replace("crud.views.", "crud.")] as Tool;
      assert.ok(tool.inputSchema.required.includes("collection"), name);
      assert.match(tool.inputSchema.properties.collection?.description as string, /Views/, name);
      assert.deepEqual(args(tool), args(twin).filter((argument) => argument !== "derive"), name);
      assert.deepEqual(tool.annotations, twin.annotations, name);
      assert.ok(!("outputSchema" in tool), name);
    }
    assert.ok(!("derive" in (by["crud.views.create"] as Tool).inputSchema.properties));
  });

  test("a Server without the Views extension has none; they follow crud.schema.* and precede the Collection tools", async () => {
    assert.ok(!(await withoutViews().listTools()).some((tool) => tool.name.startsWith("crud.views.")));
    const names = (await rig({ mcp: { collectionTools: ["orders"] } }).mcp.listTools()).map((tool) => tool.name);
    assert.ok(names.indexOf("crud.views.delete") < names.indexOf("orders.get"));
  });

  test("crud.views.create, .list, .get, .patch, .clone, .replace and .delete run on <collection>/@views", async () => {
    const r = rig();
    ok(await r.call("crud.views.create", { collection: "orders", resources: [PAID, BY_YEAR] }));
    assert.equal(r.seen.at(-1)?.collection, "orders/@views");
    assert.deepEqual(ids(await r.call("crud.views.list", { collection: "orders", sort: "_id" })), ["by-year", "paid"]);
    assert.equal((ok(await r.call("crud.views.get", { collection: "orders", id: "paid" })) as Resource).sort, "total");
    ok(await r.call("crud.views.patch", { collection: "orders", id: "paid", patch: { description: "Paid" }, patchFormat: "merge-patch" }));
    assert.equal((ok(await r.call("crud.views.get", { collection: "orders", id: "paid" })) as Resource).description, "Paid");
    ok(await r.call("crud.views.clone", { collection: "orders", id: "paid", newId: "paid-copy" }));
    ok(await r.call("crud.views.replace", { collection: "orders", id: "paid-copy", resource: { _id: "paid-copy", query: { status: "open" } } }));
    assert.deepEqual(ids(await r.call("crud.listByView", { collection: "orders", view: "paid-copy" })), ["o3"]);
    ok(await r.call("crud.views.delete", { collection: "orders", id: "paid-copy" }));
    assert.deepEqual(ids(await r.call("crud.views.list", { collection: "orders", sort: "_id" })), ["by-year", "paid"]);
    assert.equal(r.seen.at(-1)?.collection, "orders/@views");
  });

  test("collection is required; the Views of a Collection that does not exist are NOT_FOUND (target collection)", async () => {
    const r = rig();
    assert.match(problem(await r.call("crud.views.list", {})).detail, /collection/);
    const error = problem(await r.call("crud.views.list", { collection: "missing" }));
    assert.equal(error.code, "NOT_FOUND");
    assert.equal(error.target, "collection");
  });

  test("the View checks of the engine apply: a View whose name is the ID of a Resource is a CONFLICT", async () => {
    const r = rig();
    assert.equal(problem(await r.call("crud.views.create", { collection: "orders", resources: { _id: "o1", query: { a: 1 } } })).code, "CONFLICT");
    assert.equal(r.seen.length > 0, true);
  });

  test("they do not exist for a Server without Views: unknown tool", async () => {
    const mcp = withoutViews();
    assert.equal((await rejection(mcp.callTool("crud.views.list", { collection: "orders" }))).code, -32602);
  });
});

describe("a tool per View (MCP_VIEW_TOOLS)", () => {
  const rigged = async (options: Parameters<typeof rig>[0] = {}): Promise<Rig> => {
    const r = rig({ mcp: { viewTools: ["orders"] }, ...options });
    await create(r, [BY_YEAR, PAID]);
    return r;
  };

  test("tools/list adds <collection>.<view> after the other tools: compiled params, then the list arguments", async () => {
    const r = await rigged();
    const tools = await r.mcp.listTools();
    const names = tools.map((tool) => tool.name);
    assert.deepEqual(names.slice(-2), ["orders.by-year", "orders.paid"]);
    const tool = byName(tools)["orders.by-year"] as Tool;
    assert.equal(tool.title, "View by-year of orders");
    assert.match(tool.description, /by-year/);
    assert.doesNotMatch(tool.description, /Orders of a year/); // MCP_TOOLS_USER_TEXT: the View's description is left out by default
    assert.deepEqual(args(tool), ["status", "year", ...LIST_ARGUMENTS].sort());
    assert.deepEqual(tool.inputSchema.properties.year, { type: "integer" });
    assert.deepEqual(tool.inputSchema.required, ["year"]);
    assert.deepEqual(tool.annotations, { readOnlyHint: true });
    assert.ok(!("outputSchema" in tool));
    assert.ok(!("additionalProperties" in tool.inputSchema));
    const plain = byName(tools)["orders.paid"] as Tool;
    assert.deepEqual(args(plain), LIST_ARGUMENTS);
    assert.deepEqual(plain.inputSchema.required, []);
    assert.deepEqual(plain.annotations, { readOnlyHint: true });
  });

  test("the compiled schema of a date parameter is the one ESType compiled, copied (nothing shared between calls)", async () => {
    const r = rig({ mcp: { viewTools: ["events"] } });
    await create(r, SINCE, "events");
    const first = byName(await r.mcp.listTools())["events.since"] as Tool;
    const since = first.inputSchema.properties.since as Record<string, unknown>;
    assert.ok(!("estype" in since)); // MCP_TOOLS_USER_TEXT: keywords of other vocabularies are left out by default
    assert.ok(Array.isArray(since.oneOf));
    (since.oneOf as unknown[]).length = 0;
    assert.equal(((byName(await r.mcp.listTools())["events.since"] as Tool).inputSchema.properties.since?.oneOf as unknown[]).length, 2);
  });

  test("userText include puts the View's description and the annotations of its params into the tool (MCP_TOOLS_USER_TEXT, D327)", async () => {
    const annotated = { ...BY_YEAR, _id: "annotated", params: { type: "object", properties: { year: { type: "integer", description: "The year.", examples: [2026], $comment: "c" } }, required: ["year"] } };
    for (const userText of ["omit", "include"] as const) {
      const r = rig({ mcp: { viewTools: ["orders"], userText } });
      await create(r, [annotated]);
      const tool = byName(await r.mcp.listTools())["orders.annotated"] as Tool;
      if (userText === "omit") {
        assert.doesNotMatch(tool.description, /Orders of a year/);
        assert.deepEqual(tool.inputSchema.properties.year, { type: "integer" });
      } else {
        assert.match(tool.description, /Orders of a year/);
        assert.deepEqual(tool.inputSchema.properties.year, { type: "integer", description: "The year.", examples: [2026], $comment: "c" });
      }
      // Either way the tool takes the same arguments.
      assert.deepEqual(tool.inputSchema.required, ["year"]);
      assert.equal((await r.call("orders.annotated", { year: 2026 })).isError, false);
    }
  });

  test("tools of several Collections follow viewTools, then the order of the Views; also without collectionTools", async () => {
    const r = rig({ mcp: { viewTools: ["events", "orders", "events"] } });
    await create(r, [PAID, BY_YEAR]);
    await create(r, SINCE, "events");
    const names = (await r.mcp.listTools()).map((tool) => tool.name);
    assert.deepEqual(names.slice(-3), ["events.since", "orders.by-year", "orders.paid"]);
    assert.ok(!names.includes("orders.get"));
  });

  test("a Collection with no Views, and a Collection that does not exist, give no tool", async () => {
    const r = rig({ mcp: { viewTools: ["customers", "missing"] } });
    const names = (await r.mcp.listTools()).map((tool) => tool.name);
    assert.ok(!names.some((name) => name.startsWith("customers.") || name.startsWith("missing.")));
  });

  test("a View named like a tool suffix gets no tool, nor does a View with a parameter named like a list argument (S77)", async () => {
    const r = rig({ mcp: { viewTools: ["orders"], collectionTools: ["orders"] } });
    await create(r, [
      { _id: "list", query: { status: "paid" } },
      { _id: "listByView", query: { status: "paid" } },
      { _id: "delete", query: { status: "paid" } },
      { _id: "limited", query: { year: "{{limit}}" }, params: { type: "object", properties: { limit: { type: "integer" } } } },
      { _id: "sorted", query: { year: "{{sort}}" }, params: { type: "object", properties: { sort: { type: "string" } } } },
      PAID,
    ]);
    const names = (await r.mcp.listTools()).map((tool) => tool.name);
    assert.deepEqual(names.slice(names.indexOf("orders.paid")), ["orders.paid"]);
    assert.equal(names.filter((name) => name === "orders.list").length, 1);
    assert.ok(!names.includes("orders.limited") && !names.includes("orders.sorted"));
    // The static tool of that name stays the Collection's own.
    const list = byName(await r.mcp.listTools())["orders.list"] as Tool;
    assert.ok(!("view" in list.inputSchema.properties));
    assert.deepEqual(ids(await r.call("orders.list", { limit: 1, sort: "_id" })), ["o1"]);
  });

  test("a View with a parameter named like a Server Custom Parameter gets no tool (MCP_ARGS_CUSTOM, S77); the Custom Parameter stays one", async () => {
    const r = rig({ mcp: { viewTools: ["orders"] }, customParams: ["tenant"] });
    await create(r, [{ _id: "w", query: { status: "{{tenant}}" }, params: { type: "object", properties: { tenant: { type: "string" } } } }, PAID]);
    assert.deepEqual((await r.mcp.listTools()).map((tool) => tool.name).filter((name) => name.startsWith("orders.")), ["orders.paid"]);
    assert.equal((await rejection(r.call("orders.w", { tenant: "acme" }))).code, -32602);
    ok(await r.call("orders.paid", { tenant: "acme" }));
    assert.deepEqual((r.seen.at(-1) as OperationRequest).params?.custom, { tenant: "acme" });
  });

  test("a View whose tool name would pass 128 characters gets no tool; the call is an unknown tool", async () => {
    const long = "v".repeat(125);
    const r = rig({ mcp: { viewTools: ["orders"] } });
    await create(r, [{ _id: long, query: { status: "paid" } }, PAID]);
    assert.deepEqual((await r.mcp.listTools()).map((tool) => tool.name).filter((name) => name.startsWith("orders.")), ["orders.paid"]);
    assert.equal((await rejection(r.call(`orders.${long}`, {}))).code, -32602);
  });

  test("calling orders.by-year with the parameters and list arguments runs the View", async () => {
    const r = await rigged();
    assert.deepEqual(ids(await r.call("orders.by-year", { year: 2026 })), ["o3", "o1", "o2"]);
    assert.deepEqual(ids(await r.call("orders.by-year", { year: 2026, limit: 2, sort: "-total" })), ["o3", "o1"]);
    assert.deepEqual(ids(await r.call("orders.by-year", { year: 2026, query: { status: "open" } })), ["o3"]);
    const request = r.seen.at(-1) as OperationRequest;
    assert.equal(request.operation, "listByView");
    assert.equal(request.collection, "orders");
    assert.equal(request.view, "by-year");
    assert.deepEqual(request.viewParams, { year: 2026 });
    assert.deepEqual(request.params, undefined);
    assert.deepEqual(ids(await r.call("orders.paid", {})), ["o1", "o4", "o2"]);
    assert.deepEqual(ids(await r.call("orders.paid", undefined)), ["o1", "o4", "o2"]);
  });

  test("the parameters are ECSON, as viewParams is", async () => {
    const r = rig({ mcp: { viewTools: ["events"] } });
    await create(r, SINCE, "events");
    assert.deepEqual(ids(await r.call("events.since", { since: { $date: "2026-06-01T00:00:00.000Z" } })), ["e2", "e3"]);
    assert.ok(((r.seen.at(-1) as OperationRequest).viewParams as { since: unknown }).since instanceof Date);
    assert.deepEqual(ids(await r.call("events.since", { since: "2026-09-01T00:00:00.000Z" })), ["e3"]);
    assert.equal(problem(await r.call("events.since", { since: { $date: "not a date" } })).code, "INVALID_INPUT");
  });

  test("a missing required parameter and a value of the wrong type are the engine's INVALID_INPUT", async () => {
    const r = await rigged();
    assert.equal(problem(await r.call("orders.by-year", {})).code, "INVALID_INPUT");
    assert.equal(problem(await r.call("orders.by-year", { year: "2026" })).code, "INVALID_INPUT");
  });

  test("an unknown argument is PARAM_IGNORED, and is not a View parameter", async () => {
    const r = await rigged();
    const result = await r.call("orders.by-year", { year: 2026, color: "red", view: "paid", viewParams: { year: 1 } });
    assert.deepEqual(ids(result), ["o3", "o1", "o2"]);
    const warnings = (result._meta?.["dev.lingodata/crud.warnings"] ?? []) as { code: string; parameter: string }[];
    assert.deepEqual(warnings.map((warning) => [warning.code, warning.parameter]).sort(), [["PARAM_IGNORED", "color"], ["PARAM_IGNORED", "view"], ["PARAM_IGNORED", "viewParams"]]);
    assert.deepEqual((r.seen.at(-1) as OperationRequest).viewParams, { year: 2026 });
  });

  test("a list argument of the wrong type is INVALID_INPUT (MCP_ARGS_FORMATS)", async () => {
    const r = await rigged();
    assert.equal(problem(await r.call("orders.by-year", { year: 2026, limit: "2" })).code, "INVALID_INPUT");
  });

  test("the View is read on every call: a View created after tools/list is callable, one deleted is an unknown tool", async () => {
    const r = await rigged();
    assert.equal((await rejection(r.call("orders.later", {}))).code, -32602);
    await create(r, { _id: "later", query: { status: "open" } });
    assert.deepEqual(ids(await r.call("orders.later", {})), ["o3"]);
    assert.ok((await r.mcp.listTools()).some((tool) => tool.name === "orders.later"));
    ok(await r.call("crud.views.delete", { collection: "orders", id: "later" }));
    assert.equal((await rejection(r.call("orders.later", {}))).code, -32602);
  });

  test("a View that does not exist, a Collection not in viewTools and a name that is not <collection>.<view> are -32602", async () => {
    const r = await rigged();
    const missing = await rejection(r.call("orders.nope", {}));
    assert.equal(missing.code, -32602);
    assert.match(missing.message, /Unknown tool: orders\.nope/);
    await create(r, PAID, "events");
    assert.equal((await rejection(r.call("events.paid", {}))).code, -32602);
    for (const name of ["orders.", "orders", ".paid", "orders.paid.x", "orders.@views", "crud.paid", "orders.Not A Slug"]) {
      assert.equal((await rejection(r.call(name, {}))).code, -32602, name);
    }
  });

  test("a Collection that is also in collectionTools keeps its static tools", async () => {
    const r = rig({ mcp: { viewTools: ["orders"], collectionTools: ["orders"] } });
    await create(r, PAID);
    assert.deepEqual(ids(await r.call("orders.paid", {})), ["o1", "o4", "o2"]);
    assert.equal((ok(await r.call("orders.get", { id: "o1" })) as Resource)._id, "o1");
  });

  test("the unknown-tool check is a single `get` of the View with compiledViews", async () => {
    const r = await rigged();
    r.seen.length = 0;
    ok(await r.call("orders.paid", {}));
    assert.deepEqual(r.seen.map((request) => [request.operation, request.collection]), [["get", "orders/@views"], ["listByView", "orders"]]);
    assert.equal(r.seen[0]?.id, "paid");
    assert.equal(r.seen[0]?.params?.compiledViews, true);
  });

  test("tools/list reads every page of the Views, with compiledViews", async () => {
    const pages: Record<string, { resources: Resource[]; compiled: Record<string, unknown>; next?: string }> = {
      first: { resources: [{ _id: "a" }], compiled: { a: {} }, next: "p2" },
      p2: { resources: [{ _id: "b", params: {} }], compiled: { b: { params: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] } } }, next: "p3" },
      p3: { resources: [{ _id: "c" }], compiled: { c: {} } },
    };
    const r = rig({
      mcp: { viewTools: ["orders"] },
      engine: (request, real) => {
        if (request.collection !== "orders/@views") return real.execute(request);
        const page = pages[request.params?.cursor ?? "first"] as (typeof pages)[string];
        const meta = { representation: "ecson", specs: {}, correlationId: "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90", warnings: [], annotations: { compiledViews: page.compiled }, ...(page.next === undefined ? {} : { nextCursor: page.next }) };
        return { ok: true, resources: page.resources, meta } as OperationResult;
      },
    });
    const tools = byName(await r.mcp.listTools());
    assert.deepEqual(Object.keys(tools).filter((name) => name.startsWith("orders.")), ["orders.a", "orders.b", "orders.c"]);
    assert.deepEqual((tools["orders.b"] as Tool).inputSchema.required, ["n"]);
    const listing = r.seen.filter((request) => request.collection === "orders/@views");
    assert.deepEqual(listing.map((request) => request.params?.cursor), [undefined, "p2", "p3"]);
    assert.ok(listing.every((request) => request.operation === "list" && request.params?.compiledViews === true));
  });

  test("tools/list follows offset pages of the real engine (hasNext without a cursor): every View gets its tool (D164)", async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ _id: `v${String(i).padStart(2, "0")}`, query: {} }));
    for (const limits of [{ maxLimit: 10 }, { defaultLimit: 10 }, {}]) {
      const server = createCrudServer({ provider: createMemoryProvider({ collections: { orders: {} } }), limits, extensions: [schema(), views({ views: { orders: many } }), metadata()] });
      const tools = await createMcpTools(server, { viewTools: ["orders"] }).listTools();
      assert.deepEqual(tools.map((tool) => tool.name).filter((name) => name.startsWith("orders.")).sort(), many.map((view) => `orders.${view._id}`), JSON.stringify(limits));
    }
  });

  test("an engine that always reports another page (offset ignored, or a fresh cursor each time) stops at the page cap: no View tool, the other tools stay", async () => {
    for (const kind of ["offset", "cursor"] as const) {
      let calls = 0;
      const r = rig({
        mcp: { viewTools: ["orders"], collectionTools: ["orders"] },
        engine: async (request, real) => {
          if (request.collection !== "orders/@views" || request.operation !== "list") return real.execute(request);
          calls++;
          const page = await real.execute({ ...request, params: { ...request.params, offset: undefined, cursor: undefined } });
          if (!page.ok) return page;
          return kind === "offset" ? { ...page, meta: { ...page.meta, hasNext: true, limit: 1 } } : { ...page, meta: { ...page.meta, nextCursor: `c${calls}` } };
        },
      });
      await create(r, PAID);
      const names = (await r.mcp.listTools()).map((tool) => tool.name);
      assert.ok(names.includes("orders.get"), kind);
      assert.ok(!names.includes("orders.paid"), kind);
      assert.equal(calls, 1000, kind);
    }
  });

  test("when listing the Views fails, tools/list still answers with the other tools and no View tool", async () => {
    const fail = (kind: "result" | "throw" | "page"): Rig =>
      rig({
        mcp: { viewTools: ["orders"], collectionTools: ["orders"] },
        engine: async (request, real) => {
          if (request.collection !== "orders/@views") return real.execute(request);
          if (kind === "throw") throw new Error("boom");
          if (kind === "page" && request.params?.cursor === undefined) {
            const first = await real.execute(request);
            return first.ok ? { ...first, meta: { ...first.meta, nextCursor: "second" } } : first;
          }
          return { ok: false, error: new CrudError("INTERNAL", "boom"), meta: { representation: "ecson", specs: {}, correlationId: "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90", warnings: [] } };
        },
      });
    for (const kind of ["result", "throw", "page"] as const) {
      const r = fail(kind);
      await create(r, PAID).catch(() => undefined);
      const names = (await r.mcp.listTools()).map((tool) => tool.name);
      assert.ok(names.includes("crud.listByView") && names.includes("orders.get"), kind);
      assert.ok(!names.includes("orders.paid"), kind);
    }
  });

  test("a failing Views listing of one Collection leaves the View tools of the others", async () => {
    const r = rig({
      mcp: { viewTools: ["orders", "events"] },
      engine: (request, real) => (request.collection === "orders/@views" && request.operation === "list" ? { ok: false, error: new CrudError("INTERNAL", "boom"), meta: { representation: "ecson", specs: {}, correlationId: "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90", warnings: [] } } : real.execute(request)),
    });
    await create(r, SINCE, "events");
    const names = (await r.mcp.listTools()).map((tool) => tool.name);
    assert.ok(names.includes("events.since"));
    assert.ok(!names.some((name) => name.startsWith("orders.")));
  });

  test("a call when reading the View fails is an unknown tool, never an error of the engine", async () => {
    const r = rig({
      mcp: { viewTools: ["orders"] },
      engine: (request, real) => {
        if (request.operation === "get" && request.collection === "orders/@views") throw new Error("boom");
        return real.execute(request);
      },
    });
    assert.equal((await rejection(r.call("orders.paid", {}))).code, -32602);
  });

  test("a Server without the Views extension lists no View tool, whatever viewTools says", async () => {
    const mcp = withoutViews({ viewTools: ["orders"] });
    assert.deepEqual((await mcp.listTools()).map((tool) => tool.name).filter((name) => name.startsWith("orders.")), []);
    assert.equal((await rejection(mcp.callTool("orders.paid", {}))).code, -32602);
  });

  test("params that declare $defs keep them: the definitions move to the root of the inputSchema", async () => {
    const r = rig({
      mcp: { viewTools: ["orders"] },
      engine: (request, real) => {
        if (request.collection !== "orders/@views") return real.execute(request);
        const params = { type: "object", properties: { range: { $ref: "#/$defs/range" } }, $defs: { range: { type: "integer" } } };
        const meta = { representation: "ecson", specs: {}, correlationId: "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90", warnings: [], annotations: { compiledViews: { ranged: { params } } } };
        return { ok: true, resources: [{ _id: "ranged" }], meta } as OperationResult;
      },
    });
    const tool = byName(await r.mcp.listTools())["orders.ranged"] as Tool;
    assert.deepEqual(tool.inputSchema.properties.range, { $ref: "#/$defs/range" });
    assert.deepEqual((tool.inputSchema as unknown as { $defs: unknown }).$defs, { range: { type: "integer" } });
  });

  test("it works through JSON-RPC: tools/list and tools/call", async () => {
    const r = await rigged();
    const request = (method: string, params: Record<string, unknown>): Record<string, unknown> => ({ jsonrpc: "2.0", id: 1, method, params: { _meta: META, ...params } });
    const list = (await r.mcp.handle(request("tools/list", {}))) as { result: { tools: Tool[] } };
    assert.ok(list.result.tools.some((tool) => tool.name === "orders.by-year"));
    const called = (await r.mcp.handle(request("tools/call", { name: "orders.by-year", arguments: { year: 2025 } }))) as { result: CallToolResult };
    assert.deepEqual(ids(called.result), ["o4"]);
    const unknown = (await r.mcp.handle(request("tools/call", { name: "orders.nope", arguments: {} }))) as { error: { code: number } };
    assert.equal(unknown.error.code, -32602);
  });
});

describe("viewTools (configuration)", () => {
  test("every entry must be a Slug that is not crud; anything else is a TypeError", () => {
    const server = rig().server;
    for (const bad of ["", "a b", "orders/@views", "@schema", "a.b", "crud", 3, null]) {
      assert.throws(() => createMcpTools(server, { viewTools: [bad as string] }), TypeError, String(bad));
    }
    assert.throws(() => createMcpTools(server, { viewTools: "orders" as unknown as string[] }), TypeError);
    assert.doesNotThrow(() => createMcpTools(server, { viewTools: [] }));
    assert.doesNotThrow(() => createMcpTools(server, { viewTools: ["orders", "orders"] }));
    // Validated also by a Server without Views, so a configuration error does not depend on the Server.
    assert.throws(() => createMcpTools(withoutViewsServer(), { viewTools: ["a b"] }), TypeError);
  });

  test("a Collection name that leaves no room for a View name in 128 characters is a TypeError", () => {
    assert.throws(() => createMcpTools(rig().server, { viewTools: ["a".repeat(127)] }), TypeError);
    assert.doesNotThrow(() => createMcpTools(rig().server, { viewTools: ["a".repeat(100)] }));
  });
});

function withoutViewsServer(): CrudServer {
  return createCrudServer({ provider: createMemoryProvider({ collections: { orders: {} } }), extensions: [schema(), metadata()] });
}
