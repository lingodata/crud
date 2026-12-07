// D172: the HTTP mapping of the Asynchronous operations extension (HTTP section 6) through `createFetchHandler`, over
// a Server with `asyncOperations` and a manual runner: negotiation (`Prefer: respond-async`, `Expect: 202-accepted`,
// 417), the `202` of an accepted operation, the operation URL (`425`, `Expires`, the replay of the synchronous
// response) and the SSE progress stream.
import { asyncOperations, manualRunner, OPERATIONS_COLLECTION, type AsyncOptions } from "@crud-api/async";
import { createCrudServer, type CrudServer, type CrudServerOptions, type Resource } from "@crud-api/core";
import { createMemoryProvider, type MemoryProvider } from "@crud-api/memory";
import { createFetchHandler } from "../src/handler.ts";
import { decodeSpecs, decodeWarnings, formatHttpDate } from "../src/headers.ts";
import type { HttpOptions } from "../src/request.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const ORIGIN = "http://api.test";
const NOW = Date.UTC(2026, 11, 5, 12);
const DAY = 86_400_000;
const CORRELATION = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90";
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const ORDERS: readonly Resource[] = Object.freeze([
  { _id: "o1", status: "old", n: 1 },
  { _id: "o2", status: "old", n: 2 },
  { _id: "o3", status: "new", n: 3 },
  { _id: "o4", status: "old", n: 4 },
]);

interface Init {
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

interface SetupOptions {
  /** Options of the extension (`runner` is the manual one); false: a Server without the extension. */
  async?: AsyncOptions | false;
  http?: HttpOptions;
  server?: Partial<CrudServerOptions>;
}

interface Setup {
  server: CrudServer;
  provider: MemoryProvider;
  runner: ReturnType<typeof manualRunner>;
  send(method: string, target: string, init?: Init): Promise<Response>;
  advance(ms: number): void;
}

function setup(options: SetupOptions = {}): Setup {
  const provider = createMemoryProvider({ collections: { orders: {} } });
  provider.testing.seed("orders", ORDERS);
  const runner = manualRunner();
  let now = NOW;
  const extensions = options.async === false ? [] : [asyncOperations({ runner, ...options.async })];
  const server = createCrudServer({ provider, extensions, clock: () => now, ...options.server });
  const handle = createFetchHandler(server, options.http);
  return {
    server,
    provider,
    runner,
    send: (method, target, init = {}) =>
      handle(
        new Request(`${ORIGIN}${target}`, {
          method,
          ...(init.headers === undefined ? {} : { headers: init.headers }),
          ...(init.body === undefined ? {} : { body: init.body }),
          ...(init.signal === undefined ? {} : { signal: init.signal }),
        }),
      ),
    advance: (ms) => {
      now += ms;
    },
  };
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return JSON.parse(await response.text()) as Record<string, unknown>;
}

async function problem(response: Response): Promise<{ code: string; status: number; target?: string }> {
  assert.equal(response.headers.get("content-type"), "application/problem+json");
  return (await json(response)) as { code: string; status: number; target?: string };
}

/** Every header field of a response, sorted by name, without `Expires`. */
function fields(response: Response): [string, string][] {
  const out: [string, string][] = [];
  response.headers.forEach((value, name) => {
    if (name !== "expires") out.push([name, value]);
  });
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The Operation ID of a `202`. */
function operationId(response: Response): string {
  assert.equal(response.status, 202);
  const id = response.headers.get("operation-id");
  assert.ok(id !== null && UUID_V7.test(id), `Operation-ID ${id}`);
  return id;
}

const ASYNC = { prefer: "respond-async", "correlation-id": CORRELATION };
const DELETE_OLD = "/orders?status=old";

describe("negotiation and the 202 (HTTP_ASYNC_PREFER, HTTP_ASYNC_EXPECT, HTTP_ASYNC_202, D172)", () => {
  test("Prefer: respond-async is 202 with Operation-ID, an absolute Location, Preference-Applied and the pending body", async () => {
    const s = setup();
    const response = await s.send("DELETE", DELETE_OLD, { headers: ASYNC });
    const id = operationId(response);
    assert.equal(response.headers.get("location"), `${ORIGIN}/@operations/${id}`); // HTTP_ASYNC_OPERATIONS_PATH
    assert.equal(response.headers.get("preference-applied"), "respond-async");
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.equal(response.headers.get("correlation-id"), CORRELATION);
    assert.deepEqual(decodeSpecs(response.headers.get("crud-specs") as string), { base: "0.2.0", async: "0.1.0" });
    assert.deepEqual(await json(response), { status: "pending", expiresAt: new Date(NOW + DAY).toISOString() });
    // Nothing ran yet: the data is untouched until the runner settles.
    assert.equal(s.provider.testing.snapshot("orders")?.length, 4);
    assert.equal(s.runner.size, 1);
  });

  test("the Location is under the base path", async () => {
    const s = setup({ http: { basePath: "/api/v1" } });
    const response = await s.send("DELETE", `/api/v1${DELETE_OLD}`, { headers: ASYNC });
    assert.equal(response.headers.get("location"), `${ORIGIN}/api/v1/@operations/${operationId(response)}`);
  });

  test("Expect: 202-accepted alone is 202, without Preference-Applied; values are a case-insensitive list", async () => {
    for (const expect of ["202-accepted", "202-Accepted", "100-continue, 202-ACCEPTED ", " 202-accepted"]) {
      const s = setup();
      const response = await s.send("DELETE", DELETE_OLD, { headers: { expect } });
      operationId(response);
      assert.equal(response.headers.get("preference-applied"), null, expect);
    }
  });

  test("Expect: 100-continue alone is ignored: the operation runs synchronously", async () => {
    const s = setup();
    const response = await s.send("DELETE", DELETE_OLD, { headers: { expect: "100-continue" } });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("modified-count"), "3");
  });

  test("the 202 carries the Warnings found before acceptance", async () => {
    const s = setup();
    const response = await s.send("DELETE", `${DELETE_OLD}&@bogus=1`, { headers: ASYNC });
    operationId(response);
    assert.deepEqual(decodeWarnings([response.headers.get("warning") as string]).map((w) => [w.code, w.parameter]), [["PARAM_IGNORED", "@bogus"]]);
  });

  test("a sync-only operation with Expect: 202-accepted is 417 NEGOTIATION (HTTP_ASYNC_417)", async () => {
    const s = setup({ async: { operations: ["deleteByQuery"] } });
    const response = await s.send("GET", "/orders", { headers: { expect: "202-accepted" } });
    assert.equal(response.status, 417);
    const body = await problem(response);
    assert.equal(body.code, "NEGOTIATION");
    assert.equal(body.status, 417);
  });

  test("an async-only operation without a declaration is 400, not 417: the request sent no Expect (S90, S96)", async () => {
    const s = setup({ async: { operations: ["deleteByQuery"], only: true } });
    const response = await s.send("DELETE", DELETE_OLD);
    assert.equal(response.status, 400);
    const body = await problem(response);
    assert.equal(body.code, "NEGOTIATION");
    assert.equal(body.status, 400);
  });

  test("Prefer: respond-async; async=require requires asynchronous processing (HTTP_ASYNC_EXPECT, S96)", async () => {
    const s = setup();
    const accepted = await s.send("DELETE", DELETE_OLD, { headers: { prefer: "respond-async; async=require" } });
    operationId(accepted);
    assert.equal(accepted.headers.get("preference-applied"), "respond-async");
    // a sync-only operation: NEGOTIATION, 400 since the request sent no Expect
    const syncOnly = setup({ async: { operations: ["deleteByQuery"] } });
    const failed = await syncOnly.send("GET", "/orders", { headers: { prefer: "handling=lenient, RESPOND-ASYNC; Async=require" } });
    assert.equal(failed.status, 400);
    assert.equal((await problem(failed)).code, "NEGOTIATION");
    // both mechanisms: Expect decides the status
    const both = await syncOnly.send("GET", "/orders", { headers: { prefer: "respond-async; async=require", expect: "202-accepted" } });
    assert.equal(both.status, 417);
    // values are case-sensitive, and async=require belongs to respond-async only: a preference, run synchronously
    for (const prefer of ["respond-async; async=Require", "respond-async, async=require", "respond-async; async"]) {
      const response = await syncOnly.send("GET", "/orders", { headers: { prefer, accept: "application/json" } });
      assert.equal(response.status, 200, prefer);
    }
  });

  test("Prefer: respond-async on a sync-only operation runs it synchronously (200), without Preference-Applied", async () => {
    const s = setup({ async: { operations: ["deleteByQuery"] } });
    const response = await s.send("GET", "/orders", { headers: { prefer: "respond-async", accept: "application/json" } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("preference-applied"), null);
    assert.equal((JSON.parse(await response.text()) as unknown[]).length, 4);
  });

  test("Expect wins over Prefer; Prefer then still shows as applied", async () => {
    const s = setup();
    const response = await s.send("DELETE", DELETE_OLD, { headers: { prefer: "respond-async", expect: "202-accepted" } });
    operationId(response);
    assert.equal(response.headers.get("preference-applied"), "respond-async");
  });

  test("failures of steps 2 to 8 stay synchronous (S87)", async () => {
    const s = setup();
    const response = await s.send("DELETE", "/orders?status=old&@limit=x", { headers: ASYNC });
    assert.equal(response.status, 400);
    const unknown = await s.send("DELETE", "/nothing?status=old", { headers: { expect: "202-accepted" } });
    assert.equal(unknown.status, 404);
    assert.equal(s.runner.size, 0);
  });

  test("without the extension, Prefer: respond-async and Expect: 202-accepted are ignored", async () => {
    const s = setup({ async: false });
    const preferred = await s.send("DELETE", DELETE_OLD, { headers: { prefer: "respond-async" } });
    assert.equal(preferred.status, 204);
    assert.equal(preferred.headers.get("preference-applied"), null);
    const s2 = setup({ async: false });
    const expected = await s2.send("DELETE", DELETE_OLD, { headers: { expect: "202-accepted" } });
    assert.equal(expected.status, 204);
    assert.equal(expected.headers.get("modified-count"), "3");
  });

  test("formatHttpDate gives an IMF-fixdate (RFC 9110 section 5.6.7)", () => {
    assert.equal(formatHttpDate(Date.UTC(1994, 10, 6, 8, 49, 37)), "Sun, 06 Nov 1994 08:49:37 GMT");
    assert.equal(formatHttpDate(NOW + DAY), "Sun, 06 Dec 2026 12:00:00 GMT");
  });
});


/** The synchronous response of a request, and the replay of the same request run asynchronously, settled. */
async function twin(method: string, target: string, init: Init = {}, options: SetupOptions = {}): Promise<{ sync: Response; replay: Response; head: Response; s: Setup; id: string }> {
  const headers = { ...init.headers, "correlation-id": CORRELATION };
  const sync = await setup(options).send(method, target, { ...init, headers });
  const s = setup(options);
  const accepted = await s.send(method, target, { ...init, headers: { ...headers, expect: "202-accepted" } });
  const id = operationId(accepted);
  await s.runner.settle();
  // The operation URL as the 202 gave it, under the base path if any.
  const path = new URL(accepted.headers.get("location") as string).pathname;
  const replay = await s.send("GET", path);
  const head = await s.send("HEAD", path);
  return { sync, replay, head, s, id };
}

/** HTTP_ASYNC_POLL_DONE: the replay has the status, every header field and the body of the synchronous response, plus `Expires`. */
async function assertReplays(sync: Response, replay: Response, head: Response): Promise<void> {
  assert.equal(replay.status, sync.status);
  assert.deepEqual(fields(replay), fields(sync));
  assert.equal(sync.headers.get("expires"), null);
  assert.equal(replay.headers.get("expires"), formatHttpDate(NOW + DAY)); // completedAt + retention (HTTP_ASYNC_EXPIRES)
  assert.equal(await replay.text(), await sync.text());
  // HTTP_HEAD: the same status and header fields, without content.
  assert.equal(head.status, replay.status);
  assert.deepEqual(fields(head), fields(replay));
  assert.equal(head.headers.get("expires"), replay.headers.get("expires"));
  assert.equal(head.body, null);
}

describe("the operation URL (HTTP_ASYNC_POLL_425, HTTP_ASYNC_POLL_DONE, HTTP_ASYNC_EXPIRES, D172)", () => {
  test("pending: 425 with Retry-After, Expires, Cache-Control: no-cache and the pending body", async () => {
    const s = setup();
    const id = operationId(await s.send("DELETE", DELETE_OLD, { headers: ASYNC }));
    const response = await s.send("GET", `/@operations/${id}`);
    assert.equal(response.status, 425);
    assert.equal(response.headers.get("retry-after"), "1");
    assert.equal(response.headers.get("expires"), formatHttpDate(NOW + DAY));
    assert.equal(response.headers.get("cache-control"), "no-cache");
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.equal(response.headers.get("correlation-id"), CORRELATION, "the original request's when the poll sends none");
    assert.deepEqual(decodeSpecs(response.headers.get("crud-specs") as string), { base: "0.2.0", async: "0.1.0" });
    assert.deepEqual(await json(response), { status: "pending", expiresAt: "2026-12-06T12:00:00.000Z" });
    const head = await s.send("HEAD", `/@operations/${id}`);
    assert.equal(head.status, 425);
    assert.deepEqual(fields(head), fields(response));
    assert.equal(head.body, null);
  });

  test("pending: the poll's own Correlation-ID is echoed (META_CORRELATION_ID)", async () => {
    const s = setup();
    const id = operationId(await s.send("DELETE", DELETE_OLD, { headers: { prefer: "respond-async" } }));
    const other = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a91";
    const response = await s.send("GET", `/@operations/${id}`, { headers: { "correlation-id": other } });
    assert.equal(response.headers.get("correlation-id"), other);
  });

  test("stalled: 500 INTERNAL with the Warnings found before acceptance and the 202's generated Correlation-ID (ASYNC_STALLED, D186)", async () => {
    const s = setup();
    const accepted = await s.send("DELETE", `${DELETE_OLD}&@bogus=1`, { headers: { prefer: "respond-async" } });
    const id = operationId(accepted);
    const correlation = accepted.headers.get("correlation-id");
    assert.ok(correlation !== null && correlation !== id);
    s.advance(DAY);
    const response = await s.send("GET", `/@operations/${id}`);
    assert.equal(response.status, 500);
    assert.equal(response.headers.get("correlation-id"), correlation);
    assert.deepEqual(decodeSpecs(response.headers.get("crud-specs") as string), { base: "0.2.0", async: "0.1.0" });
    assert.deepEqual(decodeWarnings([response.headers.get("warning") as string]).map((w) => [w.code, w.parameter]), [["PARAM_IGNORED", "@bogus"]]);
    const body = await problem(response);
    assert.equal(body.code, "INTERNAL");
    assert.equal(s.provider.testing.snapshot("orders")?.length, ORDERS.length, "the operation never ran");
  });

  test("completed: the poll's own Correlation-ID is echoed, else the original request's (META_CORRELATION_ID, S95)", async () => {
    const s = setup();
    const id = operationId(await s.send("DELETE", DELETE_OLD, { headers: ASYNC }));
    await s.runner.settle();
    const other = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a91";
    const own = await s.send("GET", `/@operations/${id}`, { headers: { "correlation-id": other } });
    assert.equal(own.status, 204);
    assert.equal(own.headers.get("correlation-id"), other);
    const head = await s.send("HEAD", `/@operations/${id}`, { headers: { "correlation-id": other } });
    assert.equal(head.headers.get("correlation-id"), other);
    const none = await s.send("GET", `/@operations/${id}`);
    assert.equal(none.headers.get("correlation-id"), CORRELATION);
    const [done] = await events(await s.send("GET", `/@operations/${id}`, { headers: { accept: "text/event-stream", "correlation-id": other } }));
    assert.equal((done?.data as { headers: Record<string, string> }).headers["correlation-id"], other, "the done event is the response this poll gets");
  });

  test("Retry-After is the polling interval rounded up to whole seconds, at least 1", async () => {
    for (const [pollInterval, expected] of [
      [1, "1"],
      [1000, "1"],
      [1001, "2"],
      [2500, "3"],
    ] as const) {
      const s = setup({ async: { pollInterval } });
      const id = operationId(await s.send("DELETE", DELETE_OLD, { headers: ASYNC }));
      assert.equal((await s.send("GET", `/@operations/${id}`)).headers.get("retry-after"), expected, String(pollInterval));
    }
  });

  test("pending with progress: the body has it (ASYNC_PROGRESS)", async () => {
    const s = setup();
    const id = operationId(await s.send("DELETE", DELETE_OLD, { headers: ASYNC }));
    const [doc] = s.provider.testing.snapshot(OPERATIONS_COLLECTION) ?? [];
    s.provider.testing.seed(OPERATIONS_COLLECTION, [{ ...doc, progress: { done: 2, total: 3 } }]);
    assert.deepEqual(await json(await s.send("GET", `/@operations/${id}`)), { status: "pending", progress: { done: 2, total: 3 }, expiresAt: "2026-12-06T12:00:00.000Z" });
    s.provider.testing.seed(OPERATIONS_COLLECTION, [{ ...doc, progress: { done: 1 } }]);
    assert.deepEqual(await json(await s.send("GET", `/@operations/${id}`)), { status: "pending", progress: { done: 1 }, expiresAt: "2026-12-06T12:00:00.000Z" });
  });

  test("completed deleteByQuery: exactly the synchronous 204 with Modified-Count, plus Expires", async () => {
    const { sync, replay, head, s } = await twin("DELETE", DELETE_OLD);
    assert.equal(sync.status, 204);
    assert.equal(replay.headers.get("modified-count"), "3");
    await assertReplays(sync, replay, head);
    assert.deepEqual(s.provider.testing.snapshot("orders")?.map((r) => r._id), ["o3"]);
  });

  test("completed create: the synchronous 201 with Location, Content-Location and the body", async () => {
    const init = { headers: { "content-type": "application/json", accept: "application/json" }, body: '{"_id":"o9","n":9}' };
    const { sync, replay, head, s } = await twin("POST", "/orders", init);
    assert.equal(sync.status, 201);
    // D172 item 2: the stored context is JSON, without the body.
    const [doc] = s.provider.testing.snapshot(OPERATIONS_COLLECTION) ?? [];
    assert.deepEqual(doc?.context, {
      protocol: "http",
      method: "POST",
      url: `${ORIGIN}/orders`,
      route: { collection: "orders" },
      operation: { operation: "create", collection: "orders", meta: { correlationId: CORRELATION } },
    });
    assert.equal(replay.headers.get("location"), `${ORIGIN}/orders/o9`);
    assert.equal(replay.headers.get("content-location"), `${ORIGIN}/orders/o9`);
    await assertReplays(sync, replay, head);
  });

  test("completed create of a list, under a base path, with return=minimal: no Location, Preference-Applied replayed", async () => {
    const init = { headers: { "content-type": "application/json", prefer: "return=minimal" }, body: '[{"_id":"o8"},{"_id":"o9"}]' };
    const { sync, replay, head } = await twin("POST", "/api/orders", init, { http: { basePath: "/api" } });
    assert.equal(sync.status, 201);
    assert.equal(replay.headers.get("location"), null);
    assert.equal(replay.headers.get("preference-applied"), "return=minimal");
    await assertReplays(sync, replay, head);
  });

  test("completed list with a page: the synchronous 200 with the Link pagination, Accept-Query and the body", async () => {
    const { sync, replay, head } = await twin("GET", "/orders?status=old&@page=2&@limit=1&@sort=n", { headers: { accept: "application/json" } });
    assert.equal(sync.status, 200);
    const link = replay.headers.get("link") as string;
    assert.match(link, /rel="next"/);
    assert.match(link, /<http:\/\/api\.test\/orders\?status=old&@page=1&@limit=1&@sort=n>; rel="prev"/);
    assert.notEqual(replay.headers.get("accept-query"), null);
    assert.deepEqual(JSON.parse(await sync.clone().text()), [{ _id: "o2", status: "old", n: 2 }]);
    await assertReplays(sync, replay, head);
  });

  test("a failed operation replays the Problem Details and its status (ASYNC_POLL_FAILURE)", async () => {
    const init = { headers: { "content-type": "application/json" }, body: '{"_id":"o1","n":9}' };
    const { sync, replay, head } = await twin("POST", "/orders", init);
    assert.equal(sync.status, 409);
    assert.equal(replay.headers.get("content-type"), "application/problem+json");
    await assertReplays(sync, replay, head);
  });

  test("expired: 404 NOT_FOUND with target operation (ASYNC_RETENTION)", async () => {
    const s = setup();
    const id = operationId(await s.send("DELETE", DELETE_OLD, { headers: ASYNC }));
    s.advance(2 * DAY); // the stall failure at DAY (ASYNC_STALLED) expires a retention later (S97)
    const response = await s.send("GET", `/@operations/${id}`);
    assert.equal(response.status, 404);
    const body = await problem(response);
    assert.equal(body.code, "NOT_FOUND");
    assert.equal(body.target, "operation");
    assert.equal(response.headers.get("expires"), null);
  });

  test("unknown and malformed Operation IDs are 404 with target operation", async () => {
    const s = setup();
    for (const id of ["0190a5f2-9a00-7c00-8000-00000000abcd", "x", "%E0%A4%A", "0190A5F2-9A00-7C00-8000-00000000ABCD"]) {
      const response = await s.send("GET", `/@operations/${id}`, { headers: { "correlation-id": CORRELATION } });
      assert.equal(response.status, 404, id);
      assert.equal(response.headers.get("correlation-id"), CORRELATION);
      assert.notEqual(response.headers.get("crud-specs"), null);
      assert.equal((await problem(response)).target, "operation", id);
    }
  });

  test("other methods on the operation URL are 405 with Allow: GET, HEAD; /@operations alone and longer paths are 404", async () => {
    const s = setup();
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "QUERY"]) {
      const response = await s.send(method, "/@operations/x");
      assert.equal(response.status, 405, method);
      assert.equal(response.headers.get("allow"), "GET, HEAD");
    }
    for (const target of ["/@operations", "/@operations/", "/@operations/x/y"]) {
      const response = await s.send("GET", target);
      assert.equal(response.status, 404, target);
      assert.equal((await problem(response)).code, "NOT_FOUND");
    }
    const based = setup({ http: { basePath: "/api" } });
    assert.equal((await based.send("POST", "/api/@operations/x")).status, 405);
  });

  test("without the extension, /@operations/x answers as today (the engine's 404 for the Collection)", async () => {
    const s = setup({ async: false });
    const response = await s.send("GET", "/@operations/x");
    assert.equal(response.status, 404);
    const body = await problem(response);
    assert.equal(body.code, "NOT_FOUND");
    assert.equal(body.target, "collection");
    assert.equal((await s.send("POST", "/@operations/x")).status, 405);
  });

  test("authorize refusing @operations gives 403; the lookup carries the host's principal", async () => {
    const seen: unknown[] = [];
    const s = setup({
      http: { meta: () => ({ principal: "alice" }) },
      server: {
        authorize: (request) => {
          if (request.collection === OPERATIONS_COLLECTION) {
            seen.push([request.operation, request.id, request.meta?.principal, request.meta?.correlationId]);
            return false;
          }
          return true;
        },
      },
    });
    const id = operationId(await s.send("DELETE", DELETE_OLD, { headers: ASYNC }));
    const response = await s.send("GET", `/@operations/${id}`, { headers: { "correlation-id": CORRELATION } });
    assert.equal(response.status, 403);
    assert.equal((await problem(response)).code, "ACCESS_DENIED");
    assert.deepEqual(seen, [["get", id, "alice", CORRELATION]]);
  });
});

interface StreamEvent {
  event: string;
  data: unknown;
}

/** Reads a whole event stream (until the Server ends it) as its events. */
async function events(response: Response): Promise<StreamEvent[]> {
  const text = await response.text();
  assert.ok(text.endsWith("\n\n") || text === "", JSON.stringify(text));
  return text
    .split("\n\n")
    .filter((block) => block !== "" && !block.startsWith(":"))
    .map((block) => {
      const lines = block.split("\n");
      const event = lines.find((line) => line.startsWith("event: "))?.slice(7) ?? "message";
      const data = lines.filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n");
      return { event, data: JSON.parse(data) as unknown };
    });
}

const SSE = { accept: "text/event-stream" };

describe("the progress stream (HTTP_ASYNC_SSE, D172)", () => {
  test("a completed operation: 200 text/event-stream with one done event, the state as a callback carries it, then the end", async () => {
    const s = setup();
    const id = operationId(await s.send("DELETE", DELETE_OLD, { headers: ASYNC }));
    await s.runner.settle();
    const response = await s.send("GET", `/@operations/${id}`, { headers: SSE });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(response.headers.get("cache-control"), "no-cache");
    assert.equal(response.headers.get("expires"), formatHttpDate(NOW + DAY));
    const replay = await s.send("GET", `/@operations/${id}`);
    const headers: Record<string, string> = {};
    replay.headers.forEach((value, name) => {
      headers[name] = value;
    });
    assert.deepEqual(await events(response), [{ event: "done", data: { operationId: id, status: 204, headers, body: null } }]);
    assert.equal(headers["modified-count"], "3");
    assert.equal(headers.expires, formatHttpDate(NOW + DAY));
  });

  test("a failed operation: the done event carries the status and the Problem Details as the body", async () => {
    const s = setup();
    const id = operationId(await s.send("POST", "/orders", { headers: { "content-type": "application/json", expect: "202-accepted" }, body: '{"_id":"o1"}' }));
    await s.runner.settle();
    const [done] = await events(await s.send("GET", `/@operations/${id}`, { headers: SSE }));
    const data = done?.data as { status: number; headers: Record<string, string>; body: { code: string } };
    assert.equal(done?.event, "done");
    assert.equal(data.status, 409);
    assert.equal(data.headers["content-type"], "application/problem+json");
    assert.equal(data.body.code, "CONFLICT");
  });

  test("a pending operation: the current progress, a progress event per change, then done after settle", async () => {
    const s = setup();
    const id = operationId(await s.send("DELETE", DELETE_OLD, { headers: ASYNC }));
    const [doc] = s.provider.testing.snapshot(OPERATIONS_COLLECTION) ?? [];
    s.provider.testing.seed(OPERATIONS_COLLECTION, [{ ...doc, progress: { done: 0, total: 3 } }]);
    const response = await s.send("GET", `/@operations/${id}`, { headers: SSE });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(response.headers.get("expires"), formatHttpDate(NOW + DAY));
    const read = events(response);
    await s.runner.settle();
    const all = await read;
    const progress = all.filter((e) => e.event === "progress").map((e) => e.data);
    assert.deepEqual(progress[0], { done: 0, total: 3 }, "the current progress first");
    assert.deepEqual(progress.at(-1), { done: 3, total: 3 });
    assert.ok(progress.length >= 2, JSON.stringify(progress));
    assert.equal(new Set(progress.map((p) => JSON.stringify(p))).size, progress.length, "no repeated progress");
    const last = all.at(-1) as StreamEvent;
    assert.equal(last.event, "done");
    assert.equal((last.data as { status: number }).status, 204);
    assert.equal(all.filter((e) => e.event === "done").length, 1);
  });

  test("the stream ends without done when the request is aborted", async () => {
    const s = setup();
    const id = operationId(await s.send("DELETE", DELETE_OLD, { headers: ASYNC }));
    const controller = new AbortController();
    const response = await s.send("GET", `/@operations/${id}`, { headers: SSE, signal: controller.signal });
    const read = events(response);
    controller.abort();
    assert.deepEqual(await read, []);
    assert.equal(s.runner.size, 1, "the operation itself goes on");
  });

  test("the stream ends without done once the state expires (the watchers may never fire)", async () => {
    const s = setup({ async: { pollInterval: 5 } });
    const id = operationId(await s.send("DELETE", DELETE_OLD, { headers: ASYNC }));
    const response = await s.send("GET", `/@operations/${id}`, { headers: SSE });
    const read = events(response);
    s.advance(2 * DAY); // past the stall failure and its retention (ASYNC_STALLED, S97)
    assert.deepEqual(await read, []);
  });

  test("a state completed elsewhere (no watcher fires) still ends the stream with done, by re-reading the state", async () => {
    const s = setup({ async: { pollInterval: 5 } });
    const id = operationId(await s.send("DELETE", DELETE_OLD, { headers: ASYNC }));
    // Another process completed it: the stored document changes, no in-process watcher is told.
    const other = setup();
    const otherId = operationId(await other.send("DELETE", DELETE_OLD, { headers: ASYNC }));
    await other.runner.settle();
    const [completed] = other.provider.testing.snapshot(OPERATIONS_COLLECTION) ?? [];
    const read = events(await s.send("GET", `/@operations/${id}`, { headers: SSE }));
    s.provider.testing.seed(OPERATIONS_COLLECTION, [{ ...completed, _id: id }]);
    const all = await read;
    assert.notEqual(otherId, id);
    assert.equal(all.at(-1)?.event, "done");
    assert.equal((all.at(-1)?.data as { status: number }).status, 204);
  });

  test("while pending, each pollInterval re-read sends a comment line, a keep-alive the Client ignores (D172, amended)", async () => {
    const s = setup({ async: { pollInterval: 5 } });
    const id = operationId(await s.send("DELETE", DELETE_OLD, { headers: ASYNC }));
    const response = await s.send("GET", `/@operations/${id}`, { headers: SSE });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = "";
    // Bounded wait: without keep-alives the stream would stay silent until settled.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), 2000);
    });
    try {
      while (!text.includes(": keep-alive\n\n")) {
        const chunk = await Promise.race([reader.read(), deadline]);
        if (chunk === "timeout") {
          await reader.cancel();
          assert.fail(`no keep-alive comment within 2 s: ${JSON.stringify(text)}`);
        }
        assert.ok(!chunk.done, "the stream stays open while pending");
        text += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      clearTimeout(timer);
    }
    await s.runner.settle();
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) text += decoder.decode(chunk.value, { stream: true });
    const blocks = text.split("\n\n").filter((block) => block !== "");
    assert.ok(blocks.every((block) => block === ": keep-alive" || block.startsWith("event: ")), JSON.stringify(blocks));
    assert.ok(blocks.at(-1)?.startsWith("event: done"), "done is still the last event");
  });

  test("Accept preferring JSON, or accepting anything, gets the ordinary response; HEAD never streams", async () => {
    const s = setup();
    const id = operationId(await s.send("DELETE", DELETE_OLD, { headers: ASYNC }));
    for (const accept of ["application/json, text/event-stream;q=0.5", "*/*", "text/*", "text/event-stream;q=0"]) {
      const response = await s.send("GET", `/@operations/${id}`, { headers: { accept } });
      assert.equal(response.status, 425, accept);
      await response.text();
    }
    const tie = await s.send("GET", `/@operations/${id}`, { headers: { accept: "application/json, text/event-stream" } });
    assert.equal(tie.headers.get("content-type"), "text/event-stream", "a tie goes to the stream the Client named");
    await tie.body?.cancel();
    const head = await s.send("HEAD", `/@operations/${id}`, { headers: SSE });
    assert.equal(head.status, 425);
  });

  test("an unknown or expired operation is the 404 Problem Details, not a stream", async () => {
    const s = setup();
    const unknown = await s.send("GET", "/@operations/0190a5f2-9a00-7c00-8000-00000000abcd", { headers: SSE });
    assert.equal(unknown.status, 404);
    assert.equal((await problem(unknown)).target, "operation");
    const id = operationId(await s.send("DELETE", DELETE_OLD, { headers: ASYNC }));
    s.advance(2 * DAY); // past the stall failure and its retention (ASYNC_STALLED, S97)
    assert.equal((await s.send("GET", `/@operations/${id}`, { headers: SSE })).status, 404);
  });
});
