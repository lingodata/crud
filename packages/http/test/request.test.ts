import { createCrudServer, UNQUERY_JSON, UNQUERY_SQL } from "@crud-api/core";
import type { CrudServer, CrudServerOptions, OperationRequest } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { parseQueryString } from "@unquery/core";
import * as root from "@crud-api/http";
import { toOperationRequest, HTTP_PROTOCOL } from "../src/request.ts";
import type { HttpOptions, HttpRequestMapping } from "../src/request.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const NATIVE = "application/x-native";

function makeServer(options: Partial<CrudServerOptions> = {}): CrudServer {
  const server = createCrudServer({
    provider: createMemoryProvider({
      collections: { orders: {} },
      queryFormats: [NATIVE],
      nativeQuery: () => ({ and: [] }) as never,
    }),
    customParams: ["tenant"],
    ...options,
  });
  server.registerProtocol(HTTP_PROTOCOL);
  return server;
}

const server = makeServer();

interface Init {
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}

function map(method: string, target: string, init: Init = {}, options?: HttpOptions, on: CrudServer = server): Promise<HttpRequestMapping> {
  const request = new Request(`http://api.test${target}`, {
    method,
    ...(init.headers === undefined ? {} : { headers: init.headers }),
    ...(init.body === undefined ? {} : { body: init.body as RequestInit["body"] }),
  });
  return toOperationRequest(on, request, options);
}

async function operation(mapping: Promise<HttpRequestMapping>): Promise<OperationRequest> {
  const result = await mapping;
  if (result.kind !== "operation") assert.fail(`expected an operation, got ${result.response.status}: ${await result.response.text()}`);
  return result.operation;
}

interface Problem {
  status: number;
  rule: string | undefined;
  headers: Headers;
  body: { code: string; status: number; target?: string; title: string; detail: string; [member: string]: unknown };
}

async function problem(mapping: Promise<HttpRequestMapping>): Promise<Problem> {
  const result = await mapping;
  if (result.kind !== "response") assert.fail(`expected a response, got operation ${result.operation.operation}`);
  assert.equal(result.response.headers.get("content-type"), "application/problem+json");
  assert.equal(result.error.code, ((await result.response.clone().json()) as { code: string }).code);
  return { status: result.response.status, rule: result.error.rule, headers: result.response.headers, body: (await result.response.json()) as Problem["body"] };
}

async function fails(mapping: Promise<HttpRequestMapping>, status: number, code: string, rule?: string): Promise<Problem> {
  const p = await problem(mapping);
  assert.equal(p.status, status, p.body.detail);
  assert.equal(p.body.status, status);
  assert.equal(p.body.code, code, p.body.detail);
  if (rule !== undefined) assert.equal(p.rule, rule, p.body.detail); // never sent: read from the mapping's error
  assert.equal(p.body.rule, undefined);
  return p;
}

const JSON_HEADERS = { "content-type": "application/json" };
const MERGE = { "content-type": "application/merge-patch+json" };
const ECSON_MERGE = { "content-type": "application/vnd.ecson.merge-patch+json" };
const ECSON_JSON_PATCH = { "content-type": "application/vnd.ecson.json-patch+json" };
const PATCH_TYPES = "application/json-patch+json, application/merge-patch+json";
const ECSON_PATCH_TYPES = "application/vnd.ecson.json-patch+json, application/vnd.ecson.merge-patch+json";

describe("toOperationRequest: mapping", () => {
  test("is exported by the package", () => {
    assert.equal(root.toOperationRequest, toOperationRequest);
    assert.deepEqual(root.HTTP_PROTOCOL, { name: "http", warningCodes: ["CONDITION_IGNORED"] });
  });

  test("carries the operation, the route and the URL", async () => {
    const result = await map("GET", "/orders/a?x=1");
    assert.equal(result.kind, "operation");
    if (result.kind !== "operation") return;
    assert.equal(result.operation.operation, "get");
    assert.equal(result.operation.collection, "orders");
    assert.equal(result.operation.id, "a");
    assert.deepEqual(result.route, { collection: "orders", id: "a" });
    assert.equal(result.url.href, "http://api.test/orders/a?x=1");
  });

  test("routing failures are Problem Details responses", async () => {
    const notFound = await fails(map("GET", "/orders/a/b/c"), 404, "NOT_FOUND");
    assert.equal(notFound.body.target, "resource");
    assert.equal(notFound.body.type, "about:blank");
    const notAllowed = await fails(map("OPTIONS", "/orders"), 405, "UNSUPPORTED");
    assert.equal(notAllowed.headers.get("allow"), "GET, HEAD, QUERY, POST, PATCH, PUT, DELETE");
    assert.equal((await fails(map("QUERY", "/orders/a", { headers: { "content-type": UNQUERY_JSON }, body: "{}" }), 405, "UNSUPPORTED")).headers.get("allow"), "GET, HEAD, PATCH, PUT, DELETE");
  });

  test("early responses carry CRUD-Specs and echo a Correlation-ID", async () => {
    const id = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90";
    const p = await fails(map("GET", "/", { headers: { "correlation-id": id } }), 404, "NOT_FOUND");
    assert.equal(p.headers.get("crud-specs"), 'base="0.2.0"');
    assert.equal(p.headers.get("correlation-id"), id);
    assert.equal((await problem(map("GET", "/"))).headers.get("correlation-id"), null);
  });

  test("basePath: stripped, and a mismatch is 404 (review focus 2)", async () => {
    const op = await operation(map("GET", "/api/orders/a", {}, { basePath: "/api" }));
    assert.equal(op.id, "a");
    await fails(map("GET", "/orders/a", {}, { basePath: "/api" }), 404, "NOT_FOUND");
  });

  test("percent-encoded IDs (review focus 2)", async () => {
    assert.equal((await operation(map("GET", "/orders/store%3D12%26number%3D345"))).id, "store=12&number=345");
    assert.equal((await operation(map("DELETE", "/orders/a%2Fb"))).id, "a/b");
    await fails(map("GET", "/orders/%ZZ"), 400, "INVALID_INPUT", "HTTP_PATH_ID_ENCODING");
  });

  test("QUERY is routed only with queryMethod", async () => {
    await fails(map("QUERY", "/orders", { headers: { "content-type": UNQUERY_JSON }, body: "{}" }, { queryMethod: false }), 405, "UNSUPPORTED");
  });
});

describe("toOperationRequest: query string (HTTP section 3)", () => {
  test("conditions on /:collection form the Search Query model", async () => {
    const op = await operation(map("GET", "/orders?status=paid&total=%3E100"));
    assert.equal(op.operation, "list");
    assert.deepEqual(op.query, { filter: parseQueryString("status=paid&total=%3E100").filter });
  });

  test("no conditions and no @q: no Search Query", async () => {
    const op = await operation(map("GET", "/orders"));
    assert.equal(op.query, null);
    assert.equal(op.params, undefined);
    assert.equal(op.warnings, undefined);
  });

  test("@q is a complete filter, combined with conditions; @q={} is the empty filter", async () => {
    const q = await operation(map("GET", `/orders?@q=${encodeURIComponent('{"status":"paid"}')}&total=1`));
    assert.deepEqual(q.query, { filter: parseQueryString(`@q=${encodeURIComponent('{"status":"paid"}')}&total=1`).filter });
    const empty = await operation(map("GET", "/orders?@q={}"));
    assert.deepEqual(empty.query, { filter: parseQueryString("@q={}").filter });
  });

  test("control parameters (HTTP_CONTROL_PARAMS)", async () => {
    const op = await operation(map("GET", "/orders?@sort=-createdAt&@fields=_id,total&@page=2&@limit=20"));
    assert.deepEqual(op.params, { sort: "-createdAt", fields: "_id,total", page: 2, limit: 20 });
    const more = await operation(map("GET", "/orders?@offset=0&@cursor=abc%3D&@limit=0"));
    assert.deepEqual(more.params, { offset: 0, cursor: "abc=", limit: 0 }); // range checks stay in the engine
  });

  test("integers must be decimal safe integers (HTTP_PARAM_VALUES)", async () => {
    for (const value of ["01", "-1", "1.5", "abc", "", "1e3", "0x10", "+1", " 1", "99999999999999999999", "9007199254740992"]) {
      await fails(map("GET", `/orders?@limit=${encodeURIComponent(value)}`), 400, "INVALID_INPUT", "HTTP_PARAM_VALUES");
    }
    assert.deepEqual((await operation(map("GET", "/orders?@page=9007199254740991"))).params, { page: 9007199254740991 });
  });

  test("a control parameter given twice is 400 (D95)", async () => {
    await fails(map("GET", "/orders?@limit=1&@limit=2"), 400, "INVALID_INPUT", "HTTP_PARAM_VALUES");
    await fails(map("GET", "/orders?@tenant=a&@tenant=b"), 400, "INVALID_INPUT", "HTTP_PARAM_VALUES");
  });

  test("Custom Parameters are @ plus their name, read as text (HTTP_CUSTOM_PARAMS)", async () => {
    const op = await operation(map("GET", "/orders?@tenant=acme"));
    assert.deepEqual(op.params, { custom: { tenant: "acme" } });
  });

  test("unknown @ keys are PARAM_IGNORED Warnings with the key as written (HTTP_UNKNOWN_CONTROL)", async () => {
    const op = await operation(map("GET", "/orders?@srot=x&@expand=customer&@derive=true&@srot=y&@tenant=a"));
    assert.deepEqual(
      op.warnings?.map((w) => [w.code, w.parameter]),
      [
        ["PARAM_IGNORED", "@srot"],
        ["PARAM_IGNORED", "@expand"],
        ["PARAM_IGNORED", "@derive"],
      ],
    );
    assert.ok(op.warnings?.every((w) => typeof w.message === "string" && w.message.length > 0));
    assert.deepEqual(op.params, { custom: { tenant: "a" } });
    assert.equal(op.query, null);
  });

  test("an UnQuery error in the query string is mapped with mapUnQueryError", async () => {
    const p = await fails(map("GET", "/orders?a..b=1"), 400, "INVALID_INPUT");
    assert.equal(p.body.unqueryCode, "QS_KEY_PATH");
    await fails(map("GET", `/orders?@q=${encodeURIComponent("(((")}`), 400, "INVALID_INPUT");
  });

  test("writes by query need a condition or @q (HTTP_BYQUERY_FILTER_REQUIRED)", async () => {
    await fails(map("DELETE", "/orders"), 400, "INVALID_INPUT", "HTTP_BYQUERY_FILTER_REQUIRED");
    await fails(map("DELETE", "/orders?@limit=1"), 400, "INVALID_INPUT", "HTTP_BYQUERY_FILTER_REQUIRED");
    await fails(map("PATCH", "/orders", { headers: MERGE, body: "{}" }), 400, "INVALID_INPUT", "HTTP_BYQUERY_FILTER_REQUIRED");
    await fails(map("PUT", "/orders", { headers: JSON_HEADERS, body: "{}" }), 400, "INVALID_INPUT", "HTTP_BYQUERY_FILTER_REQUIRED");
    const all = await operation(map("DELETE", "/orders?@q={}"));
    assert.equal(all.operation, "deleteByQuery");
    assert.deepEqual(all.query, { filter: parseQueryString("@q={}").filter });
    const some = await operation(map("PATCH", "/orders?status=paid", { headers: MERGE, body: '{"x":1}' }));
    assert.deepEqual(some.query, { filter: parseQueryString("status=paid").filter });
  });

  test("conditions on /:collection/:id are CONDITION_IGNORED Warnings, never parsed (HTTP_CONDITIONS_BY_ID)", async () => {
    const op = await operation(map("GET", "/orders/a?utm_source=x&a..b=1&utm_source=y&@q=(((&@sort=x"));
    assert.equal(op.query, undefined);
    assert.deepEqual(
      op.warnings?.map((w) => [w.code, w.parameter]),
      [
        ["CONDITION_IGNORED", "utm_source"],
        ["CONDITION_IGNORED", "a..b"],
        ["PARAM_IGNORED", "@q"],
      ],
    );
    assert.deepEqual(op.params, { sort: "x" }); // the engine reports it as not recognized by get
  });

  test("conditions on POST /:collection and clone are ignored the same way (S28)", async () => {
    const create = await operation(map("POST", "/orders?utm_source=x", { headers: JSON_HEADERS, body: "{}" }));
    assert.equal(create.query, undefined);
    assert.deepEqual(create.warnings?.map((w) => [w.code, w.parameter]), [["CONDITION_IGNORED", "utm_source"]]);
    const clone = await operation(map("POST", "/orders/a/clone?@q={}"));
    assert.deepEqual(clone.warnings?.map((w) => [w.code, w.parameter]), [["PARAM_IGNORED", "@q"]]);
  });

  test("protocol Warnings reach meta.warnings and fail under strict before any I/O", async () => {
    const created = await server.execute(await operation(map("POST", "/orders", { headers: JSON_HEADERS, body: '{"_id":"w1","x":1}' })));
    assert.equal(created.ok, true);
    const read = await server.execute(await operation(map("GET", "/orders/w1?utm_source=x&@srot=1")));
    assert.equal(read.ok, true);
    assert.deepEqual(read.meta.warnings.slice(0, 2).map((w) => [w.code, w.parameter]), [
      ["CONDITION_IGNORED", "utm_source"],
      ["PARAM_IGNORED", "@srot"],
    ]);
    const strict = await server.execute(await operation(map("GET", "/orders/missing?@srot=1", { headers: { prefer: "handling=strict" } })));
    assert.equal(strict.ok, false);
    if (!strict.ok) assert.equal(strict.error.code, "STRICT_WARNINGS"); // wins over NOT_FOUND (D85)
  });
});

describe("toOperationRequest: headers (HTTP section 4)", () => {
  test("Accept: absent means nothing declared; otherwise ECSON and JSON weights", async () => {
    assert.equal((await operation(map("GET", "/orders"))).meta?.accept, undefined);
    assert.deepEqual((await operation(map("GET", "/orders", { headers: { accept: "application/json" } }))).meta?.accept, [
      { value: "ecson", q: 0 },
      { value: "json", q: 1 },
    ]);
  });

  test("Prefer: return and handling with allow", async () => {
    const minimal = await operation(map("GET", "/orders", { headers: { prefer: "return=minimal" } }));
    assert.equal(minimal.meta?.returnPreference, "minimal");
    assert.equal(minimal.meta?.strict, undefined);
    const strict = await operation(map("GET", "/orders", { headers: { prefer: 'handling=strict; allow="LIMIT_REDUCED ORDER_NOT_PRESERVED"' } }));
    assert.deepEqual(strict.meta?.strict, { strict: true, allow: ["LIMIT_REDUCED", "ORDER_NOT_PRESERVED"] });
    assert.deepEqual((await operation(map("GET", "/orders", { headers: { prefer: "handling=strict" } }))).meta?.strict, { strict: true });
    assert.deepEqual((await operation(map("GET", "/orders", { headers: { prefer: "handling=lenient" } }))).meta?.strict, { strict: false });
    assert.equal((await operation(map("GET", "/orders", { headers: { prefer: ";;;=," } }))).meta, undefined);
  });

  test("CRUD-Require: an SF Dictionary of Strings, malformed is 400 (HTTP_CRUD_REQUIRE)", async () => {
    assert.deepEqual((await operation(map("GET", "/orders", { headers: { "crud-require": 'base="^0.2.0"' } }))).meta?.require, { base: "^0.2.0" });
    for (const value of ["base=1", "???", 'base="x", (', "base"]) {
      await fails(map("GET", "/orders", { headers: { "crud-require": value } }), 400, "INVALID_INPUT", "HTTP_CRUD_REQUIRE");
    }
  });

  test("Correlation-ID and traceparent", async () => {
    const id = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90";
    assert.equal((await operation(map("GET", "/orders", { headers: { "correlation-id": id } }))).meta?.correlationId, id);
    const trace = "00-0190a5f27c3e7b1a9f4e2d8c6b1e4a90-00f067aa0ba902b7-01";
    assert.equal((await operation(map("GET", "/orders", { headers: { traceparent: trace } }))).meta?.correlationId, id);
  });

  test("Expect-Match: a decimal integer (HTTP_EXPECT_MATCH, review focus 1)", async () => {
    const op = await operation(map("DELETE", "/orders?status=x", { headers: { "expect-match": "1" } }));
    assert.equal(op.params?.expectMatch, 1);
    assert.equal((await operation(map("GET", "/orders/a", { headers: { "expect-match": "0" } }))).params?.expectMatch, 0); // the engine ignores it
    for (const value of ["1.5", "-1", "01", "99999999999999999999", "abc", "1, 2", "", "1;a"]) {
      await fails(map("DELETE", "/orders?status=x", { headers: { "expect-match": value } }), 400, "INVALID_INPUT", "HTTP_EXPECT_MATCH");
    }
  });

  test("If-Match: * on PUT /:collection/:id denies upserts; other uses of * are ignored (HTTP_DENY_UPSERT)", async () => {
    const body = { headers: { ...JSON_HEADERS, "if-match": "*" }, body: "{}" };
    assert.equal((await operation(map("PUT", "/orders/a", body))).params?.denyUpsert, true);
    assert.equal((await operation(map("PATCH", "/orders/a", { headers: { ...MERGE, "if-match": "*" }, body: "{}" }))).params, undefined);
    assert.equal((await operation(map("PUT", "/orders?x=1", body))).params, undefined);
  });

  test("without Metadata a write with If-Match other than * is 412 PRECONDITION_FAILED (HTTP_IF_MATCH_NO_TAGS)", async () => {
    const tag = { ...JSON_HEADERS, "if-match": '"abc"' };
    await fails(map("PUT", "/orders/a", { headers: tag, body: "{}" }), 412, "PRECONDITION_FAILED", "HTTP_IF_MATCH_NO_TAGS");
    await fails(map("PUT", "/orders/a", { headers: { ...JSON_HEADERS, "if-match": '*, "abc"' }, body: "{}" }), 412, "PRECONDITION_FAILED", "HTTP_IF_MATCH_NO_TAGS");
    await fails(map("PUT", "/orders/a", { headers: { ...JSON_HEADERS, "if-match": "" }, body: "{}" }), 412, "PRECONDITION_FAILED", "HTTP_IF_MATCH_NO_TAGS");
    await fails(map("PATCH", "/orders/a", { headers: { ...MERGE, "if-match": '"abc"' }, body: "{}" }), 412, "PRECONDITION_FAILED", "HTTP_IF_MATCH_NO_TAGS");
    await fails(map("DELETE", "/orders/a", { headers: { "if-match": 'W/"abc"' } }), 412, "PRECONDITION_FAILED", "HTTP_IF_MATCH_NO_TAGS");
    await fails(map("DELETE", "/orders?status=x", { headers: { "if-match": '"abc"' } }), 412, "PRECONDITION_FAILED", "HTTP_IF_MATCH_NO_TAGS");
    // the errors of the request prevail (RFC 9110 section 13.2.1), and reads and creations are not conditional writes
    await fails(map("PUT", "/orders/a", { headers: { "content-type": "text/plain", "if-match": '"abc"' }, body: "{}" }), 415, "NEGOTIATION");
    await fails(map("PUT", "/orders/a", { headers: tag, body: "{" }), 400, "INVALID_INPUT");
    assert.equal((await operation(map("GET", "/orders/a", { headers: { "if-match": '"abc"' } }))).operation, "get");
    assert.equal((await operation(map("POST", "/orders", { headers: { ...JSON_HEADERS, "if-match": '"abc"' }, body: "{}" }))).operation, "create");
  });

  test("hostile headers never throw (review focus 1)", async () => {
    const headers = { accept: ",,;q=x;;", prefer: 'handling=strict; allow="', "crud-require": "", "correlation-id": "nope", traceparent: "ff-x" };
    const op = await operation(map("GET", "/orders", { headers }));
    assert.deepEqual(op.meta?.require, {});
  });
});

describe("toOperationRequest: bodies (HTTP_CONTENT_TYPE, HTTP_PLAIN_JSON, HTTP_JSON5_INPUT, HTTP_PATCH_ECSON)", () => {
  const typed = '{"_id":"t","at":{"$date":"2026-11-06T12:00:00.000Z"}}';

  test("ECSON bodies decode typed values; plain JSON bodies keep them as objects (review focus 3)", async () => {
    const ecson = await operation(map("POST", "/orders", { headers: { "content-type": "application/vnd.ecson+json" }, body: typed }));
    assert.ok((ecson.resources as { at: unknown }).at instanceof Date);
    const plain = await operation(map("POST", "/orders", { headers: JSON_HEADERS, body: typed }));
    assert.deepEqual((plain.resources as { at: unknown }).at, { $date: "2026-11-06T12:00:00.000Z" });
  });

  test("media types are compared case-insensitively without parameters", async () => {
    const op = await operation(map("POST", "/orders", { headers: { "content-type": "Application/JSON ; charset=utf-8" }, body: "{}" }));
    assert.deepEqual(op.resources, {});
  });

  test("POST /:collection: an object is one Resource, an array a list", async () => {
    assert.deepEqual((await operation(map("POST", "/orders", { headers: JSON_HEADERS, body: '{"a":1}' }))).resources, { a: 1 });
    assert.deepEqual((await operation(map("POST", "/orders", { headers: JSON_HEADERS, body: '[{"a":1},{"a":2}]' }))).resources, [{ a: 1 }, { a: 2 }]);
  });

  test("PUT bodies are the replacement", async () => {
    assert.deepEqual((await operation(map("PUT", "/orders/a", { headers: JSON_HEADERS, body: '{"a":1}' }))).resource, { a: 1 });
    assert.deepEqual((await operation(map("PUT", "/orders?x=1", { headers: JSON_HEADERS, body: '{"a":1}' }))).resource, { a: 1 });
  });

  test("JSON5 only when enabled (review focus 3)", async () => {
    const json5 = "{ a: 1, // comment\n b: 'x', }";
    assert.deepEqual((await operation(map("POST", "/orders", { headers: JSON_HEADERS, body: json5 }))).resources, { a: 1, b: "x" });
    await fails(map("POST", "/orders", { headers: JSON_HEADERS, body: json5 }, { json5: false }), 400, "INVALID_INPUT", "REPR_JSON");
    await fails(map("POST", "/orders", { headers: { "content-type": "application/vnd.ecson+json" }, body: json5 }, { json5: false }), 400, "INVALID_INPUT", "REPR_JSON");
  });

  test("a missing body where required is 400 (review focus 3)", async () => {
    await fails(map("POST", "/orders"), 400, "INVALID_INPUT", "HTTP_CONTENT_TYPE");
    await fails(map("POST", "/orders", { headers: JSON_HEADERS, body: "" }), 400, "INVALID_INPUT", "HTTP_CONTENT_TYPE");
    await fails(map("PATCH", "/orders/a", { headers: MERGE }), 400, "INVALID_INPUT", "HTTP_CONTENT_TYPE");
    await fails(map("PUT", "/orders/a"), 400, "INVALID_INPUT", "HTTP_CONTENT_TYPE");
  });

  test("a body without Content-Type or with another media type is 415 (review focus 3)", async () => {
    const missing = await fails(map("POST", "/orders", { body: "{}" }), 415, "NEGOTIATION", "HTTP_CONTENT_TYPE");
    assert.equal(missing.headers.get("accept"), "application/vnd.ecson+json, application/json");
    await fails(map("POST", "/orders", { headers: { "content-type": "text/plain" }, body: "{}" }), 415, "NEGOTIATION");
    await fails(map("POST", "/orders", { headers: { "content-type": "application/json-patch+json" }, body: "[]" }), 415, "NEGOTIATION");
    const patch = await fails(map("PATCH", "/orders/a", { headers: JSON_HEADERS, body: "{}" }), 415, "NEGOTIATION", "HTTP_CONTENT_TYPE");
    // HTTP_PATCH_ECSON: the ECSON patch types are listed too; RFC 5789 section 2.2: and in Accept-Patch.
    assert.equal(patch.headers.get("accept"), `${PATCH_TYPES}, ${ECSON_PATCH_TYPES}`);
    assert.equal(patch.headers.get("accept-patch"), `${PATCH_TYPES}, ${ECSON_PATCH_TYPES}`);
  });

  test("Resource Representations the Server does not support are 415", async () => {
    const jsonOnly = makeServer({ representations: ["json"] });
    await fails(map("POST", "/orders", { headers: { "content-type": "application/vnd.ecson+json" }, body: "{}" }, undefined, jsonOnly), 415, "NEGOTIATION");
  });

  test("unparseable Resources are 400 INVALID_INPUT, rule REPR_JSON", async () => {
    const syntax = await fails(map("POST", "/orders", { headers: JSON_HEADERS, body: "{" }), 400, "INVALID_INPUT", "REPR_JSON");
    assert.equal(typeof syntax.body.ecsonCode, "string"); // RES_ERROR_MORE_DATA, like unqueryCode
    await fails(map("POST", "/orders", { headers: { "content-type": "application/vnd.ecson+json" }, body: '{"at":{"$date":"nope"}}' }), 400, "INVALID_INPUT", "REPR_JSON");
    await fails(map("POST", "/orders", { headers: JSON_HEADERS, body: new Uint8Array([0x7b, 0xff, 0x7d]) }), 400, "INVALID_INPUT", "REPR_JSON");
  });

  test("Resource bodies nesting deeper than DEPTH_LIMIT cite REPR_DEPTH_LIMIT; patches keep their INVALID_PATCH rule (D108)", async () => {
    const nest = (depth: number): string => "[".repeat(depth) + "]".repeat(depth);
    for (const type of ["application/json", "application/vnd.ecson+json"]) {
      const deep = await fails(map("POST", "/orders", { headers: { "content-type": type }, body: `{"x":${nest(2000)}}` }), 400, "INVALID_INPUT", "REPR_DEPTH_LIMIT");
      assert.equal(deep.body.ecsonCode, "DEPTH_LIMIT");
    }
    const patch = await fails(map("PATCH", "/orders/a", { headers: { "content-type": "application/merge-patch+json" }, body: `{"x":${nest(2000)}}` }), 400, "INVALID_PATCH", "SUB_MERGE_PATCH");
    assert.equal(patch.body.ecsonCode, "DEPTH_LIMIT");
  });

  test("patches: JSON Patch and JSON Merge Patch, plain JSON", async () => {
    const ops = '[{"op":"replace","path":"/at","value":{"$date":"2026-11-06T12:00:00.000Z"}}]';
    const json = await operation(map("PATCH", "/orders/a", { headers: { "content-type": "application/json-patch+json" }, body: ops }));
    assert.deepEqual(json.patch, { type: "json-patch", ops: [{ op: "replace", path: "/at", value: { $date: "2026-11-06T12:00:00.000Z" } }] });
    const merge = await operation(map("PATCH", "/orders/a", { headers: MERGE, body: "{ x: 1, }" }));
    assert.deepEqual(merge.patch, { type: "merge-patch", doc: { x: 1 } });
  });

  test("malformed patches are 400 INVALID_PATCH before the engine (D95)", async () => {
    await fails(map("PATCH", "/orders/a", { headers: { "content-type": "application/json-patch+json" }, body: "[" }), 400, "INVALID_PATCH", "SUB_JSON_PATCH");
    await fails(map("PATCH", "/orders/a", { headers: MERGE, body: "{" }), 400, "INVALID_PATCH", "SUB_MERGE_PATCH");
    await fails(map("PATCH", "/orders/a", { headers: { "content-type": "application/json-patch+json" }, body: '[{"op":"nope","path":"/x"}]' }), 400, "INVALID_PATCH");
    await fails(map("PATCH", "/orders/a", { headers: { "content-type": "application/json-patch+json" }, body: '{"op":"add"}' }), 400, "INVALID_PATCH");
    await fails(map("PATCH", "/orders/a", { headers: MERGE, body: "[1]" }), 400, "INVALID_PATCH", "SUB_MERGE_PATCH");
    await fails(map("PATCH", "/orders/a", { headers: MERGE, body: "{ x: 1 }" }, { json5: false }), 400, "INVALID_PATCH", "SUB_MERGE_PATCH");
  });

  test("clone: the body is optional and only a patch", async () => {
    const bare = await operation(map("POST", "/orders/a/clone"));
    assert.equal(bare.operation, "clone");
    assert.equal(bare.patch, undefined);
    const withPatch = await operation(map("POST", "/orders/a/clone", { headers: MERGE, body: '{"_id":"b"}' }));
    assert.deepEqual(withPatch.patch, { type: "merge-patch", doc: { _id: "b" } });
    await fails(map("POST", "/orders/a/clone", { headers: JSON_HEADERS, body: "{}" }), 415, "NEGOTIATION");
    // HTTP_CLONE, HTTP_PATCH_ECSON: the patch of a clone may be an ECSON patch.
    const ecson = await operation(map("POST", "/orders/a/clone", { headers: ECSON_MERGE, body: '{"_id":"b","at":{"$date":"2026-11-06T12:00:00.000Z"}}' }));
    assert.ok((ecson.patch as { doc: { at: unknown } }).doc.at instanceof Date);
  });

  test("ECSON patch types: the Merge Patch document is decoded with the Server's codec (HTTP_PATCH_ECSON, D115)", async () => {
    const body = '{"at":{"$date":"2026-11-06T12:00:00.000Z"},"n":{"$bigint":"12"},"meta":{"$$x":1},"gone":null}';
    const op = await operation(map("PATCH", "/orders/a", { headers: ECSON_MERGE, body }));
    assert.equal(op.patch?.type, "merge-patch");
    const doc = (op.patch as { doc: Record<string, unknown> }).doc;
    assert.ok(doc.at instanceof Date && doc.at.toISOString() === "2026-11-06T12:00:00.000Z");
    assert.equal(doc.n, 12n);
    assert.deepEqual(doc.meta, { $x: 1 }, "an escaped name is unescaped");
    assert.equal(doc.gone, null);
    // The plain type of the same body is never decoded (REPR_PLAIN_JSON).
    const plain = await operation(map("PATCH", "/orders/a", { headers: MERGE, body }));
    assert.deepEqual((plain.patch as { doc: unknown }).doc, JSON.parse(body));
    // Media types are compared case-insensitively without parameters, PATCH /:collection too.
    const byQuery = await operation(map("PATCH", "/orders?@q={}", { headers: { "content-type": "Application/Vnd.ECSON.Merge-Patch+JSON; charset=utf-8" }, body }));
    assert.equal(byQuery.operation, "patchByQuery");
    assert.ok((byQuery.patch as { doc: { at: unknown } }).doc.at instanceof Date);
  });

  test("ECSON patch types: only the value members of JSON Patch operations are decoded (HTTP_PATCH_ECSON)", async () => {
    const body = '[{"op":"test","path":"/at","value":{"$date":"2026-11-06T12:00:00.000Z"}},{"op":"add","path":"/tags","value":{"$set":["a"]}},{"op":"copy","from":"/a","path":"/b"}]';
    const op = await operation(map("PATCH", "/orders/a", { headers: ECSON_JSON_PATCH, body }));
    const ops = (op.patch as { ops: { op: string; value?: unknown }[] }).ops;
    assert.ok(ops[0]?.value instanceof Date);
    assert.deepEqual(ops[1]?.value, new Set(["a"]));
    assert.deepEqual(ops[2], { op: "copy", from: "/a", path: "/b" });
  });

  test("ECSON patch types: JSON5 when enabled, malformed patches 400, unreadable ECSON 400 with ecsonCode (HTTP_JSON5_INPUT)", async () => {
    const json5 = "{ at: { $date: '2026-11-06T12:00:00.000Z' }, }";
    assert.ok(((await operation(map("PATCH", "/orders/a", { headers: ECSON_MERGE, body: json5 }))).patch as { doc: { at: unknown } }).doc.at instanceof Date);
    await fails(map("PATCH", "/orders/a", { headers: ECSON_MERGE, body: json5 }, { json5: false }), 400, "INVALID_PATCH", "SUB_MERGE_PATCH");
    const bad = await fails(map("PATCH", "/orders/a", { headers: ECSON_MERGE, body: '{"at":{"$date":"nope"}}' }), 400, "INVALID_PATCH", "HTTP_PATCH_ECSON");
    assert.equal(bad.body.ecsonCode, "TYPEDEF_VALIDATE");
    const badValue = await fails(map("PATCH", "/orders/a", { headers: ECSON_JSON_PATCH, body: '[{"op":"add","path":"/x","value":{"$bigint":"x"}}]' }), 400, "INVALID_PATCH", "HTTP_PATCH_ECSON");
    assert.equal(typeof badValue.body.ecsonCode, "string");
    // A typed value at the top is not an object: SUB_MERGE_PATCH, as for a plain Merge Patch that is not an object.
    await fails(map("PATCH", "/orders/a", { headers: ECSON_MERGE, body: '{"$date":"2026-11-06T12:00:00.000Z"}' }), 400, "INVALID_PATCH", "SUB_MERGE_PATCH");
    await fails(map("PATCH", "/orders/a", { headers: ECSON_JSON_PATCH, body: '{"op":"add"}' }), 400, "INVALID_PATCH", "SUB_JSON_PATCH");
    const deep = await fails(map("PATCH", "/orders/a", { headers: ECSON_MERGE, body: `{"x":${"[".repeat(2000)}${"]".repeat(2000)}}` }), 400, "INVALID_PATCH", "SUB_MERGE_PATCH");
    assert.equal(deep.body.ecsonCode, "DEPTH_LIMIT");
  });

  test("ECSON patch types: 415 NEGOTIATION with ecsonPatch false or a Server without ECSON (HTTP_PATCH_ECSON)", async () => {
    const off = await fails(map("PATCH", "/orders/a", { headers: ECSON_MERGE, body: "{}" }, { ecsonPatch: false }), 415, "NEGOTIATION", "HTTP_PATCH_ECSON");
    assert.equal(off.headers.get("accept"), PATCH_TYPES);
    assert.equal(off.headers.get("accept-patch"), PATCH_TYPES);
    await fails(map("POST", "/orders/a/clone", { headers: ECSON_JSON_PATCH, body: "[]" }, { ecsonPatch: false }), 415, "NEGOTIATION", "HTTP_PATCH_ECSON");
    // The plain types are unaffected by the option.
    assert.deepEqual((await operation(map("PATCH", "/orders/a", { headers: MERGE, body: "{}" }, { ecsonPatch: false }))).patch, { type: "merge-patch", doc: {} });
    const jsonOnly = makeServer({ representations: ["json"] });
    const none = await fails(map("PATCH", "/orders/a", { headers: ECSON_MERGE, body: "{}" }, undefined, jsonOnly), 415, "NEGOTIATION", "HTTP_PATCH_ECSON");
    assert.equal(none.headers.get("accept"), PATCH_TYPES);
    // An ECSON patch type is never a Resource Representation.
    await fails(map("PUT", "/orders/a", { headers: ECSON_MERGE, body: "{}" }), 415, "NEGOTIATION", "HTTP_CONTENT_TYPE");
  });

  test("bodies of DELETE are not read (GET cannot carry one in fetch): the body stays unused", async () => {
    for (const target of ["/orders/a", "/orders?@q={}"]) {
      const request = new Request(`http://api.test${target}`, { method: "DELETE", headers: { "content-type": "text/plain" }, body: "whatever" });
      const mapping = await toOperationRequest(server, request);
      assert.equal(mapping.kind, "operation", target);
      assert.equal(request.bodyUsed, false, target);
    }
  });

  test("QUERY bodies: UnQuery JSON and SQL, combined with the query string by and (HTTP_QUERY_METHOD)", async () => {
    const op = await operation(map("QUERY", "/orders", { headers: { "content-type": "Application/Vnd.UnQuery+JSON" }, body: '{"status":"paid"}' }));
    assert.equal(op.operation, "list");
    assert.deepEqual(op.query, { format: UNQUERY_JSON, text: '{"status":"paid"}' });
    const sql = await operation(map("QUERY", "/orders?total=1&@limit=5", { headers: { "content-type": UNQUERY_SQL }, body: "status = 'paid'" }));
    assert.deepEqual(sql.query, { format: UNQUERY_SQL, text: "status = 'paid'", and: parseQueryString("total=1").filter });
    assert.deepEqual(sql.params, { limit: 5 });
  });

  test("QUERY bodies in a provider format; other media types 415; a missing body 400", async () => {
    assert.deepEqual((await operation(map("QUERY", "/orders", { headers: { "content-type": NATIVE }, body: "anything" }))).query, { format: NATIVE, text: "anything" });
    const p = await fails(map("QUERY", "/orders", { headers: JSON_HEADERS, body: "{}" }), 415, "NEGOTIATION", "HTTP_CONTENT_TYPE");
    assert.equal(p.headers.get("accept"), `${UNQUERY_JSON}, ${UNQUERY_SQL}, ${NATIVE}`);
    await fails(map("QUERY", "/orders"), 400, "INVALID_INPUT", "HTTP_QUERY_METHOD");
  });

  test("a QUERY request runs through the engine", async () => {
    await server.execute(await operation(map("POST", "/orders", { headers: JSON_HEADERS, body: '[{"_id":"q1","s":"a","n":1},{"_id":"q2","s":"a","n":2}]' })));
    const result = await server.execute(await operation(map("QUERY", "/orders?n=2", { headers: { "content-type": UNQUERY_JSON }, body: '{"s":"a"}' })));
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.resources, [{ _id: "q2", s: "a", n: 2 }]);
  });
});
