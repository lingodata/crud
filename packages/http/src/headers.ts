// Header codecs of the HTTP Protocol (HTTP section 4), shared by the server adapter and HTTP clients (design 8.1, 9).
// Structured Fields (RFC 9651) go through `structured-headers` (D8); `Accept`, `Prefer` and `Link` predate Structured
// Fields and have their own grammars (RFC 9110, RFC 7240, RFC 8288), read here by hand.
//
// Reading what a Client sends never throws for `Accept` and `Prefer` (malformed parts are ignored, as the rules say),
// and fails with a CrudError INVALID_INPUT for `CRUD-Require` (review focus 1).

import { CrudError, isUuidHex, isWarningMemberName } from "@crud-api/core";
import type { Accepted, Warning } from "@crud-api/core";
import { DisplayString, parseDictionary, parseList, serializeDictionary, serializeList, Token } from "structured-headers";
import type { BareItem, Item, Parameters } from "structured-headers";

/** Media type of a JSON Patch (RFC 6902) read as plain JSON (HTTP_CONTENT_TYPE). */
export const JSON_PATCH_TYPE = "application/json-patch+json";
/** Media type of a JSON Merge Patch (RFC 7396) read as plain JSON (HTTP_CONTENT_TYPE). */
export const MERGE_PATCH_TYPE = "application/merge-patch+json";
/** Media type of a JSON Patch whose `value` members are ECSON (HTTP_PATCH_ECSON, D115). */
export const ECSON_JSON_PATCH_TYPE = "application/vnd.ecson.json-patch+json";
/** Media type of a JSON Merge Patch that is an ECSON document (HTTP_PATCH_ECSON, D115). */
export const ECSON_MERGE_PATCH_TYPE = "application/vnd.ecson.merge-patch+json";

const ECSON = ["application", "vnd.ecson+json"] as const;
const JSON_TYPE = ["application", "json"] as const;

// RFC 9110 section 5.6.2: token = 1*tchar.
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// RFC 9110 section 12.4.2: qvalue = ( "0" [ "." 0*3DIGIT ] ) / ( "1" [ "." 0*3("0") ] ).
const QVALUE = /^(?:0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/;

/** Sets an own enumerable member, also for names such as `__proto__` that plain assignment would not define. */
const define = (target: Record<string, string>, name: string, value: string): void => {
  Object.defineProperty(target, name, { value, enumerable: true, writable: true, configurable: true });
};

const blank = (text: string | null | undefined): text is null | undefined => text === null || text === undefined || text.trim() === "";

/**
 * Splits `text` on `delimiter` outside quoted strings (RFC 9110 section 5.6.4, backslash escapes) and, when `angle`
 * is set, outside `<...>` (RFC 8288 URI references). An unterminated quote or bracket runs to the end of the text.
 */
function split(text: string, delimiter: string, angle = false): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  let bracketed = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] as string;
    if (quoted) {
      current += char;
      if (char === "\\" && i + 1 < text.length) current += text[++i];
      else if (char === '"') quoted = false;
    } else if (bracketed) {
      current += char;
      if (char === ">") bracketed = false;
    } else if (char === '"') {
      quoted = true;
      current += char;
    } else if (angle && char === "<") {
      bracketed = true;
      current += char;
    } else if (char === delimiter) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  parts.push(current);
  return parts;
}

/** A token or a quoted string (its content, unescaped); undefined when it is neither. */
function word(text: string): string | undefined {
  if (TOKEN.test(text)) return text;
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    let out = "";
    for (let i = 1; i < text.length - 1; i += 1) {
      let char = text[i] as string;
      if (char === "\\") {
        if (i + 1 >= text.length - 1) return undefined; // the closing quote was escaped
        char = text[++i] as string;
      } else if (char === '"') return undefined;
      out += char;
    }
    return out;
  }
  return undefined;
}

/**
 * `token [ BWS "=" BWS word ]` (RFC 7240 preferences and their parameters, RFC 9110 parameters, which allow no
 * whitespace around "=" but are read the same way): the lowercased name and the value (`""` without "="), or undefined
 * when malformed.
 */
function pair(text: string): { name: string; value: string | undefined } | undefined {
  const eq = text.indexOf("=");
  const name = (eq < 0 ? text : text.slice(0, eq)).trim();
  if (!TOKEN.test(name)) return undefined;
  if (eq < 0) return { name: name.toLowerCase(), value: undefined };
  return { name: name.toLowerCase(), value: word(text.slice(eq + 1).trim()) ?? "" };
}

// ---------------------------------------------------------------------------------------------------------------------
// Accept (HTTP section 4.1.1)

interface MediaRange {
  type: string;
  subtype: string;
  q: number;
}

/** The media ranges of an `Accept` field (RFC 9110 section 12.5.1); malformed ranges are left out. */
function mediaRanges(text: string): MediaRange[] {
  const ranges: MediaRange[] = [];
  for (const element of split(text, ",")) {
    const [range = "", ...params] = split(element, ";");
    const slash = range.indexOf("/");
    if (slash < 0) continue;
    const type = range.slice(0, slash).trim().toLowerCase();
    const subtype = range.slice(slash + 1).trim().toLowerCase();
    if (!TOKEN.test(type) || !TOKEN.test(subtype) || (type === "*" && subtype !== "*")) continue;
    let q = 1;
    for (const param of params) {
      const eq = param.indexOf("=");
      if (param.slice(0, eq < 0 ? param.length : eq).trim().toLowerCase() !== "q") continue;
      // HTTP_ACCEPT_WEIGHT: the weight comes after the media type parameters; what follows it is accept-ext, ignored.
      // An invalid weight makes the range unacceptable (weight 0): 1.5, -1, 01, more than 3 decimals, quoted (D93).
      const value = eq < 0 ? "" : param.slice(eq + 1).trim();
      q = QVALUE.test(value) ? Number(value) : 0;
      break;
    }
    ranges.push({ type, subtype, q });
  }
  return ranges;
}

/**
 * HTTP_ACCEPT_WEIGHT: the weight of the most specific range that matches `[type, subtype]` (`*\/*` 0, `type/*` 1,
 * `type/subtype` 2; parameters other than `q` neither restrict the match nor add specificity, D93); among ranges equally
 * specific, the highest weight. No matching range: 0.
 */
function weightOf(ranges: readonly MediaRange[], [type, subtype]: readonly [string, string]): number {
  let best = -1;
  let q = 0;
  for (const range of ranges) {
    let specificity: number;
    if (range.type === "*") specificity = 0;
    else if (range.type !== type) continue;
    else if (range.subtype === "*") specificity = 1;
    else if (range.subtype === subtype) specificity = 2;
    else continue;
    if (specificity > best) {
      best = specificity;
      q = range.q;
    } else if (specificity === best) q = Math.max(q, range.q);
  }
  return q;
}

/**
 * The weights `Accept` gives ECSON (`application/vnd.ecson+json`) and plain JSON (`application/json`), HTTP_ACCEPT_WEIGHT.
 * No field, or an empty one, accepts both with weight 1 (RFC 9110: no `Accept` accepts any media type; D93).
 */
export function representationWeights(text: string | null): { ecson: number; json: number } {
  if (blank(text)) return { ecson: 1, json: 1 };
  const ranges = mediaRanges(text);
  return { ecson: weightOf(ranges, ECSON), json: weightOf(ranges, JSON_TYPE) };
}

/** Media type of the compiled schema of `@schema` (HTTP_SCHEMA_RAW). */
export const SCHEMA_JSON_TYPE = "application/schema+json";

/**
 * HTTP_SCHEMA_RAW (D151): whether `Accept` asks for the compiled schema (`application/schema+json`): a range that
 * names that type, not `*\/*` or `application/*`, with a weight above 0 and at least the weight of ECSON and of plain
 * JSON (HTTP_ACCEPT_WEIGHT); on a tie the schema, which the Client named, wins. No field or an empty one is no.
 */
export function prefersSchemaJson(text: string | null): boolean {
  if (blank(text)) return false;
  const ranges = mediaRanges(text);
  const [type, subtype] = SCHEMA_JSON_TYPE.split("/") as [string, string];
  const named = ranges.filter((range) => range.type === type && range.subtype === subtype).map((range) => range.q);
  if (named.length === 0) return false;
  const q = Math.max(...named);
  const { ecson, json } = representationWeights(text);
  return q > 0 && q >= ecson && q >= json;
}

/** Media type of the progress stream of an operation (HTTP_ASYNC_SSE). */
export const EVENT_STREAM_TYPE = "text/event-stream";

/**
 * HTTP_ASYNC_SSE (D172): whether `Accept` asks for the progress stream: a range that names `text/event-stream` (not
 * `*\/*` or `text/*`, so a Client accepting anything keeps the JSON response), with a weight above 0 and at least the
 * weight of ECSON and of plain JSON (HTTP_ACCEPT_WEIGHT); on a tie the stream, which the Client named, wins.
 */
export function prefersEventStream(text: string | null): boolean {
  if (blank(text)) return false;
  const named = mediaRanges(text)
    .filter((range) => range.type === "text" && range.subtype === "event-stream")
    .map((range) => range.q);
  if (named.length === 0) return false;
  const q = Math.max(...named);
  const { ecson, json } = representationWeights(text);
  return q > 0 && q >= ecson && q >= json;
}

/**
 * The `Accept` field as the Output Representations the core negotiates (META_RES_PREFERENCE): one entry per
 * Representation with its weight (HTTP_ACCEPT_WEIGHT), or nothing declared (no field: META_RES_FALLBACK).
 */
export function parseAccept(text: string | null): Accepted[] {
  if (blank(text)) return [];
  const { ecson, json } = representationWeights(text);
  return [
    { value: "ecson", q: ecson },
    { value: "json", q: json },
  ];
}

// ---------------------------------------------------------------------------------------------------------------------
// Prefer (HTTP section 4.1)

export interface Preferences {
  return?: "minimal" | "representation";
  handling?: "strict" | "lenient";
  allow?: string[];
  /**
   * `respond-async; async=require`: the Client requires asynchronous processing (HTTP_ASYNC_EXPECT, S96). Read on the
   * `respond-async` preference only, whose name still goes to `unknown`, the parameter value matched exactly.
   */
  requireAsync?: true;
  unknown: string[];
}

/**
 * The `Prefer` field (RFC 7240): comma separated preferences with `;` parameters, case-insensitive names, token or
 * quoted values matched exactly (HTTP_PREFER). `allow` is read only as a parameter of `handling=strict`, codes separated
 * by spaces (HTTP_PREFER_ALLOW), `async=require` only as a parameter of `respond-async` (HTTP_ASYNC_EXPECT, S96). A
 * preference given twice counts only the first time (RFC 7240 section 2). Names of the preferences not understood,
 * unknown ones and known ones with an unknown value, go to `unknown` (D93). Malformed parts are ignored; never throws.
 */
export function parsePrefer(text: string | null): Preferences {
  const result: Preferences = { unknown: [] };
  if (blank(text)) return result;
  const seen = new Set<string>();
  for (const element of split(text, ",")) {
    const [head = "", ...rest] = split(element, ";");
    const preference = pair(head);
    if (preference === undefined || seen.has(preference.name)) continue;
    seen.add(preference.name);
    // RFC 7240 section 2: names are case-insensitive, values case-sensitive (token or quoted alike): `return=Minimal`
    // is not understood.
    const value = preference.value;
    if (preference.name === "return" && (value === "minimal" || value === "representation")) result.return = value;
    else if (preference.name === "handling" && (value === "strict" || value === "lenient")) {
      result.handling = value;
      if (value === "strict") {
        const allow = rest.map(pair).find((param) => param?.name === "allow");
        // HTTP_PREFER_ALLOW: a quoted string of codes separated by spaces.
        if (allow?.value !== undefined) result.allow = allow.value.split(/[ \t]+/).filter((code) => code !== "");
      }
    } else {
      // HTTP_ASYNC_EXPECT (S96): parameter names are case-insensitive, values case-sensitive, as for the preferences.
      if (preference.name === "respond-async" && rest.map(pair).some((param) => param?.name === "async" && param.value === "require")) result.requireAsync = true;
      result.unknown.push(preference.name);
    }
  }
  return result;
}

/**
 * The `Preference-Applied` field (HTTP_PREFERENCE_APPLIED): the applied preferences, or null when none.
 * `respondAsync` is the `respond-async` of an accepted operation (HTTP_ASYNC_PREFER, RFC 7240 section 4.1; D172).
 */
export function formatPreferenceApplied(applied: { return?: string; handling?: string; respondAsync?: boolean }): string | null {
  const parts: string[] = [];
  const value = (v: string): string => (TOKEN.test(v) ? v : quote(v));
  if (applied.respondAsync === true) parts.push("respond-async");
  if (applied.return !== undefined) parts.push(`return=${value(applied.return)}`);
  if (applied.handling !== undefined) parts.push(`handling=${value(applied.handling)}`);
  return parts.length === 0 ? null : parts.join(", ");
}

// ---------------------------------------------------------------------------------------------------------------------
// Expect and dates (HTTP section 6, D172)

/**
 * HTTP_ASYNC_EXPECT (D172): whether the `Expect` field holds the expectation `202-accepted`. The field is read as a
 * comma-separated list of expectations (RFC 9110 section 10.1.1), each compared without its parameters, trimmed and
 * case-insensitively; other expectations (`100-continue`, unknown ones) are ignored. Never throws.
 */
export function expects202Accepted(text: string | null): boolean {
  if (blank(text)) return false;
  return split(text, ",").some((element) => (split(element, ";")[0] as string).trim().toLowerCase() === "202-accepted");
}

/**
 * An HTTP-date in the IMF-fixdate form (RFC 9110 section 5.6.7, `Sun, 06 Nov 1994 08:49:37 GMT`) of a Unix time in
 * ms, as `Expires` sends it (HTTP_ASYNC_EXPIRES, D172). Fractions of a second are dropped; a time outside the years
 * 0000 to 9999, or not finite, is a `RangeError`.
 */
export function formatHttpDate(ms: number): string {
  const date = new Date(ms);
  const year = date.getUTCFullYear();
  if (Number.isNaN(date.getTime()) || year < 0 || year > 9999) throw new RangeError(`no IMF-fixdate for the time ${ms}`);
  return date.toUTCString(); // ECMAScript: "Www, DD Mmm YYYY HH:mm:ss GMT", the IMF-fixdate of the UTC time
}

const quote = (text: string): string => `"${text.replace(/["\\]/g, (c) => `\\${c}`)}"`;

// ---------------------------------------------------------------------------------------------------------------------
// Warning (HTTP section 4.7.2)

// RFC 9651 section 3.3.3: a String holds printable ASCII only.
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/** A String, or a Display String for text outside printable ASCII (HTTP_WARNING, D93). */
const text = (value: string): BareItem => (PRINTABLE_ASCII.test(value) ? value : new DisplayString(value));

/**
 * The text of a non-message Warning member: strings as they are, bigints as decimal text (also inside objects, as JSON
 * strings), other values with `JSON.stringify`. A value it cannot serialize (circular, a throwing `toJSON`) gives
 * undefined, so a Warning never makes the response fail (D93).
 */
function memberText(member: unknown): string | undefined {
  if (typeof member === "string") return member;
  if (typeof member === "bigint") return member.toString();
  try {
    return JSON.stringify(member, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value));
  } catch {
    return undefined;
  }
}

/**
 * The `Warning` field (HTTP_WARNING): an SF List of Strings, each the Warning code with a `message` parameter; the
 * other members are String parameters under the same names (HTTP_WARNING_DATA), non-string values serialized with
 * `JSON.stringify` (bigints as decimal text), and undefined or unserializable members left out, so it never throws.
 * Text outside printable ASCII becomes a Display String (D93). A member whose name does not follow WARN_MEMBER_NAMES
 * never comes from the engine (D114); one passed here directly is left out too, so every parameter name is one the
 * Client reads. No Warning gives `""` (send no field).
 */
export function encodeWarnings(warnings: readonly Warning[]): string {
  return serializeList(
    warnings.map((warning): Item => {
      const params: Parameters = new Map([["message", text(String(warning.message))]]);
      for (const [name, member] of Object.entries(warning)) {
        if (name === "code" || name === "message" || member === undefined || !isWarningMemberName(name)) continue;
        const value = memberText(member);
        if (value !== undefined) params.set(name, text(value)); // functions and symbols stringify to undefined
      }
      return [text(warning.code), params];
    }),
  );
}

/** A Structured Field bare item read as a Warning member: text for Strings, Display Strings and Tokens. */
function memberValue(value: BareItem): unknown {
  if (typeof value === "string") return value;
  if (value instanceof DisplayString || value instanceof Token) return value.toString();
  if (typeof value === "number" || typeof value === "boolean") return value;
  return undefined;
}

/**
 * The Warnings of the `Warning` field lines (HTTP_WARNING: several field lines are one list). Unknown codes are kept
 * (WARN_UNKNOWN_CODES). Lenient with what a Server should not send: a Token code is read as the code, a missing
 * `message` as `""`, Integer, Decimal and Boolean parameters as such; members that are not Strings or Tokens (inner
 * lists, numbers) and parameters of other types are left out. Parameters whose names do not follow WARN_MEMBER_NAMES
 * (`doc.url`, `*x`: valid keys, but no Warning member) are ignored (HTTP_WARNING_DATA, D114). A field that is not an SF
 * List fails with INVALID_INPUT.
 */
export function decodeWarnings(fieldLines: readonly string[]): Warning[] {
  const joined = fieldLines.filter((line) => !blank(line)).join(", ");
  if (joined === "") return [];
  let list: ReturnType<typeof parseList>;
  try {
    list = parseList(joined);
  } catch (error) {
    throw new CrudError("INVALID_INPUT", `the Warning field is not a Structured Field List: ${(error as Error).message}`, { rule: "HTTP_WARNING" });
  }
  const warnings: Warning[] = [];
  for (const member of list) {
    const [value, params] = member;
    if (Array.isArray(value)) continue; // an inner list
    const code = memberValue(value as BareItem);
    if (typeof code !== "string") continue;
    const warning: Warning = { code, message: "" };
    for (const [name, param] of params) {
      const decoded = memberValue(param);
      if (decoded === undefined || name === "code") continue;
      if (name === "message") warning.message = String(decoded);
      else if (isWarningMemberName(name)) warning[name] = decoded;
    }
    warnings.push(warning);
  }
  return warnings;
}

// ---------------------------------------------------------------------------------------------------------------------
// CRUD-Specs and CRUD-Require (HTTP section 4.2)

/** The `CRUD-Specs` field (HTTP_CRUD_SPECS): an SF Dictionary from specification names to version Strings. */
export function encodeSpecs(specs: Record<string, string>): string {
  return serializeDictionary(new Map(Object.entries(specs).map(([name, version]): [string, Item] => [name, [version, new Map()]])));
}

/**
 * The `CRUD-Require` (HTTP_CRUD_REQUIRE) or `CRUD-Specs` field: an SF Dictionary whose values are Strings (ranges or
 * versions, not checked here). Parameters are ignored; an empty field is an empty Dictionary. A field that is not an SF
 * Dictionary, or a value that is not a String, fails with INVALID_INPUT.
 */
export function decodeSpecs(text: string): Record<string, string> {
  let dictionary: ReturnType<typeof parseDictionary>;
  try {
    dictionary = parseDictionary(text);
  } catch (error) {
    throw invalidSpecs(`not a Structured Field Dictionary: ${(error as Error).message}`);
  }
  const specs: Record<string, string> = {};
  for (const [name, [value]] of dictionary) {
    if (typeof value !== "string") throw invalidSpecs(`the value of ${name} is not a String`);
    define(specs, name, value);
  }
  return specs;
}

function invalidSpecs(message: string): CrudError {
  return new CrudError("INVALID_INPUT", `malformed specification requirements: ${message}`, { rule: "HTTP_CRUD_REQUIRE" });
}

// ---------------------------------------------------------------------------------------------------------------------
// Correlation-ID and traceparent (HTTP section 4.7.1)

// W3C Trace Context section 3.2: version "-" trace-id "-" parent-id "-" trace-flags, lowercase hex.
const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;

/**
 * The Correlation ID of a request: `Correlation-ID` when it is `uuid-hex` (HTTP_CORRELATION_ID), else the trace-id of a
 * valid `traceparent` formatted as `uuid-hex` (HTTP_TRACEPARENT; `Correlation-ID` prevails when both are present), else
 * undefined. A `traceparent` is valid as W3C Trace Context says: version `ff` is invalid, version `00` has exactly four
 * fields and later versions are read by their first four, and an all-zero trace-id or parent-id is invalid.
 */
export function correlationIdOf(headers: Headers): string | undefined {
  const given = headers.get("correlation-id")?.trim();
  if (given !== undefined && isUuidHex(given)) return given;
  const match = TRACEPARENT.exec(headers.get("traceparent")?.trim() ?? "");
  if (match === null) return undefined;
  const [, version, traceId = "", parentId = "", , rest] = match;
  if (version === "ff" || (version === "00" && rest !== undefined)) return undefined;
  if (/^0+$/.test(traceId) || /^0+$/.test(parentId)) return undefined;
  return `${traceId.slice(0, 8)}-${traceId.slice(8, 12)}-${traceId.slice(12, 16)}-${traceId.slice(16, 20)}-${traceId.slice(20)}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Link (HTTP section 4.4)

/** The `Link` field (RFC 8288): `<url>; rel="rel"` per link, in order (HTTP_PAGINATION_LINKS). */
export function formatLinks(links: readonly { rel: string; url: string }[]): string {
  return links.map(({ rel, url }) => `<${url}>; rel=${quote(rel)}`).join(", ");
}

/**
 * The links of a `Link` field by relation type (RFC 8288): a `rel` with several types gives each one the link, types
 * are lowercased, the first link of a type wins and only the first `rel` of a link counts (RFC 8288 section 3.3).
 * Target URIs are returned as written, not resolved. Malformed links are left out.
 */
export function parseLinks(text: string | null): Record<string, string> {
  const links: Record<string, string> = {};
  if (blank(text)) return links;
  for (const element of split(text, ",", true)) {
    const [target = "", ...params] = split(element, ";", true);
    const uri = target.trim();
    if (!uri.startsWith("<") || !uri.endsWith(">")) continue;
    const rel = params.map(pair).find((param) => param?.name === "rel")?.value;
    if (rel === undefined) continue;
    for (const type of rel.toLowerCase().split(/[ \t]+/)) {
      if (type !== "" && !Object.hasOwn(links, type)) define(links, type, uri.slice(1, -1));
    }
  }
  return links;
}

// ---------------------------------------------------------------------------------------------------------------------
// Entity tags (HTTP section 4.6, Metadata extension)

/** An entity tag (RFC 9110 section 8.8.3): its opaque value, without the quotes, and whether it is weak (`W/`). */
export interface EntityTag {
  opaque: string;
  weak: boolean;
}

// RFC 9110 section 8.8.3: etagc = %x21 / %x23-7E / obs-text. A Headers value is a ByteString, so obs-text (%x80-FF)
// arrives as the code points U+0080 to U+00FF.
const ETAGC = /^[\x21\x23-\x7e\x80-\xff]$/;
// What this package writes: etagc without obs-text, which a String of a Structured Field or a URL cannot carry either.
const ETAG_TEXT = /^[\x21\x23-\x7e]*$/;
const OWS = /[ \t]/;

/** True when `opaque` can be sent between the quotes of an entity tag: `%x21 / %x23-7E` (no obs-text, no `"`). */
export function isEntityTagText(opaque: string): boolean {
  return ETAG_TEXT.test(opaque);
}

/** The strong entity tag of an opaque value (`"opaque"`), which must pass `isEntityTagText`. */
export function formatEntityTag(opaque: string): string {
  return `"${opaque}"`;
}

// HTTP_META_ETAG: the CRC-32/ISO-HDLC of `@fields` in the suffix, encoded as `_meta.hash` is (Metadata META_DOC_HASH,
// whose package has the same two functions; this package does not depend on it).
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** The CRC-32/ISO-HDLC of the UTF-8 bytes of `text`, as 4 big-endian bytes in base64url without padding (6 characters). */
function crc32Text(text: string): string {
  let crc = 0xffffffff;
  for (const byte of new TextEncoder().encode(text)) crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  crc = (crc ^ 0xffffffff) >>> 0;
  // 32 bits as six base64url digits: 6 bits each from the top, the last digit holding the 2 low bits shifted left by 4.
  const digits = [26, 20, 14, 8, 2].map((shift) => BASE64URL[(crc >>> shift) & 63]);
  return digits.join("") + BASE64URL[(crc & 3) << 4];
}

/** The representations an `ETag` suffix names (HTTP_META_ETAG): ECSON, plain JSON and `application/schema+json`. */
export type EntityTagRepresentation = "ecson" | "json" | "schema";

const REPRESENTATION_LETTERS: Readonly<Record<EntityTagRepresentation, string>> = { ecson: "e", json: "j", schema: "s" };

/**
 * The opaque value of the `ETag` of one representation of a Resource (HTTP_META_ETAG, S47): `_meta.hash`, a `.`, the
 * letter of the representation (`e`, `j` or `s`) and, when the request sent `@fields`, the CRC-32 of its value encoded
 * as the hash is. `"5fWJ6A"` in ECSON with `@fields=name` gives `5fWJ6A.eXiN-Bg`.
 */
export function representationTag(hash: string, representation: EntityTagRepresentation, fields?: string): string {
  return `${hash}.${REPRESENTATION_LETTERS[representation]}${fields === undefined ? "" : crc32Text(fields)}`;
}

/**
 * The hashes the opaque value of an entity tag can stand for (HTTP_META_IF_MATCH, HTTP_META_IF_NONE_MATCH, S47): the
 * value itself and, when it holds a `.`, the text before its last `.`, so `"5fWJ6A.e"` and `"5fWJ6A"` both match the
 * hash `5fWJ6A`, whatever the representation the suffix names.
 */
export function entityTagHashes(opaque: string): string[] {
  const dot = opaque.lastIndexOf(".");
  return dot < 0 ? [opaque] : [opaque, opaque.slice(0, dot)];
}

/**
 * An `If-Match` or `If-None-Match` field (RFC 9110 sections 13.1.1, 13.1.2): `"*"` for the field `*`, else the list of
 * entity tags (`#entity-tag`: comma-separated, optional whitespace, empty elements allowed by the list rule of RFC 9110
 * section 5.6.1, so a field of only commas and spaces is an empty list). Undefined when the field is malformed: an
 * element that is not `"..."` or `W/"..."` (the `W/` is case-sensitive), a character outside etagc, a missing comma,
 * or `*` together with entity tags.
 */
export function parseEntityTags(text: string): "*" | EntityTag[] | undefined {
  if (text.trim() === "*") return "*";
  const tags: EntityTag[] = [];
  let i = 0;
  const skipOws = (): void => {
    while (i < text.length && OWS.test(text[i] as string)) i += 1;
  };
  while (i < text.length) {
    skipOws();
    if (i >= text.length) break;
    if (text[i] === ",") {
      i += 1; // an empty list element
      continue;
    }
    const weak = text.startsWith("W/", i);
    if (weak) i += 2;
    if (text[i] !== '"') return undefined;
    const end = text.indexOf('"', i + 1);
    if (end < 0) return undefined;
    const opaque = text.slice(i + 1, end);
    for (const char of opaque) if (!ETAGC.test(char)) return undefined;
    tags.push({ opaque, weak });
    i = end + 1;
    skipOws();
    if (i < text.length && text[i] !== ",") return undefined;
    i += 1;
  }
  return tags;
}
