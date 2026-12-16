import { createCrudServer, CrudError } from "@crud-api/core";
import type { CrudServer, CrudServerOptions, OperationResult, ResultMeta, Warning } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import type { MemoryOptions } from "@crud-api/memory";
import * as root from "@crud-api/http";
import { decodeSpecs, decodeWarnings, parseLinks } from "../src/headers.ts";
import { HTTP_PROTOCOL, toOperationRequest } from "../src/request.ts";
import type { HttpOptions, HttpRequestMapping } from "../src/request.ts";
import { toResponse } from "../src/response.ts";
import { parseList } from "structured-headers";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const ECSON = "application/vnd.ecson+json";
const JSON_TYPE = "application/json";
const CORRELATION = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90";
const ORIGIN = "http://api.test";

interface Setup {
  server: CrudServer;
  send(method: string, target: string, init?: { headers?: Record<string, string>; body?: unknown; bodyText?: string }): Promise<Response>;
}

function setup(memory: MemoryOptions = {}, server: Partial<CrudServerOptions> = {}, options: HttpOptions = {}, seed: Record<string, unknown>[] = []): Setup {
  const provider = createMemoryProvider({ collections: { orders: {}, lines: { key: { kind: "composite", paths: [["store"], ["number"]] } } }, ...memory });
  provider.testing.seed("orders", seed as never);
  const crud = createCrudServer({ provider, customParams: ["tenant"], ...server });
  crud.registerProtocol(HTTP_PROTOCOL);
  return {
    server: crud,
    async send(method, target, init = {}) {
      const headers = new Headers(init.headers);
      let body: string | undefined;
      if (init.bodyText !== undefined) body = init.bodyText;
      else if (init.body !== undefined) {
        body = JSON.stringify(init.body);
        if (!headers.has("content-type")) headers.set("content-type", JSON_TYPE);
      }
      const request = new Request(`${ORIGIN}${target}`, { method, headers, ...(body === undefined ? {} : { body }) });
      const mapping = await toOperationRequest(crud, request, options);
      if (mapping.kind === "response") return mapping.response;
      return toResponse(crud, mapping, await crud.execute(mapping.operation), options);
    },
  };
}

const items = (n: number): Record<string, unknown>[] => Array.from({ length: n }, (_, i) => ({ _id: `r${i + 1}`, n: i + 1 }));

function warnings(response: Response): Warning[] {
  const field = response.headers.get("warning");
  return field === null ? [] : decodeWarnings([field]);
}

describe("toResponse: success status (HTTP_SUCCESS_STATUS, HTTP_UPSERTED)", () => {
  test("is exported by the package", () => {
    assert.equal(root.toResponse, toResponse);
  });

  test("get and list 200; create and clone 201", async () => {
    const { send } = setup({}, {}, {}, items(2));
    assert.equal((await send("GET", "/orders/r1")).status, 200);
    assert.equal((await send("GET", "/orders")).status, 200);
    assert.equal((await send("POST", "/orders", { body: { _id: "x", n: 9 } })).status, 201);
    assert.equal((await send("POST", "/orders", { body: [{ _id: "y" }, { _id: "z" }] })).status, 201);
    assert.equal((await send("POST", "/orders/r1/clone", { headers: { "content-type": "application/merge-patch+json" }, bodyText: '{"_id":"c"}' })).status, 201);
    const minimal = await send("POST", "/orders", { headers: { prefer: "return=minimal" }, body: { _id: "m" } });
    assert.equal(minimal.status, 201);
    assert.equal(await minimal.text(), "");
  });

  test("replaceById 201 when it creates the Resource, 200 when it replaces it; 204 without Resources", async () => {
    const { send } = setup({}, {}, {}, items(1));
    assert.equal((await send("PUT", "/orders/new", { body: { n: 1 } })).status, 201);
    assert.equal((await send("PUT", "/orders/r1", { body: { n: 2 } })).status, 200);
    const minimalUpsert = await send("PUT", "/orders/new2", { headers: { prefer: "return=minimal" }, body: { n: 1 } });
    assert.equal(minimalUpsert.status, 201);
    assert.equal((await send("PUT", "/orders/r1", { headers: { prefer: "return=minimal" }, body: { n: 3 } })).status, 204);
  });

  test("other writes: 200 with Resources (an empty list too), 204 without; deletes default to minimal (RES_EMPTY)", async () => {
    const { send } = setup({}, {}, {}, items(3));
    const patch = { headers: { "content-type": "application/merge-patch+json" }, bodyText: '{"n":0}' };
    assert.equal((await send("PATCH", "/orders/r1", patch)).status, 200);
    const none = await send("PATCH", "/orders?n=99", patch);
    assert.equal(none.status, 200);
    assert.deepEqual(JSON.parse(await none.text()), []);
    assert.equal((await send("PATCH", "/orders/r1", { ...patch, headers: { ...patch.headers, prefer: "return=minimal" } })).status, 204);
    assert.equal((await send("DELETE", "/orders/r2")).status, 204);
    assert.equal((await send("DELETE", "/orders/r3", { headers: { prefer: "return=representation" } })).status, 200);
    assert.equal((await send("DELETE", "/orders?@q={}")).status, 204);
  });
});

describe("toResponse: bodies and Content-Type (HTTP_ACCEPT, HTTP_PLAIN_JSON, REPR_PLAIN_JSON, HTTP_VARY_ACCEPT)", () => {
  const seed = [{ _id: "a", at: new Date("2026-11-06T12:00:00.000Z"), big: 12n }];

  test("ECSON by default: typed values tagged, get one Resource, list a list", async () => {
    const { send } = setup({}, {}, {}, seed);
    const one = await send("GET", "/orders/a");
    assert.equal(one.headers.get("content-type"), ECSON);
    assert.equal(one.headers.get("vary"), "Accept");
    assert.deepEqual(JSON.parse(await one.text()), { _id: "a", at: { $date: "2026-11-06T12:00:00.000Z" }, big: { $bigint: "12" } });
    const many = await send("GET", "/orders", { headers: { accept: "*/*" } });
    assert.equal(many.headers.get("content-type"), ECSON);
    assert.deepEqual(JSON.parse(await many.text()), [{ _id: "a", at: { $date: "2026-11-06T12:00:00.000Z" }, big: { $bigint: "12" } }]);
  });

  test("plain JSON when asked: values in their plain form", async () => {
    const { send } = setup({}, {}, {}, seed);
    const one = await send("GET", "/orders/a", { headers: { accept: JSON_TYPE } });
    assert.equal(one.headers.get("content-type"), JSON_TYPE);
    assert.equal(one.headers.get("vary"), "Accept");
    const body = JSON.parse(await one.text()) as Record<string, unknown>;
    assert.equal(body.at, "2026-11-06T12:00:00.000Z");
    assert.notDeepEqual(body.big, { $bigint: "12" });
  });

  test("writes return a list; no body means no Content-Type and no Vary", async () => {
    const { send } = setup();
    const created = await send("POST", "/orders", { body: { _id: "x", n: 1 } });
    assert.deepEqual(JSON.parse(await created.text()), [{ _id: "x", n: 1 }]);
    const deleted = await send("DELETE", "/orders/x");
    assert.equal(deleted.status, 204);
    assert.equal(deleted.headers.get("content-type"), null);
    assert.equal(deleted.headers.get("vary"), null);
    assert.equal(await deleted.text(), "");
  });

  test("a Representation the Client refuses: 406 Problem Details listing the supported ones", async () => {
    const { send } = setup({}, {}, {}, seed);
    const response = await send("GET", "/orders/a", { headers: { accept: "text/html" } });
    assert.equal(response.status, 406);
    assert.equal(response.headers.get("content-type"), "application/problem+json");
    const problem = JSON.parse(await response.text()) as Record<string, unknown>;
    assert.equal(problem.code, "NEGOTIATION");
    assert.deepEqual(problem.supported, ["ecson", "json"]);
  });
});

describe("toResponse: header fields on every response", () => {
  test("CRUD-Specs and Correlation-ID, also on errors (HTTP_CRUD_SPECS, HTTP_CORRELATION_ID)", async () => {
    const { send } = setup();
    for (const target of ["/orders", "/orders/missing"]) {
      const response = await send("GET", target, { headers: { "correlation-id": CORRELATION } });
      assert.deepEqual(decodeSpecs(response.headers.get("crud-specs") as string), { base: "0.4.0" }, target);
      assert.equal(response.headers.get("correlation-id"), CORRELATION, target);
    }
    const generated = await send("GET", "/orders");
    assert.match(generated.headers.get("correlation-id") as string, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test("Matched-Count and Modified-Count as decimal integers when present (HTTP_COUNTS)", async () => {
    const { send } = setup({}, {}, {}, items(5));
    const list = await send("GET", "/orders?@limit=2");
    assert.equal(list.headers.get("matched-count"), "5");
    assert.equal(list.headers.get("modified-count"), null);
    const patched = await send("PATCH", "/orders?n=1", { headers: { "content-type": "application/merge-patch+json" }, bodyText: '{"n":0}' });
    assert.equal(patched.headers.get("matched-count"), "1");
    assert.equal(patched.headers.get("modified-count"), "1");
    const get = await send("GET", "/orders/r2");
    assert.equal(get.headers.get("matched-count"), null);
  });

  test("Preference-Applied reports the return and handling preferences the request sent (HTTP_PREFERENCE_APPLIED)", async () => {
    const { send } = setup({}, {}, {}, items(2));
    const both = await send("DELETE", "/orders/r1", { headers: { prefer: "return=representation, handling=lenient" } });
    assert.equal(both.headers.get("preference-applied"), "return=representation, handling=lenient");
    assert.equal((await send("DELETE", "/orders/r2")).headers.get("preference-applied"), null);
    // Reads have no return preference to apply.
    assert.equal((await send("GET", "/orders", { headers: { prefer: "return=minimal" } })).headers.get("preference-applied"), null);
    assert.equal((await send("GET", "/orders", { headers: { prefer: "handling=strict" } })).headers.get("preference-applied"), "handling=strict");
  });

  test("Accept-Query on /:collection responses when QUERY is routed (HTTP_ACCEPT_QUERY)", async () => {
    const { send } = setup({ queryFormats: ["application/x-native"], nativeQuery: () => null }, {}, {}, items(1));
    const list = await send("GET", "/orders");
    const formats = parseList(list.headers.get("accept-query") as string).map(([value]) => String(value));
    assert.deepEqual(formats, ["application/vnd.unquery+json", "text/vnd.unquery.sql", "application/x-native"]);
    const failed = await send("GET", "/orders", { headers: { "crud-require": 'base="^9.0.0"' } });
    assert.equal(failed.status, 400);
    assert.notEqual(failed.headers.get("accept-query"), null); // also on the engine's errors
    assert.equal((await send("GET", "/orders/r1")).headers.get("accept-query"), null);
    const off = setup({}, {}, { queryMethod: false }, items(1));
    assert.equal((await off.send("GET", "/orders")).headers.get("accept-query"), null);
  });
});

describe("toResponse: Warnings (HTTP_WARNING, HTTP_STRICT_WARNINGS)", () => {
  test("the engine's Base Parameter names become HTTP names; the adapter's keep theirs", async () => {
    const { send } = setup({ maxLimit: 2 }, {}, {}, items(3));
    const list = await send("GET", "/orders?@limit=5&@srot=n&@fields=n");
    assert.deepEqual(
      warnings(list).map((w) => [w.code, w.parameter]),
      [
        ["PARAM_IGNORED", "@srot"],
        ["LIMIT_REDUCED", "@limit"],
      ],
    );
    const get = await send("GET", "/orders/r1?limit=1&@limit=1&@sort=n&@page=1&@offset=0&@cursor=c", { headers: { "expect-match": "1" } });
    assert.deepEqual(
      warnings(get).map((w) => [w.code, w.parameter]),
      [
        ["CONDITION_IGNORED", "limit"], // the adapter's: a condition key, not a Parameter
        ["PARAM_IGNORED", "@limit"],
        ["PARAM_IGNORED", "@sort"],
        ["PARAM_IGNORED", "@page"],
        ["PARAM_IGNORED", "@offset"],
        ["PARAM_IGNORED", "@cursor"],
        ["PARAM_IGNORED", "Expect-Match"],
      ],
    );
  });

  test("Custom Parameters the engine ignores are renamed to @name", () => {
    const { server } = setup();
    const result = fakeResult({ warnings: [{ code: "PARAM_IGNORED", message: "m", parameter: "tenant" }, { code: "PARAM_IGNORED", message: "m", parameter: "denyUpsert" }, { code: "PARAM_IGNORED", message: "m", parameter: "unknownName" }] });
    const response = toResponse(server, fakeMapping("GET", "/orders"), result);
    assert.deepEqual(warnings(response).map((w) => w.parameter), ["@tenant", "If-Match", "unknownName"]);
  });

  test("STRICT_WARNINGS: 422, failing Warnings in the body's warnings with HTTP names, none of them in Warning", async () => {
    const { send } = setup({}, {}, {}, items(1));
    const response = await send("GET", "/orders/r1?@sort=n", { headers: { prefer: "handling=strict" } });
    assert.equal(response.status, 422);
    assert.equal(response.headers.get("warning"), null);
    assert.equal(response.headers.get("preference-applied"), "handling=strict");
    const problem = JSON.parse(await response.text()) as { code: string; warnings: Warning[] };
    assert.equal(problem.code, "STRICT_WARNINGS");
    assert.deepEqual(problem.warnings.map((w) => [w.code, w.parameter]), [["PARAM_IGNORED", "@sort"]]);
    const engine = await send("GET", "/orders/r1", { headers: { prefer: "handling=strict", "expect-match": "1" } });
    assert.equal(engine.status, 422);
    assert.deepEqual((JSON.parse(await engine.text()) as { warnings: Warning[] }).warnings.map((w) => w.parameter), ["Expect-Match"]);
  });

  test("STRICT_WARNINGS keeps the allowed Warnings in the Warning field; other errors send theirs too", async () => {
    const { send } = setup({}, {}, {}, items(1));
    const response = await send("GET", "/orders/r1?status=x&@sort=n", { headers: { prefer: 'handling=strict; allow="CONDITION_IGNORED"' } });
    assert.equal(response.status, 422);
    assert.deepEqual(warnings(response).map((w) => w.code), ["CONDITION_IGNORED"]);
    const missing = await send("GET", "/orders/zz?@sort=n");
    assert.equal(missing.status, 404);
    assert.deepEqual(warnings(missing).map((w) => w.parameter), ["@sort"]);
    const lenient = await send("GET", "/orders/zz", { headers: { prefer: "handling=lenient" } });
    assert.equal(lenient.headers.get("preference-applied"), null);
  });
});

describe("toResponse: Location and Content-Location (HTTP_LOCATION, HTTP_CLONE)", () => {
  test("single-Resource writes: Content-Location with the Resource, Location without, and always on a 201", async () => {
    const { send } = setup({}, {}, {}, items(2));
    const created = await send("POST", "/orders", { body: { _id: "a", n: 1 } });
    assert.equal(created.headers.get("content-location"), `${ORIGIN}/orders/a`);
    assert.equal(created.headers.get("location"), `${ORIGIN}/orders/a`);
    const minimal = await send("POST", "/orders", { headers: { prefer: "return=minimal" }, body: { _id: "m" } });
    assert.equal(minimal.headers.get("location"), `${ORIGIN}/orders/m`);
    assert.equal(minimal.headers.get("content-location"), null);
    const cloned = await send("POST", "/orders/r1/clone", { headers: { "content-type": "application/merge-patch+json", prefer: "return=minimal" }, bodyText: '{"_id":"copy"}' });
    assert.equal(cloned.headers.get("location"), `${ORIGIN}/orders/copy`);
    assert.equal(cloned.headers.get("content-location"), null);
    const patched = await send("PATCH", "/orders/r1", { headers: { "content-type": "application/merge-patch+json" }, bodyText: '{"n":5}' });
    assert.equal(patched.headers.get("content-location"), `${ORIGIN}/orders/r1`);
    const replaced = await send("PUT", "/orders/r2", { body: { n: 7 } });
    assert.equal(replaced.headers.get("content-location"), `${ORIGIN}/orders/r2`);
    const deleted = await send("DELETE", "/orders/r2");
    assert.equal(deleted.headers.get("location"), null); // S34: the URL names no Resource after a delete
    assert.equal(deleted.headers.get("content-location"), null);
  });

  test("clone always and every 201 send Location (HTTP_CLONE, HTTP_LOCATION), plus Content-Location when the body carries the Resource (S35)", async () => {
    const { send } = setup({}, {}, {}, items(1));
    const withBody = await send("POST", "/orders/r1/clone", { headers: { "content-type": "application/merge-patch+json" }, bodyText: '{"_id":"c1"}' });
    assert.equal(withBody.status, 201);
    assert.equal(withBody.headers.get("location"), `${ORIGIN}/orders/c1`);
    assert.equal(withBody.headers.get("content-location"), `${ORIGIN}/orders/c1`);
    const minimal = await send("POST", "/orders/r1/clone", { headers: { "content-type": "application/merge-patch+json", prefer: "return=minimal" }, bodyText: '{"_id":"c2"}' });
    assert.equal(minimal.status, 201);
    assert.equal(minimal.headers.get("location"), `${ORIGIN}/orders/c2`);
    assert.equal(minimal.headers.get("content-location"), null);
    // A single-object create is a 201 too: Location, plus Content-Location with the body (S35).
    const created = await send("POST", "/orders", { body: { _id: "k" } });
    assert.equal(created.headers.get("content-location"), `${ORIGIN}/orders/k`);
    assert.equal(created.headers.get("location"), `${ORIGIN}/orders/k`);
  });

  test("a generated ID, the basePath; none for a list create, reads or ByQuery writes", async () => {
    const { send } = setup({}, {}, { basePath: "/api/" }, items(1));
    const created = await send("POST", "/api/orders", { body: { n: 1 } });
    const body = JSON.parse(await created.text()) as { _id: string }[];
    assert.equal(created.headers.get("content-location"), `${ORIGIN}/api/orders/${encodeURIComponent(body[0]?._id as string)}`);
    const list = await send("POST", "/api/orders", { body: [{ _id: "p" }] });
    assert.equal(list.headers.get("content-location"), null);
    assert.equal(list.headers.get("location"), null);
    assert.equal((await send("GET", "/api/orders/r1")).headers.get("content-location"), null);
    assert.equal((await send("DELETE", "/api/orders?@q={}")).headers.get("location"), null);
  });

  test("a composite ID is one percent-encoded segment (HTTP_PATH_ID_ENCODING)", async () => {
    const { send } = setup();
    const created = await send("POST", "/lines", { headers: { prefer: "return=minimal" }, body: { store: "a/b", number: 345 } });
    assert.equal(created.headers.get("location"), `${ORIGIN}/lines/${encodeURIComponent("store=a%2Fb&number=345")}`);
    const read = await send("GET", new URL(created.headers.get("location") as string).pathname);
    assert.equal(read.status, 200);
  });
});

describe("toResponse: pagination links (HTTP_PAGINATION_LINKS)", () => {
  test("offset pages: next, prev, first, last, other query parameters kept as sent", async () => {
    const { send } = setup({}, {}, {}, items(7));
    const links = parseLinks((await send("GET", "/orders?n=%3E%3D1&@offset=2&@limit=2&@sort=n")).headers.get("link"));
    assert.deepEqual(links, {
      next: `${ORIGIN}/orders?n=%3E%3D1&@offset=4&@limit=2&@sort=n`,
      prev: `${ORIGIN}/orders?n=%3E%3D1&@offset=0&@limit=2&@sort=n`,
      first: `${ORIGIN}/orders?n=%3E%3D1&@offset=0&@limit=2&@sort=n`,
      last: `${ORIGIN}/orders?n=%3E%3D1&@offset=6&@limit=2&@sort=n`,
    });
    const end = parseLinks((await send("GET", "/orders?@limit=3&@offset=6")).headers.get("link"));
    assert.deepEqual(Object.keys(end).sort(), ["first", "last", "prev"]);
    assert.equal(end.prev, `${ORIGIN}/orders?@limit=3&@offset=3`);
    assert.equal(end.last, `${ORIGIN}/orders?@limit=3&@offset=6`);
  });

  test("page style keeps @page; no prev on the first page", async () => {
    const { send } = setup({}, {}, {}, items(5));
    const links = parseLinks((await send("GET", "/orders?@page=1&@limit=2")).headers.get("link"));
    assert.deepEqual(links, {
      next: `${ORIGIN}/orders?@page=2&@limit=2`,
      first: `${ORIGIN}/orders?@page=1&@limit=2`,
      last: `${ORIGIN}/orders?@page=3&@limit=2`,
    });
    const second = parseLinks((await send("GET", "/orders?@limit=2&@page=2")).headers.get("link"));
    assert.equal(second.prev, `${ORIGIN}/orders?@limit=2&@page=1`);
  });

  test("the effective limit: a reduced or default limit moves the offsets; no last without a count", async () => {
    const reduced = setup({ maxLimit: 2 }, {}, {}, items(5));
    const links = parseLinks((await reduced.send("GET", "/orders?@limit=10")).headers.get("link"));
    assert.equal(links.next, `${ORIGIN}/orders?@limit=10&@offset=2`);
    const byDefault = setup({}, { limits: { defaultLimit: 2 } }, {}, items(5));
    assert.equal(parseLinks((await byDefault.send("GET", "/orders")).headers.get("link")).next, `${ORIGIN}/orders?@offset=2`);
    const noCount = setup({ count: false }, {}, {}, items(5));
    const nc = parseLinks((await noCount.send("GET", "/orders?@limit=2")).headers.get("link"));
    assert.deepEqual(Object.keys(nc).sort(), ["first", "next"]);
  });

  test("no Link when the page has no limit", async () => {
    const { send } = setup({}, { limits: { maxLimit: null, defaultLimit: null } }, {}, items(3));
    assert.equal((await send("GET", "/orders")).headers.get("link"), null);
  });

  test("cursor pages: next carries the cursor, none on the last page", async () => {
    const { send } = setup({ offset: false }, {}, {}, items(3));
    const first = await send("GET", "/orders?@limit=2&n=%3E%3D1");
    const next = parseLinks(first.headers.get("link")).next as string;
    assert.ok(next.startsWith(`${ORIGIN}/orders?@limit=2&n=%3E%3D1&@cursor=`), next);
    assert.deepEqual(Object.keys(parseLinks(first.headers.get("link"))), ["next"]);
    const target = next.slice(ORIGIN.length);
    const last = await send("GET", target);
    assert.equal(last.status, 200);
    assert.deepEqual((JSON.parse(await last.text()) as { _id: string }[]).map((r) => r._id), ["r3"]);
    assert.equal(last.headers.get("link"), null);
  });
});

describe("toResponse: error status and body (HTTP_ERROR_STATUS, HTTP_ERROR_BODY)", () => {
  test("engine errors: Problem Details with status, code and target", async () => {
    const { send } = setup({}, {}, {}, items(1));
    const missing = await send("GET", "/orders/zz");
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("content-type"), "application/problem+json");
    assert.deepEqual(JSON.parse(await missing.text()), { type: "about:blank", title: "Not found", status: 404, detail: "Resource zz not found", code: "NOT_FOUND", target: "resource" });
    assert.equal((await send("POST", "/orders", { body: { _id: "r1" } })).status, 409);
    assert.equal((await send("PATCH", "/orders?n=1", { headers: { "content-type": "application/merge-patch+json", "expect-match": "2" }, bodyText: '{"n":0}' })).status, 412);
    assert.equal((await send("PUT", "/orders/none", { headers: { "if-match": "*" }, body: { n: 1 } })).status, 412);
    assert.equal((await send("GET", "/nothing")).status, 404);
    assert.equal((await send("GET", "/orders", { headers: { "crud-require": 'base="^9.0.0"' } })).status, 400);
  });

  test("a patch the engine cannot apply is 422; a malformed one is 400 from the adapter", async () => {
    const { send } = setup({}, {}, {}, [{ _id: "a", n: 1 }]);
    const cannot = await send("PATCH", "/orders/a", { headers: { "content-type": "application/json-patch+json" }, bodyText: '[{"op":"replace","path":"/missing/x","value":1}]' });
    assert.equal(cannot.status, 422);
    assert.equal((JSON.parse(await cannot.text()) as { code: string }).code, "INVALID_PATCH");
    const malformed = await send("PATCH", "/orders/a", { headers: { "content-type": "application/json-patch+json" }, bodyText: '[{"op":"nope"}]' });
    assert.equal(malformed.status, 400);
  });

  test("INTERNAL with data.retryAfter: 503 with Retry-After; other INTERNAL 500", () => {
    const { server } = setup();
    const unavailable = toResponse(server, fakeMapping("GET", "/orders"), fakeError(new CrudError("INTERNAL", "down", { data: { retryAfter: 30 } })));
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.headers.get("retry-after"), "30");
    const internal = toResponse(server, fakeMapping("GET", "/orders"), fakeError(new CrudError("INTERNAL", "x", { data: { retryAfter: -1 } })));
    assert.equal(internal.status, 500);
    assert.equal(internal.headers.get("retry-after"), null);
    const custom = toResponse(server, fakeMapping("GET", "/orders"), fakeError(new CrudError("acme.QUOTA", "q")));
    assert.equal(custom.status, 500);
  });

  test("a mapping that is already a response is returned as it is", async () => {
    const { server } = setup();
    const mapping = await toOperationRequest(server, new Request(`${ORIGIN}/orders/a/b/c`));
    assert.equal(mapping.kind, "response");
    if (mapping.kind === "response") assert.equal(toResponse(server, mapping, fakeError(new CrudError("INTERNAL", "x"))), mapping.response);
  });
});

function meta(overrides: Partial<ResultMeta> = {}): ResultMeta {
  return { representation: "ecson", specs: { base: "0.4.0" }, correlationId: CORRELATION, warnings: [], ...overrides };
}

function fakeResult(overrides: Partial<ResultMeta> = {}): OperationResult {
  return { ok: true, resources: [], meta: meta(overrides) };
}

function fakeError(error: CrudError): OperationResult {
  return { ok: false, error, meta: meta() };
}

function fakeMapping(method: string, target: string): HttpRequestMapping {
  const url = new URL(`${ORIGIN}${target}`);
  return { kind: "operation", operation: { operation: method === "GET" ? "list" : "create", collection: "orders" }, route: { collection: "orders" }, url };
}
