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

  test("an async-only operation without a declaration is 417 (S90)", async () => {
    const s = setup({ async: { operations: ["deleteByQuery"], only: true } });
    const response = await s.send("DELETE", DELETE_OLD);
    assert.equal(response.status, 417);
    assert.equal((await problem(response)).code, "NEGOTIATION");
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

