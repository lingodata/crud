import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError, isPlainObject, type Resource } from "@crud-api/core";
import { createCodec, Rel, UnknownTag, type Codec } from "@ecson/core";
import * as ecson from "@ecson/bson";
import { encodeOperand } from "@unquery/mongodb";
import { BSON, Binary, BSONRegExp, BSONSymbol, Code, DBRef, Decimal128, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp } from "mongodb";
import {
  bsonTypeName,
  fromBson,
  MAX_BSON_DEPTH,
  MONGO_NATIVE_TAGS,
  nativeValue,
  prepareDocument,
  READ_OPTIONS,
  toBson,
  type Ejson,
} from "../src/values.ts";

const { test } = harness(import.meta.url);

const codec: Codec = createCodec({ types: [ecson.bson] });
const plainCodec: Codec = createCodec();
const noRefs: Codec = createCodec({ types: [ecson.bson], typeSets: { references: false } });
const ALL = MONGO_NATIVE_TAGS;

/** Equal host values, and equal ECSON trees (so the classes and the `$bytes` kind agree too). */
function sameValue(actual: unknown, expected: unknown, c: Codec = codec): void {
  assert.deepEqual(actual, expected);
  assert.deepEqual(c.encode(actual), c.encode(expected));
}

function unsupported(field?: string): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof CrudError, String(error));
    assert.equal(error.code, "UNSUPPORTED");
    assert.equal(error.rule, "REPR_NATIVE_STORAGE");
    if (field !== undefined) assert.equal(error.data.field, field);
    return true;
  };
}

const roundTrip = (value: unknown, c: Codec = codec): unknown => fromBson(toBson(value, c), c);

test("values declares the twelve native tags of D192 and the read options", () => {
  assert.deepEqual(
    [...MONGO_NATIVE_TAGS].sort(),
    ["$binary", "$bigint", "$bytes", "$date", "$maxKey", "$minKey", "$number", "$numberDecimal", "$oid", "$regexp", "$rel", "$timestamp"].sort(),
  );
  assert.deepEqual(READ_OPTIONS, { useBigInt64: true, promoteValues: true, promoteBuffers: false, bsonRegExp: true });
  assert.ok(Object.isFrozen(READ_OPTIONS));
});

test("values maps numbers to Int32 within int32 and to Double otherwise", () => {
  assert.deepEqual(toBson(1, codec), new Int32(1));
  assert.deepEqual(toBson(-(2 ** 31), codec), new Int32(-(2 ** 31)));
  assert.deepEqual(toBson(2 ** 31, codec), new Double(2 ** 31));
  assert.deepEqual(toBson(1.5, codec), new Double(1.5));
  const zero = toBson(-0, codec);
  assert.ok(zero instanceof Double);
  assert.ok(Object.is(zero.value, -0));
  assert.ok(Object.is(roundTrip(-0), -0));
  assert.ok(Number.isNaN(roundTrip(Number.NaN)));
  assert.equal(roundTrip(Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY);
  assert.equal(roundTrip(Number.NEGATIVE_INFINITY), Number.NEGATIVE_INFINITY);
  assert.equal(roundTrip(42), 42);
  // Values read without promotion come back as numbers too.
  assert.equal(fromBson(new Int32(7), codec), 7);
  assert.ok(Object.is(fromBson(new Double(-0), codec), -0));
});

test("values maps bigints within int64 to Long and fails outside", () => {
  for (const value of [2n ** 63n - 1n, -(2n ** 63n), 0n, 5n]) {
    const stored = toBson(value, codec);
    assert.ok(stored instanceof Long);
    assert.equal(stored.toBigInt(), value);
    assert.equal(roundTrip(value), value);
  }
  assert.equal(fromBson(Long.fromBigInt(12n), codec), 12n);
  assert.throws(() => toBson(2n ** 63n, codec), unsupported());
  assert.throws(() => toBson(-(2n ** 63n) - 1n, codec), unsupported());
});

test("values maps dates, regular expressions and bytes", () => {
  const date = toBson(new Date(0), codec);
  assert.ok(date instanceof Date);
  sameValue(roundTrip(new Date(0)), new Date(0));
  sameValue(roundTrip(new Date(-8.64e15)), new Date(-8.64e15));

  const regexp = toBson(/a.b/imsu, codec);
  assert.ok(regexp instanceof BSONRegExp);
  assert.equal(regexp.pattern, "a.b");
  assert.equal(regexp.options, "imsu");
  sameValue(roundTrip(/a.b/imsu), /a.b/imsu);
  sameValue(roundTrip(/a\/b/), /a\/b/);

  const bytes = toBson(new Uint8Array([1, 2]), codec);
  assert.ok(bytes instanceof Binary);
  assert.equal(bytes.sub_type, 0);
  sameValue(roundTrip(new Uint8Array([1, 2])), new Uint8Array([1, 2]));
  sameValue(roundTrip(new Uint8Array([])), new Uint8Array([]));
});

test("values maps a collection reference with one id and no data to a DBRef", () => {
  const rel = new Rel({ collection: "users", id: "u1" });
  const stored = toBson(rel, codec);
  assert.ok(stored instanceof DBRef);
  assert.equal(stored.collection, "users");
  assert.equal(stored.oid as unknown, "u1");
  assert.equal(stored.db, undefined);
  sameValue(roundTrip(rel), rel);
  // Ids in native BSON: an ObjectId id is a driver ObjectId inside the DBRef.
  const oid = new Rel({ collection: "users", id: new ecson.ObjectId("507f1f77bcf86cd799439011") });
  const storedOid = toBson(oid, codec) as DBRef;
  assert.ok(storedOid.oid instanceof ObjectId);
  sameValue(roundTrip(oid), oid);
  sameValue(roundTrip(new Rel({ collection: "n", id: 7 })), new Rel({ collection: "n", id: 7 }));
});

test("values maps every other reference to a one-member $rel document", () => {
  const uri = new Rel("urn:isbn:1");
  assert.deepEqual(toBson(uri, codec), { $rel: "urn:isbn:1" });
  sameValue(roundTrip(uri), uri);

  const many = new Rel({ collection: "tags", ids: ["a", 2, new Date(0)] });
  assert.deepEqual(toBson(many, codec), { $rel: { collection: "tags", ids: ["a", new Int32(2), new Date(0)] } });
  sameValue(roundTrip(many), many);

  const withData = new Rel({ collection: "users", id: "u1", data: { name: "Ana", n: 1.5 } });
  assert.deepEqual(toBson(withData, codec), { $rel: { collection: "users", id: "u1", data: { name: "Ana", n: new Double(1.5) } } });
  sameValue(roundTrip(withData), withData);

  const link = new Rel({ href: "https://example.com/u/1", rel: "author", title: "Ana" });
  sameValue(roundTrip(link), link);
  const list = new Rel(["https://example.com/a", { collection: "products", id: "p1" }]);
  sameValue(roundTrip(list), list);
  sameValue(roundTrip(new Rel(null)), new Rel(null));

  // Decision: the driver splits a DBRef collection name at a dot into database and collection, so such a single-id
  // reference is stored as $rel to read back exactly.
  const dotted = new Rel({ collection: "a.b", id: "x" });
  assert.deepEqual(toBson(dotted, codec), { $rel: { collection: "a.b", id: "x" } });
  sameValue(roundTrip(dotted), dotted);
});

test("values reads references through the codec, so a codec without References keeps unknown tags", () => {
  const stored = toBson(new Rel("urn:isbn:1"), codec);
  const read = fromBson(stored, noRefs);
  assert.ok(read instanceof UnknownTag);
  assert.equal(read.tag, "$rel");
  const dbref = fromBson(new DBRef("users", "u1" as unknown as ObjectId), noRefs);
  assert.ok(dbref instanceof UnknownTag);
  assert.deepEqual(dbref.value, { collection: "users", id: "u1" });
  // An unknown $rel tag is stored like the reference it stands for.
  assert.deepEqual(toBson(read, noRefs), stored);
});

test("values maps the BSON-only types to driver classes and back to the codec's values", () => {
  const values = [
    new ecson.ObjectId("507f1f77bcf86cd799439011"),
    new ecson.Decimal128("9.99"),
    new ecson.Decimal128("NaN"),
    new ecson.Binary(new Uint8Array([1, 2, 3]), 5),
    new ecson.Binary(new Uint8Array([1, 2]), 2),
    new ecson.Binary(new Uint8Array(16), 4),
    new ecson.Binary(new Uint8Array([9]), 255),
    new ecson.Timestamp({ t: 4294967295, i: 4294967295 }),
    new ecson.MinKey(),
    new ecson.MaxKey(),
  ];
  const classes = [ObjectId, Decimal128, Decimal128, Binary, Binary, Binary, Binary, Timestamp, MinKey, MaxKey];
  values.forEach((value, i) => {
    const stored = toBson(value, codec);
    assert.ok(stored instanceof (classes[i] as new (...args: never[]) => unknown), `${i}: ${String(stored)}`);
    sameValue(fromBson(stored, codec), value);
  });
  assert.equal((toBson(values[0], codec) as ObjectId).toHexString(), "507f1f77bcf86cd799439011");
  assert.equal((toBson(values[3], codec) as Binary).sub_type, 5);
  const ts = toBson(values[7], codec) as Timestamp;
  assert.equal(ts.t, 4294967295);
  assert.equal(ts.i, 4294967295);
});

test("values without the BSON set read BSON-only types as unknown tags and store them back", () => {
  const read = fromBson(new ObjectId("507f1f77bcf86cd799439011"), plainCodec);
  assert.ok(read instanceof UnknownTag);
  assert.deepEqual([read.tag, read.value], ["$oid", "507f1f77bcf86cd799439011"]);
  const stored = toBson(read, plainCodec);
  assert.ok(stored instanceof ObjectId);
  assert.equal(stored.toHexString(), "507f1f77bcf86cd799439011");
  const minKey = fromBson(new MinKey(), plainCodec);
  assert.ok(minKey instanceof UnknownTag);
  assert.ok(toBson(minKey, plainCodec) instanceof MinKey);
  assert.throws(() => toBson(new UnknownTag("$oid", "nothex"), plainCodec), unsupported());
});

test("values keep containers, own members and Field names with dots and spaces", () => {
  const resource: Record<string, unknown> = { "a.b": 1, "x y": ["s", true, null, { n: 2.5 }] };
  Object.defineProperty(resource, "__proto__", { value: 1, writable: true, enumerable: true, configurable: true });
  const { document, warnings } = prepareDocument(resource as Resource, ALL, codec);
  assert.deepEqual(warnings, []);
  assert.deepEqual(Object.keys(document), ["a.b", "x y", "__proto__"]);
  assert.ok(Object.hasOwn(document, "__proto__"));
  assert.equal(Object.getPrototypeOf(document), Object.prototype);
  const back = fromBson(document, codec) as Record<string, unknown>;
  assert.ok(Object.hasOwn(back, "__proto__"));
  assert.equal(Object.getPrototypeOf(back), Object.prototype);
  sameValue(back, resource);
});

test("values fail strings and Field names that are not well formed, and Field names with U+0000", () => {
  assert.throws(() => prepareDocument({ a: "\uD800" }, ALL, codec), unsupported("a"));
  assert.throws(() => prepareDocument({ a: ["ok", { b: "x\uDC00" }] }, ALL, codec), unsupported("a.b"));
  assert.throws(() => prepareDocument({ "a\u0000b": 1 }, ALL, codec), unsupported());
  assert.throws(() => prepareDocument({ a: { "\uD800": 1 } }, ALL, codec), unsupported());
  // Even under a value the core downgrades (its warning path text cannot hold such a name).
  assert.throws(() => prepareDocument({ "a\u0000b": new Set([1]) }, ALL, codec), unsupported());
  assert.throws(() => toBson("\uD800", codec), unsupported());
  assert.throws(() => toBson(new Rel({ collection: "u\uD800", id: "x" }), codec), unsupported());
  assert.throws(() => toBson(new RegExp("\uD800"), codec), unsupported());
  // A string may hold U+0000: BSON strings are length-prefixed.
  assert.equal(roundTrip("a\u0000b"), "a\u0000b");
});

test("values downgrade per value what has no exact BSON form, with one warning per Field", () => {
  const binary0 = new ecson.Binary(new Uint8Array([1]), 0);
  const { document, warnings } = prepareDocument(
    { r: /x/g, d: new Date(Number.NaN), b: binary0, z: new RegExp("a\u0000b"), w: new Uint16Array([1]), list: [/y/y, /z/d] },
    ALL,
    codec,
  );
  assert.deepEqual(document, { r: "/x/g", d: null, b: "AQ==", z: "/a\u0000b/", w: "AQA=", list: ["/y/y", "/z/d"] });
  assert.deepEqual(
    warnings.map((warning) => warning.field),
    ["r", "d", "b", "z", "w", "list"],
  );
  for (const warning of warnings) assert.match(warning.message, /plain JSON form/);
  // toBson has no downgrade: it fails.
  for (const value of [/x/g, new Date(Number.NaN), binary0, new Uint16Array([1]), new ArrayBuffer(1)]) {
    assert.throws(() => toBson(value, codec), unsupported());
  }
  // Inside a reference there is no downgrade either: the reference would change.
  assert.throws(() => prepareDocument({ r: new Rel({ collection: "c", id: new Date(Number.NaN) }) }, ALL, codec), unsupported("r"));
});

test("values keep the core downgrade for tags outside the declared native types", () => {
  const without = new Set([...ALL].filter((tag) => tag !== "$date"));
  const { document, warnings } = prepareDocument({ at: new Date(0), tags: new Set(["a"]) }, without, codec);
  assert.deepEqual(document, { at: "1970-01-01T00:00:00.000Z", tags: ["a"] });
  assert.deepEqual(
    warnings.map((warning) => warning.field),
    ["at", "tags"],
  );
  // A downgraded bigint is a JSON number held as bigint: stored as Long within int64, else no exact form.
  const noBigint = new Set([...ALL].filter((tag) => tag !== "$bigint"));
  const big = prepareDocument({ n: 5n }, noBigint, codec);
  assert.deepEqual(big.document, { n: Long.fromBigInt(5n) });
  assert.deepEqual(
    big.warnings.map((warning) => warning.field),
    ["n"],
  );
  assert.throws(() => prepareDocument({ n: 2n ** 64n }, noBigint, codec), unsupported("n"));
});

test("values fail documents above 16 MiB of BSON or deeper than 100 levels", () => {
  assert.equal(MAX_BSON_DEPTH, 100);
  assert.throws(() => prepareDocument({ s: "x".repeat(17 * 1024 * 1024) }, ALL, codec), unsupported());
  // MongoDB counts the document itself as the first level, and each nested document or array as one more.
  const nest = (levels: number, array: boolean, leaf: unknown = 1): unknown => {
    let value: unknown = leaf;
    for (let i = 0; i < levels; i += 1) value = array ? [value] : { a: value };
    return value;
  };
  // { v: nest(99) } has 100 levels: the document and 99 nested documents or arrays.
  assert.doesNotThrow(() => prepareDocument({ v: nest(99, false) }, ALL, codec));
  assert.throws(() => prepareDocument({ v: nest(100, false) }, ALL, codec), unsupported("v"));
  assert.doesNotThrow(() => prepareDocument({ v: nest(99, true) }, ALL, codec));
  assert.throws(() => prepareDocument({ v: nest(100, true) }, ALL, codec), unsupported("v"));
  // A stored reference nests too: { $rel } document, its payload and the ids array are three levels.
  const rel = new Rel({ collection: "c", ids: ["x"] });
  assert.doesNotThrow(() => prepareDocument({ v: nest(96, false, rel) }, ALL, codec));
  assert.throws(() => prepareDocument({ v: nest(97, false, rel) }, ALL, codec), unsupported("v"));
});

test("values fail what MongoDB would not store as given", () => {
  // The server replaces an empty Timestamp in a top-level field of an inserted or replacing document.
  const empty = new ecson.Timestamp({ t: 0, i: 0 });
  assert.throws(() => prepareDocument({ ts: empty }, ALL, codec), unsupported("ts"));
  assert.ok(prepareDocument({ nested: { ts: empty } }, ALL, codec).document.nested !== undefined);
  // binData subtype 7 (BSON column) is validated by the server.
  assert.throws(() => prepareDocument({ b: new ecson.Binary(new Uint8Array([1]), 7) }, ALL, codec), unsupported("b"));
  // A value outside the ECSON model.
  assert.throws(() => toBson(new (class Point {})(), codec), unsupported());
});

test("values prepareDocument is pure and deterministic", () => {
  const input = { a: [1, { b: new Date(0) }], r: /x/g, rel: new Rel({ collection: "u", id: "1" }) };
  const before = codec.stringify(input);
  const first = prepareDocument(input, ALL, codec);
  const second = prepareDocument(input, ALL, codec);
  assert.deepEqual(first, second);
  assert.equal(codec.stringify(input), before);
});

test("values fromBson fails what has no exact host value", () => {
  assert.throws(() => fromBson(new DBRef("users", "u1" as unknown as ObjectId, "otherdb"), codec), unsupported());
  assert.throws(() => fromBson(new DBRef("users", "u1" as unknown as ObjectId, undefined, { extra: 1 }), codec), unsupported());
  assert.throws(() => fromBson(new BSONRegExp("a", "x"), codec), unsupported());
  assert.throws(() => fromBson(new Code("1"), codec), unsupported());
  assert.throws(() => fromBson(new BSONSymbol("s"), codec), unsupported());
  // BSON undefined (the driver reads it as `undefined`) is no `null`: MongoDB's `$eq: null` does not match it.
  assert.throws(() => fromBson({ a: undefined }, codec), (error) => unsupported("a")(error) && /: BSON undefined has no host value$/.test((error as Error).message));
  assert.throws(() => fromBson({ a: new Date(Number.NaN) }, codec), unsupported("a"));
  assert.throws(() => fromBson({ $rel: 5 }, codec), unsupported());
  // A document whose only member is $rel is a reference; with other members it is a document.
  sameValue(fromBson({ $rel: "urn:x:1" }, codec), new Rel("urn:x:1"));
  sameValue(fromBson({ a: [new Int32(1), { b: Long.fromBigInt(2n) }] }, codec), { a: [1, { b: 2n }] });
  sameValue(fromBson(new RegExp("a", "i"), codec), /a/i);
});

/** What MongoDB hands back for a prepared document: BSON bytes read with the read options. */
const throughBson = (document: BSON.Document): unknown => fromBson(BSON.deserialize(BSON.serialize(document), READ_OPTIONS), codec);

test("values escape member names starting with $ so that they read back exactly", () => {
  const inputs: Resource[] = [
    { r: new Rel({ collection: "u", id: "1", data: { o: { $ref: "x", $id: 1 } } }) },
    { r: new Rel({ collection: "u", id: "1", data: { o: { $rel: "urn:a:1" } } }) },
    { r: new Rel({ collection: "u", id: "1", data: { o: { $rel: "x" } } }) },
    { schema: { $id: "a", $ref: "b" } },
    { pipeline: [{ $match: { a: 1 } }] },
    { deep: { $$x: { $: 1, a$: 2 } } },
  ];
  for (const input of inputs) {
    const { document, warnings } = prepareDocument(input, ALL, codec);
    assert.deepEqual(warnings, []);
    sameValue(throughBson(document), input);
  }
  assert.deepEqual(prepareDocument({ schema: { $id: "a", $ref: "b" } }, ALL, codec).document, { schema: { $$id: "a", $$ref: "b" } });
  assert.deepEqual(prepareDocument({ pipeline: [{ $match: { a: 1 } }] }, ALL, codec).document, { pipeline: [{ $$match: { a: new Int32(1) } }] });
  assert.deepEqual(prepareDocument({ deep: { $$x: { $: 1, a$: 2 } } }, ALL, codec).document, { deep: { $$$x: { $$: new Int32(1), a$: new Int32(2) } } });
  // The provider's own forms keep a single $.
  assert.deepEqual(toBson({ $ref: "x", $id: 1 }, codec), { $$ref: "x", $$id: new Int32(1) });
  assert.ok(toBson(new Rel({ collection: "u", id: "1" }), codec) instanceof DBRef);
  assert.deepEqual(Object.keys(toBson(new Rel("urn:a:1"), codec) as object), ["$rel"]);
  // A top-level name starting with $ is never produced (FIELDS_NO_PREFIXES keeps it out of Resources).
  assert.throws(() => prepareDocument({ $x: 1 }, ALL, codec), unsupported('"$x"'));
});

test("values name the Field holding a reference for errors inside it, and copy binData bytes", () => {
  assert.throws(() => prepareDocument({ r: new Rel({ collection: "c", id: "1", data: { "a\u0000": 1 } }) }, ALL, codec), unsupported("r"));
  const binary = new ecson.Binary(new Uint8Array([1, 2]), 5);
  const { document } = prepareDocument({ b: binary }, ALL, codec);
  binary.bytes[0] = 99;
  assert.equal((document.b as Binary).buffer[0], 1);
});

test("values bsonTypeName gives the $type alias of a driver value", () => {
  const cases: [unknown, string][] = [
    [null, "null"],
    [true, "bool"],
    ["s", "string"],
    [1, "int"],
    [-0, "double"],
    [1.5, "double"],
    [2 ** 31, "double"],
    [new Int32(1), "int"],
    [new Double(1), "double"],
    [5n, "long"],
    [Long.fromBigInt(5n), "long"],
    [new Date(0), "date"],
    [new BSONRegExp("a", "i"), "regex"],
    [/a/, "regex"],
    [new Binary(new Uint8Array([1])), "binData"],
    [new ObjectId(), "objectId"],
    [Decimal128.fromString("1"), "decimal"],
    [new Timestamp({ t: 1, i: 1 }), "timestamp"],
    [new MinKey(), "minKey"],
    [new MaxKey(), "maxKey"],
    [new DBRef("c", new ObjectId()), "object"],
    [{}, "object"],
    [[], "array"],
    [undefined, "missing"],
    [new Code("1"), "javascript"],
    [new BSONSymbol("s"), "symbol"],
  ];
  for (const [value, alias] of cases) assert.equal(bsonTypeName(value), alias, String(value));
});

// A stand-in for the translator's encoder: arrays and plain objects as they are (names unescaped), every other value as
// the canonical Extended JSON of what `toBson` maps it to.
const encode = (value: unknown): Ejson => {
  if (Array.isArray(value)) return value.map(encode);
  if (isPlainObject(value)) {
    const object: { [key: string]: Ejson } = {};
    for (const name of Object.keys(value)) Object.defineProperty(object, name, { value: encode(value[name]), writable: true, enumerable: true, configurable: true });
    return object;
  }
  return BSON.EJSON.serialize(toBson(value, codec), { relaxed: false }) as Ejson;
};
const context = (value: unknown) => {
  const tree = codec.encode(value) as Record<string, Ejson>;
  const tag = Object.keys(tree)[0] as string;
  return { tag, payload: tree[tag] as Ejson, value, encode };
};

test("values nativeValue wraps references in the stored $rel form, escaped, and leaves DBRefs and other tags to the translator", () => {
  assert.equal(nativeValue(context(new Rel({ collection: "users", id: "u1" }))), undefined);
  assert.equal(nativeValue(context(new Date(0))), undefined);
  const forms = [
    new Rel("urn:isbn:1"),
    new Rel({ collection: "tags", ids: ["a", 2, new Date(0), new ecson.ObjectId("507f1f77bcf86cd799439011")] }),
    new Rel({ collection: "users", id: "u1", data: { name: "Ana", n: 1.5 } }),
    new Rel({ collection: "a.b", id: 3 }),
    new Rel({ href: "https://example.com/u/1", rel: "author" }),
    new Rel(["https://example.com/a", { collection: "p", id: "1" }]),
    new Rel(null),
    new Rel({ collection: "u", id: "1", data: { o: { $ref: "x", $id: 1 }, p: { $rel: "urn:a:1" }, q: { $$x: [{ $match: { a: 1 } }] } } }),
  ];
  for (const rel of forms) {
    const ejson = nativeValue(context(rel));
    assert.ok(ejson !== undefined);
    assert.deepEqual(BSON.EJSON.deserialize(ejson as BSON.Document, { relaxed: false }), toBson(rel, codec));
  }
  // A payload the References set refuses is UNSUPPORTED, not a raw ECSON error.
  assert.throws(() => nativeValue({ tag: "$rel", payload: 5, value: new UnknownTag("$rel", 5), encode }), unsupported());
});

// The translator's operand encoding agrees with what is stored (D192, D193): every native kind the translator encodes
// is, once deserialized, the driver value `toBson` stores. What it encodes otherwise (or `toBson` refuses) must fail as
// a filter operand: `translateFilter` checks it (test/filter.test.ts).
test("values operands encoded by @unquery/mongodb equal the stored values", () => {
  const exact = [
    1,
    2 ** 31,
    1.5,
    -0,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    2n ** 63n - 1n,
    "text",
    true,
    null,
    new Date(0),
    /a.b/imsu,
    /a/,
    new Uint8Array([1, 2]),
    new ecson.ObjectId("507f1f77bcf86cd799439011"),
    new ecson.Decimal128("9.99"),
    new ecson.Binary(new Uint8Array([1]), 5),
    new ecson.Binary(new Uint8Array([1]), 7),
    new ecson.Timestamp({ t: 1, i: 2 }),
    new ecson.Timestamp({ t: 0, i: 0 }),
    new ecson.MinKey(),
    new ecson.MaxKey(),
    new Rel({ collection: "users", id: "u1" }),
    new Rel({ collection: "users", id: new ecson.ObjectId("507f1f77bcf86cd799439011") }),
    new Rel({ collection: "users", id: 7 }),
    new Rel("urn:isbn:1"),
    new Rel({ href: "https://example.com/u/1" }),
    new Rel(null),
    [1, "a", new Date(0), new Rel({ collection: "users", id: "u1" })],
    { a: { b: [1n] } },
  ];
  for (const value of exact) {
    const ejson = encodeOperand(value, { ecson: codec, nativeValue });
    assert.deepEqual(BSON.EJSON.deserialize({ v: ejson }, { relaxed: false }).v, toBson(value, codec), String(value));
  }
  // Stored in another form, or with no exact operand: one side refuses.
  const refused = [
    2n ** 63n,
    new Date(Number.NaN),
    /a/g,
    /a/y,
    new RegExp("a\u0000"),
    new RegExp("\uD800"),
    "\uD800",
    Buffer.from([1]),
    new Uint8ClampedArray([1]),
    new ArrayBuffer(1),
    new ecson.Binary(new Uint8Array([1]), 0),
    new Rel({ collection: "a.b", id: "u1" }),
    new Rel({ collection: "tags", ids: ["a", 2] }),
    new Rel({ collection: "users", id: "u1", data: { n: 1 } }),
    new Rel({ href: "https://example.com/u/1", rel: "author" }),
    { $x: 1 },
    { a: 1, b: 2 },
  ];
  for (const value of refused) {
    let operand: unknown;
    let stored: unknown;
    try {
      operand = BSON.EJSON.deserialize({ v: encodeOperand(value, { ecson: codec, nativeValue }) }, { relaxed: false }).v;
    } catch {
      operand = undefined;
    }
    try {
      stored = toBson(value, codec);
    } catch {
      stored = undefined;
    }
    assert.ok(operand === undefined || stored === undefined, `${String(value)}: encoded and stored`);
  }
});
