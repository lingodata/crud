// Host value description language and structural comparison of host values
// (common vector format, sections 3 and 4), ported from UnQuery's runner, plus the matcher
// descriptions of the CRUD additions (README, section 3) and `toDescription` for failure
// messages. Temporal and unknown tags are built through a codec of the core type set only: the
// description names the value, ECSON only constructs it. With a codec (`DescriptionOptions`), a tag
// the codec knows names the codec's host value (a `$rel` names a `Rel`), and values of such types
// compare by their ECSON tree (D88).
import { createCodec, isTypedValue, OpaqueTemporal, UnknownTag } from "@ecson/core";
import type { Codec, JsonValue } from "@ecson/core";

/**
 * How descriptions are read and compared. `codec`: the Server codec of the case (`options.server.codec`); an
 * `unknown` description whose tag it knows builds the codec's host value, and host values of its extension types
 * are equal when their ECSON trees are (D88). Without it, the core type set only.
 */
export interface DescriptionOptions {
  readonly codec?: Codec;
}

/**
 * The core type set alone (D111): since `@ecson/core` 0.2.0 the default codec also reads `$rel` and `$error`, but an
 * `unknown` description names a tag outside the core set, whatever the default codec knows.
 */
const CORE: Codec = createCodec({ typeSets: { references: false, error: false } });

const TEMPORAL_KINDS = ["Instant", "ZonedDateTime", "PlainDateTime", "PlainDate", "PlainTime", "PlainYearMonth", "PlainMonthDay", "Duration"];

const BYTES_KINDS: Record<string, number> = {
  ArrayBuffer: 1,
  Buffer: 1,
  Int8Array: 1,
  Uint8Array: 1,
  Uint8ClampedArray: 1,
  Int16Array: 2,
  Uint16Array: 2,
  Float16Array: 2,
  Int32Array: 4,
  Uint32Array: 4,
  Float32Array: 4,
  Float64Array: 8,
  BigInt64Array: 8,
  BigUint64Array: 8,
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function own(target: Record<string, unknown>, key: string, value: unknown): void {
  // defineProperty keeps "__proto__" an own data property.
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function bytesOf(kind: string, base64: unknown): unknown {
  const size = BYTES_KINDS[kind];
  if (size === undefined) throw new Error(`description: unknown bytes kind "${kind}"`);
  if (typeof base64 !== "string") throw new Error("description: bytes needs a base64 string");
  const binary = atob(base64);
  if (binary.length % size !== 0) throw new Error(`description: ${binary.length} bytes is not a multiple of ${size} (${kind})`);
  const raw = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  if (kind === "ArrayBuffer") return raw.buffer;
  if (kind === "Buffer") {
    const buffer = (globalThis as { Buffer?: { from(b: ArrayBuffer): unknown } }).Buffer;
    if (buffer === undefined) throw new Error("description: Buffer is not available");
    return buffer.from(raw.buffer);
  }
  const ctor = (globalThis as Record<string, unknown>)[kind] as (new (b: ArrayBuffer) => unknown) | undefined;
  if (ctor === undefined) throw new Error(`description: ${kind} is not available`);
  return new ctor(raw.buffer); // little-endian hosts only (every supported runtime)
}

function list(d: Record<string, unknown>, key: string): unknown[] {
  const value = d[key];
  if (!Array.isArray(value)) throw new Error(`description: "${String(d.type)}" needs an array "${key}"`);
  return value;
}

// Section 4.1: host values outside the ECSON model, as built by the ECSON TypeScript runner.
class OutOfModelPoint {
  x = 1;
}

// Description `toJSON`: an instance of an unregistered class, without a tag, whose toJSON returns `value`.
class WithToJSON {
  readonly #value: unknown;
  constructor(value: unknown) {
    this.#value = value;
  }
  toJSON(): unknown {
    return this.#value;
  }
}

function hostValue(name: unknown): unknown {
  switch (name) {
    case "function":
      return () => 1;
    case "function-with-tojson":
      return Object.assign(() => 1, { toJSON: () => "called" });
    case "class-constructor":
      return class Point {};
    case "class-instance":
      return new OutOfModelPoint();
    case "error":
      return new Error("x");
    case "weakmap":
      return new WeakMap();
    case "weakset":
      return new WeakSet();
    case "dataview":
      return new DataView(new ArrayBuffer(2));
    case "boxed-string":
      return new String("x");
    case "boxed-number":
      return new Number(2);
    case "boxed-boolean":
      return new Boolean(false);
    case "symbol-key-object":
      return { [Symbol("k")]: 1 };
    case "promise":
      return Promise.resolve(1);
    default:
      throw new Error(`description: unknown host value "${String(name)}"`);
  }
}

/** Builds the host value that the description `d` names (common format, section 4). */
export function fromDescription(d: unknown, options: DescriptionOptions = {}): unknown {
  const from = (x: unknown): unknown => fromDescription(x, options);
  if (d === null || typeof d === "boolean" || typeof d === "string") return d;
  if (typeof d === "number") {
    if (!Number.isFinite(d) || Object.is(d, -0)) throw new Error(`description: number ${String(d)} must be written as { "type": "number" }`);
    return d;
  }
  if (Array.isArray(d)) return d.map(from);
  if (!isRecord(d)) throw new Error("description: unsupported JSON value");
  switch (d.type) {
    case "object": {
      const out: Record<string, unknown> = {};
      if (d.entries !== undefined) {
        for (const entry of list(d, "entries")) {
          if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") throw new Error("description: object entries are [key, description] pairs");
          own(out, entry[0], from(entry[1]));
        }
      } else if (isRecord(d.value)) {
        for (const key of Object.keys(d.value)) own(out, key, from(d.value[key]));
      } else throw new Error('description: object needs "entries" or "value"');
      return out;
    }
    case "array":
      return list(d, "values").map(from);
    case "undefined":
      return undefined;
    case "number": {
      const table: Record<string, number> = { NaN: NaN, Infinity: Infinity, "-Infinity": -Infinity, "-0": -0 };
      const value = table[d.value as string];
      if (value === undefined) throw new Error(`description: unknown number "${String(d.value)}"`);
      return value;
    }
    case "bigint":
      if (typeof d.value !== "string" || !/^-?\d+$/.test(d.value)) throw new Error("description: bigint needs a decimal string");
      return BigInt(d.value);
    case "date": {
      if (d.value === null) return new Date(NaN);
      if (typeof d.value !== "string") throw new Error("description: date needs a string or null");
      return new Date(d.value);
    }
    case "regexp":
      return new RegExp(d.source as string, d.flags as string | undefined);
    case "set":
      return new Set(list(d, "values").map(from));
    case "map":
      return new Map(
        list(d, "entries").map((e) => {
          if (!Array.isArray(e) || e.length !== 2) throw new Error("description: map entries are [key, value] pairs");
          return [from(e[0]), from(e[1])] as const;
        }),
      );
    case "bytes":
      return bytesOf(d.kind as string, d.base64);
    case "temporal": {
      if (typeof d.kind !== "string" || !TEMPORAL_KINDS.includes(d.kind)) throw new Error(`description: unknown Temporal kind "${String(d.kind)}"`);
      return CORE.decode({ [`$${d.kind.toLowerCase()}`]: d.value } as never);
    }
    case "unknown": {
      const value = CORE.decode({ [d.tag as string]: d.value } as never);
      if (!(value instanceof UnknownTag)) throw new Error(`description: tag ${String(d.tag)} is a core ECSON tag, not an unknown tag`);
      // D88: a tag of the case's codec (`$rel` with `references`) builds that codec's host value.
      return options.codec === undefined ? value : options.codec.decode({ [d.tag as string]: d.value } as never);
    }
    case "host":
      return hostValue(d.name);
    case "toJSON":
      return new WithToJSON(from(d.value));
    case "match":
      throw new Error("description: a matcher compares values, it cannot build one (use it in expect, not in input or fixtures)");
    default:
      throw new Error(`description: unsupported type "${String(d.type)}"`);
  }
}

// ---- structural comparison (section 3, "Comparing host values") ----

function temporalParts(v: unknown): { kind: string; text: string } | undefined {
  if (v instanceof OpaqueTemporal) return { kind: v.kind, text: v.value };
  const native = (globalThis as { Temporal?: Record<string, unknown> }).Temporal;
  if (native === undefined || typeof v !== "object" || v === null) return undefined;
  for (const kind of TEMPORAL_KINDS) {
    const cls = native[kind];
    if (typeof cls === "function" && v instanceof cls) return { kind, text: String(v) };
  }
  return undefined;
}

function bytesView(v: unknown): Uint8Array | undefined {
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return undefined;
}

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

function sameSequence(a: readonly unknown[], b: readonly unknown[], options: DescriptionOptions): boolean {
  return a.length === b.length && a.every((x, i) => hostEquals(x, b[i], options));
}

/** D88: the ECSON tree of a host value of a codec type (a typed value), undefined for anything else. */
function typedTree(v: unknown, codec: Codec): JsonValue | undefined {
  try {
    const tree = codec.encode(v);
    return isTypedValue(tree) ? tree : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Structural equality of host values: NaN equals NaN, -0 differs from 0, dates by time value
 * (invalid equal), symbols by registry key or description, bytes by kind and content, arrays,
 * sets and maps in order, plain objects by members in any order, Temporal by kind and string
 * (native and opaque alike), unknown tags by tag and raw JSON. With `options.codec`, other non-plain objects
 * (extension types such as `Rel`) are equal when the codec encodes both to the same typed value (D88).
 */
export function hostEquals(a: unknown, b: unknown, options: DescriptionOptions = {}): boolean {
  if (typeof a === "symbol" || typeof b === "symbol") {
    if (typeof a !== "symbol" || typeof b !== "symbol") return false;
    const keyA = Symbol.keyFor(a);
    const keyB = Symbol.keyFor(b);
    return keyA !== undefined || keyB !== undefined ? keyA === keyB : a.description === b.description;
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return Object.is(a, b);
  const ta = temporalParts(a);
  const tb = temporalParts(b);
  if (ta !== undefined || tb !== undefined) return ta !== undefined && tb !== undefined && ta.kind === tb.kind && ta.text === tb.text;
  if (a instanceof UnknownTag || b instanceof UnknownTag) {
    return a instanceof UnknownTag && b instanceof UnknownTag && a.tag === b.tag && hostEquals(a.value, b.value);
  }
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && sameSequence(a, b, options);
  if (a instanceof Date || b instanceof Date) {
    if (!(a instanceof Date) || !(b instanceof Date)) return false;
    return Object.is(a.getTime(), b.getTime());
  }
  if (a instanceof RegExp || b instanceof RegExp) {
    return a instanceof RegExp && b instanceof RegExp && a.source === b.source && a.flags === b.flags;
  }
  if (a instanceof Set || b instanceof Set) return a instanceof Set && b instanceof Set && sameSequence([...a], [...b], options);
  if (a instanceof Map || b instanceof Map) {
    return a instanceof Map && b instanceof Map && a.size === b.size && sameSequence([...a].flat(), [...b].flat(), options);
  }
  const bytesA = bytesView(a);
  const bytesB = bytesView(b);
  if (bytesA !== undefined || bytesB !== undefined) {
    if (bytesA === undefined || bytesB === undefined || a.constructor !== b.constructor) return false;
    return bytesA.length === bytesB.length && bytesA.every((v, i) => v === bytesB[i]);
  }
  if (options.codec !== undefined && (!isPlain(a) || !isPlain(b))) {
    // D88: extension host values (a `Rel`) by their ECSON tree.
    const treeA = typedTree(a, options.codec);
    const treeB = typedTree(b, options.codec);
    return treeA !== undefined && treeB !== undefined && hostEquals(treeA, treeB);
  }
  if (!isPlain(a) || !isPlain(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && hostEquals(a[k], b[k], options));
}

// ---- matchers (CRUD additions to the host value description language) ----

export const MATCHER_KINDS = ["uuidv7", "uuid-base64url", "any", "crc32-base64url", "string"] as const;
export type MatcherKind = (typeof MATCHER_KINDS)[number];

/** Decodes unpadded base64url; undefined unless the text is canonical (re-encodes to itself). */
function base64urlBytes(text: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return undefined;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    return undefined;
  }
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const again = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return again === text ? bytes : undefined;
}

/** Whether `actual` satisfies the matcher kind. */
export function matchesKind(actual: unknown, kind: unknown): boolean {
  switch (kind) {
    case "any":
      return true;
    case "string":
      return typeof actual === "string";
    case "uuidv7":
      return typeof actual === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(actual);
    case "uuid-base64url":
      return typeof actual === "string" && actual.length === 22 && base64urlBytes(actual)?.length === 16;
    case "crc32-base64url":
      return typeof actual === "string" && actual.length === 6 && base64urlBytes(actual)?.length === 4;
    default:
      throw new Error(`description: unknown matcher kind "${String(kind)}"`);
  }
}

const isMatcher = (d: unknown): d is { type: "match"; kind: unknown } => isRecord(d) && d.type === "match";

function sameSequenceMatching(actual: readonly unknown[], expected: readonly unknown[], options: DescriptionOptions): boolean {
  return actual.length === expected.length && expected.every((d, i) => matches(actual[i], d, options));
}

/**
 * Structural comparison of a host value with a description: like `hostEquals(actual,
 * fromDescription(d))`, except that matcher descriptions (`{ "type": "match", "kind": ... }`)
 * may appear anywhere in `d`, including inside objects, arrays, sets and maps. Plain objects are
 * compared by members in any order (the member sets must be equal), arrays, sets and maps in order.
 * `options` as for `fromDescription` and `hostEquals`.
 */
export function matches(actual: unknown, d: unknown, options: DescriptionOptions = {}): boolean {
  if (Array.isArray(d)) return Array.isArray(actual) && sameSequenceMatching(actual, d, options);
  if (!isRecord(d)) return hostEquals(actual, fromDescription(d, options), options);
  switch (d.type) {
    case "match":
      return matchesKind(actual, d.kind);
    case "array":
      return Array.isArray(actual) && sameSequenceMatching(actual, list(d, "values"), options);
    case "object": {
      if (!isPlain(actual)) return false;
      let entries: [string, unknown][];
      if (d.entries !== undefined) {
        entries = list(d, "entries").map((entry) => {
          if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") throw new Error("description: object entries are [key, description] pairs");
          return [entry[0], entry[1]];
        });
      } else if (isRecord(d.value)) entries = Object.keys(d.value).map((k) => [k, (d.value as Record<string, unknown>)[k]]);
      else throw new Error('description: object needs "entries" or "value"');
      return Object.keys(actual).length === entries.length && entries.every(([k, v]) => Object.hasOwn(actual, k) && matches(actual[k], v, options));
    }
    case "set":
      return actual instanceof Set && sameSequenceMatching([...actual], list(d, "values"), options);
    case "map": {
      if (!(actual instanceof Map)) return false;
      const entries = list(d, "entries");
      if (entries.some((e) => !Array.isArray(e) || e.length !== 2)) throw new Error("description: map entries are [key, value] pairs");
      const flat = (entries as unknown[][]).flat();
      return actual.size === entries.length && sameSequenceMatching([...actual].flat(), flat, options);
    }
    default:
      return hostEquals(actual, fromDescription(d, options), options);
  }
}

/**
 * Comparison of a plain JSON value (an `expect.meta` member, an `error.data` member) with the
 * actual value: matcher objects are allowed anywhere; other objects must have exactly the same
 * members, arrays the same items in order, everything else is equal by `Object.is`.
 */
export function matchesJson(actual: unknown, expected: unknown): boolean {
  if (isMatcher(expected)) return matchesKind(actual, expected.kind);
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((e, i) => matchesJson(actual[i], e));
  if (isRecord(expected)) {
    if (!isPlain(actual)) return false;
    const keys = Object.keys(expected);
    return Object.keys(actual).length === keys.length && keys.every((k) => Object.hasOwn(actual, k) && matchesJson(actual[k], expected[k]));
  }
  return Object.is(actual, expected);
}

// ---- host value to description (for failure messages) ----

function base64Of(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/**
 * The description of a host value: the inverse of `fromDescription` for every value in the
 * language, best effort for values outside it (a `host` description with the constructor name;
 * `fromDescription` rejects those). Meant for readable failure messages. With `options.codec`, a host value of an
 * extension type is described as the `unknown` description of its typed value, which that codec reads back (D88).
 */
export function toDescription(value: unknown, options: DescriptionOptions = {}): unknown {
  const to = (v: unknown): unknown => toDescription(v, options);
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (value === undefined) return { type: "undefined" };
  if (typeof value === "number") {
    if (Object.is(value, -0)) return { type: "number", value: "-0" };
    return Number.isFinite(value) ? value : { type: "number", value: String(value) };
  }
  if (typeof value === "bigint") return { type: "bigint", value: String(value) };
  if (typeof value === "symbol") return { type: "host", name: "symbol", description: value.description ?? null };
  if (typeof value === "function") return { type: "host", name: "function" };
  const temporal = temporalParts(value);
  if (temporal !== undefined) return { type: "temporal", kind: temporal.kind, value: temporal.text };
  if (value instanceof UnknownTag) return { type: "unknown", tag: value.tag, value: value.value };
  if (Array.isArray(value)) return value.map(to);
  if (value instanceof Date) return { type: "date", value: Number.isNaN(value.getTime()) ? null : value.toISOString() };
  if (value instanceof RegExp) return { type: "regexp", source: value.source, flags: value.flags };
  if (value instanceof Set) return { type: "set", values: [...value].map(to) };
  if (value instanceof Map) return { type: "map", entries: [...value].map(([k, v]) => [to(k), to(v)]) };
  const bytes = bytesView(value);
  if (bytes !== undefined) {
    const kind = value instanceof ArrayBuffer ? "ArrayBuffer" : (value as { constructor: { name: string } }).constructor.name;
    return { type: "bytes", kind, base64: base64Of(bytes) };
  }
  if (isPlain(value)) {
    const members: Record<string, unknown> = {};
    for (const key of Object.keys(value)) own(members, key, to(value[key]));
    return { type: "object", value: members };
  }
  const tree = options.codec === undefined ? undefined : typedTree(value, options.codec);
  if (tree !== undefined) {
    const [tag, raw] = Object.entries(tree as Record<string, JsonValue>)[0] as [string, JsonValue];
    return { type: "unknown", tag, value: raw };
  }
  return { type: "host", name: "object", constructor: (value as { constructor?: { name?: string } }).constructor?.name ?? null };
}
