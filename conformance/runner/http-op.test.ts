// The `http` vector operation never passes a case it did not check: each member of `expect` is compared, and a
// difference in any of them is a ConformanceMismatch (conformance README section 7).
import { ConformanceMismatch } from "@crud-api/conformance";
import type { VectorCase, VectorFile } from "@crud-api/conformance";
import { assert, harness } from "../../test-support/harness.ts";
import { compareBody, compareHeaders, httpOps, requestOf } from "./ops/http.ts";

const { describe, test } = harness(import.meta.url);

const file: VectorFile = { format: 1, spec: "@crud-api/http", specVersion: "0.2.0", title: "t", cases: [] };
const fixtures = { orders: [{ type: "object", value: { _id: "a", n: 1 } }] };
const run = (input: unknown, expect: unknown, extra: Partial<VectorCase> = {}): Promise<void> =>
  (httpOps.http!.runCase as (c: VectorCase, f: VectorFile) => Promise<void>)({ name: "c", rule: "R", op: "http", input, fixtures, expect, ...extra } as VectorCase, file);
const get = { method: "GET", target: "/orders/a" };

async function mismatch(promise: Promise<void>, pattern: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof ConformanceMismatch && pattern.test(error.message));
}

describe("http op", () => {
  test("a matching case passes", async () => {
    await run(get, { status: 200, headers: { "Content-Type": "application/vnd.ecson+json", location: null, "crud-specs": { base: "0.2.0" } }, body: { _id: "a", n: 1 } });
  });
  test("status", () => mismatch(run(get, { status: 201 }), /status/));
  test("a header value, names case-insensitive", () => mismatch(run(get, { status: 200, headers: { "CONTENT-TYPE": "application/json" } }), /header CONTENT-TYPE/));
  test("null means the header must be absent", () => mismatch(run(get, { status: 200, headers: { "content-type": null } }), /expected no field/));
  test("a listed header that is absent", () => mismatch(run(get, { status: 200, headers: { location: "x" } }), /got no field/));
  test("CRUD-Specs compared after parsing", () => mismatch(run(get, { status: 200, headers: { "crud-specs": 'base="0.3.0"' } }), /crud-specs/));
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
