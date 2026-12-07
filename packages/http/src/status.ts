// The status code of a failed operation (HTTP_ERROR_STATUS, Base ERROR_PROTOCOL_MAPPING): one table for the early
// protocol failures of request.ts and for the engine's errors answered by response.ts.

import type { CrudError } from "@crud-api/core";

export interface ErrorStatusContext {
  /**
   * True when the HTTP adapter raised the error while reading the request, false (the default) when the engine did:
   * a malformed patch is caught by the adapter (400), a patch that cannot be applied by the engine (422; D96).
   */
  adapter?: boolean;
  /**
   * True when the request sent `Expect: 202-accepted`: a failed negotiation of the execution mode is then `417`, else
   * `400` (HTTP_ASYNC_417, S96).
   */
  expect?: boolean;
}

// HTTP_ERROR_STATUS: the codes whose status depends on nothing else. PRECONDITION_FAILED (Metadata) and
// SCHEMA_INCOMPATIBLE (Schema) are rows of the same table.
const FIXED: Readonly<Record<string, number>> = {
  INVALID_INPUT: 400, // 422 is for strict schemas only (HTTP_SCHEMA_STATUS, below)
  NOT_FOUND: 404,
  CONFLICT: 409,
  EXPECT_MISMATCH: 412,
  UPSERT_DENIED: 412,
  STRICT_WARNINGS: 422,
  ACCESS_DENIED: 403, // 401 needs to know whether the Client is authenticated, which the adapter does not (S31)
  PRECONDITION_FAILED: 412,
  SCHEMA_INCOMPATIBLE: 409,
};

const REPRESENTATIONS: ReadonlySet<unknown> = new Set(["ecson", "json"]);
// Rules whose NEGOTIATION is about the format of the request: its body or its Search Query.
const REQUEST_FORMAT_RULES: ReadonlySet<string | undefined> = new Set(["HTTP_CONTENT_TYPE", "SEARCH_QUERY_FORMATS", "META_RES_PREFERENCE"]);

/** `data.retryAfter` when it is a whole number of seconds, 0 or more (D96). */
export function retryAfterOf(error: CrudError): number | undefined {
  const value = error.data.retryAfter;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * The status code of `error` (HTTP_ERROR_STATUS). `UNSUPPORTED` is 501 here: the 405 of a method an endpoint does
 * not have comes from routing, with its `Allow` field. Codes outside the table (extension codes without a mapping,
 * namespaced codes) are 500 (S32). `INVALID_INPUT` with the rule SCHEMA_STRICT is 422 (HTTP_SCHEMA_STATUS).
 */
export function errorStatus(error: CrudError, context: ErrorStatusContext = {}): number {
  // HTTP_SCHEMA_STATUS (D151): a Resource that does not conform to a `strict` schema (Schema SCHEMA_STRICT) is 422.
  if (error.code === "INVALID_INPUT" && error.rule === "SCHEMA_STRICT") return 422;
  const fixed = Object.hasOwn(FIXED, error.code) ? FIXED[error.code] : undefined; // not a member of Object.prototype
  if (fixed !== undefined) return fixed;
  switch (error.code) {
    case "INVALID_PATCH":
      return context.adapter === true ? 400 : 422;
    case "NEGOTIATION": {
      // HTTP_ASYNC_417 (D172, S96): the execution mode could not be negotiated (ASYNC_SERVER_MATRIX): `417` when the
      // request sent `Expect: 202-accepted`, else `400`, also for an async-only operation the Client declared nothing
      // for (S90).
      if (error.rule === "ASYNC_SERVER_MATRIX") return context.expect === true ? 417 : 400;
      // META_RES_PREFERENCE on the Output Representation lists Representations in `supported`: 406. On a Search
      // Query format (or a request body format) it is the request's format: 415. Versions and the rest: 400 (S30).
      const supported = error.data.supported;
      const representations = Array.isArray(supported) && supported.length > 0 && supported.every((item) => REPRESENTATIONS.has(item));
      if (error.rule === "META_RES_PREFERENCE" && representations) return 406;
      if (REQUEST_FORMAT_RULES.has(error.rule)) return 415;
      return 400;
    }
    case "UNSUPPORTED":
      return 501;
    case "INTERNAL":
      // A Data source unavailable for a known time: 503 with Retry-After (response.ts).
      return retryAfterOf(error) === undefined ? 500 : 503;
    default:
      return 500;
  }
}
