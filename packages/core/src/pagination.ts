// Pagination Parameters (Base section 4.2.4): `page`, `offset`, `cursor` and `limit`.
import { CrudError } from "./errors.ts";
import type { Page } from "./types.ts";
import type { Warning } from "./warnings.ts";

/** Pagination Parameters as sent by the Client, decoded to host types by the adapter. */
export interface PaginationInput {
  page?: number;
  offset?: number;
  cursor?: string;
  limit?: number;
}

/**
 * PAGINATION_LIMIT_MAX (D334): the Server's default cap of `limit` (`limits.maxLimit`) and default `limit` when the
 * Client sends none (`limits.defaultLimit`); `null` in `limits` sets none, leaving the provider's own.
 */
export const DEFAULT_MAX_LIMIT = 1000;
export const DEFAULT_LIMIT = 100;

/**
 * What the Server can do: the merged capabilities of the Server and the provider. The caller computes
 * `maxLimit` as the smaller of both when both are defined.
 */
export interface PaginationCaps {
  offset: boolean;
  cursor: boolean;
  maxLimit?: number;
  defaultLimit?: number;
}

/** True when the Client sent any of `page`, `offset`, `cursor`, `limit` (a Result of a paginated read carries page metadata). */
export function isPaginationRequested(input: PaginationInput): boolean {
  return input.page !== undefined || input.offset !== undefined || input.cursor !== undefined || input.limit !== undefined;
}

function integer(value: unknown, min: number, rule: string, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new CrudError("INVALID_INPUT", `\`${name}\` must be an integer >= ${min}`, { rule });
  }
  return value;
}

/**
 * Normalizes pagination Parameters into the page the provider is asked for.
 *
 * - PAGINATION_EXCLUSIVE: more than one of `page`, `offset`, `cursor` fails with INVALID_INPUT.
 * - PAGINATION_PAGE: `page` (integer >= 1) becomes `offset = (page - 1) * limit`; it needs a resolved limit.
 * - PAGINATION_OFFSET: `offset` is an integer >= 0. PAGINATION_CURSOR: `cursor` is a non-empty string, opaque.
 * - PAGINATION_LIMIT_MAX: `limit` is an integer >= 1; above `caps.maxLimit` it is reduced, with the LIMIT_REDUCED
 *   Warning. Without `limit` the default limit applies (no Warning: the Client sent none).
 * - A Parameter the provider does not support fails with UNSUPPORTED.
 *
 * Order (D28): PAGINATION_EXCLUSIVE, the value of each Parameter (INVALID_INPUT), the capabilities (UNSUPPORTED), the
 * resolved page (INVALID_INPUT for `page`); the LIMIT_REDUCED Warning is reported only once nothing can fail, so a
 * failed request never carries a Warning.
 *
 * Decisions (the spec leaves them open): `limit` 0 is INVALID_INPUT; `maxLimit` also bounds a request with no
 * `limit` and no default (silently, nothing was reduced); with no Parameter and no cursor support the page is
 * offset 0, and with cursor support only it is the first cursor page (`cursor: null`). A provider with neither
 * offset nor cursor support still gets `{ kind: "offset", offset: 0, limit }` for a bare `limit`: the first page is
 * exact (offset 0 is always accepted, D41), so nothing is approximated (principle 5); only `page`, `offset` and
 * `cursor` need the capabilities.
 */
export function normalizePagination(input: PaginationInput, caps: PaginationCaps, warn: (warning: Warning) => void): Page {
  const present = [input.page, input.offset, input.cursor].filter((value) => value !== undefined).length;
  if (present > 1) {
    throw new CrudError("INVALID_INPUT", "`page`, `offset` and `cursor` cannot be combined", { rule: "PAGINATION_EXCLUSIVE" });
  }

  // Validate every Parameter before looking at capabilities: a malformed value is the Client's mistake.
  let page: number | undefined;
  let offset: number | undefined;
  let cursor: string | undefined;
  let requested: number | undefined;
  if (input.page !== undefined) page = integer(input.page, 1, "PAGINATION_PAGE", "page");
  if (input.offset !== undefined) offset = integer(input.offset, 0, "PAGINATION_OFFSET", "offset");
  if (input.cursor !== undefined) {
    if (typeof input.cursor !== "string" || input.cursor === "") {
      throw new CrudError("INVALID_INPUT", "`cursor` must be a non-empty string", { rule: "PAGINATION_CURSOR" });
    }
    cursor = input.cursor;
  }
  if (input.limit !== undefined) requested = integer(input.limit, 1, "PAGINATION_LIMIT_MAX", "limit");

  // Capabilities before any Warning (D28).
  if (page !== undefined && !caps.offset) throw new CrudError("UNSUPPORTED", "`page` is not supported", { rule: "PAGINATION_PAGE" });
  if (offset !== undefined && !caps.offset) throw new CrudError("UNSUPPORTED", "`offset` is not supported", { rule: "PAGINATION_OFFSET" });
  if (cursor !== undefined && !caps.cursor) throw new CrudError("UNSUPPORTED", "`cursor` is not supported", { rule: "PAGINATION_CURSOR" });

  // PAGINATION_LIMIT_MAX: cap, default. The Warning waits until the page is resolved.
  let limit: number | null;
  let reduced = false;
  if (requested !== undefined) {
    reduced = caps.maxLimit !== undefined && requested > caps.maxLimit;
    limit = reduced ? (caps.maxLimit as number) : requested;
  } else {
    limit = caps.defaultLimit ?? caps.maxLimit ?? null;
    if (limit !== null && caps.maxLimit !== undefined) limit = Math.min(limit, caps.maxLimit);
  }
  const done = (result: Page): Page => {
    if (reduced) warn({ code: "LIMIT_REDUCED", message: `limit reduced from ${requested} to ${limit}`, parameter: "limit" });
    return result;
  };

  if (page !== undefined) {
    if (limit === null) {
      throw new CrudError("INVALID_INPUT", "`page` needs a `limit` or a default limit", { rule: "PAGINATION_PAGE" });
    }
    const start = (page - 1) * limit;
    if (!Number.isSafeInteger(start)) throw new CrudError("INVALID_INPUT", "`page` is too large", { rule: "PAGINATION_PAGE" });
    return done({ kind: "offset", offset: start, limit });
  }
  if (offset !== undefined) return done({ kind: "offset", offset, limit });
  if (cursor !== undefined) return done({ kind: "cursor", cursor, limit });
  if (!caps.offset && caps.cursor) return done({ kind: "cursor", cursor: null, limit });
  return done({ kind: "offset", offset: 0, limit });
}
