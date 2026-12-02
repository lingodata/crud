// Resource IDs (Base section 3.1.3; terminology of section 2.6).

import { createCodec, type Codec } from "@ecson/core";
import { formatPath, parseQueryString, type Filter } from "@unquery/core";
import { CrudError } from "./errors.ts";
import type { IdKind, KeySpec, Path, Resource, ResourceId } from "./types.ts";

// ---------------------------------------------------------------------------------------------------------------
// Slugs and UUID formats (section 2.6)

const SLUG = /^[a-zA-Z0-9_-]+$/;
const UUID_HEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// 22 characters carry 132 bits; the last one holds 2 bits of the UUID and 4 zero pad bits (RFC 4648 section 3.5),
// so it is one of the characters whose alphabet index is a multiple of 16.
const UUID_BASE64URL = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** A Slug of section 2.6, `^[a-zA-Z0-9_-]+$`: recommended for Resource IDs (ID_SLUG), required for Collections (COLLECTION_SLUG). */
export function isSlug(text: string): boolean {
  return SLUG.test(text);
}

// Unicode general category Cc: C0 controls, DEL and C1 controls.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * ID_STRING: a simple Resource ID is a non-empty string without control characters (Unicode `Cc`, U+0000 to U+001F
 * and U+007F to U+009F); spaces, `@`, `=`, `&` and letters outside ASCII are allowed. A string with a lone surrogate
 * is not text (it has no UTF-8 encoding, so no Protocol can carry it) and is refused too (D113).
 */
export function isIdString(value: unknown): value is string {
  return typeof value === "string" && value !== "" && !CONTROL.test(value) && value.isWellFormed();
}

/** `uuid-hex`: the standard string format of RFC 9562 section 4, lowercase with hyphens (any version and variant). */
export function isUuidHex(text: string): boolean {
  return UUID_HEX.test(text);
}

/**
 * ID_UUID_BASE64URL: the 16 UUID bytes in base64url (RFC 4648 section 5), 22 characters without padding.
 * Only the canonical encoding (zero pad bits) is accepted, so each UUID has exactly one `uuid-base64url` text.
 */
export function isUuidBase64url(text: string): boolean {
  return UUID_BASE64URL.test(text);
}

function invalid(message: string, rule: string): CrudError {
  return new CrudError("INVALID_INPUT", message, { rule });
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function hexToBytes(uuid: string): Uint8Array {
  const hex = uuid.replaceAll("-", "");
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function bytesToBase64url(bytes: Uint8Array): string {
  let text = "";
  let i = 0;
  for (; i + 3 <= bytes.length; i += 3) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8) | (bytes[i + 2] as number);
    text += ALPHABET.charAt(n >> 18) + ALPHABET.charAt((n >> 12) & 63) + ALPHABET.charAt((n >> 6) & 63) + ALPHABET.charAt(n & 63);
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = (bytes[i] as number) << 16;
    text += ALPHABET.charAt(n >> 18) + ALPHABET.charAt((n >> 12) & 63);
  } else if (rest === 2) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8);
    text += ALPHABET.charAt(n >> 18) + ALPHABET.charAt((n >> 12) & 63) + ALPHABET.charAt((n >> 6) & 63);
  }
  return text; // no padding (RFC 4648 section 3.2, as `uuid-base64url` is 22 characters)
}

function base64urlToBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(Math.floor((text.length * 6) / 8));
  let buffer = 0;
  let bits = 0;
  let at = 0;
  for (const char of text) {
    buffer = (buffer << 6) | ALPHABET.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[at++] = (buffer >> bits) & 0xff;
      buffer &= (1 << bits) - 1;
    }
  }
  return bytes;
}

/** ID_UUID_BASE64URL: `uuid-hex` to `uuid-base64url`; fails with INVALID_INPUT when the text is not `uuid-hex`. */
export function uuidHexToBase64url(uuid: string): string {
  if (!isUuidHex(uuid)) throw invalid(`"${uuid}" is not a UUID in uuid-hex format`, "ID_UUID");
  return bytesToBase64url(hexToBytes(uuid));
}

/** ID_UUID_BASE64URL: `uuid-base64url` to `uuid-hex`; fails with INVALID_INPUT when the text is not `uuid-base64url`. */
export function uuidBase64urlToHex(text: string): string {
  if (!isUuidBase64url(text)) throw invalid(`"${text}" is not a UUID in uuid-base64url format`, "ID_UUID_BASE64URL");
  return bytesToHex(base64urlToBytes(text));
}

/**
 * The ID kinds (SUB_WITH_IDS, ID_UUID, ID_UUID_BASE64URL, ID_SLUG, ID_STRING) a text belongs to, most specific first.
 * Both UUID formats are Slugs and every Slug is a valid string, so a UUID text is always also `slug` and `string`; a
 * text that is not a valid Resource ID (ID_INVALID) has no kind (D113).
 */
export function idKindOf(id: string): IdKind[] {
  if (!isIdString(id)) return [];
  const kinds: IdKind[] = [];
  if (isUuidHex(id)) kinds.push("uuid-hex");
  if (isUuidBase64url(id)) kinds.push("uuid-base64url");
  if (isSlug(id)) kinds.push("slug");
  kinds.push("string");
  return kinds;
}

/** Whether a text is an ID of the given kind (see `idKindOf`). */
export function matchesKind(id: string, kind: IdKind): boolean {
  switch (kind) {
    case "uuid-hex":
      return isUuidHex(id);
    case "uuid-base64url":
      return isUuidBase64url(id);
    case "slug":
      return isSlug(id);
    case "string":
      return isIdString(id);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// UUIDv7 (ID_UUID, RFC 9562 section 5.7)

const MAX_TIMESTAMP = 2 ** 48 - 1;

/**
 * ID_UUID: a generator of UUIDv7 texts in `uuid-hex`, from an injected clock (Unix time in milliseconds) and random
 * source (fills the given bytes, as `crypto.getRandomValues`). Layout of RFC 9562 section 5.7: 48-bit timestamp,
 * version 7, 12 bits `rand_a`, variant `10`, 62 bits `rand_b`; the 10 random bytes fill bytes 6 to 15 and the
 * version and variant bits replace their top bits. No counter keeps IDs monotonic within one millisecond
 * (RFC 9562 section 6.2 makes that optional).
 */
export function createUuidV7(clock: () => number, random: (bytes: Uint8Array) => Uint8Array): () => string {
  return () => {
    const ms = Math.floor(clock());
    if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_TIMESTAMP) {
      throw new RangeError(`clock value ${ms} is not a Unix time in milliseconds that fits 48 bits`);
    }
    const rand = random(new Uint8Array(10));
    if (!(rand instanceof Uint8Array) || rand.length !== 10) throw new TypeError("the random source must return 10 bytes");
    const bytes = new Uint8Array(16);
    const high = Math.floor(ms / 2 ** 32); // top 16 bits of the timestamp
    const low = ms % 2 ** 32;
    bytes[0] = high >>> 8;
    bytes[1] = high & 0xff;
    bytes[2] = low >>> 24;
    bytes[3] = (low >>> 16) & 0xff;
    bytes[4] = (low >>> 8) & 0xff;
    bytes[5] = low & 0xff;
    bytes.set(rand, 6);
    bytes[6] = 0x70 | ((rand[0] as number) & 0x0f); // version 7
    bytes[8] = 0x80 | ((rand[2] as number) & 0x3f); // variant 10
    return bytesToHex(bytes);
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Composite keys (ID_COMP_KEY, ID_COMP_KEY_URLENCODED, ID_COMP_KEY_FIELDS)

/**
 * Options of the composite key functions. `codec` is the ECSON codec of the Server, built with `createCodec` from the
 * type sets of the enabled extensions (design 6.4): key values of extension types (`Rel` of the References type set,
 * `ObjectId` of `@ecson/bson`) are written and read with it (ID_COMP_KEY_URLENCODED). Default: the default codec of `@ecson/core` (D111).
 */
export interface IdOptions {
  codec?: Codec;
}

const DEFAULT_CODEC: Codec = createCodec();

const PROBE_KEY = "v";

/** QS_VALUE_ORDER, form (1): the text is JSON (RFC 8259), as UnQuery's `tryJson` decides with `JSON.parse`. */
function isJsonText(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Whether the text is JSON for an object with a key starting with `@` (UnQuery JSON_OPERATOR_OBJECT). */
function isOperatorObjectText(text: string): boolean {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return false;
  }
  return typeof json === "object" && json !== null && !Array.isArray(json) && Object.keys(json).some((key) => key.startsWith("@"));
}

/** The value one urlencoded pair reads as under UnQuery QS_VALUE_ORDER, or `undefined` when it is not an equality. */
function readValue(filter: Filter): { path: readonly (string | number)[]; value: unknown } | undefined {
  // Forms (1) and (3) give `eq`; form (2) gives `eq` for `= v` and `IS NULL`. Any other operator (`>5`, `IN (...)`,
  // an operator object) or a logical node (`BETWEEN`) is a condition, not a value.
  if (filter.type !== "condition" || filter.op !== "eq") return undefined;
  return { path: filter.path, value: filter.operand };
}

/**
 * QS_VALUE_ORDER, form (3): a string written as itself reads back as the same string only when it is neither JSON
 * nor an SQL predicate tail. The probe runs UnQuery's own `parseQueryString`, so the decision order is exactly the
 * rule's; an SQL tail never reads back as its whole text (the operand is inside it, with quotes or an operator).
 */
function readsAsItself(text: string): boolean {
  if (!text.isWellFormed()) return false; // urlencoding replaces lone surrogates with U+FFFD; JSON escapes them
  if (isJsonText(text)) return false;
  try {
    const read = readValue(parseQueryString(new URLSearchParams([[PROBE_KEY, text]])).filter);
    return read !== undefined && read.value === text;
  } catch {
    return false; // an SQL tail that fails after committing (QS_VALUE_COMMITTED) is not the string either
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** ID_COMP_KEY_URLENCODED: the text of one key value that reads back as the same value under QS_VALUE_ORDER. */
function formatValue(value: unknown, path: Path, codec: Codec): string {
  if (typeof value === "string") return readsAsItself(value) ? value : JSON.stringify(value);
  if (value === undefined) throw invalid(`the composite key part ${formatPath(path)} has no value`, "ID_COMP_KEY_URLENCODED");
  // An object whose keys start with "@" would read back as an operator object (UnQuery JSON_OPERATOR_OBJECT).
  if (isPlainObject(value) && Object.keys(value).some((key) => key.startsWith("@"))) {
    throw invalid(`the composite key part ${formatPath(path)} cannot be written as a value`, "ID_COMP_KEY_URLENCODED");
  }
  // Numbers, booleans, null and ECSON values (dates, bigint, extension types of the codec...) as JSON / ECSON text.
  return codec.stringify(value);
}

/**
 * ID_COMP_KEY_URLENCODED: the composite Resource ID text, the `application/x-www-form-urlencoded` serialization of
 * the pairs `formatPath(path)=value` in key order, such as `country=BR&city=SP` or `_id.country=BR&_id.city=SP`.
 * Values of types outside the default codec of `@ecson/core` need `options.codec` (see `IdOptions`).
 */
export function formatCompositeId(values: readonly unknown[], paths: readonly Path[], options: IdOptions = {}): ResourceId {
  const codec = options.codec ?? DEFAULT_CODEC;
  if (values.length !== paths.length) {
    throw new RangeError(`a composite key of ${paths.length} paths needs ${paths.length} values, got ${values.length}`);
  }
  const params = new URLSearchParams();
  paths.forEach((path, i) => params.append(formatPath(path), formatValue(values[i], path, codec)));
  return params.toString(); // spaces as "+", the urlencoded serializer of the WHATWG URL Standard
}

const samePath = (a: readonly (string | number)[], b: Path): boolean => a.length === b.length && a.every((segment, i) => segment === b[i]);

/**
 * ID_COMP_KEY_URLENCODED: the key values of a composite Resource ID text, read pair by pair with UnQuery
 * `parseQueryString` (QS_DECODE, QS_VALUE_ORDER). Fails with INVALID_INPUT unless the pairs are exactly the key
 * paths in key order (none missing, extra, reordered or repeated) and each value is a value (an `eq` condition, and
 * not written as an operator object). Values are decoded with `options.codec` (see `IdOptions`).
 */
export function parseCompositeId(text: ResourceId, paths: readonly Path[], options: IdOptions = {}): unknown[] {
  const codec = options.codec ?? DEFAULT_CODEC;
  const fail = (reason: string, cause?: unknown): never => {
    throw new CrudError("INVALID_INPUT", `"${text}" is not a Resource ID of this Collection: ${reason}`, {
      rule: "ID_COMP_KEY_URLENCODED",
      cause,
    });
  };
  // ID_COMP_KEY_URLENCODED (conservative reading): the ID is the pairs alone, without the "?" of a query string.
  if (text.startsWith("?")) fail("a Resource ID does not start with ?");
  const pairs = [...new URLSearchParams(text)];
  if (pairs.length !== paths.length) fail(`expected ${paths.length} pairs, got ${pairs.length}`);
  return pairs.map(([key, value], i) => {
    const expected = paths[i] as Path;
    if (key.startsWith("@")) fail(`"${key}" is not a field path`); // QS_CONTROL_PREFIX: never a field condition
    // ID_COMP_KEY_URLENCODED (D30): an operator object (`{"@eq":"BR"}`) is a condition even when UnQuery reads it as
    // `eq`; formatCompositeId never writes one, so a value written as a JSON object with an `@` key is refused.
    if (isOperatorObjectText(value)) fail(`the value of ${key} is an operator object, not a value`);
    let filter: Filter;
    try {
      filter = parseQueryString(new URLSearchParams([[key, value]]), { ecson: codec }).filter;
    } catch (error) {
      return fail(`the pair ${key} is invalid`, error);
    }
    const read = readValue(filter);
    if (read === undefined) return fail(`the value of ${key} is a condition, not a value`);
    if (!samePath(read.path, expected)) return fail(`pair ${i + 1} must be ${formatPath(expected)}, got ${key}`);
    return read.value;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The Resource ID of a Resource

const MISSING = Symbol("missing");

function getPath(resource: Resource, path: Path): unknown {
  let node: unknown = resource;
  for (const segment of path) {
    if (!isPlainObject(node) || !Object.hasOwn(node, segment)) return MISSING;
    node = node[segment];
  }
  return node === undefined ? MISSING : node;
}

/**
 * ID_KEY, ID_COMP_KEY: the Resource ID of a Resource. `_id` when it is a string; for a composite key, each key path
 * (top level or inside `_id`, through plain objects) formatted as in ID_COMP_KEY_URLENCODED; `undefined` when the
 * Resource has no Resource ID or misses any part of it. `options.codec` as in `formatCompositeId`.
 */
export function idOf(resource: Resource, key: KeySpec, options: IdOptions = {}): ResourceId | undefined {
  if (key.kind === "id") return typeof resource._id === "string" ? resource._id : undefined;
  const values: unknown[] = [];
  for (const path of key.paths) {
    const value = getPath(resource, path);
    if (value === MISSING) return undefined;
    values.push(value);
  }
  return formatCompositeId(values, key.paths, options);
}

// Own data property, so a `__proto__` key never reaches the prototype setter (as `define` of patch.ts).
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function setPath(node: Record<string, unknown>, path: Path, value: unknown, at: number): Record<string, unknown> {
  const copy = { ...node };
  const segment = path[at] as string;
  if (at === path.length - 1) {
    define(copy, segment, value);
    return copy;
  }
  const child = Object.hasOwn(node, segment) ? node[segment] : undefined;
  if (child !== undefined && !isPlainObject(child)) {
    // ID_COMP_KEY: a key path goes through objects; any other value in the way cannot hold the key.
    throw invalid(`the Field ${formatPath(path.slice(0, at + 1))} is not an object and cannot hold the composite key`, "ID_COMP_KEY");
  }
  define(copy, segment, setPath(child ?? {}, path, value, at + 1));
  return copy;
}

/**
 * ID_KEY, ID_COMP_KEY: a new Resource with the given Resource ID: `_id` set (first), or every key path set from the
 * parsed composite ID (parent objects created when missing). Fails with INVALID_INPUT when the ID is not valid.
 * `options.codec` as in `parseCompositeId`.
 */
export function setKey(resource: Resource, key: KeySpec, id: ResourceId, options: IdOptions = {}): Resource {
  if (key.kind === "id") {
    assertValidId(id, key);
    const { _id: _, ...rest } = resource;
    return { _id: id, ...rest };
  }
  const values = parseCompositeId(id, key.paths, options);
  let result: Record<string, unknown> = resource;
  key.paths.forEach((path, i) => {
    result = setPath(result, path, values[i], 0);
  });
  return result === resource ? { ...resource } : result;
}

function deletePath(node: Record<string, unknown>, path: Path, at: number): Record<string, unknown> {
  const segment = path[at] as string;
  if (!Object.hasOwn(node, segment)) return node;
  if (at === path.length - 1) {
    const { [segment]: _, ...rest } = node;
    return rest;
  }
  const child = node[segment];
  if (!isPlainObject(child)) return node;
  const stripped = deletePath(child, path, at + 1);
  if (stripped === child) return node;
  const copy = { ...node };
  // ID_COMP_KEY_FIELDS: an object left empty by removing key Fields held only the key (`_id` in MongoDB); it goes too.
  if (Object.keys(stripped).length === 0) delete copy[segment];
  else define(copy, segment, stripped);
  return copy;
}

/**
 * ID_KEY, ID_COMP_KEY_FIELDS: a new Resource without its Resource ID: without `_id`, or without every key Field
 * (objects left empty by that removal are removed too). Used by SUB_NO_ID and REPLACE_QUERY_EACH.
 */
export function stripKey(resource: Resource, key: KeySpec): Resource {
  if (key.kind === "id") {
    const { _id: _, ...rest } = resource;
    return rest;
  }
  let result: Record<string, unknown> = resource;
  for (const path of key.paths) result = deletePath(result, path, 0);
  return result === resource ? { ...resource } : result;
}

/**
 * ID_INVALID: a Resource ID of the `_id` key must be a valid string (ID_STRING; a Slug is only recommended, ID_SLUG);
 * a composite Resource ID must be the urlencoded pairs of the key paths (ID_COMP_KEY_URLENCODED). Which of the two
 * applies is decided by the key alone, never by the text (ID_COMP_KEY_TEXT): `a=1&b=2` is one string for an `_id`
 * key. Fails with INVALID_INPUT otherwise. `options.codec` as in `parseCompositeId`.
 */
export function assertValidId(id: unknown, key: KeySpec, options: IdOptions = {}): asserts id is ResourceId {
  if (key.kind === "id") {
    if (!isIdString(id)) throw invalid(`${describeInvalid(id)} is not a valid Resource ID`, "ID_INVALID");
    return;
  }
  if (typeof id !== "string") throw invalid(`${describeInvalid(id)} is not a composite Resource ID`, "ID_COMP_KEY_URLENCODED");
  parseCompositeId(id, key.paths, options);
}

/** An invalid Resource ID for an error message: JSON text when it has one (control characters escaped). */
function describeInvalid(id: unknown): string {
  if (typeof id === "string" && id === "") return "the empty string";
  if (typeof id === "string" && !id.isWellFormed()) return "a string with a lone surrogate";
  try {
    return JSON.stringify(id) ?? String(id);
  } catch {
    return typeof id === "bigint" ? `${id}n` : "the value"; // bigint, cycles
  }
}
