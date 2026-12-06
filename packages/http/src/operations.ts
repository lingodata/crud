// D172 items 3 to 5: the operation URL `/@operations/:id` of a Server with the Async extension (HTTP section 6.3):
// `425 Too Early` while the operation is pending, the replay of the synchronous response once it completed, `Expires`
// on both. Internal module, not exported by the package.

import { CrudError, negotiateSpecs } from "@crud-api/core";
import type { CrudServer, OperationLookupMeta, OperationRequest, OperationState } from "@crud-api/core";
import { mappingOf, pendingBody } from "./async.ts";
import { correlationIdOf, encodeSpecs, formatHttpDate } from "./headers.ts";
import { problemResponse } from "./problem.ts";
import type { HttpOptions, HttpRequestMapping } from "./request.ts";
import { toResponse } from "./response.ts";
import { errorStatus } from "./status.ts";

type Mapped = Extract<HttpRequestMapping, { kind: "operation" }>;
type Meta = NonNullable<OperationRequest["meta"]>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The `CRUD-Require` and the Correlation ID the original request sent, from its stored context (D172 item 2). */
function originalMeta(state: OperationState): { require?: Record<string, string>; correlationId?: string } {
  const context = state.context;
  const meta = isRecord(context) && isRecord(context.operation) && isRecord(context.operation.meta) ? context.operation.meta : {};
  const out: { require?: Record<string, string>; correlationId?: string } = {};
  if (isRecord(meta.require) && Object.values(meta.require).every((v) => typeof v === "string")) out.require = meta.require as Record<string, string>;
  if (typeof meta.correlationId === "string") out.correlationId = meta.correlationId;
  return out;
}

/** HTTP_CRUD_SPECS: the versions the Server answers with, for `required` when they negotiate, else with no requirement. */
function specsOf(server: CrudServer, required?: Record<string, string>): string {
  try {
    return encodeSpecs(negotiateSpecs(server.description.specs, required));
  } catch {
    return encodeSpecs(negotiateSpecs(server.description.specs));
  }
}

/** A failed lookup or routing: Problem Details with `CRUD-Specs` and the request's Correlation ID (HTTP_ERROR_STATUS). */
export function lookupFailure(server: CrudServer, request: Request, error: CrudError, status: number, extra: Record<string, string> = {}): Response {
  const headers: Record<string, string> = { ...extra, "CRUD-Specs": specsOf(server) };
  const correlationId = correlationIdOf(request.headers);
  if (correlationId !== undefined) headers["Correlation-ID"] = correlationId; // HTTP_CORRELATION_ID
  return problemResponse(error, status, headers);
}

/**
 * D172 item 4: the `425 Too Early` of a pending state (HTTP_ASYNC_POLL_425, HTTP_ASYNC_EXPIRES): `Retry-After` from the
 * polling interval (whole seconds, rounded up, at least 1), `Expires`, `Cache-Control: no-cache` (the state changes
 * before it expires), `CRUD-Specs` as the `202` had them, the poll's Correlation ID or else the original request's,
 * and the pending body.
 */
function pendingResponse(server: CrudServer, request: Request, state: OperationState): Response {
  const original = originalMeta(state);
  const headers = new Headers();
  headers.set("CRUD-Specs", specsOf(server, original.require));
  const correlationId = correlationIdOf(request.headers) ?? original.correlationId;
  if (correlationId !== undefined) headers.set("Correlation-ID", correlationId);
  if (state.pollInterval !== undefined) headers.set("Retry-After", String(Math.max(1, Math.ceil(state.pollInterval / 1000))));
  if (state.expiresAt !== undefined) headers.set("Expires", formatHttpDate(state.expiresAt));
  headers.set("Cache-Control", "no-cache");
  headers.set("Content-Type", "application/json");
  return new Response(pendingBody(state), { status: 425, headers });
}

/**
 * The mapping of a state accepted through another Protocol, whose context `toResponse` cannot read: the operation and
 * Collection of the state, on `url` (the status, counts, body and `Location` of the written Resource stay right; the
 * pagination links then point at `url`).
 */
function fallbackMapping(state: OperationState, url: URL): Mapped {
  return { kind: "operation", operation: { operation: state.operation, collection: state.collection }, route: { collection: state.collection }, url };
}

/**
 * D172 item 5: the response the operation URL gives for a completed state (HTTP_ASYNC_POLL_DONE, ASYNC_POLL_SUCCESS,
 * ASYNC_POLL_FAILURE): `toResponse` over the mapping rebuilt from the stored context and the stored result, so the
 * status, header fields and body are the synchronous response's (its Correlation ID the original request's), plus
 * `Expires` (HTTP_ASYNC_EXPIRES). `url` serves only a state without an HTTP context. Also what a callback carries (D173).
 */
export function completedResponse(server: CrudServer, state: OperationState, options: HttpOptions, url: URL): Response {
  if (state.status === "pending" || state.result === undefined) throw new Error(`the operation ${state.id} has not completed`);
  const replayed = toResponse(server, mappingOf(state.context) ?? fallbackMapping(state, url), state.result, options);
  const headers = new Headers(replayed.headers);
  if (state.expiresAt !== undefined) headers.set("Expires", formatHttpDate(state.expiresAt));
  return new Response(replayed.body, { status: replayed.status, statusText: replayed.statusText, headers });
}

/**
 * D172 item 3: `GET` and `HEAD` on `/@operations/:id`. The lookup goes through `server.operations.get` with the host's
 * principal (`HttpOptions.meta`, D163) and the request's Correlation ID, so the host's `authorize` sees it (403 on a
 * refusal); a failed lookup is Problem Details with `errorStatus` (404 with target `operation` for an unknown, foreign
 * or expired state). The fetch handler drops the body of `HEAD`.
 */
export async function operationResponse(server: CrudServer, request: Request, id: string, options: HttpOptions): Promise<Response> {
  const operations = server.operations;
  if (operations === null) throw new Error("the Server has no execution hook");
  const host: Partial<Meta> = options.meta === undefined ? {} : await options.meta(request);
  const lookup: { principal?: unknown; correlationId?: string } = {};
  if (host.principal !== undefined) lookup.principal = host.principal;
  const correlationId = correlationIdOf(request.headers);
  if (correlationId !== undefined) lookup.correlationId = correlationId;
  const found = await operations.get(id, lookup as OperationLookupMeta);
  if (!found.ok) return lookupFailure(server, request, found.error, errorStatus(found.error));
  const state = found.state;
  if (state.status === "pending") return pendingResponse(server, request, state);
  return completedResponse(server, state, options, new URL(request.url));
}
