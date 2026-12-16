// D173: the callbacks of the operations that run asynchronously (HTTP section 6.5; Async section 1.4): the `Callback`
// and `Callback-Error` URLs of the request, and the delivery of the completed state to them as Standard Webhooks
// messages, with retries. Internal module, not exported by the package.

import { CrudError } from "@crud-api/core";
import type { CrudServer, OperationRequest, OperationState } from "@crud-api/core";
import { settledParts, settledText } from "./operations.ts";
import type { HttpCallbackOptions, HttpOptions } from "./request.ts";
import { signWebhook, webhookEndpointId } from "./webhooks.ts";

type OnSettled = NonNullable<NonNullable<OperationRequest["meta"]>["onSettled"]>;

/** The accepted callback URLs of a request (ASYNC_CALLBACK_URL, ASYNC_CALLBACK_ERROR_URL), normalized (`URL.href`). */
export interface CallbackTargets {
  /** `Callback`: succeeded states, and failed ones without `failure`. */
  readonly success?: string;
  /** `Callback-Error`: failed states. */
  readonly failure?: string;
}

/** The Standard Webhooks retry schedule (HTTP_ASYNC_CALLBACK_RETRIES): 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 14 h, 20 h, 24 h. */
const DEFAULT_RETRY_DELAYS: readonly number[] = Object.freeze([5_000, 300_000, 1_800_000, 7_200_000, 18_000_000, 36_000_000, 50_400_000, 72_000_000, 86_400_000]);
const DEFAULT_MAX_BODY_BYTES = 65_536;
const DEFAULT_TIMEOUT = 15_000;
/** ASYNC_CALLBACK_LIMIT (D330): the deliveries in progress at once, in total and for one principal. */
const DEFAULT_MAX_PENDING = 1_000;
const DEFAULT_MAX_PENDING_PER_PRINCIPAL = 100;
/** The longest delay `setTimeout` takes (2^31 - 1 ms); a longer one fires at once on some runtimes. */
const MAX_DELAY = 2_147_483_647;
const PORT_ENTRY = /^(.+):([0-9]+)$/;
const DELTA_SECONDS = /^[0-9]+$/;
/** RFC 9110 section 5.6.7: the IMF-fixdate form of an HTTP-date, the only one a sender may generate. */
const IMF_FIXDATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), [0-9]{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/;
/** The most URLs a fetch handler remembers as disabled by `410`; the oldest is forgotten first (D173). */
const MAX_GONE = 1000;
const encoder = new TextEncoder();

/** The port a URL reaches: its own, else the default of its scheme. */
function portOf(url: URL): number {
  return url.port !== "" ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
}

/** D173 item 1: `url`'s host is in `allowedHosts` (case-insensitive; an entry with a port matches only that port). */
function allowed(url: URL, allowedHosts: readonly string[]): boolean {
  const hostname = url.hostname.toLowerCase();
  return allowedHosts.some((raw) => {
    const entry = raw.trim().toLowerCase();
    const withPort = entry.endsWith("]") ? null : PORT_ENTRY.exec(entry);
    if (withPort === null) return entry === hostname;
    return withPort[1] === hostname && Number(withPort[2]) === portOf(url);
  });
}

/**
 * D173 item 1 (ASYNC_CALLBACK_URL, HTTP_ASYNC_CALLBACK_HEADERS, S92): the `Callback` and `Callback-Error` header fields
 * of a request, each absent or an absolute `https:` or `http:` URL whose host `allowedHosts` lists; else the
 * `INVALID_INPUT` error, rule ASYNC_CALLBACK_URL, the request is refused with.
 */
export function callbackTargetsOf(headers: Headers, options: HttpCallbackOptions): CallbackTargets | CrudError {
  const out: { success?: string; failure?: string } = {};
  for (const [field, key] of [
    ["Callback", "success"],
    ["Callback-Error", "failure"],
  ] as const) {
    const value = headers.get(field);
    if (value === null) continue;
    let url: URL | undefined;
    try {
      url = new URL(value.trim());
    } catch {
      url = undefined;
    }
    if (url === undefined || (url.protocol !== "https:" && url.protocol !== "http:")) {
      return new CrudError("INVALID_INPUT", `the ${field} header field must be an absolute https: or http: URL`, { rule: "ASYNC_CALLBACK_URL" });
    }
    if (!allowed(url, options.allowedHosts)) {
      return new CrudError("INVALID_INPUT", `the ${field} URL names a host the Server does not call back`, { rule: "ASYNC_CALLBACK_URL" });
    }
    out[key] = url.href;
  }
  return out;
}

/**
 * D173 item 3 (HTTP_ASYNC_CALLBACK_PAYLOAD, HTTP_ASYNC_CALLBACK_LARGE): the payload text of a completed state: `type`,
 * `timestamp` (ISO 8601 of the completion) and `data` with the response the operation URL returns (the original
 * Correlation ID: there is no poll). Over `maxBodyBytes` UTF-8 bytes, `data` has `truncated: true` and no `body`.
 */
export async function callbackPayload(server: CrudServer, state: OperationState, options: HttpOptions, url: URL, maxBodyBytes: number): Promise<string> {
  const parts = await settledParts(server, state, options, url);
  const type = state.status === "succeeded" ? "crud.operation.succeeded" : "crud.operation.failed";
  const head = `{"type":"${type}","timestamp":${JSON.stringify(new Date(state.completedAt ?? state.updatedAt).toISOString())},"data":`;
  const full = `${head}${settledText(state.id, parts)}}`;
  if (encoder.encode(full).length <= maxBodyBytes) return full;
  return `${head}${settledText(state.id, parts, true)}}`;
}

/**
 * HTTP_ASYNC_CALLBACK_RETRIES: the wait a `Retry-After` value asks for, in ms (delta-seconds, or an IMF-fixdate against
 * `now`), at most `max` (D173, amended by the final review: a receiver cannot keep a delivery and the operation's
 * result alive longer than the schedule's own longest delay); undefined when absent or in any other form (`-1`,
 * `1.5`, an ISO date read in the host's time zone), so the scheduled delay applies.
 */
function retryAfterOf(value: string | null, now: number, max: number): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  if (DELTA_SECONDS.test(text)) return Math.min(max, Number(text) * 1000);
  if (!IMF_FIXDATE.test(text)) return undefined;
  const date = Date.parse(text);
  return Number.isNaN(date) ? undefined : Math.min(max, Math.max(0, date - now));
}

/** Canonical padded base64, as webhooks.ts decodes it. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * D173: the byte length of a key `prefix` + base64, undefined when it is not one. The same check as the decoders of
 * webhooks.ts, so a key `signWebhook` would refuse on every delivery is a `TypeError` at construction instead.
 */
function keyLength(key: unknown, prefix: string): number | undefined {
  if (typeof key !== "string" || !key.startsWith(prefix)) return undefined;
  const text = key.slice(prefix.length);
  return BASE64.test(text) ? atob(text).length : undefined;
}

const isDelay = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The `v2a` endpoint IDs of the callback URLs of a request (HTTP_ASYNC_STANDARD_WEBHOOKS, D338), as `CallbackTargets`. */
export interface CallbackEndpointIds {
  readonly success?: string;
  readonly failure?: string;
}

/** The delivery of the callbacks of one fetch handler (D173). */
export interface Callbacks {
  /**
   * D338: the endpoint ID of each callback URL for the principal key of `principal` (the request's `meta.principal`).
   * Rejects with a `TypeError` when `endpointId` throws or returns no non-empty string without `.`.
   */
  endpointIds(targets: CallbackTargets, principal?: unknown): Promise<CallbackEndpointIds>;
  /**
   * The `meta.onSettled` of an operation with callback URLs: delivers its completed state, signed for `endpointIds`;
   * never rejects. `principal` is the request's `meta.principal`, counted against `maxPendingPerPrincipal`
   * (ASYNC_CALLBACK_LIMIT, D330).
   */
  onSettled(server: CrudServer, options: HttpOptions, url: URL, targets: CallbackTargets, endpointIds: CallbackEndpointIds, principal?: unknown): OnSettled;
}

/**
 * D173: checks `options` (a `TypeError` at construction: no `secretKey` or a `secret`, D338; a key without its prefix, hosts that are no list of
 * strings, a negative or non-finite size, delay or timeout) and returns the delivery. The URLs answered `410 Gone` are
 * remembered here, per handler and in memory: delivery state, not operation state.
 */
export function createCallbacks(options: HttpCallbackOptions): Callbacks {
  const { allowedHosts, secretKey } = options;
  const endpointIdOf = options.endpointId ?? webhookEndpointId;
  if (!Array.isArray(allowedHosts) || !allowedHosts.every((host) => typeof host === "string")) throw new TypeError("callbacks.allowedHosts must be a list of host names");
  // D338: `v1` with one secret for every receiver let each receiver forge callbacks to the others; the Server signs
  // with `v2a` only, over an endpoint ID bound to the URL and the Client.
  if ((options as { secret?: unknown }).secret !== undefined) {
    throw new TypeError("callbacks.secret (v1) is no longer supported: give callbacks.secretKey (whsk_), the v2a key (D338)");
  }
  if (keyLength(secretKey, "whsk_") !== 32) throw new TypeError('callbacks.secretKey must be "whsk_" followed by the base64 of a 32-byte Ed25519 seed');
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const retryDelays = options.retryDelays ?? DEFAULT_RETRY_DELAYS;
  const timeout = options.timeout ?? DEFAULT_TIMEOUT;
  if (!isDelay(maxBodyBytes)) throw new TypeError("callbacks.maxBodyBytes must be a non-negative number");
  if (!Array.isArray(retryDelays) || !retryDelays.every(isDelay)) throw new TypeError("callbacks.retryDelays must be a list of non-negative numbers");
  if (!isDelay(timeout) || timeout === 0) throw new TypeError("callbacks.timeout must be a positive number");
  if (typeof endpointIdOf !== "function") throw new TypeError("callbacks.endpointId must be a function of the callback URL");
  const maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
  const maxPendingPerPrincipal = options.maxPendingPerPrincipal ?? DEFAULT_MAX_PENDING_PER_PRINCIPAL;
  if (!isCount(maxPending)) throw new TypeError("callbacks.maxPending must be a non-negative integer");
  if (!isCount(maxPendingPerPrincipal)) throw new TypeError("callbacks.maxPendingPerPrincipal must be a non-negative integer");
  const principalKeyOf = options.principalKey ?? ((principal: unknown) => (typeof principal === "string" ? principal : undefined));
  if (typeof principalKeyOf !== "function") throw new TypeError("callbacks.principalKey must be a function of the principal");
  const delays = [...retryDelays];
  const maxRetryAfter = Math.max(0, ...delays);
  const send = options.fetch ?? ((input, init) => fetch(input, init));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(MAX_DELAY, ms))));
  const clock = options.clock ?? Date.now;
  const random = options.random ?? ((bytes: Uint8Array<ArrayBuffer>) => crypto.getRandomValues(bytes));
  const gone = new Set<string>();
  // ASYNC_CALLBACK_LIMIT (D330): the deliveries in progress (attempts and the waits between them), in total and per
  // principal key; an entry is removed when its count drops to 0, so the map holds only principals with deliveries.
  let pending = 0;
  const pendingOf = new Map<string, number>();

  /** A jitter factor in [0.8, 1.2): four random bytes, big-endian, over 2^32. */
  const jitter = (): number => {
    const bytes = random(new Uint8Array(4));
    const u = (((bytes[0] ?? 0) << 24) | ((bytes[1] ?? 0) << 16) | ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0)) >>> 0;
    return 0.8 + (0.4 * u) / 2 ** 32;
  };

  /**
   * One attempt, aborted after `timeout` ms. The timer is cleared as soon as the response arrives (no timer outlives the
   * attempt); an injected `fetch` that ignores the signal bypasses it. Redirects are not followed (D173 item 2).
   */
  const attempt = async (target: string, headers: Record<string, string>, body: string): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(MAX_DELAY, timeout));
    try {
      return await send(target, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  /** The principal key of a request's `meta.principal` (D330, D338); undefined when `principalKey` throws or gives no string. */
  const keyOf = (principal: unknown): string | undefined => {
    try {
      const value: unknown = principalKeyOf(principal);
      return typeof value === "string" ? value : undefined;
    } catch {
      return undefined;
    }
  };

  /** D338: one endpoint ID, checked here so a bad one fails the request rather than every delivery. */
  const endpointIdFor = async (target: string, key: string | undefined): Promise<string> => {
    const value: unknown = await (key === undefined ? endpointIdOf(target) : endpointIdOf(target, key));
    if (typeof value !== "string" || value === "" || value.includes(".")) throw new TypeError('callbacks.endpointId must return a non-empty string without "."');
    return value;
  };

  /** D173 item 4 (HTTP_ASYNC_CALLBACK_RETRIES): the attempts until a `2xx`, a `410` or the end of the schedule. */
  const deliver = async (target: string, endpointId: string, id: string, body: string): Promise<void> => {
    for (let n = 0; ; n += 1) {
      if (gone.has(target)) return;
      // HTTP_ASYNC_STANDARD_WEBHOOKS: a timestamp and signature per attempt. A signing failure (a malformed key) ends
      // the delivery: retrying cannot fix it.
      const timestamp = Math.floor(clock() / 1000);
      const signature = await signWebhook({ id, timestamp, body, secretKey, endpointId });
      const headers = { "Content-Type": "application/json", "webhook-id": id, "webhook-timestamp": String(timestamp), "webhook-signature": signature };
      let wait: number | undefined;
      try {
        const response = await attempt(target, headers, body);
        try {
          await response.body?.cancel();
        } catch {
          // the body is not needed
        }
        if (response.status >= 200 && response.status < 300) return;
        if (response.status === 410) {
          // Standard Webhooks: 410 disables the endpoint. The set is bounded (D173): a Set keeps insertion order, so
          // the first entry is the oldest.
          gone.add(target);
          if (gone.size > MAX_GONE) gone.delete(gone.values().next().value as string);
          return;
        }
        wait = retryAfterOf(response.headers.get("retry-after"), clock(), maxRetryAfter);
      } catch {
        // a network failure or a timeout: retried as any failed attempt
      }
      if (n >= delays.length) return;
      await sleep(wait ?? Math.round((delays[n] as number) * jitter()));
    }
  };

  return Object.freeze({
    async endpointIds(targets: CallbackTargets, principal?: unknown): Promise<CallbackEndpointIds> {
      const key = keyOf(principal);
      return {
        ...(targets.success === undefined ? {} : { success: await endpointIdFor(targets.success, key) }),
        ...(targets.failure === undefined ? {} : { failure: await endpointIdFor(targets.failure, key) }),
      };
    },
    onSettled(server: CrudServer, httpOptions: HttpOptions, url: URL, targets: CallbackTargets, endpointIds: CallbackEndpointIds, principal?: unknown): OnSettled {
      return async (state: OperationState): Promise<void> => {
        // ASYNC_CALLBACK_URL, ASYNC_CALLBACK_ERROR_URL
        const failure = state.status === "failed" && targets.failure !== undefined;
        const target = state.status === "succeeded" ? targets.success : state.status === "failed" ? (targets.failure ?? targets.success) : undefined;
        const endpointId = failure ? endpointIds.failure : endpointIds.success;
        if (target === undefined || endpointId === undefined || gone.has(target)) return;
        // ASYNC_CALLBACK_LIMIT (D330): past either limit the callback is not sent; the state stays retrievable
        // (ASYNC_CALLBACK_POLL_FALLBACK). A key that throws or is no string counts only in the total.
        const key = keyOf(principal);
        if (pending >= maxPending || (key !== undefined && (pendingOf.get(key) ?? 0) >= maxPendingPerPrincipal)) return;
        pending += 1;
        if (key !== undefined) pendingOf.set(key, (pendingOf.get(key) ?? 0) + 1);
        try {
          await deliver(target, endpointId, state.id, await callbackPayload(server, state, httpOptions, url, maxBodyBytes));
        } catch {
          // D173: nothing of a failed delivery reaches the Client or the state
        } finally {
          pending -= 1;
          if (key !== undefined) {
            const left = (pendingOf.get(key) ?? 1) - 1;
            if (left === 0) pendingOf.delete(key);
            else pendingOf.set(key, left);
          }
        }
      };
    },
  });
}
