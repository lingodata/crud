// HTTP client of the CRUD API (design 9): one method per Base operation, on top of `fetch`, speaking the HTTP Protocol
// specification (`specs/http`). It reads and writes the header fields of HTTP section 4 with the codecs of
// `../headers.ts` (shared with the Server adapter, D93) and never imports the Server modules (D110). The async helpers
// (`async`, `callback`, `operation`, `wait`, `watch`) speak HTTP section 6 (D172) as D174 decides.

import { CrudError, createUuidV7, isPlainObject, isSlug, isUuidHex, isWarningMemberName } from "@crud-api/core";
import type { ProblemDetails, Resource, ResourceId, Warning } from "@crud-api/core";
import { correlationIdOf, decodeSpecs, decodeWarnings, ECSON_JSON_PATCH_TYPE, ECSON_MERGE_PATCH_TYPE, encodeSpecs, formatEntityTag, isEntityTagText, JSON_PATCH_TYPE, MERGE_PATCH_TYPE, parseLinks } from "../headers.ts";
import { createCodec } from "@ecson/core";
import type { Codec } from "@ecson/core";

const ECSON_TYPE = "application/vnd.ecson+json";
const JSON_TYPE = "application/json";
const PROBLEM_TYPE = "application/problem+json";
const EVENT_STREAM_TYPE = "text/event-stream";
/** `Retry-After` of a `425` the Server sent no readable one for (D174: one second). */
const DEFAULT_RETRY_MS = 1000;
/** The longest delay `setTimeout` takes (2^31 - 1 ms); a longer one fires at once. */
const MAX_DELAY = 2_147_483_647;

/** `handling=strict`, optionally with the Warning codes that stay Warnings (HTTP_PREFER_ALLOW); `false` is `handling=lenient`. */
export type StrictOption = boolean | { allow: string[] };

/** A patch document (SUB_JSON_PATCH, SUB_MERGE_PATCH), labeled by its type and Representation (HTTP_CONTENT_TYPE, HTTP_PATCH_ECSON). */
export type ClientPatch = { type: "json-patch"; ops: unknown } | { type: "merge-patch"; doc: unknown };

/**
 * How patches are sent: `"json"` as plain JSON (`application/json-patch+json`, `application/merge-patch+json`), or
 * `"ecson"` as ECSON (`application/vnd.ecson.json-patch+json`, `application/vnd.ecson.merge-patch+json`), where typed
 * values make a round trip (HTTP_PATCH_ECSON, D115). A Server may not read the ECSON types and answer 415.
 */
export type PatchRepresentation = "json" | "ecson";

export interface HttpClientOptions {
  /** Where the API lives, with its path prefix if any (`https://api.example.com/v1`). */
  baseUrl: string;
  /** Sends a request (default: the global `fetch`); tests pass the handler of a Server, so no network is involved. */
  fetch?: (request: Request) => Promise<Response>;
  /** Resource Representation asked for in `Accept` (HTTP_ACCEPT): ECSON (default) or plain JSON. Request bodies are always ECSON. */
  accept?: "ecson" | "json";
  /** ECSON codec of the bodies; default: the default codec of `@ecson/core` (core, References and Error type sets). Pass the Server's when it has extension types. */
  codec?: Codec;
  /** `CRUD-Require` of every request (HTTP_CRUD_REQUIRE): specification name to version range. */
  require?: Record<string, string>;
  /** `Prefer: handling` of every request (HTTP_PREFER, HTTP_PREFER_ALLOW). */
  strict?: StrictOption;
  /** How patches are sent (HTTP_PATCH_ECSON): plain JSON (default) or ECSON. */
  patchRepresentation?: PatchRepresentation;
  /**
   * How `async: "require"` is sent (HTTP_ASYNC_EXPECT, S96): `"prefer"` (default), `Prefer: respond-async;
   * async=require`, which every runtime's `fetch` sends; `"expect"`, `Expect: 202-accepted`, which Node's built-in
   * `fetch` (undici) refuses to send ("expect header not supported").
   */
  requireAsyncWith?: "prefer" | "expect";
  /** New Correlation ID of a request (HTTP_CORRELATION_ID); default a UUIDv7 from `Date.now` and `crypto.getRandomValues`. */
  correlationId?: () => string;
  /**
   * The most bytes of a response body the client reads (D331), for every call, `operation()`, `wait()` and the error
   * body of `watch()`: past it the body is cancelled and the call rejects with a `CrudError` `INTERNAL` whose
   * `data.maxResponseBytes` says the limit. Default 67,108,864 (64 MiB). `watch()` events have their own
   * `maxEventLength`.
   */
  maxResponseBytes?: number;
}

/** D331: the default `maxResponseBytes`. */
const DEFAULT_MAX_RESPONSE_BYTES = 67_108_864;

/**
 * An operation the Server accepted to run asynchronously (HTTP_ASYNC_202, D172): its Operation ID and the absolute URL
 * of its state (`Location`, `/@operations/<id>`), which `operation()`, `wait()` and `watch()` take.
 */
export interface OperationRef {
  id: string;
  location: string;
  /**
   * The `v2a` endpoint ID the Server signs the callbacks to `callback.url` and `callback.errorUrl` with
   * (`Callback-Endpoint-Id`, `Callback-Error-Endpoint-Id`; HTTP_ASYNC_STANDARD_WEBHOOKS, D338): pass it to
   * `verifyWebhook` at the receiver. Absent when the request named no such URL or the Server did not send it.
   */
  callbackEndpointId?: string;
  callbackErrorEndpointId?: string;
}

export interface ClientResult<T> {
  /** True for a 2xx status. */
  ok: boolean;
  /** `202` when the Server accepted the call to run asynchronously (`resources` is null, `operation` says which). */
  status: number;
  /** The accepted operation, on a `202` (D174). */
  operation?: OperationRef;
  /** The Resources the Server sent; null when it sent none (an error, `204`, `return=minimal`). */
  resources: T;
  /** The Problem Details of a failure; a `STRICT_WARNINGS` one carries its Warnings in `warnings` (HTTP_STRICT_WARNINGS). */
  error?: ProblemDetails;
  meta: {
    /** `CRUD-Specs` (HTTP_CRUD_SPECS); empty when absent or malformed. */
    specs: Record<string, string>;
    /** `Correlation-ID` of the response (HTTP_CORRELATION_ID). */
    correlationId?: string;
    /** Warnings of the `Warning` field, unknown codes included (WARN_UNKNOWN_CODES). */
    warnings: Warning[];
    matchedCount?: number;
    modifiedCount?: number;
    /** `replaceById` only: true for `201`, an upsert (HTTP_UPSERTED). */
    upserted?: boolean;
    /** The cursor of the `next` link; null when the request had a cursor and there is no next link (PAGINATION_CURSOR). */
    nextCursor?: string | null;
    /** The `Link` field by relation (`next`, `prev`, `first`, `last`). */
    links: Record<string, string>;
    /** `Location`, else `Content-Location`: the URL of the written Resource (HTTP_LOCATION). */
    location?: string;
  };
}

/** Options of any call; the ones the operation has no use for are sent anyway, and the Server answers a Warning. */
export interface CallOptions extends AsyncCallOptions {
  /** `Prefer: return` (HTTP_PREFER). */
  return?: "minimal" | "representation";
  /** Replaces the client's `strict`. */
  strict?: StrictOption;
  /** Replaces the client's `require`. */
  require?: Record<string, string>;
  /** Correlation ID of this request instead of a new one. */
  correlationId?: string;
  /** Projection: a field list (text or one item per element, joined with `,`; quote an item that needs it yourself). */
  fields?: string | string[];
  /**
   * Expansion of the relationships of `get` and `list` (Relationships `REL_EXPAND`, sent as `@expand`): a field list of
   * relationship Fields, as `fields`. A Server without the Relationships extension ignores it with a Warning.
   */
  expand?: string | string[];
  /**
   * Derivation of a schema by the data source (Schema `SCHEMA_DERIVE`, sent as `@derive`), on `create`, `replaceById` and
   * `replaceByQuery` of the `@schema` Collection (HTTP_SCHEMA_DERIVE). A Server without the Schema extension answers
   * with a `PARAM_IGNORED` Warning; with it, another Collection is `INVALID_INPUT` (SCHEMA_DERIVE_COLLECTION).
   */
  derive?: boolean;
  /** Custom Parameters, written `@name` (HTTP_CUSTOM_PARAMS). */
  custom?: Record<string, string>;
  /** `Expect-Match`: the exact number of Resources a write by query must match (HTTP_EXPECT_MATCH). */
  expectMatch?: number;
  /** Replaces the client's `patchRepresentation` for the patch of this call (`clone`, `patchById`, `patchByQuery`). */
  patchRepresentation?: PatchRepresentation;
}

/**
 * Options of every operation method for the Asynchronous operations extension (D174). A Server without the extension
 * ignores them and answers synchronously; so does one that runs the operation synchronously only.
 */
export interface AsyncCallOptions {
  /**
   * `"prefer"` sends `Prefer: respond-async` (HTTP_ASYNC_PREFER, ASYNC_CLIENT_PREFER): the Server may answer `202`.
   * `"require"` sends `Prefer: respond-async; async=require` (HTTP_ASYNC_EXPECT, ASYNC_CLIENT_REQUIRE; or
   * `Expect: 202-accepted` with the client's `requireAsyncWith: "expect"`): a Server that cannot run the operation
   * asynchronously answers `400` with `NEGOTIATION` (`417` to `Expect`, HTTP_ASYNC_417). A `202` is a `ClientResult` with
   * `status: 202`, `resources: null` and `operation`.
   */
  async?: "prefer" | "require";
  /**
   * Where the Server delivers the completed operation as a Standard Webhooks callback (`Callback`, and `Callback-Error`
   * for a failure; HTTP_ASYNC_CALLBACK_HEADERS). The Server refuses a URL it does not call back (`INVALID_INPUT`) and
   * ignores it on a synchronous run (S92). Receivers verify the delivery with `verifyWebhook`.
   */
  callback?: { url: string; errorUrl?: string };
}

/** What `operation()` says of an operation that is not completed yet: the `425` (HTTP_ASYNC_POLL_425, ASYNC_POLL_PENDING). */
export interface OperationPending {
  pending: true;
  /** The progress the Server reports (ASYNC_PROGRESS); `total` only when it knows it. */
  progress?: { done: number; total?: number };
  /** When the Server forgets the operation (ISO 8601). */
  expiresAt?: string;
  /** `Retry-After` in seconds, when the Server sent a readable one. */
  retryAfter?: number;
}

/** What a poll answers: pending, or the `ClientResult` of the replayed response of the operation (HTTP_ASYNC_POLL_DONE). */
export type OperationResult<T> = OperationPending | ClientResult<T>;

/**
 * What the original operation returned, for the completed replay: the client knows it from the call but not from the
 * poll alone. `"resource"`: the body is one Resource; `"list"`: a list (a lone Resource is wrapped in an array);
 * `"none"`: no Resources (`resources` is null). Without it the body is decoded as it comes: null for no content, an
 * array as a list, an object as one Resource.
 */
export type OperationAs = "resource" | "list" | "none";

export interface OperationOptions {
  as?: OperationAs;
  /** Aborts the request. */
  signal?: AbortSignal;
  /** Correlation ID of the poll instead of a new one (HTTP_CORRELATION_ID). */
  correlationId?: string;
}

export interface WaitOptions extends OperationOptions {
  /**
   * Waits `ms` milliseconds between two polls; default a `setTimeout` promise that rejects with the reason of `signal`
   * when it aborts (and clears its timer). Tests inject a recording one.
   */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The most polls sent; a still pending operation then throws. Default: no limit (wait until the signal aborts). */
  maxPolls?: number;
}

export interface WatchOptions {
  /** Aborting closes the connection; the iteration then rejects with the reason. */
  signal?: AbortSignal;
  /**
   * The most characters one event may hold before it is dispatched, the unfinished line and its `data` lines together
   * (D174): a stream that passes it fails the iteration with an `Error`. Default 16,777,216 (16 Mi): a `done` event
   * carries the whole completed body, so the bound sits well above usual results.
   */
  maxEventLength?: number;
}

/** D174: the default `maxEventLength` of `watch()`. */
const DEFAULT_MAX_EVENT_LENGTH = 16_777_216;

/** An event of `watch()` (HTTP_ASYNC_SSE): the progress, or the completed response, which ends the stream. */
export type OperationEvent =
  | { type: "progress"; progress: { done: number; total?: number } }
  | { type: "done"; status: number; headers: Record<string, string>; body: unknown };

/** A Search Query: conditions (`{ field: valueText }`, UnQuery section 4) and/or `@q` text, combined with `and`. */
export interface SearchQuery {
  conditions?: Record<string, string>;
  /** `@q`; `"{}"` means every Resource, which writes by query require to be said (HTTP_BYQUERY_FILTER_REQUIRED). */
  q?: string;
}

export interface ListOptions extends CallOptions, SearchQuery {
  sort?: string | string[];
  page?: number;
  limit?: number;
  offset?: number;
  cursor?: string;
}

/** Options of `listByView` (Views extension, D163): a `list`'s, plus the values of the View parameters. */
export interface ListByViewOptions extends ListOptions {
  /**
   * Values of the View parameters, by name (a Slug, Views VIEW_PARAMS), each sent as a query string key with its ECSON
   * JSON text as value, so the Server reads it back as that value (HTTP_VIEW_PARAMS, HTTP_VIEW_PARAM_VALUES): `2026` a
   * number, `"2026"` a string, a `Date` an ECSON `$date`. An undefined value is not sent (the parameter is omitted).
   */
  params?: Readonly<Record<string, unknown>>;
}

/** Options of the writes that take an expected hash: `patchById`, `patchByQuery`, `replaceByQuery`, `deleteById`, `deleteByQuery`. */
export interface ConditionalOptions extends CallOptions {
  /**
   * `If-Match` with the expected `_meta.hash`, or an `ETag` value of any representation without its quotes (the Server
   * ignores its suffix, HTTP_META_IF_MATCH), or several: any of them matches, as strong entity tags, for a Server
   * with the Metadata extension: the write fails with `412` `PRECONDITION_FAILED`, writing nothing, when the Resource
   * has another hash or does not exist (HTTP_META_IF_MATCH, HTTP_IF_MATCH_MISSING). An empty list never matches.
   */
  ifMatch?: string | string[];
}

export interface ReplaceByIdOptions extends ConditionalOptions {
  /** `If-Match: *`: fail `UPSERT_DENIED` rather than create (HTTP_DENY_UPSERT). Cannot be combined with `ifMatch`. */
  denyUpsert?: boolean;
}

export interface HttpClient {
  get<T = Resource>(collection: string, id: ResourceId, options?: CallOptions): Promise<ClientResult<T | null>>;
  list<T = Resource>(collection: string, options?: ListOptions): Promise<ClientResult<T[] | null>>;
  /**
   * Runs the View `view` of `collection` (Views extension, `GET /:collection/:view`, HTTP_PATH_VIEW_PRECEDENCE): the
   * View's items, filtered, sorted and paged as `list` does. A Server without the Views extension, or without that View,
   * reads the Resource of that ID instead. A View or parameter name that is not a Slug is a TypeError, as is a parameter
   * also given as a condition, or a parameter value that is an object with an `@` key (read back as a condition).
   */
  listByView<T = Resource>(collection: string, view: string, options?: ListByViewOptions): Promise<ClientResult<T[] | null>>;
  create<T = Resource>(collection: string, resources: Resource | Resource[], options?: CallOptions): Promise<ClientResult<T[] | null>>;
  clone<T = Resource>(collection: string, id: ResourceId, patch?: ClientPatch, options?: CallOptions): Promise<ClientResult<T[] | null>>;
  patchById<T = Resource>(collection: string, id: ResourceId, patch: ClientPatch, options?: ConditionalOptions): Promise<ClientResult<T[] | null>>;
  patchByQuery<T = Resource>(collection: string, query: SearchQuery, patch: ClientPatch, options?: ConditionalOptions): Promise<ClientResult<T[] | null>>;
  replaceById<T = Resource>(collection: string, id: ResourceId, resource: Resource, options?: ReplaceByIdOptions): Promise<ClientResult<T[] | null>>;
  replaceByQuery<T = Resource>(collection: string, query: SearchQuery, resource: Resource, options?: ConditionalOptions): Promise<ClientResult<T[] | null>>;
  deleteById<T = Resource>(collection: string, id: ResourceId, options?: ConditionalOptions): Promise<ClientResult<T[] | null>>;
  deleteByQuery<T = Resource>(collection: string, query: SearchQuery, options?: ConditionalOptions): Promise<ClientResult<T[] | null>>;
  /**
   * One poll of an operation accepted with `async` (D174): `{ pending: true, progress?, expiresAt? }` while it runs
   * (`425`), else the `ClientResult` of the replayed response, decoded as the original operation's would be (`as`).
   * `idOrLocation` is an Operation ID (the URL is `baseUrl` plus `/@operations/<id>`) or an absolute URL.
   */
  operation<T = Resource>(idOrLocation: string, options?: OperationOptions): Promise<OperationResult<T | T[] | null>>;
  /**
   * Polls `operation()` until it is not pending, sleeping the `Retry-After` of each `425` (1 second without a readable
   * one), and returns the `ClientResult` (a failure of the operation is `ok: false`, not a throw). It rejects with the
   * reason of an aborted `signal`, and when `maxPolls` polls found it still pending.
   */
  wait<T = Resource>(idOrLocation: string, options?: WaitOptions): Promise<ClientResult<T | T[] | null>>;
  /**
   * The progress stream of an operation (`Accept: text/event-stream`): `progress` events while it runs, then one `done`
   * with the status, header fields (lowercase names) and body of the completed response; the iteration ends after it.
   * The `done` body is the parsed JSON, decoded from ECSON when the response is. Breaking out of the loop or aborting
   * `signal` closes the connection. A response that is not a stream, or an error status, throws a `CrudError`.
   */
  watch(idOrLocation: string, options?: WatchOptions): AsyncIterable<OperationEvent>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Request

/** A Collection as a path: reserved segments keep their literal `@` (HTTP_PATH_RESERVED), the rest is encoded. */
function collectionPath(collection: string): string {
  return collection
    .split("/")
    .map((segment) => (segment.startsWith("@") ? `@${encodeURIComponent(segment.slice(1))}` : encodeURIComponent(segment)))
    .join("/");
}

/**
 * HTTP_PATH_ID_ENCODING: the whole Resource ID as one segment, every UTF-8 octet outside the unreserved characters
 * percent-encoded (`encodeURIComponent` also encodes most sub-delimiters, and a leading `@` as `%40`, so the segment
 * is never reserved, HTTP_PATH_RESERVED). An ID that cannot be a segment fails here with INVALID_INPUT (ID_INVALID):
 * the empty ID (`/:collection/` names no Resource) and a string with a lone surrogate (no UTF-8 encoding, D113).
 * Control characters are encoded and sent: the Server refuses them.
 */
function idSegment(id: ResourceId): string {
  if (typeof id !== "string" || id === "" || !id.isWellFormed()) throw invalid(`${JSON.stringify(id) ?? String(id)} is not a valid Resource ID`, "ID_INVALID");
  return encodeURIComponent(id);
}

const pair = (key: string, value: string): string => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;

function invalid(message: string, rule: string): CrudError {
  return new CrudError("INVALID_INPUT", message, { rule });
}

/**
 * The query string of a call, without `?`: conditions, View parameters, `@q`, then control parameters and Custom
 * Parameters (HTTP_CONTROL_PARAMS).
 */
function queryString(options: ListByViewOptions, codec: Codec): string {
  const pairs: string[] = [];
  for (const [field, text] of Object.entries(options.conditions ?? {})) {
    // HTTP_CONTROL_PARAMS: a key starting with `@` is a control parameter, so it cannot be sent as a condition.
    if (field.startsWith("@")) throw invalid(`the condition key ${field} starts with @, which names a control parameter`, "HTTP_CONTROL_PARAMS");
    pairs.push(pair(field, text));
  }
  for (const [name, value] of Object.entries(options.params ?? {})) {
    // VIEW_PARAMS: a parameter name is a Slug; one also given as a condition would be the parameter twice (S80).
    if (!isSlug(name)) throw new TypeError(`listByView(): the View parameter name ${JSON.stringify(name)} is not a Slug`);
    if (Object.hasOwn(options.conditions ?? {}, name)) throw new TypeError(`listByView(): ${name} is given both as a View parameter and as a condition`);
    if (value === undefined) continue;
    // HTTP_VIEW_PARAM_VALUES: an object with an `@` key is read back as an UnQuery condition, never as this value.
    if (isPlainObject(value) && Object.keys(value).some((key) => key.startsWith("@"))) {
      throw new TypeError(`listByView(): the value of ${name} is an object with an @ key, which the Server reads as a condition, not as a value`);
    }
    // HTTP_VIEW_PARAM_VALUES: JSON text, which UnQuery reads first, as the value itself (never a condition).
    pairs.push(pair(name, codec.stringify(value)));
  }
  if (options.q !== undefined) pairs.push(pair("@q", options.q));
  const list = (value: string | string[]): string => (typeof value === "string" ? value : value.join(","));
  if (options.fields !== undefined) pairs.push(pair("@fields", list(options.fields)));
  if (options.expand !== undefined) pairs.push(pair("@expand", list(options.expand)));
  if (options.derive !== undefined) pairs.push(pair("@derive", String(options.derive))); // HTTP_SCHEMA_DERIVE
  if (options.sort !== undefined) pairs.push(pair("@sort", list(options.sort)));
  for (const key of ["page", "limit", "offset"] as const) {
    const value = options[key];
    if (value !== undefined) pairs.push(pair(`@${key}`, String(value)));
  }
  if (options.cursor !== undefined) pairs.push(pair("@cursor", options.cursor));
  // HTTP_CUSTOM_PARAMS: `@` plus the name.
  for (const [name, text] of Object.entries(options.custom ?? {})) pairs.push(pair(`@${name}`, text));
  return pairs.join("&");
}

/** `handling=strict; allow="A B"` (HTTP_PREFER_ALLOW), `handling=lenient`, or nothing. */
function handlingPreference(strict: StrictOption | undefined): string | undefined {
  if (strict === undefined) return undefined;
  if (strict === false) return "handling=lenient";
  if (strict === true || strict.allow.length === 0) return "handling=strict";
  for (const code of strict.allow) {
    // The codes are separated by spaces inside a quoted string: one that holds a space or a quote cannot be written.
    if (code === "" || /[\s"\\]/.test(code)) throw invalid(`the Warning code "${code}" cannot be written in the allow parameter`, "HTTP_PREFER_ALLOW");
  }
  return `handling=strict; allow="${strict.allow.join(" ")}"`;
}

// HTTP_EXPECT_MATCH: a decimal integer, no sign, no leading zero.
function expectMatchText(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) throw invalid(`expectMatch must be a non-negative safe integer, got ${String(value)}`, "HTTP_EXPECT_MATCH");
  return String(value);
}

/**
 * The `If-Match` field of `ifMatch` (HTTP_META_IF_MATCH): strong entity tags joined with `, `. One field cannot be both
 * `*` and entity tags, and an opaque value holding `"` or a character outside `%x21 / %x23-7E` (RFC 9110 etagc without
 * obs-text) cannot be written: both are refused before sending. `[]` is sent as an empty field, which never matches.
 */
function ifMatchField(ifMatch: string | string[], denyUpsert: boolean | undefined): string {
  if (denyUpsert === true) throw invalid("ifMatch and denyUpsert cannot be combined: If-Match is either * or a list of entity tags", "HTTP_META_IF_MATCH");
  const values = typeof ifMatch === "string" ? [ifMatch] : ifMatch;
  for (const value of values) {
    if (typeof value !== "string" || !isEntityTagText(value)) throw invalid(`the expected hash ${JSON.stringify(value)} cannot be written as an entity tag`, "HTTP_META_IF_MATCH");
  }
  return values.map(formatEntityTag).join(", ");
}

function defaultCorrelationId(): () => string {
  // The clock and random source are the platform's, injected here and nowhere else (ID_UUID).
  return createUuidV7(
    () => Date.now(),
    (bytes) => {
      globalThis.crypto.getRandomValues(bytes as Uint8Array<ArrayBuffer>);
      return bytes;
    },
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Response

const COUNT = /^(0|[1-9][0-9]*)$/;

/** HTTP_COUNTS: a decimal integer; anything else is left out. */
function countOf(text: string | null): number | undefined {
  if (text === null || !COUNT.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
}

function mediaTypeOf(response: Response): string {
  return (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
}

/** The code a status without Problem Details stands for. */
function codeOfStatus(status: number): string {
  if (status === 404) return "NOT_FOUND";
  return status >= 500 ? "INTERNAL" : "INVALID_INPUT";
}

/** Problem Details for a failure whose body is not (a proxy, a gateway): RFC 9457 members, `code` from the status (D101). */
function synthesized(response: Response, text: string): ProblemDetails {
  return {
    type: "about:blank",
    title: response.statusText === "" ? `HTTP ${response.status}` : response.statusText,
    detail: text.slice(0, 200),
    code: codeOfStatus(response.status),
    status: response.status,
  };
}

/**
 * The Warnings of a `STRICT_WARNINGS` body (HTTP_STRICT_WARNINGS) without the members a Client must ignore
 * (WARN_MEMBER_NAMES, D114); entries that are not objects are left as they are.
 */
function readWarnings(warnings: unknown): unknown {
  if (!Array.isArray(warnings)) return warnings;
  return warnings.map((warning: unknown) => {
    if (typeof warning !== "object" || warning === null || Array.isArray(warning)) return warning;
    return Object.fromEntries(Object.entries(warning).filter(([name]) => name === "code" || name === "message" || isWarningMemberName(name)));
  });
}

function problemOf(response: Response, text: string): ProblemDetails {
  if (mediaTypeOf(response) === PROBLEM_TYPE) {
    try {
      const body: unknown = JSON.parse(text);
      if (typeof body === "object" && body !== null && !Array.isArray(body) && typeof (body as { code?: unknown }).code === "string") {
        const problem = body as ProblemDetails;
        if (Object.hasOwn(problem, "warnings")) problem.warnings = readWarnings(problem.warnings);
        return problem;
      }
    } catch {
      // not Problem Details after all
    }
  }
  return synthesized(response, text);
}

function nextCursorOf(links: Record<string, string>, base: URL, hadCursor: boolean): string | null | undefined {
  const next = links.next;
  if (next !== undefined) {
    try {
      return new URL(next, base).searchParams.get("@cursor") ?? undefined;
    } catch {
      return undefined;
    }
  }
  return hadCursor ? null : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------

type Body = { type: string; text: string };

interface Call {
  method: string;
  collection: string;
  id?: ResourceId;
  /** The View of `listByView`, the segment after the Collection. */
  view?: string;
  clone?: boolean;
  options: ListByViewOptions & { denyUpsert?: boolean; ifMatch?: string | string[] };
  body?: Body;
  /** `replaceById` reads the status `201` as an upsert. */
  upsert?: boolean;
}

/** HTTP client of the CRUD API; see the `HttpClient` methods. */
export function createHttpClient(options: HttpClientOptions): HttpClient {
  const base = options.baseUrl.replace(/\/+$/, "");
  const send = options.fetch ?? ((request: Request) => fetch(request));
  const codec = options.codec ?? createCodec();
  const newCorrelationId = options.correlationId ?? defaultCorrelationId();
  const accept = options.accept === "json" ? JSON_TYPE : ECSON_TYPE; // HTTP_ACCEPT, HTTP_ACCEPT_ECSON_DEFAULT
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) throw new TypeError("maxResponseBytes must be a positive integer");
  /**
   * D331: the body as text, read in chunks and given up past `maxResponseBytes` bytes (the stream is cancelled), so a
   * Server cannot make the client hold a body of any size. A `Content-Length` above the limit fails before reading.
   */
  const textOf = async (response: Response): Promise<string> => {
    const tooLarge = () => new CrudError("INTERNAL", `the response body exceeds maxResponseBytes (${maxResponseBytes} bytes)`, { data: { maxResponseBytes } });
    const declared = Number(response.headers.get("content-length") ?? Number.NaN);
    if (response.body === null) return "";
    if (declared > maxResponseBytes) {
      await response.body.cancel().catch(() => {});
      throw tooLarge();
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  };
  if (options.requireAsyncWith !== undefined && options.requireAsyncWith !== "prefer" && options.requireAsyncWith !== "expect") {
    throw new TypeError(`requireAsyncWith must be "prefer" or "expect", got ${JSON.stringify(options.requireAsyncWith)}`);
  }

  const patchBody = (patch: ClientPatch, opts: CallOptions = {}): Body => {
    if ((opts.patchRepresentation ?? options.patchRepresentation) !== "ecson") {
      // D84: plain patch documents; the plain form writes a Date or a bigint the way a Server reads it back.
      return { type: patch.type === "json-patch" ? JSON_PATCH_TYPE : MERGE_PATCH_TYPE, text: codec.stringifyPlain(patch.type === "json-patch" ? patch.ops : patch.doc) };
    }
    // HTTP_PATCH_ECSON (D115): the whole Merge Patch document is ECSON, so are the `value` members of JSON Patch operations.
    if (patch.type === "merge-patch") return { type: ECSON_MERGE_PATCH_TYPE, text: codec.stringify(patch.doc) };
    const ops = Array.isArray(patch.ops)
      ? patch.ops.map((op: unknown) => (typeof op === "object" && op !== null && !Array.isArray(op) && Object.hasOwn(op, "value") ? { ...op, value: codec.encode((op as { value: unknown }).value) } : op))
      : codec.encode(patch.ops);
    return { type: ECSON_JSON_PATCH_TYPE, text: JSON.stringify(ops) };
  };
  const resourceBody = (value: unknown): Body => ({ type: ECSON_TYPE, text: codec.stringify(value) }); // HTTP_PLAIN_JSON

  function decode(response: Response, text: string): unknown {
    if (text === "") return null;
    const type = mediaTypeOf(response);
    try {
      if (type === ECSON_TYPE) return codec.parse(text);
      if (type === JSON_TYPE) return JSON.parse(text) as unknown; // HTTP_PLAIN_JSON: `$` keys stay plain objects
    } catch (error) {
      throw new CrudError("INTERNAL", `the response body cannot be read as ${type}: ${(error as Error).message}`, { rule: "HTTP_PLAIN_JSON", data: {}, ...(error instanceof Error ? { cause: error } : {}) });
    }
    throw new CrudError("INTERNAL", `the response has an unexpected media type "${type}"`, { rule: "HTTP_ACCEPT" });
  }

  async function run<T>(call: Call): Promise<ClientResult<T>> {
    const opts = call.options;
    let path = `${base}/${collectionPath(call.collection)}`;
    if (call.id !== undefined) path += `/${idSegment(call.id)}`;
    if (call.view !== undefined) {
      // VIEW_SLUG: a View name is a Slug, so its segment needs no encoding; anything else would address a Resource.
      if (typeof call.view !== "string" || !isSlug(call.view)) throw new TypeError(`listByView(): the View name ${JSON.stringify(call.view)} is not a Slug`);
      path += `/${call.view}`;
    }
    if (call.clone === true) path += "/clone";
    const query = queryString(opts, codec);
    const url = query === "" ? path : `${path}?${query}`;

    const headers = new Headers({ Accept: accept });
    headers.set("Correlation-ID", opts.correlationId ?? newCorrelationId()); // HTTP_CORRELATION_ID
    const require = opts.require ?? options.require;
    if (require !== undefined && Object.keys(require).length > 0) headers.set("CRUD-Require", encodeSpecs(require)); // HTTP_CRUD_REQUIRE
    const prefer: string[] = [];
    if (opts.return !== undefined) prefer.push(`return=${opts.return}`);
    const handling = handlingPreference(opts.strict ?? options.strict);
    if (handling !== undefined) prefer.push(handling);
    // D174, S96: `prefer` is `Prefer: respond-async` (HTTP_ASYNC_PREFER); `require` is the preference parameter
    // `respond-async; async=require` (HTTP_ASYNC_EXPECT), or `Expect: 202-accepted` with `requireAsyncWith: "expect"`.
    if (opts.async !== undefined && opts.async !== "prefer" && opts.async !== "require") throw new TypeError(`async must be "prefer" or "require", got ${JSON.stringify(opts.async)}`);
    const expect = opts.async === "require" && options.requireAsyncWith === "expect";
    if (opts.async === "prefer") prefer.push("respond-async");
    else if (opts.async === "require" && !expect) prefer.push("respond-async; async=require");
    if (prefer.length > 0) headers.set("Prefer", prefer.join(", ")); // HTTP_PREFER
    if (expect) headers.set("Expect", "202-accepted");
    if (opts.callback !== undefined) {
      // HTTP_ASYNC_CALLBACK_HEADERS: the Server checks the URLs (host, scheme); only text that can be a field value is checked here.
      const { url: callback, errorUrl } = opts.callback;
      if (typeof callback !== "string" || callback === "") throw new TypeError("callback.url must be a non-empty URL text");
      if (errorUrl !== undefined && (typeof errorUrl !== "string" || errorUrl === "")) throw new TypeError("callback.errorUrl must be a non-empty URL text");
      headers.set("Callback", callback);
      if (errorUrl !== undefined) headers.set("Callback-Error", errorUrl);
    }
    if (opts.expectMatch !== undefined) headers.set("Expect-Match", expectMatchText(opts.expectMatch)); // HTTP_EXPECT_MATCH
    if (opts.ifMatch !== undefined) headers.set("If-Match", ifMatchField(opts.ifMatch, opts.denyUpsert)); // HTTP_META_IF_MATCH
    else if (opts.denyUpsert === true) headers.set("If-Match", "*"); // HTTP_DENY_UPSERT
    if (call.body !== undefined) headers.set("Content-Type", call.body.type);

    const request = new Request(url, { method: call.method, headers, ...(call.body === undefined ? {} : { body: call.body.text }) });
    const response = await send(request);
    const text = await textOf(response);
    // The Link `next` of a cursor page carries the cursor of the next page (HTTP_PAGINATION_LINKS), on a list only.
    return read<T>(response, text, url, { ...(call.method === "GET" && call.id === undefined ? { cursor: opts.cursor !== undefined } : {}), ...(call.upsert === true ? { upsert: true } : {}) });
  }

  interface ReadHints {
    /** A list: read the next cursor from `Link`; the value is whether the request had a cursor (PAGINATION_CURSOR). */
    cursor?: boolean;
    /** `replaceById`: the status `201` is an upsert (HTTP_UPSERTED). */
    upsert?: boolean;
    /** The shape of the Resources of a replayed operation (`operation()`). */
    as?: OperationAs;
  }

  /** The `ClientResult` of a response (the body read as `text`), of a call or of the replay of an operation (D174). */
  function read<T>(response: Response, text: string, url: string, hints: ReadHints): ClientResult<T> {
    const links = parseLinks(response.headers.get("link"));
    const meta: ClientResult<T>["meta"] = { specs: specsOf(response), warnings: warningsOf(response), links };
    const correlationId = correlationIdOf(response.headers);
    if (correlationId !== undefined && isUuidHex(correlationId)) meta.correlationId = correlationId;
    const matched = countOf(response.headers.get("matched-count"));
    if (matched !== undefined) meta.matchedCount = matched;
    const modified = countOf(response.headers.get("modified-count"));
    if (modified !== undefined) meta.modifiedCount = modified;
    // The `Location` of a 202 is the operation's, which `operation` carries; it is not a written Resource's (HTTP_LOCATION).
    const location = response.status === 202 ? null : (response.headers.get("location") ?? response.headers.get("content-location"));
    if (location !== null) meta.location = location;
    // Only on a successful list: a null nextCursor reads as the last page.
    const nextCursor = response.ok && hints.cursor !== undefined ? nextCursorOf(links, new URL(url), hints.cursor) : undefined;
    if (nextCursor !== undefined) meta.nextCursor = nextCursor;
    if (hints.upsert === true && response.ok) meta.upserted = response.status === 201; // HTTP_UPSERTED

    if (!response.ok) return { ok: false, status: response.status, resources: null as T, error: problemOf(response, text), meta };
    if (response.status === 202) {
      // HTTP_ASYNC_202: the pending body says nothing a poll does not; the Operation ID and the URL of the state are what matters.
      const operation = operationOf(response, url);
      return { ok: true, status: 202, resources: null as T, ...(operation === undefined ? {} : { operation }), meta };
    }
    return { ok: true, status: response.status, resources: shaped(decode(response, text), hints.as) as T, meta };
  }

  /** The URL of an operation: an absolute `http(s)` URL as it is, else an Operation ID under `/@operations` (HTTP_ASYNC_OPERATIONS_PATH). */
  function operationUrl(idOrLocation: string): string {
    if (typeof idOrLocation !== "string" || idOrLocation === "") throw new TypeError("an operation is an Operation ID or an absolute URL");
    return /^https?:\/\//i.test(idOrLocation) ? idOrLocation : `${base}/@operations/${encodeURIComponent(idOrLocation)}`;
  }

  /** D174 `operation()`: one `GET` of the operation URL. */
  async function poll<T>(idOrLocation: string, opts: OperationOptions = {}): Promise<OperationResult<T>> {
    if (opts.as !== undefined && opts.as !== "resource" && opts.as !== "list" && opts.as !== "none") throw new TypeError(`as must be "resource", "list" or "none", got ${JSON.stringify(opts.as)}`);
    const url = operationUrl(idOrLocation);
    const headers = new Headers({ Accept: accept, "Correlation-ID": opts.correlationId ?? newCorrelationId() }); // HTTP_CORRELATION_ID
    const response = await send(new Request(url, { method: "GET", headers, ...(opts.signal === undefined ? {} : { signal: opts.signal }) }));
    const text = await textOf(response);
    if (response.status === 425) return pendingOf(response, text); // HTTP_ASYNC_POLL_425
    return read<T>(response, text, url, { cursor: false, ...(opts.as === undefined ? {} : { as: opts.as }) }); // HTTP_ASYNC_POLL_DONE
  }

  /** D174 `wait()`. */
  async function wait<T>(idOrLocation: string, opts: WaitOptions = {}): Promise<ClientResult<T>> {
    const { maxPolls, signal } = opts;
    if (maxPolls !== undefined && (!Number.isSafeInteger(maxPolls) || maxPolls < 1)) throw new TypeError("maxPolls must be a positive integer");
    const sleep = opts.sleep ?? defaultSleep;
    for (let polls = 1; ; polls += 1) {
      signal?.throwIfAborted();
      const polled = await poll<T>(idOrLocation, opts);
      if (!("pending" in polled)) return polled;
      if (maxPolls !== undefined && polls >= maxPolls) throw new Error(`the operation is still pending after ${polls} polls`);
      await sleep(polled.retryAfter === undefined ? DEFAULT_RETRY_MS : Math.min(MAX_DELAY, polled.retryAfter * 1000), signal);
    }
  }

  /** D174 `watch()`: the events of the SSE stream of an operation (HTTP_ASYNC_SSE), read per the WHATWG format. */
  async function* watch(idOrLocation: string, opts: WatchOptions = {}): AsyncGenerator<OperationEvent, void, undefined> {
    const maxEventLength = opts.maxEventLength ?? DEFAULT_MAX_EVENT_LENGTH;
    if (!Number.isSafeInteger(maxEventLength) || maxEventLength <= 0) throw new TypeError("watch: maxEventLength must be a positive integer");
    const url = operationUrl(idOrLocation);
    // The stream is asked for first; the Representation of the `done` body is the client's, as for any call (HTTP_ACCEPT).
    const headers = new Headers({ Accept: `${EVENT_STREAM_TYPE}, ${accept};q=0.9`, "Correlation-ID": newCorrelationId() });
    const response = await send(new Request(url, { method: "GET", headers, ...(opts.signal === undefined ? {} : { signal: opts.signal }) }));
    if (!response.ok) {
      const problem = problemOf(response, await textOf(response));
      throw new CrudError(problem.code, problem.detail === "" ? problem.title : problem.detail, { ...(problem.target === undefined ? {} : { target: problem.target }) });
    }
    if (mediaTypeOf(response) !== EVENT_STREAM_TYPE || response.body === null) {
      await response.body?.cancel();
      throw new CrudError("INTERNAL", `the Server did not answer with a ${EVENT_STREAM_TYPE} stream`, { rule: "HTTP_ASYNC_SSE" });
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder(); // UTF-8; a leading byte order mark is dropped (WHATWG)
    // D174 (amended by the final review, D9): each chunk is scanned once; the text of an unfinished line is kept as
    // parts and joined only when its line ends, so a long line in many chunks costs linear time.
    let parts: string[] = [];
    let partsLength = 0;
    /** A chunk ended with CR: a LF at the start of the next one belongs to the same line end. */
    let skipLf = false;
    let eventType = "";
    let data: string[] = [];
    /** The characters of the `data` lines of the event being built, counted against `maxEventLength`. */
    let dataLength = 0;
    // One line of the stream: a blank line dispatches the event built from the `event:` and `data:` fields before it.
    const line = (row: string): OperationEvent | undefined => {
      if (row === "") {
        const type = eventType;
        const lines = data;
        eventType = "";
        data = [];
        dataLength = 0;
        return lines.length === 0 ? undefined : dispatch(type, lines.join("\n"));
      }
      if (row.startsWith(":")) return undefined; // a comment
      const colon = row.indexOf(":");
      const field = colon < 0 ? row : row.slice(0, colon);
      const value = colon < 0 ? "" : row.slice(colon + 1).replace(/^ /, "");
      if (field === "event") eventType = value;
      else if (field === "data") {
        data.push(value);
        dataLength += value.length + 1;
      }
      return undefined; // `id` and `retry` are of no use to a stream that is not resumed
    };
    const dispatch = (type: string, payload: string): OperationEvent | undefined => {
      if (type === "progress") return progressEvent(payload);
      if (type === "done") return doneEvent(payload);
      return undefined; // an event this client does not know (WHATWG: ignored)
    };
    try {
      for (;;) {
        const chunk = await reader.read();
        const piece = chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
        let start = 0;
        if (skipLf && piece.length > 0) {
          if (piece[0] === "\n") start = 1;
          skipLf = false;
        }
        const lineEnd = /[\r\n]/g;
        lineEnd.lastIndex = start;
        for (let found = lineEnd.exec(piece); found !== null; found = lineEnd.exec(piece)) {
          const at = found.index;
          const row = parts.length === 0 ? piece.slice(start, at) : parts.join("") + piece.slice(start, at);
          parts = [];
          partsLength = 0;
          if (piece[at] === "\r" && at === piece.length - 1) skipLf = true;
          start = piece[at] === "\r" && piece[at + 1] === "\n" ? at + 2 : at + 1;
          lineEnd.lastIndex = start;
          const event = line(row);
          if (event !== undefined) {
            yield event;
            if (event.type === "done") return; // the end of the stream
          }
        }
        if (start < piece.length) {
          parts.push(piece.slice(start));
          partsLength += piece.length - start;
        }
        // A Server that never ends a line or an event cannot grow the client's memory without bound.
        if (partsLength + dataLength > maxEventLength) throw new Error(`watch: an event of the stream exceeds maxEventLength (${maxEventLength} characters)`);
        if (chunk.done === true) {
          // A transport that ends the stream cleanly on abort (an in-process handler) still ends the iteration with the reason.
          opts.signal?.throwIfAborted();
          return; // an event the stream cut before its blank line is dropped (WHATWG)
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  /** The `progress` event: `{ done, total? }` (ASYNC_PROGRESS). */
  function progressEvent(payload: string): OperationEvent {
    const value = eventData(payload, "progress");
    const { done, total } = value;
    if (typeof done !== "number" || (total !== undefined && typeof total !== "number")) throw eventError("progress", "needs a number `done` and, if any, a number `total`");
    return { type: "progress", progress: total === undefined ? { done } : { done, total } };
  }

  /** The `done` event: `{ operationId, status, headers, body }` (D172 item 6); an ECSON body is decoded. */
  function doneEvent(payload: string): OperationEvent {
    const value = eventData(payload, "done");
    const { status, headers, body } = value;
    if (typeof status !== "number" || !isPlainObject(headers) || !Object.values(headers).every((v) => typeof v === "string") || !Object.hasOwn(value, "body")) {
      throw eventError("done", "needs a number `status`, `headers` of text values and a `body`");
    }
    const fields = headers as Record<string, string>;
    const type = (fields["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    return { type: "done", status, headers: fields, body: type === ECSON_TYPE && body !== null ? codec.decode(body as Parameters<Codec["decode"]>[0]) : body };
  }

  const by = (call: Omit<Call, "options">, opts: Call["options"] = {}): Call => ({ ...call, options: opts });
  const searching = (query: SearchQuery, opts: ConditionalOptions = {}): Call["options"] => ({
    ...opts,
    ...(query.conditions === undefined ? {} : { conditions: query.conditions }),
    ...(query.q === undefined ? {} : { q: query.q }),
  });

  return {
    get: (collection, id, opts) => run(by({ method: "GET", collection, id }, opts)),
    list: (collection, opts) => run(by({ method: "GET", collection }, opts)),
    listByView: (collection, view, opts) => run(by({ method: "GET", collection, view }, opts)),
    create: (collection, resources, opts) => run(by({ method: "POST", collection, body: resourceBody(resources) }, opts)),
    clone: (collection, id, patch, opts) => run(by({ method: "POST", collection, id, clone: true, ...(patch === undefined ? {} : { body: patchBody(patch, opts) }) }, opts)),
    patchById: (collection, id, patch, opts) => run(by({ method: "PATCH", collection, id, body: patchBody(patch, opts) }, opts)),
    patchByQuery: (collection, query, patch, opts) => run(by({ method: "PATCH", collection, body: patchBody(patch, opts) }, searching(query, opts))),
    replaceById: (collection, id, resource, opts) => run(by({ method: "PUT", collection, id, body: resourceBody(resource), upsert: true }, opts)),
    replaceByQuery: (collection, query, resource, opts) => run(by({ method: "PUT", collection, body: resourceBody(resource) }, searching(query, opts))),
    deleteById: (collection, id, opts) => run(by({ method: "DELETE", collection, id }, opts)),
    deleteByQuery: (collection, query, opts) => run(by({ method: "DELETE", collection }, searching(query, opts))),
    operation: (idOrLocation, opts) => poll(idOrLocation, opts),
    wait: (idOrLocation, opts) => wait(idOrLocation, opts),
    watch,
  };
}

/** `CRUD-Specs`; a field that is not an SF Dictionary of Strings is left out (the call is not a failure). */
function specsOf(response: Response): Record<string, string> {
  const field = response.headers.get("crud-specs");
  if (field === null) return {};
  try {
    return decodeSpecs(field);
  } catch {
    return {};
  }
}

/** `Warning` (HTTP_WARNING), keeping unknown codes (WARN_UNKNOWN_CODES); a field that is not an SF List is left out. */
function warningsOf(response: Response): Warning[] {
  const field = response.headers.get("warning");
  if (field === null) return [];
  try {
    return decodeWarnings([field]);
  } catch {
    return [];
  }
}

/** The Resources of a replayed response in the shape the original operation returned them (`OperationAs`). */
function shaped(value: unknown, as: OperationAs | undefined): unknown {
  if (as === "none") return null;
  if (as === "list" && value !== null && !Array.isArray(value)) return [value];
  return value;
}

/** The operation a `202` accepted: `Operation-ID` and the absolute `Location` of its state (HTTP_ASYNC_202); the ID may come from the URL. */
function operationOf(response: Response, url: string): OperationRef | undefined {
  const header = response.headers.get("location");
  let location: string | undefined;
  try {
    location = header === null ? undefined : new URL(header, url).href;
  } catch {
    location = undefined;
  }
  const id = response.headers.get("operation-id") ?? (location === undefined ? undefined : /\/@operations\/([^/?#]+)$/.exec(new URL(location).pathname)?.[1]);
  if (id === undefined || location === undefined) return undefined;
  const success = response.headers.get("callback-endpoint-id");
  const failure = response.headers.get("callback-error-endpoint-id");
  return { id, location, ...(success === null ? {} : { callbackEndpointId: success }), ...(failure === null ? {} : { callbackErrorEndpointId: failure }) };
}

/** The `425` of a pending operation: the body `{ status, progress?, expiresAt }` (read leniently) and `Retry-After` in seconds. */
function pendingOf(response: Response, text: string): OperationPending {
  const pending: OperationPending = { pending: true };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (isPlainObject(body)) {
    const progress = body.progress;
    if (isPlainObject(progress) && typeof progress.done === "number") {
      pending.progress = typeof progress.total === "number" ? { done: progress.done, total: progress.total } : { done: progress.done };
    }
    if (typeof body.expiresAt === "string") pending.expiresAt = body.expiresAt;
  }
  const retryAfter = response.headers.get("retry-after");
  const seconds = retryAfter === null ? undefined : countOf(retryAfter.trim());
  if (seconds !== undefined) pending.retryAfter = seconds;
  return pending;
}

/** The default `sleep` of `wait()`: a timer that a signal clears, rejecting with its reason. */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) return reject(signal.reason);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.min(MAX_DELAY, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function eventError(event: string, what: string): CrudError {
  return new CrudError("INTERNAL", `the ${event} event ${what}`, { rule: "HTTP_ASYNC_SSE" });
}

/** The data of an event as a JSON object (an event that is not one is a broken stream). */
function eventData(payload: string, event: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch (error) {
    throw new CrudError("INTERNAL", `the ${event} event data is not JSON`, { rule: "HTTP_ASYNC_SSE", ...(error instanceof Error ? { cause: error } : {}) });
  }
  if (!isPlainObject(value)) throw eventError(event, "data is not a JSON object");
  return value;
}
