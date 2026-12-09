// REPR_NATIVE_STORAGE, REPR_DOWNGRADE (D192) and REL_FIELD (D193): the exact mapping between the host values the core
// hands the provider (ECSON) and the values of the MongoDB driver (BSON). Every write, read, filter operand, View
// operand and key goes through it, so stored values and operands agree. A value MongoDB cannot hold exactly is either
// stored in its plain JSON form with TYPE_DOWNGRADED (the cases D192 lists) or fails with UNSUPPORTED: never an
// approximation (PROVIDER_EXACT_OR_FAIL).

import { CrudError, downgrade, isPlainObject, tagOf, type Resource } from "@crud-api/core";
import {
  bson,
  Binary as EcsonBinary,
  Decimal128 as EcsonDecimal128,
  MaxKey as EcsonMaxKey,
  MinKey as EcsonMinKey,
  ObjectId as EcsonObjectId,
  Timestamp as EcsonTimestamp,
} from "@ecson/bson";
import { createCodec, EcsonError, Rel, UnknownTag, type Codec, type JsonValue } from "@ecson/core";
import { formatPath } from "@unquery/core";
import type { Ejson, NativeValue } from "@unquery/mongodb";
import { BSON, Binary, BSONRegExp, BSONSymbol, Code, DBRef, Decimal128, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp, type Document } from "mongodb";

/** The ECSON tags MongoDB stores natively (D192). */
export const MONGO_NATIVE_TAGS: ReadonlySet<string> = new Set([
  "$number",
  "$bigint",
  "$date",
  "$regexp",
  "$bytes",
  "$rel",
  "$oid",
  "$numberDecimal",
  "$binary",
  "$timestamp",
  "$minKey",
  "$maxKey",
]);

/** Options of every read, so that `fromBson` always receives the same driver values (D192). */
export const READ_OPTIONS = Object.freeze({ useBigInt64: true, promoteValues: true, promoteBuffers: false, bsonRegExp: true } as const);

/** MongoDB's `maxBsonObjectSize`: the largest document it stores. */
export const MAX_BSON_SIZE = 16 * 1024 * 1024;

/**
 * The deepest document MongoDB documents as storable: 100 levels, the document itself being the first and each nested
 * document or array one more. Decision: the documented limit, not the server's own (180 with the default
 * `maxBSONDepth` of MongoDB 8), so that a Resource stored here is storable on every supported server.
 */
export const MAX_BSON_DEPTH = 100;

/** Canonical MongoDB Extended JSON v2, the value form of `@unquery/mongodb` operands. */
export type { Ejson } from "@unquery/mongodb";

/** A downgraded Field of `prepareDocument` (the caller makes it a TYPE_DOWNGRADED Warning). */
export interface DowngradedField {
  readonly field: string;
  readonly message: string;
}

const BSON_CODEC: Codec = createCodec({ types: [bson] });
const BSON_ONLY_TAGS: ReadonlySet<string> = new Set(["$oid", "$numberDecimal", "$binary", "$timestamp", "$minKey", "$maxKey"]);
const INT32_MIN = -(2 ** 31);
const INT32_MAX = 2 ** 31 - 1;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const BSON_REGEXP_FLAGS = /^[imsu]*$/;
/**
 * binData subtype 7 (BSON column): the server validates its content and refuses other bytes. Decision: refused in
 * `prepare` whatever the content, rather than checking the column format here.
 */
const BINARY_COLUMN = 7;

interface Walk {
  readonly codec: Codec;
  /** True for documents to store: checks that only apply to stored values run. */
  readonly storage: boolean;
  /** True inside a reference: errors name the Field holding it, as the core names the elements of a `$set`. */
  readonly nested: boolean;
  /** REPR_DOWNGRADE of one value; absent where a value must not change (operands, references), which fail instead. */
  readonly downgrade?: (path: readonly string[], reason: string) => void;
}

/** The field path text of the core warnings (`formatPath`), or quoted segments when a name has no path text. */
function fieldText(path: readonly string[]): string {
  try {
    return formatPath(path);
  } catch {
    return path.map((name) => JSON.stringify(name)).join(".");
  }
}

function unsupported(path: readonly string[], message: string, cause?: unknown): CrudError {
  if (path.length === 0) return new CrudError("UNSUPPORTED", message, { rule: "REPR_NATIVE_STORAGE", cause });
  const field = fieldText(path);
  return new CrudError("UNSUPPORTED", `${field}: ${message}`, { rule: "REPR_NATIVE_STORAGE", data: { field }, cause });
}

/** Own data property, so that a `__proto__` member never reaches the prototype setter. */
function define(target: Record<string, unknown>, name: string, value: unknown): void {
  Object.defineProperty(target, name, { value, writable: true, enumerable: true, configurable: true });
}

// MongoDB would store U+FFFD for a lone surrogate, and cut a name at U+0000 (BSON names are C strings).
function checkString(text: string, path: readonly string[]): void {
  if (!text.isWellFormed()) throw unsupported(path, "a string that is not well formed (lone surrogate) has no BSON form");
}

/** `field`: the path errors name, the member's own path except inside a reference (the Field holding it). */
function checkName(name: string, field: readonly string[]): void {
  if (!name.isWellFormed() || name.includes("\u0000")) {
    throw unsupported(field, "a Field name that is not well formed or holds U+0000 has no BSON form");
  }
}

// Member names starting with `$` are legitimate where the core does not check names: reference payloads and the
// Resources extensions own (JSON Schemas with `$schema`, `$ref`, `$id`; View pipelines with `$match`). Stored as they
// are, MongoDB and the driver would reinterpret some (`{ $ref, $id }` reads as a DBRef, `{ $rel }` as a reference).
// Decision: every such name is stored with one more leading `$` (`$ref` as `$$ref`, `$$x` as `$$$x`) and loses one
// when read; the provider's own DBRef and `{ $rel }` documents keep a single `$`, so they stay unambiguous.
/** A member name of a plain object as stored (see above). */
export const escapeName = (name: string): string => (name.startsWith("$") ? `$${name}` : name);
const unescapeName = (name: string): string => (name.startsWith("$$") ? name.slice(1) : name);

/** A host value with the member names of its plain objects escaped, other values kept (the `nativeValue` payload). */
function escapeNames(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(escapeNames);
  if (!isPlainObject(value)) return value;
  const escaped: Record<string, unknown> = {};
  for (const name of Object.keys(value)) define(escaped, escapeName(name), escapeNames(value[name]));
  return escaped;
}

/** Field names anywhere in a Resource, checked before the core downgrade (its warning path text cannot hold them). */
function checkNames(value: unknown, path: readonly string[]): void {
  if (Array.isArray(value) || value instanceof Set) for (const element of value) checkNames(element, path);
  else if (value instanceof Map) {
    for (const [key, element] of value) {
      checkNames(key, path);
      checkNames(element, path);
    }
  }
  else if (isPlainObject(value)) {
    for (const name of Object.keys(value)) {
      checkName(name, [...path, name]);
      checkNames(value[name], [...path, name]);
    }
  }
}

/** A value of the Server's codec read by the private BSON codec (another copy of a class, an unknown tag), as UNSUPPORTED when refused. */
function throughBsonCodec(value: unknown, codec: Codec, path: readonly string[]): unknown {
  let tree: JsonValue;
  try {
    tree = codec.encode(value);
  } catch (error) {
    if (error instanceof EcsonError) throw unsupported(path, `the value has no valid ECSON form (${error.message})`, error);
    throw error;
  }
  return decodeTree(BSON_CODEC, tree, path);
}

/** `codec.decode`, with an ECSON tree MongoDB holds but the codec refuses reported as UNSUPPORTED. */
function decodeTree(codec: Codec, tree: JsonValue, path: readonly string[]): unknown {
  try {
    return codec.decode(tree);
  } catch (error) {
    if (error instanceof EcsonError) throw unsupported(path, `the value has no valid ECSON form (${error.message})`, error);
    throw error;
  }
}

// Integers within int32 are Int32, other numbers Double (-0, NaN and the infinities too), as the driver would write a
// JavaScript number, but explicit: the driver writes -0 as the Int32 0.
function numberToBson(value: number): Int32 | Double {
  return Number.isInteger(value) && value >= INT32_MIN && value <= INT32_MAX && !Object.is(value, -0) ? new Int32(value) : new Double(value);
}

// A bigint outside int64 has no BSON type, and its plain JSON form (a JSON number) has no exact one either (D192).
function bigintToBson(value: bigint, path: readonly string[]): Long {
  if (value < INT64_MIN || value > INT64_MAX) throw unsupported(path, "an integer outside int64 has no exact BSON form");
  return Long.fromBigInt(value);
}

/** A value stored in its plain JSON form (REPR_DOWNGRADE), or UNSUPPORTED where nothing may change. */
function downgradeValue(value: unknown, path: readonly string[], walk: Walk, reason: string): unknown {
  if (walk.downgrade === undefined) throw unsupported(path, `${reason} has no BSON form`);
  walk.downgrade(path, reason);
  return toDriver(walk.codec.toPlain(value), path, walk);
}

function regexpToBson(value: RegExp, path: readonly string[], walk: Walk): unknown {
  checkString(value.source, path);
  // A BSON pattern is a C string; MongoDB's other flags (x, l) are not ECMAScript's, and d, g, v, y are not MongoDB's.
  if (!BSON_REGEXP_FLAGS.test(value.flags)) return downgradeValue(value, path, walk, `a regular expression with the flags ${value.flags}`);
  if (value.source.includes("\u0000")) return downgradeValue(value, path, walk, "a regular expression with U+0000");
  return new BSONRegExp(value.source, value.flags);
}

// binData subtype 0 reads back as a Uint8Array, so only a Uint8Array is stored as it; the other kinds of `$bytes`
// (ArrayBuffer, Buffer, other typed arrays) would read back as another kind.
function bytesToBson(value: unknown, path: readonly string[], walk: Walk): unknown {
  if (value instanceof Uint8Array && Object.getPrototypeOf(value) === Uint8Array.prototype) return new Binary(new Uint8Array(value), 0);
  return downgradeValue(value, path, walk, "bytes of a kind other than Uint8Array");
}

/** D193: the one collection reference that is a DBRef (one id, no data, a name the driver does not split at a dot). */
function isDbRefPayload(payload: unknown): payload is { collection: string; id: unknown } {
  return (
    isPlainObject(payload) &&
    typeof payload.collection === "string" &&
    !payload.collection.includes(".") &&
    Object.hasOwn(payload, "id") &&
    !Object.hasOwn(payload, "data")
  );
}

// D193. Decision: the driver turns a DBRef collection name with one dot into database and collection (when writing
// and when reading), so such a single-id reference takes the `{ $rel }` form, the one that reads back exactly.
function relToBson(value: unknown, path: readonly string[], walk: Walk): unknown {
  const rel = value instanceof Rel ? value : (throughBsonCodec(value, walk.codec, path) as Rel);
  const codec = value instanceof Rel ? walk.codec : BSON_CODEC;
  // Decision: no per-value downgrade inside a reference: it would change the reference (an id), so it fails.
  const inner: Walk = { codec, storage: walk.storage, nested: true };
  const payload = rel.value;
  if (isDbRefPayload(payload)) {
    checkString(payload.collection, path);
    return new DBRef(payload.collection, toDriver(payload.id, path, inner) as ObjectId);
  }
  return { $rel: toDriver(payload, path, inner) };
}

function bsonOnlyToBson(value: unknown, path: readonly string[], walk: Walk): unknown {
  const host =
    value instanceof EcsonObjectId ||
    value instanceof EcsonDecimal128 ||
    value instanceof EcsonBinary ||
    value instanceof EcsonTimestamp ||
    value instanceof EcsonMinKey ||
    value instanceof EcsonMaxKey
      ? value
      : throughBsonCodec(value, walk.codec, path);
  if (host instanceof EcsonObjectId) return new ObjectId(host.toHexString());
  if (host instanceof EcsonDecimal128) return Decimal128.fromString(host.value);
  if (host instanceof EcsonTimestamp) return new Timestamp({ t: host.t, i: host.i });
  if (host instanceof EcsonMinKey) return new MinKey();
  if (host instanceof EcsonMaxKey) return new MaxKey();
  if (host instanceof EcsonBinary) {
    // binData subtype 0 is where `$bytes` lives: a `$binary` of subtype 0 would read back as bytes (D192).
    if (host.subType === 0) return downgradeValue(value, path, walk, "binData of subtype 0");
    if (host.subType === BINARY_COLUMN && walk.storage) throw unsupported(path, "binData of subtype 7 (BSON column) is validated by MongoDB and not stored as given");
    return new Binary(new Uint8Array(host.bytes), host.subType);
  }
  throw unsupported(path, "the value has no BSON form");
}

/** One host value to its driver value; `path` names the Field holding it. */
function toDriver(value: unknown, path: readonly string[], walk: Walk): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    checkString(value, path);
    return value;
  }
  if (typeof value === "number") return numberToBson(value);
  if (typeof value === "bigint") return bigintToBson(value, path);
  if (Array.isArray(value)) return value.map((element) => toDriver(element, path, walk));
  if (isPlainObject(value)) {
    const document: Document = {};
    for (const name of Object.keys(value)) {
      const field = walk.nested ? path : [...path, name];
      checkName(name, field);
      define(document, escapeName(name), toDriver(value[name], field, walk));
    }
    return document;
  }
  const tag = tagOf(value, walk.codec);
  if (tag === undefined) throw unsupported(path, "a value outside the ECSON model has no BSON form");
  if (!MONGO_NATIVE_TAGS.has(tag)) throw unsupported(path, `${tag} has no BSON type`);
  // A tag of the BSON or References sets that the Server's codec reads as unknown: stored as the value it stands for.
  if (value instanceof UnknownTag) return toDriver(decodeTree(BSON_CODEC, { [tag]: value.value }, path), path, { ...walk, codec: BSON_CODEC });
  if (BSON_ONLY_TAGS.has(tag)) return bsonOnlyToBson(value, path, walk);
  // `$number` and `$bigint` are JavaScript numbers and bigints, mapped above.
  switch (tag) {
    case "$date": {
      const time = (value as Date).getTime();
      return Number.isNaN(time) ? downgradeValue(value, path, walk, "an invalid date") : new Date(time);
    }
    case "$regexp":
      return regexpToBson(value as RegExp, path, walk);
    case "$bytes":
      return bytesToBson(value, path, walk);
    case "$rel":
      return relToBson(value, path, walk);
    default:
      throw unsupported(path, `${tag} has no BSON type`);
  }
}

/** Nesting levels of a driver value: documents (DBRefs too) and arrays count one each, other values none. */
function nesting(value: unknown): number {
  let deepest = 0;
  const stack: [unknown, number][] = [[value, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop() as [unknown, number];
    const children = Array.isArray(node) ? node : node instanceof DBRef ? [node.oid] : isPlainObject(node) ? Object.values(node) : undefined;
    if (children === undefined) continue;
    deepest = Math.max(deepest, depth + 1);
    for (const child of children) stack.push([child, depth + 1]);
  }
  return deepest;
}

/** What MongoDB would refuse or change in a whole document, checked before any write. */
function checkDocument(document: Document): void {
  for (const name of Object.keys(document)) {
    const value: unknown = document[name];
    // The server replaces an empty Timestamp in a top-level field of an inserted or replacing document by the clock.
    if (value instanceof Timestamp && value.t === 0 && value.i === 0) {
      throw unsupported([name], "an empty timestamp in a top-level Field is replaced by MongoDB");
    }
    if (1 + nesting(value) > MAX_BSON_DEPTH) throw unsupported([name], `the document nests deeper than MongoDB's ${MAX_BSON_DEPTH} levels`);
  }
  const size = BSON.calculateObjectSize(document);
  if (size > MAX_BSON_SIZE) throw unsupported([], `the document takes ${size} bytes of BSON, above MongoDB's ${MAX_BSON_SIZE}`);
}

/**
 * A Resource as the document to store: the core downgrade of the tags outside `native` (REPR_DOWNGRADE), then the
 * per-value exceptions of D192 (downgraded with a warning, or UNSUPPORTED), then the driver values. Pure and
 * deterministic: no I/O, no clock, no randomness; never mutates `resource`.
 */
export function prepareDocument(resource: Resource, native: ReadonlySet<string>, codec: Codec): { document: Document; warnings: DowngradedField[] } {
  checkNames(resource, []);
  // FIELDS_NO_PREFIXES keeps these out of Resources; escaped, they would still be top-level `$` names, which the driver
  // refuses in a replacement document, so none is ever produced.
  for (const name of Object.keys(resource)) {
    if (name.startsWith("$")) throw unsupported([name], "a top-level Field name starting with $ cannot be stored");
  }
  const stored = downgrade(resource, native, codec);
  const warnings: DowngradedField[] = stored.fields.map((field) => ({ field, message: `${field} has no native type here: stored in its plain JSON form` }));
  const walk: Walk = {
    codec,
    storage: true,
    nested: false,
    downgrade: (path, reason) => {
      const field = fieldText(path);
      if (!warnings.some((warning) => warning.field === field)) warnings.push({ field, message: `${field}: ${reason} has no BSON form: stored in its plain JSON form` });
    },
  };
  const document = toDriver(stored.resource, [], walk) as Document;
  checkDocument(document);
  return { document, warnings };
}

/** One host value (an operand of a filter, a View or a key) as its driver value: the rules of `prepareDocument`, failing where it downgrades. */
export function toBson(value: unknown, codec: Codec): unknown {
  return toDriver(value, [], { codec, storage: false, nested: false });
}

/** A `$rel` payload read from MongoDB, decoded by the codec (its References set decides between `Rel` and `UnknownTag`). */
function readRef(payload: unknown, path: readonly string[], codec: Codec): unknown {
  return decodeTree(codec, { $rel: codec.encode(payload) }, path);
}

function fromDriver(value: unknown, path: readonly string[], codec: Codec): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "bigint" || typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((element) => fromDriver(element, path, codec));
  if (isPlainObject(value)) {
    const names = Object.keys(value);
    if (names.length === 1 && names[0] === "$rel") return readRef(fromDriver(value.$rel, path, codec), path, codec);
    const resource: Record<string, unknown> = {};
    for (const name of names) {
      const member = unescapeName(name);
      define(resource, member, fromDriver(value[name], [...path, member], codec));
    }
    return resource;
  }
  if (value instanceof Int32 || value instanceof Double) return value.value;
  // A driver Timestamp is a Long too: tested first.
  if (value instanceof Timestamp) return decodeTree(codec, { $timestamp: { t: value.t, i: value.i } }, path);
  if (value instanceof Long) return value.toBigInt();
  if (value instanceof Date) {
    // A BSON date outside the range of an ECMAScript Date, written by another tool.
    if (Number.isNaN(value.getTime())) throw unsupported(path, "a BSON date outside the range of an ECMAScript Date has no host value");
    return new Date(value.getTime());
  }
  if (value instanceof BSONRegExp || value instanceof RegExp) {
    const [source, flags] = value instanceof BSONRegExp ? [value.pattern, value.options] : [value.source, value.flags];
    try {
      return new RegExp(source, flags);
    } catch (error) {
      throw unsupported(path, `the BSON regular expression /${source}/${flags} has no ECMAScript form`, error);
    }
  }
  if (value instanceof Binary) {
    // A copy as a plain Uint8Array (the driver may hand a Buffer view).
    if (value.sub_type === 0) return new Uint8Array(value.buffer.subarray(0, value.position));
    return decodeTree(codec, { $binary: { base64: value.toString("base64"), subType: value.sub_type.toString(16).padStart(2, "0") } }, path);
  }
  if (value instanceof ObjectId) return decodeTree(codec, { $oid: value.toHexString() }, path);
  if (value instanceof Decimal128) return decodeTree(codec, { $numberDecimal: value.toString() }, path);
  if (value instanceof MinKey) return decodeTree(codec, { $minKey: 1 }, path);
  if (value instanceof MaxKey) return decodeTree(codec, { $maxKey: 1 }, path);
  if (value instanceof DBRef) {
    // Only the DBRef this provider writes reads back: another database or other members have no `$rel` form.
    if (value.db !== undefined || Object.keys(value.fields).length > 0) throw unsupported(path, "a DBRef with $db or other members has no reference form");
    return readRef({ collection: value.collection, id: fromDriver(value.oid, path, codec) }, path, codec);
  }
  // BSON undefined, written by another tool: no `null` either, since MongoDB's `$eq: null` does not match it (D192).
  if (value === undefined) throw unsupported(path, "BSON undefined has no host value");
  throw unsupported(path, `the BSON type ${bsonTypeName(value)} has no host value`);
}

/**
 * Driver values read with `READ_OPTIONS` to host values: Long and bigint to `bigint`, Int32 and Double to `number`,
 * regular expressions to `RegExp`, binData subtype 0 to `Uint8Array`, DBRefs and `{ $rel }` documents to references,
 * the BSON-only types to the codec's values (`@ecson/bson` instances with the BSON set, `UnknownTag` without it).
 * Documents are rebuilt with own data properties (`__proto__` is a member).
 */
export function fromBson(value: unknown, codec: Codec): unknown {
  return fromDriver(value, [], codec);
}

/**
 * The MongoDB `$type` alias of a driver value (`missing` for `undefined`). A JavaScript number, as read with
 * `promoteValues`, is named by the rule this provider writes it with (`int` within int32, else `double`).
 */
export function bsonTypeName(value: unknown): string {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "string") return "string";
  if (typeof value === "bigint") return "long";
  if (typeof value === "number") return numberToBson(value) instanceof Int32 ? "int" : "double";
  if (Array.isArray(value)) return "array";
  if (value instanceof Date) return "date";
  if (value instanceof RegExp || value instanceof BSONRegExp) return "regex";
  if (value instanceof Int32) return "int";
  if (value instanceof Double) return "double";
  if (value instanceof Timestamp) return "timestamp";
  if (value instanceof Long) return "long";
  if (value instanceof Binary) return "binData";
  if (value instanceof ObjectId) return "objectId";
  if (value instanceof Decimal128) return "decimal";
  if (value instanceof MinKey) return "minKey";
  if (value instanceof MaxKey) return "maxKey";
  if (value instanceof Code) return value.scope === null || value.scope === undefined ? "javascript" : "javascriptWithScope";
  if (value instanceof BSONSymbol) return "symbol";
  return "object";
}

/** The walk of an operand: without `downgrade`, so a value stored in another form fails. */
const OPERAND_WALK: Walk = { codec: BSON_CODEC, storage: false, nested: false };

/**
 * The `nativeValue` hook of `@unquery/mongodb` (D192, D193): an operand of a type the translator has no BSON form for,
 * in the form `prepareDocument` stores it, or `undefined` (the translator then fails, NO_COERCION) where it is stored
 * in another form. A regular expression is a BSON regular expression only with the flags `imsu` and without U+0000
 * (`$regularExpression`); bytes are binData subtype 0 only as an exact `Uint8Array` (`$binary`); a reference is
 * `{ $rel: <payload> }` with nested values encoded by the translator and member names starting with `$` escaped as
 * stored (the translator refuses them in an operand, so such a reference never matches), and the single-id DBRef
 * is left to the translator's own default (its D51), which is the same DBRef.
 */
export const nativeValue: NativeValue = (context) => {
  switch (context.tag) {
    case "$regexp":
    case "$bytes": {
      const value = context.value;
      if (context.tag === "$regexp" && !(value instanceof RegExp)) return undefined;
      try {
        const driver = context.tag === "$regexp" ? regexpToBson(value as RegExp, [], OPERAND_WALK) : bytesToBson(value, [], OPERAND_WALK);
        return BSON.EJSON.serialize(driver, { relaxed: false }) as Ejson;
      } catch (error) {
        if (error instanceof CrudError) return undefined; // stored in its plain JSON form (REPR_DOWNGRADE): no exact operand
        throw error;
      }
    }
    case "$rel": {
      const payload = context.value instanceof Rel ? context.value.value : (decodeTree(BSON_CODEC, { $rel: context.payload }, []) as Rel).value;
      if (isDbRefPayload(payload)) return undefined;
      return { $rel: context.encode(escapeNames(payload)) };
    }
    default:
      return undefined;
  }
};
