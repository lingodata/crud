import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);
import { OpaqueTemporal, UnknownTag } from "@ecson/core";
import { MISSING } from "@unquery/core";
import { createCodec, references, Rel } from "@ecson/core";
import { bson, Decimal128 } from "@ecson/bson";
import { parseFieldList } from "../src/field-list.ts";
import { compareResources, compareSortValues, crossesArray, getPath, sortArrayPathWarning, sortArrayPathWarnings, sortKeys } from "../src/sorting.ts";
import type { KeySpec, Resource } from "../src/types.ts";

const ID: KeySpec = { kind: "id" };
const COMPOSITE: KeySpec = { kind: "composite", paths: [["store"], ["number"]] };
const NESTED: KeySpec = { kind: "composite", paths: [["_id", "store"], ["_id", "number"]] };

const dec = (text: string): UnknownTag => new UnknownTag("$numberDecimal", text);
const oid = (hex: string): UnknownTag => new UnknownTag("$oid", hex);
const t = (kind: ConstructorParameters<typeof OpaqueTemporal>[0], text: string): OpaqueTemporal => new OpaqueTemporal(kind, text);

const show = (value: unknown): string => {
  try {
    return typeof value === "bigint" ? `${value}n` : (JSON.stringify(value) ?? String(value));
  } catch {
    return String(value);
  }
};

/** Every value must be lower than every later value (strictly ascending), and equal to itself. */
function assertAscending(values: readonly unknown[]): void {
  for (let i = 0; i < values.length; i++) {
    assert.equal(compareSortValues(values[i], values[i]), 0, `${i} ${show(values[i])} equals itself`);
    for (let j = i + 1; j < values.length; j++) {
      assert.equal(compareSortValues(values[i], values[j]), -1, `${i} ${show(values[i])} < ${j} ${show(values[j])}`);
      assert.equal(compareSortValues(values[j], values[i]), 1, `${j} ${show(values[j])} > ${i} ${show(values[i])}`);
    }
  }
}

function assertEqualForSorting(a: unknown, b: unknown): void {
  assert.equal(compareSortValues(a, b), 0, `${show(a)} = ${show(b)}`);
  assert.equal(compareSortValues(b, a), 0, `${show(b)} = ${show(a)}`);
}

/** Sorting shuffled copies gives back the expected order. */
function assertSorts(expected: readonly unknown[]): void {
  const orders = [[...expected].reverse(), [...expected.slice(3), ...expected.slice(0, 3)], expected.filter((_, i) => i % 2 === 1).concat(expected.filter((_, i) => i % 2 === 0))];
  for (const order of orders) assert.deepEqual(order.sort(compareSortValues), [...expected]);
}

// One value of each type available in the host, in the order of SORTING_TYPES.
const BY_TYPE: readonly unknown[] = [
  null,
  -5,
  "a",
  { a: 1 },
  [1],
  new Uint8Array([1]),
  oid("507f1f77bcf86cd799439011"),
  false,
  new Date(0),
  t("Instant", "2020-01-01T00:00:00Z"),
  t("ZonedDateTime", "2020-01-01T00:00:00+00:00[UTC]"),
  t("PlainDateTime", "2020-01-01T00:00:00"),
  t("PlainDate", "2020-01-01"),
  t("PlainTime", "00:00:00"),
  t("PlainYearMonth", "2020-01"),
  t("Duration", "PT1H"),
  // Other ECSON types, by tag (code point order of the tags).
  new Map([[1, 2]]),
  new UnknownTag("$maxKey", 1),
  new UnknownTag("$minKey", 1),
  t("PlainMonthDay", "12-25"),
  /a/g,
  new Set([1]),
  Symbol("s"),
  new UnknownTag("$timestamp", { t: 1, i: 1 }),
];

describe("compareSortValues: SORTING_TYPES", () => {
  test("SORTING_TYPES: one value of every type, in the listed order", () => {
    assertAscending(BY_TYPE);
    assertSorts(BY_TYPE);
  });

  test("SORTING_TYPES: the lowest and highest value of each type keep the type order", () => {
    const extremes: unknown[] = [
      null,
      Number.NaN, // unorderable numbers first (SORTING_SAME_TYPE)
      Infinity,
      "",
      "\u{10FFFF}",
      { "": 0 }, // canonical texts: `{"":0}` is the lowest object,
      {}, // and `{}` the highest ("}" is above every key's opening quote)
      [],
      [{ z: 1 }],
      new ArrayBuffer(0),
      new Uint8Array([255, 255]),
      oid("000000000000000000000000"),
      oid("ffffffffffffffffffffffff"),
      false,
      true,
      new Date(Number.NaN),
      new Date(8.64e15),
      t("Instant", "-271821-04-20T00:00:00Z"),
      t("Instant", "+275760-09-13T00:00:00Z"),
      t("ZonedDateTime", "1970-01-01T00:00:00+00:00[UTC]"),
      t("PlainDateTime", "2020-01-01T00:00:00"),
      t("PlainDate", "2020-01-01[u-ca=hebrew]"), // unorderable first
      t("PlainDate", "9999-12-31"),
      t("PlainTime", "23:59:59.999999999"),
      t("PlainYearMonth", "9999-12"),
      t("Duration", "P1Y"), // unorderable first
      t("Duration", "P999D"),
      new Map(),
    ];
    assertAscending(extremes);
  });

  test("SORTING_NULLS: null, missing and undefined are equal and lower than anything", () => {
    assertEqualForSorting(null, MISSING);
    assertEqualForSorting(null, undefined);
    assertEqualForSorting(MISSING, undefined);
    for (const value of BY_TYPE.slice(1)) {
      assert.equal(compareSortValues(MISSING, value), -1);
      assert.equal(compareSortValues(undefined, value), -1);
    }
  });

  test("decision: values outside the ECSON model come last", () => {
    class Point {
      readonly x: number;
      constructor(x: number) {
        this.x = x;
      }
    }
    const fn = (): number => 1;
    assertAscending([new UnknownTag("$zzz", 1), fn]);
    assert.equal(compareSortValues(new Point(1), new Set()), 1);
  });
});

describe("compareSortValues: numbers (SORTING_TYPES, SORTING_SAME_TYPE)", () => {
  test("SORTING_TYPES: numbers of every type compared by numeric value", () => {
    assertAscending([
      Number.NaN,
      -Infinity,
      -(2n ** 1100n),
      -1e300,
      -2n,
      -1.5,
      dec("-1.25"),
      0,
      dec("1E-6176"),
      5e-324,
      dec("0.1"),
      0.1,
      dec("0.1000000000000000055511151231257828"),
      1,
      dec("1.000000000000000000000000000000001"),
      2 ** 53,
      2n ** 53n + 1n,
      Number.MAX_VALUE,
      BigInt(Number.MAX_VALUE) + 1n,
      dec("9.999999999999999999999999999999999E+6144"),
      Infinity,
    ]);
  });

  test("SORTING_TYPES: equal values of different numeric types are equal for sorting", () => {
    assertEqualForSorting(1, 1n);
    assertEqualForSorting(1n, dec("1.00"));
    assertEqualForSorting(1, dec("1"));
    assertEqualForSorting(-0, 0);
    assertEqualForSorting(-0, 0n);
    assertEqualForSorting(dec("-0"), 0);
    assertEqualForSorting(1e21, dec("1E+21"));
    assertEqualForSorting(1e21, 10n ** 21n);
    assertEqualForSorting(0.5, dec("0.50"));
    assertEqualForSorting(Infinity, dec("Infinity"));
    assertEqualForSorting(-Infinity, dec("-Infinity"));
    assertEqualForSorting(dec("1.0"), dec("1.00")); // EQUALITY_DECIMAL
  });

  test("bigint and number compare exactly, without precision loss", () => {
    assert.equal(compareSortValues(2 ** 53, 2n ** 53n + 1n), -1);
    assert.equal(compareSortValues(9007199254740993n, 9007199254740992), 1);
    assert.equal(compareSortValues(10n, 10.5), -1);
    assert.equal(compareSortValues(-10n, -10.5), 1);
    assert.equal(compareSortValues(10n ** 400n, Infinity), -1);
    assert.equal(compareSortValues(-(10n ** 400n), -Infinity), 1);
  });

  test("a double is compared by its exact binary value with a decimal", () => {
    assert.equal(compareSortValues(0.1, dec("0.1")), 1); // 0.1000000000000000055511151231257827...
    assert.equal(compareSortValues(0.1, dec("0.1000000000000000055511151231257827")), 1);
    assert.equal(compareSortValues(0.1, dec("0.1000000000000000055511151231257828")), -1);
    assert.equal(compareSortValues(0.5, dec("0.5")), 0);
    assert.equal(compareSortValues(dec("12345678901234567890123456789012.34"), 12345678901234567890123456789012n), 1);
  });

  test("SORTING_SAME_TYPE: NaN and invalid decimals come first, by canonical serialization", () => {
    // `{"$number":"NaN"}` < `{"$numberDecimal":"NaN"}` < `{"$numberDecimal":"not a number"}`
    assertAscending([Number.NaN, dec("NaN"), dec("not a number"), -Infinity]);
    assertEqualForSorting(Number.NaN, Number.NaN);
    assertEqualForSorting(dec("NaN"), dec("NaN"));
    assert.equal(compareSortValues(dec("bad"), dec("-Infinity")), -1);
    assert.equal(compareSortValues(dec("bad"), -1e308), -1);
  });
});

describe("compareSortValues: strings, objects and arrays (SORTING_SAME_TYPE)", () => {
  test("ORDER_STRINGS: by Unicode code point", () => {
    assertAscending(["", "A", "Z", "Zé", "a", "ab", "b", "Ágata", "�", "\u{1F600}"]);
  });

  test("objects by canonical serialization (key order does not matter)", () => {
    assertEqualForSorting({ b: 1, a: 2 }, { a: 2, b: 1 });
    // by code point of the canonical text, where "," < "}" and "\"" < "}": `{"a":1,"b":0}` < `{"a":1}` and `{}` is last
    assertAscending([{ a: 1, b: 0 }, { a: 1 }, { a: 2 }, { b: 0 }, {}]);
    // canonical serialization escapes `$` keys: {"$$a":1} < {"a":0}
    assert.equal(compareSortValues({ $a: 1 }, { a: 0 }), -1);
    // values inside objects follow the ECSON canonical text, not numeric order: "10" < "9"
    assert.equal(compareSortValues({ a: 10 }, { a: 9 }), -1);
  });

  test("arrays element by element, a prefix first", () => {
    assertAscending([[], [null], [null, null], [-1], [1], [1, 1], [1, 2], [1, "a"], [2], ["a"], [{}], [[]], [[1]], [true]]);
    assertEqualForSorting([1, null], [1n, undefined]);
    assertEqualForSorting([1], [dec("1.0")]);
  });
});

describe("compareSortValues: other types (SORTING_SAME_TYPE)", () => {
  test("$bytes by canonical serialization", () => {
    assertEqualForSorting(new Uint8Array([1, 2]), new Uint8Array([1, 2]));
    assert.equal(compareSortValues(new Uint8Array([1]), new Uint8Array([2])), -1);
    assert.notEqual(compareSortValues(new Uint8Array([1]), new Int8Array([1])), 0);
  });

  test("$oid by canonical serialization", () => {
    assertAscending([oid("000000000000000000000001"), oid("507f1f77bcf86cd799439011"), oid("ffffffffffffffffffffffff")]);
  });

  test("booleans: false before true", () => assertAscending([false, true]));

  test("$date: invalid dates first and equal among themselves", () => {
    assertAscending([new Date(Number.NaN), new Date(-1), new Date(0), new Date(1)]);
    assertEqualForSorting(new Date(Number.NaN), new Date("invalid"));
    assertEqualForSorting(new Date(5), new Date(5));
  });

  test("ORDER_TEMPORAL: opaque Temporal values by their fields, not their text", () => {
    assertAscending([t("Instant", "2020-01-01T00:00:00.123Z"), t("Instant", "2020-01-01T00:00:00.5Z"), t("Instant", "2020-01-01T00:00:01Z")]);
    assertAscending([t("PlainTime", "09:00:00"), t("PlainTime", "10:00:00")]);
    assertAscending([t("PlainYearMonth", "2019-12"), t("PlainYearMonth", "2020-01")]);
  });

  test("ORDER_TEMPORAL: $zoneddatetime by instant, whatever the time zone", () => {
    const paris = t("ZonedDateTime", "2020-01-01T00:00:00+01:00[Europe/Paris]"); // 2019-12-31T23:00Z
    const utc = t("ZonedDateTime", "2020-01-01T00:00:00+00:00[UTC]");
    const sameInstant = t("ZonedDateTime", "2019-12-31T20:00:00-03:00[America/Sao_Paulo]");
    assert.equal(compareSortValues(paris, utc), -1);
    assertEqualForSorting(paris, sameInstant);
  });

  test("ORDER_UNORDERABLE: annotated calendars come first within the type", () => {
    assertAscending([t("PlainDate", "2020-01-01[u-ca=hebrew]"), t("PlainDate", "0001-01-01")]);
  });

  test("ORDER_TEMPORAL: $duration by length, days of 24 hours; calendar units first", () => {
    assertAscending([t("Duration", "P1M"), t("Duration", "P1Y"), t("Duration", "-PT1S"), t("Duration", "PT1H"), t("Duration", "PT61M"), t("Duration", "P2D")]);
    assertEqualForSorting(t("Duration", "P1D"), t("Duration", "PT24H"));
  });

  test("native Temporal values, when the runtime has Temporal", () => {
    const temporal = (globalThis as { Temporal?: Record<string, { from(text: string): unknown }> }).Temporal;
    if (temporal === undefined) return; // Node 24 and Bun have no Temporal; Deno does
    const instant = temporal.Instant as { from(text: string): unknown };
    const date = temporal.PlainDate as { from(text: string): unknown };
    assertAscending([
      new Date(0),
      instant.from("2020-01-01T00:00:00Z"),
      instant.from("2020-01-02T00:00:00Z"),
      date.from("2020-01-01"),
      t("PlainDate", "2020-01-02"),
    ]);
    assertEqualForSorting(instant.from("2020-01-01T00:00:00Z"), t("Instant", "2020-01-01T00:00:00Z"));
  });

  test("SORTING_TYPES: other ECSON types by tag, then by canonical serialization", () => {
    // `$map` < `$set`; then the canonical text: `{"$set":[10]}` < `{"$set":[1]}` < `{"$set":[2]}`
    assertAscending([new Map([[2, 1]]), new Set([10]), new Set([1]), new Set([2])]);
  });
});

describe("sortKeys (SORTING_FIELD_LIST, SORTING_DEFAULT)", () => {
  test("SORTING_FIELD_LIST: - means descending; _id appended ascending (SORTING_DEFAULT)", () => {
    assert.deepEqual(sortKeys(parseFieldList("-age,name"), ID), [
      { path: ["age"], direction: "desc" },
      { path: ["name"], direction: "asc" },
      { path: ["_id"], direction: "asc" },
    ]);
  });

  test("SORTING_DEFAULT: without a Sorting Parameter, by Resource ID", () => {
    assert.deepEqual(sortKeys(null, ID), [{ path: ["_id"], direction: "asc" }]);
    assert.deepEqual(sortKeys([], ID), [{ path: ["_id"], direction: "asc" }]);
  });

  test("SORTING_DEFAULT: _id already a key is not appended", () => {
    assert.deepEqual(sortKeys(parseFieldList("-_id"), ID), [{ path: ["_id"], direction: "desc" }]);
    assert.deepEqual(sortKeys(parseFieldList("_id,name"), ID), [
      { path: ["_id"], direction: "asc" },
      { path: ["name"], direction: "asc" },
    ]);
  });

  test("SORTING_ARRAY_PATH: keys keep their indexes; an indexed _id is not the Resource ID", () => {
    assert.deepEqual(sortKeys(parseFieldList("-items[0].price,_id[0]", { indexes: true }), ID), [
      { path: ["items", 0, "price"], direction: "desc" },
      { path: ["_id", 0], direction: "asc" },
      { path: ["_id"], direction: "asc" },
    ]);
  });

  test("SORTING_DEFAULT: paths compare segment by segment", () => {
    assert.deepEqual(sortKeys(parseFieldList("_id.x"), ID), [
      { path: ["_id", "x"], direction: "asc" },
      { path: ["_id"], direction: "asc" },
    ]);
    assert.deepEqual(sortKeys(parseFieldList('"_id.store"'), NESTED), [
      { path: ["_id.store"], direction: "asc" },
      { path: ["_id", "store"], direction: "asc" },
      { path: ["_id", "number"], direction: "asc" },
    ]);
  });

  test("ID_COMP_KEY_FIELDS: composite key paths appended in key order, unless already keys", () => {
    assert.deepEqual(sortKeys(null, COMPOSITE), [
      { path: ["store"], direction: "asc" },
      { path: ["number"], direction: "asc" },
    ]);
    assert.deepEqual(sortKeys(parseFieldList("-number,total"), COMPOSITE), [
      { path: ["number"], direction: "desc" },
      { path: ["total"], direction: "asc" },
      { path: ["store"], direction: "asc" },
    ]);
  });
});

describe("getPath", () => {
  test("follows plain objects and returns MISSING when absent", () => {
    const doc = { a: { b: { c: 1 } }, n: null, u: undefined };
    assert.equal(getPath(doc, ["a", "b", "c"]), 1);
    assert.deepEqual(getPath(doc, ["a", "b"]), { c: 1 });
    assert.equal(getPath(doc, ["n"]), null);
    assert.equal(getPath(doc, ["u"]), undefined);
    assert.equal(getPath(doc, ["x"]), MISSING);
    assert.equal(getPath(doc, ["a", "x", "c"]), MISSING);
    assert.equal(getPath(doc, ["n", "x"]), MISSING);
  });

  test("own Fields only", () => {
    assert.equal(getPath({}, ["constructor"]), MISSING);
    assert.equal(getPath({ a: "text" }, ["a", "length"]), MISSING);
    assert.equal(getPath({ a: new Date(0) }, ["a", "getTime"]), MISSING);
  });

  test("SORTING_ARRAY_PATH: a path that crosses an array without an index gives MISSING", () => {
    assert.equal(getPath({ items: [{ price: 1 }] }, ["items", "price"]), MISSING);
    assert.equal(getPath({ items: [{ price: 1 }] }, ["items", "0"]), MISSING); // a digit segment is a name
    assert.equal(getPath({ items: [] }, ["items", "price"]), MISSING);
    assert.equal(getPath({ a: { items: [{ b: 1 }] } }, ["a", "items", "b"]), MISSING);
  });

  test("SORTING_ARRAY_PATH: an index selects the element; on a non-array or out of range, MISSING", () => {
    const doc = { items: [{ price: 5 }, { price: 9 }], m: [[1, 2], [3]], o: { 0: "zero" } };
    assert.equal(getPath(doc, ["items", 1, "price"]), 9);
    assert.deepEqual(getPath(doc, ["items", 0]), { price: 5 });
    assert.equal(getPath(doc, ["m", 0, 1]), 2);
    assert.deepEqual(getPath(doc, ["m", 1]), [3]); // a path that ends at an array: the whole array
    assert.equal(getPath(doc, ["items", 2, "price"]), MISSING);
    assert.equal(getPath(doc, ["m", 1, 1]), MISSING);
    assert.equal(getPath(doc, ["o", 0]), MISSING); // an index on an object, even with a member "0"
    assert.equal(getPath(doc, ["items", 0, "price", 0]), MISSING);
    assert.equal(getPath(doc, ["m", 0, "length"]), MISSING); // a name after an array: crosses it
  });

  test("SORTING_ARRAY_PATH: crossesArray only for a name after an array", () => {
    const doc = { items: [{ price: 5 }], tags: ["a"], o: { p: 1 }, m: [[1]] };
    assert.equal(crossesArray(doc, ["items", "price"]), true);
    assert.equal(crossesArray(doc, ["m", 0, "x"]), true);
    assert.equal(crossesArray(doc, ["items", 0, "price"]), false);
    assert.equal(crossesArray(doc, ["tags"]), false); // ends at the array
    assert.equal(crossesArray(doc, ["items", 3, "price"]), false); // out of range: missing, crosses nothing
    assert.equal(crossesArray(doc, ["o", "p", "q"]), false);
    assert.equal(crossesArray(doc, ["x", "y"]), false);
  });
});

describe("SORT_ARRAY_PATH Warnings (SORTING_ARRAY_PATH)", () => {
  const docs: Resource[] = [
    { _id: "a", items: [{ price: 5 }], tags: ["x"] },
    { _id: "b", items: { price: 7 }, tags: ["y"] },
    { _id: "c", items: [{ price: 1 }], tags: { x: 1 } },
  ];
  const keys = (sort: string) => sortKeys(parseFieldList(sort, { indexes: true }), ID);

  test("one Warning for each crossing path, whatever the number of Resources, in key order", () => {
    assert.deepEqual(sortArrayPathWarnings(docs, keys("tags.x,-items.price")).map((w) => [w.code, w.field]), [
      ["SORT_ARRAY_PATH", "tags.x"],
      ["SORT_ARRAY_PATH", "items.price"],
    ]);
  });

  test("a path listed twice gives one Warning", () => {
    assert.equal(sortArrayPathWarnings(docs, keys("items.price,-items.price")).length, 1);
  });

  test("none when no Resource crosses an array, or for indexed paths and paths that end at an array", () => {
    assert.deepEqual(sortArrayPathWarnings([docs[1] as Resource], keys("items.price")), []);
    assert.deepEqual(sortArrayPathWarnings(docs, keys("items[0].price,tags,name")), []);
    assert.deepEqual(sortArrayPathWarnings([], keys("items.price")), []);
  });

  test("an indexed path that crosses another array still warns", () => {
    const nested: Resource[] = [{ _id: "a", items: [{ parts: [{ w: 1 }] }] }];
    assert.deepEqual(sortArrayPathWarnings(nested, keys("items[0].parts.w")).map((w) => w.field), ["items[0].parts.w"]);
  });

  test("the field is the path as a field list item, with a message", () => {
    const warning = sortArrayPathWarning(["a,b", 0, "-c", "d"]);
    assert.equal(warning.field, '"a,b"[0]."-c".d');
    assert.equal(warning.code, "SORT_ARRAY_PATH");
    assert.ok(warning.message.length > 0);
  });
});

describe("compareResources (SORTING_FIELD_LIST, SORTING_NULLS)", () => {
  const people: Resource[] = [
    { _id: "1", name: "Bia", age: 30 },
    { _id: "2", name: "Ana", age: null },
    { _id: "3", name: "Caio", age: 25 },
    { _id: "4", name: "Ana" },
    { _id: "5", name: "Duda", age: 30 },
    { _id: "6", name: "Eva", age: "unknown" },
  ];
  const ids = (resources: Resource[]): unknown[] => resources.map((r) => r._id);
  const sorted = (sort: string | null, key: KeySpec = ID, input = people): unknown[] =>
    ids([...input].sort(compareResources(sortKeys(sort === null ? null : parseFieldList(sort), key))));

  test("SORTING_NULLS: null and missing first in ascending order", () => {
    assert.deepEqual(sorted("age"), ["2", "4", "3", "1", "5", "6"]);
  });

  test("SORTING_NULLS: null and missing last in descending order", () => {
    assert.deepEqual(sorted("-age"), ["6", "1", "5", "3", "2", "4"]);
  });

  test("SORTING_FIELD_LIST: each key in the order of the list", () => {
    assert.deepEqual(sorted("-age,name"), ["6", "1", "5", "3", "2", "4"]);
    assert.deepEqual(sorted("name,-age"), ["2", "4", "1", "3", "5", "6"]);
    assert.deepEqual(sorted("name,-_id"), ["4", "2", "1", "3", "5", "6"]);
  });

  test("SORTING_DEFAULT: by Resource ID", () => {
    assert.deepEqual(sorted(null, ID, [...people].reverse()), ["1", "2", "3", "4", "5", "6"]);
  });

  test("ID_COMP_KEY_FIELDS: composite keys sort by each key Field", () => {
    const orders: Resource[] = [
      { store: 2, number: 1 },
      { store: 1, number: 10 },
      { store: 1, number: 2 },
      { store: 10, number: 1 },
    ];
    const result = [...orders].sort(compareResources(sortKeys(null, COMPOSITE)));
    assert.deepEqual(result, [
      { store: 1, number: 2 },
      { store: 1, number: 10 },
      { store: 2, number: 1 },
      { store: 10, number: 1 },
    ]);
  });

  test("nested paths", () => {
    const docs: Resource[] = [
      { _id: "a", address: { city: "Rio" } },
      { _id: "b", address: { city: "Recife" } },
      { _id: "c" },
      { _id: "d", address: [{ city: "Aracaju" }] }, // through an array: MISSING (SORTING_ARRAY_PATH)
    ];
    assert.deepEqual(sorted("address.city", ID, docs), ["c", "d", "b", "a"]);
  });

  test("SORTING_ARRAY_PATH: indexed paths sort by the element, missing when there is none", () => {
    const docs: Resource[] = [
      { _id: "a", items: [{ price: 5 }, { price: 9 }] },
      { _id: "b", items: { price: 7 } },
      { _id: "c", items: [{ price: 1 }] },
    ];
    const by = (sort: string): unknown[] => ids([...docs].sort(compareResources(sortKeys(parseFieldList(sort, { indexes: true }), ID))));
    assert.deepEqual(by("items[0].price"), ["b", "c", "a"]); // the spec example: b has no element 0
    assert.deepEqual(by("-items[0].price"), ["a", "c", "b"]);
    assert.deepEqual(by("items[1].price"), ["b", "c", "a"]);
    assert.deepEqual(by("items.price"), ["a", "c", "b"]); // the spec example: a crosses the array, so it is missing
  });

  test("equal keys compare as 0", () => {
    const compare = compareResources(sortKeys(parseFieldList("age"), { kind: "composite", paths: [["age"]] }));
    assert.equal(compare({ age: 1 }, { age: 1n }), 0);
    assert.equal(compare({ age: null }, {}), 0);
  });
});

describe("SORTING_TYPES, SORTING_SAME_TYPE with the Server's ECSON codec (design 6.4)", () => {
  const codec = createCodec({ types: [references] });
  const core = createCodec({ typeSets: { references: false, error: false } });
  const a = new Rel({ collection: "users", id: "a" });
  const b = new Rel({ collection: "users", id: "b" });
  class Point {
    readonly x = 1;
  }

  test("SORTING_TYPES: a Rel sorts by its tag $rel among the other ECSON types", () => {
    const options = { codec };
    // Other types by tag, by code point: `$map` < `$rel` < `$set`; after `$duration`; before values outside the model.
    const ascending = [t("Duration", "PT1S"), new Map([["k", 1]]), a, new Set([1]), new Point()];
    for (let i = 0; i < ascending.length; i++) {
      for (let j = i + 1; j < ascending.length; j++) {
        assert.equal(compareSortValues(ascending[i], ascending[j], options), -1, `${i} < ${j}`);
        assert.equal(compareSortValues(ascending[j], ascending[i], options), 1, `${j} > ${i}`);
      }
    }
    // The same tag as an UnknownTag read without the extension: equal for sorting when the canonical text is equal.
    assert.equal(compareSortValues(a, new UnknownTag("$rel", { collection: "users", id: "a" }), options), 0);
  });

  test("SORTING_SAME_TYPE: Rels compare by their canonical ECSON serialization", () => {
    assert.equal(compareSortValues(a, b, { codec }), -1);
    assert.equal(compareSortValues(b, a, { codec }), 1);
    assert.equal(compareSortValues(a, new Rel({ id: "a", collection: "users" }), { codec }), 0);
    assert.equal(compareSortValues([a], [b], { codec }), -1); // inside arrays too
  });

  test("without the codec the default codec gives a Rel its tag; without References it is outside the model (D111)", () => {
    assert.equal(compareSortValues(a, new Set([1])), -1);
    assert.equal(compareSortValues(a, new Set([1]), { codec }), -1);
    // a codec without the References type set: a Rel is outside its ECSON model and sorts after every ECSON type
    assert.equal(compareSortValues(a, new Set([1]), { codec: core }), 1);
  });

  test("compareResources passes the codec to every key", () => {
    const docs: Resource[] = [
      { _id: "x", owner: b },
      { _id: "y", owner: new Set([1]) },
      { _id: "z", owner: a },
    ];
    const compare = compareResources(sortKeys(parseFieldList("owner"), ID), { codec });
    assert.deepEqual([...docs].sort(compare).map((r) => r._id), ["z", "x", "y"]);
    assert.deepEqual([...docs].sort(compareResources(sortKeys(parseFieldList("owner"), ID))).map((r) => r._id), ["z", "x", "y"]);
    assert.deepEqual([...docs].sort(compareResources(sortKeys(parseFieldList("owner"), ID), { codec: core })).map((r) => r._id), ["y", "z", "x"]);
  });
});

describe("numbers with Decimal128 host values (SORTING_TYPES, SORTING_SAME_TYPE; BSON type set)", () => {
  const codec = createCodec({ types: [bson] });
  const d = (text: string): Decimal128 => new Decimal128(text);
  const options = { codec };

  function ascending(values: readonly unknown[], opts: { codec?: typeof codec } = options): void {
    for (let i = 0; i < values.length; i++) {
      assert.equal(compareSortValues(values[i], values[i], opts), 0, `${i} equals itself`);
      for (let j = i + 1; j < values.length; j++) {
        assert.equal(compareSortValues(values[i], values[j], opts), -1, `${i} < ${j}`);
        assert.equal(compareSortValues(values[j], values[i], opts), 1, `${j} > ${i}`);
      }
    }
  }

  test("a Decimal128, numbers and bigints are ordered together by numeric value, not by canonical text", () => {
    ascending([1, 5, d("9"), 10n, d("10.5"), 11]);
    ascending([-Infinity, d("-2.5"), -2n, d("0.1"), 0.1, d("1E+3"), Infinity]);
    const docs: Resource[] = [5, d("10"), d("9"), 1].map((v, i) => ({ _id: String(i), v }));
    const sorted = [...docs].sort(compareResources([{ path: ["v"], direction: "asc" }], options)).map((r) => r.v);
    assert.deepEqual(sorted, [1, 5, d("9"), d("10")]);
    const desc = [...docs].sort(compareResources([{ path: ["v"], direction: "desc" }], options)).map((r) => r.v);
    assert.deepEqual(desc, [d("10"), d("9"), 5, 1]);
  });

  test("equal values of different numeric types are equal for sorting", () => {
    for (const [x, y] of [
      [d("1.0"), d("1.00")],
      [d("5"), 5],
      [d("5.0"), 5n],
      [d("-0"), 0],
      [d("1E+21"), 10n ** 21n],
    ] as const) {
      assert.equal(compareSortValues(x, y, options), 0, `${String(x)} = ${String(y)}`);
      assert.equal(compareSortValues(y, x, options), 0, `${String(y)} = ${String(x)}`);
    }
    // a Decimal128 and the UnknownTag read without the extension are the same number
    assert.equal(compareSortValues(d("2.50"), dec("2.5"), options), 0);
  });

  test("a double is compared with a Decimal128 by its exact binary value", () => {
    assert.equal(compareSortValues(0.1, d("0.1"), options), 1);
    assert.equal(compareSortValues(0.5, d("0.5"), options), 0);
  });

  test("NaN decimals come first and Infinity decimals last among numbers", () => {
    ascending([d("NaN"), -Infinity, -1, d("0"), 1, Infinity]);
    assert.equal(compareSortValues(d("NaN"), -Infinity, options), -1);
    assert.equal(compareSortValues(d("NaN"), d("-Infinity"), options), -1);
    assert.equal(compareSortValues(d("NaN"), d("NaN"), options), 0);
    assert.equal(compareSortValues(Number.NaN, d("NaN"), options), -1); // `$number` < `$numberDecimal` by canonical text
    assert.equal(compareSortValues(d("Infinity"), 1e300, options), 1);
    assert.equal(compareSortValues(d("Infinity"), 10n ** 400n, options), 1);
    assert.equal(compareSortValues(d("-Infinity"), -(10n ** 400n), options), -1);
    assert.equal(compareSortValues(d("Infinity"), Infinity, options), 0);
    assert.equal(compareSortValues(d("-Infinity"), -Infinity, options), 0);
  });

  test("a Decimal128 ranks as a number: after null and before strings", () => {
    assert.equal(compareSortValues(null, d("1"), options), -1);
    assert.equal(compareSortValues(d("1E+9"), "a", options), -1);
  });

  test("default codec (UnknownTag path): decimals of the same cases are ordered by value", () => {
    const none = {};
    ascending([dec("NaN"), 1, 5, dec("9"), 10n, dec("10.5"), dec("Infinity")], none);
    assert.equal(compareSortValues(dec("1.0"), dec("1.00")), 0);
    assert.equal(compareSortValues(dec("5"), 5), 0);
    assert.equal(compareSortValues(dec("NaN"), -Infinity), -1);
    assert.equal(compareSortValues(dec("Infinity"), 1e300), 1);
    const docs: Resource[] = [5, dec("10"), dec("9"), 1].map((v, i) => ({ _id: String(i), v }));
    const sorted = [...docs].sort(compareResources([{ path: ["v"], direction: "asc" }])).map((r) => r.v);
    assert.deepEqual(sorted, [1, 5, dec("9"), dec("10")]);
  });
});
