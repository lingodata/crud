// Routing (HTTP section 2): request method and path to the operation and its Route, or to a protocol failure.
// Pure: no server, no headers, no body (request.ts reads those).

import { CrudError, isSlug } from "@crud-api/core";
import type { OperationName } from "@crud-api/core";

/** Where an operation applies: the Collection (`orders`, or `orders/@views` for a reserved segment) and the Resource ID. */
export interface Route {
  collection: string;
  /** The decoded `:id` segment (HTTP_PATH_ID_ENCODING). */
  id?: string;
  /** True for `POST /:collection/:id/clone` (HTTP_CLONE). */
  clone?: boolean;
  /**
   * The View `listByView` runs, for `GET`, `HEAD` and `QUERY` on `/:collection/:view` when the View exists
   * (HTTP_PATH_VIEW_PRECEDENCE, D163); `id` is then absent. Set by request.ts after its lookup, never by `routeOf`.
   */
  view?: string;
}

export interface RouteMatch {
  ok: true;
  operation: OperationName;
  route: Route;
}

/** A path that names no endpoint (404), a method the endpoint does not have (405, with `allow`), or a bad escape (400). */
export interface RouteFailure {
  ok: false;
  status: number;
  error: CrudError;
  /** The endpoint's methods, for the `Allow` header field of a 405 (HTTP_ERROR_STATUS). */
  allow?: string[];
}

export interface RouteOptions {
  /** Path prefix of the API, without trailing slash; default `""`. */
  basePath?: string;
  /** Route `QUERY /:collection` to `list` (HTTP_QUERY_METHOD); default true. */
  queryMethod?: boolean;
  /** Route `/:collection/@schema` to `@schema` (HTTP_SCHEMA_ALIAS, D151); set when the Server supports the Schema extension. Default false. */
  schema?: boolean;
}

// HTTP_ENDPOINTS: the Base rows of the table of section 2, in the order `Allow` lists them.
const COLLECTION_METHODS: readonly (readonly [string, OperationName])[] = [
  ["GET", "list"],
  ["QUERY", "list"],
  ["POST", "create"],
  ["PATCH", "patchByQuery"],
  ["PUT", "replaceByQuery"],
  ["DELETE", "deleteByQuery"],
];
const RESOURCE_METHODS: readonly (readonly [string, OperationName])[] = [
  ["GET", "get"],
  ["PATCH", "patchById"],
  ["PUT", "replaceById"],
  ["DELETE", "deleteById"],
];
const CLONE_METHODS: readonly (readonly [string, OperationName])[] = [["POST", "clone"]];
// HTTP_SCHEMA_ALIAS: `/:collection/@schema` is `/@schema/:collection` for these methods only (no collection-level ones).
const SCHEMA_ALIAS_METHODS: readonly (readonly [string, OperationName])[] = [
  ["GET", "get"],
  ["PATCH", "patchById"],
  ["PUT", "replaceById"],
  ["DELETE", "deleteById"],
];
const SCHEMA_COLLECTION = "@schema";

function notFound(): RouteFailure {
  const error = new CrudError("NOT_FOUND", "no endpoint at this path", { target: "resource", rule: "HTTP_ENDPOINTS" });
  return { ok: false, status: 404, error };
}

function noCollection(): RouteFailure {
  const error = new CrudError("NOT_FOUND", "no Collection at this path", { target: "collection", rule: "HTTP_PATH_RESERVED" });
  return { ok: false, status: 404, error };
}

function decode(segment: string, rule: string, what: string): string | RouteFailure {
  try {
    return decodeURIComponent(segment);
  } catch {
    const error = new CrudError("INVALID_INPUT", `the ${what} segment "${segment}" is not correctly percent-encoded`, { rule });
    return { ok: false, status: 400, error };
  }
}

/**
 * Routes `method` on `pathname` (the URL path as sent, still percent-encoded). The path is split on `/` before any
 * decoding, so `%2F` never splits a segment (HTTP_PATH_ID_ENCODING); `:id` is then decoded with `decodeURIComponent`
 * as a whole, composite IDs included: an escape that is malformed or not UTF-8 is 400 here, and the decoded ID is
 * validated by the engine (ID_INVALID: `%00` is INVALID_INPUT; `S%C3%A3o%20Paulo` is the Resource ID `São Paulo`). A literal `@` segment right after the Collection is reserved (HTTP_PATH_RESERVED)
 * and joins it, so `/orders/@views/x` is Resource `x` of the Collection `orders/@views`: the engine answers NOT_FOUND
 * or UNSUPPORTED for it (D62). Methods are compared case-sensitively (RFC 9110 section 9.1); `HEAD` routes as `GET`.
 * With `options.schema`, `/:collection/@schema` (one literal `@schema` segment right after a Slug, nothing after it)
 * routes as `/@schema/:collection`: `GET`, `HEAD`, `PATCH`, `PUT` and `DELETE` to the operations of the Resource
 * `:collection` of `@schema`, any other method 405 with `Allow` (HTTP_SCHEMA_ALIAS, D151).
 */
export function routeOf(method: string, pathname: string, options: RouteOptions = {}): RouteMatch | RouteFailure {
  const basePath = (options.basePath ?? "").replace(/\/+$/, "");
  if (pathname !== basePath && !pathname.startsWith(`${basePath}/`)) return notFound();
  const rest = pathname.slice(basePath.length);
  if (!rest.startsWith("/")) return notFound();
  const segments = rest.slice(1).split("/");
  // An empty segment (`/orders/`, `//orders`) names no endpoint (D94).
  if (segments.some((segment) => segment === "")) return notFound();

  const first = segments[0] as string;
  const head = decode(first, "HTTP_ENDPOINTS", "Collection");
  if (typeof head !== "string") return head;
  // HTTP_PATH_RESERVED: a decoded `/`, or a leading `@` that was not literal, would be a second spelling of a reserved
  // route (`/orders%2F%40views` for `/orders/@views`), so it names no endpoint (D94).
  if (head.includes("/") || (head.startsWith("@") && !first.startsWith("@"))) return noCollection();
  let collection = head;
  let index = 1;
  // HTTP_PATH_RESERVED: only a literal `@` is reserved; `%40` is data, a Resource ID (RFC 3986 section 2.2, D94).
  while (index < segments.length && (segments[index] as string).startsWith("@")) {
    const reserved = decode(segments[index] as string, "HTTP_ENDPOINTS", "reserved");
    if (typeof reserved !== "string") return reserved;
    if (reserved.includes("/")) return noCollection();
    collection = `${collection}/${reserved}`;
    index += 1;
  }
  const tail = segments.slice(index);

  // HTTP_SCHEMA_ALIAS: the Slug is the Resource ID of `@schema`. A Slug never starts with `@`, so `/@schema/@schema` and
  // other reserved prefixes keep their routing; so does `/:collection/@schema/:id`, a Resource of that reserved Collection.
  const alias = options.schema === true && tail.length === 0 && index === 2 && collection === `${head}/${SCHEMA_COLLECTION}` && !head.startsWith("@");

  let table: readonly (readonly [string, OperationName])[];
  if (alias) table = SCHEMA_ALIAS_METHODS;
  else if (tail.length === 0) table = COLLECTION_METHODS.filter(([m]) => m !== "QUERY" || options.queryMethod !== false);
  else if (tail.length === 1) table = RESOURCE_METHODS;
  // `%63lone` is `clone`: percent-encoded unreserved characters are equivalent to them (RFC 3986 section 6.2.2.2).
  else if (tail.length === 2 && decode(tail[1] as string, "HTTP_ENDPOINTS", "clone") === "clone") table = CLONE_METHODS;
  else return notFound();

  // HTTP_HEAD: HEAD is GET without content (RFC 9110 section 9.3.2); the fetch handler drops the body.
  const entry = table.find(([m]) => m === (method === "HEAD" ? "GET" : method));
  if (entry === undefined) {
    const error = new CrudError("UNSUPPORTED", `the method ${method} is not supported on this endpoint`, { rule: "HTTP_ERROR_STATUS" });
    return { ok: false, status: 405, error, allow: table.flatMap(([m]) => (m === "GET" ? ["GET", "HEAD"] : [m])) };
  }

  if (alias) return { ok: true, operation: entry[1], route: { collection: SCHEMA_COLLECTION, id: head } };
  const route: Route = { collection };
  if (tail.length > 0) {
    const id = decode(tail[0] as string, "HTTP_PATH_ID_ENCODING", "Resource ID");
    if (typeof id !== "string") return id;
    route.id = id;
  }
  if (tail.length === 2) route.clone = true;
  return { ok: true, operation: entry[1], route };
}

/** The Collection and segment of a path a View name may take (HTTP_PATH_VIEW_PRECEDENCE). */
export interface ViewCandidate {
  collection: string;
  view: string;
}

/**
 * HTTP_PATH_VIEW_PRECEDENCE (D163): the `/:collection/:segment` of a `GET`, `HEAD` or `QUERY` that names a View when one
 * of that name exists, before any lookup: the Collection a Slug (no reserved segment), the segment without a literal
 * `@` and, decoded, a Slug, since a View name always is one (Views VIEW_SLUG), so `%40home` stays a Resource ID without
 * asking. `QUERY` qualifies only where `routeOf` answers 405 for a Resource endpoint and the method is on
 * (`queryMethod`, HTTP_QUERY_METHOD). Undefined for any other request, which keeps the routing of `routeOf`.
 */
export function viewCandidate(method: string, pathname: string, options: RouteOptions = {}): ViewCandidate | undefined {
  if (method !== "GET" && method !== "HEAD" && (method !== "QUERY" || options.queryMethod === false)) return undefined;
  const routed = routeOf(method === "QUERY" ? "GET" : method, pathname, options);
  if (!routed.ok || routed.operation !== "get") return undefined;
  const { collection, id, clone } = routed.route;
  if (id === undefined || clone === true || !isSlug(collection) || !isSlug(id)) return undefined;
  return { collection, view: id };
}

/** The literal segment of the operation URLs, right after the base path (HTTP_ASYNC_OPERATIONS_PATH). */
const OPERATIONS_SEGMENT = "@operations";

/**
 * HTTP_ASYNC_OPERATIONS_PATH (D172): the routing of `/@operations/:id`, for a Server with the Async extension. Undefined
 * when the path does not start with the literal `@operations` segment after the base path (`routeOf` routes it). One
 * segment after it is the Operation ID (decoded; a malformed escape is kept as written, an ID no state has), for `GET`
 * and `HEAD` only (405 with `Allow: GET, HEAD` otherwise); `/@operations` alone, an empty ID or more segments name no
 * endpoint (404).
 */
export function operationRouteOf(method: string, pathname: string, options: RouteOptions = {}): { ok: true; id: string } | RouteFailure | undefined {
  const basePath = (options.basePath ?? "").replace(/\/+$/, "");
  if (!pathname.startsWith(`${basePath}/${OPERATIONS_SEGMENT}`)) return undefined;
  const segments = pathname.slice(basePath.length + 1).split("/");
  if (segments[0] !== OPERATIONS_SEGMENT) return undefined;
  if (segments.length !== 2 || segments[1] === "") {
    const error = new CrudError("NOT_FOUND", "no endpoint at this path", { target: "resource", rule: "HTTP_ASYNC_OPERATIONS_PATH" });
    return { ok: false, status: 404, error };
  }
  if (method !== "GET" && method !== "HEAD") {
    const error = new CrudError("UNSUPPORTED", `the method ${method} is not supported on this endpoint`, { rule: "HTTP_ERROR_STATUS" });
    return { ok: false, status: 405, error, allow: ["GET", "HEAD"] };
  }
  const raw = segments[1] as string;
  try {
    return { ok: true, id: decodeURIComponent(raw) };
  } catch {
    return { ok: true, id: raw };
  }
}
