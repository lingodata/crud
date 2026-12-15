// D279, D280: the Notion REST client. A small `fetch` client pinned to one API version (no SDK), so that pacing,
// retries and the exact JSON Notion sends stay under the provider's control on Node, Bun and Deno. The token lives
// only in the `Authorization` header: it is never part of an error, a message or a log.

import { backoffMs, Pacer, sleep } from "./limiter.ts";

/** The Notion API version every request pins (`Notion-Version`). */
export const NOTION_VERSION = "2026-12-01";
/** Where the API lives; the `baseUrl` option overrides it (tests, proxies). */
export const NOTION_API = "https://api.notion.com/v1";

/** D280: the defaults of the pacing and retries. */
export const DEFAULT_REQUESTS_PER_SECOND = 3;
export const DEFAULT_MAX_RETRIES = 5;

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export interface NotionClientOptions {
  /** The integration token (an internal integration's secret). */
  readonly token: string;
  /** The `fetch` to use; default the global one (a fake, for tests). */
  readonly fetch?: Fetch;
  /** D280: requests per second, evenly paced; default 3. */
  readonly requestsPerSecond?: number;
  /** D280: retries of a throttled (429), overloaded (529) or failed connection; default 5. */
  readonly maxRetries?: number;
  readonly baseUrl?: string;
}

/** What Notion answers with an error status: `code` and `message` of its error object. */
export class NotionError extends Error {
  readonly status: number;
  readonly code: string;
  readonly notionMessage: string;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, body: Record<string, unknown>, retryAfterMs?: number) {
    const code = typeof body.code === "string" ? body.code : "unknown";
    const message = typeof body.message === "string" ? body.message : "";
    super(`Notion answered ${status} ${code}: ${message}`);
    this.name = "NotionError";
    this.status = status;
    this.code = code;
    this.notionMessage = message;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Whether an error is Notion's `object_not_found` (a page, database or data source the integration cannot see). */
export const isNotFound = (error: unknown): boolean => error instanceof NotionError && error.status === 404;

/** Whether an error is Notion's `validation_error` (400). */
export const isValidation = (error: unknown): boolean => error instanceof NotionError && error.status === 400 && error.code === "validation_error";

/** A page of a paginated listing (`results`, `next_cursor`, `has_more`, `request_status`). */
export interface Listing<T> {
  readonly results: readonly T[];
  readonly next_cursor: string | null;
  readonly has_more: boolean;
  readonly request_status?: { readonly type: "complete" | "incomplete"; readonly incomplete_reason?: string };
}

/** The `filter_properties` query string of a query, one entry per property ID or name. */
export function filterPropertiesQuery(properties: readonly string[]): string {
  return properties.length === 0 ? "" : `?${properties.map((property) => `filter_properties=${encodeURIComponent(property)}`).join("&")}`;
}

export class NotionClient {
  readonly #token: string;
  readonly #fetch: Fetch;
  readonly #baseUrl: string;
  readonly #maxRetries: number;
  /** D280: one pacer for every request, one more for data source queries (their own cap). */
  readonly #all: Pacer;
  readonly #queries: Pacer;
  /** Requests sent (retries included); for tests and reports. */
  requests = 0;
  /** Of `requests`, the retries (throttled, overloaded or failed connections); for tests and reports. */
  retries = 0;

  constructor(options: NotionClientOptions) {
    if (typeof options.token !== "string" || options.token === "") throw new TypeError("token must be a non-empty string");
    this.#token = options.token;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#baseUrl = options.baseUrl ?? NOTION_API;
    const rate = options.requestsPerSecond ?? DEFAULT_REQUESTS_PER_SECOND;
    this.#all = new Pacer(rate);
    this.#queries = new Pacer(rate);
    const retries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    if (!(Number.isSafeInteger(retries) && retries >= 0)) throw new RangeError("maxRetries must be a non-negative integer");
    this.#maxRetries = retries;
  }

  /**
   * One request. `body` is sent as JSON; the answer is parsed as JSON (an empty body gives `{}`). Throws `NotionError`
   * for an error status (after the retries D280 allows) and the fetch's own error for a connection that failed every
   * retry. Every request takes its turn in the pacer first; a query also in the queries pacer.
   */
  async request<T = Record<string, unknown>>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const query = method === "POST" && /^\/data_sources\/[^/]+\/query(\?|$)/.test(path);
    const init: RequestInit = {
      method,
      headers: { Authorization: `Bearer ${this.#token}`, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json", Accept: "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    };
    for (let attempt = 0; ; attempt++) {
      await this.#all.take(signal);
      if (query) await this.#queries.take(signal);
      this.requests++;
      let response: Response;
      try {
        response = await this.#fetch(`${this.#baseUrl}${path}`, init);
      } catch (error) {
        // A connection that failed (DNS, reset, timeout): retried like an overload; an abort is never retried.
        if (signal?.aborted || attempt >= this.#maxRetries) throw error;
        await sleep(backoffMs(attempt + 1, undefined), signal);
        this.retries++;
        continue;
      }
      const text = await response.text();
      if (response.ok) return (text === "" ? {} : JSON.parse(text)) as T;
      let parsed: Record<string, unknown> = {};
      try {
        parsed = text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
      } catch {
        parsed = { code: "unparsable", message: `${response.status} with a body that is not JSON` };
      }
      const retryAfter = retryAfterMs(response, parsed);
      const error = new NotionError(response.status, parsed, retryAfter);
      // D280: `public_api_request_blocked` means retrying will not help (Notion's words); anything else throttled or
      // overloaded is retried after Retry-After, then with backoff, up to maxRetries.
      const throttled = (response.status === 429 || response.status === 529) && rateLimitReason(parsed) !== "public_api_request_blocked";
      if (!throttled || attempt >= this.#maxRetries) throw error;
      await sleep(backoffMs(attempt + 1, retryAfter), signal);
      this.retries++;
    }
  }

  /** Every result of a paginated listing, page by page, until `has_more` is false; `onPage` sees each raw page. */
  async *listing<T>(method: "GET" | "POST", path: string, body: Record<string, unknown> | undefined, onPage?: (page: Listing<T>) => void, signal?: AbortSignal): AsyncGenerator<T, void, void> {
    let cursor: string | null = null;
    do {
      const separator = path.includes("?") ? "&" : "?";
      const page: Listing<T> =
        method === "GET"
          ? await this.request<Listing<T>>("GET", cursor === null ? path : `${path}${separator}start_cursor=${encodeURIComponent(cursor)}`, undefined, signal)
          : await this.request<Listing<T>>("POST", path, { ...body, ...(cursor === null ? {} : { start_cursor: cursor }) }, signal);
      onPage?.(page);
      for (const result of page.results) yield result;
      cursor = page.has_more ? page.next_cursor : null;
    } while (cursor !== null);
  }
}

/** The `rate_limit_reason` of a throttled answer (`additional_data.rate_limit_reason`), if any. */
function rateLimitReason(body: Record<string, unknown>): string | undefined {
  const data = body.additional_data;
  const reason = typeof data === "object" && data !== null ? (data as Record<string, unknown>).rate_limit_reason : undefined;
  return typeof reason === "string" ? reason : undefined;
}

/** `Retry-After` in milliseconds: the header (integer seconds), else `additional_data.retry_after` (a string of seconds). */
function retryAfterMs(response: Response, body: Record<string, unknown>): number | undefined {
  const header = response.headers.get("retry-after");
  const data = body.additional_data;
  const inBody = typeof data === "object" && data !== null ? (data as Record<string, unknown>).retry_after : undefined;
  const text = header ?? (typeof inBody === "string" || typeof inBody === "number" ? String(inBody) : undefined);
  if (text === undefined) return undefined;
  const seconds = Number(text);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : undefined;
}
