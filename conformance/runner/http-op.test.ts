// The `http` vector operation never passes a case it did not check: each member of `expect` is compared, and a
// difference in any of them is a ConformanceMismatch (conformance README section 7).
import { ConformanceMismatch } from "@crud-api/conformance";
import type { VectorCase, VectorFile } from "@crud-api/conformance";
import { assert, harness } from "../../test-support/harness.ts";
import { httpOps } from "./ops/http.ts";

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
  test("state", () => mismatch(run({ method: "DELETE", target: "/orders/a" }, { status: 204, noBody: true, state: { orders: fixtures.orders } }), /expect.state/));
  test("an invalid case is an Error, not a pass", async () => {
    await assert.rejects(run(get, { status: 200, headers: { warning: "x" } }), /expect.warnings/);
    await assert.rejects(run({ method: "GET" }, { status: 200 }), /input must be/);
    await assert.rejects(run(get, { status: 200 }, { error: { rule: "R", code: "X" } } as Partial<VectorCase>), /never error/);
  });
});
