// D172 items 3 to 6: the operation URL `/@operations/:id` of a Server with the Async extension (HTTP sections 6.3 and
// 6.4): `425 Too Early` while the operation is pending, the replay of the synchronous response once it completed,
// `Expires` on both, and the progress stream (Server-Sent Events). Internal module, not exported by the package.

import { negotiateSpecs } from "@crud-api/core";
import type { CrudError, CrudServer, OperationLookupMeta, OperationRequest, OperationState } from "@crud-api/core";
import { mappingOf, pendingBody } from "./async.ts";
import { correlationIdOf, encodeSpecs, EVENT_STREAM_TYPE, formatHttpDate, prefersEventStream } from "./headers.ts";
import { problemResponse } from "./problem.ts";
import type { HttpOptions, HttpRequestMapping } from "./request.ts";
import { toResponse } from "./response.ts";
import { errorStatus } from "./status.ts";

type Mapped = Extract<HttpRequestMapping, { kind: "operation" }>;
type Meta = NonNullable<OperationRequest["meta"]>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The `CRUD-Require` and the Correlation ID the original request sent, from its stored context (D172 item 2). */
function originalMeta(state: OperationState): { require?: Record<string, string>; correlationId?: string } {
  const context = state.context;
  const meta = isRecord(context) && isRecord(context.operation) && isRecord(context.operation.meta) ? context.operation.meta : {};
  const out: { require?: Record<string, string>; correlationId?: string } = {};
  if (isRecord(meta.require) && Object.values(meta.require).every((v) => typeof v === "string")) out.require = meta.require as Record<string, string>;
  if (typeof meta.correlationId === "string") out.correlationId = meta.correlationId;
  return out;
}

/** HTTP_CRUD_SPECS: the versions the Server answers with, for `required` when they negotiate, else with no requirement. */
function specsOf(server: CrudServer, required?: Record<string, string>): string {
  try {
    return encodeSpecs(negotiateSpecs(server.description.specs, required));
  } catch {
    return encodeSpecs(negotiateSpecs(server.description.specs));
  }
}

/** A failed lookup or routing: Problem Details with `CRUD-Specs` and the request's Correlation ID (HTTP_ERROR_STATUS). */
export function lookupFailure(server: CrudServer, request: Request, error: CrudError, status: number, extra: Record<string, string> = {}): Response {
  const headers: Record<string, string> = { ...extra, "CRUD-Specs": specsOf(server) };
  const correlationId = correlationIdOf(request.headers);
  if (correlationId !== undefined) headers["Correlation-ID"] = correlationId; // HTTP_CORRELATION_ID
  return problemResponse(error, status, headers);
}

/**
 * D172 item 4: the `425 Too Early` of a pending state (HTTP_ASYNC_POLL_425, HTTP_ASYNC_EXPIRES): `Retry-After` from the
 * polling interval (whole seconds, rounded up, at least 1), `Expires`, `Cache-Control: no-cache` (the state changes
 * before it expires), `CRUD-Specs` as the `202` had them, the poll's Correlation ID or else the original request's,
 * and the pending body.
 */
function pendingResponse(server: CrudServer, request: Request, state: OperationState): Response {
  const original = originalMeta(state);
  const headers = new Headers();
  headers.set("CRUD-Specs", specsOf(server, original.require));
  const correlationId = correlationIdOf(request.headers) ?? original.correlationId;
  if (correlationId !== undefined) headers.set("Correlation-ID", correlationId);
  if (state.pollInterval !== undefined) headers.set("Retry-After", String(Math.max(1, Math.ceil(state.pollInterval / 1000))));
  if (state.expiresAt !== undefined) headers.set("Expires", formatHttpDate(state.expiresAt));
  headers.set("Cache-Control", "no-cache");
  headers.set("Content-Type", "application/json");
  return new Response(pendingBody(state), { status: 425, headers });
}

/**
 * The mapping of a state accepted through another Protocol, whose context `toResponse` cannot read: the operation and
 * Collection of the state, on `url` (the status, counts, body and `Location` of the written Resource stay right; the
 * pagination links then point at `url`).
 */
function fallbackMapping(state: OperationState, url: URL): Mapped {
  return { kind: "operation", operation: { operation: state.operation, collection: state.collection }, route: { collection: state.collection }, url };
}

/**
 * D172 item 5: the response the operation URL gives for a completed state (HTTP_ASYNC_POLL_DONE, ASYNC_POLL_SUCCESS,
 * ASYNC_POLL_FAILURE): `toResponse` over the mapping rebuilt from the stored context and the stored result, so the
 * status, header fields and body are the synchronous response's, plus `Expires` (HTTP_ASYNC_EXPIRES). Its
 * `Correlation-ID` is `correlationId`, the poll's own when it sent one (META_CORRELATION_ID: "If the Client sends one,
 * the Server MUST return the same value"; S95), else the original request's. `url` serves only a state without an HTTP
 * context. Also what a callback carries (D173), with the original Correlation ID since there is no poll.
 */
export function completedResponse(server: CrudServer, state: OperationState, options: HttpOptions, url: URL, correlationId?: string): Response {
  if (state.status === "pending" || state.result === undefined) throw new Error(`the operation ${state.id} has not completed`);
  const replayed = toResponse(server, mappingOf(state.context) ?? fallbackMapping(state, url), state.result, options);
  const headers = new Headers(replayed.headers);
  if (correlationId !== undefined) headers.set("Correlation-ID", correlationId);
  if (state.expiresAt !== undefined) headers.set("Expires", formatHttpDate(state.expiresAt));
  return new Response(replayed.body, { status: replayed.status, statusText: replayed.statusText, headers });
}

/**
 * D172 item 3: `GET` and `HEAD` on `/@operations/:id`. The lookup goes through `server.operations.get` with the host's
 * principal (`HttpOptions.meta`, D163) and the request's Correlation ID, so the host's `authorize` sees it (403 on a
 * refusal); a failed lookup is Problem Details with `errorStatus` (404 with target `operation` for an unknown, foreign
 * or expired state). The fetch handler drops the body of `HEAD`.
 */
export async function operationResponse(server: CrudServer, request: Request, id: string, options: HttpOptions): Promise<Response> {
  const operations = server.operations;
  if (operations === null) throw new Error("the Server has no execution hook");
  const host: Partial<Meta> = options.meta === undefined ? {} : await options.meta(request);
  const lookup: { principal?: unknown; correlationId?: string } = {};
  if (host.principal !== undefined) lookup.principal = host.principal;
  const correlationId = correlationIdOf(request.headers);
  if (correlationId !== undefined) lookup.correlationId = correlationId;
  const found = await operations.get(id, lookup as OperationLookupMeta);
  if (!found.ok) return lookupFailure(server, request, found.error, errorStatus(found.error));
  const state = found.state;
  // HTTP_ASYNC_SSE: only `GET` streams; `HEAD` answers the ordinary response's status and header fields.
  if (request.method === "GET" && prefersEventStream(request.headers.get("accept"))) return eventStream(server, request, state, lookup as OperationLookupMeta, options);
  if (state.status === "pending") return pendingResponse(server, request, state);
  return completedResponse(server, state, options, new URL(request.url), correlationId);
}

/**
 * The completed state as a callback carries it and the `done` event of the stream sends it (D172 item 6, D173 item 3;
 * HTTP_ASYNC_CALLBACK_PAYLOAD): the status, every header field (lowercase names, S91) and the body text (null when
 * there is none) of the response the operation URL returns for it.
 */
export interface SettledParts {
  readonly status: number;
  readonly headers: Record<string, string>;
  /** The body as sent: JSON text (ECSON JSON, plain JSON, Problem Details), never parsed again. */
  readonly body: string | null;
}

/** D172 item 6, D173 item 3: the `SettledParts` of a completed state, from `completedResponse`. */
export async function settledParts(server: CrudServer, state: OperationState, options: HttpOptions, url: URL, correlationId?: string): Promise<SettledParts> {
  const response = completedResponse(server, state, options, url, correlationId);
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    Object.defineProperty(headers, name, { value, writable: true, enumerable: true, configurable: true });
  });
  const text = await response.text();
  return { status: response.status, headers, body: text === "" ? null : text };
}

/**
 * The JSON text of `{ "operationId", "status", "headers", "body" }` (the `done` event, the callback's `data`), or with
 * `truncated: true` in place of `body` (HTTP_ASYNC_CALLBACK_LARGE). The body text is spliced verbatim, never through
 * `JSON.parse` and `JSON.stringify`, so plain JSON integers above 2^53 keep their digits (D173).
 */
export function settledText(operationId: string, parts: SettledParts, truncated = false): string {
  const head = `{"operationId":${JSON.stringify(operationId)},"status":${parts.status},"headers":${JSON.stringify(parts.headers)}`;
  return truncated ? `${head},"truncated":true}` : `${head},"body":${parts.body ?? "null"}}`;
}

/** The progress of a pending state as a `progress` event sends it (ASYNC_PROGRESS). */
function progressData(state: OperationState): string | undefined {
  const progress = state.progress;
  if (progress === undefined) return undefined;
  return JSON.stringify(progress.total === undefined ? { done: progress.done } : { done: progress.done, total: progress.total });
}

/** The longest delay `setTimeout` takes (2^31 - 1 ms); a longer one fires at once on some runtimes. */
const MAX_DELAY = 2_147_483_647;

/**
 * D172 item 6 (HTTP_ASYNC_SSE): the state as Server-Sent Events. `200`, `Content-Type: text/event-stream`,
 * `Cache-Control: no-cache`, `Expires` (HTTP_ASYNC_EXPIRES), `CRUD-Specs` and the Correlation ID as the `425` has them.
 * While pending: a `progress` event for the current progress and for each change (`server.operations.watch`; the same
 * progress is never sent twice); on completion one `done` event with `settledText` (the body spliced verbatim), and the stream ends.
 * Since watchers live in one process and may be dropped (a final write that failed, a runner in another process), the
 * state is also read again with `operations.get` right after watching and then every polling interval: a completed
 * state ends the stream with `done`, a lookup that fails (expired, D169) ends it without. An aborted request or a
 * cancelled body ends it too, and every timer and watcher is released then.
 */
function eventStream(server: CrudServer, request: Request, state: OperationState, lookup: OperationLookupMeta, options: HttpOptions): Response {
  const operations = server.operations as NonNullable<CrudServer["operations"]>;
  const url = new URL(request.url);
  const encoder = new TextEncoder();
  let release = (): void => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let sent: string | undefined;
      let queue: Promise<void> = Promise.resolve();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unwatch: (() => void) | undefined;
      const finish = (): void => {
        if (closed) return;
        closed = true;
        unwatch?.();
        if (timer !== undefined) clearTimeout(timer);
        request.signal.removeEventListener("abort", finish);
        try {
          controller.close();
        } catch {
          // already closed or cancelled by the Client
        }
      };
      release = finish;
      // A line break in the data (a body sent with layout) continues it on another `data:` line, which the Client joins.
      const send = (event: string, data: string): void => {
        if (!closed) controller.enqueue(encoder.encode(`event: ${event}\n${data.split(/\r\n|\r|\n/).map((line) => `data: ${line}\n`).join("")}\n`));
      };
      // One state at a time, in order, so `done` is always the last event.
      const handle = (current: OperationState): void => {
        queue = queue.then(async () => {
          if (closed) return;
          if (current.status === "pending") {
            const data = progressData(current);
            if (data !== undefined && data !== sent) {
              sent = data;
              send("progress", data);
            }
            return;
          }
          try {
            // The response a poll with the same request would get, its Correlation ID included (S95).
            send("done", settledText(current.id, await settledParts(server, current, options, url, correlationIdOf(request.headers))));
          } finally {
            finish();
          }
        });
        queue = queue.catch(finish);
      };
      // D172 item 6 (amended by the final review, D8): each re-read on the polling interval that finds the state still
      // pending sends a comment line, which Clients ignore (WHATWG event stream) and which keeps proxies and load
      // balancers from closing a stream that would otherwise stay silent until `done`.
      const keepAlive = (): void => {
        queue = queue.then(() => {
          if (!closed) controller.enqueue(encoder.encode(": keep-alive\n\n"));
        });
        queue = queue.catch(finish);
      };
      const reread = async (periodic: boolean): Promise<void> => {
        timer = undefined;
        if (closed) return;
        const found = await operations.get(state.id, lookup);
        if (!found.ok) {
          queue = queue.then(finish);
          return;
        }
        handle(found.state);
        if (found.state.status === "pending" && !closed) {
          if (periodic) keepAlive();
          timer = setTimeout(() => void reread(true).catch(finish), Math.min(MAX_DELAY, Math.max(1, found.state.pollInterval ?? 1000)));
        }
      };
      if (request.signal.aborted) return finish();
      request.signal.addEventListener("abort", finish, { once: true });
      handle(state);
      if (state.status !== "pending") return;
      // D336: `watch` checks the lookup again, as `get` did; a refusal now (the state just expired) ends the stream.
      void operations
        .watch(state.id, handle, lookup)
        .then((watching) => {
          if (!watching.ok) return void (queue = queue.then(finish));
          if (closed) return watching.unwatch();
          unwatch = watching.unwatch;
          // The state may have changed between the lookup and `watch`.
          return reread(false);
        })
        .catch(finish);
    },
    cancel() {
      release();
    },
  });
  const original = originalMeta(state);
  const headers = new Headers();
  headers.set("CRUD-Specs", specsOf(server, original.require));
  const correlationId = correlationIdOf(request.headers) ?? original.correlationId;
  if (correlationId !== undefined) headers.set("Correlation-ID", correlationId);
  headers.set("Content-Type", EVENT_STREAM_TYPE);
  headers.set("Cache-Control", "no-cache");
  if (state.expiresAt !== undefined) headers.set("Expires", formatHttpDate(state.expiresAt));
  return new Response(body, { status: 200, headers });
}
