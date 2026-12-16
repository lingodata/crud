// D174: the async helpers of the HTTP client (`async`, `callback`, `operation()`, `wait()`, `watch()` and the
// callback verification re-exported for receivers) against a Server with `asyncOperations` and a manual runner, the
// handler of `createFetchHandler` as the client's `fetch`. No timer is left running: `wait()` gets a recording `sleep`.
import { asyncOperations, manualRunner, OPERATIONS_COLLECTION, type AsyncOptions } from "@crud-api/async";
import { createCrudServer, type CrudServer, type Resource } from "@crud-api/core";
import { createMemoryProvider, type MemoryProvider } from "@crud-api/memory";
import { createFetchHandler } from "../src/handler.ts";
import type { HttpCallbackOptions } from "../src/request.ts";
import { createHttpClient, verifyWebhook, WebhookVerificationError, webhookEndpointId, type ClientResult, type HttpClient, type HttpClientOptions } from "../src/client/index.ts";
import { generateWebhookKeys, publicKeyOf } from "../src/webhooks.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const ORIGIN = "http://api.test";
const NOW = Date.UTC(2026, 11, 5, 12);
const CORRELATION = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90";
const POLL = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a91";
const HOOK = "https://hooks.example/ok";
const ERROR_HOOK = "https://hooks.example/failed";
// RFC 8032 section 7.1, test 1: the Ed25519 seed.
const SECRET_KEY = "whsk_nWGxne/9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A=";
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OLD = { conditions: { status: "old" } };

const ORDERS: readonly Resource[] = Object.freeze([
  { _id: "o1", status: "old", n: 1, at: new Date(NOW) },
  { _id: "o2", status: "old", n: 2 },
  { _id: "o3", status: "new", n: 3 },
  { _id: "o4", status: "old", n: 4 },
]);

interface Delivery {
  url: string;
  headers: Headers;
  body: string;
  at: number;
}

interface Setup {
  server: CrudServer;
  provider: MemoryProvider;
  runner: ReturnType<typeof manualRunner>;
  client: HttpClient;
  /** The requests the client sent, as the Server received them. */
  requests: Request[];
  deliveries: Delivery[];
  sleeps: number[];
}

interface SetupOptions {
  async?: AsyncOptions;
  client?: Partial<HttpClientOptions>;
  callbacks?: Partial<HttpCallbackOptions>;
}

function setup(options: SetupOptions = {}): Setup {
  const provider = createMemoryProvider({ collections: { orders: {} } });
  provider.testing.seed("orders", ORDERS);
  const runner = manualRunner();
  const server = createCrudServer({ provider, extensions: [asyncOperations({ runner, ...options.async })], clock: () => NOW });
  const deliveries: Delivery[] = [];
  const sleeps: number[] = [];
  const callbacks: HttpCallbackOptions = {
    allowedHosts: ["hooks.example"],
    secretKey: SECRET_KEY,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      deliveries.push({ url: String(input), headers: new Headers(init?.headers), body: typeof init?.body === "string" ? init.body : "", at: NOW });
      return new Response(null, { status: 200 });
    }) as typeof globalThis.fetch,
    sleep: async (ms) => void sleeps.push(ms),
    clock: () => NOW,
    ...options.callbacks,
  };
  const handle = createFetchHandler(server, { callbacks });
  const requests: Request[] = [];
  const client = createHttpClient({
    baseUrl: ORIGIN,
    fetch: (request) => {
      requests.push(request.clone());
      return handle(request);
    },
    correlationId: () => CORRELATION,
    ...options.client,
  });
  return { server, provider, runner, client, requests, deliveries, sleeps };
}

/** The Operation ID of an accepted call. */
function accepted<T>(result: ClientResult<T>): string {
  assert.equal(result.status, 202);
  assert.ok(result.operation !== undefined);
  assert.match(result.operation.id, UUID_V7);
  return result.operation.id;
}

/** A recording `sleep` for `wait()`: `then` runs on the n-th (1-based) call, before the next poll. */
function sleeper(then?: (call: number) => Promise<void> | void): { sleeps: number[]; sleep: (ms: number, signal?: AbortSignal) => Promise<void> } {
  const sleeps: number[] = [];
  return {
    sleeps,
    sleep: async (ms) => {
      sleeps.push(ms);
      await then?.(sleeps.length);
    },
  };
}

describe("the async declaration and callback URLs on a call (HTTP_ASYNC_PREFER, HTTP_ASYNC_EXPECT, ASYNC_CLIENT_PREFER, ASYNC_CLIENT_REQUIRE, D174)", () => {
  test("async: prefer sends Prefer: respond-async and gets status 202 with the operation", async () => {
    const s = setup();
    const result = await s.client.deleteByQuery("orders", OLD, { async: "prefer" });
    const id = accepted(result);
    assert.equal(s.requests[0]?.headers.get("prefer"), "respond-async");
    assert.equal(s.requests[0]?.headers.get("expect"), null);
    assert.equal(result.ok, true);
    assert.equal(result.resources, null);
    assert.deepEqual(result.operation, { id, location: `${ORIGIN}/@operations/${id}` });
    assert.equal(result.meta.correlationId, CORRELATION);
    assert.equal(result.meta.location, undefined, "the Location of a 202 is the operation's, not a Resource's");
    assert.equal(s.runner.size, 1, "accepted, not run yet");
  });

  test("async: prefer is one preference among the others, comma separated", async () => {
    const s = setup();
    await s.client.deleteByQuery("orders", OLD, { async: "prefer", return: "minimal", strict: true });
    assert.equal(s.requests[0]?.headers.get("prefer"), "return=minimal, handling=strict, respond-async");
  });

  test("async: require sends Prefer: respond-async; async=require and no Expect (S96)", async () => {
    const s = setup();
    const id = accepted(await s.client.deleteByQuery("orders", OLD, { async: "require", return: "minimal" }));
    assert.equal(s.requests[0]?.headers.get("prefer"), "return=minimal, respond-async; async=require");
    assert.equal(s.requests[0]?.headers.get("expect"), null);
    assert.match(id, UUID_V7);
  });

  test("requireAsyncWith: expect sends Expect: 202-accepted and no Prefer; a sync-only operation then answers 417", async () => {
    const s = setup({ client: { requireAsyncWith: "expect" } });
    accepted(await s.client.deleteByQuery("orders", OLD, { async: "require" }));
    assert.equal(s.requests[0]?.headers.get("expect"), "202-accepted");
    assert.equal(s.requests[0]?.headers.get("prefer"), null);
    const syncOnly = setup({ async: { operations: ["list"] }, client: { requireAsyncWith: "expect" } });
    assert.equal((await syncOnly.client.deleteByQuery("orders", OLD, { async: "require" })).status, 417);
    const byPrefer = setup({ async: { operations: ["list"] } });
    const failed = await byPrefer.client.deleteByQuery("orders", OLD, { async: "require" });
    assert.equal(failed.status, 400);
    assert.equal(failed.error?.code, "NEGOTIATION");
    assert.throws(() => setup({ client: { requireAsyncWith: "header" as "expect" } }), TypeError);
  });

  test("a Server that runs the call synchronously gives the ordinary result, without operation", async () => {
    const s = setup({ async: { operations: ["list"] } });
    const result = await s.client.deleteByQuery("orders", OLD, { async: "prefer" });
    assert.equal(result.status, 204);
    assert.equal(result.operation, undefined);
    assert.equal(result.meta.modifiedCount, 3);
  });

  test("an async-only operation the client did not declare is 400 NEGOTIATION, as for any call (S96)", async () => {
    const s = setup({ async: { operations: ["deleteByQuery"], only: true } });
    const result = await s.client.deleteByQuery("orders", OLD);
    assert.equal(result.status, 400);
    assert.equal(result.error?.code, "NEGOTIATION");
  });

  test("callback sends Callback and Callback-Error; the URL alone sends only Callback", async () => {
    const s = setup();
    accepted(await s.client.deleteByQuery("orders", OLD, { async: "prefer", callback: { url: HOOK, errorUrl: ERROR_HOOK } }));
    assert.equal(s.requests[0]?.headers.get("callback"), HOOK);
    assert.equal(s.requests[0]?.headers.get("callback-error"), ERROR_HOOK);
    accepted(await s.client.deleteByQuery("orders", OLD, { async: "prefer", callback: { url: HOOK } }));
    assert.equal(s.requests[1]?.headers.get("callback"), HOOK);
    assert.equal(s.requests[1]?.headers.get("callback-error"), null);
  });

  test("a callback URL the Server refuses is its INVALID_INPUT (ASYNC_CALLBACK_URL)", async () => {
    const s = setup();
    const result = await s.client.deleteByQuery("orders", OLD, { async: "prefer", callback: { url: "https://evil.example/x" } });
    assert.equal(result.status, 400);
    assert.equal(result.error?.code, "INVALID_INPUT");
    assert.equal(s.runner.size, 0);
  });

  test("an invalid declaration or callback is a TypeError before sending", async () => {
    const s = setup();
    await assert.rejects(s.client.deleteByQuery("orders", OLD, { async: "always" as "prefer" }), TypeError);
    await assert.rejects(s.client.deleteByQuery("orders", OLD, { callback: { url: "" } }), TypeError);
    await assert.rejects(s.client.deleteByQuery("orders", OLD, { callback: { url: HOOK, errorUrl: 3 as unknown as string } }), TypeError);
    assert.equal(s.requests.length, 0);
  });

  test("the other methods take the same options", async () => {
    const s = setup();
    accepted(await s.client.list("orders", { async: "prefer" }));
    accepted(await s.client.get("orders", "o1", { async: "require" }));
    accepted(await s.client.create("orders", { _id: "o9" }, { async: "prefer" }));
    accepted(await s.client.patchById("orders", "o1", { type: "merge-patch", doc: { n: 9 } }, { async: "prefer" }));
    assert.deepEqual(
      s.requests.map((r) => [r.method, r.headers.get("prefer"), r.headers.get("expect")]),
      [
        ["GET", "respond-async", null],
        ["GET", "respond-async; async=require", null],
        ["POST", "respond-async", null],
        ["PATCH", "respond-async", null],
      ],
    );
  });
});

describe("operation(): one poll (HTTP_ASYNC_POLL_425, HTTP_ASYNC_POLL_DONE, D174)", () => {
  test("pending: { pending: true, expiresAt } and the Retry-After in seconds; progress when there is one", async () => {
    const s = setup({ async: { pollInterval: 2500 } });
    const id = accepted(await s.client.deleteByQuery("orders", OLD, { async: "prefer" }));
    const pending = await s.client.operation(id);
    assert.deepEqual(pending, { pending: true, expiresAt: new Date(NOW + 86_400_000).toISOString(), retryAfter: 3 });
    const [doc] = s.provider.testing.snapshot(OPERATIONS_COLLECTION) ?? [];
    s.provider.testing.seed(OPERATIONS_COLLECTION, [{ ...doc, progress: { done: 2, total: 3 } }]);
    assert.deepEqual(await s.client.operation(id), { pending: true, progress: { done: 2, total: 3 }, expiresAt: new Date(NOW + 86_400_000).toISOString(), retryAfter: 3 });
    s.provider.testing.seed(OPERATIONS_COLLECTION, [{ ...doc, progress: { done: 1 } }]);
    assert.deepEqual((await s.client.operation(id)) as object, { pending: true, progress: { done: 1 }, expiresAt: new Date(NOW + 86_400_000).toISOString(), retryAfter: 3 });
  });

  test("the poll is a GET of the operation URL with a Correlation-ID, and takes an absolute URL as well", async () => {
    const s = setup();
    const accept = await s.client.deleteByQuery("orders", OLD, { async: "prefer" });
    const id = accepted(accept);
    await s.client.operation(id, { correlationId: POLL });
    await s.client.operation((accept.operation as { location: string }).location);
    assert.deepEqual(
      s.requests.slice(1).map((r) => [r.method, r.url, r.headers.get("correlation-id")]),
      [
        ["GET", `${ORIGIN}/@operations/${id}`, POLL],
        ["GET", `${ORIGIN}/@operations/${id}`, CORRELATION],
      ],
    );
  });

  test("an ID is resolved against the base URL, path prefix included", async () => {
    const s = setup();
    const id = accepted(await s.client.deleteByQuery("orders", OLD, { async: "prefer" }));
    const seen: string[] = [];
    const prefixed = createHttpClient({ baseUrl: `${ORIGIN}/api/v1/`, fetch: async (request) => (seen.push(request.url), new Response(null, { status: 404 })) });
    await prefixed.operation(id);
    assert.deepEqual(seen, [`${ORIGIN}/api/v1/@operations/${id}`]);
    for (const bad of ["", 3 as unknown as string]) await assert.rejects(s.client.operation(bad), TypeError);
  });

  test("completed: the same ClientResult as the synchronous call (Resources decoded as ECSON, Warnings)", async () => {
    const twin = setup();
    const sync = await twin.client.list("orders", { ...OLD, custom: { bogus: "1" }, sort: "n" });
    assert.equal(sync.status, 200);
    assert.ok((sync.resources as Resource[])[0]?.at instanceof Date, "ECSON decoded");
    assert.deepEqual(sync.meta.warnings.map((w) => w.code), ["PARAM_IGNORED"]);

    const s = setup();
    const id = accepted(await s.client.list("orders", { ...OLD, custom: { bogus: "1" }, sort: "n", async: "prefer" }));
    assert.equal((await s.client.operation(id) as { pending?: boolean }).pending, true);
    await s.runner.settle();
    const polled = (await s.client.operation(id)) as ClientResult<Resource[]>;
    assert.deepEqual(polled, sync);
  });

  test("completed write: counts and status equal the synchronous call's", async () => {
    const twin = setup();
    const sync = await twin.client.deleteByQuery("orders", OLD);
    const s = setup();
    const id = accepted(await s.client.deleteByQuery("orders", OLD, { async: "prefer" }));
    await s.runner.settle();
    const polled = await s.client.operation(id);
    assert.deepEqual(polled, sync);
    assert.equal((polled as ClientResult<null>).status, 204);
    assert.equal((polled as ClientResult<null>).meta.modifiedCount, 3);
  });

  test("completed create: the Resource and its Location, as the synchronous call returns them", async () => {
    const doc = { _id: "o9", at: new Date(NOW), big: 10n ** 20n };
    const twin = setup();
    const sync = await twin.client.create("orders", doc);
    const s = setup();
    const id = accepted(await s.client.create("orders", doc, { async: "prefer" }));
    await s.runner.settle();
    assert.deepEqual(await s.client.operation(id), sync);
    assert.equal(sync.status, 201);
  });

  test("a failed operation is the failure response: ok false, status and Problem Details", async () => {
    const s = setup();
    const id = accepted(await s.client.create("orders", { _id: "o3" }, { async: "prefer" }));
    await s.runner.settle();
    const polled = (await s.client.operation(id)) as ClientResult<null>;
    assert.equal(polled.ok, false);
    assert.equal(polled.status, 409);
    assert.equal(polled.error?.code, "CONFLICT");
    assert.equal(polled.resources, null);
  });

  test("an unknown or expired operation is NOT_FOUND, not pending", async () => {
    const s = setup();
    const missing = (await s.client.operation("0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a99")) as ClientResult<null>;
    assert.equal(missing.status, 404);
    assert.equal(missing.error?.code, "NOT_FOUND");
  });

  test("the `as` hint says what the original operation returned: resource, list or none", async () => {
    const s = setup();
    const id = accepted(await s.client.get("orders", "o2", { async: "prefer" }));
    await s.runner.settle();
    const auto = (await s.client.operation(id)) as ClientResult<unknown>;
    assert.deepEqual(auto.resources, { _id: "o2", status: "old", n: 2 }, "an object is one Resource by default");
    assert.deepEqual(((await s.client.operation(id, { as: "resource" })) as ClientResult<unknown>).resources, { _id: "o2", status: "old", n: 2 });
    assert.deepEqual(((await s.client.operation(id, { as: "list" })) as ClientResult<unknown>).resources, [{ _id: "o2", status: "old", n: 2 }], "a lone Resource as a list");
    assert.equal(((await s.client.operation(id, { as: "none" })) as ClientResult<unknown>).resources, null);
    const listed = accepted(await s.client.list("orders", { async: "prefer" }));
    await s.runner.settle();
    assert.equal(((await s.client.operation(listed)) as ClientResult<Resource[]>).resources?.length, 4, "an array is a list by default");
    assert.equal(((await s.client.operation(listed, { as: "list" })) as ClientResult<Resource[]>).resources?.length, 4);
  });
});

describe("wait(): poll until the operation is not pending (D174)", () => {
  test("sleeps the Retry-After of each 425 (default Retry-After 1 s), then returns the completed result", async () => {
    const s = setup({ async: { pollInterval: 2500 } });
    const twin = setup();
    const sync = await twin.client.deleteByQuery("orders", OLD);
    const id = accepted(await s.client.deleteByQuery("orders", OLD, { async: "prefer" }));
    const wait = sleeper(async (call) => {
      if (call === 2) await s.runner.settle();
    });
    const result = await s.client.wait(id, { sleep: wait.sleep });
    assert.deepEqual(wait.sleeps, [3000, 3000], "Retry-After: 3 twice, then settled");
    assert.deepEqual(result, sync);
    assert.equal(s.requests.length, 4, "the call and three polls");
  });

  test("an unreadable or missing Retry-After sleeps one second", async () => {
    const replies = [{ "retry-after": "soon" }, {}, { "retry-after": "0" }];
    let polls = 0;
    const client = createHttpClient({
      baseUrl: ORIGIN,
      fetch: async () => {
        const headers = replies[polls++];
        return headers === undefined ? new Response(null, { status: 204 }) : new Response('{"status":"pending"}', { status: 425, headers: { ...headers, "content-type": "application/json" } });
      },
    });
    const wait = sleeper();
    assert.equal((await client.wait("op1", { sleep: wait.sleep })).status, 204);
    assert.deepEqual(wait.sleeps, [1000, 1000, 0]);
  });

  test("a completed operation returns at once, without sleeping", async () => {
    const s = setup();
    const id = accepted(await s.client.deleteByQuery("orders", OLD, { async: "prefer" }));
    await s.runner.settle();
    const wait = sleeper();
    assert.equal((await s.client.wait(id, { sleep: wait.sleep })).status, 204);
    assert.deepEqual(wait.sleeps, []);
  });

  test("a failed operation ends the wait with the failure result; NOT_FOUND too", async () => {
    const s = setup();
    const id = accepted(await s.client.create("orders", { _id: "o3" }, { async: "prefer" }));
    const wait = sleeper(() => s.runner.settle());
    const failed = await s.client.wait(id, { sleep: wait.sleep });
    assert.equal(failed.status, 409);
    assert.equal(failed.error?.code, "CONFLICT");
    assert.equal((await s.client.wait("0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a99", { sleep: wait.sleep })).status, 404);
  });

  test("maxPolls bounds the number of polls: it throws when the operation is still pending", async () => {
    const s = setup();
    const id = accepted(await s.client.deleteByQuery("orders", OLD, { async: "prefer" }));
    const wait = sleeper();
    await assert.rejects(s.client.wait(id, { sleep: wait.sleep, maxPolls: 3 }), (error: unknown) => error instanceof Error && /still pending after 3 polls/.test(error.message));
    assert.equal(wait.sleeps.length, 2, "no sleep after the last poll");
    assert.equal(s.requests.length, 4);
    // Settled within the bound: fine.
    const wait2 = sleeper((call) => (call === 1 ? s.runner.settle() : undefined));
    assert.equal((await s.client.wait(id, { sleep: wait2.sleep, maxPolls: 2 })).status, 204);
    for (const maxPolls of [0, -1, 1.5, Number.NaN]) await assert.rejects(s.client.wait(id, { sleep: wait2.sleep, maxPolls }), TypeError, String(maxPolls));
  });

  test("an aborted signal stops the wait with its reason, before and during a sleep, and reaches fetch", async () => {
    const s = setup();
    const id = accepted(await s.client.deleteByQuery("orders", OLD, { async: "prefer" }));
    const before = new AbortController();
    before.abort(new Error("stop"));
    await assert.rejects(s.client.wait(id, { signal: before.signal }), /stop/);
    assert.equal(s.requests.length, 1, "no poll sent");
    // During the default sleep (Retry-After 1 s): aborting rejects now and clears the timer.
    const during = new AbortController();
    const waiting = s.client.wait(id, { signal: during.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    during.abort(new Error("enough"));
    await assert.rejects(waiting, /enough/);
    // An injected sleep gets the signal.
    let given: AbortSignal | undefined;
    const third = new AbortController();
    await assert.rejects(
      s.client.wait(id, {
        signal: third.signal,
        sleep: async (_ms, signal) => {
          given = signal;
          third.abort(new Error("third"));
          signal?.throwIfAborted();
        },
      }),
      /third/,
    );
    assert.equal(given, third.signal);
  });
});

describe("watch(): the SSE stream (HTTP_ASYNC_SSE, D174)", () => {
  /** Collects the events of a `watch()` in the background. */
  function collect<T>(iterable: AsyncIterable<T>): { events: T[]; done: Promise<void> } {
    const events: T[] = [];
    const done = (async () => {
      for await (const event of iterable) events.push(event);
    })();
    return { events, done };
  }

  test("yields progress, then done with the status, header fields and body of the completed response", async () => {
    const s = setup();
    const id = accepted(await s.client.deleteByQuery("orders", OLD, { async: "prefer" }));
    const [doc] = s.provider.testing.snapshot(OPERATIONS_COLLECTION) ?? [];
    s.provider.testing.seed(OPERATIONS_COLLECTION, [{ ...doc, progress: { done: 0, total: 3 } }]);
    const watching = collect(s.client.watch(id));
    // The stream registers its watcher after the lookup checks of `watch` (D336): let it before the run writes progress.
    for (let i = 0; i < 10 && watching.events.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 1));
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 1));
    await s.runner.settle();
    await watching.done;
    const { events } = watching;
    assert.deepEqual(events[0], { type: "progress", progress: { done: 0, total: 3 } }, "the current progress first");
    assert.ok(events.slice(0, -1).every((e) => e.type === "progress"));
    assert.deepEqual((events.at(-2) as { progress: unknown }).progress, { done: 3, total: 3 });
    const done = events.at(-1) as { type: string; status: number; headers: Record<string, string>; body: unknown };
    assert.equal(done.type, "done");
    assert.equal(done.status, 204);
    assert.equal(done.headers["modified-count"], "3");
    assert.equal(done.headers["correlation-id"], CORRELATION);
    assert.equal(done.body, null);
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    assert.match(s.requests.at(-1)?.headers.get("accept") ?? "", /^text\/event-stream, /);
  });

  test("a completed operation: one done event, the body decoded for ECSON (a failure's Problem Details stay plain)", async () => {
    const s = setup();
    const ok = accepted(await s.client.get("orders", "o1", { async: "prefer" }));
    const failed = accepted(await s.client.create("orders", { _id: "o3" }, { async: "prefer" }));
    await s.runner.settle();
    const events: unknown[] = [];
    for await (const event of s.client.watch(ok)) events.push(event);
    assert.equal(events.length, 1);
    const done = events[0] as { type: string; status: number; body: Resource };
    assert.deepEqual([done.type, done.status], ["done", 200]);
    assert.ok(done.body.at instanceof Date, "ECSON body decoded to host values");
    assert.equal(done.body._id, "o1");
    const bad: unknown[] = [];
    for await (const event of s.client.watch(failed)) bad.push(event);
    const [failure] = bad as [{ status: number; headers: Record<string, string>; body: { code: string } }];
    assert.equal(failure.status, 409);
    assert.equal(failure.headers["content-type"], "application/problem+json");
    assert.equal(failure.body.code, "CONFLICT");
  });

  test("an unknown operation throws its error; a response that is not a stream throws", async () => {
    const s = setup();
    await assert.rejects(
      (async () => {
        for await (const _ of s.client.watch("0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a99")) void _;
      })(),
      (error: unknown) => error instanceof Error && (error as { code?: string }).code === "NOT_FOUND",
    );
    const plain = createHttpClient({ baseUrl: ORIGIN, fetch: async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }) });
    await assert.rejects(
      (async () => {
        for await (const _ of plain.watch("x")) void _;
      })(),
      (error: unknown) => error instanceof Error && (error as { code?: string }).code === "INTERNAL",
    );
  });

  test("an aborted signal ends the stream with the abort reason and cancels the body", async () => {
    const s = setup();
    const id = accepted(await s.client.deleteByQuery("orders", OLD, { async: "prefer" }));
    const controller = new AbortController();
    const watching = collect(s.client.watch(id, { signal: controller.signal }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort(new Error("enough"));
    await assert.rejects(watching.done, /enough/);
  });

  describe("the SSE format (WHATWG)", () => {
    const encoder = new TextEncoder();
    /** A client whose Server answers a stream made of these chunks (text), recording whether the body was cancelled. */
    function streaming(chunks: (string | Uint8Array)[], extra: { fail?: Error } = {}): { client: HttpClient; state: { cancelled: boolean } } {
      const state = { cancelled: false };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
          if (extra.fail !== undefined) controller.error(extra.fail);
          else controller.close();
        },
        cancel() {
          state.cancelled = true;
        },
      });
      const client = createHttpClient({ baseUrl: ORIGIN, fetch: async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }) });
      return { client, state };
    }
    const DONE = 'event: done\ndata: {"operationId":"op1","status":200,"headers":{"content-type":"application/json"},"body":{"a":1}}\n\n';
    const read = async (client: HttpClient): Promise<unknown[]> => {
      const out: unknown[] = [];
      for await (const event of client.watch("op1")) out.push(event);
      return out;
    };

    test("CRLF, CR and LF line ends, comments, unknown events and fields, the optional space after the colon, a BOM", async () => {
      const text =
        "﻿: a comment\r\nevent: progress\r\nid: 7\r\nretry: 100\r\ndata:{\"done\":1}\r\n\r\n" +
        'event: tick\ndata: {"ignored":true}\n\n' +
        'event:progress\rdata: {"done":2,"total":5}\r\r' +
        "data: {\"done\":3}\n\n" + // no event field: a "message" event, not ours
        DONE;
      const { client } = streaming([text]);
      assert.deepEqual(await read(client), [
        { type: "progress", progress: { done: 1 } },
        { type: "progress", progress: { done: 2, total: 5 } },
        { type: "done", status: 200, headers: { "content-type": "application/json" }, body: { a: 1 } },
      ]);
    });

    test("any chunking of the bytes gives the same events (a CR LF pair, a UTF-8 character and a field split across chunks)", async () => {
      const text = 'event: progress\r\ndata: {"done":1,"note":"é€"}\r\n\r\n' + DONE.replace("data: ", "data: ").replace('"a":1', '"a":"ñ"');
      const bytes = encoder.encode(text);
      const expected = await read(streaming([bytes]).client);
      assert.equal(expected.length, 2);
      for (let size = 1; size <= 7; size += 1) {
        const chunks: Uint8Array[] = [];
        for (let at = 0; at < bytes.length; at += size) chunks.push(bytes.slice(at, at + size));
        assert.deepEqual(await read(streaming(chunks).client), expected, `chunks of ${size} bytes`);
      }
    });

    test("data over several lines is joined with a line feed: a done body that spans lines parses", async () => {
      const text = 'event: done\ndata: {"operationId":"op1","status":200,\ndata: "headers":{"content-type":"application/json"},\ndata: "body":[\ndata:   1,\ndata:   2]}\n\n';
      assert.deepEqual(await read(streaming([text]).client), [{ type: "done", status: 200, headers: { "content-type": "application/json" }, body: [1, 2] }]);
    });

    test("the stream ends after done: later events are not read and the body is cancelled", async () => {
      const { client, state } = streaming([DONE, 'event: progress\ndata: {"done":9}\n\n']);
      const events = await read(client);
      assert.equal(events.length, 1);
      assert.equal(state.cancelled, true);
    });

    test("leaving the loop early cancels the stream", async () => {
      const { client, state } = streaming(['event: progress\ndata: {"done":1}\n\n', 'event: progress\ndata: {"done":2}\n\n']);
      for await (const event of client.watch("op1")) {
        assert.equal(event.type, "progress");
        break;
      }
      assert.equal(state.cancelled, true);
    });

    test("a stream that ends without done ends the iteration; an event cut before its blank line is dropped", async () => {
      assert.deepEqual(await read(streaming(['event: progress\ndata: {"done":1}\n\nevent: progress\ndata: {"done":2}\n']).client), [{ type: "progress", progress: { done: 1 } }]);
      assert.deepEqual(await read(streaming([""]).client), []);
    });

    test("an event longer than maxEventLength fails the iteration with an Error and cancels the stream (D174, amended)", async () => {
      // No line break at all: the pending text alone passes the bound.
      const flood = streaming(["data: ", "x".repeat(600), "x".repeat(600), "never read"]);
      await assert.rejects(
        (async () => {
          for await (const _ of flood.client.watch("op1", { maxEventLength: 1000 })) void _;
        })(),
        (error: unknown) => error instanceof Error && /maxEventLength/.test(error.message),
      );
      assert.equal(flood.state.cancelled, true);
      // Many data lines of one event, never dispatched: their sum passes it too.
      const lines = streaming(["data: aaaaaaaaaa\n".repeat(200)]);
      await assert.rejects(
        (async () => {
          for await (const _ of lines.client.watch("op1", { maxEventLength: 1000 })) void _;
        })(),
        /maxEventLength/,
      );
      // At the bound, events still parse; a bad bound is a TypeError.
      assert.equal((await (async () => {
        const out: unknown[] = [];
        for await (const event of streaming([DONE]).client.watch("op1", { maxEventLength: DONE.length })) out.push(event);
        return out;
      })()).length, 1);
      for (const bad of [0, -1, 1.5, "big"]) {
        await assert.rejects(
          (async () => {
            for await (const _ of streaming([DONE]).client.watch("op1", { maxEventLength: bad as number })) void _;
          })(),
          TypeError,
        );
      }
    });

    test("a long line in many small chunks parses in linear time (no rescan of the pending text)", async () => {
      const payload = `{"done":1,"note":"${"y".repeat(2_000_000)}"}`;
      const text = `event: progress\ndata: ${payload}\n\n${DONE}`;
      const chunks: string[] = [];
      for (let at = 0; at < text.length; at += 64) chunks.push(text.slice(at, at + 64));
      const started = performance.now();
      const events = await read(streaming(chunks).client);
      assert.equal(events.length, 2);
      assert.ok(performance.now() - started < 2000, `took ${Math.round(performance.now() - started)} ms`);
    });

    test("an event whose data is not what the format says is an INTERNAL error; a stream failure propagates", async () => {
      for (const text of ["event: progress\ndata: nope\n\n", "event: progress\ndata: [1]\n\n", 'event: done\ndata: {"status":"x"}\n\n', "event: done\ndata: 3\n\n"]) {
        await assert.rejects(read(streaming([text]).client), (error: unknown) => (error as { code?: string }).code === "INTERNAL", text);
      }
      await assert.rejects(read(streaming(['event: progress\ndata: {"done":1}\n\n'], { fail: new Error("reset") }).client), /reset/);
    });
  });
});

describe("callback receivers (verifyWebhook, WebhookVerificationError, D171, D174)", () => {
  test("verifyWebhook verifies the callback the Server delivered, and its payload is what watch() yields", async () => {
    const keys = await generateWebhookKeys();
    const s = setup({ callbacks: { secretKey: keys.secretKey } });
    const result = await s.client.deleteByQuery("orders", OLD, { async: "prefer", callback: { url: HOOK, errorUrl: ERROR_HOOK } });
    const id = accepted(result);
    await s.runner.settle();
    assert.equal(s.deliveries.length, 1);
    const [delivery] = s.deliveries as [Delivery];
    assert.equal(delivery.url, HOOK);
    const common = { headers: delivery.headers, body: delivery.body, now: () => delivery.at };
    // D338: the client reports the endpoint IDs of the 202; without a principal they are those of the URLs alone.
    const endpointId = await webhookEndpointId(HOOK);
    assert.equal(result.operation?.callbackEndpointId, endpointId);
    assert.equal(result.operation?.callbackErrorEndpointId, await webhookEndpointId(ERROR_HOOK));
    const payload = (await verifyWebhook({ ...common, publicKeys: [await publicKeyOf(keys.secretKey)], endpointId })) as { type: string; data: Record<string, unknown> };
    assert.equal(payload.type, "crud.operation.succeeded");
    const events: Record<string, unknown>[] = [];
    for await (const event of s.client.watch(id)) events.push(event);
    const { type, ...done } = events[0] as { type: string };
    assert.equal(type, "done");
    assert.deepEqual(done, { status: payload.data.status, headers: payload.data.headers, body: payload.data.body });
    assert.equal(payload.data.operationId, id);
    // A receiver that checks the wrong key, or a tampered body, gets a WebhookVerificationError.
    const other = await generateWebhookKeys();
    await assert.rejects(verifyWebhook({ ...common, publicKeys: [other.publicKey], endpointId }), WebhookVerificationError);
    await assert.rejects(verifyWebhook({ ...common, body: delivery.body.replace("succeeded", "failed"), publicKeys: [await publicKeyOf(keys.secretKey)], endpointId }), WebhookVerificationError);
  });

  test("a failed operation is delivered to Callback-Error", async () => {
    const s = setup();
    const result = await s.client.create("orders", { _id: "o3" }, { async: "prefer", callback: { url: HOOK, errorUrl: ERROR_HOOK } });
    accepted(result);
    await s.runner.settle();
    const [delivery] = s.deliveries as [Delivery];
    assert.equal(delivery.url, ERROR_HOOK);
    const publicKeys = [await publicKeyOf(SECRET_KEY)];
    const endpointId = result.operation?.callbackErrorEndpointId as string;
    const payload = (await verifyWebhook({ headers: delivery.headers, body: delivery.body, publicKeys, endpointId, now: () => delivery.at })) as { type: string; data: { status: number } };
    assert.equal(payload.type, "crud.operation.failed");
    assert.equal(payload.data.status, 409);
  });
});
