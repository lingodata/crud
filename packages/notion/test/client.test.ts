import { assert, harness } from "../../../test-support/harness.ts";
import { filterPropertiesQuery, NotionClient, NotionError, NOTION_VERSION } from "../src/client.ts";
import { backoffMs, Pacer } from "../src/limiter.ts";
import type { Fetch } from "../src/client.ts";
import { FakeNotion } from "./fake/notion.ts";

const { test } = harness(import.meta.url);

/** A fetch answering `answers` in order (status, body, headers), recording the requests. */
function scripted(answers: { status: number; body?: unknown; headers?: Record<string, string> }[]): { fetch: Fetch; calls: { input: string; init: RequestInit }[] } {
  const calls: { input: string; init: RequestInit }[] = [];
  return {
    calls,
    fetch: async (input, init) => {
      calls.push({ input, init });
      const answer = answers.shift();
      if (answer === undefined) throw new Error("no scripted answer left");
      return new Response(answer.body === undefined ? "" : JSON.stringify(answer.body), { status: answer.status, headers: answer.headers ?? {} });
    },
  };
}

test("client: pins the API version, sends the token only as a header and parses JSON answers", async () => {
  const { fetch, calls } = scripted([{ status: 200, body: { object: "page", id: "p1" } }]);
  const client = new NotionClient({ token: "secret_x", fetch, requestsPerSecond: 1000 });
  const page = await client.request("GET", "/pages/p1");
  assert.deepEqual(page, { object: "page", id: "p1" });
  const headers = calls[0]?.init.headers as Record<string, string>;
  assert.equal(headers["Notion-Version"], NOTION_VERSION);
  assert.equal(headers.Authorization, "Bearer secret_x");
  assert.equal(calls[0]?.input, "https://api.notion.com/v1/pages/p1");
});

test("client: an error status becomes a NotionError without the token in it", async () => {
  const { fetch } = scripted([{ status: 400, body: { object: "error", code: "validation_error", message: "Num is expected to be rich_text." } }]);
  const client = new NotionClient({ token: "secret_x", fetch, requestsPerSecond: 1000 });
  await assert.rejects(client.request("PATCH", "/pages/p1", { properties: {} }), (error: unknown) => {
    assert.ok(error instanceof NotionError);
    assert.equal(error.status, 400);
    assert.equal(error.code, "validation_error");
    assert.ok(!JSON.stringify({ ...error, message: error.message, stack: error.stack }).includes("secret_x"));
    return true;
  });
});

test("client: 429 and 529 are retried after Retry-After, then an answer is returned (D280)", async () => {
  const { fetch, calls } = scripted([
    { status: 429, body: { code: "rate_limited", message: "throttled", additional_data: { rate_limit_reason: "public_api_request_rate_limit", retry_after: "0" } }, headers: { "retry-after": "0" } },
    { status: 529, body: { code: "service_overload", message: "busy" } },
    { status: 200, body: { ok: true } },
  ]);
  const client = new NotionClient({ token: "t", fetch, requestsPerSecond: 1000, maxRetries: 3 });
  assert.deepEqual(await client.request("GET", "/users/me"), { ok: true });
  assert.equal(calls.length, 3);
  assert.equal(client.requests, 3);
});

test("client: public_api_request_blocked is never retried, and retries stop at maxRetries (D280)", async () => {
  const blocked = scripted([{ status: 429, body: { code: "rate_limited", message: "blocked", additional_data: { rate_limit_reason: "public_api_request_blocked" } } }]);
  await assert.rejects(new NotionClient({ token: "t", fetch: blocked.fetch, requestsPerSecond: 1000, maxRetries: 3 }).request("GET", "/x"), (error: unknown) => error instanceof NotionError && error.status === 429);
  assert.equal(blocked.calls.length, 1);
  const exhausted = scripted([
    { status: 429, body: { code: "rate_limited", message: "1" }, headers: { "retry-after": "0" } },
    { status: 429, body: { code: "rate_limited", message: "2" }, headers: { "retry-after": "0" } },
  ]);
  await assert.rejects(new NotionClient({ token: "t", fetch: exhausted.fetch, requestsPerSecond: 1000, maxRetries: 1 }).request("GET", "/x"), (error: unknown) => error instanceof NotionError && error.notionMessage === "2");
  assert.equal(exhausted.calls.length, 2);
});

test("client: a failed connection is retried, an abort is not", async () => {
  let attempts = 0;
  const flaky: Fetch = async () => {
    attempts++;
    if (attempts < 3) throw new TypeError("fetch failed");
    return new Response("{}", { status: 200 });
  };
  const client = new NotionClient({ token: "t", fetch: flaky, requestsPerSecond: 1000, maxRetries: 5 });
  assert.deepEqual(await client.request("GET", "/x"), {});
  assert.equal(attempts, 3);
  const controller = new AbortController();
  const aborting: Fetch = async () => {
    controller.abort(new Error("stop"));
    throw new TypeError("fetch failed");
  };
  await assert.rejects(new NotionClient({ token: "t", fetch: aborting, requestsPerSecond: 1000 }).request("GET", "/x", undefined, controller.signal), /fetch failed/);
});

test("client: listing follows next_cursor until has_more is false", async () => {
  const { fetch, calls } = scripted([
    { status: 200, body: { results: [1, 2], next_cursor: "c2", has_more: true } },
    { status: 200, body: { results: [3], next_cursor: null, has_more: false } },
  ]);
  const client = new NotionClient({ token: "t", fetch, requestsPerSecond: 1000 });
  const seen: unknown[] = [];
  for await (const item of client.listing<number>("POST", "/data_sources/d/query", { page_size: 2 })) seen.push(item);
  assert.deepEqual(seen, [1, 2, 3]);
  assert.deepEqual(JSON.parse(calls[1]?.init.body as string), { page_size: 2, start_cursor: "c2" });
});

test("limiter: requests are paced evenly and in order; backoff honours Retry-After", async () => {
  const pacer = new Pacer(50); // 20 ms apart
  const started = Date.now();
  const order: number[] = [];
  await Promise.all([1, 2, 3].map((n) => pacer.take().then(() => order.push(n))));
  assert.deepEqual(order, [1, 2, 3]);
  assert.ok(Date.now() - started >= 35, "three requests take at least two intervals");
  assert.equal(backoffMs(1, 7000, () => 0), 7000);
  assert.equal(backoffMs(1, undefined, () => 0), 500);
  assert.equal(backoffMs(3, undefined, () => 1), 4000);
  assert.equal(backoffMs(20, undefined, () => 1), 60_000);
  assert.throws(() => new Pacer(0), RangeError);
});

test("filterPropertiesQuery: one entry per property, encoded", () => {
  assert.equal(filterPropertiesQuery([]), "");
  assert.equal(filterPropertiesQuery(["Name", "a b", "%3D%3BeQ"]), "?filter_properties=Name&filter_properties=a%20b&filter_properties=%253D%253BeQ");
});

test("fake: a database created under a page is listed as its child, and its pages are queried with filters and sorts", async () => {
  const fake = new FakeNotion();
  const root = fake.createRootPage();
  const client = new NotionClient({ token: "t", fetch: fake.fetch, requestsPerSecond: 1000 });
  const database = await client.request<{ data_sources: { id: string }[] }>("POST", "/databases", {
    parent: { type: "page_id", page_id: root },
    title: [{ type: "text", text: { content: "items" } }],
    initial_data_source: { properties: { Name: { type: "title", title: {} }, n: { type: "number", number: {} }, ID: { type: "unique_id", unique_id: { prefix: null } } } },
  });
  const dataSource = database.data_sources[0]?.id as string;
  for (const n of [2, null, 1]) await client.request("POST", "/pages", { parent: { data_source_id: dataSource }, properties: { Name: { title: [{ type: "text", text: { content: `n${String(n)}` } }] }, n: { number: n } } });
  const children = await client.request<{ results: { type: string }[] }>("GET", `/blocks/${root}/children`);
  assert.deepEqual(children.results.map((block) => block.type), ["child_database"]);
  const sorted = await client.request<{ results: { properties: Record<string, { number?: number | null; unique_id?: { number: number } }> }[] }>("POST", `/data_sources/${dataSource}/query?filter_properties=n&filter_properties=ID`, { sorts: [{ property: "n", direction: "descending" }] });
  assert.deepEqual(sorted.results.map((page) => page.properties.n?.number), [2, 1, null]);
  assert.deepEqual(sorted.results.map((page) => page.properties.ID?.unique_id?.number), [1, 3, 2]);
  const filtered = await client.request<{ results: unknown[] }>("POST", `/data_sources/${dataSource}/query`, { filter: { property: "n", number: { does_not_equal: 1 } } });
  assert.equal(filtered.results.length, 2, "does_not_equal matches the empty value too (P3)");
  await assert.rejects(client.request("POST", `/data_sources/${dataSource}/query`, { filter: { and: [{ or: [{ and: [{ property: "n", number: { equals: 1 } }] }] }] } }), /nesting/);
});
