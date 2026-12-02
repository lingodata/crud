// Problem Details responses (HTTP_ERROR_BODY): shared by the early protocol failures of request.ts and the error
// responses of the fetch handler. Internal module, not exported by the package.

import { toProblemDetails } from "@crud-api/core";
import type { CrudError } from "@crud-api/core";

export const PROBLEM_JSON = "application/problem+json";

/**
 * An RFC 9457 Problem Details response with the CRUD members (ERROR_PROBLEM_DETAILS) and `status`; `headers` are added
 * as given (`Allow`, `CRUD-Specs`, ...), `Content-Type` is always `application/problem+json`.
 */
export function problemResponse(error: CrudError, status: number, headers?: Readonly<Record<string, string>> | Headers): Response {
  const fields = new Headers(headers);
  fields.set("Content-Type", PROBLEM_JSON);
  return new Response(JSON.stringify(toProblemDetails(error, { status })), { status, headers: fields });
}
