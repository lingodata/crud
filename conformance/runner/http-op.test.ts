// The `http` vector operation never passes a case it did not check: each member of `expect` is compared, and a
// difference in any of them is a ConformanceMismatch (conformance README section 7).
import { ConformanceMismatch } from "@crud-api/conformance";
import type { VectorCase, VectorFile } from "@crud-api/conformance";
import { assert, harness } from "../../test-support/harness.ts";
import { compareBody, compareHeaders, httpOps, requestOf } from "./ops/http.ts";
import { sequenceOps } from "./ops/sequence.ts";

const { describe, test } = harness(import.meta.url);

const file: VectorFile = { format: 1, spec: "@crud-api/http", specVersion: "0.4.0", title: "t", cases: [] };
const fixtures = { orders: [{ type: "object", value: { _id: "a", n: 1 } }] };
const run = (input: unknown, expect: unknown, extra: Partial<VectorCase> = {}): Promise<void> =>
  (httpOps.http!.runCase as (c: VectorCase, f: VectorFile) => Promise<void>)({ name: "c", rule: "R", op: "http", input, fixtures, expect, ...extra } as VectorCase, file);
const get = { method: "GET", target: "/orders/a" };

async function mismatch(promise: Promise<void>, pattern: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof ConformanceMismatch && pattern.test(error.message));
}

describe("http op", () => {
  test("a matching case passes", async () => {
    await run(get, { status: 200, headers: { "Content-Type": "application/vnd.ecson+json", location: null, "crud-specs": { base: "0.4.0" } }, body: { _id: "a", n: 1 } });
  });
  test("status", () => mismatch(run(get, { status: 201 }), /status/));
  test("a header value, names case-insensitive", () => mismatch(run(get, { status: 200, headers: { "CONTENT-TYPE": "application/json" } }), /header CONTENT-TYPE/));
  test("null means the header must be absent", () => mismatch(run(get, { status: 200, headers: { "content-type": null } }), /expected no field/));
  test("a listed header that is absent", () => mismatch(run(get, { status: 200, headers: { location: "x" } }), /got no field/));
  test("CRUD-Specs compared after parsing", () => mismatch(run(get, { status: 200, headers: { "crud-specs": 'base="0.5.0"' } }), /crud-specs/));
  test("omitted warnings means no Warning field", () => mismatch(run({ ...get, target: "/orders/a?@x=1" }, { status: 200 }), /no Warning field/));
  test("listed warnings must be sent", () => mismatch(run(get, { status: 200, warnings: [{ code: "PARAM_IGNORED" }] }), /got none/));
  test("warnings compared as a multiset", () =>
    mismatch(run({ ...get, target: "/orders/a?@x=1" }, { status: 200, warnings: [{ code: "PARAM_IGNORED", parameter: "@y" }] }), /warnings/));
  test("a success body compared whole", () => mismatch(run(get, { status: 200, body: { _id: "a" } }), /body/));
  test("noBody means an empty body", () => mismatch(run(get, { status: 200, noBody: true }), /no body/));
  test("a Problem Details body compared as a subset of members", async () => {
    const missing = { method: "GET", target: "/orders/zz" };
    await run(missing, { status: 404, body: { code: "NOT_FOUND" } });
    await mismatch(run(missing, { status: 404, body: { code: "NOT_FOUND", target: "collection" } }), /body.target/);
  });
  test("a listed Problem Details member must be present, even with a matcher", async () => {
    const missing = { method: "GET", target: "/orders/zz" };
    await mismatch(run(missing, { status: 404, body: { code: "NOT_FOUND", noSuchMember: { type: "match", kind: "any" } } }), /body.noSuchMember: .*got no member/);
  });
  test("every Warning of a Problem Details body carries a string message (HTTP_STRICT_WARNINGS)", () => {
    const response = new Response(null, { headers: { "content-type": "application/problem+json" } });
    const want = { status: 422, body: { warnings: [{ code: "PARAM_IGNORED" }] } };
    compareBody(response, JSON.stringify({ code: "STRICT_WARNINGS", warnings: [{ code: "PARAM_IGNORED", message: "m" }] }), want);
    assert.throws(
      () => compareBody(response, JSON.stringify({ code: "STRICT_WARNINGS", warnings: [{ code: "PARAM_IGNORED" }] }), want),
      (error: unknown) => error instanceof ConformanceMismatch && /without a string code and message/.test(error.message),
    );
  });
  test("a body without Content-Type in the case reaches the adapter without the field", () => {
    const request = requestOf({ method: "POST", target: "/orders", body: { _id: "b" } });
    assert.equal(request.headers.get("content-type"), null);
    assert.equal(requestOf({ method: "POST", target: "/orders", headers: { "content-type": "application/json" }, bodyText: "{}" }).headers.get("content-type"), "application/json");
  });
  test("Link targets are resolved against the request URL before comparing (RFC 8288: relative and absolute forms are equal)", () => {
    const base = "http://crud.test/orders/by-year?year=2026";
    const relative = new Response(null, { headers: { link: '</orders/@views/by-year>; rel="describedby", <?year=2026&@page=2>; rel="next"' } });
    const absolute = new Response(null, { headers: { link: '<http://crud.test/orders/@views/by-year>; rel="describedby"' } });
    compareHeaders(relative, { link: { describedby: "http://crud.test/orders/@views/by-year", next: "http://crud.test/orders/by-year?year=2026&@page=2" } }, base);
    compareHeaders(absolute, { link: { describedby: "/orders/@views/by-year" } }, base);
    compareHeaders(absolute, { link: '</orders/@views/by-year>; rel="describedby"' }, base);
    assert.throws(() => compareHeaders(relative, { link: { describedby: "http://other.test/orders/@views/by-year" } }, base), (error: unknown) => error instanceof ConformanceMismatch && /header link/.test(error.message));
    assert.throws(() => compareHeaders(absolute, { link: { describedby: "/orders/@views/other" } }, base), ConformanceMismatch);
  });
  test("state", () => mismatch(run({ method: "DELETE", target: "/orders/a" }, { status: 204, noBody: true, state: { orders: fixtures.orders } }), /expect.state/));
  test("an invalid case is an Error, not a pass", async () => {
    await assert.rejects(run(get, { status: 200, headers: { warning: "x" } }), /expect.warnings/);
    await assert.rejects(run({ method: "GET" }, { status: 200 }), /input must be/);
    await assert.rejects(run(get, { status: 200 }, { error: { rule: "R", code: "X" } } as Partial<VectorCase>), /never error/);
  });
});

describe("http steps of a sequence (D176): bodyText, callbacks, delays", () => {
  const ID = "0190a5f2-9a00-7c00-8000-00000000abcd";
  const HOOK = "https://hooks.example/crud";
  const callbacks = { allowedHosts: ["hooks.example"], secretKey: "whsk_nWGxne/9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A=" };
  const options = (http: Record<string, unknown> = {}) => ({ server: { extensions: [{ extension: "async", options: { operationIds: [ID] } }] }, clock: "2026-12-05T12:00:00.000Z", http: { callbacks, ...http } });
  const accept = { op: "http", input: { method: "DELETE", target: "/orders/a", headers: { prefer: "respond-async", callback: HOOK } }, expect: { status: 202 } };
  const seq = (steps: unknown[], http?: Record<string, unknown>): Promise<void> =>
    (sequenceOps.sequence!.runCase as (c: VectorCase, f: VectorFile) => Promise<void>)({ name: "s", rule: "R", op: "sequence", input: steps, fixtures, options: options(http), expect: {} } as VectorCase, file);
  const payload = { type: "crud.operation.succeeded", timestamp: "2026-12-05T12:00:00.000Z", data: { operationId: ID, status: 204, headers: { "modified-count": "1" }, body: null } };
  const delivered = { method: "POST", url: HOOK, headers: { "webhook-id": ID, "webhook-timestamp": "1796472000", "content-type": "application/json" }, body: payload };

  test("a matching sequence passes: the http step shares the case's handler, settle compares the callbacks and delays", async () => {
    await seq([accept, { op: "settle", expect: { callbacks: [delivered], delays: [] } }, { op: "settle", expect: { callbacks: [], delays: [] } }]);
  });
  test("expect.callbacks or expect.delays without options.http.callbacks is an Error: nothing records them (non-vacuous)", async () => {
    const run = (expect: Record<string, unknown>): Promise<void> =>
      (sequenceOps.sequence!.runCase as (c: VectorCase, f: VectorFile) => Promise<void>)(
        { name: "s", rule: "R", op: "sequence", input: [{ ...accept, input: { ...accept.input, headers: { prefer: "respond-async" } } }, { op: "settle", expect }], fixtures, options: { ...options(), http: {} }, expect: {} } as VectorCase,
        file,
      );
    for (const expect of [{ callbacks: [] }, { delays: [] }]) {
      await assert.rejects(run(expect), (error: unknown) => error instanceof Error && !(error instanceof ConformanceMismatch) && /options\.http\.callbacks/.test(error.message), JSON.stringify(expect));
    }
    await run({});
  });
  test("the number of callbacks, each listed header, the payload and data.headers (null: absent)", async () => {
    await mismatch(seq([accept, { op: "settle", expect: { callbacks: [] } }]), /callbacks: expected 0 requests, got 1/);
    await mismatch(seq([accept, { op: "settle", expect: { callbacks: [{ ...delivered, headers: { "webhook-id": "x" } }] } }]), /callbacks\[0\].headers.webhook-id/);
    await mismatch(seq([accept, { op: "settle", expect: { callbacks: [{ ...delivered, url: "https://hooks.example/other" }] } }]), /callbacks\[0\].url/);
    await mismatch(seq([accept, { op: "settle", expect: { callbacks: [{ ...delivered, body: { ...payload, type: "crud.operation.failed" } }] } }]), /callbacks\[0\].body/);
    await mismatch(seq([accept, { op: "settle", expect: { callbacks: [{ body: { ...payload, data: { ...payload.data, headers: { "modified-count": null } } } }] } }]), /data.headers.modified-count: expected no member/);
    await mismatch(seq([accept, { op: "settle", expect: { callbacks: [{ body: { ...payload, data: { ...payload.data, headers: { "Modified-Count": "1" } } } }] } }]), /data.headers.Modified-Count/);
  });
  test("responses answer the attempts in order (then 200); the recording sleep keeps each delay", async () => {
    const answered = { callbacks: { ...callbacks, retryDelays: [1000], responses: [503] } };
    await seq([accept, { op: "settle", expect: { callbacks: [{ url: HOOK }, { url: HOOK }], delays: [900] } }], answered);
    await mismatch(seq([accept, { op: "settle", expect: { delays: [1000] } }], answered), /delays: expected \[1000\], got \[900\]/);
  });
  test("bodyText is the exact text of the body", async () => {
    const stream = { op: "http", input: { method: "GET", target: `/@operations/${ID}`, headers: { accept: "text/event-stream" } } };
    await mismatch(seq([accept, { op: "settle" }, { ...stream, expect: { status: 200, bodyText: "event: done\n" } }]), /bodyText/);
    await assert.rejects(seq([accept, { op: "settle" }, { ...stream, expect: { status: 200, bodyText: "x", noBody: true } }]), /bodyText with body or noBody/);
  });
  test("an invalid case is an Error: runner-injected callback options, unknown settle expectations, malformed responses", async () => {
    await assert.rejects(seq([accept], { callbacks: { ...callbacks, fetch: "x" } }), /injected by the runner/);
    await assert.rejects(seq([accept, { op: "settle", expect: { requests: [] } }]), /not compared/);
    await assert.rejects(seq([accept], { callbacks: { ...callbacks, responses: ["500"] } }), /responses must be a list/);
  });
});
