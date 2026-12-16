// The fetch handler (design 8.1): `(request: Request) => Promise<Response>`, for any runtime with Web Fetch (Bun.serve,
// Deno.serve, Node through an adapter, Workers).

import { CrudError, negotiateSpecs } from "@crud-api/core";
import type { CrudServer } from "@crud-api/core";
import { supportsAsync } from "./async.ts";
import { createCallbacks } from "./callbacks.ts";
import type { CallbackEndpointIds } from "./callbacks.ts";
import { correlationIdOf, encodeSpecs } from "./headers.ts";
import { lookupFailure, operationResponse } from "./operations.ts";
import { problemResponse } from "./problem.ts";
import { HTTP_PROTOCOL, toOperationRequest } from "./request.ts";
import type { HttpOptions } from "./request.ts";
import { toResponse } from "./response.ts";
import { operationRouteOf } from "./route.ts";

/** The 500 of a thrown value: a generic detail, never the thrown message (it may hold internals; D99). */
function internalResponse(server: CrudServer, request: Request): Response {
  const headers = new Headers();
  try {
    headers.set("CRUD-Specs", encodeSpecs(negotiateSpecs(server.description.specs))); // HTTP_CRUD_SPECS
    const correlationId = correlationIdOf(request.headers);
    if (correlationId !== undefined) headers.set("Correlation-ID", correlationId); // HTTP_CORRELATION_ID
  } catch {
    // The answer of last resort carries what can be computed.
  }
  return problemResponse(new CrudError("INTERNAL", "the Server failed to answer the request"), 500, headers);
}

/**
 * The HTTP Protocol adapter as a fetch handler. Registers the HTTP specification's codes on `server` once, here
 * (`CONDITION_IGNORED`, WARN_EXTENSION_CODES; throws when another Protocol or extension owns them), then answers each
 * request with `toOperationRequest`, `server.execute` and `toResponse`, without content for `HEAD`. With the Async
 * extension, `/@operations/:id` answers the state of an operation (HTTP section 6.3, D172), and with
 * `options.callbacks` the completed state of an operation that ran asynchronously is delivered to the request's
 * `Callback` or `Callback-Error` URL (HTTP section 6.5, D173; a `TypeError` here when those options are invalid). Never
 * rejects: a thrown value becomes a 500 Problem Details `INTERNAL` with a generic detail.
 */
export function createFetchHandler(server: CrudServer, options: HttpOptions = {}): (request: Request) => Promise<Response> {
  const callbacks = options.callbacks === undefined ? undefined : createCallbacks(options.callbacks);
  server.registerProtocol(HTTP_PROTOCOL);
  return async (request: Request): Promise<Response> => {
    let response: Response;
    try {
      // HTTP_ASYNC_OPERATIONS_PATH (D172 item 3): `/@operations/:id` is the operation URL when the Server supports the
      // Async extension; without it the path routes as any other (D100).
      const operation = supportsAsync(server) ? operationRouteOf(request.method, new URL(request.url).pathname, options) : undefined;
      if (operation !== undefined) {
        response = operation.ok ? await operationResponse(server, request, operation.id, options) : lookupFailure(server, request, operation.error, operation.status, operation.allow === undefined ? {} : { Allow: operation.allow.join(", ") });
      } else {
        const mapping = await toOperationRequest(server, request, options);
        let endpointIds: CallbackEndpointIds | undefined;
        if (mapping.kind === "operation" && mapping.callbacks !== undefined && callbacks !== undefined) {
          // D173 item 2: the core calls `onSettled` after storing the final state of an asynchronous run, inside the
          // task `waitUntil` covers; a synchronous run never calls it, so the callback URLs are then ignored (S92).
          // D338: the endpoint IDs are computed before anything runs, so a failing `endpointId` is a 500 with nothing
          // stored, and the `202` reports them.
          const principal = mapping.operation.meta?.principal;
          endpointIds = await callbacks.endpointIds(mapping.callbacks, principal);
          const host = mapping.operation.meta?.onSettled;
          const deliver = callbacks.onSettled(server, options, mapping.url, mapping.callbacks, endpointIds, principal);
          mapping.operation.meta = {
            ...mapping.operation.meta,
            onSettled: async (state) => {
              try {
                await host?.(state);
              } finally {
                await deliver(state);
              }
            },
          };
        }
        response = mapping.kind === "response" ? mapping.response : toResponse(server, mapping, await server.execute(mapping.operation), options);
        // HTTP_ASYNC_STANDARD_WEBHOOKS (D338): the accepted operation reports the endpoint ID of each callback URL.
        if (response.status === 202 && endpointIds !== undefined) {
          if (endpointIds.success !== undefined) response.headers.set("Callback-Endpoint-Id", endpointIds.success);
          if (endpointIds.failure !== undefined) response.headers.set("Callback-Error-Endpoint-Id", endpointIds.failure);
        }
      }
    } catch {
      response = internalResponse(server, request);
    }
    // HTTP_HEAD: the status and header fields of the GET, without content.
    if (request.method === "HEAD" && response.body !== null) return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
    return response;
  };
}
