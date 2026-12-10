import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError } from "@crud-api/core";
import { createCodec, OpaqueTemporal, Rel, UnknownTag, type Codec } from "@ecson/core";
import { POSTGRES_NATIVE_TAGS } from "@crud-api/postgres";
import { decodeJson, decodeValue, parseArrayLiteral } from "../src/decode.ts";
import { jsonNumber } from "../src/json.ts";
import { NULL_AS, OMITTED_STORES_NULL, readNull, storesNull, UNMAPPED } from "../src/nulls.ts";
import { columnKind, isSupported, oidOf, sqlTypeOf, type ColumnKind } from "../src/types.ts";
import { checkIdentifier, encodeValue } from "../src/values.ts";

const { test } = harness(import.meta.url);
const codec: Codec = createCodec();

/** The kind of a column given as DDL-ish parts: type OID, typmod (-1 for none). */
function kind(name: Parameters<typeof oidOf>[0], typmod = -1, array = false): ColumnKind {
  const found = columnKind(oidOf(name, array), typmod, true);
  assert.ok(isSupported(found), `${name} should be supported`);
  return found;
}

const VARCHAR3 = kind("varchar", 3 + 4);
/** numeric(p,s) typmod: ((p << 16) | s) + 4. */
const numericOf = (p: number, s: number): ColumnKind => kind("numeric", ((p << 16) | (s & 0x7ff)) + 4);

const encode = (value: unknown, k: ColumnKind, native?: ReadonlySet<string>) => encodeValue(value, k, ["f"], codec, native);
const text = (value: unknown, k: ColumnKind): string | null => encode(value, k).text;

function refused(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof CrudError, String(error));
    assert.equal(error.code, "UNSUPPORTED");
    assert.equal(error.rule, "REPR_NATIVE_STORAGE");
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

const decimal = (payload: string): UnknownTag => new UnknownTag("$numberDecimal", payload);

test("POSTGRES_NATIVE_TAGS lists the tags D230 stores natively", () => {
  assert.deepEqual([...POSTGRES_NATIVE_TAGS].sort(), ["$bigint", "$bytes", "$date", "$number", "$numberDecimal", "$plaindate", "$plaindatetime", "$plaintime", "$rel"]);
  assert.ok(Object.isFrozen(POSTGRES_NATIVE_TAGS));
});

test("columnKind: modifiers, arrays and the unsupported types with their reasons", () => {
  assert.equal(VARCHAR3.length, 3);
  assert.equal(VARCHAR3.cast, "varchar"); // the assignment applies the modifier (an explicit varchar(3) cast truncates)
  assert.deepEqual([numericOf(10, 2).precision, numericOf(10, 2).scale], [10, 2]);
  assert.deepEqual([numericOf(2, -1).precision, numericOf(2, -1).scale], [2, -1]);
  assert.equal(sqlTypeOf(numericOf(10, 2)), "numeric(10,2)");
  assert.equal(kind("int4", -1, true).cast, "int4[]");
  assert.equal(kind("timestamptz").fractionDigits, 6);
  assert.match((columnKind(oidOf("timestamptz"), 2, true) as { unsupported: string }).unsupported, /rounds the milliseconds/);
  assert.match((columnKind(1042, 10, true) as { unsupported: string }).unsupported, /pads/); // char(n)
  assert.match((columnKind(19, -1, true) as { unsupported: string }).unsupported, /truncates/); // name
  assert.match((columnKind(114, -1, true) as { unsupported: string }).unsupported, /jsonb/); // json
  assert.match((columnKind(1186, -1, true) as { unsupported: string }).unsupported, /interval/);
  assert.match((columnKind(98765, -1, true) as { unsupported: string }).unsupported, /OID 98765/); // citext, domains, enums
  assert.match((columnKind(oidOf("text"), -1, false) as { unsupported: string }).unsupported, /nondeterministic/);
  assert.equal(isSupported(columnKind(oidOf("uuid"), -1, false)), true); // uuid has no collation
  assert.throws(() => oidOf("jsonb", true), TypeError); // D230: no jsonb[]
});

test("strings: varchar(n) counts code points and refuses what PostgreSQL would truncate", () => {
  assert.equal(text("abc", VARCHAR3), "abc");
  assert.equal(text("\u{1F600}ab", VARCHAR3), "\u{1F600}ab"); // 3 code points, 4 UTF-16 units
  refused(() => text("ab  ", VARCHAR3), /longer than 3/); // PostgreSQL would cut the spaces silently
  refused(() => text("\u0000", kind("text")), /U\+0000/);
  refused(() => text("\uD800", kind("text")), /lone surrogate/);
  refused(() => text(1, kind("text")), /a number value cannot be stored in a text column/);
});

test("uuid: only the lowercase canonical form, which PostgreSQL returns", () => {
  assert.equal(text("a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11", kind("uuid")), "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11");
  refused(() => text("A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11", kind("uuid")), /lowercase/);
  refused(() => text("a0eebc999c0b4ef8bb6d6bb9bd380a11", kind("uuid")));
});

test("numbers: float8 holds every number, float4 and integer columns only exact ones", () => {
  assert.deepEqual([-0, Number.NaN, Infinity, -Infinity, 0.1, 1e21].map((n) => text(n, kind("float8"))), ["-0", "NaN", "Infinity", "-Infinity", "0.1", "1e+21"]);
  assert.equal(text(0.5, kind("float4")), "0.5");
  assert.equal(text(Math.fround(0.1), kind("float4")), String(Math.fround(0.1)));
  refused(() => text(0.1, kind("float4")), /float4/);
  refused(() => text(1.5, kind("int4")), /int4/);
  refused(() => text(-0, kind("int4")));
  refused(() => text(2 ** 31, kind("int4")));
  assert.equal(text(-(2 ** 31), kind("int4")), String(-(2 ** 31)));
  refused(() => text(32768, kind("int2")));
  refused(() => text(1n, kind("float8")), /a bigint value/);
});

test("bigint: int8 within int64", () => {
  assert.equal(text(2n ** 63n - 1n, kind("int8")), "9223372036854775807");
  refused(() => text(2n ** 63n, kind("int8")), /int64/);
  refused(() => text(1, kind("int8")));
});

test("decimals: only PostgreSQL's own text form, scale kept, within numeric(p,s)", () => {
  assert.equal(text(decimal("1.50"), numericOf(10, 2)), "1.50");
  refused(() => text(decimal("1.005"), numericOf(10, 2)), /exactly 2 fraction digits/);
  refused(() => text(decimal("1.5"), numericOf(10, 2)), /exactly 2/); // would read back as 1.50
  refused(() => text(decimal("123456789.00"), numericOf(10, 2)), /out of range/);
  refused(() => text(decimal("1E+3"), kind("numeric")), /text form/);
  refused(() => text(decimal("-0"), kind("numeric")), /sign/);
  refused(() => text(decimal("01.5"), kind("numeric")));
  refused(() => text(decimal("Infinity"), numericOf(10, 2)), /infinite/);
  assert.equal(text(decimal("NaN"), numericOf(10, 2)), "NaN");
  assert.equal(text(decimal("-Infinity"), kind("numeric")), "-Infinity");
  assert.equal(text(decimal("1.000"), kind("numeric")), "1.000");
  assert.equal(text(decimal("120"), numericOf(2, -1)), "120");
  refused(() => text(decimal("125"), numericOf(2, -1))); // would round to 130
  assert.equal(text(decimal("0.00123"), numericOf(3, 5)), "0.00123");
  refused(() => text(decimal("0.01000"), numericOf(3, 5)));
  refused(() => text(decimal("not a number"), kind("numeric")), /Decimal128/);
  refused(() => text(1.5, kind("numeric")), /a number value/);
});

test("dates: timestamptz within PostgreSQL's range, years past 9999 and before 1 AD", () => {
  assert.equal(text(new Date("2024-01-02T03:04:05.123Z"), kind("timestamptz")), "2024-01-02 03:04:05.123+00");
  assert.equal(text(new Date("+012345-01-01T00:00:00.000Z"), kind("timestamptz")), "12345-01-01 00:00:00.000+00");
  assert.equal(text(new Date("0000-06-01T00:00:00.000Z"), kind("timestamptz")), "0001-06-01 00:00:00.000+00 BC");
  // Decision: 275760-09-13 (the last Date) is within PostgreSQL's range (294276 AD); the first Date (271821 BC) is not.
  assert.equal(text(new Date(8.64e15), kind("timestamptz")), "275760-09-13 00:00:00.000+00");
  refused(() => text(new Date(-8.64e15), kind("timestamptz")), /4714-11-24 BC/);
  assert.equal(text(new Date("-004713-11-24T00:00:00.000Z"), kind("timestamptz")), "4714-11-24 00:00:00.000+00 BC");
  refused(() => text(new Date(Number.NaN), kind("timestamptz")), /invalid date/);
  refused(() => text("2024-01-02T03:04:05Z", kind("timestamptz")), /a string value/);
});

test("Temporal: date, timestamp and time columns, precision and calendar checked", () => {
  const date = codec.decode({ $plaindate: "2024-01-02" });
  assert.equal(text(date, kind("date")), "2024-01-02");
  assert.equal(text(codec.decode({ $plaindate: "-000001-01-02" }), kind("date")), "0002-01-02 BC");
  assert.equal(text(codec.decode({ $plaindate: "+012345-01-02" }), kind("date")), "12345-01-02");
  refused(() => text(codec.decode({ $plaindate: "-004713-11-23" }), kind("date")), /first day/);
  refused(() => text(new OpaqueTemporal("PlainDate", "2024-01-02[u-ca=hebrew]"), kind("date")), /ISO calendar/);
  const datetime = codec.decode({ $plaindatetime: "2024-01-02T03:04:05.123456" });
  assert.equal(text(datetime, kind("timestamp")), "2024-01-02 03:04:05.123456");
  assert.equal(text(codec.decode({ $plaindatetime: "0000-01-02T03:04:05" }), kind("timestamp")), "0001-01-02 03:04:05 BC");
  refused(() => text(codec.decode({ $plaindatetime: "2024-01-02T03:04:05.1234567" }), kind("timestamp")), /fraction digits/);
  refused(() => text(datetime, kind("timestamp", 3)), /fraction digits/);
  assert.equal(text(codec.decode({ $plaintime: "03:04:05.1" }), kind("time")), "03:04:05.1");
  refused(() => text(date, kind("timestamp")), /\$plaindate value/);
});

test("bytes: Uint8Array as hex, other kinds refused", () => {
  assert.equal(text(new Uint8Array([0, 255, 16]), kind("bytea")), "\\x00ff10");
  assert.equal(text(new Uint8Array(), kind("bytea")), "\\x");
  refused(() => text(new Uint8Array([1]).buffer, kind("bytea")));
});

test("booleans and arrays: one dimension, null elements kept, quotes escaped", () => {
  assert.equal(text(true, kind("bool")), "true");
  assert.equal(text(["a", null, 'x"y\\z', "NULL", ""], kind("text", -1, true)), '{"a",NULL,"x\\"y\\\\z","NULL",""}');
  assert.equal(text([], kind("int4", -1, true)), "{}");
  refused(() => text([1.5], kind("int4", -1, true)), /int4/);
  refused(() => text([undefined], kind("int4", -1, true)), /undefined/);
  refused(() => text(1, kind("int4", -1, true)), /a number value/);
  refused(() => text(["abcd"], kind("varchar", 3 + 4, true)), /longer than 3/);
});

test("D231: null stores NULL in every column kind, and NULL reads back as null", () => {
  for (const k of [kind("text"), kind("int4"), kind("jsonb"), kind("text", -1, true), kind("timestamptz")]) assert.equal(text(null, k), null);
  assert.equal(decodeValue(null, oidOf("text"), codec), null);
  assert.equal(decodeValue(null, 98765, codec), null); // NULL needs no type
  assert.equal(storesNull(null), true);
  assert.equal(storesNull(undefined), false);
  assert.equal(readNull(), null);
  assert.equal(OMITTED_STORES_NULL, true);
  assert.equal(NULL_AS, "null");
  assert.equal(UNMAPPED, "missing");
});

test("jsonb: plain trees exactly, $ names escaped, -0 and NaN refused, other tags downgraded", () => {
  const jsonb = kind("jsonb");
  assert.deepEqual(encode({ a: [1, "x", null, true], b: { c: 0.1 } }, jsonb), { text: '{"a":[1,"x",null,true],"b":{"c":0.1}}', warnings: [] });
  assert.equal(text({ $x: 1, $$y: 2 }, jsonb), '{"$$x":1,"$$$y":2}');
  refused(() => text({ a: -0 }, jsonb), /-0/);
  refused(() => text([Number.NaN], jsonb), /NaN/);
  refused(() => text(Infinity, jsonb), /Infinity/);
  refused(() => text({ "a\u0000": 1 }, jsonb), /U\+0000/);
  const dated = encode({ at: new Date("2024-01-02T03:04:05.000Z") }, jsonb);
  assert.equal(dated.text, '{"at":"2024-01-02T03:04:05.000Z"}');
  assert.deepEqual(dated.warnings.map((w) => w.field), ["f.at"]);
  const big = encode({ n: 2n ** 53n }, jsonb);
  assert.equal(big.text, '{"n":9007199254740992}');
  assert.equal(big.warnings.length, 1);
  refused(() => text({ n: 2n ** 53n + 1n }, jsonb), /no double/);
  refused(() => text(new Date(Number.NaN), jsonb), /invalid date/);
});

test("jsonb: references as { $rel: payload } without data (D234), plain when $rel is not native", () => {
  const jsonb = kind("jsonb");
  const rel = new Rel({ collection: "orders", id: "1", data: { total: 3 } });
  assert.deepEqual(encode({ ref: rel }, jsonb), { text: '{"ref":{"$rel":{"collection":"orders","id":"1"}}}', warnings: [] });
  assert.equal(text(new Rel("https://example.com/a"), jsonb), '{"$rel":"https://example.com/a"}');
  const plain = encode({ ref: rel }, jsonb, new Set(["$date"]));
  assert.equal(plain.text, '{"ref":{"collection":"orders","id":"1","data":{"total":3}}}'); // the core downgrade's plain form
  assert.equal(plain.warnings.length, 1);
  // A reference the Server's codec reads as unknown (References type set off) is stored the same way.
  const bare = createCodec({ typeSets: { references: false } });
  const unknown = bare.decode({ $rel: { collection: "orders", id: "1" } });
  assert.equal(encodeValue(unknown, jsonb, ["f"], bare).text, '{"$rel":{"collection":"orders","id":"1"}}');
});

test("identifiers: a 64-byte Field name fails, 63 bytes pass", () => {
  checkIdentifier("a".repeat(63), ["a".repeat(63)]);
  refused(() => checkIdentifier("a".repeat(64), ["a".repeat(64)]), /63 bytes/);
  refused(() => checkIdentifier("é".repeat(32), ["x"]), /63 bytes/); // 64 bytes in UTF-8
});

test("decoder: timestamptz, floats, int8, numeric, bytea, Temporal", () => {
  const tz = oidOf("timestamptz");
  assert.deepEqual(decodeValue("2024-01-02 03:04:05.123+00", tz, codec), new Date("2024-01-02T03:04:05.123Z"));
  assert.deepEqual(decodeValue("2024-01-02 03:04:05.123000+00", tz, codec), new Date("2024-01-02T03:04:05.123Z"));
  assert.deepEqual(decodeValue("2024-01-02 08:34:05+05:30", tz, codec), new Date("2024-01-02T03:04:05Z"));
  assert.deepEqual(decodeValue("0001-06-01 00:00:00+00 BC", tz, codec), new Date("0000-06-01T00:00:00Z"));
  refused(() => decodeValue("2024-01-02 03:04:05.123456+00", tz, codec), /microseconds/);
  refused(() => decodeValue("infinity", tz, codec));
  refused(() => decodeValue("294276-01-01 00:00:00+00", tz, codec), /range of a Date/);
  assert.ok(Object.is(decodeValue("-0", oidOf("float8"), codec), -0));
  assert.ok(Number.isNaN(decodeValue("NaN", oidOf("float8"), codec)));
  assert.equal(decodeValue("Infinity", oidOf("float8"), codec), Infinity);
  assert.equal(decodeValue("0.1", oidOf("float4"), codec), Math.fround(0.1));
  assert.equal(decodeValue("9223372036854775807", oidOf("int8"), codec), 2n ** 63n - 1n);
  const dec = decodeValue("1.50", oidOf("numeric"), codec);
  assert.ok(dec instanceof UnknownTag && dec.tag === "$numberDecimal" && dec.value === "1.50");
  refused(() => decodeValue("1".repeat(40), oidOf("numeric"), codec), /Decimal128/);
  assert.deepEqual(decodeValue("\\x00ff", oidOf("bytea"), codec), new Uint8Array([0, 255]));
  assert.equal(String(decodeValue("12345-01-02", oidOf("date"), codec)), "+012345-01-02");
  assert.equal(String(decodeValue("0001-01-02 BC", oidOf("date"), codec)), "0000-01-02");
  refused(() => decodeValue("300000-01-01", oidOf("date"), codec), /Temporal/);
  assert.equal(String(decodeValue("2024-01-02 03:04:05.12", oidOf("timestamp"), codec)), "2024-01-02T03:04:05.12");
  assert.equal(String(decodeValue("03:04:05", oidOf("time"), codec)), "03:04:05");
  refused(() => decodeValue("24:00:00", oidOf("time"), codec));
  refused(() => decodeValue("1 day", 1186, codec, ["f"], "interval"), /interval/);
});

test("decoder: array literals with quotes, escapes and NULL; other bounds and dimensions refused", () => {
  assert.deepEqual(parseArrayLiteral('{"a b",NULL,"NULL","x\\\\\\"y","",plain}'), ["a b", null, "NULL", 'x\\"y', "", "plain"]);
  assert.deepEqual(parseArrayLiteral("{}"), []);
  assert.deepEqual(decodeValue("{1,NULL,3}", oidOf("int4", true), codec), [1, null, 3]);
  assert.deepEqual(decodeValue('{"\\\\x00"}', oidOf("bytea", true), codec), [new Uint8Array([0])]);
  refused(() => decodeValue("[0:1]={1,2}", oidOf("int4", true), codec), /lower bound/);
  refused(() => decodeValue("{{1,2},{3,4}}", oidOf("int4", true), codec), /multidimensional/);
});

test("decoder: strict JSON refuses numbers no double holds exactly and unescaped $ names", () => {
  assert.deepEqual(decodeJson('{"a": 1.0, "b": [100, "x", null, true], "$$c": {"d": 0.1}}', codec), { a: 1, b: [100, "x", null, true], $c: { d: 0.1 } });
  refused(() => decodeJson("1e400", codec), /no double/);
  refused(() => decodeJson("0.1000000000000000000001", codec), /no double/);
  refused(() => decodeJson("9007199254740993", codec), /no double/);
  refused(() => decodeJson('{"$x": 1}', codec), /never writes/);
  refused(() => decodeJson('"\\ud800"', codec), /lone surrogate/);
  assert.equal(decodeJson("null", codec), null);
  const ref = decodeJson('{"$rel": {"collection": "orders", "id": "1"}}', codec);
  assert.ok(ref instanceof Rel);
  assert.deepEqual(ref.value, { collection: "orders", id: "1" });
  const proto = decodeJson('{"__proto__": 1}', codec) as Record<string, unknown>;
  assert.ok(Object.hasOwn(proto, "__proto__"));
  assert.equal(jsonNumber("1E2"), 100);
  assert.equal(jsonNumber("1e+21"), 1e21);
  assert.ok(Object.is(jsonNumber("-0"), 0));
});
