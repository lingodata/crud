// The request half of the HTTP adapter (design 8.1): a Web Fetch `Request` to the core's protocol-neutral
// `OperationRequest`, or to an early protocol failure (404 and 405 from routing, 400 for malformed protocol input,
// 415 for request formats) answered with Problem Details before the engine runs.

import { CrudError, decodePatch, DEPTH_LIMIT, exceedsDepth, isPlainObject, isSlug, mapUnQueryError, negotiateSpecs, validateJsonPatch, validateMergePatch } from "@crud-api/core";
import type { CrudServer, OperationName, OperationRequest, Representation, Warning } from "@crud-api/core";
import { EcsonError, parsePlain } from "@ecson/core";
import type { JsonValue } from "@ecson/core";
import { parseQueryString, UnQueryError } from "@unquery/core";
import type { Filter } from "@unquery/core";
import { correlationIdOf, decodeSpecs, ECSON_JSON_PATCH_TYPE, ECSON_MERGE_PATCH_TYPE, encodeSpecs, entityTagHashes, JSON_PATCH_TYPE, MERGE_PATCH_TYPE, parseAccept, parseEntityTags, parsePrefer, prefersSchemaJson } from "./headers.ts";
import { asyncContextOf, asyncDeclarationOf, supportsAsync } from "./async.ts";
import { callbackTargetsOf } from "./callbacks.ts";
import type { CallbackTargets } from "./callbacks.ts";
import { problemResponse } from "./problem.ts";
import { routeOf, viewCandidate } from "./route.ts";
import type { Route } from "./route.ts";
import { errorStatus } from "./status.ts";

export interface HttpOptions {
  /** Path prefix of the API; requests outside it are 404. Default `""`. */
  basePath?: string;
  /** Accept `QUERY /:collection` (HTTP_QUERY_METHOD). Default true. */
  queryMethod?: boolean;
  /** Read `application/json`, `application/vnd.ecson+json` and patch bodies as JSON5 (HTTP_JSON5_INPUT, REPR_JSON). Default true. */
  json5?: boolean;
  /**
   * Accept the ECSON patch types `application/vnd.ecson.json-patch+json` and `application/vnd.ecson.merge-patch+json`
   * (HTTP_PATCH_ECSON, D115), decoded with the Server's codec. Default true; they are 415 when false or when the Server
   * has no ECSON Representation.
   */
  ecsonPatch?: boolean;
  /**
   * Operation meta the host derives from the request, such as `principal` (D163). Called once per mapped request; the
   * result is merged into the meta of every mapped operation, under what the adapter reads from the request itself
   * (its `Correlation-ID`, `Accept`, `Prefer`, ... win), and the View lookup of HTTP_PATH_VIEW_PRECEDENCE runs with it
   * and with the request's Correlation ID, so `authorize` sees the same principal for the lookup as for the operation.
   * A throw rejects `toOperationRequest` (the fetch handler answers 500). It runs before the adapter reads the body:
   * read header fields only, or a `request.clone()`.
   */
  meta?: (request: Request) => Partial<Meta> | Promise<Partial<Meta>>;
  /**
   * Callbacks of the operations that run asynchronously (HTTP section 6.5, D173): the `Callback` and `Callback-Error`
   * request header fields are read only with these options (else ignored as any unknown field), and the completed state
   * is then POSTed there as a Standard Webhooks message. `createFetchHandler` throws a `TypeError` when they are invalid.
   */
  callbacks?: HttpCallbackOptions;
}

/** The callbacks of `HttpOptions` (D173; HTTP_ASYNC_CALLBACK_*, HTTP_ASYNC_STANDARD_WEBHOOKS, ASYNC_CALLBACK_*). */
export interface HttpCallbackOptions {
  /**
   * The hosts a callback URL may name, against server-side request forgery (Async section 1.4, Security): a hostname,
   * or a hostname and port (`hooks.example:8443`; IPv6 in brackets, `[::1]:9000`). Compared case-insensitively; an entry
   * without port takes any port of that host, one with a port only that port (the scheme's default port included).
   * Any other host is `400 INVALID_INPUT`, rule ASYNC_CALLBACK_URL (S92).
   */
  allowedHosts: readonly string[];
  /**
   * The `v2a` (Ed25519) signing key, `whsk_…` (HTTP_ASYNC_STANDARD_WEBHOOKS). Required: the Server signs only with `v2a`
   * (D338). A `v1` secret shared by every receiver let each of them forge callbacks to the others, so the former
   * `secret` option is a `TypeError`; `verifyWebhook` still accepts `v1` from other producers.
   */
  secretKey: string;
  /**
   * The `v2a` endpoint ID of a callback URL (`URL.href`) for the principal key of the request that named it
   * (`principalKey`; undefined when the request has none), non-empty and without `.`, the same for every delivery to
   * that URL for that key (S88, D338). It is sent in the `202` (`Callback-Endpoint-Id`, `Callback-Error-Endpoint-Id`).
   * Default `webhookEndpointId` (`@crud-api/http/webhooks`): `ep_` and the base64url SHA-256 of the URL, preceded by the
   * principal key and a line feed when there is one. A function that throws or returns another value fails the request
   * with `500 INTERNAL` before anything runs.
   */
  endpointId?: (url: string, principal?: string) => string | Promise<string>;
  /** The largest payload, in UTF-8 bytes, that carries the body; a larger one is sent with `truncated: true` (HTTP_ASYNC_CALLBACK_LARGE). Default 65_536. */
  maxBodyBytes?: number;
  /**
   * The delays in ms before each retry of a failed delivery (HTTP_ASYNC_CALLBACK_RETRIES), each scaled by a jitter factor
   * in [0.8, 1.2); default the Standard Webhooks schedule: 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 14 h, 20 h, 24 h.
   */
  retryDelays?: readonly number[];
  /** Sends the requests; default the global `fetch`. */
  fetch?: typeof fetch;
  /** Waits between attempts; default a `setTimeout` promise (capped at 2^31 - 1 ms). */
  sleep?: (ms: number) => Promise<void>;
  /** Unix ms, for `webhook-timestamp` and HTTP-date `Retry-After`; default `Date.now`. */
  clock?: () => number;
  /** Fills and returns `bytes` with random bytes, for the jitter; default `crypto.getRandomValues`. */
  random?: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array;
  /** The time an attempt may take, in ms, before it is aborted and counted as failed. Default 15_000. */
  timeout?: number;
  /**
   * The most deliveries in progress at once (attempts and the waits between retries), in total (ASYNC_CALLBACK_LIMIT,
   * D330). A completed state past it is not sent; the Client reads it from the operation URL. Default 1_000.
   */
  maxPending?: number;
  /** The most deliveries in progress at once for one principal key (`principalKey`). Default 100. */
  maxPendingPerPrincipal?: number;
  /**
   * The key of the request's `meta.principal` (D163): `maxPendingPerPrincipal` counts by it, and the endpoint ID binds it
   * (`endpointId`, D338). A non-string result counts only in `maxPending` and gives the endpoint ID of the URL alone.
   * Default: the principal when it is a string, else none (as `@crud-api/async`'s `owner`); with principals of another
   * type, give one, or every Client naming a URL gets the same endpoint ID.
   */
  principalKey?: (principal: unknown) => string | undefined;
}

/**
 * The operation an HTTP request asks for, with its Route and URL, or the response of an early protocol failure (404 and
 * 405 from routing, 400, 415). `error` is the failure the response describes (its `rule` is never sent, D95).
 */
export type HttpRequestMapping =
  | {
      kind: "operation";
      operation: OperationRequest;
      route: Route;
      url: URL;
      /**
       * `If-None-Match` of `GET` or `HEAD` on `/:collection/:id` when the Server supports the Metadata extension
       * (HTTP_META_IF_NONE_MATCH): `"*"`, or the opaque values of the listed entity tags, weak or strong, since the
       * comparison is weak. Absent without the field, without Metadata, or when the field is malformed (ignored).
       */
      ifNoneMatch?: "*" | readonly string[];
      /**
       * True when `Prefer` holds `respond-async` and the Server supports the Async extension: an accepted operation then
       * sends `Preference-Applied: respond-async` (HTTP_ASYNC_PREFER, RFC 7240 section 4.1; D172).
       */
      respondAsync?: true;
      /**
       * True when `Expect` holds `202-accepted` and the Server supports the Async extension: a failed negotiation is then
       * `417 Expectation Failed`, else `400` (HTTP_ASYNC_417, S96).
       */
      expect?: true;
      /**
       * The accepted `Callback` and `Callback-Error` URLs (D173 item 1), read when `HttpOptions.callbacks` is set, the
       * Server supports the Async extension and the Client declared asynchronous processing; the fetch handler delivers
       * the completed state there when the operation runs asynchronously.
       */
      callbacks?: CallbackTargets;
    }
  | { kind: "response"; response: Response; error: CrudError };

/** What the HTTP specification registers on a Server (WARN_EXTENSION_CODES): the `CONDITION_IGNORED` Warning code. */
export const HTTP_PROTOCOL: { readonly name: string; readonly warningCodes: readonly string[] } = Object.freeze({
  name: "http",
  warningCodes: Object.freeze(["CONDITION_IGNORED"]),
});

type Params = NonNullable<OperationRequest["params"]>;
type Meta = NonNullable<OperationRequest["meta"]>;

/** An early protocol failure, thrown inside this module and turned into a response by `toOperationRequest`. */
class Failure {
  readonly error: CrudError;
  readonly status: number;
  readonly headers: Record<string, string>;

  constructor(error: CrudError, status: number, headers: Record<string, string> = {}) {
    this.error = error;
    this.status = status;
    this.headers = headers;
  }
}

function failure(status: number, code: string, message: string, rule: string, headers?: Record<string, string>): Failure {
  return new Failure(new CrudError(code, message, { rule }), status, headers);
}

/** Sets an own enumerable member, also one named `__proto__`. */
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

// ---------------------------------------------------------------------------------------------------------------------
// Query string (HTTP section 3)

/** Operations with a Search Query (SUB_SEARCH_QUERY, SUB_SEARCH_QUERY_WRITE, SUB_SEARCH_QUERY_COMBO). */
const SEARCHES: ReadonlySet<OperationName> = new Set(["list", "listByView", "patchByQuery", "replaceByQuery", "deleteByQuery"]);
const WRITES_BY_QUERY: ReadonlySet<OperationName> = new Set(["patchByQuery", "replaceByQuery", "deleteByQuery"]);

// HTTP_CONTROL_PARAMS: the Base control parameters besides `@q`. `@expand` and `@derive` belong to the Relationships and
// Schema extensions (HTTP_EXTENSION_SECTIONS), so a Base Server treats them as unknown; `@expand` is a text control
// when the Server supports Relationships (D134).
const INTEGER_CONTROLS = { "@page": "page", "@limit": "limit", "@offset": "offset" } as const;
const TEXT_CONTROLS: Readonly<Record<string, string>> = { "@cursor": "cursor", "@fields": "fields", "@sort": "sort" };
const RELATIONSHIPS_CONTROLS: Readonly<Record<string, string>> = { ...TEXT_CONTROLS, "@expand": "expand" };
// HTTP_SCHEMA_DERIVE (D151): `@derive` is a boolean control when the Server supports the Schema extension.
const BOOLEAN_CONTROLS: Readonly<Record<string, string>> = { "@derive": "derive" };

// HTTP_PARAM_VALUES, HTTP_EXPECT_MATCH: a decimal integer, no sign, no leading zero.
const DECIMAL = /^(0|[1-9][0-9]*)$/;

function decimal(text: string): number | undefined {
  if (!DECIMAL.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
}

interface QueryString {
  /** The Search Query model of the conditions and `@q`; null when there are none (or the operation has no Search Query). */
  filter: Filter | null;
  params: Params;
  /** The values of the View parameters of `listByView` (HTTP_VIEW_PARAMS); empty for other operations. */
  viewParams: Record<string, unknown>;
}

/**
 * HTTP_VIEW_PARAM_VALUES (D163): the value of the View parameter `key`, read by UnQuery as the query string of that key
 * alone (JSON first, then an SQL tail, then plain text; ECSON with the Server's codec), so `2026` is a number and
 * `2026-01-01T00:00:00Z` a string the engine converts (VIEW_PARAMS_CONVERT). Only an equality is a value: `>3` or `!=3`
 * would be a condition, which a parameter cannot take, and is 400, as is text UnQuery refuses.
 */
function viewParamValue(server: CrudServer, key: string, text: string): unknown {
  let filter: Filter;
  try {
    filter = parseQueryString(new URLSearchParams([[key, text]]), { ecson: server.codec }).filter;
  } catch (error) {
    if (error instanceof UnQueryError) {
      throw new Failure(new CrudError("INVALID_INPUT", `the View parameter ${key} cannot be read: ${error.message}`, { rule: "HTTP_VIEW_PARAM_VALUES", cause: error }), 400);
    }
    throw error;
  }
  if (filter.type !== "condition" || filter.op !== "eq") {
    throw failure(400, "INVALID_INPUT", `the View parameter ${key} must be a value, not a condition`, "HTTP_VIEW_PARAM_VALUES");
  }
  return filter.operand;
}

/**
 * Reads the query string (HTTP section 3). `viewParams` are the parameters the View of `listByView` declares
 * (HTTP_VIEW_PARAMS): their keys are View parameters, never conditions (UnQuery `ignore`, QS_IGNORE_LIST).
 */
function readQueryString(server: CrudServer, search: URLSearchParams, operation: OperationName, warnings: Warning[], viewParamNames: readonly string[] = []): QueryString {
  const custom = server.description.customParams.map((name) => `@${name}`);
  // D134: `@expand` is read only when the Server supports the Relationships extension.
  const textControls = server.description.extensions.includes("relationships") ? RELATIONSHIPS_CONTROLS : TEXT_CONTROLS;
  // D151: `@derive` is read only when the Server supports the Schema extension.
  const booleanControls = server.description.extensions.includes("schema") ? BOOLEAN_CONTROLS : {};
  const base = [...Object.keys(INTEGER_CONTROLS), ...Object.keys(textControls), ...Object.keys(booleanControls)];
  // HTTP_CUSTOM_PARAMS: Custom Parameters are `@` plus their name; one named as a control parameter stays the control.
  const controls = [...base, ...custom.filter((key) => !base.includes(key))];
  const searches = SEARCHES.has(operation);
  const params: Params = {};
  const viewParams: Record<string, unknown> = {};
  const given = new Set<string>();
  const reported = new Set<string>();
  const report = (code: string, key: string, message: string): void => {
    if (reported.has(key)) return;
    reported.add(key);
    warnings.push({ code, message, parameter: key });
  };
  let conditions = false;

  // One pass in query string order, so the Warnings keep it.
  for (const [key, value] of search) {
    if (!key.startsWith("@")) {
      if (viewParamNames.includes(key)) {
        // S80: a View parameter given twice has no single value.
        if (Object.hasOwn(viewParams, key)) throw failure(400, "INVALID_INPUT", `the View parameter ${key} is given more than once`, "HTTP_VIEW_PARAM_VALUES");
        define(viewParams, key, viewParamValue(server, key, value));
        continue;
      }
      if (searches) conditions = true;
      // HTTP_CONDITIONS_BY_ID; also on create and clone, which have no Search Query either (S28).
      else report("CONDITION_IGNORED", key, `the condition ${key} was ignored: the operation has no Search Query`);
      continue;
    }
    if (key === "@q") {
      if (searches) conditions = true;
      // The Search Query of an operation that has none: ignored like a Parameter the operation does not recognize (S28).
      else report("PARAM_IGNORED", key, `the parameter ${key} was ignored: the operation has no Search Query`);
      continue;
    }
    if (!controls.includes(key)) {
      // HTTP_UNKNOWN_CONTROL (Base PARAM_CUSTOM_UNKNOWN): the key as written.
      report("PARAM_IGNORED", key, `the parameter ${key} is neither a control parameter nor a Custom Parameter and was ignored`);
      continue;
    }
    // A control parameter given twice has no single value (D95).
    if (given.has(key)) throw failure(400, "INVALID_INPUT", `the parameter ${key} is given more than once`, "HTTP_PARAM_VALUES");
    given.add(key);
    if (Object.hasOwn(INTEGER_CONTROLS, key)) {
      const number = decimal(value);
      // HTTP_PARAM_VALUES: the form only; ranges (`@page` from 1, `@limit` from 1) are the engine's PARAM rules.
      if (number === undefined) throw failure(400, "INVALID_INPUT", `the parameter ${key} must be a decimal integer`, "HTTP_PARAM_VALUES");
      params[INTEGER_CONTROLS[key as keyof typeof INTEGER_CONTROLS]] = number;
    } else if (Object.hasOwn(textControls, key)) {
      params[textControls[key]!] = value;
    } else if (Object.hasOwn(booleanControls, key)) {
      // HTTP_PARAM_VALUES: exactly `true` or `false`; whether the Parameter applies (only `@schema`) is the engine's.
      if (value !== "true" && value !== "false") throw failure(400, "INVALID_INPUT", `the parameter ${key} must be true or false`, "HTTP_PARAM_VALUES");
      params[booleanControls[key]!] = value === "true";
    } else {
      params.custom ??= {};
      define(params.custom, key.slice(1), value);
    }
  }

  if (!searches) return { filter: null, params, viewParams };
  let filter: Filter;
  try {
    // UnQuery section 4: conditions and `@q` combined with `and`; `controls` keeps the known `@` keys apart, `ignore`
    // the View parameters (HTTP_VIEW_PARAMS).
    filter = parseQueryString(search, { controls, ignore: viewParamNames, ecson: server.codec }).filter;
  } catch (error) {
    if (error instanceof UnQueryError) {
      const mapped = mapUnQueryError(error);
      throw new Failure(mapped, errorStatus(mapped, { adapter: true })); // HTTP_ERROR_STATUS
    }
    throw error;
  }
  return { filter: conditions ? filter : null, params, viewParams };
}

// ---------------------------------------------------------------------------------------------------------------------
// Header fields (HTTP section 4)

function readHeaders(headers: Headers, operation: OperationName, params: Params, metadata: boolean): Meta {
  const meta: Meta = {};
  // HTTP_ACCEPT_WEIGHT; no field means nothing declared (HTTP_ACCEPT_ECSON_DEFAULT, META_RES_FALLBACK).
  const accept = parseAccept(headers.get("accept"));
  if (accept.length > 0) meta.accept = accept;
  // HTTP_PREFER, HTTP_PREFER_ALLOW.
  const prefer = parsePrefer(headers.get("prefer"));
  if (prefer.return !== undefined) meta.returnPreference = prefer.return;
  if (prefer.handling === "strict") meta.strict = prefer.allow === undefined ? { strict: true } : { strict: true, allow: prefer.allow };
  else if (prefer.handling === "lenient") meta.strict = { strict: false };
  // HTTP_CRUD_REQUIRE: malformed is INVALID_INPUT (decodeSpecs), the ranges are negotiated by the engine.
  const require = headers.get("crud-require");
  if (require !== null) {
    try {
      meta.require = decodeSpecs(require);
    } catch (error) {
      if (error instanceof CrudError) throw new Failure(error, 400);
      throw error;
    }
  }
  // HTTP_CORRELATION_ID, HTTP_TRACEPARENT.
  const correlationId = correlationIdOf(headers);
  if (correlationId !== undefined) meta.correlationId = correlationId;
  // HTTP_EXPECT_MATCH: passed on every operation; the engine ignores it, with PARAM_IGNORED, where it has no meaning.
  const expect = headers.get("expect-match");
  if (expect !== null) {
    const number = decimal(expect);
    if (number === undefined) throw failure(400, "INVALID_INPUT", "Expect-Match must be a decimal integer", "HTTP_EXPECT_MATCH");
    params.expectMatch = number;
  }
  readIfMatch(headers.get("if-match"), operation, params, metadata);
  return meta;
}

/** The writes `If-Match` applies to: `PATCH`, `PUT` and `DELETE` on `/:collection/:id` and `/:collection`. */
const CONDITIONAL_WRITES: ReadonlySet<OperationName> = new Set(["patchById", "patchByQuery", "replaceById", "replaceByQuery", "deleteById", "deleteByQuery"]);

/**
 * `If-Match` (D125). `*` exactly is HTTP_DENY_UPSERT on `PUT /:collection/:id` and ignored elsewhere. With the Metadata
 * extension, entity tags on the conditional writes are the expected hashes (HTTP_META_IF_MATCH, META_DOC_CONDITIONAL):
 * the hashes the opaque values of the strong tags stand for (`entityTagHashes`: the suffix of HTTP_META_ETAG is
 * ignored, S47), always a list, since `If-Match` uses the strong comparison (RFC 9110 section
 * 13.1.1) and a weak tag never matches; a list of weak tags only is `[]`, which never matches either, and a missing
 * Resource fails too (HTTP_IF_MATCH_MISSING, checked by the extension). A malformed field is 400. Without Metadata
 * there are no entity tags: the field is not read here, and `toOperationRequest` fails a conditional write whose field
 * is not `*` once the request is read (HTTP_IF_MATCH_NO_TAGS, S48).
 */
function readIfMatch(field: string | null, operation: OperationName, params: Params, metadata: boolean): void {
  if (field === null) return;
  if (!metadata || !CONDITIONAL_WRITES.has(operation)) {
    if (operation === "replaceById" && field === "*") params.denyUpsert = true;
    return;
  }
  const tags = parseEntityTags(field);
  if (tags === undefined) throw failure(400, "INVALID_INPUT", "If-Match must be * or a list of entity tags", "HTTP_META_IF_MATCH");
  if (tags === "*") {
    if (operation === "replaceById") params.denyUpsert = true;
    return;
  }
  // HTTP_META_IF_MATCH (S47): a tag with a representation suffix matches the hash whatever the representation.
  params.ifMatch = tags.filter((tag) => !tag.weak).flatMap((tag) => entityTagHashes(tag.opaque));
}

/** `If-None-Match` of a `get` by ID with the Metadata extension (HTTP_META_IF_NONE_MATCH); a malformed field is ignored (RFC 9110 section 13.1.2). */
function readIfNoneMatch(field: string | null): "*" | string[] | undefined {
  if (field === null) return undefined;
  const tags = parseEntityTags(field);
  if (tags === undefined || tags === "*") return tags;
  return tags.flatMap((tag) => entityTagHashes(tag.opaque)); // the suffix is ignored, as for If-Match (S47)
}

// ---------------------------------------------------------------------------------------------------------------------
// Bodies (HTTP_CONTENT_TYPE, HTTP_PLAIN_JSON, HTTP_JSON5_INPUT, HTTP_PATCH_ECSON)

const ECSON_TYPE = "application/vnd.ecson+json";
const JSON_TYPE = "application/json";

const RESOURCE_BODIES: ReadonlySet<OperationName> = new Set(["create", "replaceById", "replaceByQuery"]);
const PATCH_BODIES: ReadonlySet<OperationName> = new Set(["patchById", "patchByQuery", "clone"]);

/** The media type of `Content-Type`, lowercased, without parameters; "" when absent. */
function mediaType(headers: Headers): string {
  return (headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
}

function unsupportedType(type: string, accepted: readonly string[], extra: Record<string, string> = {}, rule = "HTTP_CONTENT_TYPE"): Failure {
  const label = type === "" ? "a request body without Content-Type" : `the media type ${type}`;
  // RFC 9110 section 15.5.16: `Accept` in a 415 lists the media types the request could have used.
  return failure(415, "NEGOTIATION", `${label} is not accepted here; use ${accepted.join(", ")}`, rule, { Accept: accepted.join(", "), ...extra });
}

/** The patch media types the Server reads: the plain JSON ones always, the ECSON ones unless turned off (HTTP_PATCH_ECSON). */
function patchTypes(server: CrudServer, ecsonPatch: boolean): string[] {
  const types = [JSON_PATCH_TYPE, MERGE_PATCH_TYPE];
  // D115: ECSON patches need the Server's ECSON Representation, whose codec decodes them.
  if (ecsonPatch && server.description.representations.includes("ecson")) types.push(ECSON_JSON_PATCH_TYPE, ECSON_MERGE_PATCH_TYPE);
  return types;
}

/**
 * HTTP_PATCH_ECSON: a tree of an ECSON patch to host values with the Server's codec, as MCP does under MCP_ARGS_ECSON
 * (`decodePatch`, D115). A tree ECSON cannot read is a malformed patch, 400 INVALID_PATCH with its `ecsonCode`.
 */
function decodedPatch(server: CrudServer, patch: NonNullable<OperationRequest["patch"]>): NonNullable<OperationRequest["patch"]> {
  return decodePatch(patch, (tree, what) => {
    try {
      return server.codec.decode(tree as JsonValue);
    } catch (error) {
      if (error instanceof EcsonError) {
        const message = `${what} cannot be read as ECSON: ${error.message}`;
        throw new Failure(new CrudError("INVALID_PATCH", message, { rule: "HTTP_PATCH_ECSON", data: { ecsonCode: error.code }, cause: error }), 400);
      }
      throw error;
    }
  });
}

/** UTF-8 text of a body (RFC 8259 section 8.1); invalid UTF-8 is unparseable text, failing with `invalid`. */
function utf8(bytes: Uint8Array, invalid: (message: string) => Failure): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid("the body is not valid UTF-8");
  }
}

/**
 * `invalid` with `ecsonCode: "DEPTH_LIMIT"` in its Problem, as the ECSON parser's own depth failure (D108). A Resource
 * body cites REPR_DEPTH_LIMIT; a patch keeps the INVALID_PATCH rule of its media type, since the patch document itself
 * is refused, not a Resource.
 */
function tooDeep(invalid: (message: string) => Failure, message: string, cause?: unknown): Failure {
  const result = invalid(message);
  const rule = result.error.code === "INVALID_INPUT" ? "REPR_DEPTH_LIMIT" : result.error.rule;
  return new Failure(new CrudError(result.error.code, result.error.message, { rule, data: { ecsonCode: "DEPTH_LIMIT" }, cause }), result.status);
}

/**
 * Parses JSON (or JSON5) text with `parse`; ECSON and JSON syntax errors fail with `invalid`. The parsed tree may nest
 * at most DEPTH_LIMIT levels, the limit an ECSON body is parsed with (D108): plain JSON and patch bodies get the same
 * bound, checked with an iterative walk. A parser that still runs out of stack is a body nesting too deep, too.
 */
function parsed(parse: () => unknown, invalid: (message: string) => Failure): unknown {
  let value: unknown;
  try {
    value = parse();
  } catch (error) {
    if (error instanceof RangeError) throw tooDeep(invalid, "the body cannot be read: it nests too deep");
    if (error instanceof EcsonError && error.code === "DEPTH_LIMIT") throw tooDeep(invalid, `the body cannot be read: ${error.message}`, error);
    if (error instanceof EcsonError || error instanceof SyntaxError) {
      const result = invalid(`the body cannot be read: ${error.message}`);
      if (error instanceof EcsonError) {
        throw new Failure(new CrudError(result.error.code, result.error.message, { rule: result.error.rule, data: { ecsonCode: error.code }, cause: error }), result.status);
      }
      throw result;
    }
    throw error;
  }
  if (exceedsDepth(value, DEPTH_LIMIT)) throw tooDeep(invalid, `the body cannot be read: nesting deeper than ${DEPTH_LIMIT}`);
  return value;
}

/**
 * Reads the body into `op`. Returns the Representation the Subject was read in (REPR_PLAIN_JSON, HTTP_PLAIN_JSON):
 * `json` for `application/json` and the plain patch types, `ecson` for the ECSON ones (HTTP_PATCH_ECSON). It becomes
 * `meta.input` (D151); undefined without a Subject body (no body, or the Search Query of a `QUERY`).
 */
async function readBody(server: CrudServer, request: Request, op: OperationRequest, filter: Filter | null, options: HttpOptions): Promise<Representation | undefined> {
  const json5 = options.json5 ?? true;
  const method = request.method;
  // GET and DELETE: a body has no meaning (RFC 9110 sections 9.3.1 and 9.3.5) and is not read, not even consumed (D95).
  if (method !== "QUERY" && !RESOURCE_BODIES.has(op.operation) && !PATCH_BODIES.has(op.operation)) return undefined;
  const bytes = request.body === null ? new Uint8Array() : new Uint8Array(await request.arrayBuffer());
  const type = mediaType(request.headers);

  if (method === "QUERY") {
    // HTTP_QUERY_METHOD: the Search Query is the body, labeled with its format (HTTP_CONTENT_TYPE).
    if (bytes.length === 0) throw failure(400, "INVALID_INPUT", "a QUERY request needs a Search Query in its body", "HTTP_QUERY_METHOD");
    const formats = server.description.queryFormats;
    const format = formats.find((f) => f.toLowerCase() === type);
    if (format === undefined) throw unsupportedType(type, formats);
    const text = utf8(bytes, (message) => failure(400, "INVALID_INPUT", message, "SUB_SEARCH_QUERY"));
    // The conditions of the query string are combined with the body with `and` (HTTP_QUERY_METHOD, D87).
    op.query = filter === null ? { format, text } : { format, text, and: filter };
    return undefined;
  }

  if (RESOURCE_BODIES.has(op.operation)) {
    if (bytes.length === 0) throw failure(400, "INVALID_INPUT", "the request needs a body with the Resource", "HTTP_CONTENT_TYPE");
    // HTTP_PLAIN_JSON: the Server's Resource Representations, each with its media type.
    const representations = server.description.representations;
    const accepted = representations.flatMap((r) => (r === "ecson" ? [ECSON_TYPE] : r === "json" ? [JSON_TYPE] : []));
    if (!accepted.includes(type)) throw unsupportedType(type, accepted);
    const invalid = (message: string): Failure => failure(400, "INVALID_INPUT", message, "REPR_JSON");
    const text = utf8(bytes, invalid);
    // ECSON decodes typed values with the Server's codec; plain JSON never does (REPR_PLAIN_JSON, PLAIN_FORM_READ).
    const value = parsed(() => (type === ECSON_TYPE ? server.codec.parse(text, { json5 }) : parsePlain(text, { json5 })), invalid);
    // SUB_RESOURCES_CREATE: an object is one Resource, an array a list; other values are left to the engine.
    if (op.operation === "create") op.resources = value as OperationRequest["resources"];
    else op.resource = value as OperationRequest["resource"];
    return type === ECSON_TYPE ? "ecson" : "json";
  }

  if (PATCH_BODIES.has(op.operation)) {
    if (bytes.length === 0) {
      // HTTP_CLONE: the patch of a clone is optional.
      if (op.operation === "clone") return undefined;
      throw failure(400, "INVALID_INPUT", "the request needs a body with the patch", "HTTP_CONTENT_TYPE");
    }
    const accepted = patchTypes(server, options.ecsonPatch ?? true);
    const ecson = type === ECSON_JSON_PATCH_TYPE || type === ECSON_MERGE_PATCH_TYPE;
    if (!accepted.includes(type)) {
      // RFC 5789 section 2.2: a 415 for a patch also lists the patch types in `Accept-Patch`. An ECSON patch type the
      // Server does not read fails NEGOTIATION under its own rule (HTTP_PATCH_ECSON).
      throw unsupportedType(type, accepted, { "Accept-Patch": accepted.join(", ") }, ecson ? "HTTP_PATCH_ECSON" : "HTTP_CONTENT_TYPE");
    }
    const jsonPatch = type === JSON_PATCH_TYPE || type === ECSON_JSON_PATCH_TYPE;
    const rule = jsonPatch ? "SUB_JSON_PATCH" : "SUB_MERGE_PATCH";
    const invalid = (message: string): Failure => failure(400, "INVALID_PATCH", message, rule);
    const text = utf8(bytes, invalid);
    // The patch is parsed as plain JSON (JSON5 when enabled) in every type; only the ECSON types then decode the
    // Merge Patch document or the `value` members of JSON Patch operations (HTTP_PATCH_ECSON, D115). The plain types
    // are never decoded (REPR_PLAIN_JSON, D84).
    const tree = parsed(() => parsePlain(text, { json5 }), invalid);
    let patch: NonNullable<OperationRequest["patch"]> = jsonPatch ? { type: "json-patch", ops: tree } : { type: "merge-patch", doc: tree };
    if (ecson) patch = decodedPatch(server, patch);
    try {
      // D34: the whole document is validated before the engine, so a malformed patch is 400 (HTTP_ERROR_STATUS) and
      // the engine's INVALID_PATCH means a patch that cannot be applied (422).
      if (patch.type === "json-patch") validateJsonPatch(patch.ops);
      else validateMergePatch(patch.doc);
    } catch (error) {
      if (error instanceof CrudError) throw new Failure(error, 400);
      throw error;
    }
    op.patch = patch;
    return ecson ? "ecson" : "json";
  }
  return undefined;
}

/**
 * HTTP_SCHEMA_RAW (D151): a `get` of `@schema` whose `Accept` asks for `application/schema+json` reads the compiled
 * schema: `params.compiled`, and plain JSON as the Output Representation (the response is built from the annotation).
 */
function readRawSchema(server: CrudServer, request: Request, route: Route, operation: OperationName, params: Params, meta: Meta): void {
  if (operation !== "get" || route.collection !== "@schema" || !server.description.extensions.includes("schema")) return;
  if (!prefersSchemaJson(request.headers.get("accept"))) return;
  params.compiled = true;
  meta.accept = [{ value: "json", q: 1 }];
}

/**
 * HTTP_VIEW_SCHEMA_RAW (D163): a `get` of a View (`/:collection/@views/:view`) whose `Accept` asks for
 * `application/schema+json` sets `params.compiledViews` (the engine then annotates the compiled `params` and `schema`
 * of the View) and plain JSON as the Output Representation; the response sends only the compiled `schema` of that
 * annotation (response.ts).
 */
function readRawViewSchema(server: CrudServer, request: Request, route: Route, operation: OperationName, params: Params, meta: Meta): void {
  if (operation !== "get" || !server.description.extensions.includes("views")) return;
  const [slug, reserved, ...rest] = route.collection.split("/");
  if (reserved !== "@views" || rest.length > 0 || !isSlug(slug as string)) return;
  if (!prefersSchemaJson(request.headers.get("accept"))) return;
  params.compiledViews = true;
  meta.accept = [{ value: "json", q: 1 }];
}

// ---------------------------------------------------------------------------------------------------------------------
// Views (HTTP_PATH_VIEW_PRECEDENCE, D163)

/** The View a request runs, and the names of its parameters (HTTP_VIEW_PARAMS). */
interface ViewMatch {
  collection: string;
  view: string;
  paramNames: string[];
}

/**
 * HTTP_PATH_VIEW_PRECEDENCE (D163): with the Views extension, `GET`, `HEAD` and `QUERY` on `/:collection/:segment` first
 * ask the engine for the View of that name, a `get` of `<collection>/@views` limited to `_id` and `params`. Only a
 * success makes the request `listByView`; any failure (NOT_FOUND, ACCESS_DENIED from `authorize`, ...) keeps the
 * Resource ID reading. The lookup carries the host's meta (`HttpOptions.meta`, its principal) and the request's
 * Correlation ID. Nothing of the lookup (its Warnings, its Operation Metadata) reaches the response.
 */
async function viewOf(server: CrudServer, method: string, pathname: string, options: HttpOptions, schema: boolean, meta: Meta): Promise<ViewMatch | undefined> {
  if (!server.description.extensions.includes("views")) return undefined;
  const candidate = viewCandidate(method, pathname, { ...options, schema });
  if (candidate === undefined) return undefined;
  const { collection, view } = candidate;
  const lookup: OperationRequest = { operation: "get", collection: `${collection}/@views`, id: view, params: { fields: ["_id", "params"] } };
  if (Object.keys(meta).length > 0) lookup.meta = meta;
  const found = await server.execute(lookup);
  if (!found.ok || !isPlainObject(found.resources)) return undefined;
  const declared = found.resources.params;
  // VIEW_PARAMS: `params.properties` names the parameters; a View without `params` declares none.
  const properties = isPlainObject(declared) ? declared.properties : undefined;
  return { collection, view, paramNames: isPlainObject(properties) ? Object.keys(properties) : [] };
}

// ---------------------------------------------------------------------------------------------------------------------

/** The response of an early failure: Problem Details, plus `CRUD-Specs` and the request's Correlation ID if any. */
function earlyResponse(server: CrudServer, request: Request, failed: Failure): Response {
  const headers: Record<string, string> = { ...failed.headers };
  // HTTP_CRUD_SPECS: the versions the Server would answer with when the request declares no requirement.
  headers["CRUD-Specs"] = encodeSpecs(negotiateSpecs(server.description.specs));
  const correlationId = correlationIdOf(request.headers);
  if (correlationId !== undefined) headers["Correlation-ID"] = correlationId; // HTTP_CORRELATION_ID
  return problemResponse(failed.error, failed.status, headers);
}

/**
 * Maps `request` to the operation it asks for (HTTP sections 2 to 4), reading its path, query string, header fields and
 * body. Protocol failures found on the way are responses (`kind: "response"`); Warnings found while reading the request
 * (HTTP_UNKNOWN_CONTROL, HTTP_CONDITIONS_BY_ID) go to `operation.warnings` (D85). `CONDITION_IGNORED` must be registered
 * on the server (`server.registerProtocol(HTTP_PROTOCOL)`) before such an operation runs.
 */
export async function toOperationRequest(server: CrudServer, request: Request, options: HttpOptions = {}): Promise<HttpRequestMapping> {
  const url = new URL(request.url);
  try {
    // HTTP_SCHEMA_ALIAS (D151): `/:collection/@schema` is an endpoint only when the Server supports Schema.
    const schema = server.description.extensions.includes("schema");
    const routed = routeOf(request.method, url.pathname, { ...options, schema });
    const host: Partial<Meta> = options.meta === undefined ? {} : await options.meta(request); // D163
    const correlationId = correlationIdOf(request.headers);
    const view = await viewOf(server, request.method, url.pathname, options, schema, { ...host, ...(correlationId !== undefined ? { correlationId } : {}) });
    if (!routed.ok && view === undefined) throw new Failure(routed.error, routed.status, routed.allow === undefined ? {} : { Allow: routed.allow.join(", ") });
    let name: OperationName;
    let route: Route;
    if (view !== undefined) {
      name = "listByView";
      route = { collection: view.collection, view: view.view };
    } else {
      ({ operation: name, route } = routed as Extract<typeof routed, { ok: true }>);
    }

    const op: OperationRequest = { operation: name, collection: route.collection };
    if (route.id !== undefined) op.id = route.id;
    if (route.view !== undefined) op.view = route.view; // SUB_VIEW
    const warnings: Warning[] = [];
    const { filter, params, viewParams } = readQueryString(server, url.searchParams, name, warnings, view?.paramNames);
    if (Object.keys(viewParams).length > 0) op.viewParams = viewParams; // HTTP_VIEW_PARAMS
    // D125: the header fields of HTTP section 4.6 are read only when the Server supports the Metadata extension.
    const metadata = server.description.extensions.includes("metadata");
    const meta = readHeaders(request.headers, name, params, metadata);
    const ifNoneMatch = metadata && name === "get" ? readIfNoneMatch(request.headers.get("if-none-match")) : undefined;

    if (SEARCHES.has(name) && request.method !== "QUERY") {
      // HTTP_BYQUERY_FILTER_REQUIRED: every Resource needs the explicit empty filter `@q={}`.
      if (filter === null && WRITES_BY_QUERY.has(name)) {
        throw failure(400, "INVALID_INPUT", "a write on the Collection needs a condition; send @q={} to affect every Resource", "HTTP_BYQUERY_FILTER_REQUIRED");
      }
      op.query = filter === null ? null : { filter }; // D87: the adapter's model
    }
    readRawSchema(server, request, route, name, params, meta);
    readRawViewSchema(server, request, route, name, params, meta);
    const input = await readBody(server, request, op, filter, options);
    // HTTP_IF_MATCH_NO_TAGS (S48, RFC 9110 sections 13.1.1, 13.2.1, 13.2.2): no entity tags without Metadata, so a list
    // is false; evaluated after the checks of the request above, so their errors prevail.
    const ifMatch = request.headers.get("if-match");
    if (!metadata && CONDITIONAL_WRITES.has(name) && ifMatch !== null && ifMatch.trim() !== "*") {
      throw failure(412, "PRECONDITION_FAILED", "the Server has no entity tags, so a list in If-Match is false", "HTTP_IF_MATCH_NO_TAGS");
    }
    // D151: how the Subject was read, for the extensions (`HookCtx.input`); the engine ignores it where none uses it.
    if (input !== undefined) meta.input = input;

    if (Object.keys(params).length > 0) op.params = params;
    // D172 item 1: the Client's declaration, read only when the Server supports the Async extension (D100).
    const declaration = supportsAsync(server) ? asyncDeclarationOf(request.headers) : undefined;
    if (declaration?.declared !== undefined) meta.async = declaration.declared;
    const merged: Meta = { ...host, ...meta }; // the request's own readings win over the host's
    if (Object.keys(merged).length > 0) op.meta = merged;
    if (warnings.length > 0) op.warnings = warnings;
    const mapped: Extract<HttpRequestMapping, { kind: "operation" }> = { kind: "operation", operation: op, route, url, ...(ifNoneMatch === undefined ? {} : { ifNoneMatch }) };
    // D173 item 1 (S92): the callback URLs, checked before anything runs when the operation may run asynchronously: the
    // Client declared it (an async-only operation without a declaration is 400, S90, S96). On a run that turns out
    // synchronous they are ignored; an unacceptable one is still 400, since the mode is known only once it runs.
    if (declaration?.declared !== undefined && options.callbacks !== undefined) {
      const targets = callbackTargetsOf(request.headers, options.callbacks);
      if (targets instanceof CrudError) throw new Failure(targets, 400);
      if (targets.success !== undefined || targets.failure !== undefined) mapped.callbacks = targets;
    }
    if (declaration !== undefined) {
      if (declaration.respondAsync) mapped.respondAsync = true;
      if (declaration.expect) mapped.expect = true;
      // D172 item 2: what the state keeps to render the completed response again; set for every operation, since an
      // async-only one runs asynchronously without any declaration (ASYNC_SERVER_MATRIX).
      op.meta = { ...op.meta, asyncContext: asyncContextOf(request.method, mapped) };
    }
    return mapped;
  } catch (error) {
    if (error instanceof Failure) return { kind: "response", response: earlyResponse(server, request, error), error: error.error };
    throw error;
  }
}
