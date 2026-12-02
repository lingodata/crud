// The fetch handler (design 8.1): `(request: Request) => Promise<Response>`, for any runtime with Web Fetch (Bun.serve,
// Deno.serve, Node through an adapter, Workers).

import { CrudError, negotiateSpecs } from "@crud-api/core";
import type { CrudServer } from "@crud-api/core";
import { correlationIdOf, encodeSpecs } from "./headers.ts";
import { problemResponse } from "./problem.ts";
import { HTTP_PROTOCOL, toOperationRequest } from "./request.ts";
import type { HttpOptions } from "./request.ts";
import { toResponse } from "./response.ts";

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
 * request with `toOperationRequest`, `server.execute` and `toResponse`. Never rejects: a thrown value becomes a 500
 * Problem Details `INTERNAL` with a generic detail.
 */
export function createFetchHandler(server: CrudServer, options: HttpOptions = {}): (request: Request) => Promise<Response> {
  server.registerProtocol(HTTP_PROTOCOL);
  return async (request: Request): Promise<Response> => {
    try {
      const mapping = await toOperationRequest(server, request, options);
      if (mapping.kind === "response") return mapping.response;
      return toResponse(server, mapping, await server.execute(mapping.operation), options);
    } catch {
      return internalResponse(server, request);
    }
  };
}
