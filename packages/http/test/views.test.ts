// The Views extension over HTTP (HTTP sections 2.1, 2.5 and 3.3, D163): the precedence of a View name over a Resource
// ID, the View parameters of the query string, the `describedby` link of a View with a `schema`, the raw compiled
// schema of a View and the endpoints of `/:collection/@views`. The engine is the real one: memory, Schema and Views.
import { createCrudServer, UNQUERY_JSON, UNQUERY_SQL } from "@crud-api/core";
import type { CrudServer, OperationRequest, Resource } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";
import { views } from "@crud-api/views";
import { createFetchHandler } from "../src/index.ts";
import { parseLinks } from "../src/headers.ts";
import { toOperationRequest } from "../src/request.ts";
import type { HttpOptions, HttpRequestMapping } from "../src/request.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const ORIGIN = "http://api.test";
const SCHEMA_JSON = "application/schema+json";
const CORRELATION = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90";

const ORDERS: readonly Resource[] = [
  { _id: "o1", month: "jan", total: 10, status: "paid", year: 2026 },
  { _id: "o2", month: "jan", total: 20, status: "paid", year: 2026 },
  { _id: "o3", month: "feb", total: 5, status: "open", year: 2026 },
  { _id: "o4", month: "feb", total: 15, status: "paid", year: 2025 },
  { _id: "o5", month: "mar", total: 30, status: "open", year: 2026 },
  { _id: "@home", total: 0 },
];

const at = (iso: string): Date => new Date(iso);
const EVENTS: readonly Resource[] = [
  { _id: "e1", at: at("2026-01-10T00:00:00.000Z") },
  { _id: "e2", at: at("2026-06-10T00:00:00.000Z") },
  { _id: "e3", at: at("2026-09-10T00:00:00.000Z") },
];

/** A View with a parameter and a `schema` (VIEW_PARAMS, VIEW_SCHEMA). */
const BY_YEAR = {
  _id: "by-year",
  queryFormat: UNQUERY_SQL,
  query: "year = {{year}}",
  params: { type: "object", properties: { year: { type: "integer" } }, required: ["year"] },
  schema: { type: "object", properties: { total: { type: "integer" }, status: { type: "string" } } },
};
/** A View without parameters nor `schema`. */
const PAID = { _id: "paid", query: { status: "paid" } };
/** A View whose parameter is an ESType date (VIEW_PARAMS_CONVERT). */
const SINCE = {
  _id: "since",
  query: { at: { "@gte": "{{since}}" } },
  params: { type: "object", properties: { since: { type: "string", format: "date-time", estype: "date" } }, required: ["since"] },
};

interface Rig {
  server: CrudServer;
  handle: (request: Request) => Promise<Response>;
  /** Every request `authorize` saw. */
  authorized: OperationRequest[];
}

interface RigOptions {
  /** Without the Views extension (and without Schema). */
  plain?: boolean;
  /** Refuses requests on `<slug>/@views` (the precedence lookup included). */
  refuseViews?: boolean;
  /** Replaces the default `authorize` (after recording the request). */
  authorize?: (request: OperationRequest) => boolean;
  http?: HttpOptions;
}

/** A Server over memory with `[schema(), views(), metadata()]` and the configuration Views of `orders` and `events`. */
function rig(options: RigOptions = {}): Rig {
  const provider = createMemoryProvider({ collections: { orders: {}, events: {} } });
  provider.testing.seed("orders", ORDERS);
  provider.testing.seed("events", EVENTS);
  const authorized: OperationRequest[] = [];
  const extensions = options.plain === true ? [] : [schema(), views({ views: { orders: [BY_YEAR, PAID], events: [SINCE] } }), metadata()];
  const server = createCrudServer({
    provider,
    extensions,
    authorize: (request) => {
      authorized.push(request);
      if (options.authorize !== undefined) return options.authorize(request);
      return !(options.refuseViews === true && request.collection.endsWith("/@views"));
    },
  });
  return { server, handle: createFetchHandler(server, options.http), authorized };
}

function request(method: string, target: string, headers: Record<string, string> = {}, body?: unknown): Request {
  const init: RequestInit = { method, headers: { "correlation-id": CORRELATION, ...headers } };
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  return new Request(`${ORIGIN}${target}`, init);
}

async function send(r: Rig, method: string, target: string, headers: Record<string, string> = {}, body?: unknown): Promise<Response> {
  return r.handle(request(method, target, headers, body));
}

async function json(response: Response): Promise<unknown> {
  return JSON.parse(await response.text()) as unknown;
}

/** A body without the `_meta` of the Metadata extension. */
function bare(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(bare);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "_meta"));
}

async function idsOf(response: Response): Promise<unknown[]> {
  assert.equal(response.status, 200, await response.clone().text());
  return ((await json(response)) as Resource[]).map((resource) => resource._id);
}

async function mapping(r: Rig, method: string, target: string, headers: Record<string, string> = {}, body?: unknown): Promise<HttpRequestMapping> {
  return toOperationRequest(r.server, request(method, target, headers, body));
}

async function mapped(r: Rig, method: string, target: string, headers: Record<string, string> = {}, body?: unknown): Promise<OperationRequest> {
  const result = await mapping(r, method, target, headers, body);
  if (result.kind !== "operation") assert.fail(`${method} ${target}: expected an operation, got ${result.response.status} ${result.error.code} (${result.error.rule})`);
  return result.operation;
}

async function refused(r: Rig, method: string, target: string, rule: string): Promise<Response> {
  const result = await mapping(r, method, target);
  if (result.kind !== "response") assert.fail(`${method} ${target}: expected an early failure, got ${result.operation.operation}`);
  assert.equal(result.error.code, "INVALID_INPUT");
  assert.equal(result.error.rule, rule, result.error.message);
  assert.equal(result.response.status, 400);
  return result.response;
}

const ACCEPT_JSON = { accept: "application/json" };

describe("the endpoints of /:collection/@views (HTTP_VIEWS_ENDPOINTS)", () => {
  test("list, get, create, clone, patch, replace and delete Views by their name", async () => {
    const r = rig();
    // list: the configuration Views of `orders`, with the `@fields` of the spec's example.
    let response = await send(r, "GET", "/orders/@views?@fields=_id", ACCEPT_JSON);
    assert.deepEqual(await json(response), [{ _id: "by-year" }, { _id: "paid" }]);

    // create
    response = await send(r, "POST", "/orders/@views", { "content-type": "application/json", ...ACCEPT_JSON }, { _id: "open", query: { status: "open" } });
    assert.equal(response.status, 201, await response.clone().text());
    assert.equal(response.headers.get("location"), `${ORIGIN}/orders/@views/open`);

    // get
    response = await send(r, "GET", "/orders/@views/open", ACCEPT_JSON);
    assert.deepEqual(bare(await json(response)), { _id: "open", query: { status: "open" } });

    // patchById
    response = await send(r, "PATCH", "/orders/@views/open", { "content-type": "application/merge-patch+json", ...ACCEPT_JSON }, { description: "open orders" });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(bare(await json(response)), [{ _id: "open", query: { status: "open" }, description: "open orders" }]);

    // replaceById
    response = await send(r, "PUT", "/orders/@views/open", { "content-type": "application/json", ...ACCEPT_JSON }, { _id: "open", query: { status: "open" }, sort: "-total" });
    assert.equal(response.status, 200, await response.clone().text());

    // clone
    response = await send(r, "POST", "/orders/@views/open/clone", { "content-type": "application/merge-patch+json", ...ACCEPT_JSON }, { _id: "open-copy" });
    assert.equal(response.status, 201, await response.clone().text());
    assert.equal(response.headers.get("location"), `${ORIGIN}/orders/@views/open-copy`);

    // The stored Views run like the configuration ones.
    assert.deepEqual(await idsOf(await send(r, "GET", "/orders/open-copy", ACCEPT_JSON)), ["o5", "o3"]);

    // patchByQuery, replaceByQuery and deleteByQuery on `/orders/@views`, deleteById on `/orders/@views/:view`.
    response = await send(r, "PATCH", "/orders/@views?_id=open-copy", { "content-type": "application/merge-patch+json", ...ACCEPT_JSON }, { description: "copy" });
    assert.equal(response.status, 200, await response.clone().text());
    response = await send(r, "PUT", "/orders/@views?_id=open-copy", { "content-type": "application/json", ...ACCEPT_JSON }, { query: { status: "open" } });
    assert.equal(response.status, 200, await response.clone().text());
    response = await send(r, "DELETE", "/orders/@views/open", ACCEPT_JSON);
    assert.equal(response.status, 204, await response.clone().text());
    response = await send(r, "DELETE", "/orders/@views?_id=open-copy", ACCEPT_JSON);
    assert.equal(response.status, 204, await response.clone().text());
    assert.deepEqual(await json(await send(r, "GET", "/orders/@views?@fields=_id", ACCEPT_JSON)), [{ _id: "by-year" }, { _id: "paid" }]);
  });

  test("without the Views extension /:collection/@views is 404", async () => {
    const r = rig({ plain: true });
    const response = await send(r, "GET", "/orders/@views");
    assert.equal(response.status, 404);
    assert.equal(((await json(response)) as { target?: string }).target, "collection");
  });
});

describe("a View name takes precedence over a Resource ID (HTTP_PATH_VIEW_PRECEDENCE)", () => {
  test("GET /:collection/:view runs the View, with its parameter and a condition", async () => {
    const r = rig();
    const op = await mapped(r, "GET", "/orders/by-year?year=2026&status=paid");
    assert.equal(op.operation, "listByView");
    assert.equal(op.collection, "orders");
    assert.equal(op.view, "by-year");
    assert.equal(op.id, undefined);
    assert.deepEqual(op.viewParams, { year: 2026 });
    assert.deepEqual(op.query, { filter: { type: "condition", path: ["status"], op: "eq", operand: "paid" } });
    assert.deepEqual(await idsOf(await send(r, "GET", "/orders/by-year?year=2026&status=paid", ACCEPT_JSON)), ["o1", "o2"]);
  });

  test("a listByView response is a list response: 200, Matched-Count, Accept-Query (HTTP_PATH_VIEW_PRECEDENCE, D163)", async () => {
    const r = rig();
    const response = await send(r, "GET", "/orders/by-year?year=2026", ACCEPT_JSON);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("matched-count"), "4");
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.equal(response.headers.get("correlation-id"), CORRELATION);
    assert.match(response.headers.get("accept-query") ?? "", /application\/vnd\.unquery\+json/);
    assert.equal(response.headers.get("warning"), null);
  });

  test("HEAD answers as GET, without content", async () => {
    const r = rig();
    const get = await send(r, "GET", "/orders/by-year?year=2026", ACCEPT_JSON);
    const head = await send(r, "HEAD", "/orders/by-year?year=2026", ACCEPT_JSON);
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.deepEqual([...head.headers.entries()], [...get.headers.entries()]);
  });

  test("QUERY /:collection/:view runs the View with the Search Query of the body", async () => {
    const r = rig();
    const op = await mapped(r, "QUERY", "/orders/by-year?year=2026", { "content-type": UNQUERY_JSON }, '{"status":"open"}');
    assert.equal(op.operation, "listByView");
    assert.deepEqual(op.viewParams, { year: 2026 });
    assert.deepEqual(op.query, { format: UNQUERY_JSON, text: '{"status":"open"}' });
    const response = await send(r, "QUERY", "/orders/by-year?year=2026", { "content-type": UNQUERY_JSON, ...ACCEPT_JSON }, '{"status":"open"}');
    assert.deepEqual(await idsOf(response), ["o3", "o5"]);
  });

  test("the lookup is a get of <collection>/@views limited to _id and params, and nothing of it reaches the response", async () => {
    const r = rig();
    const response = await send(r, "GET", "/orders/by-year?year=2026&@limit=1", ACCEPT_JSON);
    assert.equal(response.status, 200);
    assert.deepEqual(r.authorized[0], { operation: "get", collection: "orders/@views", id: "by-year", params: { fields: ["_id", "params"] }, meta: { correlationId: CORRELATION } });
    assert.equal(r.authorized[1]?.operation, "listByView");
    assert.equal(r.authorized.length, 2);
    assert.equal(response.headers.get("warning"), null);
    assert.equal(response.headers.get("correlation-id"), CORRELATION);
  });

  test("HttpOptions.meta: the lookup and the mapped operation carry the host's meta, so a principal-gated authorize reaches the View", async () => {
    const authorize = (request: OperationRequest) => request.meta?.principal !== undefined;
    const gated = rig({ authorize });
    // Without the option nothing carries a principal: the lookup is refused, then the Resource read too.
    assert.equal((await send(gated, "GET", "/orders/by-year?year=2026")).status, 403);
    assert.deepEqual(gated.authorized.map((request) => request.operation), ["get", "get"]);
    const r = rig({ authorize, http: { meta: async (request) => ({ principal: request.headers.get("x-user") ?? undefined, correlationId: "from-host" }) } });
    assert.deepEqual(await idsOf(await send(r, "GET", "/orders/by-year?year=2026", { ...ACCEPT_JSON, "x-user": "ana" })), ["o1", "o2", "o3", "o5"]);
    assert.deepEqual(r.authorized[0]?.meta, { principal: "ana", correlationId: CORRELATION }); // the request's Correlation ID wins
    assert.equal(r.authorized[1]?.operation, "listByView");
    assert.equal(r.authorized[1]?.meta?.principal, "ana");
    assert.equal(r.authorized[1]?.meta?.correlationId, CORRELATION);
    // Every mapped operation gets it, also without a lookup; the host's Correlation ID applies when the request has none.
    const op = (await toOperationRequest(r.server, new Request(`${ORIGIN}/orders`, { headers: { "x-user": "bia" } }), { meta: (request) => ({ principal: request.headers.get("x-user"), correlationId: "from-host" }) })) as Extract<HttpRequestMapping, { kind: "operation" }>;
    assert.deepEqual(op.operation.meta, { principal: "bia", correlationId: "from-host" });
  });

  test("HttpOptions.meta: a principal that may not run the View gets the Resource's 404, as for any missing ID", async () => {
    // `bob` may read Resources but neither the Views of `orders` nor run them.
    const authorize = (request: OperationRequest) => request.meta?.principal === "ana" || !(request.collection.endsWith("/@views") || request.operation === "listByView");
    const r = rig({ authorize, http: { meta: (request) => ({ principal: request.headers.get("x-user") ?? undefined }) } });
    const asBob = (target: string) => send(r, "GET", target, { ...ACCEPT_JSON, "x-user": "bob" });
    const view = await asBob("/orders/by-year?year=2026");
    const missing = await asBob("/orders/nothing?year=2026");
    assert.equal(view.status, 404);
    assert.equal(missing.status, 404);
    assert.equal(((await json(view)) as { target?: string }).target, "resource");
    assert.deepEqual(await idsOf(await send(r, "GET", "/orders/by-year?year=2026", { ...ACCEPT_JSON, "x-user": "ana" })), ["o1", "o2", "o3", "o5"]);
  });

  test("without a View of that name the segment is a Resource ID", async () => {
    const r = rig();
    const op = await mapped(r, "GET", "/orders/o1");
    assert.equal(op.operation, "get");
    assert.equal(op.id, "o1");
    const response = await send(r, "GET", "/orders/o1", ACCEPT_JSON);
    assert.equal(response.status, 200);
    assert.equal(((await json(response)) as Resource)._id, "o1");
    assert.equal(response.headers.get("warning"), null);
    assert.equal(response.headers.get("accept-query"), null);
    // A missing Resource is the Resource's 404.
    const missing = await send(r, "GET", "/orders/nothing");
    assert.equal(missing.status, 404);
    assert.equal(((await json(missing)) as { target?: string }).target, "resource");
  });

  test("a lookup refused by authorize keeps the Resource ID reading", async () => {
    const r = rig({ refuseViews: true });
    const response = await send(r, "GET", "/orders/o1", ACCEPT_JSON);
    assert.equal(response.status, 200);
    assert.equal(((await json(response)) as Resource)._id, "o1");
    // Even a View name is then a Resource ID.
    assert.equal((await send(r, "GET", "/orders/by-year")).status, 404);
  });

  test("a %40-encoded segment is a Resource ID: it can never name a View (VIEW_SLUG)", async () => {
    const r = rig();
    const response = await send(r, "GET", "/orders/%40home", ACCEPT_JSON);
    assert.equal(response.status, 200);
    assert.equal(((await json(response)) as Resource)._id, "@home");
    // No lookup was needed for a segment that is not a Slug.
    assert.deepEqual(r.authorized.map((request) => request.collection), ["orders"]);
  });

  test("QUERY on a Resource ID stays 405 with the Allow of the Resource endpoint", async () => {
    const r = rig();
    const response = await send(r, "QUERY", "/orders/o1", { "content-type": UNQUERY_JSON }, "{}");
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "GET, HEAD, PATCH, PUT, DELETE");
    // QUERY is not routed to Views when the Server turns the method off.
    const off = rig({ http: { queryMethod: false } });
    assert.equal((await send(off, "QUERY", "/orders/by-year?year=2026", { "content-type": UNQUERY_JSON }, "{}")).status, 405);
  });

  test("other methods on /:collection/:view address the Resource, and reserved or composite paths are not looked up", async () => {
    const r = rig();
    assert.equal((await mapped(r, "DELETE", "/orders/by-year")).operation, "deleteById");
    assert.equal((await mapped(r, "GET", "/orders/@views/by-year")).operation, "get");
    assert.equal((await mapped(r, "GET", "/@schema/by-year")).operation, "get");
    const clone = await mapping(r, "GET", "/orders/by-year/clone");
    assert.equal(clone.kind === "response" ? clone.response.status : 0, 405);
    assert.equal(r.authorized.length, 0);
  });

  test("without the Views extension GET /:collection/:segment is a Resource read", async () => {
    const r = rig({ plain: true });
    assert.equal((await mapped(r, "GET", "/orders/by-year?year=2026")).operation, "get");
    assert.equal((await send(r, "GET", "/orders/by-year")).status, 404);
    assert.equal(r.authorized.every((request) => request.collection === "orders"), true);
  });
});

describe("View parameters in the query string (HTTP_VIEW_PARAMS, HTTP_VIEW_PARAM_VALUES)", () => {
  test("a declared parameter is not a condition; other keys still are", async () => {
    const r = rig();
    const op = await mapped(r, "GET", "/orders/by-year?year=2026");
    assert.deepEqual(op.viewParams, { year: 2026 });
    assert.equal(op.query, null);
    // A key named like a parameter of another View is a condition.
    const paid = await mapped(r, "GET", "/orders/paid?year=2026");
    assert.equal(paid.viewParams, undefined);
    assert.deepEqual(paid.query, { filter: { type: "condition", path: ["year"], op: "eq", operand: 2026 } });
    assert.deepEqual(await idsOf(await send(r, "GET", "/orders/paid?year=2026", ACCEPT_JSON)), ["o1", "o2"]);
    // `@q` filters by a Field named like the parameter.
    assert.deepEqual(await idsOf(await send(r, "GET", '/orders/by-year?year=2026&@q={"month":"jan"}', ACCEPT_JSON)), ["o1", "o2"]);
  });

  test("a value is read as UnQuery reads it: JSON, else text; the engine validates it (VIEW_PARAMS_VALIDATE)", async () => {
    const r = rig();
    assert.deepEqual((await mapped(r, "GET", "/orders/by-year?year=abc")).viewParams, { year: "abc" });
    const response = await send(r, "GET", "/orders/by-year?year=abc");
    assert.equal(response.status, 400);
    assert.equal(((await json(response)) as { code: string }).code, "INVALID_INPUT");
    // A missing required parameter is the engine's failure too.
    assert.equal((await send(r, "GET", "/orders/by-year")).status, 400);
  });

  test("a value that is not an equality, or a parameter given twice, is 400 (HTTP_VIEW_PARAM_VALUES, S80)", async () => {
    const r = rig();
    await refused(r, "GET", "/orders/by-year?year=%3E3", "HTTP_VIEW_PARAM_VALUES");
    await refused(r, "GET", "/orders/by-year?year=!%3D3", "HTTP_VIEW_PARAM_VALUES");
    await refused(r, "GET", "/orders/by-year?year=1&year=2", "HTTP_VIEW_PARAM_VALUES");
    await refused(r, "GET", "/orders/by-year?year=2026&status=paid&year=2026", "HTTP_VIEW_PARAM_VALUES");
    // Text UnQuery refuses as a value (a JSON number that overflows) is 400 under the same rule.
    await refused(r, "GET", "/orders/by-year?year=1e400", "HTTP_VIEW_PARAM_VALUES");
    const response = await send(r, "GET", "/orders/by-year?year=1&year=2");
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("correlation-id"), CORRELATION);
  });

  test("an ISO string reaches an estype date parameter as a Date (VIEW_PARAMS_CONVERT)", async () => {
    const r = rig();
    assert.deepEqual((await mapped(r, "GET", "/events/since?since=2026-06-01T00:00:00Z")).viewParams, { since: "2026-06-01T00:00:00Z" });
    assert.deepEqual(await idsOf(await send(r, "GET", "/events/since?since=2026-06-01T00:00:00Z", ACCEPT_JSON)), ["e2", "e3"]);
    // The ECSON form reads as the Date itself.
    const ecson = `/events/since?since=${encodeURIComponent('{"$date":"2026-06-01T00:00:00.000Z"}')}`;
    const op = await mapped(r, "GET", ecson);
    assert.ok(op.viewParams?.since instanceof Date);
    assert.deepEqual(await idsOf(await send(r, "GET", ecson, ACCEPT_JSON)), ["e2", "e3"]);
  });

  test("an injection attempt in a value is a value (it never changes the query)", async () => {
    const r = rig();
    const target = `/orders/by-year?year=${encodeURIComponent("2026 OR 1 = 1")}`;
    assert.deepEqual((await mapped(r, "GET", target)).viewParams, { year: "2026 OR 1 = 1" });
    assert.equal((await send(r, "GET", target)).status, 400);
  });
});

describe("an object in a View parameter value (VIEW_TEMPLATE_ENCODING, S82)", () => {
  test("?c={\"@eq\":{\"@ne\":\"nobody\"}} is refused, not read as an operator of the View's query", async () => {
    const provider = createMemoryProvider({ collections: { orders: {} } });
    provider.testing.seed("orders", [{ _id: "a1", customer: "alice" }, { _id: "b1", customer: "bob" }]);
    const view = { _id: "by-customer", query: { customer: "{{c}}" }, params: { type: "object", properties: { c: { minLength: 1 } }, required: ["c"] } };
    const handle = createFetchHandler(createCrudServer({ provider, extensions: [schema(), views({ views: { orders: [view] } }), metadata()] }));
    const get = (target: string) => handle(request("GET", target));
    assert.deepEqual(await idsOf(await get("/orders/by-customer?c=alice")), ["a1"]);
    const response = await get(`/orders/by-customer?c=${encodeURIComponent('{"@eq":{"@ne":"nobody"}}')}`);
    assert.equal(response.status, 400, await response.clone().text());
    const body = (await json(response)) as { code: string; detail: string };
    assert.equal(body.code, "INVALID_INPUT");
    assert.match(body.detail, /an object cannot be inserted into a JSON query/);
  });
});

describe("the describedby link of a View (HTTP_VIEW_DESCRIBEDBY)", () => {
  test("a View with a schema links to /:collection/@views/:view, absolute; one without has no link", async () => {
    const r = rig();
    const response = await send(r, "GET", "/orders/by-year?year=2026");
    // The default page size (D334) adds first and last before describedby.
    assert.equal(parseLinks(response.headers.get("link")).describedby, `${ORIGIN}/orders/@views/by-year`);
    assert.equal(parseLinks((await send(r, "GET", "/orders/paid")).headers.get("link")).describedby, undefined);
    const based = rig({ http: { basePath: "/v1" } });
    assert.equal(parseLinks((await send(based, "GET", "/v1/orders/by-year?year=2026")).headers.get("link")).describedby, `${ORIGIN}/v1/orders/@views/by-year`);
  });

  test("pagination links come first and keep the View parameters", async () => {
    const r = rig();
    const response = await send(r, "GET", "/orders/by-year?year=2026&@limit=1&@page=2");
    const links = parseLinks(response.headers.get("link"));
    assert.deepEqual(links, {
      next: `${ORIGIN}/orders/by-year?year=2026&@limit=1&@page=3`,
      prev: `${ORIGIN}/orders/by-year?year=2026&@limit=1&@page=1`,
      first: `${ORIGIN}/orders/by-year?year=2026&@limit=1&@page=1`,
      last: `${ORIGIN}/orders/by-year?year=2026&@limit=1&@page=4`,
      describedby: `${ORIGIN}/orders/@views/by-year`,
    });
    assert.match(response.headers.get("link") ?? "", /rel="last", <[^>]+>; rel="describedby"$/);
    // The next page runs the View with the same parameters.
    assert.deepEqual(await idsOf(await send(r, "GET", "/orders/by-year?year=2026&@limit=1&@page=3", ACCEPT_JSON)), ["o3"]);
  });
});

describe("the raw schema of a View (HTTP_VIEW_SCHEMA_RAW)", () => {
  test("Accept application/schema+json asks for compiledViews, in plain JSON", async () => {
    const r = rig();
    const op = await mapped(r, "GET", "/orders/@views/by-year", { accept: SCHEMA_JSON });
    assert.equal(op.params?.compiledViews, true);
    assert.deepEqual(op.meta?.accept, [{ value: "json", q: 1 }]);
    // Not on the list, nor on another Collection, nor without the preference.
    assert.equal((await mapped(r, "GET", "/orders/@views", { accept: SCHEMA_JSON })).params?.compiledViews, undefined);
    assert.equal((await mapped(r, "GET", "/orders/@views/by-year", { accept: "application/json" })).params?.compiledViews, undefined);
    assert.equal((await mapped(r, "GET", "/orders/@views/by-year", { accept: `${SCHEMA_JSON};q=0.5, application/json` })).params?.compiledViews, undefined);
    assert.equal((await mapped(rig({ plain: true }), "GET", "/orders/@views/by-year", { accept: SCHEMA_JSON })).params?.compiledViews, undefined);
  });

  test("the success response is the compiled schema of the View, labeled application/schema+json", async () => {
    const r = rig();
    const response = await send(r, "GET", "/orders/@views/by-year", { accept: SCHEMA_JSON });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), SCHEMA_JSON);
    assert.equal(response.headers.get("vary"), "Accept");
    const expected = await r.server.execute({ operation: "get", collection: "orders/@views", id: "by-year", params: { compiledViews: true } });
    assert.ok(expected.ok);
    const compiled = (expected.meta.annotations?.compiledViews as Record<string, { schema: unknown }>)["by-year"]?.schema;
    const body = await json(response);
    assert.deepEqual(body, JSON.parse(r.server.codec.stringifyPlain(compiled)));
    assert.deepEqual((body as { properties: object }).properties, BY_YEAR.schema.properties);
    // The Projection of the View does not change the schema sent.
    assert.deepEqual(await json(await send(r, "GET", "/orders/@views/by-year?@fields=_id", { accept: SCHEMA_JSON })), body);
  });

  test("a View without schema is 404, target schema; a missing View is the engine's 404", async () => {
    const r = rig();
    const response = await send(r, "GET", "/orders/@views/paid", { accept: SCHEMA_JSON });
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("content-type"), "application/problem+json");
    assert.equal(response.headers.get("correlation-id"), CORRELATION);
    const problem = (await json(response)) as { code: string; target?: string };
    assert.equal(problem.code, "NOT_FOUND");
    assert.equal(problem.target, "schema");
    const missing = await send(r, "GET", "/orders/@views/nothing", { accept: SCHEMA_JSON });
    assert.equal(missing.status, 404);
    assert.equal(((await json(missing)) as { target?: string }).target, "resource");
  });
});
