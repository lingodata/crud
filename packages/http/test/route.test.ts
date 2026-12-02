import { CrudError } from "@crud-api/core";
import { routeOf } from "../src/route.ts";
import type { RouteFailure, RouteMatch } from "../src/route.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

function match(method: string, path: string, options: { basePath?: string; queryMethod?: boolean } = {}): RouteMatch {
  const result = routeOf(method, path, options);
  if (!result.ok) assert.fail(`${method} ${path}: ${result.error.code} ${result.error.message}`);
  return result;
}

function failure(method: string, path: string, options: { basePath?: string; queryMethod?: boolean } = {}): RouteFailure {
  const result = routeOf(method, path, options);
  if (result.ok) assert.fail(`${method} ${path} routed to ${result.operation}`);
  assert.ok(result.error instanceof CrudError);
  return result;
}

describe("routeOf: endpoints (HTTP_ENDPOINTS)", () => {
  test("/:collection maps every method of the table", () => {
    const expected: Record<string, string> = {
      GET: "list",
      QUERY: "list",
      POST: "create",
      PATCH: "patchByQuery",
      PUT: "replaceByQuery",
      DELETE: "deleteByQuery",
    };
    for (const [method, operation] of Object.entries(expected)) {
      const result = match(method, "/orders");
      assert.equal(result.operation, operation, method);
      assert.deepEqual(result.route, { collection: "orders" });
    }
  });

  test("/:collection/:id maps GET, PATCH, PUT and DELETE", () => {
    const expected: Record<string, string> = { GET: "get", PATCH: "patchById", PUT: "replaceById", DELETE: "deleteById" };
    for (const [method, operation] of Object.entries(expected)) {
      const result = match(method, "/orders/abc");
      assert.equal(result.operation, operation, method);
      assert.deepEqual(result.route, { collection: "orders", id: "abc" });
    }
  });

  test("/:collection/:id/clone maps POST to clone", () => {
    const result = match("POST", "/orders/abc/clone");
    assert.equal(result.operation, "clone");
    assert.deepEqual(result.route, { collection: "orders", id: "abc", clone: true });
    assert.equal(match("POST", "/orders/abc/%63lone").operation, "clone");
  });

  test("other shapes are 404 NOT_FOUND, target resource", () => {
    for (const path of ["/", "", "/orders/abc/copy", "/orders/abc/%ZZ", "/orders/abc/clone/x", "/orders//x", "/orders/", "//orders", "/orders/abc/"]) {
      const result = failure("GET", path);
      assert.equal(result.status, 404, path);
      assert.equal(result.error.code, "NOT_FOUND", path);
      assert.equal(result.error.target, "resource", path);
      assert.equal(result.error.rule, "HTTP_ENDPOINTS", path);
    }
  });
});

describe("routeOf: methods (HTTP_ERROR_STATUS)", () => {
  test("a method outside the endpoint's list is 405 UNSUPPORTED with Allow", () => {
    const collection = failure("OPTIONS", "/orders");
    assert.equal(collection.status, 405);
    assert.equal(collection.error.code, "UNSUPPORTED");
    assert.equal(collection.error.rule, "HTTP_ERROR_STATUS");
    assert.deepEqual(collection.allow, ["GET", "HEAD", "QUERY", "POST", "PATCH", "PUT", "DELETE"]);

    const resource = failure("POST", "/orders/abc");
    assert.equal(resource.status, 405);
    assert.deepEqual(resource.allow, ["GET", "HEAD", "PATCH", "PUT", "DELETE"]);

    const clone = failure("GET", "/orders/abc/clone");
    assert.equal(clone.status, 405);
    assert.deepEqual(clone.allow, ["POST"]);
  });

  test("QUERY on /:collection/:id is 405 (controller decision 2)", () => {
    const result = failure("QUERY", "/orders/abc");
    assert.equal(result.status, 405);
    assert.deepEqual(result.allow, ["GET", "HEAD", "PATCH", "PUT", "DELETE"]);
  });

  test("QUERY is not routed without queryMethod, and Allow leaves it out", () => {
    const result = failure("QUERY", "/orders", { queryMethod: false });
    assert.equal(result.status, 405);
    assert.deepEqual(result.allow, ["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"]);
  });

  test("methods are case-sensitive (RFC 9110 section 9.1)", () => {
    assert.equal(failure("patch", "/orders/abc").status, 405);
    assert.equal(failure("Get", "/orders").status, 405);
  });

  test("HEAD routes as GET (HTTP_HEAD)", () => {
    assert.equal(match("HEAD", "/orders").operation, "list");
    assert.equal(match("HEAD", "/orders/abc").operation, "get");
    assert.equal(failure("HEAD", "/orders/abc/clone").status, 405);
  });

  test("a 404 shape wins over the method", () => {
    assert.equal(failure("OPTIONS", "/orders/abc/x").status, 404);
  });
});

describe("routeOf: basePath", () => {
  test("strips basePath", () => {
    assert.deepEqual(match("GET", "/api/orders", { basePath: "/api" }).route, { collection: "orders" });
    assert.deepEqual(match("GET", "/api/v1/orders/a", { basePath: "/api/v1/" }).route, { collection: "orders", id: "a" });
  });

  test("a path outside basePath is 404", () => {
    for (const path of ["/orders", "/apiorders", "/ap/orders", "/API/orders", "/api"]) {
      const result = failure("GET", path, { basePath: "/api" });
      assert.equal(result.status, 404, path);
      assert.equal(result.error.code, "NOT_FOUND", path);
      assert.equal(result.error.target, "resource", path);
    }
  });
});

describe("routeOf: percent-encoding (HTTP_PATH_ID_ENCODING)", () => {
  test(":id is decoded as a whole: composite IDs and %2F", () => {
    assert.equal(match("GET", "/orders/store%3D12%26number%3D345").route.id, "store=12&number=345");
    assert.equal(match("GET", "/files/a%2Fb").route.id, "a/b");
    assert.equal(match("POST", "/files/a%2Fb/clone").route.id, "a/b");
    assert.equal(match("GET", "/orders/a+b%20c").route.id, "a+b c");
    assert.equal(match("GET", "/orders/caf%C3%A9").route.id, "café");
    assert.equal(match("GET", "/cities/S%C3%A3o%20Paulo").route.id, "São Paulo"); // ID_STRING
    assert.equal(match("GET", "/items/a%3D1%26b%3D2").route.id, "a=1&b=2"); // the key decides it is simple (ID_COMP_KEY_TEXT)
    assert.equal(match("GET", "/items/a%00b").route.id, "a\u0000b"); // decoded here, refused by the engine (ID_INVALID)
  });

  test("segments are split before decoding: %2F never splits", () => {
    const result = match("GET", "/orders/a%2Fclone");
    assert.equal(result.operation, "get");
    assert.equal(result.route.id, "a/clone");
    assert.equal(result.route.clone, undefined);
  });

  test("a malformed escape in :id is 400 INVALID_INPUT, rule HTTP_PATH_ID_ENCODING", () => {
    for (const path of ["/orders/%ZZ", "/orders/%", "/orders/a%2", "/orders/%C3", "/orders/%FF", "/orders/%ED%A0%80", "/orders/%ZZ/clone"]) {
      const method = path.endsWith("/clone") ? "POST" : "GET";
      const result = failure(method, path);
      assert.equal(result.status, 400, path);
      assert.equal(result.error.code, "INVALID_INPUT", path);
      assert.equal(result.error.rule, "HTTP_PATH_ID_ENCODING", path);
    }
  });

  test("the Collection segment is decoded; a malformed escape there is 400 (D94)", () => {
    assert.equal(match("GET", "/ord%65rs").route.collection, "orders");
    const result = failure("GET", "/ord%ZZ");
    assert.equal(result.status, 400);
    assert.equal(result.error.code, "INVALID_INPUT");
    assert.equal(result.error.rule, "HTTP_ENDPOINTS");
  });
});

describe("routeOf: reserved segments (HTTP_PATH_RESERVED)", () => {
  test("/:collection/@name is a Collection of its own, the rest routed as above", () => {
    assert.deepEqual(match("GET", "/orders/@views").route, { collection: "orders/@views" });
    assert.equal(match("POST", "/orders/@views").operation, "create");
    const byId = match("GET", "/orders/@views/by-month");
    assert.equal(byId.operation, "get");
    assert.deepEqual(byId.route, { collection: "orders/@views", id: "by-month" });
    assert.deepEqual(match("POST", "/orders/@views/by-month/clone").route, { collection: "orders/@views", id: "by-month", clone: true });
    assert.equal(failure("POST", "/orders/@views/x").status, 405);
    assert.equal(failure("GET", "/orders/@views/x/y").status, 404);
  });

  test("only a literal @ is reserved: %40 is data, a Resource ID (RFC 3986 section 2.2, D94)", () => {
    const result = match("GET", "/orders/%40views");
    assert.equal(result.operation, "get");
    assert.deepEqual(result.route, { collection: "orders", id: "@views" });
    assert.deepEqual(match("POST", "/pages/%40home/clone").route, { collection: "pages", id: "@home", clone: true });
  });

  test("no second spelling of a reserved route: a decoded / or a non-literal leading @ in a Collection segment is 404 (D94)", () => {
    for (const path of ["/orders%2F%40views", "/orders%2F@views", "/%40schema/customers", "/orders/@views%2Fx", "/orders%2Fx/a"]) {
      const result = failure("GET", path);
      assert.equal(result.status, 404, path);
      assert.equal(result.error.code, "NOT_FOUND", path);
      assert.equal(result.error.target, "collection", path);
      assert.equal(result.error.rule, "HTTP_PATH_RESERVED", path);
    }
    // A literal @ that decodes the rest stays reserved; %40 in :id stays data.
    assert.deepEqual(match("GET", "/orders/@vi%65ws").route, { collection: "orders/@views" });
    assert.deepEqual(match("GET", "/orders/a%2Fb").route, { collection: "orders", id: "a/b" });
  });

  test("a top-level @ segment stays a Collection the engine answers for (D62)", () => {
    assert.deepEqual(match("GET", "/@schema/customers").route, { collection: "@schema", id: "customers" });
  });
});
