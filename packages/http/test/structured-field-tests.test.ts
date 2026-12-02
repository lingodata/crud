// The httpwg Structured Field Values test suite (RFC 9651) run against `structured-headers`, the library the header
// codecs of @crud-api/http use (design section 8.1, D8). The suite is vendored, unchanged, under
// conformance/third-party/structured-field-tests (see its README.md).
//
// Every entry of every file is one test: nothing is skipped. The entries the library is known to fail are listed in
// KNOWN_FAILURES with the reason; their tests assert that the library still fails them, so the list cannot go stale
// (a fixed library makes the test fail until its entry is removed). D92.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  DisplayString,
  parseDictionary,
  parseItem,
  parseList,
  serializeDictionary,
  serializeItem,
  serializeList,
  Token,
} from "structured-headers";
import type { BareItem, Dictionary, InnerList, Item, List, Parameters } from "structured-headers";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const suiteDir = fileURLToPath(new URL("../../../conformance/third-party/structured-field-tests/", import.meta.url));

type HeaderType = "item" | "list" | "dictionary";
interface SuiteCase {
  name: string;
  raw?: string[];
  header_type: HeaderType;
  expected?: unknown;
  must_fail?: boolean;
  can_fail?: boolean;
  canonical?: string[];
}

/**
 * Entries the library fails, by `<file>: <name>`, with the reason: the two serializer differences the README of
 * structured-headers 2.1.1 documents ("Compatibility"), and the range of a JavaScript Date. Every other entry passes,
 * parse and serialization alike.
 */
const DECIMAL_ONE = "a JavaScript number does not keep a Decimal with a zero fraction (1.0 is 1), so it serializes as an Integer (structured-headers README, difference 1)";
const ROUNDING =
  "decimals are rounded with toFixed on the binary value (half up, with float error) instead of half to even on the decimal, and a decimal that rounds to zero keeps its minus sign (structured-headers README, difference 2)";
const DATE_RANGE = "a JavaScript Date covers 8.64e15 ms (about 273,790 years): a Date of 999,999,999,999,999 seconds parses as an Invalid Date (NaN)";
const KNOWN_FAILURES: Readonly<Record<string, string>> = {
  "number-generated.json: 2 digit, 1 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 3 digit, 2 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 4 digit, 3 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 3 digit, 1 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 4 digit, 2 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 5 digit, 3 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 4 digit, 1 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 5 digit, 2 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 6 digit, 3 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 5 digit, 1 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 6 digit, 2 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 7 digit, 3 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 6 digit, 1 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 7 digit, 2 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 8 digit, 3 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 7 digit, 1 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 8 digit, 2 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 9 digit, 3 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 8 digit, 1 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 9 digit, 2 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 10 digit, 3 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 9 digit, 1 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 10 digit, 2 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 11 digit, 3 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 10 digit, 1 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 11 digit, 2 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 12 digit, 3 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 11 digit, 1 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 12 digit, 2 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 13 digit, 3 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 12 digit, 1 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 13 digit, 2 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 14 digit, 3 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 13 digit, 1 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 14 digit, 2 fractional 0 decimal": DECIMAL_ONE,
  "number-generated.json: 15 digit, 3 fractional 0 decimal": DECIMAL_ONE,
  "param-dict.json: single item parameterised dict": DECIMAL_ONE,
  "param-dict.json: list item parameterised dictionary": DECIMAL_ONE,
  "param-list.json: single item parameterised list": DECIMAL_ONE,
  "param-list.json: missing parameter value parameterised list": DECIMAL_ONE,
  "param-list.json: missing terminal parameter value parameterised list": DECIMAL_ONE,
  "serialisation-tests/number.json: round positive even decimal - serialize": ROUNDING,
  "serialisation-tests/number.json: round negative even decimal - serialize": ROUNDING,
  "serialisation-tests/number.json: decimal round up to integer part - serialize": ROUNDING,
  "serialisation-tests/number.json: round tie to even, below the midpoint as a float - serialize": ROUNDING,
  "serialisation-tests/number.json: round negative tie to even, below the midpoint as a float - serialize": ROUNDING,
  "serialisation-tests/number.json: round tie to even, second below-midpoint witness - serialize": ROUNDING,
  "serialisation-tests/number.json: round tie to even, above the midpoint as a float - serialize": ROUNDING,
  "serialisation-tests/number.json: negative decimal rounds to zero - serialize": ROUNDING,
  "serialisation-tests/number.json: negative midpoint decimal rounds tie to even zero - serialize": ROUNDING,
  "date.json: syntactic max date - 999,999,999,999,999": DATE_RANGE,
  "date.json: syntactic min date - -999,999,999,999,999": DATE_RANGE,
};

const files = (dir: string): string[] =>
  readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();

const load = (path: string): SuiteCase[] => JSON.parse(readFileSync(path, "utf8")) as SuiteCase[];

// --- base32 (RFC 4648, with padding): the suite writes Byte Sequences in base32.

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function toBase32(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  while (out.length % 8 !== 0) out += "=";
  return out;
}

function fromBase32(text: string): Uint8Array {
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of text.replace(/=+$/, "")) {
    const index = BASE32.indexOf(char);
    if (index < 0) throw new Error(`invalid base32 character ${char}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Uint8Array.from(bytes);
}

// --- library values to the suite's JSON form, and back.

function bareToJson(value: BareItem): unknown {
  if (value instanceof Token) return { __type: "token", value: value.toString() };
  if (value instanceof DisplayString) return { __type: "displaystring", value: value.toString() };
  if (value instanceof Date) return { __type: "date", value: value.getTime() / 1000 };
  if (value instanceof ArrayBuffer) return { __type: "binary", value: toBase32(new Uint8Array(value)) };
  if (ArrayBuffer.isView(value)) return { __type: "binary", value: toBase32(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) };
  // JSON, which the suite is written in, has no negative zero, and RFC 9651 Integers and Decimals neither: the
  // library parses "-0" as the JavaScript -0, the same number.
  if (value === 0) return 0;
  return value;
}

const paramsToJson = (params: Parameters): unknown[] => [...params].map(([key, value]) => [key, bareToJson(value)]);

function memberToJson(member: Item | InnerList): unknown {
  if (Array.isArray(member[0])) {
    const [items, params] = member as InnerList;
    return [items.map(memberToJson), paramsToJson(params)];
  }
  const [value, params] = member as Item;
  return [bareToJson(value), paramsToJson(params)];
}

function parsedToJson(type: HeaderType, parsed: Item | List | Dictionary): unknown {
  if (type === "item") return memberToJson(parsed as Item);
  if (type === "list") return (parsed as List).map(memberToJson);
  return [...(parsed as Dictionary)].map(([key, member]) => [key, memberToJson(member)]);
}

function jsonToBare(value: unknown): BareItem {
  if (typeof value === "object" && value !== null && "__type" in value) {
    const typed = value as { __type: string; value: unknown };
    switch (typed.__type) {
      case "token":
        return new Token(String(typed.value));
      case "displaystring":
        return new DisplayString(String(typed.value));
      case "date":
        return new Date(Number(typed.value) * 1000);
      case "binary":
        return fromBase32(String(typed.value)).buffer as ArrayBuffer;
      default:
        throw new Error(`unknown __type ${typed.__type}`);
    }
  }
  return value as BareItem;
}

const jsonToParams = (params: unknown): Parameters => new Map((params as [string, unknown][]).map(([key, value]) => [key, jsonToBare(value)]));

function jsonToMember(member: unknown): Item | InnerList {
  const [value, params] = member as [unknown, unknown];
  if (Array.isArray(value)) return [value.map((item) => jsonToMember(item) as Item), jsonToParams(params)];
  return [jsonToBare(value), jsonToParams(params)];
}

function serialize(type: HeaderType, expected: unknown): string {
  if (type === "item") return serializeItem(jsonToMember(expected) as Item);
  if (type === "list") return serializeList((expected as unknown[]).map(jsonToMember));
  return serializeDictionary(new Map((expected as [string, unknown][]).map(([key, member]) => [key, jsonToMember(member)])));
}

const parse = (type: HeaderType, input: string): Item | List | Dictionary =>
  type === "item" ? parseItem(input) : type === "list" ? parseList(input) : parseDictionary(input);

// --- the checks, as the suite's README describes them.

/** A parse entry: `raw` field lines joined with ", ", parsed by `header_type`. */
function checkParse(entry: SuiteCase): void {
  const input = (entry.raw ?? []).join(", ");
  let parsed: Item | List | Dictionary;
  try {
    parsed = parse(entry.header_type, input);
  } catch (error) {
    if (entry.must_fail === true || entry.can_fail === true) return; // can_fail: failing to parse is acceptable
    throw new Error(`parse failed: ${(error as Error).message}`);
  }
  assert.ok(entry.must_fail !== true, `parsed a must_fail input: ${JSON.stringify(parsedToJson(entry.header_type, parsed))}`);
  // can_fail: when it does parse, the result must be the expected one.
  assert.deepStrictEqual(parsedToJson(entry.header_type, parsed), entry.expected);
  // canonical: the serialization of the parsed value (absent: `raw` is canonical).
  const canonical = (entry.canonical ?? entry.raw ?? []).join(", ");
  assert.equal(serialize(entry.header_type, entry.expected), canonical, "canonical serialization");
}

/** A serialization entry: `expected` serialized by `header_type`; `must_fail` entries must throw. */
function checkSerialize(entry: SuiteCase): void {
  if (entry.must_fail === true) {
    assert.throws(() => serialize(entry.header_type, entry.expected), `serialized a must_fail value`);
    return;
  }
  assert.equal(serialize(entry.header_type, entry.expected), (entry.canonical ?? []).join(", "));
}

let total = 0;
let passing = 0;
let knownFailing = 0;
const seen = new Set<string>();

function define(file: string, entry: SuiteCase, check: (entry: SuiteCase) => void): void {
  const key = `${file}: ${entry.name}`;
  assert.ok(!seen.has(key), `duplicate suite entry ${key}`);
  seen.add(key);
  total += 1;
  const reason = KNOWN_FAILURES[key];
  if (reason === undefined) {
    passing += 1;
    test(entry.name, () => check(entry));
  } else {
    knownFailing += 1;
    test(`${entry.name} (known failure: ${reason})`, () => {
      assert.throws(() => check(entry), `${key} now passes: remove it from KNOWN_FAILURES`);
    });
  }
}

for (const file of files(suiteDir)) {
  describe(`httpwg ${file}`, () => {
    for (const entry of load(suiteDir + file)) define(file, entry, checkParse);
  });
}
for (const file of files(suiteDir + "serialisation-tests/")) {
  describe(`httpwg serialisation-tests/${file}`, () => {
    for (const entry of load(suiteDir + "serialisation-tests/" + file)) define(`serialisation-tests/${file}`, entry, checkSerialize);
  });
}

describe("httpwg suite summary", () => {
  test("every known failure names an entry of the suite", () => {
    for (const key of Object.keys(KNOWN_FAILURES)) assert.ok(seen.has(key), `KNOWN_FAILURES names no entry: ${key}`);
  });
  test("counts: every entry runs, the known failures are counted", () => {
    assert.equal(passing + knownFailing, total);
    assert.equal(knownFailing, Object.keys(KNOWN_FAILURES).length);
    assert.equal(total, 2162); // 1607 parse entries, 555 serialization entries (vendored commit d263143)
    assert.equal(knownFailing, 52); // 41 DECIMAL_ONE, 9 ROUNDING, 2 DATE_RANGE
  });
});
