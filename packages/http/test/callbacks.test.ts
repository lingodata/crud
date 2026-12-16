import { asyncOperations, inProcessRunner, manualRunner, OPERATIONS_COLLECTION, type AsyncOptions } from "@crud-api/async";
import { createCrudServer, type CrudServer, type Resource } from "@crud-api/core";
import { createMemoryProvider, type MemoryProvider } from "@crud-api/memory";
import { createFetchHandler } from "../src/handler.ts";
import { formatHttpDate } from "../src/headers.ts";
import { toOperationRequest, type HttpCallbackOptions, type HttpOptions } from "../src/request.ts";
import { publicKeyOf, verifyWebhook, webhookEndpointId } from "../src/webhooks.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const ORIGIN = "http://api.test";
const NOW = Date.UTC(2026, 11, 5, 12);
const DAY = 86_400_000;
const CORRELATION = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90";
const HOOK = "https://hooks.example/crud";
const ERROR_HOOK = "https://hooks.example/crud-errors";
// RFC 8032 section 7.1, test 1: the Ed25519 seed; the Standard Webhooks `v1` example secret.
const SECRET_KEY = "whsk_" + btoa(String.fromCharCode(...(("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60".match(/../g) as string[]).map((h) => parseInt(h, 16)))));
const SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const DEFAULT_DELAYS = [5_000, 300_000, 1_800_000, 7_200_000, 18_000_000, 36_000_000, 50_400_000, 72_000_000, 86_400_000];

const ORDERS: readonly Resource[] = Object.freeze([
  { _id: "o1", status: "old", n: 1 },
  { _id: "o2", status: "old", n: 2 },
  { _id: "o3", status: "new", n: 3 },
  { _id: "o4", status: "old", n: 4 },
]);

interface Delivery {
  url: string;
  method: string | undefined;
  headers: Headers;
  body: string;
  redirect: string | undefined;
  signal: AbortSignal | undefined;
  /** The callback clock when the attempt was made. */
  at: number;
}

type Answer = Response | Error | (() => Response | Promise<Response>);

interface Setup {
  server: CrudServer;
  provider: MemoryProvider;
  runner: ReturnType<typeof manualRunner>;
  deliveries: Delivery[];
  sleeps: number[];
  /** Queues the answers of the next attempts; once empty, every attempt is a `200`. */
  answer(...answers: Answer[]): void;
  /** The callback clock (the recording `sleep` moves it). */
  clock(): number;
  send(method: string, target: string, headers?: Record<string, string>, body?: string): Promise<Response>;
}

interface SetupOptions {
  callbacks?: Partial<HttpCallbackOptions> | false;
  async?: AsyncOptions | false;
  http?: HttpOptions;
}

/** A fixed `random`: every byte `byte`, so the jitter factor is `0.8 + 0.4 * u` with `u = 0xbbbbbbbb / 2^32`. */
const fixedRandom =
  (byte: number) =>
  (bytes: Uint8Array): Uint8Array =>
    bytes.fill(byte);

/** The jitter factor of `fixedRandom(byte)`: the first four bytes as a big-endian unsigned integer over 2^32. */
const factorOf = (byte: number): number => 0.8 + (0.4 * (byte * 0x1010101)) / 2 ** 32;

function setup(options: SetupOptions = {}): Setup {
  const provider = createMemoryProvider({ collections: { orders: {} } });
  provider.testing.seed("orders", ORDERS);
  const runner = manualRunner();
  const extensions = options.async === false ? [] : [asyncOperations({ runner, ...options.async })];
  const server = createCrudServer({ provider, extensions, clock: () => NOW });
  const deliveries: Delivery[] = [];
  const sleeps: number[] = [];
  const answers: Answer[] = [];
  let now = NOW + 5_000;
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    deliveries.push({
      url: String(input),
      method: init?.method,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
      redirect: init?.redirect,
      signal: init?.signal ?? undefined,
      at: now,
    });
    const next = answers.shift() ?? new Response(null, { status: 200 });
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next() : next;
  };
  const callbacks: HttpCallbackOptions | undefined =
    options.callbacks === false
      ? undefined
      : {
          allowedHosts: ["hooks.example"],
          secretKey: SECRET_KEY,
          secret: SECRET,
          fetch: fetch as typeof globalThis.fetch,
          sleep: async (ms) => {
            sleeps.push(ms);
            now += ms;
          },
          clock: () => now,
          random: fixedRandom(0x80),
          ...options.callbacks,
        };
  const handle = createFetchHandler(server, { ...options.http, ...(callbacks === undefined ? {} : { callbacks }) });
  return {
    server,
    provider,
    runner,
    deliveries,
    sleeps,
    answer: (...more) => void answers.push(...more),
    clock: () => now,
    send: (method, target, headers = {}, body) => handle(new Request(`${ORIGIN}${target}`, { method, headers, ...(body === undefined ? {} : { body }) })),
  };
}

const ASYNC = { prefer: "respond-async", "correlation-id": CORRELATION };
const DELETE_OLD = "/orders?status=old";
/** A `create` that fails with CONFLICT (`o3` exists, and stays after DELETE_OLD) once run. */
const CONFLICT: [string, string, Record<string, string>, string] = ["POST", "/orders", { ...ASYNC, "content-type": "application/json" }, '{"_id":"o3"}'];

/** The Operation ID of a `202`. */
function operationId(response: Response): string {
  assert.equal(response.status, 202);
  return response.headers.get("operation-id") as string;
}

/** Every header field of a response, lowercase names (S91). */
function headersOf(response: Response): Record<string, string> {
  const out: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    out[name] = value;
  });
  return out;
}

const parse = (delivery: Delivery | undefined): Record<string, unknown> => JSON.parse((delivery as Delivery).body) as Record<string, unknown>;

describe("callback delivery (HTTP_ASYNC_STANDARD_WEBHOOKS, HTTP_ASYNC_CALLBACK_PAYLOAD, D173)", () => {
  test("a succeeded operation is POSTed to Callback, signed with v2a then v1, with the exact payload", async () => {
    const s = setup();
    const accepted = await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK });
    const id = operationId(accepted);
    assert.equal(accepted.headers.get("location"), `${ORIGIN}/@operations/${id}`, "Location is sent with callbacks (HTTP_ASYNC_CALLBACK_HEADERS)");
    assert.equal(s.deliveries.length, 0, "nothing is delivered before the operation completes");
    await s.runner.settle();
    assert.equal(s.deliveries.length, 1);
    const [delivery] = s.deliveries as [Delivery];
    assert.equal(delivery.url, HOOK);
    assert.equal(delivery.method, "POST");
    assert.equal(delivery.redirect, "manual");
    assert.ok(delivery.signal instanceof AbortSignal, "every attempt has a timeout signal");
    assert.equal(delivery.headers.get("content-type"), "application/json");
    assert.equal(delivery.headers.get("webhook-id"), id);
    assert.equal(delivery.headers.get("webhook-timestamp"), String(Math.floor(delivery.at / 1000)));
    const signature = delivery.headers.get("webhook-signature") as string;
    assert.match(signature, /^v2a,[A-Za-z0-9+/]+=* v1,[A-Za-z0-9+/]+=*$/);
    const now = (): number => delivery.at;
    // S88: v2a signs over the endpoint ID of the callback URL, which the receiver derives from its own URL.
    const endpointId = await webhookEndpointId(HOOK);
    const verified = await verifyWebhook({ headers: delivery.headers, body: delivery.body, publicKeys: [await publicKeyOf(SECRET_KEY)], endpointId, now });
    const elsewhere = { headers: delivery.headers, body: delivery.body, publicKeys: [await publicKeyOf(SECRET_KEY)], endpointId: await webhookEndpointId(ERROR_HOOK), now };
    await assert.rejects(verifyWebhook(elsewhere), /no matching signature/, "a delivery for one URL does not verify at another");
    assert.deepEqual(await verifyWebhook({ headers: delivery.headers, body: delivery.body, secrets: [SECRET], now }), verified);
    // The payload carries the response the operation URL returns (without a Correlation-ID of its own: the original's).
    const replay = await s.send("GET", `/@operations/${id}`);
    assert.equal(replay.status, 204);
    assert.deepEqual(verified, {
      type: "crud.operation.succeeded",
      timestamp: new Date(NOW).toISOString(),
      data: { operationId: id, status: 204, headers: headersOf(replay), body: null },
    });
    const headers = (verified as { data: { headers: Record<string, string> } }).data.headers;
    assert.equal(headers["modified-count"], "3");
    assert.equal(headers["correlation-id"], CORRELATION);
    assert.equal(headers.expires, formatHttpDate(NOW + DAY));
  });

  test("only the configured signature: v2a alone, v1 alone", async () => {
    const a = setup({ callbacks: { secret: undefined } });
    await a.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK });
    await a.runner.settle();
    assert.match(a.deliveries[0]?.headers.get("webhook-signature") as string, /^v2a,[^ ]+$/);
    const b = setup({ callbacks: { secretKey: undefined } });
    await b.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK });
    await b.runner.settle();
    const delivery = b.deliveries[0] as Delivery;
    assert.match(delivery.headers.get("webhook-signature") as string, /^v1,[^ ]+$/);
    await verifyWebhook({ headers: delivery.headers, body: delivery.body, secrets: [SECRET], now: () => delivery.at });
  });

  test("a failed operation goes to Callback-Error, with the Problem Details as body", async () => {
    const s = setup();
    const [method, target, headers, body] = CONFLICT;
    const id = operationId(await s.send(method, target, { ...headers, callback: HOOK, "callback-error": ERROR_HOOK }, body));
    await s.runner.settle();
    assert.deepEqual(
      s.deliveries.map((d) => d.url),
      [ERROR_HOOK],
    );
    const replay = await s.send("GET", `/@operations/${id}`);
    assert.equal(replay.status, 409);
    assert.deepEqual(parse(s.deliveries[0]), {
      type: "crud.operation.failed",
      timestamp: new Date(NOW).toISOString(),
      data: { operationId: id, status: 409, headers: headersOf(replay), body: JSON.parse(await replay.text()) as unknown },
    });
  });

  test("a failed operation goes to Callback when there is no Callback-Error", async () => {
    const s = setup();
    const [method, target, headers, body] = CONFLICT;
    await s.send(method, target, { ...headers, callback: HOOK }, body);
    await s.runner.settle();
    assert.deepEqual(
      s.deliveries.map((d) => d.url),
      [HOOK],
    );
    assert.equal(parse(s.deliveries[0]).type, "crud.operation.failed");
  });

  test("Callback-Error alone: failures are delivered, successes are not", async () => {
    const s = setup();
    await s.send("DELETE", DELETE_OLD, { ...ASYNC, "callback-error": ERROR_HOOK });
    await s.runner.settle();
    assert.equal(s.deliveries.length, 0);
    const [method, target, headers, body] = CONFLICT;
    await s.send(method, target, { ...headers, "callback-error": ERROR_HOOK }, body);
    await s.runner.settle();
    assert.deepEqual(
      s.deliveries.map((d) => d.url),
      [ERROR_HOOK],
    );
  });

  test("the body is the response's text verbatim: integers above 2^53 keep their digits", async () => {
    const s = setup({ async: { operations: ["get"] } });
    s.provider.testing.seed("orders", [...ORDERS, { _id: "big", n: 9007199254740993n }]);
    const id = operationId(await s.send("GET", "/orders/big", { ...ASYNC, accept: "application/json", callback: HOOK }));
    await s.runner.settle();
    const text = s.deliveries[0]?.body as string;
    assert.ok(text.includes(`"body":{"_id":"big","n":9007199254740993}}}`), text);
    assert.ok(text.startsWith(`{"type":"crud.operation.succeeded","timestamp":"${new Date(NOW).toISOString()}","data":{"operationId":"${id}","status":200,"headers":{`), text);
    // The done event of the progress stream carries the same data.
    const stream = await (await s.send("GET", `/@operations/${id}`, { accept: "text/event-stream" })).text();
    assert.ok(stream.includes(`"body":{"_id":"big","n":9007199254740993}}`), stream);
  });

  test("maxBodyBytes: a payload over the limit has no body and truncated: true (HTTP_ASYNC_CALLBACK_LARGE)", async () => {
    const full = setup({ async: { operations: ["get"] } });
    const id = operationId(await full.send("GET", "/orders/o1", { ...ASYNC, accept: "application/json", callback: HOOK }));
    await full.runner.settle();
    const size = new TextEncoder().encode(full.deliveries[0]?.body).length;
    assert.deepEqual((parse(full.deliveries[0]).data as { body: unknown }).body, { _id: "o1", status: "old", n: 1 });

    const exact = setup({ async: { operations: ["get"] }, callbacks: { maxBodyBytes: size } });
    await exact.send("GET", "/orders/o1", { ...ASYNC, accept: "application/json", callback: HOOK });
    await exact.runner.settle();
    assert.deepEqual((parse(exact.deliveries[0]).data as { body: unknown }).body, { _id: "o1", status: "old", n: 1 }, "a payload of exactly maxBodyBytes keeps its body");

    const small = setup({ async: { operations: ["get"] }, callbacks: { maxBodyBytes: size - 1 } });
    const other = operationId(await small.send("GET", "/orders/o1", { ...ASYNC, accept: "application/json", callback: HOOK }));
    await small.runner.settle();
    const payload = parse(small.deliveries[0]);
    const data = payload.data as Record<string, unknown>;
    assert.equal(data.operationId, other);
    assert.equal(data.status, 200);
    assert.equal(data.truncated, true);
    assert.equal("body" in data, false);
    assert.equal((data.headers as Record<string, string>)["content-type"], "application/json");
    assert.ok(id !== other);
  });

  test("the size is counted in UTF-8 bytes", async () => {
    const s = setup({ async: { operations: ["get"] } });
    s.provider.testing.seed("orders", [{ _id: "u", name: "ãé" }]);
    await s.send("GET", "/orders/u", { ...ASYNC, accept: "application/json", callback: HOOK });
    await s.runner.settle();
    const text = s.deliveries[0]?.body as string;
    const bytes = new TextEncoder().encode(text).length;
    assert.equal(bytes, text.length + 2);
    const t = setup({ async: { operations: ["get"] }, callbacks: { maxBodyBytes: text.length } });
    t.provider.testing.seed("orders", [{ _id: "u", name: "ãé" }]);
    await t.send("GET", "/orders/u", { ...ASYNC, accept: "application/json", callback: HOOK });
    await t.runner.settle();
    assert.equal((parse(t.deliveries[0]).data as { truncated?: boolean }).truncated, true);
  });

  test("waitUntil covers the delivery", async () => {
    const promises: Promise<unknown>[] = [];
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let delivered = 0;
    const s = setup({
      async: { runner: inProcessRunner() },
      http: { meta: () => ({ waitUntil: (promise: Promise<unknown>) => void promises.push(promise) }) },
      callbacks: {
        fetch: (async () => {
          await gate;
          delivered += 1;
          return new Response(null, { status: 204 });
        }) as typeof fetch,
      },
    });
    operationId(await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK }));
    assert.equal(promises.length, 1);
    let settled = false;
    const all = Promise.all(promises).then(() => {
      settled = true;
    });
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    assert.equal(settled, false, "the promise given to waitUntil waits for the delivery");
    release();
    await all;
    assert.equal(delivered, 1);
  });
});

describe("retries (HTTP_ASYNC_CALLBACK_RETRIES, D173)", () => {
  test("503 with Retry-After: 7, then 500, then 200: three attempts, after 7 s then the jittered second delay", async () => {
    const s = setup();
    s.answer(new Response(null, { status: 503, headers: { "retry-after": "7" } }), new Response("oops", { status: 500 }));
    await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK });
    await s.runner.settle();
    assert.equal(s.deliveries.length, 3);
    assert.deepEqual(s.sleeps, [7_000, Math.round(300_000 * factorOf(0x80))]);
    // A new timestamp and signature per attempt, the same id and body.
    const timestamps = s.deliveries.map((d) => d.headers.get("webhook-timestamp"));
    assert.deepEqual(timestamps, s.deliveries.map((d) => String(Math.floor(d.at / 1000))));
    assert.equal(new Set(timestamps).size, 3);
    assert.equal(new Set(s.deliveries.map((d) => d.body)).size, 1);
    assert.equal(new Set(s.deliveries.map((d) => d.headers.get("webhook-id"))).size, 1);
    for (const d of s.deliveries) await verifyWebhook({ headers: d.headers, body: d.body, secrets: [SECRET], now: () => d.at });
  });

  test("the jitter factor lies in [0.8, 1.2), from random", async () => {
    for (const byte of [0x00, 0x40, 0xff]) {
      const s = setup({ callbacks: { random: fixedRandom(byte) } });
      s.answer(new Response(null, { status: 500 }));
      await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK });
      await s.runner.settle();
      assert.deepEqual(s.sleeps, [Math.round(5_000 * factorOf(byte))], String(byte));
    }
    assert.equal(Math.round(5_000 * factorOf(0x00)), 4_000);
    assert.ok(factorOf(0xff) < 1.2);
  });

  test("Retry-After as an HTTP-date waits until that date, by the callback clock", async () => {
    const s = setup();
    s.answer(() => new Response(null, { status: 429, headers: { "retry-after": formatHttpDate(s.clock() + 60_000) } }));
    await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK });
    await s.runner.settle();
    assert.deepEqual(s.sleeps, [60_000]);
    assert.equal(s.deliveries.length, 2);
  });

  test("a Retry-After longer than the largest scheduled delay waits that delay (D173, amended)", async () => {
    const s = setup();
    s.answer(
      new Response(null, { status: 503, headers: { "retry-after": "99999999" } }),
      () => new Response(null, { status: 429, headers: { "retry-after": formatHttpDate(s.clock() + 400 * DAY) } }),
    );
    await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK });
    await s.runner.settle();
    assert.deepEqual(s.sleeps, [DAY, DAY]);
    const custom = setup({ callbacks: { retryDelays: [10, 20] } });
    custom.answer(new Response(null, { status: 503, headers: { "retry-after": "3600" } }));
    await custom.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK });
    await custom.runner.settle();
    assert.deepEqual(custom.sleeps, [20]);
  });

  test("a Retry-After that is neither delta-seconds nor an IMF-fixdate is ignored: the scheduled delay applies", async () => {
    for (const value of ["-1", "1.5", " ", "2030-01-01T00:00", "2030-01-01T00:00:00Z", "Tue, 1 Jan 2030 00:00:00 GMT", "Tuesday, 01-Jan-30 00:00:00 GMT", "Tue Jan  1 00:00:00 2030", "Tue, 01 Jan 2030 00:00:00 UTC", "Xyz, 01 Jan 2030 00:00:00 GMT", "Tue, 01 Jan 2030 25:00:00 GMT"]) {
      const s = setup({ callbacks: { random: fixedRandom(0x00) } });
      s.answer(new Response(null, { status: 503, headers: { "retry-after": value } }));
      await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK });
      await s.runner.settle();
      assert.deepEqual(s.sleeps, [4_000], JSON.stringify(value));
    }
  });

  test("every failure: delivery stops after the last delay of the default schedule", async () => {
    const s = setup({ callbacks: { random: fixedRandom(0x00) } });
    s.answer(...Array.from({ length: 20 }, () => new Response(null, { status: 500 })));
    const id = operationId(await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK }));
    await s.runner.settle();
    assert.equal(s.deliveries.length, DEFAULT_DELAYS.length + 1);
    assert.deepEqual(
      s.sleeps,
      DEFAULT_DELAYS.map((ms) => Math.round(ms * 0.8)),
    );
    // Nothing of the failed delivery reaches the state.
    const replay = await s.send("GET", `/@operations/${id}`);
    assert.equal(replay.status, 204);
  });

  test("a custom schedule: retryDelays", async () => {
    const s = setup({ callbacks: { retryDelays: [10, 20], random: fixedRandom(0x00) } });
    s.answer(...Array.from({ length: 5 }, () => new Response(null, { status: 502 })));
    await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK });
    await s.runner.settle();
    assert.equal(s.deliveries.length, 3);
    assert.deepEqual(s.sleeps, [8, 16]);
  });

  test("a network failure or a timeout is retried", async () => {
    const s = setup();
    const timeout = new Error("The operation was aborted due to timeout");
    timeout.name = "TimeoutError";
    s.answer(new TypeError("fetch failed"), timeout);
    await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK });
    await s.runner.settle();
    assert.equal(s.deliveries.length, 3);
    assert.equal(s.sleeps.length, 2);
  });

  test("a redirect is a failure: it is not followed but retried", async () => {
    const s = setup();
    s.answer(new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }));
    await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK });
    await s.runner.settle();
    assert.deepEqual(
      s.deliveries.map((d) => d.url),
      [HOOK, HOOK],
    );
  });

  test("410 stops delivery to that URL, for later operations too; other URLs still receive theirs", async () => {
    const s = setup();
    s.answer(new Response(null, { status: 410 }));
    await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK });
    await s.runner.settle();
    assert.equal(s.deliveries.length, 1);
    assert.deepEqual(s.sleeps, []);
    await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK });
    await s.runner.settle();
    assert.equal(s.deliveries.length, 1, "the URL is disabled");
    const [method, target, headers, body] = CONFLICT;
    await s.send(method, target, { ...headers, callback: HOOK, "callback-error": ERROR_HOOK }, body);
    await s.runner.settle();
    assert.deepEqual(
      s.deliveries.map((d) => d.url),
      [HOOK, ERROR_HOOK],
    );
  });

  test("the URLs disabled by 410 are capped at 1000, the oldest dropped first (D173, amended)", async () => {
    const s = setup({ async: { maxRunning: 2000 } }); // the 1001 operations are all accepted before one runs (D332)
    const url = (n: number): string => `${HOOK}?n=${n}`;
    for (let n = 0; n <= 1000; n++) {
      s.answer(new Response(null, { status: 410 }));
      await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: url(n) });
    }
    await s.runner.settle();
    assert.equal(s.deliveries.length, 1001);
    // URL 0 was dropped when URL 1000 came in; URL 1 is still disabled.
    for (const n of [0, 1]) await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: url(n) });
    await s.runner.settle();
    assert.deepEqual(
      s.deliveries.slice(1001).map((d) => d.url),
      [url(0)],
    );
  });

  test("410 during the retries stops them", async () => {
    const s = setup();
    s.answer(new Response(null, { status: 500 }), new Response(null, { status: 410 }));
    await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: HOOK });
    await s.runner.settle();
    assert.equal(s.deliveries.length, 2);
    assert.equal(s.sleeps.length, 1);
  });
});

describe("callback URLs (ASYNC_CALLBACK_URL, HTTP_ASYNC_CALLBACK_HEADERS, S92)", () => {
  for (const [label, headers] of [
    ["a host outside allowedHosts", { callback: "https://internal.local/hook" }],
    ["a relative URL", { callback: "/hook" }],
    ["an ftp: URL", { callback: "ftp://hooks.example/hook" }],
    ["a text that is no URL", { callback: "not a url" }],
    ["a bad Callback-Error", { callback: HOOK, "callback-error": "https://169.254.169.254/latest" }],
  ] as const) {
    test(`${label} is 400 INVALID_INPUT, rule ASYNC_CALLBACK_URL, and nothing runs or is stored`, async () => {
      const s = setup();
      const response = await s.send("DELETE", DELETE_OLD, { ...ASYNC, ...headers });
      assert.equal(response.status, 400);
      assert.equal(response.headers.get("content-type"), "application/problem+json");
      assert.equal(response.headers.get("correlation-id"), CORRELATION);
      const body = JSON.parse(await response.text()) as { code: string };
      assert.equal(body.code, "INVALID_INPUT");
      assert.equal(s.runner.size, 0);
      assert.equal(s.provider.testing.snapshot(OPERATIONS_COLLECTION)?.length ?? 0, 0);
      assert.equal(s.provider.testing.snapshot("orders")?.length, 4);
      const mapping = await toOperationRequest(s.server, new Request(`${ORIGIN}${DELETE_OLD}`, { method: "DELETE", headers: { ...ASYNC, ...headers } }), {
        callbacks: { allowedHosts: ["hooks.example"], secret: SECRET },
      });
      assert.equal(mapping.kind, "response");
      if (mapping.kind === "response") assert.equal(mapping.error.rule, "ASYNC_CALLBACK_URL");
    });
  }

  test("allowedHosts: case-insensitive hosts; an entry without port matches any port, one with a port only that port", async () => {
    const cases: [readonly string[], string, boolean][] = [
      [["hooks.example"], "https://HOOKS.example/x", true],
      [["Hooks.Example"], "http://hooks.example:8080/x", true],
      [["hooks.example:8443"], "https://hooks.example:8443/x", true],
      [["hooks.example:8443"], "https://hooks.example/x", false],
      [["hooks.example:443"], "https://hooks.example/x", true],
      [["hooks.example:80"], "http://hooks.example/x", true],
      [["hooks.example"], "https://sub.hooks.example/x", false],
      [["hooks.example"], "https://hooks.example.evil/x", false],
      [["[::1]:9000"], "http://[::1]:9000/x", true],
      [[], "https://hooks.example/x", false],
    ];
    for (const [allowedHosts, callback, ok] of cases) {
      const s = setup({ callbacks: { allowedHosts } });
      const response = await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback });
      assert.equal(response.status, ok ? 202 : 400, `${allowedHosts.join(",")} ${callback}`);
      await s.runner.settle();
      assert.deepEqual(
        s.deliveries.map((d) => d.url),
        ok ? [new URL(callback).href] : [],
      );
    }
  });

  test("Callback on a synchronous run is ignored, even when it is not acceptable", async () => {
    const s = setup();
    const response = await s.send("DELETE", DELETE_OLD, { callback: "ftp://nowhere/" });
    assert.equal(response.status, 204);
    const fine = await s.send("DELETE", "/orders?status=new", { callback: HOOK });
    assert.equal(fine.status, 204);
    await s.runner.settle();
    assert.equal(s.deliveries.length, 0);
  });

  test("Prefer: respond-async on a sync-only operation: an acceptable Callback is ignored", async () => {
    const s = setup({ async: { operations: ["deleteByQuery"] } });
    const response = await s.send("GET", "/orders", { ...ASYNC, callback: HOOK });
    assert.equal(response.status, 200);
    await s.runner.settle();
    assert.equal(s.deliveries.length, 0);
  });

  test("without callbacks in the options, Callback is ignored as any unknown field", async () => {
    const s = setup({ callbacks: false });
    const id = operationId(await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: "ftp://nowhere/" }));
    await s.runner.settle();
    assert.equal((await s.send("GET", `/@operations/${id}`)).status, 204);
  });

  test("without the Async extension, Callback is ignored", async () => {
    const s = setup({ async: false });
    const response = await s.send("DELETE", DELETE_OLD, { ...ASYNC, callback: "ftp://nowhere/" });
    assert.equal(response.status, 204);
    assert.equal(s.deliveries.length, 0);
  });
});

describe("callback options (D173)", () => {
  test("neither secretKey nor secret: TypeError at construction", () => {
    const server = createCrudServer({ provider: createMemoryProvider({ collections: { orders: {} } }), extensions: [asyncOperations({ runner: manualRunner() })] });
    assert.throws(() => createFetchHandler(server, { callbacks: { allowedHosts: ["hooks.example"] } }), TypeError);
    assert.throws(() => createFetchHandler(server, { callbacks: { allowedHosts: ["hooks.example"], secretKey: "whsec_abc" } }), TypeError);
    assert.throws(() => createFetchHandler(server, { callbacks: { allowedHosts: ["hooks.example"], secret: "whsk_abc" } }), TypeError);
    assert.throws(() => createFetchHandler(server, { callbacks: { allowedHosts: "hooks.example" as unknown as string[], secret: SECRET } }), TypeError);
  });

  test("a key that signWebhook would refuse is a TypeError at construction: bad base64, wrong length", () => {
    const server = createCrudServer({ provider: createMemoryProvider({ collections: { orders: {} } }), extensions: [asyncOperations({ runner: manualRunner() })] });
    const allowedHosts = ["hooks.example"];
    for (const secretKey of ["whsk_abc", "whsk_" + btoa("abc"), "whsk_" + btoa("x".repeat(31)), "whsk_" + btoa("x".repeat(33)), "whsk_!!!!"]) {
      assert.throws(() => createFetchHandler(server, { callbacks: { allowedHosts, secretKey } }), TypeError, secretKey);
    }
    for (const secret of ["whsec_" + btoa("x".repeat(10)), "whsec_" + btoa("x".repeat(23)), "whsec_" + btoa("x".repeat(65)), "whsec_abc", "whsec_"]) {
      assert.throws(() => createFetchHandler(server, { callbacks: { allowedHosts, secret } }), TypeError, secret);
    }
    // The limits themselves are accepted, as are the test keys.
    createFetchHandler(server, { callbacks: { allowedHosts, secret: "whsec_" + btoa("x".repeat(24)) } });
    createFetchHandler(server, { callbacks: { allowedHosts, secret: "whsec_" + btoa("x".repeat(64)) } });
    createFetchHandler(server, { callbacks: { allowedHosts, secretKey: SECRET_KEY, secret: SECRET } });
  });
});

describe("pending deliveries (ASYNC_CALLBACK_LIMIT, D330)", () => {
  /** Holds every attempt until `open()`; the operations run at once (`inProcessRunner`), so deliveries overlap. */
  function gated(callbacks: Partial<HttpCallbackOptions>, http: HttpOptions = {}) {
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const s = setup({ async: { runner: inProcessRunner() }, callbacks, http });
    const hold = async (): Promise<Response> => {
      await gate;
      return new Response(null, { status: 200 });
    };
    s.answer(hold, hold, hold, hold, hold);
    return { s, open };
  }
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

  test("past maxPending the callback is not sent; the state stays retrievable", async () => {
    const { s, open } = gated({ maxPending: 2 });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(operationId(await s.send("POST", "/orders", { ...ASYNC, "content-type": "application/json", callback: HOOK }, `{"_id":"n${i}"}`)));
    await tick();
    assert.equal(s.deliveries.length, 2);
    open();
    await tick();
    assert.equal(s.deliveries.length, 2);
    const state = await s.send("GET", `/@operations/${ids[2]}`);
    assert.equal(state.status, 201);
    // Once the deliveries end, the next one is sent again.
    operationId(await s.send("POST", "/orders", { ...ASYNC, "content-type": "application/json", callback: HOOK }, '{"_id":"n9"}'));
    await tick();
    assert.equal(s.deliveries.length, 3);
  });

  test("maxPendingPerPrincipal counts by principal key: one principal is capped, another still receives", async () => {
    const http: HttpOptions = { meta: (request) => ({ principal: request.headers.get("x-user") ?? undefined }) };
    const { s, open } = gated({ maxPendingPerPrincipal: 1 }, http);
    const post = (user: string, id: string) => s.send("POST", "/orders", { ...ASYNC, "content-type": "application/json", callback: HOOK, "x-user": user }, `{"_id":"${id}"}`);
    operationId(await post("ana", "a1"));
    operationId(await post("ana", "a2"));
    operationId(await post("bia", "b1"));
    await tick();
    assert.equal(s.deliveries.length, 2);
    assert.deepEqual(s.deliveries.map((d) => (JSON.parse(d.body) as { data: { body: { _id: string }[] } }).data.body[0]?._id).sort(), ["a1", "b1"]);
    open();
    await tick();
  });

  test("a principal that is not a string counts only in maxPending, unless principalKey maps it", async () => {
    const http: HttpOptions = { meta: () => ({ principal: { user: "ana" } }) };
    const plain = gated({ maxPendingPerPrincipal: 1 }, http);
    for (const id of ["p1", "p2"]) operationId(await plain.s.send("POST", "/orders", { ...ASYNC, "content-type": "application/json", callback: HOOK }, `{"_id":"${id}"}`));
    await tick();
    assert.equal(plain.s.deliveries.length, 2);
    plain.open();
    await tick();
    const keyed = gated({ maxPendingPerPrincipal: 1, principalKey: (p) => (p as { user: string }).user }, http);
    for (const id of ["k1", "k2"]) operationId(await keyed.s.send("POST", "/orders", { ...ASYNC, "content-type": "application/json", callback: HOOK }, `{"_id":"${id}"}`));
    await tick();
    assert.equal(keyed.s.deliveries.length, 1);
    keyed.open();
    await tick();
  });

  test("the limits are non-negative integers, principalKey a function: TypeError at construction", () => {
    const server = createCrudServer({ provider: createMemoryProvider({ collections: { orders: {} } }), extensions: [asyncOperations({ runner: manualRunner() })] });
    const base = { allowedHosts: ["hooks.example"], secretKey: SECRET_KEY };
    for (const bad of [-1, 1.5, Number.NaN, Infinity]) {
      assert.throws(() => createFetchHandler(server, { callbacks: { ...base, maxPending: bad } }), TypeError);
      assert.throws(() => createFetchHandler(server, { callbacks: { ...base, maxPendingPerPrincipal: bad } }), TypeError);
    }
    assert.throws(() => createFetchHandler(server, { callbacks: { ...base, principalKey: "user" as unknown as () => string } }), TypeError);
  });
});
