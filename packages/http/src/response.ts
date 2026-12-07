// The response half of the HTTP adapter (design 8.1): the core's `OperationResult` to a Web Fetch `Response`, with the
// status (HTTP section 2.6, section 5), the header fields of section 4 and the body.

import { CrudError } from "@crud-api/core";
import type { CrudServer, OperationName, OperationResult, OperationState, ResultMeta, Warning } from "@crud-api/core";
import { serializeList, Token } from "structured-headers";
import { encodeSpecs, encodeWarnings, formatEntityTag, formatLinks, formatPreferenceApplied, isEntityTagText, representationTag, SCHEMA_JSON_TYPE } from "./headers.ts";
import type { EntityTagRepresentation } from "./headers.ts";
import { operationUrl, pendingBody } from "./async.ts";
import { problemResponse } from "./problem.ts";
import { HTTP_PROTOCOL } from "./request.ts";
import type { HttpOptions, HttpRequestMapping } from "./request.ts";
import { errorStatus, retryAfterOf } from "./status.ts";

type Mapped = Extract<HttpRequestMapping, { kind: "operation" }>;

const ECSON_TYPE = "application/vnd.ecson+json";
const JSON_TYPE = "application/json";

// HTTP_WARNING_DATA (D98, S33): the HTTP names of the Base Parameters the engine names in a Warning's `parameter`.
const PARAMETER_NAMES: Readonly<Record<string, string>> = {
  fields: "@fields",
  expand: "@expand", // REL_EXPAND (D134)
  derive: "@derive", // HTTP_SCHEMA_DERIVE (D151)
  sort: "@sort",
  page: "@page",
  offset: "@offset",
  cursor: "@cursor",
  limit: "@limit",
  expectMatch: "Expect-Match", // HTTP_EXPECT_MATCH
  denyUpsert: "If-Match", // HTTP_DENY_UPSERT
  ifMatch: "If-Match", // HTTP_META_IF_MATCH (D125)
};

/**
 * Warnings as the HTTP Client knows them (D98): the `parameter` of an engine Warning that names a Base Parameter
 * becomes its HTTP name, and one that names a Custom Parameter becomes `@name` (HTTP_CUSTOM_PARAMS). The adapter's own
 * Warnings already carry HTTP names: its `PARAM_IGNORED` values start with `@` and are never renamed, and the codes of
 * the HTTP specification (`CONDITION_IGNORED`, whose `parameter` is a condition key) are left as they are, so no
 * Warning is renamed twice and `?limit=1` (a condition) stays `limit`.
 */
export function httpWarnings(server: CrudServer, warnings: readonly Warning[]): Warning[] {
  const custom = server.description.customParams;
  return warnings.map((warning) => {
    const parameter = warning.parameter;
    if (typeof parameter !== "string" || parameter.startsWith("@") || HTTP_PROTOCOL.warningCodes.includes(warning.code)) return warning;
    const renamed = Object.hasOwn(PARAMETER_NAMES, parameter) ? PARAMETER_NAMES[parameter] : custom.includes(parameter) ? `@${parameter}` : undefined;
    return renamed === undefined ? warning : { ...warning, parameter: renamed };
  });
}

// SF Token (RFC 9651 section 3.3.4): what a media type of `Accept-Query` must be to be sent.
const SF_TOKEN = /^[A-Za-z*][!#$%&'*+\-.^_`|~0-9A-Za-z:/]*$/;

/** The `Accept-Query` field (HTTP_ACCEPT_QUERY, RFC 10008): an SF List of Tokens, the Server's Search Query formats. */
function acceptQuery(formats: readonly string[]): string {
  return serializeList(formats.filter((format) => SF_TOKEN.test(format)).map((format) => [new Token(format), new Map()]));
}

/** Header fields of every response of an operation the engine ran (section 4), success or failure. */
function commonHeaders(server: CrudServer, mapped: Mapped, meta: ResultMeta, options: HttpOptions, sendWarnings: readonly Warning[]): Headers {
  const headers = new Headers();
  headers.set("CRUD-Specs", encodeSpecs(meta.specs)); // HTTP_CRUD_SPECS
  headers.set("Correlation-ID", meta.correlationId); // HTTP_CORRELATION_ID
  const warning = encodeWarnings(httpWarnings(server, sendWarnings));
  if (warning !== "") headers.set("Warning", warning); // HTTP_WARNING
  // HTTP_COUNTS: decimal integers, when the engine reports them.
  if (typeof meta.matchedCount === "number") headers.set("Matched-Count", String(meta.matchedCount));
  if (typeof meta.modifiedCount === "number") headers.set("Modified-Count", String(meta.modifiedCount));
  // HTTP_ACCEPT_QUERY: on `/:collection`, where `QUERY` is routed.
  if (mapped.route.id === undefined && options.queryMethod !== false) {
    const field = acceptQuery(server.description.queryFormats);
    if (field !== "") headers.set("Accept-Query", field);
  }
  return headers;
}

/** The `handling` preference the request sent, as it was applied (HTTP_PREFERENCE_APPLIED). */
function handlingOf(mapped: Mapped): string | undefined {
  const strict = mapped.operation.meta?.strict;
  return strict === undefined ? undefined : strict.strict ? "strict" : "lenient";
}

function failureResponse(server: CrudServer, mapped: Mapped, result: Extract<OperationResult, { ok: false }>, options: HttpOptions): Response {
  let error = result.error;
  const status = errorStatus(error, { expect: mapped.expect === true }); // HTTP_ERROR_STATUS, HTTP_ASYNC_417
  // HTTP_STRICT_WARNINGS: the failing Warnings travel in the body's `warnings`, with HTTP names; the engine already
  // left them out of `meta.warnings`, which keeps only the Warnings the Client allowed (D98).
  const strict = error.code === "STRICT_WARNINGS";
  if (strict && Array.isArray(error.data.warnings)) {
    const data = { ...error.data, warnings: httpWarnings(server, error.data.warnings as Warning[]) };
    error = new CrudError(error.code, error.message, { ...(error.rule === undefined ? {} : { rule: error.rule }), ...(error.target === undefined ? {} : { target: error.target }), data });
  }
  const headers = commonHeaders(server, mapped, result.meta, options, result.meta.warnings);
  // HTTP_ERROR_STATUS: a Data source unavailable for a known time (D96).
  const retryAfter = retryAfterOf(error);
  if (status === 503 && retryAfter !== undefined) headers.set("Retry-After", String(retryAfter));
  // HTTP_PREFERENCE_APPLIED: a strict failure applied `handling=strict`; other failures applied nothing (D98).
  const handling = handlingOf(mapped);
  if (strict && handling !== undefined) headers.set("Preference-Applied", formatPreferenceApplied({ handling }) as string);
  return problemResponse(error, status, headers); // HTTP_ERROR_BODY
}

// HTTP_LOCATION, HTTP_CLONE: writes whose Subject is one Resource (`create` only with one Resource object). Deletes
// are not here: after them the URL names no Resource (S34).
const SINGLE_WRITES: ReadonlySet<OperationName> = new Set(["clone", "patchById", "replaceById"]);

function basePathOf(options: HttpOptions): string {
  return (options.basePath ?? "").replace(/\/+$/, "");
}

/** A Collection as a path: reserved segments keep their literal `@` (HTTP_PATH_RESERVED), the rest is encoded. */
function collectionPath(collection: string): string {
  return collection
    .split("/")
    .map((segment) => (segment.startsWith("@") ? `@${encodeURIComponent(segment.slice(1))}` : encodeURIComponent(segment)))
    .join("/");
}

/** The URL of the written Resource (HTTP_LOCATION): absolute, on the request's origin (D98). */
function resourceUrl(mapped: Mapped, id: string, options: HttpOptions): string {
  // HTTP_PATH_ID_ENCODING: the whole ID is one segment, `/` and `@` included.
  return `${mapped.url.origin}${basePathOf(options)}/${collectionPath(mapped.route.collection)}/${encodeURIComponent(id)}`;
}

/** The success status (HTTP_SUCCESS_STATUS, HTTP_UPSERTED). */
function successStatus(operation: OperationName, resources: unknown, meta: ResultMeta): number {
  if (operation === "get" || operation === "list" || operation === "listByView") return 200; // D163: listByView is a list
  if (operation === "create" || operation === "clone") return 201;
  if (operation === "replaceById" && meta.upserted === true) return 201; // HTTP_UPSERTED
  return resources === null ? 204 : 200;
}

const PAGINATION_KEYS: ReadonlySet<string> = new Set(["@page", "@offset", "@cursor"]);

/** A query string key as `URLSearchParams` reads it; a malformed escape is compared as written. */
function decodedKey(pair: string): string {
  const eq = pair.indexOf("=");
  const key = (eq < 0 ? pair : pair.slice(0, eq)).replace(/\+/g, " ");
  try {
    return decodeURIComponent(key);
  } catch {
    return key;
  }
}

/**
 * The request URL with its pagination parameter replaced by `key=value` (HTTP_PAGINATION_LINKS): `@page`, `@offset` and
 * `@cursor` are removed, the new one takes the place of the first of them (or goes last), and every other parameter
 * stays as the Client wrote it (D98).
 */
function pageUrl(url: URL, key: string, value: string): string {
  const pairs = url.search.length > 1 ? url.search.slice(1).split("&") : [];
  const kept: string[] = [];
  let at = -1;
  for (const pair of pairs) {
    if (PAGINATION_KEYS.has(decodedKey(pair))) {
      if (at < 0) at = kept.length;
    } else kept.push(pair);
  }
  const replacement = `${key}=${encodeURIComponent(value)}`;
  if (at < 0) kept.push(replacement);
  else kept.splice(at, 0, replacement);
  return `${url.origin}${url.pathname}?${kept.join("&")}`;
}

/**
 * The `Link` field of a `list` page (HTTP_PAGINATION_LINKS, D98). Cursor pages: `next` with the next cursor, when there
 * is one. Offset pages, in the style of the request (`@page` keeps `@page`, otherwise `@offset`): `next` when there is a
 * next page, `prev` when the page does not start at 0, `first` always and `last` when the Matched Count is known. A
 * page without a limit is the whole result: no links.
 */
function paginationLinks(mapped: Mapped, meta: ResultMeta): string | null {
  const url = mapped.url;
  const links: { rel: string; url: string }[] = [];
  if (meta.nextCursor !== undefined) {
    // PAGINATION_CURSOR: no `next` link means no next page.
    if (typeof meta.nextCursor === "string") links.push({ rel: "next", url: pageUrl(url, "@cursor", meta.nextCursor) });
    return links.length === 0 ? null : formatLinks(links);
  }
  const limit = meta.limit;
  if (typeof limit !== "number") return null;
  const params = mapped.operation.params ?? {};
  const total = meta.matchedCount;
  if (params.page !== undefined) {
    const page = params.page;
    const at = (n: number): string => pageUrl(url, "@page", String(n));
    if (meta.hasNext === true) links.push({ rel: "next", url: at(page + 1) });
    if (page > 1) links.push({ rel: "prev", url: at(page - 1) });
    links.push({ rel: "first", url: at(1) });
    if (typeof total === "number") links.push({ rel: "last", url: at(Math.max(1, Math.ceil(total / limit))) });
  } else {
    const offset = params.offset ?? 0;
    const at = (n: number): string => pageUrl(url, "@offset", String(n));
    if (meta.hasNext === true) links.push({ rel: "next", url: at(offset + limit) });
    if (offset > 0) links.push({ rel: "prev", url: at(Math.max(0, offset - limit)) });
    links.push({ rel: "first", url: at(0) });
    if (typeof total === "number") links.push({ rel: "last", url: at(total === 0 ? 0 : Math.floor((total - 1) / limit) * limit) });
  }
  return formatLinks(links);
}

// ---------------------------------------------------------------------------------------------------------------------
// Schema (HTTP section 7, D151)

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * HTTP_SCHEMA_DESCRIBEDBY: the `describedby` link of a `get` or `list` of a Collection with a registered schema, to
 * `/@schema/:collection`, absolute on the request's origin and under the base path like the pagination links of the same
 * field (D98). The engine says so with `meta.annotations.schema` (`{ collection, version }`).
 */
function describedBy(mapped: Mapped, meta: ResultMeta, options: HttpOptions): string | null {
  const schema = meta.annotations?.schema;
  if (!isObject(schema) || typeof schema.collection !== "string") return null;
  return formatLinks([{ rel: "describedby", url: `${mapped.url.origin}${basePathOf(options)}/@schema/${encodeURIComponent(schema.collection)}` }]);
}

/**
 * HTTP_VIEW_DESCRIBEDBY (D163): the `describedby` link of a `listByView` whose View has a `schema`, to
 * `/:collection/@views/:view`, absolute on the request's origin under the base path, as HTTP_SCHEMA_DESCRIBEDBY. The
 * engine says so with `meta.annotations.view` (`{ collection, name }`).
 */
function viewDescribedBy(mapped: Mapped, meta: ResultMeta, options: HttpOptions): string | null {
  const view = meta.annotations?.view;
  if (!isObject(view) || typeof view.collection !== "string" || typeof view.name !== "string") return null;
  const url = `${mapped.url.origin}${basePathOf(options)}/${collectionPath(`${view.collection}/@views`)}/${encodeURIComponent(view.name)}`;
  return formatLinks([{ rel: "describedby", url }]);
}

/**
 * HTTP_VIEW_SCHEMA_RAW (D163): for a `get` of a View that asked for its compiled schema (`params.compiledViews`), the
 * compiled `schema` from `meta.annotations.compiledViews` as plain JSON (the Server codec's `stringifyPlain`), `null`
 * when the View has no `schema` (the adapter's 404), undefined when the engine gave no annotation for it (the
 * ordinary response then).
 */
function rawViewSchema(server: CrudServer, mapped: Mapped, meta: ResultMeta): string | null | undefined {
  const { operation, id, params } = mapped.operation;
  if (operation !== "get" || params?.compiledViews !== true || id === undefined) return undefined;
  const compiled = meta.annotations?.compiledViews;
  if (!isObject(compiled) || !Object.hasOwn(compiled, id)) return undefined;
  const entry = compiled[id];
  if (!isObject(entry) || !Object.hasOwn(entry, "schema")) return null;
  return server.codec.stringifyPlain(entry.schema);
}

/** HTTP_VIEW_SCHEMA_RAW: a View without `schema` has no schema to send, NOT_FOUND with target `schema`. */
function noViewSchema(server: CrudServer, mapping: Mapped, meta: ResultMeta, options: HttpOptions): Response {
  const error = new CrudError("NOT_FOUND", `the View ${String(mapping.operation.id)} has no schema`, { target: "schema", rule: "HTTP_VIEW_SCHEMA_RAW" });
  const headers = commonHeaders(server, mapping, meta, options, meta.warnings);
  headers.set("Vary", "Accept"); // HTTP_VARY_ACCEPT: another Accept would have read the View
  return problemResponse(error, 404, headers);
}

/**
 * HTTP_SCHEMA_RAW: the body of a `get` that asked for the compiled schema (`params.compiled`): the schema of the Resource
 * ID as plain JSON (the Server codec's `stringifyPlain`), from `meta.annotations.compiled`; undefined when the engine gave none (the ordinary response then).
 */
function rawSchema(server: CrudServer, mapped: Mapped, meta: ResultMeta): string | undefined {
  const { operation, id, params } = mapped.operation;
  if (operation !== "get" || params?.compiled !== true || id === undefined) return undefined;
  const compiled = meta.annotations?.compiled;
  if (!isObject(compiled) || !Object.hasOwn(compiled, id)) return undefined;
  // The Server codec's plain JSON form, as the ordinary plain response: a typed value (a `bigint` in `const`) never throws.
  return server.codec.stringifyPlain(compiled[id]);
}

// ---------------------------------------------------------------------------------------------------------------------
// Metadata mirrors (HTTP section 4.6, D125)

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

interface Mirrors {
  /** `_meta.hash` when it can be the opaque value of an entity tag. */
  hash?: string;
  /** IMF-fixdate of the `updated` event, or of `created` before any update. */
  lastModified?: string;
}

/** An IMF-fixdate (RFC 9110 section 5.6.7) of a valid Date whose year has four digits; undefined otherwise. */
function imfFixdate(value: unknown): string | undefined {
  if (!(value instanceof Date)) return undefined;
  const year = value.getUTCFullYear();
  if (Number.isNaN(value.getTime()) || year < 0 || year > 9999) return undefined;
  return value.toUTCString(); // ECMAScript: "Www, DD Mmm YYYY HH:mm:ss GMT"
}

/**
 * What `ETag` and `Last-Modified` mirror of the stored `_meta` (`meta.reserved`) of the one Resource of the operation
 * (HTTP_META_ETAG, META_PROTOCOL_MIRROR). The timestamp is the `updated` event's when that event exists, else the
 * `created` event's; a value that is missing or invalid sends no field.
 */
function mirrorsOf(meta: ResultMeta): Mirrors {
  const reserved = meta.reserved?._meta;
  if (!isRecord(reserved)) return {};
  const mirrors: Mirrors = {};
  if (typeof reserved.hash === "string" && isEntityTagText(reserved.hash)) mirrors.hash = reserved.hash;
  const events = reserved.events;
  if (isRecord(events)) {
    const event = isRecord(events.updated) ? events.updated : events.created;
    const lastModified = isRecord(event) ? imfFixdate(event.timestamp) : undefined;
    if (lastModified !== undefined) mirrors.lastModified = lastModified;
  }
  return mirrors;
}

/**
 * HTTP_META_ETAG (S47): the strong `ETag` of the representation the response carries, `"<hash>.<suffix>"`: `s` for the
 * compiled schema (`application/schema+json`), else `j` or `e` by the Output Representation, then the CRC-32 of
 * `@fields` when the request sent it. None when the request expands references (REL_EXPAND, `@expand` read with
 * Relationships, D134): the content then depends on other Resources, whose changes do not change the hash.
 */
function entityTag(server: CrudServer, mapping: Mapped, meta: ResultMeta, mirrors: Mirrors): string | undefined {
  if (mirrors.hash === undefined) return undefined;
  const params = mapping.operation.params;
  if (server.description.extensions.includes("relationships") && typeof params?.expand === "string") return undefined;
  const schema = mapping.operation.operation === "get" && (params?.compiled === true || params?.compiledViews === true);
  const representation: EntityTagRepresentation = schema ? "schema" : meta.representation === "json" ? "json" : "ecson";
  return representationTag(mirrors.hash, representation, typeof params?.fields === "string" ? params.fields : undefined);
}

function setMirrors(headers: Headers, tag: string | undefined, mirrors: Mirrors): void {
  if (tag !== undefined) headers.set("ETag", formatEntityTag(tag)); // HTTP_META_ETAG: strong
  if (mirrors.lastModified !== undefined) headers.set("Last-Modified", mirrors.lastModified);
}

/**
 * HTTP_META_IF_NONE_MATCH: `*` matches the Resource the `get` found; entity tags match the hash by weak comparison,
 * whatever their suffix (the request read them as the hashes they stand for, S47), and only when the response has an
 * `ETag`.
 */
function notModified(ifNoneMatch: "*" | readonly string[], tag: string | undefined, mirrors: Mirrors): boolean {
  if (ifNoneMatch === "*") return true;
  return tag !== undefined && mirrors.hash !== undefined && ifNoneMatch.includes(mirrors.hash);
}

/**
 * D172 item 2: the `202` of an operation accepted to run asynchronously (HTTP_ASYNC_202, HTTP_ASYNC_OPERATIONS_PATH):
 * `Operation-ID`, the absolute `Location` of the state, `CRUD-Specs`, `Correlation-ID`, the Warnings found before
 * acceptance, `Preference-Applied: respond-async` when `Prefer` asked for it (RFC 7240), and the pending body.
 */
function acceptedResponse(server: CrudServer, mapping: Mapped, state: OperationState, meta: ResultMeta, options: HttpOptions): Response {
  const headers = new Headers();
  headers.set("CRUD-Specs", encodeSpecs(meta.specs)); // HTTP_CRUD_SPECS
  headers.set("Correlation-ID", meta.correlationId); // HTTP_CORRELATION_ID
  const warning = encodeWarnings(httpWarnings(server, meta.warnings));
  if (warning !== "") headers.set("Warning", warning); // HTTP_WARNING
  headers.set("Operation-ID", state.id);
  headers.set("Location", operationUrl(mapping.url, state.id, options));
  const applied = formatPreferenceApplied({ respondAsync: mapping.respondAsync === true });
  if (applied !== null) headers.set("Preference-Applied", applied);
  headers.set("Content-Type", JSON_TYPE);
  return new Response(pendingBody(state), { status: 202, headers });
}

/**
 * Maps the result of the operation `mapping` asked for to the HTTP response (HTTP sections 2.6, 4 and 5). A mapping
 * that is already a response (an early protocol failure) is returned as it is; an accepted operation is the `202` of
 * HTTP section 6 (D172). Pure: reads nothing but its arguments.
 */
export function toResponse(server: CrudServer, mapping: HttpRequestMapping, result: OperationResult, options: HttpOptions = {}): Response {
  if (mapping.kind === "response") return mapping.response;
  if (!result.ok) return failureResponse(server, mapping, result, options);
  if (result.accepted !== undefined) return acceptedResponse(server, mapping, result.accepted, result.meta, options);

  const name = mapping.operation.operation;
  const { resources, meta } = result;
  // HTTP_VIEW_SCHEMA_RAW: asked for the schema of a View that has none, before any header field of the View.
  const rawView = rawViewSchema(server, mapping, meta);
  if (rawView === null) return noViewSchema(server, mapping, meta, options);
  const headers = commonHeaders(server, mapping, meta, options, meta.warnings);
  const status = successStatus(name, resources, meta);
  const single = SINGLE_WRITES.has(name) || (name === "create" && !Array.isArray(mapping.operation.resources));

  // HTTP_META_ETAG, META_PROTOCOL_MIRROR: only when the Server supports the Metadata extension (D125).
  if (server.description.extensions.includes("metadata") && (name === "get" || single)) {
    const mirrors = mirrorsOf(meta);
    const tag = entityTag(server, mapping, meta, mirrors);
    setMirrors(headers, tag, mirrors);
    // HTTP_META_IF_NONE_MATCH: 304 without content, with the fields a 200 would send that describe the Resource
    // (RFC 9110 section 15.4.5) and those of every operation response (CRUD-Specs, Correlation-ID, Warning).
    if (name === "get" && mapping.ifNoneMatch !== undefined && notModified(mapping.ifNoneMatch, tag, mirrors)) {
      headers.set("Vary", "Accept"); // HTTP_VARY_ACCEPT: the 200 would carry it
      return new Response(null, { status: 304, headers });
    }
  }

  // HTTP_PREFERENCE_APPLIED: the preferences the request sent and the operation applied (`return` only on writes).
  const applied: { return?: string; handling?: string } = {};
  if (mapping.operation.meta?.returnPreference !== undefined && meta.returnApplied !== undefined) applied.return = meta.returnApplied;
  const handling = handlingOf(mapping);
  if (handling !== undefined) applied.handling = handling;
  const preferenceApplied = formatPreferenceApplied(applied);
  if (preferenceApplied !== null) headers.set("Preference-Applied", preferenceApplied);

  // HTTP_LOCATION: the written Resource's URL, in Content-Location when the body carries it, else Location; a 201
  // always sends Location, as RFC 9110 section 15.3.2 expects of the created Resource (HTTP_CLONE; S35, D98).
  const id = meta.ids?.[0];
  if (single && typeof id === "string") {
    const location = resourceUrl(mapping, id, options);
    if (resources !== null) headers.set("Content-Location", location);
    if (resources === null || status === 201) headers.set("Location", location);
  }

  // HTTP_PAGINATION_LINKS, then HTTP_SCHEMA_DESCRIBEDBY or HTTP_VIEW_DESCRIBEDBY: one `Link` field, the pagination links
  // first. `listByView` pages as `list` does (D163); its describedby link is the View's, not the Collection schema's.
  const links = [
    name === "list" || name === "listByView" ? paginationLinks(mapping, meta) : null,
    name === "get" || name === "list" ? describedBy(mapping, meta, options) : null,
    name === "listByView" ? viewDescribedBy(mapping, meta, options) : null,
  ].filter((link) => link !== null);
  if (links.length > 0) headers.set("Link", links.join(", "));

  if (resources === null) return new Response(null, { status, headers });
  // HTTP_SCHEMA_RAW, HTTP_VIEW_SCHEMA_RAW: only the compiled schema, plain JSON labeled `application/schema+json`.
  const raw = rawSchema(server, mapping, meta) ?? rawView;
  if (raw !== undefined) {
    headers.set("Content-Type", SCHEMA_JSON_TYPE);
    headers.set("Vary", "Accept"); // HTTP_VARY_ACCEPT
    return new Response(raw, { status, headers });
  }
  // HTTP_ACCEPT, HTTP_PLAIN_JSON, REPR_PLAIN_JSON: ECSON through the Server's codec, or values in their plain JSON form.
  const plain = meta.representation === "json";
  headers.set("Content-Type", plain ? JSON_TYPE : ECSON_TYPE);
  headers.set("Vary", "Accept"); // HTTP_VARY_ACCEPT
  const body = plain ? server.codec.stringifyPlain(resources) : server.codec.stringify(resources);
  return new Response(body, { status, headers });
}
