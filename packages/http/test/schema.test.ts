// The Schema extension over HTTP (HTTP section 7, D151): the `/:collection/@schema` alias, the `@derive` control, the raw
// compiled schema, the `describedby` link, 422 for a strict schema and the Warning parameters of a violation. The engine
// of Schema is not under test here: results are built by hand with the `meta.annotations` it would set (D144).
import { createCrudServer, CrudError } from "@crud-api/core";
import type { CrudServer, OperationRequest, OperationResult, Resource, ResultMeta, Warning } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { createHttpClient } from "../src/client/client.ts";
import { decodeWarnings, parseAccept, parseLinks } from "../src/headers.ts";
import { HTTP_PROTOCOL, toOperationRequest } from "../src/request.ts";
import type { HttpRequestMapping } from "../src/request.ts";
import { routeOf } from "../src/route.ts";
import type { RouteFailure, RouteMatch } from "../src/route.ts";
import { httpWarnings, toResponse } from "../src/response.ts";
import { errorStatus } from "../src/status.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const ORIGIN = "http://api.test";
const ECSON = "application/vnd.ecson+json";
const SCHEMA_JSON = "application/schema+json";
const CORRELATION = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90";

/** A Server that declares the Schema extension (the engine is not needed to map requests), or one without it. */
function makeServer(withSchema: boolean, customParams: string[] = []): CrudServer {
  const provider = createMemoryProvider({ collections: { orders: {}, customers: {} } });
  const extensions = withSchema ? [{ name: "schema", spec: "schema", versions: ["0.1.0"] }] : [];
  const server = createCrudServer({ provider, customParams, extensions });
  server.registerProtocol(HTTP_PROTOCOL);
  return server;
}

async function mapping(server: CrudServer, method: string, target: string, headers: Record<string, string> = {}, body?: unknown): Promise<HttpRequestMapping> {
  const init: RequestInit = { method, headers: body === undefined || headers["content-type"] !== undefined ? headers : { "content-type": "application/json", ...headers } };
  if (body !== undefined) init.body = JSON.stringify(body);
  return toOperationRequest(server, new Request(`${ORIGIN}${target}`, init));
}

async function mapped(server: CrudServer, method: string, target: string, headers: Record<string, string> = {}, body?: unknown): Promise<OperationRequest> {
  const result = await mapping(server, method, target, headers, body);
  if (result.kind !== "operation") assert.fail(`${method} ${target}: expected an operation, got ${result.response.status} ${result.error.code}`);
  return result.operation;
}

function match(method: string, path: string, options: { basePath?: string; schema?: boolean } = {}): RouteMatch {
  const result = routeOf(method, path, options);
  if (!result.ok) assert.fail(`${method} ${path}: ${result.error.code} ${result.error.message}`);
  return result;
}

function failure(method: string, path: string, options: { schema?: boolean } = {}): RouteFailure {
  const result = routeOf(method, path, options);
  if (result.ok) assert.fail(`${method} ${path} routed to ${result.operation}`);
  return result;
}

function metaOf(extra: Partial<ResultMeta> = {}): ResultMeta {
  return { representation: "json", specs: { base: "0.5.0" }, correlationId: CORRELATION, warnings: [], ...extra };
}

async function respond(server: CrudServer, request: Request, result: OperationResult, options = {}): Promise<Response> {
  const result1 = await toOperationRequest(server, request, options);
  return toResponse(server, result1, result, options);
}

describe("routeOf: the endpoints of @schema (HTTP_SCHEMA_ENDPOINTS)", () => {
  test("every method and path of the table routes to @schema, with or without the extension (a reserved Collection is routed like any)", () => {
    const table: [string, string, string, { collection: string; id?: string; clone?: true }][] = [
      ["GET", "/@schema", "list", { collection: "@schema" }],
      ["GET", "/@schema/customers", "get", { collection: "@schema", id: "customers" }],
      ["POST", "/@schema", "create", { collection: "@schema" }],
      ["POST", "/@schema/customers/clone", "clone", { collection: "@schema", id: "customers", clone: true }],
      ["PATCH", "/@schema/customers", "patchById", { collection: "@schema", id: "customers" }],
      ["PATCH", "/@schema", "patchByQuery", { collection: "@schema" }],
      ["PUT", "/@schema/customers", "replaceById", { collection: "@schema", id: "customers" }],
      ["PUT", "/@schema", "replaceByQuery", { collection: "@schema" }],
      ["DELETE", "/@schema/customers", "deleteById", { collection: "@schema", id: "customers" }],
      ["DELETE", "/@schema", "deleteByQuery", { collection: "@schema" }],
    ];
    for (const schema of [true, false]) {
      for (const [method, path, operation, route] of table) {
        const result = match(method, path, { schema });
        assert.equal(result.operation, operation, `${method} ${path}`);
        assert.deepEqual(result.route, route, `${method} ${path}`);
      }
    }
  });
});

describe("routeOf: the alias /:collection/@schema (HTTP_SCHEMA_ALIAS, D151)", () => {
  test("GET, HEAD, PUT, PATCH and DELETE route to @schema with the Resource ID :collection", () => {
    const expected: Record<string, string> = { GET: "get", HEAD: "get", PUT: "replaceById", PATCH: "patchById", DELETE: "deleteById" };
    for (const [method, operation] of Object.entries(expected)) {
      const result = match(method, "/customers/@schema", { schema: true });
      assert.equal(result.operation, operation, method);
      assert.deepEqual(result.route, { collection: "@schema", id: "customers" }, method);
    }
  });

  test("it is the same route as /@schema/:collection", () => {
    for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
      assert.deepEqual(match(method, "/customers/@schema", { schema: true }), match(method, "/@schema/customers", { schema: true }), method);
    }
  });

  test("other methods are 405 with Allow", () => {
    for (const method of ["POST", "QUERY", "OPTIONS"]) {
      const result = failure(method, "/customers/@schema", { schema: true });
      assert.equal(result.status, 405, method);
      assert.equal(result.error.code, "UNSUPPORTED", method);
      assert.deepEqual(result.allow, ["GET", "HEAD", "PATCH", "PUT", "DELETE"], method);
    }
  });

  test("the Collection segment is decoded as a Resource ID, and the base path applies", () => {
    assert.deepEqual(match("GET", "/S%C3%A3o%20Paulo/@schema", { schema: true }).route, { collection: "@schema", id: "São Paulo" });
    assert.deepEqual(match("PUT", "/api/customers/@schema", { schema: true, basePath: "/api" }).route, { collection: "@schema", id: "customers" });
    assert.equal(failure("GET", "/%ZZ/@schema", { schema: true }).status, 400);
  });

  test("without the extension the path keeps its routing: the reserved segment @schema of the Collection customers", () => {
    assert.deepEqual(match("GET", "/customers/@schema").route, { collection: "customers/@schema" });
    assert.equal(match("GET", "/customers/@schema").operation, "list");
    assert.equal(match("POST", "/customers/@schema").operation, "create");
    assert.deepEqual(match("GET", "/customers/@schema", { schema: false }).route, { collection: "customers/@schema" });
    assert.deepEqual(match("GET", "/customers/@schema/x").route, { collection: "customers/@schema", id: "x" });
  });

  test("only one reserved segment right after a Slug is the alias; everything else keeps its routing", () => {
    // A Resource of a reserved Collection, as before.
    assert.deepEqual(match("GET", "/customers/@schema/x", { schema: true }).route, { collection: "customers/@schema", id: "x" });
    assert.deepEqual(match("GET", "/customers/@views/@schema", { schema: true }).route, { collection: "customers/@views/@schema" });
    assert.deepEqual(match("GET", "/@schema/@schema", { schema: true }).route, { collection: "@schema/@schema" });
    // `%40` is data, never the reserved segment (HTTP_PATH_RESERVED): the Resource `@schema` of `customers`.
    assert.deepEqual(match("GET", "/customers/%40schema", { schema: true }).route, { collection: "customers", id: "@schema" });
    // Another reserved segment is not the alias.
    assert.deepEqual(match("GET", "/customers/@views", { schema: true }).route, { collection: "customers/@views" });
    assert.equal(match("POST", "/customers/@views", { schema: true }).operation, "create");
  });

  test("every other route is unchanged by the option", () => {
    for (const [method, path] of [["GET", "/orders"], ["GET", "/orders/a"], ["POST", "/orders/a/clone"], ["QUERY", "/orders"], ["DELETE", "/orders/a"], ["GET", "/orders/@views/x"]] as const) {
      assert.deepEqual(match(method, path, { schema: true }), match(method, path), `${method} ${path}`);
    }
  });
});

describe("@derive (HTTP_SCHEMA_DERIVE, HTTP_PARAM_VALUES, D151)", () => {
  test("true and false are the boolean Parameter derive", async () => {
    const server = makeServer(true);
    assert.deepEqual((await mapped(server, "PUT", "/@schema/customers?@derive=true", {}, { _id: "customers" })).params, { derive: true });
    assert.deepEqual((await mapped(server, "PUT", "/@schema/customers?@derive=false", {}, { _id: "customers" })).params, { derive: false });
    assert.deepEqual((await mapped(server, "POST", "/@schema?@derive=true", {}, { _id: "customers" })).params, { derive: true });
    assert.deepEqual((await mapped(server, "PUT", "/@schema?@derive=true&@q={}", {}, { validation: "strict" })).params, { derive: true });
    assert.deepEqual((await mapped(server, "PUT", "/customers/@schema?@derive=true", {}, { _id: "customers" })).params, { derive: true });
    assert.equal((await mapped(server, "PUT", "/@schema/customers", {}, { _id: "customers" })).params, undefined);
  });

  test("another value, or an empty one, is 400 INVALID_INPUT, rule HTTP_PARAM_VALUES", async () => {
    const server = makeServer(true);
    for (const value of ["yes", "1", "TRUE", "True", "", "true,false"]) {
      const result = await mapping(server, "PUT", `/@schema/customers?@derive=${value}`, {}, { _id: "customers" });
      if (result.kind !== "response") assert.fail(`expected a response for ${value}`);
      assert.deepEqual([result.response.status, result.error.code, result.error.rule], [400, "INVALID_INPUT", "HTTP_PARAM_VALUES"], value);
    }
  });

  test("given twice it is 400 INVALID_INPUT (HTTP_PARAM_VALUES)", async () => {
    const result = await mapping(makeServer(true), "POST", "/@schema?@derive=true&@derive=false", {}, { _id: "customers" });
    if (result.kind !== "response") assert.fail("expected a response");
    assert.deepEqual([result.response.status, result.error.rule], [400, "HTTP_PARAM_VALUES"]);
  });

  test("on another Collection or operation it is passed through, for the engine: INVALID_INPUT on a write, PARAM_IGNORED on a read (S63)", async () => {
    const server = makeServer(true);
    assert.deepEqual((await mapped(server, "POST", "/orders?@derive=true", {}, { _id: "a" })).params, { derive: true });
    assert.deepEqual((await mapped(server, "GET", "/orders?@derive=false")).params, { derive: false });
    assert.equal((await mapped(server, "GET", "/orders?@derive=true")).warnings, undefined);
  });

  test("without Schema it is an unknown control: PARAM_IGNORED @derive, no Parameter (HTTP_UNKNOWN_CONTROL)", async () => {
    const op = await mapped(makeServer(false), "PUT", "/@schema/customers?@derive=true", {}, { _id: "customers" });
    assert.equal(op.params, undefined);
    assert.deepEqual(op.warnings?.map((w) => [w.code, w.parameter]), [["PARAM_IGNORED", "@derive"]]);
  });

  test("a Custom Parameter named derive is the control with Schema (HTTP_CUSTOM_PARAMS) and a Custom Parameter without", async () => {
    assert.deepEqual((await mapped(makeServer(true, ["derive"]), "GET", "/orders?@derive=true")).params, { derive: true });
    assert.deepEqual((await mapped(makeServer(false, ["derive"]), "GET", "/orders?@derive=true")).params, { custom: { derive: "true" } });
  });

  test("httpWarnings names the Parameter @derive", () => {
    const server = makeServer(true);
    assert.deepEqual(httpWarnings(server, [{ code: "PARAM_IGNORED", message: "m", parameter: "derive" }]), [{ code: "PARAM_IGNORED", message: "m", parameter: "@derive" }]);
  });
});

describe("the raw schema (HTTP_SCHEMA_RAW, D151)", () => {
  const raw = async (target: string, accept: string | null, server = makeServer(true), method = "GET"): Promise<OperationRequest> =>
    mapped(server, method, target, accept === null ? {} : { accept });
  const wantsRaw = (op: OperationRequest): boolean => op.params?.compiled === true;

  test("Accept application/schema+json asks for the compiled schema in plain JSON", async () => {
    for (const target of ["/@schema/customers", "/customers/@schema"]) {
      const op = await raw(target, SCHEMA_JSON);
      assert.equal(op.operation, "get", target);
      assert.deepEqual([op.collection, op.id], ["@schema", "customers"], target);
      assert.deepEqual(op.params, { compiled: true }, target);
      assert.deepEqual(op.meta?.accept, [{ value: "json", q: 1 }], target);
    }
    assert.equal(wantsRaw(await raw("/@schema/customers", SCHEMA_JSON, makeServer(true), "HEAD")), true);
  });

  test("the media type counts by its weight against the Representations (HTTP_ACCEPT_WEIGHT)", async () => {
    const yes = [
      SCHEMA_JSON,
      `${SCHEMA_JSON}, ${ECSON};q=0.5`,
      `${ECSON};q=0.5, ${SCHEMA_JSON}`,
      `${SCHEMA_JSON};q=0.5`,
      `${SCHEMA_JSON};q=0.5, ${ECSON};q=0.4, application/json;q=0.5`,
      `${SCHEMA_JSON}, application/json`, // a tie: the schema wins, it was named
      `${SCHEMA_JSON}, */*;q=0.1`,
      "APPLICATION/SCHEMA+JSON",
    ];
    for (const accept of yes) assert.equal(wantsRaw(await raw("/@schema/customers", accept)), true, accept);
    const no = [
      null,
      "",
      "*/*",
      "application/*",
      "application/json",
      ECSON,
      `${SCHEMA_JSON};q=0`,
      `${SCHEMA_JSON};q=0, application/json`,
      `${SCHEMA_JSON};q=0.5, application/json`,
      `${SCHEMA_JSON};q=0.5, ${ECSON}`,
      `${SCHEMA_JSON};q=1.5`,
      `${ECSON}, ${SCHEMA_JSON};q=0.9`,
      "application/schema+json2",
    ];
    for (const accept of no) {
      const op = await raw("/@schema/customers", accept);
      assert.equal(wantsRaw(op), false, String(accept));
      // Not raw: the request is the ordinary `get`, with `Accept` as parsed.
      assert.equal(op.params, undefined, String(accept));
      const expected = parseAccept(accept);
      assert.deepEqual(op.meta?.accept, expected.length === 0 ? undefined : expected, String(accept));
    }
  });

  test("only get of @schema: not list, not another Collection, not a write", async () => {
    const server = makeServer(true);
    assert.equal(wantsRaw(await raw("/@schema", SCHEMA_JSON)), false);
    assert.equal(wantsRaw(await raw("/orders/a", SCHEMA_JSON)), false);
    assert.equal(wantsRaw(await raw("/orders", SCHEMA_JSON)), false);
    assert.equal(wantsRaw(await mapped(server, "PUT", "/@schema/customers", { accept: SCHEMA_JSON }, { _id: "customers" })), false);
    assert.equal(wantsRaw(await mapped(server, "DELETE", "/customers/@schema", { accept: SCHEMA_JSON })), false);
  });

  test("without Schema the Accept is an ordinary one", async () => {
    const op = await raw("/@schema/customers", SCHEMA_JSON, makeServer(false));
    assert.equal(op.params, undefined);
    assert.deepEqual(op.meta?.accept, [{ value: "ecson", q: 0 }, { value: "json", q: 0 }]);
  });

  test("the success response is the compiled schema, plain JSON labeled application/schema+json", async () => {
    const server = makeServer(true);
    const compiled = { type: "object", properties: { _id: { type: "string" }, ref: { $ref: "#/$defs/x" } }, $defs: { x: { type: "integer" } }, required: ["_id"] };
    const result: OperationResult = {
      ok: true,
      resources: { _id: "customers", schema: { type: "object" }, validation: "lenient" },
      meta: metaOf({ annotations: { compiled: { customers: compiled } } }),
    };
    for (const target of ["/@schema/customers", "/customers/@schema"]) {
      const response = await respond(server, new Request(`${ORIGIN}${target}`, { headers: { accept: SCHEMA_JSON } }), result);
      assert.equal(response.status, 200, target);
      assert.equal(response.headers.get("content-type"), SCHEMA_JSON, target);
      assert.equal(response.headers.get("vary"), "Accept", target);
      assert.deepEqual(JSON.parse(await response.text()), compiled, target);
      assert.equal(response.headers.get("link"), null, target);
    }
  });

  test("the compiled schema is written with the Server codec's plain JSON form, so a typed value does not throw", async () => {
    const server = makeServer(true);
    const compiled = { type: "object", properties: { n: { const: 10n }, at: { default: new Date(0) } } };
    const result: OperationResult = { ok: true, resources: { _id: "customers" }, meta: metaOf({ annotations: { compiled: { customers: compiled } } }) };
    const response = await respond(server, new Request(`${ORIGIN}/@schema/customers`, { headers: { accept: SCHEMA_JSON } }), result);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), server.codec.stringifyPlain(compiled));
  });

  test("another media type of the same Resource keeps the Representation response, with no compiled schema in it", async () => {
    const server = makeServer(true);
    const result: OperationResult = {
      ok: true,
      resources: { _id: "customers", validation: "lenient" },
      meta: metaOf({ annotations: { compiled: { customers: { type: "object" } } } }),
    };
    const response = await respond(server, new Request(`${ORIGIN}/@schema/customers`, { headers: { accept: "application/json" } }), result);
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.deepEqual(JSON.parse(await response.text()), { _id: "customers", validation: "lenient" });
  });

  test("a result without the compiled schema of the Resource is the ordinary response", async () => {
    const server = makeServer(true);
    const result: OperationResult = { ok: true, resources: { _id: "customers" }, meta: metaOf({ annotations: { compiled: { other: { type: "object" } } } }) };
    const response = await respond(server, new Request(`${ORIGIN}/@schema/customers`, { headers: { accept: SCHEMA_JSON } }), result);
    assert.equal(response.headers.get("content-type"), "application/json");
  });

  test("a placeholder (SCHEMA_NOT_FOUND_TARGET) is 404 NOT_FOUND with target schema", async () => {
    const server = makeServer(true);
    const error = new CrudError("NOT_FOUND", "Collection customers has no registered schema", { target: "schema", rule: "SCHEMA_NOT_FOUND_TARGET" });
    const response = await respond(server, new Request(`${ORIGIN}/@schema/customers`, { headers: { accept: SCHEMA_JSON } }), { ok: false, error, meta: metaOf() });
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("content-type"), "application/problem+json");
    const problem = (await response.json()) as Record<string, unknown>;
    assert.deepEqual([problem.code, problem.target], ["NOT_FOUND", "schema"]);
    assert.equal(Object.hasOwn(problem, "rule"), false);
  });
});

describe("meta.input (REPR_PLAIN_JSON, D151)", () => {
  test("it is json for an application/json Resource body and ecson for an ECSON one", async () => {
    const server = makeServer(true);
    const body = { _id: "customers", schema: { $schema: "https://json-schema.org/draft/2020-12/schema", $ref: "#/$defs/a", $defs: { a: { type: "string" } } } };
    for (const [method, target] of [["POST", "/@schema"], ["PUT", "/@schema/customers"], ["PUT", "/customers/@schema"], ["PUT", "/@schema?@q={}"]] as const) {
      const plain = await mapped(server, method, target, { "content-type": "application/json" }, body);
      assert.equal(plain.meta?.input, "json", `${method} ${target}`);
      const ecson = await mapped(server, method, target, { "content-type": ECSON }, body);
      assert.equal(ecson.meta?.input, "ecson", `${method} ${target}`);
    }
  });

  test("the schema keys of a plain JSON body reach the engine as sent (D141)", async () => {
    const server = makeServer(true);
    const schema = { $schema: "https://json-schema.org/draft/2020-12/schema", $id: "x", $ref: "#/$defs/a", $defs: { a: { type: "string" } } };
    const op = await mapped(server, "PUT", "/@schema/customers", { "content-type": "application/json" }, { _id: "customers", schema });
    assert.deepEqual((op.resource as Resource).schema, schema);
    assert.deepEqual(Object.keys((op.resource as Resource).schema as object), Object.keys(schema));
  });

  test("a plain JSON body with $date reaches the engine as the plain object; the engine decides by meta.input (D147)", async () => {
    const op = await mapped(makeServer(true), "POST", "/orders", { "content-type": "application/json" }, { _id: "a", at: { $date: "2026-01-02T03:04:05.000Z" } });
    assert.deepEqual((op.resources as Resource).at, { $date: "2026-01-02T03:04:05.000Z" });
    assert.equal(op.meta?.input, "json");
  });

  test("it is set on every Collection, for every body with a Subject, and for no other request", async () => {
    const server = makeServer(true);
    assert.equal((await mapped(server, "POST", "/orders", { "content-type": "application/json" }, { _id: "a" })).meta?.input, "json");
    assert.equal((await mapped(server, "GET", "/orders/a")).meta, undefined);
    assert.equal((await mapped(server, "DELETE", "/orders/a")).meta, undefined);
    // The Search Query of a QUERY is not a Subject.
    const query = await mapped(server, "QUERY", "/orders", { "content-type": "application/vnd.unquery+json" }, {});
    assert.equal(query.meta?.input, undefined);
    // A clone without a patch has no body.
    assert.equal((await mapped(server, "POST", "/orders/a/clone")).meta, undefined);
  });

  test("a patch body is read in the Representation of its media type (HTTP_PATCH_ECSON)", async () => {
    const server = makeServer(true);
    const jsonPatch = [{ op: "replace", path: "/a", value: 1 }];
    const cases: [string, string, string, unknown, "json" | "ecson"][] = [
      ["PATCH", "/orders/a", "application/merge-patch+json", { a: 1 }, "json"],
      ["PATCH", "/orders/a", "application/json-patch+json", jsonPatch, "json"],
      ["PATCH", "/orders?@q={}", "application/merge-patch+json", { a: 1 }, "json"],
      ["PATCH", "/@schema/customers", "application/merge-patch+json", { validation: "strict" }, "json"],
      ["PATCH", "/customers/@schema", "application/json-patch+json", jsonPatch, "json"],
      ["POST", "/orders/a/clone", "application/merge-patch+json", { a: 1 }, "json"],
      ["PATCH", "/orders/a", "application/vnd.ecson.merge-patch+json", { a: 1 }, "ecson"],
      ["PATCH", "/orders/a", "application/vnd.ecson.json-patch+json", jsonPatch, "ecson"],
      ["POST", "/orders/a/clone", "application/vnd.ecson.merge-patch+json", { a: 1 }, "ecson"],
    ];
    for (const [method, target, type, body, expected] of cases) {
      const op = await mapped(server, method, target, { "content-type": type }, body);
      assert.equal(op.meta?.input, expected, `${method} ${target} ${type}`);
    }
  });

  test("a JSON5 body keeps the Representation of its media type", async () => {
    const server = makeServer(true);
    const call = async (type: string, text: string): Promise<OperationRequest> => {
      const result = await toOperationRequest(server, new Request(`${ORIGIN}/orders/a`, { method: type.includes("patch") ? "PATCH" : "PUT", headers: { "content-type": type }, body: text }));
      if (result.kind !== "operation") assert.fail(`expected an operation, got ${result.response.status}`);
      return result.operation;
    };
    assert.equal((await call("application/json", "{ _id: 'a', // note\n n: 1, }")).meta?.input, "json");
    assert.equal((await call("application/merge-patch+json", "{ n: 1, }")).meta?.input, "json");
    assert.equal((await call(ECSON, "{ _id: 'a', }")).meta?.input, "ecson");
  });

  test("it does not depend on Schema: the engine ignores it where no extension reads it", async () => {
    const server = makeServer(false);
    assert.equal((await mapped(server, "POST", "/orders", { "content-type": "application/json" }, { _id: "a" })).meta?.input, "json");
    assert.equal((await mapped(server, "POST", "/orders", { "content-type": ECSON }, { _id: "a" })).meta?.input, "ecson");
    assert.equal((await mapped(server, "PATCH", "/orders/a", { "content-type": "application/merge-patch+json" }, { a: 1 })).meta?.input, "json");
  });
});

describe("describedby (HTTP_SCHEMA_DESCRIBEDBY, D151)", () => {
  const annotations = { schema: { collection: "customers", version: 3 } };
  const resource: Resource = { _id: "a" };

  test("get adds Link: <ORIGIN/@schema/:collection>; rel=\"describedby\", absolute like the pagination links (D98)", async () => {
    const response = await respond(makeServer(true), new Request(`${ORIGIN}/customers/a`), { ok: true, resources: resource, meta: metaOf({ annotations }) });
    assert.equal(response.headers.get("link"), `<${ORIGIN}/@schema/customers>; rel="describedby"`);
    assert.deepEqual(parseLinks(response.headers.get("link")), { describedby: `${ORIGIN}/@schema/customers` });
  });

  test("list adds it after the pagination links, and the base path is included", async () => {
    const result: OperationResult = { ok: true, resources: [resource], meta: metaOf({ annotations, limit: 1, hasNext: true, matchedCount: 3 }) };
    const response = await respond(makeServer(true), new Request(`${ORIGIN}/api/customers?@limit=1`), result, { basePath: "/api" });
    const link = response.headers.get("link") as string;
    assert.equal(link.endsWith(`, <${ORIGIN}/api/@schema/customers>; rel="describedby"`), true, link);
    assert.deepEqual(Object.keys(parseLinks(link)), ["next", "first", "last", "describedby"]);
    assert.equal(parseLinks(link).describedby, `${ORIGIN}/api/@schema/customers`);
  });

  test("a list without pagination links has only the describedby link", async () => {
    const result: OperationResult = { ok: true, resources: [], meta: metaOf({ annotations }) };
    const response = await respond(makeServer(true), new Request(`${ORIGIN}/customers`), result);
    assert.equal(response.headers.get("link"), `<${ORIGIN}/@schema/customers>; rel="describedby"`);
  });

  test("a Collection name is encoded as a path segment", async () => {
    const result: OperationResult = { ok: true, resources: resource, meta: metaOf({ annotations: { schema: { collection: "São Paulo", version: null } } }) };
    const response = await respond(makeServer(true), new Request(`${ORIGIN}/S%C3%A3o%20Paulo/a`), result);
    assert.equal(response.headers.get("link"), `<${ORIGIN}/@schema/S%C3%A3o%20Paulo>; rel="describedby"`);
  });

  test("no annotation, no link; writes and other shapes of the annotation never add one", async () => {
    const server = makeServer(true);
    const get = await respond(server, new Request(`${ORIGIN}/customers/a`), { ok: true, resources: resource, meta: metaOf() });
    assert.equal(get.headers.get("link"), null);
    const post = await respond(server, new Request(`${ORIGIN}/customers`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), { ok: true, resources: [resource], meta: metaOf({ annotations, ids: ["a"] }) });
    assert.equal(post.headers.get("link"), null);
    for (const bad of [{ schema: null }, { schema: { version: 1 } }, { schema: { collection: 5 } }, { schema: "customers" }]) {
      const response = await respond(server, new Request(`${ORIGIN}/customers/a`), { ok: true, resources: resource, meta: metaOf({ annotations: bad }) });
      assert.equal(response.headers.get("link"), null, JSON.stringify(bad));
    }
  });

  test("an empty list is still a list", async () => {
    const result: OperationResult = { ok: true, resources: [], meta: metaOf({ annotations }) };
    const response = await respond(makeServer(true), new Request(`${ORIGIN}/customers`), result);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "[]");
    assert.equal(response.headers.get("link"), `<${ORIGIN}/@schema/customers>; rel="describedby"`);
  });
});

describe("errors and Warnings of a schema (HTTP_SCHEMA_STATUS, HTTP_SCHEMA_PROBLEM_ERRORS, HTTP_SCHEMA_WARNING_PARAMS, D151)", () => {
  const units = [
    { instanceLocation: "/age", keywordLocation: "/properties/age/type", error: "must be integer" },
    { instanceLocation: "", keywordLocation: "/required", error: "must have required property 'name'" },
  ];

  test("INVALID_INPUT with rule SCHEMA_STRICT is 422; other INVALID_INPUT keep 400", () => {
    const error = (rule?: string): CrudError => new CrudError("INVALID_INPUT", "m", rule === undefined ? {} : { rule });
    assert.equal(errorStatus(error("SCHEMA_STRICT")), 422);
    assert.equal(errorStatus(error("SCHEMA_STRICT"), { adapter: true }), 422);
    for (const rule of [undefined, "SCHEMA_DERIVE_NO_SCHEMA", "SCHEMA_ID_FIELD", "HTTP_PARAM_VALUES", "schema_strict"]) assert.equal(errorStatus(error(rule)), 400, String(rule));
    // Only INVALID_INPUT: the rule alone does not change another code.
    assert.equal(errorStatus(new CrudError("CONFLICT", "m", { rule: "SCHEMA_STRICT" })), 409);
  });

  test("the response is 422 Problem Details with the output units in errors, and no rule", async () => {
    const server = makeServer(true);
    const error = new CrudError("INVALID_INPUT", "the Resource does not conform to the schema of customers", { rule: "SCHEMA_STRICT", data: { errors: units } });
    const request = new Request(`${ORIGIN}/customers`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ age: "x" }) });
    const response = await respond(server, request, { ok: false, error, meta: metaOf() });
    assert.equal(response.status, 422);
    assert.equal(response.headers.get("content-type"), "application/problem+json");
    const problem = (await response.json()) as Record<string, unknown>;
    assert.equal(problem.code, "INVALID_INPUT");
    assert.equal(problem.status, 422);
    assert.deepEqual(problem.errors, units);
    assert.equal(Object.hasOwn(problem, "rule"), false);
  });

  test("another INVALID_INPUT of a schema write is 400", async () => {
    const server = makeServer(true);
    const error = new CrudError("INVALID_INPUT", "a schema Field and derive", { rule: "SCHEMA_DERIVE_NO_SCHEMA" });
    const request = new Request(`${ORIGIN}/@schema?@derive=true`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal((await respond(server, request, { ok: false, error, meta: metaOf() })).status, 400);
  });

  test("a SCHEMA_VIOLATION Warning is one item of Warning with the parameters instance and keyword", async () => {
    const server = makeServer(true);
    const warnings: Warning[] = [
      { code: "SCHEMA_VIOLATION", message: "must be integer", instance: "/age", keyword: "/properties/age/type", id: "a" },
      { code: "SCHEMA_VIOLATION", message: "must have required property 'name'", instance: "", keyword: "/required", id: "a" },
    ];
    const request = new Request(`${ORIGIN}/customers`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ _id: "a", age: "x" }) });
    const response = await respond(server, request, { ok: true, resources: [{ _id: "a" }], meta: metaOf({ warnings, ids: ["a"] }) });
    assert.equal(response.status, 201);
    const field = response.headers.get("warning") as string;
    assert.equal(field.startsWith('"SCHEMA_VIOLATION";message="must be integer";instance="/age";keyword="/properties/age/type"'), true, field);
    const decoded = decodeWarnings([field]);
    assert.equal(decoded.length, 2);
    assert.deepEqual(decoded.map((w) => [w.code, w.instance, w.keyword, w.id]), [
      ["SCHEMA_VIOLATION", "/age", "/properties/age/type", "a"],
      ["SCHEMA_VIOLATION", "", "/required", "a"],
    ]);
  });

  test("httpWarnings leaves the members of a violation as they are", () => {
    const server = makeServer(true);
    const warning: Warning = { code: "SCHEMA_VIOLATION", message: "m", instance: "/age", keyword: "/properties/age/type" };
    assert.deepEqual(httpWarnings(server, [warning]), [warning]);
  });

  test("under the strict preference the failing violations travel in warnings of a 422 STRICT_WARNINGS", async () => {
    const server = makeServer(true);
    const violation: Warning = { code: "SCHEMA_VIOLATION", message: "must be integer", instance: "/age", keyword: "/properties/age/type" };
    const error = new CrudError("STRICT_WARNINGS", "the operation produced Warnings", { data: { warnings: [violation] } });
    const request = new Request(`${ORIGIN}/customers`, { method: "POST", headers: { "content-type": "application/json", prefer: "handling=strict" }, body: "{}" });
    const response = await respond(server, request, { ok: false, error, meta: metaOf() });
    assert.equal(response.status, 422);
    assert.deepEqual(((await response.json()) as { warnings: Warning[] }).warnings, [violation]);
  });
});

describe("client: derive (HTTP_SCHEMA_DERIVE, D151)", () => {
  function recorder(): { client: ReturnType<typeof createHttpClient>; sent: { method: string; url: URL; body: string }[] } {
    const sent: { method: string; url: URL; body: string }[] = [];
    const client = createHttpClient({
      baseUrl: ORIGIN,
      correlationId: () => CORRELATION,
      fetch: async (request) => {
        sent.push({ method: request.method, url: new URL(request.url), body: await request.text() });
        return new Response(JSON.stringify([{ _id: "customers" }]), { status: 201, headers: { "content-type": "application/json" } });
      },
      accept: "json",
    });
    return { client, sent };
  }

  test("create, replaceById and replaceByQuery send @derive=true", async () => {
    const { client, sent } = recorder();
    await client.create("@schema", { _id: "customers", validation: "strict" }, { derive: true });
    await client.replaceById("@schema", "customers", { _id: "customers" }, { derive: true });
    await client.replaceByQuery("@schema", { q: "{}" }, { validation: "strict" }, { derive: true });
    assert.deepEqual(
      sent.map((s) => [s.method, s.url.pathname, s.url.search]),
      [
        ["POST", "/@schema", "?%40derive=true"],
        ["PUT", "/@schema/customers", "?%40derive=true"],
        ["PUT", "/@schema", "?%40q=%7B%7D&%40derive=true"],
      ],
    );
    assert.deepEqual(JSON.parse(sent[0]?.body as string), { _id: "customers", validation: "strict" });
  });

  test("derive false is sent as @derive=false and no option sends nothing", async () => {
    const { client, sent } = recorder();
    await client.create("@schema", { _id: "customers" }, { derive: false });
    await client.create("@schema", { _id: "customers" });
    assert.equal(sent[0]?.url.search, "?%40derive=false");
    assert.equal(sent[1]?.url.search, "");
  });
});
