import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);
import { Buffer } from "node:buffer";
import { createCodec, references, Rel, UnknownTag } from "@ecson/core";
import { CrudError } from "../src/errors.ts";
import {
  assertValidId,
  createUuidV7,
  formatCompositeId,
  idKindOf,
  idOf,
  isIdString,
  isSlug,
  isUuidBase64url,
  isUuidHex,
  matchesKind,
  parseCompositeId,
  setKey,
  stripKey,
  uuidBase64urlToHex,
  uuidHexToBase64url,
} from "../src/ids.ts";
import type { KeySpec, Path } from "../src/types.ts";

const ID: KeySpec = { kind: "id" };
const TOP: KeySpec = { kind: "composite", paths: [["country"], ["city"]] };
const NESTED: KeySpec = { kind: "composite", paths: [["_id", "country"], ["_id", "city"]] };

function invalidInput(rule: string): (error: unknown) => boolean {
  return (error) => error instanceof CrudError && error.code === "INVALID_INPUT" && error.rule === rule;
}

// Deterministic PRNG for the property tests (mulberry32).
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("ID_SLUG", () => {
  test("Slugs of section 2.6", () => {
    for (const id of ["0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90", "AZCl8nw-exqfTi2MaxXkqQ", "pt-br", "order_1042", "A", "-", "_"]) {
      assert.equal(isSlug(id), true, id);
    }
    for (const id of ["order 1042", "josé", "@views", "", "a.b", "a/b", "a=b"]) assert.equal(isSlug(id), false, id);
  });
});

describe("ID_STRING, ID_INVALID", () => {
  test("any non-empty string without control characters is a Resource ID, Slug or not", () => {
    for (const id of ["order_1042", "order 1042", "josé", "São Paulo", "@views", "a.b", "a/b", "a=1&b=2", "a\u00a0b", "box \u{1f4e6}", "%40", " "]) {
      assert.equal(isIdString(id), true, id);
      assertValidId(id, ID);
    }
  });

  test("the empty string, control characters (Cc), lone surrogates and non-strings fail with INVALID_INPUT (ID_INVALID)", () => {
    const controls = ["\u0000", "\t", "\n", "\u001f", "\u007f", "\u0080", "\u0085", "\u009f"].map((c) => `a${c}b`);
    for (const id of ["", ...controls, "a\ud800", "\udc00b"]) {
      assert.equal(isIdString(id), false, JSON.stringify(id));
      assert.throws(() => assertValidId(id, ID), invalidInput("ID_INVALID"));
    }
    for (const id of [1042, null, undefined, true, ["a"], { a: "b" }, 1n]) {
      assert.equal(isIdString(id), false, String(id));
      assert.throws(() => assertValidId(id, ID), invalidInput("ID_INVALID"));
    }
  });

  test("ID_COMP_KEY_TEXT: the key decides whether a text is composite", () => {
    assertValidId("country=BR&city=SP", ID); // one string for an `_id` key
    assertValidId("country=BR&city=SP", TOP);
    assert.throws(() => assertValidId("São Paulo", TOP), invalidInput("ID_COMP_KEY_URLENCODED"));
    assert.throws(() => assertValidId(12, TOP), invalidInput("ID_COMP_KEY_URLENCODED"));
  });
});

describe("ID_UUID", () => {
  test("RFC 9562 Appendix A.6 vector", () => {
    const random = (bytes: Uint8Array): Uint8Array => {
      bytes.set([0x0c, 0xc3, 0x18, 0xc4, 0xdc, 0x0c, 0x0c, 0x07, 0x39, 0x8f]);
      return bytes;
    };
    assert.equal(createUuidV7(() => 0x017f22e279b0, random)(), "017f22e2-79b0-7cc3-98c4-dc0c0c07398f");
  });

  test("version 7 and variant 10 override the random bits; timestamp in the first 48 bits", () => {
    const next = createUuidV7(
      () => 0,
      (bytes) => bytes.fill(0xff),
    );
    assert.equal(next(), "00000000-0000-7fff-bfff-ffffffffffff");
    const zero = createUuidV7(
      () => 2 ** 48 - 1,
      (bytes) => bytes.fill(0),
    );
    assert.equal(zero(), "ffffffff-ffff-7000-8000-000000000000");
  });

  test("deterministic for an injected clock and random source; every call reads both", () => {
    let now = 1_700_000_000_000;
    let counter = 0;
    const next = createUuidV7(
      () => now,
      (bytes) => bytes.fill(counter++),
    );
    const a = next();
    now += 1;
    const b = next();
    assert.notEqual(a, b);
    assert.ok(a < b, "later milliseconds sort later as uuid-hex");
    assert.equal(isUuidHex(a), true);
    assert.equal(a.slice(0, 13), "018bcfe5-6800"); // 1_700_000_000_000 = 0x018bcfe56800
  });

  test("a clock outside 48 bits or a short random source is a programming error", () => {
    assert.throws(() => createUuidV7(() => -1, (b) => b)(), RangeError);
    assert.throws(() => createUuidV7(() => 2 ** 48, (b) => b)(), RangeError);
    assert.throws(() => createUuidV7(() => Number.NaN, (b) => b)(), RangeError);
    assert.throws(() => createUuidV7(() => 0, () => new Uint8Array(4))(), TypeError);
  });

  test("uuid-hex is lowercase with hyphens (section 2.6)", () => {
    assert.equal(isUuidHex("017f22e2-79b0-7cc3-98c4-dc0c0c07398f"), true);
    assert.equal(isUuidHex("017F22E2-79B0-7CC3-98C4-DC0C0C07398F"), false);
    assert.equal(isUuidHex("017f22e279b07cc398c4dc0c0c07398f"), false);
    assert.equal(isUuidHex("{017f22e2-79b0-7cc3-98c4-dc0c0c07398f}"), false);
    assert.equal(isUuidHex("00000000-0000-0000-0000-000000000000"), true);
  });
});

describe("ID_UUID_BASE64URL", () => {
  // The example of ID_STRING pairs 0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90 with AZCl8nw-exqfTi2Max5KkA (S01); the old
  // text AZCl8nw-exqfTi2MaxXkqQ is 0190a5f2-7c3e-7b1a-9f4e-2d8c6b15e4a9.
  test("the UUIDs of the ID_STRING example, each in both formats", () => {
    assert.equal(uuidHexToBase64url("0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90"), "AZCl8nw-exqfTi2Max5KkA");
    assert.equal(uuidBase64urlToHex("AZCl8nw-exqfTi2Max5KkA"), "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90");
    assert.equal(uuidBase64urlToHex("AZCl8nw-exqfTi2MaxXkqQ"), "0190a5f2-7c3e-7b1a-9f4e-2d8c6b15e4a9");
  });

  test("matches base64url of RFC 4648 section 5 for random UUIDs, 22 characters, no padding", () => {
    const rand = prng(7);
    for (let n = 0; n < 500; n++) {
      const bytes = Uint8Array.from({ length: 16 }, () => Math.floor(rand() * 256));
      const hex = Buffer.from(bytes).toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
      const expected = Buffer.from(bytes).toString("base64url");
      const encoded = uuidHexToBase64url(hex);
      assert.equal(encoded, expected);
      assert.equal(encoded.length, 22);
      assert.equal(isUuidBase64url(encoded), true);
      assert.equal(uuidBase64urlToHex(encoded), hex);
    }
  });

  test("only canonical 22-character texts (zero pad bits)", () => {
    assert.equal(isUuidBase64url("AZCl8nw-exqfTi2MaxXkqQ"), true);
    assert.equal(isUuidBase64url("AZCl8nw-exqfTi2MaxXkqR"), false); // non-zero pad bits
    assert.equal(isUuidBase64url("AZCl8nw-exqfTi2MaxXkqQ=="), false);
    assert.equal(isUuidBase64url("AZCl8nw+exqfTi2MaxXkqQ"), false);
    assert.equal(isUuidBase64url("AZCl8nw-exqfTi2MaxXkq"), false);
  });

  test("conversions fail with INVALID_INPUT on other texts", () => {
    assert.throws(() => uuidHexToBase64url("not-a-uuid"), invalidInput("ID_UUID"));
    assert.throws(() => uuidBase64urlToHex("AZCl8nw-exqfTi2MaxXkqR"), invalidInput("ID_UUID_BASE64URL"));
  });
});

describe("ID kinds (ID_UUID, ID_UUID_BASE64URL, ID_SLUG, ID_STRING)", () => {
  test("both UUID formats are also Slugs, and every valid ID is a string", () => {
    assert.deepEqual(idKindOf("0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90"), ["uuid-hex", "slug", "string"]);
    assert.deepEqual(idKindOf("AZCl8nw-exqfTi2MaxXkqQ"), ["uuid-base64url", "slug", "string"]);
    assert.deepEqual(idKindOf("order_1042"), ["slug", "string"]);
    assert.deepEqual(idKindOf("order 1042"), ["string"]);
    assert.deepEqual(idKindOf("São Paulo"), ["string"]);
    assert.deepEqual(idKindOf(""), []);
    assert.deepEqual(idKindOf("a\nb"), []);
    assert.equal(matchesKind("AZCl8nw-exqfTi2MaxXkqQ", "slug"), true);
    assert.equal(matchesKind("AZCl8nw-exqfTi2MaxXkqQ", "uuid-hex"), false);
    assert.equal(matchesKind("0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90", "uuid-hex"), true);
    assert.equal(matchesKind("São Paulo", "string"), true);
    assert.equal(matchesKind("São Paulo", "slug"), false);
    assert.equal(matchesKind("", "string"), false);
  });

  test("a uuid-base64url need not hold a version 7 UUID", () => {
    assert.deepEqual(idKindOf("AAAAAAAAAAAAAAAAAAAAAA"), ["uuid-base64url", "slug", "string"]);
  });
});

describe("ID_COMP_KEY_URLENCODED", () => {
  test("examples of the rule", () => {
    assert.equal(formatCompositeId(["BR", "SP"], TOP.paths), "country=BR&city=SP");
    assert.equal(formatCompositeId(["BR", "SP"], NESTED.paths), "_id.country=BR&_id.city=SP");
    assert.equal(formatCompositeId(["123"], [["code"]]), "code=%22123%22"); // code="123"
    assert.equal(formatCompositeId([12, 345], [["store"], ["number"]]), "store=12&number=345");
    assert.deepEqual(parseCompositeId("store=12&number=345", [["store"], ["number"]]), [12, 345]);
    assert.deepEqual(parseCompositeId("code=%22123%22", [["code"]]), ["123"]);
    assert.deepEqual(parseCompositeId('code="123"', [["code"]]), ["123"]);
  });

  test("strings that would read as JSON or an SQL predicate tail are written as JSON strings", () => {
    const cases: [string, string][] = [
      ["123", '"123"'],
      ["true", '"true"'],
      ["null", '"null"'],
      ['{"a":1}', '"{\\"a\\":1}"'],
      [">5", '">5"'],
      ["IS NULL", '"IS NULL"'],
      ["IN (1, 2)", '"IN (1, 2)"'],
      ["BETWEEN 1 AND 2", '"BETWEEN 1 AND 2"'],
      [" 5", '" 5"'],
      ["01234", "01234"],
      ["Ana", "Ana"],
      ["São Paulo", "São Paulo"],
      ["", ""],
    ];
    for (const [value, written] of cases) {
      const text = formatCompositeId([value], [["k"]]);
      assert.equal(new URLSearchParams(text).get("k"), written, value);
      assert.deepEqual(parseCompositeId(text, [["k"]]), [value]);
    }
  });

  test("spaces are encoded as + (application/x-www-form-urlencoded)", () => {
    assert.equal(formatCompositeId(["São Paulo"], [["city"]]), "city=S%C3%A3o+Paulo");
    assert.equal(formatCompositeId(["x"], [["a b"]]), "a+b=x");
    assert.equal(formatCompositeId(["x"], [["a.b"]]), "%22a.b%22=x"); // PATH_DOT_NOTATION quoting
  });

  test("numbers, booleans, null and ECSON values as JSON / ECSON text", () => {
    const paths: Path[] = [["n"], ["b"], ["z"], ["d"], ["i"]];
    const values = [1.5, true, null, new Date("2024-01-01T00:00:00.000Z"), 12n];
    const text = formatCompositeId(values, paths);
    assert.equal(text, new URLSearchParams([["n", "1.5"], ["b", "true"], ["z", "null"], ["d", '{"$date":"2024-01-01T00:00:00.000Z"}'], ["i", '{"$bigint":"12"}']]).toString());
    assert.deepEqual(parseCompositeId(text, paths), values);
  });

  test("special numbers round-trip", () => {
    for (const value of [-0, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER, 1e300, -1e-300]) {
      const [read] = parseCompositeId(formatCompositeId([value], [["n"]]), [["n"]]);
      assert.ok(Object.is(read, value), String(value));
    }
  });

  test("property: round trip for generated strings and values", () => {
    const fragments = [
      "1", "0", "-2", "3.5e2", "true", "false", "null", "{", "}", "[", "]", '"', "'", "=", "&", " ", "+", "%", "%20", "#", "?",
      "é", "ç", "😀", "中", ">", "<", ">=", "<>", "!=", "5", "IN (", ")", "BETWEEN ", " AND ", "IS NULL", "IS NOT NULL", "LIKE ",
      "NOT ", ",", "-", ".", "a", "Z", "_", "\\", "\n", "\t", "\u0000", "\ud800", "$date", "@gt", ":", "TIMESTAMP ", "= ",
    ];
    const rand = prng(42);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
    const genString = (): string => Array.from({ length: Math.floor(rand() * 6) }, () => pick(fragments)).join("");
    const genValue = (): unknown => {
      switch (Math.floor(rand() * 8)) {
        case 0:
          return (rand() - 0.5) * 10 ** Math.floor(rand() * 20);
        case 1:
          return rand() < 0.5;
        case 2:
          return null;
        case 3:
          return BigInt(Math.floor((rand() - 0.5) * 2 ** 53)) * 1000n;
        case 4:
          return new Date(Math.floor(rand() * 4e12));
        case 5:
          return Math.floor((rand() - 0.5) * 1e6);
        default:
          return genString();
      }
    };
    const paths: Path[] = [["a"], ["_id", "b c"], ["x.y"]];
    for (let n = 0; n < 2000; n++) {
      const values = [genValue(), genString(), genValue()];
      const text = formatCompositeId(values, paths);
      assert.deepEqual(parseCompositeId(text, paths), values, `${JSON.stringify(values, (_, v) => (typeof v === "bigint" ? `${v}n` : v))} -> ${text}`);
    }
  });

  test("fails with INVALID_INPUT unless the pairs are exactly the key paths in key order", () => {
    for (const text of [
      "country=BR", // missing
      "country=BR&city=SP&zone=1", // extra
      "city=SP&country=BR", // reordered
      "country=BR&country=SP", // duplicated
      "country=BR&_id.city=SP", // other path
      "",
      "?country=BR&city=SP",
      "country=BR&@q=x",
      "country=BR&city[0]=SP",
    ]) {
      assert.throws(() => parseCompositeId(text, TOP.paths), invalidInput("ID_COMP_KEY_URLENCODED"), text);
    }
  });

  test("fails with INVALID_INPUT when a value reads as a condition, not a value (QS_VALUE_ORDER)", () => {
    for (const value of [">5", "IN (1, 2)", "BETWEEN 1 AND 2", '{"@gt":1}', "LIKE 'a%'", "<>3", '{"@gt":1,"a":2}', "1e999"]) {
      const text = new URLSearchParams([["country", value], ["city", "SP"]]).toString();
      assert.throws(() => parseCompositeId(text, TOP.paths), invalidInput("ID_COMP_KEY_URLENCODED"), value);
    }
  });

  test("D30: a value written as an operator object fails, even an `@eq` UnQuery reads as an equality", () => {
    for (const text of ['country={"@eq":"BR"}', "country=%7B%22%40eq%22%3A%22BR%22%7D", 'country={"@eq":"BR","x":1}', 'country={"@in":["BR"]}']) {
      assert.throws(() => parseCompositeId(text, [["country"]]), invalidInput("ID_COMP_KEY_URLENCODED"), text);
    }
    // An object value without `@` keys, or with `@` only in nested keys, is a value (as formatCompositeId writes it).
    assert.deepEqual(parseCompositeId('country={"code":"BR"}', [["country"]]), [{ code: "BR" }]);
    assert.deepEqual(parseCompositeId(formatCompositeId([{ a: { "@x": 1 } }], [["k"]]), [["k"]]), [{ a: { "@x": 1 } }]);
    assert.deepEqual(parseCompositeId('country="{\\"@eq\\":1}"', [["country"]]), ['{"@eq":1}']);
  });

  test("an equality written as an SQL tail or a quoted key reads as the same value", () => {
    assert.deepEqual(parseCompositeId("%22country%22=BR&city=%3D+%27SP%27", TOP.paths), ["BR", "SP"]);
  });

  test("a value that cannot be written as a value fails", () => {
    assert.throws(() => formatCompositeId([{ "@gt": 1 }], [["k"]]), invalidInput("ID_COMP_KEY_URLENCODED"));
    assert.throws(() => formatCompositeId([undefined], [["k"]]), invalidInput("ID_COMP_KEY_URLENCODED"));
    assert.throws(() => formatCompositeId(["a"], TOP.paths), RangeError);
  });

  test("assertValidId parses a composite ID", () => {
    assertValidId("country=BR&city=SP", TOP);
    assert.throws(() => assertValidId("city=SP&country=BR", TOP), invalidInput("ID_COMP_KEY_URLENCODED"));
    assert.throws(() => assertValidId("order_1", TOP), invalidInput("ID_COMP_KEY_URLENCODED"));
  });
});

describe("ID_COMP_KEY_URLENCODED with the Server's ECSON codec (design 6.4)", () => {
  const codec = createCodec({ types: [references] });
  const KEY: KeySpec = { kind: "composite", paths: [["country"], ["owner"]] };
  const rel = new Rel({ collection: "users", id: "u1" });

  test("a key value of an extension type round-trips with the codec", () => {
    const text = formatCompositeId(["BR", rel], KEY.paths, { codec });
    assert.equal(text, new URLSearchParams([["country", "BR"], ["owner", '{"$rel":{"collection":"users","id":"u1"}}']]).toString());
    const [country, owner] = parseCompositeId(text, KEY.paths, { codec });
    assert.equal(country, "BR");
    assert.ok(owner instanceof Rel);
    assert.deepEqual(owner.value, rel.value);
    assert.equal(formatCompositeId(parseCompositeId(text, KEY.paths, { codec }), KEY.paths, { codec }), text);
  });

  test("idOf, setKey and assertValidId take the codec", () => {
    const id = idOf({ country: "BR", owner: rel }, KEY, { codec });
    assert.equal(id, formatCompositeId(["BR", rel], KEY.paths, { codec }));
    const resource = setKey({}, KEY, id as string, { codec });
    assert.ok(resource.owner instanceof Rel);
    assert.equal(idOf(resource, KEY, { codec }), id);
    assertValidId(id as string, KEY, { codec });
  });

  test("without the codec the default codec applies: a Rel makes a round trip (D111)", () => {
    const [, owner] = parseCompositeId(formatCompositeId(["BR", rel], KEY.paths), KEY.paths);
    assert.ok(owner instanceof Rel);
    assert.equal(formatCompositeId(["BR", rel], KEY.paths), formatCompositeId(["BR", rel], KEY.paths, { codec }));
  });

  test("with the References type set left out: no `$rel` tag is written, an unknown tag is read (D111)", () => {
    const core = createCodec({ typeSets: { references: false, error: false } });
    // A codec without References writes a class instance it does not know as its own Fields, not as `$rel`.
    const [, plain] = parseCompositeId(formatCompositeId(["BR", rel], KEY.paths, { codec: core }), KEY.paths, { codec: core });
    assert.ok(!(plain instanceof Rel));
    const text = formatCompositeId(["BR", rel], KEY.paths, { codec });
    const [, owner] = parseCompositeId(text, KEY.paths, { codec: core });
    assert.ok(owner instanceof UnknownTag && owner.tag === "$rel");
  });
});

describe("ID_KEY, ID_COMP_KEY: idOf", () => {
  test("_id when it is a string", () => {
    assert.equal(idOf({ _id: "a1", x: 1 }, ID), "a1");
    assert.equal(idOf({ _id: 1 }, ID), undefined);
    assert.equal(idOf({ x: 1 }, ID), undefined);
  });

  test("composite keys at top level or inside _id", () => {
    assert.equal(idOf({ store: 12, number: 345, total: 99.9 }, { kind: "composite", paths: [["store"], ["number"]] }), "store=12&number=345");
    assert.equal(
      idOf({ _id: { store: 12, number: 345 }, total: 99.9 }, { kind: "composite", paths: [["_id", "store"], ["_id", "number"]] }),
      "_id.store=12&_id.number=345",
    );
  });

  test("undefined when any part is missing", () => {
    assert.equal(idOf({ country: "BR" }, TOP), undefined);
    assert.equal(idOf({ country: "BR", city: undefined }, TOP), undefined);
    assert.equal(idOf({ _id: "x" }, NESTED), undefined);
    assert.equal(idOf({ _id: { country: "BR" } }, NESTED), undefined);
  });
});

describe("ID_KEY, ID_COMP_KEY_FIELDS: setKey and stripKey", () => {
  test("setKey sets _id on a new object", () => {
    const resource = { name: "a", _id: "old" };
    const result = setKey(resource, ID, "new");
    assert.deepEqual(result, { _id: "new", name: "a" });
    assert.deepEqual(resource, { name: "a", _id: "old" });
    assert.deepEqual(setKey(resource, ID, "not a slug"), { _id: "not a slug", name: "a" }); // ID_STRING
    assert.throws(() => setKey(resource, ID, ""), invalidInput("ID_INVALID"));
  });

  test("setKey sets every composite path from the parsed ID, creating parents", () => {
    const resource = { total: 1, _id: { other: true } };
    const result = setKey(resource, NESTED, "_id.country=BR&_id.city=%22123%22");
    assert.deepEqual(result, { total: 1, _id: { other: true, country: "BR", city: "123" } });
    assert.deepEqual(resource, { total: 1, _id: { other: true } });
    assert.deepEqual(setKey({}, TOP, "country=BR&city=SP"), { country: "BR", city: "SP" });
    assert.throws(() => setKey({ _id: "x" }, NESTED, "_id.country=BR&_id.city=SP"), invalidInput("ID_COMP_KEY"));
    assert.throws(() => setKey({}, TOP, "city=SP"), invalidInput("ID_COMP_KEY_URLENCODED"));
  });

  test("setKey and stripKey keep a __proto__ key as an own Field", () => {
    const KEY: KeySpec = { kind: "composite", paths: [["__proto__"], ["n"]] };
    const top = setKey({}, KEY, formatCompositeId([{ a: 1 }, 2], KEY.paths));
    assert.equal(Object.getPrototypeOf(top), Object.prototype);
    assert.deepEqual(Object.getOwnPropertyDescriptor(top, "__proto__")?.value, { a: 1 });
    assert.equal((top as Record<string, unknown>).a, undefined);
    assert.equal(idOf(top, KEY), formatCompositeId([{ a: 1 }, 2], KEY.paths));

    const INSIDE: KeySpec = { kind: "composite", paths: [["__proto__", "x"]] };
    const nested = setKey({}, INSIDE, "__proto__.x=1");
    assert.equal(Object.getPrototypeOf(nested), Object.prototype);
    assert.deepEqual(Object.getOwnPropertyDescriptor(nested, "__proto__")?.value, { x: 1 });

    const source = JSON.parse('{"__proto__":{"x":1,"y":2},"n":1}') as Record<string, unknown>;
    const stripped = stripKey(source, INSIDE);
    assert.equal(Object.getPrototypeOf(stripped), Object.prototype);
    assert.deepEqual(Object.getOwnPropertyDescriptor(stripped, "__proto__")?.value, { y: 2 });
    assert.equal(stripped.n, 1);
  });

  test("idOf reads back what setKey wrote", () => {
    const id = formatCompositeId([new Date(0), 7n], NESTED.paths);
    assert.equal(idOf(setKey({}, NESTED, id), NESTED), id);
  });

  test("stripKey removes _id or every key Field, without mutating", () => {
    const resource = { _id: "a", name: "x" };
    assert.deepEqual(stripKey(resource, ID), { name: "x" });
    assert.deepEqual(resource, { _id: "a", name: "x" });
    assert.deepEqual(stripKey({ country: "BR", city: "SP", n: 1 }, TOP), { n: 1 });
    assert.deepEqual(stripKey({ _id: { country: "BR", city: "SP" }, n: 1 }, NESTED), { n: 1 });
    assert.deepEqual(stripKey({ _id: { country: "BR", city: "SP", extra: 2 }, n: 1 }, NESTED), { _id: { extra: 2 }, n: 1 });
    assert.deepEqual(stripKey({ n: 1 }, NESTED), { n: 1 });
    assert.deepEqual(stripKey({ _id: "x", n: 1 }, NESTED), { _id: "x", n: 1 });
  });
});
