// HTTP client of the CRUD API (design 9): one method per Base operation, on top of `fetch`, speaking the HTTP Protocol
// specification (`specs/http`). It reads and writes the header fields of HTTP section 4 with the codecs of
// `../headers.ts` (shared with the Server adapter, D93) and never imports the Server modules (D110).

import { CrudError, createUuidV7, isPlainObject, isSlug, isUuidHex, isWarningMemberName } from "@crud-api/core";
import type { ProblemDetails, Resource, ResourceId, Warning } from "@crud-api/core";
import { correlationIdOf, decodeSpecs, decodeWarnings, ECSON_JSON_PATCH_TYPE, ECSON_MERGE_PATCH_TYPE, encodeSpecs, formatEntityTag, isEntityTagText, JSON_PATCH_TYPE, MERGE_PATCH_TYPE, parseLinks } from "../headers.ts";
import { createCodec } from "@ecson/core";
import type { Codec } from "@ecson/core";

const ECSON_TYPE = "application/vnd.ecson+json";
const JSON_TYPE = "application/json";
const PROBLEM_TYPE = "application/problem+json";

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
  /** New Correlation ID of a request (HTTP_CORRELATION_ID); default a UUIDv7 from `Date.now` and `crypto.getRandomValues`. */
  correlationId?: () => string;
}

export interface ClientResult<T> {
  /** True for a 2xx status. */
  ok: boolean;
  status: number;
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
export interface CallOptions {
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
   * `replaceByQuery` of the `@schema` Collection (HTTP_SCHEMA_DERIVE). A Server without the Schema extension, or another
   * Collection, answers with a `PARAM_IGNORED` Warning.
   */
  derive?: boolean;
  /** Custom Parameters, written `@name` (HTTP_CUSTOM_PARAMS). */
  custom?: Record<string, string>;
  /** `Expect-Match`: the exact number of Resources a write by query must match (HTTP_EXPECT_MATCH). */
  expectMatch?: number;
  /** Replaces the client's `patchRepresentation` for the patch of this call (`clone`, `patchById`, `patchByQuery`). */
  patchRepresentation?: PatchRepresentation;
}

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
   * `If-Match` with the expected `_meta.hash` (or several: any of them matches) as strong entity tags, for a Server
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
    if (prefer.length > 0) headers.set("Prefer", prefer.join(", ")); // HTTP_PREFER
    if (opts.expectMatch !== undefined) headers.set("Expect-Match", expectMatchText(opts.expectMatch)); // HTTP_EXPECT_MATCH
    if (opts.ifMatch !== undefined) headers.set("If-Match", ifMatchField(opts.ifMatch, opts.denyUpsert)); // HTTP_META_IF_MATCH
    else if (opts.denyUpsert === true) headers.set("If-Match", "*"); // HTTP_DENY_UPSERT
    if (call.body !== undefined) headers.set("Content-Type", call.body.type);

    const request = new Request(url, { method: call.method, headers, ...(call.body === undefined ? {} : { body: call.body.text }) });
    const response = await send(request);
    const text = await response.text();

    const links = parseLinks(response.headers.get("link"));
    const meta: ClientResult<T>["meta"] = { specs: specsOf(response), warnings: warningsOf(response), links };
    const correlationId = correlationIdOf(response.headers);
    if (correlationId !== undefined && isUuidHex(correlationId)) meta.correlationId = correlationId;
    const matched = countOf(response.headers.get("matched-count"));
    if (matched !== undefined) meta.matchedCount = matched;
    const modified = countOf(response.headers.get("modified-count"));
    if (modified !== undefined) meta.modifiedCount = modified;
    const location = response.headers.get("location") ?? response.headers.get("content-location");
    if (location !== null) meta.location = location;
    // The Link `next` of a cursor page carries the cursor of the next page (HTTP_PAGINATION_LINKS).
    // Only on a successful list: a null nextCursor reads as the last page.
    const nextCursor = response.ok && call.method === "GET" && call.id === undefined ? nextCursorOf(links, new URL(url), opts.cursor !== undefined) : undefined;
    if (nextCursor !== undefined) meta.nextCursor = nextCursor;
    if (call.upsert === true && response.ok) meta.upserted = response.status === 201; // HTTP_UPSERTED

    if (!response.ok) return { ok: false, status: response.status, resources: null as T, error: problemOf(response, text), meta };
    return { ok: true, status: response.status, resources: decode(response, text) as T, meta };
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
