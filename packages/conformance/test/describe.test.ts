import { OpaqueTemporal, UnknownTag } from "@ecson/core";
import { assert, harness } from "../../../test-support/harness.ts";
import { fromDescription, hostEquals, matches, matchesJson, matchesKind, toDescription } from "@crud-api/conformance";

const { test } = harness(import.meta.url);

test("plain values describe themselves", () => {
  assert.equal(fromDescription(null), null);
  assert.equal(fromDescription(true), true);
  assert.equal(fromDescription("x"), "x");
  assert.equal(fromDescription(1.5), 1.5);
  assert.deepEqual(fromDescription([1, "a", [null]]), [1, "a", [null]]);
});
test("-0 and non-finite numbers need the number description", () => {
  assert.throws(() => fromDescription(-0));
  assert.ok(Object.is(fromDescription({ type: "number", value: "-0" }), -0));
  assert.ok(Number.isNaN(fromDescription({ type: "number", value: "NaN" })));
  assert.equal(fromDescription({ type: "number", value: "Infinity" }), Infinity);
  assert.equal(fromDescription({ type: "number", value: "-Infinity" }), -Infinity);
  assert.throws(() => fromDescription({ type: "number", value: "1" }));
});
test("object: entries form keeps order and odd keys", () => {
  const o = fromDescription({ type: "object", entries: [["b", 1], ["$a", { type: "undefined" }], ["__proto__", 2]] }) as Record<string, unknown>;
  assert.deepEqual(Object.keys(o), ["b", "$a", "__proto__"]);
  assert.equal(Object.getPrototypeOf(o), Object.prototype);
  assert.equal(Object.getOwnPropertyDescriptor(o, "__proto__")?.value, 2);
});
test("object: value form is shorthand, nested descriptions apply", () => {
  const o = fromDescription({ type: "object", value: { a: { type: "bigint", value: "1" }, b: [1] } });
  assert.deepEqual(o, { a: 1n, b: [1] });
  const proto = fromDescription(JSON.parse('{"type":"object","value":{"__proto__":1}}')) as object;
  assert.deepEqual(Object.keys(proto), ["__proto__"]);
});
test("a JSON object without a known type is rejected", () => {
  assert.throws(() => fromDescription({ a: 1 }));
  assert.throws(() => fromDescription({ type: "class", ctor: "acme.Money", value: 1 })); // needs options.classes, not used by CRUD vectors
  assert.throws(() => fromDescription({ type: "object" }));
});
test("array long form", () => assert.deepEqual(fromDescription({ type: "array", values: [1, { type: "undefined" }] }), [1, undefined]));
test("undefined", () => assert.equal(fromDescription({ type: "undefined" }), undefined));
test("bigint", () => {
  assert.equal(fromDescription({ type: "bigint", value: "-42" }), -42n);
  assert.throws(() => fromDescription({ type: "bigint", value: "4.2" }));
});
test("date, expanded year and invalid", () => {
  assert.equal((fromDescription({ type: "date", value: "2024-01-15T00:00:00.000Z" }) as Date).getTime(), Date.UTC(2024, 0, 15));
  assert.equal((fromDescription({ type: "date", value: "+275760-09-13T00:00:00.000Z" }) as Date).getTime(), 8.64e15);
  assert.ok(Number.isNaN((fromDescription({ type: "date", value: null }) as Date).getTime()));
});
test("regexp", () => {
  const r = fromDescription({ type: "regexp", source: "^a", flags: "gi" }) as RegExp;
  assert.equal(r.source, "^a");
  assert.equal(r.flags, "gi");
  assert.equal((fromDescription({ type: "regexp", source: "a" }) as RegExp).flags, "");
});
test("set and map keep order", () => {
  assert.deepEqual([...(fromDescription({ type: "set", values: [2, 1, { type: "bigint", value: "3" }] }) as Set<unknown>)], [2, 1, 3n]);
  const m = fromDescription({ type: "map", entries: [["a", 1], [{ type: "bigint", value: "2" }, [3]]] }) as Map<unknown, unknown>;
  assert.deepEqual([...m], [["a", 1], [2n, [3]]]);
});
test("bytes of each width", () => {
  assert.deepEqual([...(fromDescription({ type: "bytes", kind: "Uint8Array", base64: "AQID" }) as Uint8Array)], [1, 2, 3]);
  assert.ok(fromDescription({ type: "bytes", kind: "ArrayBuffer", base64: "AQID" }) instanceof ArrayBuffer);
  assert.deepEqual([...(fromDescription({ type: "bytes", kind: "Float32Array", base64: "AACAPw==" }) as Float32Array)], [1]);
  assert.deepEqual([...(fromDescription({ type: "bytes", kind: "Uint16Array", base64: "AQA=" }) as Uint16Array)], [1]);
  assert.throws(() => fromDescription({ type: "bytes", kind: "Uint16Array", base64: "AQ==" }));
  assert.throws(() => fromDescription({ type: "bytes", kind: "Nope", base64: "" }));
});
test("temporal is built by ECSON, native or opaque", () => {
  const v = fromDescription({ type: "temporal", kind: "PlainDate", value: "2024-01-15" });
  assert.equal(String(v), "2024-01-15");
  const opaque = fromDescription({ type: "temporal", kind: "PlainDate", value: "2024-01-15[u-ca=hebrew]" });
  assert.equal(String(opaque), "2024-01-15[u-ca=hebrew]");
  assert.throws(() => fromDescription({ type: "temporal", kind: "PlainDate", value: "nope" }));
  assert.throws(() => fromDescription({ type: "temporal", kind: "Nope", value: "x" }));
  if (!(globalThis as { Temporal?: unknown }).Temporal) {
    assert.ok(v instanceof OpaqueTemporal);
    assert.equal((v as OpaqueTemporal).kind, "PlainDate");
  }
});
test("unknown tag keeps the raw value", () => {
  const u = fromDescription({ type: "unknown", tag: "$oid", value: { a: [1] } }) as UnknownTag;
  assert.ok(u instanceof UnknownTag);
  assert.equal(u.tag, "$oid");
  assert.deepEqual(u.value, { a: [1] });
  assert.throws(() => fromDescription({ type: "unknown", tag: "$date", value: "2024-01-15T00:00:00.000Z" }));
});

// hostEquals (common format, section 3)
test("host values outside the ECSON model (section 4.1)", () => {
  assert.equal(typeof fromDescription({ type: "host", name: "function" }), "function");
  assert.equal(typeof fromDescription({ type: "host", name: "class-constructor" }), "function");
  assert.equal((fromDescription({ type: "host", name: "function-with-tojson" }) as { toJSON(): unknown }).toJSON(), "called");
  const point = fromDescription({ type: "host", name: "class-instance" }) as { x: number };
  assert.equal(point.x, 1);
  assert.notEqual(Object.getPrototypeOf(point), Object.prototype);
  assert.ok(fromDescription({ type: "host", name: "error" }) instanceof Error);
  assert.ok(fromDescription({ type: "host", name: "weakmap" }) instanceof WeakMap);
  assert.ok(fromDescription({ type: "host", name: "weakset" }) instanceof WeakSet);
  assert.ok(fromDescription({ type: "host", name: "dataview" }) instanceof DataView);
  assert.ok(fromDescription({ type: "host", name: "boxed-string" }) instanceof String);
  assert.ok(fromDescription({ type: "host", name: "boxed-number" }) instanceof Number);
  assert.ok(fromDescription({ type: "host", name: "boxed-boolean" }) instanceof Boolean);
  assert.ok(fromDescription({ type: "host", name: "promise" }) instanceof Promise);
  const keyed = fromDescription({ type: "host", name: "symbol-key-object" }) as object;
  assert.equal(Object.getOwnPropertySymbols(keyed).length, 1);
  assert.deepEqual(Object.keys(keyed), []);
  assert.throws(() => fromDescription({ type: "host", name: "nope" }), /unknown host value/);
});
test("toJSON: an unregistered class whose toJSON returns the described value", () => {
  const value = fromDescription({ type: "toJSON", value: { type: "date", value: "1970-01-01T00:00:00.000Z" } }) as { toJSON(): unknown };
  assert.notEqual(Object.getPrototypeOf(value), Object.prototype);
  assert.deepEqual(value.toJSON(), new Date(0));
});
test("NaN equals NaN, -0 differs from 0", () => {
  assert.ok(hostEquals(NaN, NaN));
  assert.equal(hostEquals(-0, 0), false);
  assert.ok(hostEquals(1, 1.0));
  assert.equal(hostEquals(1n, 1), false);
  assert.equal(hostEquals(null, undefined), false);
});
test("dates by time value, invalid dates equal each other", () => {
  assert.ok(hostEquals(new Date(5), new Date(5)));
  assert.equal(hostEquals(new Date(5), new Date(6)), false);
  assert.ok(hostEquals(new Date(NaN), new Date(NaN)));
  assert.equal(hostEquals(new Date(NaN), new Date(0)), false);
});
test("objects by members in any order; arrays, sets and maps in order", () => {
  assert.ok(hostEquals({ a: 1, b: [1, { c: 2, d: 3 }] }, { b: [1, { d: 3, c: 2 }], a: 1 }));
  assert.equal(hostEquals({ a: 1 }, { a: 1, b: undefined }), false);
  assert.equal(hostEquals({ a: undefined }, {}), false);
  assert.equal(hostEquals([1, 2], [2, 1]), false);
  assert.equal(hostEquals([], {}), false);
  assert.ok(hostEquals(new Set([1, 2]), new Set([1, 2])));
  assert.equal(hostEquals(new Set([1, 2]), new Set([2, 1])), false);
  assert.ok(hostEquals(new Map([["a", 1], ["b", 2]]), new Map([["a", 1], ["b", 2]])));
  assert.equal(hostEquals(new Map([["a", 1], ["b", 2]]), new Map([["b", 2], ["a", 1]])), false);
  assert.equal(hostEquals(new Map([["a", 1]]), new Map([["a", 2]])), false);
});
test("class instances are not plain objects", () => {
  class P { a = 1; }
  assert.equal(hostEquals(new P(), { a: 1 }), false);
});
test("regexps by source and flags", () => {
  assert.ok(hostEquals(/a/i, /a/i));
  assert.equal(hostEquals(/a/i, /a/), false);
});
test("bytes by kind and content", () => {
  assert.ok(hostEquals(new Uint8Array([1, 2]), new Uint8Array([1, 2])));
  assert.equal(hostEquals(new Uint8Array([1, 2]), new Uint8Array([1, 3])), false);
  assert.equal(hostEquals(new Uint8Array([1, 0]), new Uint16Array([1])), false);
  assert.ok(hostEquals(new Uint8Array([1]).buffer, new Uint8Array([1]).buffer));
  assert.equal(hostEquals(new Uint8Array([1]).buffer, new Uint8Array([1])), false);
});
test("symbols: unique by description, registered by key", () => {
  assert.ok(hostEquals(Symbol("a"), Symbol("a")));
  assert.equal(hostEquals(Symbol("a"), Symbol("b")), false);
  assert.equal(hostEquals(Symbol("a"), Symbol.for("a")), false);
  assert.ok(hostEquals(Symbol.for("a"), Symbol.for("a")));
});
test("Temporal by kind and string", () => {
  const a = fromDescription({ type: "temporal", kind: "PlainDate", value: "2024-01-15" });
  assert.ok(hostEquals(a, fromDescription({ type: "temporal", kind: "PlainDate", value: "2024-01-15" })));
  assert.equal(hostEquals(a, fromDescription({ type: "temporal", kind: "PlainDate", value: "2024-01-16" })), false);
  assert.equal(hostEquals(a, fromDescription({ type: "temporal", kind: "PlainDateTime", value: "2024-01-15T00:00:00" })), false);
  assert.equal(hostEquals(a, "2024-01-15"), false);
});
test("opaque Temporal compares with kind and value", () => {
  assert.ok(hostEquals(new OpaqueTemporal("PlainDate", "2024-01-15"), new OpaqueTemporal("PlainDate", "2024-01-15")));
  assert.equal(hostEquals(new OpaqueTemporal("PlainDate", "2024-01-15"), new OpaqueTemporal("PlainDate", "2024-01-15[u-ca=hebrew]")), false);
});
test("unknown tags by tag and raw JSON, members in any order", () => {
  const u = (tag: string, value: unknown) => fromDescription({ type: "unknown", tag, value });
  assert.ok(hostEquals(u("$x", { a: 1, b: 2 }), u("$x", { b: 2, a: 1 })));
  assert.equal(hostEquals(u("$x", { a: 1 }), u("$y", { a: 1 })), false);
  assert.equal(hostEquals(u("$x", [1, 2]), u("$x", [2, 1])), false);
  assert.equal(hostEquals(u("$x", 1), { tag: "$x", value: 1 }), false);
});

// ---- CRUD additions ----

const UUID7 = "018f4a52-7b3c-7abc-8def-0123456789ab";
const UUID7_B64 = "AY9KUns8eryN7wEjRWeJqw"; // 22 characters, 16 bytes
const CRC = "AAECAw"; // bytes 00 01 02 03

test("matchers: uuidv7", () => {
  assert.ok(matchesKind(UUID7, "uuidv7"));
  assert.equal(matchesKind(UUID7.toUpperCase(), "uuidv7"), false);
  assert.equal(matchesKind("018f4a52-7b3c-4abc-8def-0123456789ab", "uuidv7"), false); // version 4
  assert.equal(matchesKind("018f4a52-7b3c-7abc-cdef-0123456789ab", "uuidv7"), false); // variant 11xx
  assert.equal(matchesKind("018f4a527b3c7abc8def0123456789ab", "uuidv7"), false);
  assert.equal(matchesKind(7, "uuidv7"), false);
});
test("matchers: uuid-base64url", () => {
  assert.ok(matchesKind(UUID7_B64, "uuid-base64url"));
  assert.equal(matchesKind(UUID7_B64 + "A", "uuid-base64url"), false);
  assert.equal(matchesKind(UUID7_B64.slice(0, 21), "uuid-base64url"), false);
  assert.equal(matchesKind("+".repeat(22), "uuid-base64url"), false);
  assert.equal(matchesKind("A".repeat(21) + "B", "uuid-base64url"), false); // trailing bits not zero
  assert.ok(matchesKind("A".repeat(22), "uuid-base64url"));
  assert.equal(matchesKind(null, "uuid-base64url"), false);
});
test("matchers: crc32-base64url", () => {
  assert.ok(matchesKind(CRC, "crc32-base64url"));
  assert.ok(matchesKind("_____w", "crc32-base64url"));
  assert.equal(matchesKind("AAECA", "crc32-base64url"), false);
  assert.equal(matchesKind("AAECAw==", "crc32-base64url"), false);
  assert.equal(matchesKind("AAECAx", "crc32-base64url"), false); // trailing bits not zero
});
test("matchers: string", () => {
  for (const v of ["", "x", "6b186fa4042464384e22368a"]) assert.ok(matchesKind(v, "string"));
  for (const v of [undefined, null, 1, 1n, {}, [], new Date(0)]) assert.equal(matchesKind(v, "string"), false);
  assert.ok(matches({ _id: "a", n: 1 }, { type: "object", value: { _id: { type: "match", kind: "string" }, n: 1 } }));
  assert.equal(matches({ _id: 7, n: 1 }, { type: "object", value: { _id: { type: "match", kind: "string" }, n: 1 } }), false);
});
test("matchers: any and unknown kinds", () => {
  for (const v of [undefined, null, 0, "x", {}, []]) assert.ok(matchesKind(v, "any"));
  assert.throws(() => matchesKind("x", "nope"), /unknown matcher kind/);
});
test("a matcher cannot build a value", () => assert.throws(() => fromDescription({ type: "match", kind: "any" }), /cannot build/));

test("matches: plain values and structures", () => {
  assert.ok(matches(1, 1));
  assert.equal(matches(1, 2), false);
  assert.ok(matches([1, "a"], [1, "a"]));
  assert.equal(matches([1], [1, 2]), false);
  assert.equal(matches({ a: 1 }, [1]), false);
  assert.ok(matches({ b: 2, a: 1 }, { type: "object", value: { a: 1, b: 2 } }));
  assert.equal(matches({ a: 1 }, { type: "object", value: { a: 1, b: 2 } }), false);
  assert.equal(matches({ a: 1, b: 2 }, { type: "object", value: { a: 1 } }), false);
  assert.ok(matches({ a: 1 }, { type: "object", entries: [["a", 1]] }));
  assert.ok(matches([undefined], { type: "array", values: [{ type: "undefined" }] }));
  assert.ok(matches(new Date(0), { type: "date", value: "1970-01-01T00:00:00.000Z" }));
  assert.ok(matches(7n, { type: "bigint", value: "7" }));
  assert.ok(matches(new Set([1, 2]), { type: "set", values: [1, 2] }));
  assert.equal(matches(new Set([1, 2]), { type: "set", values: [2, 1] }), false);
  assert.ok(matches(new Map([["a", 1]]), { type: "map", entries: [["a", 1]] }));
  assert.equal(matches(new Map([["a", 1]]), { type: "map", entries: [["a", 2]] }), false);
  assert.equal(matches(new Map(), [1]), false);
});
test("matches: matchers inside structures", () => {
  const d = { type: "object", value: { _id: { type: "match", kind: "uuidv7" }, n: 1, tags: [{ type: "match", kind: "any" }] } };
  assert.ok(matches({ _id: UUID7, n: 1, tags: ["x"] }, d));
  assert.equal(matches({ _id: "nope", n: 1, tags: ["x"] }, d), false);
  assert.equal(matches({ _id: UUID7, n: 2, tags: ["x"] }, d), false);
  assert.ok(matches([{ type: "match", kind: "any" }], [{ type: "match", kind: "any" }]));
  assert.ok(matches(new Set([UUID7]), { type: "set", values: [{ type: "match", kind: "uuidv7" }] }));
  assert.ok(matches(new Map([[UUID7, CRC]]), { type: "map", entries: [[{ type: "match", kind: "uuidv7" }, { type: "match", kind: "crc32-base64url" }]] }));
});
test("matchesJson: exact objects and arrays, matchers allowed", () => {
  assert.ok(matchesJson({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 }));
  assert.equal(matchesJson({ a: 1, b: 2 }, { a: 1 }), false);
  assert.equal(matchesJson({ a: 1 }, { a: 1, b: 2 }), false);
  assert.equal(matchesJson([1, 2], [2, 1]), false);
  assert.ok(matchesJson({ id: UUID7 }, { id: { type: "match", kind: "uuidv7" } }));
  assert.equal(matchesJson("x", { type: "match", kind: "uuidv7" }), false);
  assert.ok(matchesJson(null, null));
  assert.equal(matchesJson(undefined, null), false);
});

test("toDescription is the inverse of fromDescription", () => {
  const descriptions: unknown[] = [
    null,
    true,
    "x",
    1.5,
    [1, ["a"]],
    { type: "object", value: { a: 1, b: [{ type: "undefined" }] } },
    { type: "undefined" },
    { type: "number", value: "NaN" },
    { type: "number", value: "Infinity" },
    { type: "number", value: "-Infinity" },
    { type: "number", value: "-0" },
    { type: "bigint", value: "-42" },
    { type: "date", value: "2024-01-15T00:00:00.000Z" },
    { type: "date", value: null },
    { type: "regexp", source: "^a", flags: "gi" },
    { type: "set", values: [2, 1] },
    { type: "map", entries: [["a", 1], [{ type: "bigint", value: "2" }, [3]]] },
    { type: "bytes", kind: "Uint8Array", base64: "AQID" },
    { type: "bytes", kind: "ArrayBuffer", base64: "AQID" },
    { type: "bytes", kind: "Float32Array", base64: "AACAPw==" },
    { type: "temporal", kind: "PlainDate", value: "2024-01-15" },
    { type: "unknown", tag: "$oid", value: { a: [1] } },
  ];
  for (const d of descriptions) {
    const value = fromDescription(d);
    assert.ok(matches(value, toDescription(value)), JSON.stringify(d));
    assert.ok(hostEquals(fromDescription(toDescription(value)), value), JSON.stringify(d));
  }
});
test("toDescription: own __proto__ members survive, foreign values are described best effort", () => {
  const o = fromDescription({ type: "object", entries: [["__proto__", 2]] });
  assert.ok(matches(o, toDescription(o)));
  assert.deepEqual(toDescription(() => 1), { type: "host", name: "function" });
  class P { x = 1; }
  assert.deepEqual(toDescription(new P()), { type: "host", name: "object", constructor: "P" });
});
