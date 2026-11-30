// Pure operations: Search Query parsing (Base 3.2, SUB_SEARCH_QUERY).
import { parseSearchQuery } from "@crud-api/core";
import { toModelJson } from "@unquery/core";
import type { OperationHandler } from "../registry.ts";
import { inputOf, jsonOp } from "./util.ts";

/**
 * `parseSearchQuery`: input `{ format: <media type>, text }` (`application/vnd.unquery+json` or `text/vnd.unquery.sql`);
 * expect (JSON) the UnQuery model of the filter, as `toModelJson` of `@unquery/core` writes it. Errors: `INVALID_INPUT`
 * (a Search Query that is not valid), `UNSUPPORTED`, `ACCESS_DENIED` or `NEGOTIATION` (a format the Server does not
 * parse), with `data.unqueryCode` when UnQuery reports it.
 */
const parseSearchQueryOp: OperationHandler = jsonOp((input) => {
  const i = inputOf(input, "parseSearchQuery");
  return toModelJson(parseSearchQuery({ format: String(i.format), text: i.text as string }));
});

export const searchQueryOps: Record<string, OperationHandler> = { parseSearchQuery: parseSearchQueryOp };
