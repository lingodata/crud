// Problem Details responses (HTTP_ERROR_BODY): shared by the early protocol failures of request.ts and the error
// responses of the fetch handler. Internal module, not exported by the package.

import { CrudError, toProblemDetails } from "@crud-api/core";
import { stringifyPlain } from "@ecson/core";

export const PROBLEM_JSON = "application/problem+json";

/** The generic detail of the 500 of last resort (D99). */
const INTERNAL_DETAIL = "the Server failed to answer the request";

/**
 * An RFC 9457 Problem Details response with the CRUD members (ERROR_PROBLEM_DETAILS) and `status`; `headers` are added
 * as given (`Allow`, `CRUD-Specs`, ...), `Content-Type` is always `application/problem+json`. The body is the plain
 * JSON form of the Problem (ECSON `stringifyPlain`): a `bigint` or a typed value in `data` is sent as its plain JSON
 * value, as MCP sends it as ECSON (D109). A Problem even that cannot serialize becomes the generic INTERNAL 500.
 */
export function problemResponse(error: CrudError, status: number, headers?: Readonly<Record<string, string>> | Headers): Response {
  const fields = new Headers(headers);
  fields.set("Content-Type", PROBLEM_JSON);
  let body: string;
  let sent = status;
  try {
    body = stringifyPlain(toProblemDetails(error, { status }));
  } catch {
    sent = 500;
    body = JSON.stringify(toProblemDetails(new CrudError("INTERNAL", INTERNAL_DETAIL), { status: sent }));
  }
  return new Response(body, { status: sent, headers: fields });
}
