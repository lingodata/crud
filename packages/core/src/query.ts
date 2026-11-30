// Search Queries: UnQuery parsing and mapping of UnQuery errors (Base section 3.2, design 6.4).
import {
  assertBuiltinDepth,
  assertReadable,
  assertSupported,
  checkLimits,
  parseJsonFilter,
  parseSqlFilter,
  UnQueryError,
} from "@unquery/core";
import type { Filter, Limits, Operator, ParseOptions } from "@unquery/core";
import { CrudError } from "./errors.ts";

/** SEARCH_QUERY_UNQUERY: media type of the UnQuery JSON syntax. */
export const UNQUERY_JSON = "application/vnd.unquery+json";
/** SEARCH_QUERY_UNQUERY: media type of the UnQuery SQL syntax. */
export const UNQUERY_SQL = "text/vnd.unquery.sql";

/** A Search Query as text in a negotiated format, or an already built model (limits and access still apply). */
export type SearchQueryInput = { readonly format: string; readonly text: string } | { readonly filter: Filter };

/** Options passed to the UnQuery parsers: resource limits, field access check and ECSON codec. */
export type SearchQueryOptions = ParseOptions;

/**
 * Maps an `UnQueryError` to a `CrudError` as in design 6.4. `syntax`, `operand` and `limit` mean an invalid
 * Search Query (INVALID_INPUT, rule SUB_SEARCH_QUERY); `unsupported` and `translation` mean the Server or
 * Data source cannot run it (UNSUPPORTED, rule SEARCH_QUERY_UNQUERY); `access` means a Field the Client may not
 * read (ACCESS_DENIED, rule SEARCH_QUERY_UNQUERY). The UnQuery code goes in `data.unqueryCode`
 * (RES_ERROR_MORE_DATA).
 */
export function mapUnQueryError(error: UnQueryError): CrudError {
  const options = { data: { unqueryCode: error.code }, cause: error };
  switch (error.category) {
    case "syntax":
    case "operand":
    case "limit":
      return new CrudError("INVALID_INPUT", `invalid Search Query: ${error.message}`, { ...options, rule: "SUB_SEARCH_QUERY" });
    case "unsupported":
      return new CrudError("UNSUPPORTED", error.message, { ...options, rule: "SEARCH_QUERY_UNQUERY" });
    case "translation":
      return new CrudError("UNSUPPORTED", error.message, { ...options, rule: "SEARCH_QUERY_UNQUERY" });
    case "access":
      return new CrudError("ACCESS_DENIED", error.message, { ...options, rule: "SEARCH_QUERY_UNQUERY" });
    default:
      // A category added by a later UnQuery version: fail as an unsupported Search Query, never as a server bug.
      return new CrudError("UNSUPPORTED", error.message, { ...options, rule: "SEARCH_QUERY_UNQUERY" });
  }
}

/** Runs `fn`, converting `UnQueryError` (and a bare SyntaxError from a JSON parser) to `CrudError`. */
function mapped<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof UnQueryError) throw mapUnQueryError(error);
    if (error instanceof SyntaxError) {
      throw new CrudError("INVALID_INPUT", `invalid Search Query: ${error.message}`, { rule: "SUB_SEARCH_QUERY", cause: error });
    }
    throw error;
  }
}

/**
 * Parses a Subject into a Filter (SUB_SEARCH_QUERY, SUB_SEARCH_QUERY_WRITE). Formats handled here are UnQuery JSON
 * and UnQuery SQL (SEARCH_QUERY_UNQUERY); the text is parsed with the UnQuery parsers, with `limits` and `canRead`
 * applied to the final model. A model passed as `{ filter }` gets the same checks. Any other format is not parsed
 * here (a native format declared by a provider is negotiated before this function, SEARCH_QUERY_FORMATS) and fails
 * with NEGOTIATION.
 */
export function parseSearchQuery(input: SearchQueryInput, options: SearchQueryOptions = {}): Filter {
  if ("filter" in input) {
    const filter = input.filter;
    return mapped(() => {
      assertBuiltinDepth(filter);
      if (options.limits !== undefined) checkLimits(filter, options.limits as Limits);
      if (options.canRead !== undefined) assertReadable(filter, options.canRead);
      return filter;
    });
  }
  if (typeof input.text !== "string") {
    throw new CrudError("INVALID_INPUT", "the Search Query text must be a string", { rule: "SUB_SEARCH_QUERY" });
  }
  const text = input.text;
  switch (input.format) {
    case UNQUERY_JSON:
      return mapped(() => parseJsonFilter(text, options));
    case UNQUERY_SQL:
      return mapped(() => parseSqlFilter(text, options));
    default:
      throw new CrudError("NEGOTIATION", `Search Query format ${JSON.stringify(input.format)} is not supported`, {
        rule: "SEARCH_QUERY_FORMATS",
        data: { supported: [UNQUERY_JSON, UNQUERY_SQL] },
      });
  }
}

/** Fails with UNSUPPORTED (and `data.unqueryCode` OPS_UNSUPPORTED_FAIL) when `filter` uses an operator outside `operators`. */
export function assertOperators(filter: Filter, operators: ReadonlySet<Operator>, implementation = "this Server"): void {
  mapped(() => assertSupported(filter, operators, implementation));
}
