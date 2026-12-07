// D172: the pieces of the HTTP mapping of the Asynchronous operations extension (HTTP section 6) that the request and
// response halves share: reading the Client's declaration, the JSON a state keeps to render its response again
// (`meta.asyncContext`), and the pending body. Internal module, not exported by the package.

import type { CrudServer, OperationName, OperationRequest, OperationState } from "@crud-api/core";
import { expects202Accepted, parsePrefer } from "./headers.ts";
import type { HttpOptions, HttpRequestMapping } from "./request.ts";
import type { Route } from "./route.ts";

type Mapped = Extract<HttpRequestMapping, { kind: "operation" }>;
type Meta = NonNullable<OperationRequest["meta"]>;
type Params = NonNullable<OperationRequest["params"]>;

/** The path segment of the operation URLs, after the base path (HTTP_ASYNC_OPERATIONS_PATH). */
const OPERATIONS_SEGMENT = "@operations";

/** D172: everything below applies only when the Server supports the Async extension; otherwise nothing changes (D100). */
export function supportsAsync(server: CrudServer): boolean {
  return server.operations !== null && server.description.extensions.includes("async");
}

/**
 * The Client's declaration (D172 item 1, S96): `Prefer: respond-async; async=require` or `Expect: 202-accepted` is
 * `require` (HTTP_ASYNC_EXPECT, ASYNC_CLIENT_REQUIRE) and wins over `Prefer: respond-async` alone, which is `prefer`
 * (HTTP_ASYNC_PREFER, ASYNC_CLIENT_PREFER; `parsePrefer` leaves it in `unknown`). `respondAsync` says whether `Prefer`
 * held `respond-async`, for `Preference-Applied` on the `202` (RFC 7240 section 4.1); `expect` whether `Expect` held
 * `202-accepted`, which alone makes a failed negotiation `417` (HTTP_ASYNC_417).
 */
export function asyncDeclarationOf(headers: Headers): { declared?: "prefer" | "require"; respondAsync: boolean; expect: boolean } {
  const prefer = parsePrefer(headers.get("prefer"));
  const respondAsync = prefer.unknown.includes("respond-async");
  const expect = expects202Accepted(headers.get("expect"));
  if (expect || prefer.requireAsync === true) return { declared: "require", respondAsync, expect };
  return respondAsync ? { declared: "prefer", respondAsync, expect } : { respondAsync, expect };
}

/**
 * The JSON a state keeps (`meta.asyncContext`, D172 item 2) so `toResponse` renders the completed operation exactly as
 * the synchronous response: the request URL (origin, pagination links), its Route (Location, Accept-Query) and the
 * parts of the operation `toResponse` reads (`params`, `returnPreference`, `strict`, whether `create` had a list),
 * plus the Correlation ID and `CRUD-Require` the request sent (the `425`). No body, no Search Query model, no
 * function: values that are JSON only, so any system storage keeps them.
 */
export interface HttpAsyncContext {
  readonly protocol: "http";
  readonly method: string;
  readonly url: string;
  readonly route: Route;
  readonly ifNoneMatch?: "*" | readonly string[];
  readonly operation: {
    readonly operation: OperationName;
    readonly collection: string;
    readonly id?: string;
    readonly view?: string;
    /** `create` of a list (`toResponse` sends `Location` only for one Resource, HTTP_LOCATION). */
    readonly list?: true;
    readonly params?: Params;
    readonly meta?: Pick<Meta, "returnPreference" | "strict" | "correlationId" | "require">;
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A copy of `value` without `undefined` members, so the context is JSON (D172). */
function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/** D172 item 2: the `meta.asyncContext` of a mapped request. */
export function asyncContextOf(method: string, mapped: Mapped): HttpAsyncContext {
  const op = mapped.operation;
  const meta = op.meta === undefined ? {} : compact({ returnPreference: op.meta.returnPreference, strict: op.meta.strict, correlationId: op.meta.correlationId, require: op.meta.require });
  const operation = compact({
    operation: op.operation,
    collection: op.collection,
    id: op.id,
    view: op.view,
    list: op.operation === "create" && Array.isArray(op.resources) ? (true as const) : undefined,
    params: op.params === undefined ? undefined : (JSON.parse(JSON.stringify(op.params)) as Params),
    meta: Object.keys(meta).length > 0 ? meta : undefined,
  });
  return compact({ protocol: "http" as const, method, url: mapped.url.href, route: compact({ ...mapped.route }), ifNoneMatch: mapped.ifNoneMatch, operation });
}

/**
 * The mapping a stored context describes (D172 item 5), for `toResponse`; undefined when `context` is not an HTTP
 * context (a state accepted through another Protocol, or a malformed document).
 */
export function mappingOf(context: unknown): Mapped | undefined {
  if (!isRecord(context) || context.protocol !== "http" || typeof context.url !== "string" || !isRecord(context.route) || !isRecord(context.operation)) return undefined;
  const { operation, route } = context;
  if (typeof operation.operation !== "string" || typeof operation.collection !== "string" || typeof route.collection !== "string") return undefined;
  let url: URL;
  try {
    url = new URL(context.url);
  } catch {
    return undefined;
  }
  const request: OperationRequest = { operation: operation.operation as OperationName, collection: operation.collection };
  if (typeof operation.id === "string") request.id = operation.id;
  if (typeof operation.view === "string") request.view = operation.view;
  if (operation.list === true) request.resources = [];
  if (isRecord(operation.params)) request.params = operation.params as Params;
  if (isRecord(operation.meta)) request.meta = operation.meta as Meta;
  const mapped: Mapped = { kind: "operation", operation: request, route: route as unknown as Route, url };
  const ifNoneMatch = context.ifNoneMatch;
  if (ifNoneMatch === "*" || (Array.isArray(ifNoneMatch) && ifNoneMatch.every((tag) => typeof tag === "string"))) mapped.ifNoneMatch = ifNoneMatch as "*" | string[];
  return mapped;
}

/** The URL of an operation state (HTTP_ASYNC_OPERATIONS_PATH): absolute, on the request's origin, under the base path. */
export function operationUrl(url: URL, id: string, options: HttpOptions): string {
  return `${url.origin}${(options.basePath ?? "").replace(/\/+$/, "")}/${OPERATIONS_SEGMENT}/${encodeURIComponent(id)}`;
}

/**
 * The body of a pending state (D172 item 4; HTTP_ASYNC_POLL_425, HTTP_ASYNC_EXPIRES, ASYNC_POLL_PENDING,
 * ASYNC_PROGRESS): `status`, the progress when known and `expiresAt` in ISO 8601 with ms, UTC. Also the body of the `202`.
 */
export function pendingBody(state: OperationState): string {
  const body: { status: "pending"; progress?: { done: number; total?: number }; expiresAt?: string } = { status: "pending" };
  if (state.progress !== undefined) body.progress = state.progress.total === undefined ? { done: state.progress.done } : { done: state.progress.done, total: state.progress.total };
  if (state.expiresAt !== undefined) body.expiresAt = new Date(state.expiresAt).toISOString();
  return JSON.stringify(body);
}
