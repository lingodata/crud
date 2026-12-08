import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError, ID_KEY, sortKeys, type ExecCtx, type KeySpec, type PrimitiveResult, type Resource, type Warning } from "@crud-api/core";
import * as ecson from "@ecson/bson";
import { createCodec, Rel, type Codec } from "@ecson/core";
import { and, condition, createMatcher, elementCondition, nor, not, or, toModelJson, type Filter, type Operator, type Path } from "@unquery/core";
import { supportedOperators } from "@unquery/mongodb";
import type { MongoClient } from "mongodb";
import { translateFilter } from "../src/filter.ts";
import { createMongoProvider, type MongoProvider } from "../src/index.ts";
import { cleanup, connect, freshDatabase, skipReason } from "./support.ts";

const { test } = harness(import.meta.url);
const integration = skipReason === undefined ? test : test.skip;
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;

const codec: Codec = createCodec({ types: [ecson.bson] });
const TOP: KeySpec = Object.freeze({ kind: "composite", paths: [["store"], ["number"]] });

const c = (path: string, op: Operator, operand: unknown): Filter => condition(path.split(".") as Path, op, operand, codec);
const e = (path: string, op: Operator, operand: unknown): Filter => elementCondition(path === "" ? [] : (path.split(".") as Path), op, operand, codec);

function unsupported(code?: string): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof CrudError, String(error));
    assert.equal(error.code, "UNSUPPORTED", error.message);
    assert.equal(error.rule, "SEARCH_QUERY_UNQUERY");
    if (code !== undefined) assert.equal(error.data.unqueryCode, code, error.message);
    return true;
  };
}

/** A filter as text, for assertion messages. */
const label = (filter: Filter): string => {
  try {
    return JSON.stringify(toModelJson(filter, codec));
  } catch {
    return String(filter.type);
  }
};

const translate = (filter: Filter, hiddenId = false) => translateFilter(filter, codec, supportedOperators, { hiddenId }).match;
const guards = (filter: Filter, hiddenId = false) => translateFilter(filter, codec, supportedOperators, { hiddenId }).guards.map((guard) => guard.query);

// ---------------------------------------------------------------------------------------------------------------
// Without a server

test("filter: an operator outside `operators` fails first, UNSUPPORTED with the UnQuery code", () => {
  assert.throws(() => translateFilter(c("a", "ne", 1), codec, new Set<Operator>(["eq"])), unsupported("OPS_UNSUPPORTED_FAIL"));
  // Inside an elemMatch operand too, and before the operand's own errors.
  assert.throws(() => translateFilter(c("a", "elemMatch", e("", "gt", 1)), codec, new Set<Operator>(["elemMatch"])), unsupported("OPS_UNSUPPORTED_FAIL"));
  assert.throws(() => translateFilter({ type: "condition", path: ["a"], op: "gt", operand: {} }, codec, new Set<Operator>(["eq"])), unsupported("OPS_UNSUPPORTED_FAIL"));
  // An invalid operand is an invalid Search Query (INVALID_INPUT), not an unsupported one.
  assert.throws(
    () => translate({ type: "condition", path: ["a"], op: "gt", operand: {} }),
    (error: unknown) => error instanceof CrudError && error.code === "INVALID_INPUT" && error.data.unqueryCode === "ORDER_TYPES",
  );
});

test("filter: operands MongoDB would store or compare differently fail (D192, D193)", () => {
  const refused: [unknown, string][] = [
    [new ecson.Binary(new Uint8Array([1]), 0), "PROVIDER_EXACT_OR_FAIL"], // stored in its plain JSON form, matches a Uint8Array as binData 0
    [Buffer.from([1]), "PROVIDER_EXACT_OR_FAIL"],
    [new Uint8ClampedArray([1]), "PROVIDER_EXACT_OR_FAIL"],
    ["\uD800", "PROVIDER_EXACT_OR_FAIL"], // BSON would write U+FFFD
    [["ok", "\uDC00"], "PROVIDER_EXACT_OR_FAIL"],
    [/a/g, "PROVIDER_EXACT_OR_FAIL"],
    [new RegExp("a\u0000"), "PROVIDER_EXACT_OR_FAIL"],
    [2n ** 63n, "PROVIDER_EXACT_OR_FAIL"],
    [new Rel({ collection: "a.b", id: "u1" }), "OPS_CORE"], // stored as { $rel: { collection, id } }: two keys, compared by order (S15)
    [new Rel({ collection: "tags", ids: ["a"] }), "OPS_CORE"],
    [new Rel({ collection: "users", id: "u1", data: { n: 1 } }), "OPS_CORE"],
    [{ $x: 1 }, "OPS_CORE"], // stored escaped as $$x; never matched unescaped
    [{ a: { $x: 1 } }, "OPS_CORE"],
    [{ a: 1, b: 2 }, "OPS_CORE"],
  ];
  for (const [operand, code] of refused) {
    for (const op of ["eq", "ne", "in", "nin", "all"] as const) {
      const value = op === "in" || op === "nin" || op === "all" ? [operand] : operand;
      assert.throws(() => translate(c("a", op, value)), unsupported(code), `${op} ${String(operand)}`);
    }
  }
  assert.throws(() => translate(c("a", "elemMatch", e("b", "eq", "\uD800"))), unsupported("PROVIDER_EXACT_OR_FAIL"));
  assert.throws(() => translate(c("a", "like", "a\uD800%")), unsupported("PROVIDER_EXACT_OR_FAIL"));
  assert.throws(() => translate(c("a", "regex", "a\uD800")), unsupported("PROVIDER_EXACT_OR_FAIL"));
  assert.throws(() => translate(c("a", "regex", /a/y)), unsupported("REGEX_UNSUPPORTED_FAIL"));
  // Path segments BSON cannot name are refused by the core already.
  assert.throws(() => translate({ type: "condition", path: ["a\u0000b"], op: "eq", operand: 1 }), (error: unknown) => error instanceof CrudError);
  assert.throws(() => translate({ type: "condition", path: ["\uD800"], op: "eq", operand: 1 }), (error: unknown) => error instanceof CrudError);
});

test("filter: `in`, `nin` and `ne` with values MongoDB reads otherwise become equalities", () => {
  // In `$in` a regular expression is a pattern, and `{ $rel }` documents are refused; `$ne` refuses a regular expression.
  const inList = translate(c("a", "in", [1, /x/, new Rel("urn:a:1")]));
  assert.deepEqual(Object.keys(inList), ["$or"]);
  assert.equal(inList.$or.length, 3);
  assert.deepEqual(Object.keys(translate(c("a", "nin", [/x/]))), ["$nor"]);
  assert.deepEqual(Object.keys(translate(c("a", "ne", /x/))), ["$nor"]);
  // Decision: every reference, a DBRef too, becomes an equality (exact either way).
  assert.deepEqual(translate(c("a", "in", [new Rel({ collection: "u", id: "1" }), 2])).$or.length, 2);
  // The value form of elemMatch has no `$or`: fails rather than reading a pattern.
  assert.throws(() => translate(c("a", "elemMatch", e("", "in", [/x/]))), unsupported("ELEM_MATCH"));
  assert.throws(() => translate(c("a", "elemMatch", e("", "in", [new Rel("urn:a:1")]))), unsupported("ELEM_MATCH"));
});

test("filter: equality with null on a path of several segments fails (MongoDB skips arrays without documents)", () => {
  // `{ "a.b": null }` does not match `a: [1]`, `a: []` or `a: [null]`, where the model's NULL_EQ (with PATH_ARRAYS) does.
  for (const filter of [c("a.b", "eq", null), c("a.b", "ne", null), c("a.b", "in", [1, null]), c("a.b", "nin", [null]), not(c("a.b", "eq", null))]) {
    assert.throws(() => translate(filter), unsupported("PROVIDER_EXACT_OR_FAIL"), label(filter));
  }
  assert.throws(() => translate(c("a", "elemMatch", e("b.c", "eq", null))), unsupported("PROVIDER_EXACT_OR_FAIL"));
  // One segment is exact; so is `exists` on any path.
  for (const filter of [c("a", "eq", null), c("a", "in", [null]), c("a.b", "exists", false), c("a.b", "eq", 1)]) translate(filter);
});

test("filter: with a hidden `_id`, conditions on `_id` are the constant the evaluator gives a missing Field (D194)", () => {
  assert.deepEqual(translate(c("_id", "eq", "x"), true), { $nor: [{}] });
  assert.deepEqual(translate(c("_id.a", "exists", false), true), {});
  assert.deepEqual(translate(c("_id", "eq", null), true), {});
  assert.deepEqual(translate(not(c("_id", "ne", "x")), true), { $nor: [{}] });
  // Without a hidden `_id` it is an ordinary Field.
  assert.deepEqual(Object.keys(translate(c("_id", "eq", "x"))), ["_id"]);
  // An invalid operand on `_id` is still invalid.
  assert.throws(() => translate({ type: "condition", path: ["_id"], op: "gt", operand: {} }, true), (error: unknown) => error instanceof CrudError && error.code === "INVALID_INPUT");
});

test("filter: guards list where MongoDB would compare across numeric types or match stored regexps (D208)", () => {
  const NOT_NUMBER = ["long", "decimal"];
  assert.deepEqual(guards(c("n", "eq", 5)), [{ n: { $type: NOT_NUMBER } }]);
  assert.deepEqual(guards(c("n", "gt", 1.5)), [{ n: { $type: NOT_NUMBER } }]);
  assert.deepEqual(guards(c("n", "eq", 5n)), [{ n: { $type: ["int", "double", "decimal"] } }]);
  assert.deepEqual(guards(c("n", "lt", new ecson.Decimal128("5"))), [{ n: { $type: ["int", "long", "double"] } }]);
  // One per distinct guard; strings, dates, null and booleans need none.
  assert.deepEqual(guards(and([c("n", "eq", 1), c("n", "ne", 2), c("n", "in", [3, "x", null])])), [{ n: { $type: NOT_NUMBER } }]);
  assert.deepEqual(guards(and([c("s", "eq", "x"), c("t", "gt", new Date(0)), c("m", "eq", null), c("o.a", "exists", true), c("arr", "size", 2)])), []);
  // Numbers inside operands: members by dotted path, elements one or two array levels down; DBRef ids at `$id`.
  assert.deepEqual(guards(c("o", "eq", { a: 1 })), [{ "o.a": { $type: NOT_NUMBER } }]);
  assert.deepEqual(guards(c("a", "eq", [1])), [{ $or: [{ a: { $elemMatch: { $type: NOT_NUMBER } } }, { a: { $elemMatch: { $elemMatch: { $type: NOT_NUMBER } } } }] }]);
  assert.deepEqual(guards(c("r", "eq", new Rel({ collection: "users", id: 5 }))), [{ "r.$id": { $type: NOT_NUMBER } }]);
  assert.deepEqual(guards(c("r", "in", [new Rel({ collection: "users", id: 5n })])), [{ "r.$id": { $type: ["int", "double", "decimal"] } }]);
  assert.deepEqual(guards(c("r", "eq", new Rel({ collection: "users", id: "u1" }))), []);
  // A Timestamp (a Long subclass in js-bson) is no number for MongoDB: no guard.
  assert.deepEqual(guards(c("x", "eq", new ecson.Timestamp({ t: 1, i: 2 }))), []);
  // A DBRef id inside an array operand has no guard MongoDB can read: refused.
  assert.throws(() => guards(c("r", "eq", [new Rel({ collection: "users", id: 5 })])), unsupported("PROVIDER_EXACT_OR_FAIL"));
  // elemMatch: the value form one step into the array, the document form under `$elemMatch`.
  assert.deepEqual(guards(c("a", "elemMatch", e("", "gt", 1))), [{ $or: [{ a: { $elemMatch: { $type: NOT_NUMBER } } }, { a: { $elemMatch: { $elemMatch: { $type: NOT_NUMBER } } } }] }]);
  assert.deepEqual(guards(c("a", "elemMatch", e("b.c", "eq", 1))), [{ a: { $elemMatch: { "b.c": { $type: NOT_NUMBER } } } }]);
  // like and regex: stored regular expressions.
  assert.deepEqual(guards(or([c("s", "like", "a%"), c("s", "regex", /a/)])), [{ s: { $type: ["regex"] } }]);
  assert.deepEqual(guards(c("a", "elemMatch", e("", "like", "a%"))), [{ $or: [{ a: { $elemMatch: { $type: ["regex"] } } }, { a: { $elemMatch: { $elemMatch: { $type: ["regex"] } } } }] }]);
  // A folded `_id` condition (hidden `_id`) is a constant: no guard.
  assert.deepEqual(guards(and([c("_id.n", "eq", 5), c("_id", "like", "%")]), true), []);
});

// ---------------------------------------------------------------------------------------------------------------
// Against MongoDB: the provider's result set equals the evaluator's (`createMatcher`, the oracle) over the Resources as
// read back (so a downgraded value is compared in its stored form, as `@crud-api/memory` compares its stored copies).

interface Ctx extends ExecCtx {
  readonly warnings: Warning[];
}

function ctxOf(): Ctx {
  const warnings: Warning[] = [];
  return { warnings, warn: (warning) => void warnings.push(warning), codec };
}

type Found = Extract<PrimitiveResult, { kind: "find" }>;

async function find(provider: MongoProvider, collection: string, key: KeySpec, filter: Filter | null): Promise<Resource[]> {
  const ctx = ctxOf();
  const request = { kind: "find", collection, key, filter, sort: sortKeys(null, key), projection: null, page: { kind: "offset", offset: 0, limit: null }, count: false } as const;
  const result = (await provider.execute(provider.prepare(request, ctx), ctx)) as Found;
  return result.resources;
}

/** Each filter: the Resource IDs the provider returns equal the ones `createMatcher` accepts over the stored Resources. */
async function assertOracle(provider: MongoProvider, collection: string, filters: readonly Filter[], key: KeySpec = ID_KEY, idOf = (r: Resource): unknown => r._id): Promise<void> {
  const stored = await find(provider, collection, key, null);
  const differences: string[] = [];
  for (const filter of filters) {
    const matcher = createMatcher(filter, { ecson: codec });
    const expected = stored.filter((resource) => matcher(resource)).map(idOf);
    const actual = (await find(provider, collection, key, filter)).map(idOf);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) differences.push(`${label(filter)}: ${JSON.stringify(actual)}, evaluator ${JSON.stringify(expected)}`);
  }
  assert.deepEqual(differences, []);
}

async function fresh(): Promise<{ client: MongoClient; provider: MongoProvider }> {
  const client = await connect();
  const provider = await createMongoProvider({ client, database: freshDatabase(client) });
  return { client, provider };
}

async function insert(provider: MongoProvider, collection: string, resources: Resource[], key: KeySpec = ID_KEY): Promise<void> {
  const ctx = ctxOf();
  await provider.execute(provider.prepare({ kind: "insert", collection, key, resources }, ctx), ctx);
}

const u1 = new Rel({ collection: "users", id: "u1" });
const u2 = new Rel({ collection: "users", id: "u2" });
const isbn1 = new Rel("urn:isbn:1");
const isbn2 = new Rel("urn:isbn:2");
const oid = new ecson.ObjectId("507f1f77bcf86cd799439011");

// One ECSON numeric type per Field (S14): `n` numbers, `b` bigints, `d` decimals; `m` mixes the other types.
const FIXTURES: Resource[] = [
  { _id: "a", n: 1, b: 5n, d: new ecson.Decimal128("1.5"), s: "abc", t: new Date(0), bool: true, arr: [1, 2, 3], o: { a: 1 }, r: u1, m: "x", bytes: new Uint8Array([1, 2]), id: oid, re: /abc/ },
  { _id: "b", n: 2.5, b: 2n ** 40n, d: new ecson.Decimal128("10"), s: "ABC", t: new Date(1000), bool: false, arr: [], o: { a: 2, b: [1, 2] }, r: isbn1, m: 1, bytes: new Uint8Array([]), re: /abc/i },
  { _id: "c", n: -0, b: -1n, d: new ecson.Decimal128("NaN"), s: "a_c", t: [new Date(0), new Date(2000)], arr: [[1, 2], 3], o: [{ a: 1 }, { a: 3, b: "x" }], r: u2, m: null },
  { _id: "d", n: Number.NaN, s: "a%c", arr: [null], o: { a: { b: "x" } }, r: [u1, isbn2], m: new Date(0), bytes: new Uint8Array([1]) },
  { _id: "e", n: Number.POSITIVE_INFINITY, s: "�", arr: ["x", 1], o: null, r: new Rel({ collection: "a.b", id: "u1" }), m: [1, "x"] },
  { _id: "f", n: [1, 10], s: ["abc", "zzz"], arr: [{ a: 1 }, { a: [2, 3] }], o: { a: [1, { b: "x" }] }, r: null, m: { a: 1 } },
  { _id: "g", n: null, s: "😀", m: true, arr: [[null]] },
  { _id: "h", n: 2 ** 31, s: "é", m: "y", o: { a: null } },
  { _id: "i" },
  { _id: "j", n: 0, s: "line\nbreak", m: [], r: new Rel({ collection: "users", id: 7 }) },
  { _id: "k", x: new ecson.Timestamp({ t: 1, i: 2 }), m: new ecson.Timestamp({ t: 1, i: 2 }), arr: [{ a: 1, b: 2 }, 7], s: ["x", "abc"] },
  { _id: "l", x: [new ecson.MinKey(), new ecson.MaxKey()], arr: [{ a: [[1]] }], o: { a: [{ b: ["x"] }] } },
  { _id: "m", x: new ecson.Binary(new Uint8Array([1]), 5), arr: [{ a: 2 }, { b: 1 }], bytes: [new Uint8Array([1, 2]), new Uint8Array([3])] },
];

const CORE: Filter[] = [
  // eq, ne, null and missing (NULL_EQ, NULL_NE)
  c("n", "eq", 1),
  c("n", "eq", 2.5),
  c("n", "eq", 0),
  c("n", "eq", -0),
  c("n", "eq", Number.NaN),
  c("n", "eq", Number.POSITIVE_INFINITY),
  c("n", "eq", 2 ** 31),
  c("n", "eq", 10),
  c("n", "eq", [1, 10]),
  c("n", "eq", null),
  c("n", "ne", 1),
  c("n", "ne", null),
  c("n", "eq", undefined),
  c("n", "ne", undefined),
  c("s", "eq", "abc"),
  c("s", "eq", "�"),
  c("s", "eq", "😀"),
  c("s", "ne", "abc"),
  c("b", "eq", 5n),
  c("d", "eq", new ecson.Decimal128("1.50")),
  c("d", "eq", new ecson.Decimal128("NaN")),
  c("t", "eq", new Date(0)),
  c("bool", "eq", true),
  c("bool", "ne", true),
  c("bytes", "eq", new Uint8Array([1, 2])),
  c("bytes", "eq", new Uint8Array([])),
  c("id", "eq", oid),
  c("re", "eq", /abc/),
  c("re", "ne", /abc/),
  c("m", "eq", "x"),
  c("m", "eq", 1),
  c("m", "eq", null),
  c("m", "eq", new Date(0)),
  c("m", "eq", true),
  c("m", "eq", { a: 1 }),
  c("m", "eq", [1, "x"]),
  c("m", "eq", []),
  c("m", "ne", "x"),
  // arrays (PATH_ARRAYS, PATH_ARRAY_VALUE)
  c("arr", "eq", []),
  c("arr", "eq", [1, 2, 3]),
  c("arr", "eq", [1, 2]),
  c("arr", "eq", 3),
  c("arr", "eq", null),
  c("arr", "eq", [null]),
  c("arr.a", "eq", 1),
  c("arr.a", "eq", 2),
  c("o.a", "eq", 1),
  c("o.a", "eq", 3),
  c("o.b", "eq", "x"),
  c("o.b", "eq", 2),
  c("o.a.b", "eq", "x"),
  c("o", "eq", { a: 1 }),
  c("o", "eq", null),
  c("arr.a", "ne", 1),
  c("arr.a", "nin", [1, 2]),
  c("arr.a", "exists", false),
  c("arr.a", "gt", 1),
  c("arr.a", "eq", [1]),
  c("arr.a", "eq", [[1]]),
  c("o.a.b", "eq", ["x"]),
  c("o.a.b", "ne", "x"),
  c("arr", "eq", [{ a: 1 }]),
  c("arr", "in", [[1, 2], 3]),
  c("x", "eq", new ecson.Timestamp({ t: 1, i: 2 })),
  c("m", "eq", new ecson.Timestamp({ t: 1, i: 2 })), // `m` holds numbers too: no numeric guard, runs
  c("m", "ne", new ecson.Timestamp({ t: 1, i: 2 })),
  c("x", "eq", new ecson.MinKey()),
  c("x", "in", [new ecson.MaxKey(), new ecson.Binary(new Uint8Array([1]), 5)]),
  c("x", "ne", new ecson.MinKey()),
  c("bytes", "in", [new Uint8Array([3]), new Uint8Array([])]),
  c("bytes", "ne", new Uint8Array([1, 2])),
  // in, nin
  c("n", "in", [1, 2.5]),
  c("n", "in", [null, 10]),
  c("n", "in", [undefined, 1]),
  c("n", "nin", [1, null]),
  c("m", "in", ["x", true, null, new Date(0)]),
  c("m", "nin", [1, "x"]),
  c("s", "in", [/abc/, "zzz"]),
  c("re", "in", [/abc/i, "abc"]),
  c("re", "nin", [/abc/]),
  // ranges (ORDER_TYPES, ORDER_STRINGS: code points)
  c("n", "gt", 1),
  c("n", "gte", 1),
  c("n", "lt", 1),
  c("n", "lte", 0),
  c("n", "gt", Number.NEGATIVE_INFINITY),
  c("n", "lt", Number.POSITIVE_INFINITY),
  c("s", "gt", "a"),
  c("s", "gte", "abc"),
  c("s", "lt", "é"),
  c("s", "gt", "�"),
  c("m", "gt", "a"),
  c("m", "lte", new Date(0)),
  c("b", "gt", 5n),
  c("b", "lt", 2n ** 40n),
  c("d", "gte", new ecson.Decimal128("2")),
  c("d", "lt", new ecson.Decimal128("2")),
  c("t", "gt", new Date(500)),
  c("t", "lte", new Date(1000)),
  c("o.a", "gt", 1),
  // exists (NULL_EXISTS)
  c("n", "exists", true),
  c("n", "exists", false),
  c("o.a", "exists", true),
  c("o.a", "exists", false),
  c("o.b", "exists", false),
  c("arr.a", "exists", true),
  // like (LIKE_ESCAPE, code points, whole string)
  c("s", "like", "a_c"),
  c("s", "like", "a\\_c"),
  c("s", "like", "a\\%c"),
  c("s", "like", "%c"),
  c("s", "like", "_"),
  c("s", "like", "%"),
  c("s", "like", "abc"),
  c("s", "like", "line%"),
  c("s", "like", "%\n%"),
  c("m", "like", "%"),
  c("arr.a", "like", "%"),
  c("o.a.b", "like", "_"),
];

const MORE: Filter[] = [
  // regex (REGEX_PROVIDER_PASSTHROUGH: patterns that read the same in PCRE2 and ECMAScript)
  c("s", "regex", "^a"),
  c("s", "regex", /^a/i),
  c("s", "regex", /b/),
  c("s", "regex", /^line.break$/s),
  c("s", "regex", /^break/m),
  c("m", "regex", /./),
  // all, size, elemMatch (Array set)
  c("arr", "all", [1, 2]),
  c("arr", "all", [3]),
  c("arr", "all", [[1, 2]]),
  c("arr", "all", [null]),
  c("n", "all", [10]),
  c("arr", "size", 0),
  c("arr", "size", 3),
  c("arr", "size", 2),
  c("n", "elemMatch", e("", "gt", 5)),
  c("arr", "elemMatch", e("", "eq", 3)),
  c("arr", "elemMatch", and([e("", "gte", 1), e("", "lt", 3)])),
  c("arr", "elemMatch", e("", "eq", [1, 2])),
  c("o", "elemMatch", e("a", "eq", 3)),
  c("arr", "elemMatch", e("a", "eq", 1)),
  c("arr", "elemMatch", e("a", "eq", 2)),
  c("t", "elemMatch", e("", "gt", new Date(1000))),
  // references: the DBRef form, the { $rel } form, inside arrays
  c("r", "eq", u1),
  c("r", "eq", isbn1),
  c("r", "eq", isbn2),
  c("r", "eq", new Rel({ collection: "users", id: 7 })),
  c("r", "eq", null),
  c("r", "ne", isbn1),
  c("r", "ne", u1),
  c("r", "in", [u2, isbn2]),
  c("r", "in", [u1, null]),
  c("r", "nin", [u1]),
  c("r", "nin", [isbn1, u2]),
  c("r", "all", [u1, isbn2]),
  c("r", "eq", [u1, isbn2]),
  c("r", "exists", true),
  // logical forms
  and([c("n", "eq", 1), c("s", "eq", "abc")]),
  or([c("n", "eq", 1), c("s", "eq", "ABC")]),
  nor([c("n", "eq", 1), c("s", "eq", "ABC")]),
  not(c("n", "eq", 1)),
  not(c("n", "gt", 1)),
  not(c("o.a", "exists", true)),
  and([]),
  or([]),
  nor([]),
  not(and([])),
  not(or([])),
  or([and([c("m", "eq", null), c("n", "exists", true)]), not(c("arr", "size", 0))]),
];

integration(`filter: each operator and logical form returns the evaluator's result set${suffix}`, async () => {
  const { client, provider } = await fresh();
  try {
    await insert(provider, "f", FIXTURES);
    assert.equal((await find(provider, "f", ID_KEY, null)).length, FIXTURES.length);
    await assertOracle(provider, "f", [...CORE, ...MORE]);
  } finally {
    await cleanup(client);
  }
});

integration(`filter: a top-level composite key never matches the hidden _id, as the evaluator (D194)${suffix}`, async () => {
  const { client, provider } = await fresh();
  try {
    await insert(provider, "top", [{ store: "s1", number: 1, _x: 1 }, { store: "s2", number: 2 }], TOP);
    // The stored `_id` is the canonical ID text, e.g. "s1,1": no filter on `_id` sees it.
    const filters = [
      c("_id", "eq", null),
      c("_id", "exists", false),
      c("_id", "exists", true),
      c("_id", "ne", null),
      c("_id", "regex", "."),
      c("_id", "like", "%"),
      c("_id", "gt", ""),
      c("_id", "in", [null]),
      c("_id", "nin", [null]),
      c("_id", "ne", "x"),
      c("_id", "nin", ["x"]),
      c("_id", "in", ["x"]),
      c("_id.store", "eq", "s1"),
      c("_id.store", "eq", null),
      c("_id", "size", 0),
      c("_id", "elemMatch", e("", "eq", 1)),
      not(c("_id", "eq", null)),
      and([c("store", "eq", "s1"), c("_id", "exists", false)]),
      or([c("store", "eq", "s2"), c("_id", "exists", true)]),
      c("store", "eq", "s1"),
    ];
    await assertOracle(provider, "top", filters, TOP, (r) => `${String(r.store)},${String(r.number)}`);
  } finally {
    await cleanup(client);
  }
});

integration(`filter: values downgraded by nativeTypes are compared in their stored form${suffix}`, async () => {
  const client = await connect();
  const provider = await createMongoProvider({ client, database: freshDatabase(client), nativeTypes: ["$number", "$bigint", "$rel"] });
  try {
    await insert(provider, "g", [
      { _id: "a", t: new Date(0), r: u1, x: /a/g },
      { _id: "b", t: "1970-01-01T00:00:00.000Z" },
    ]);
    const stored = await find(provider, "g", ID_KEY, null);
    assert.equal(typeof stored.find((r) => r._id === "a")?.t, "string"); // REPR_DOWNGRADE: read back in its plain JSON form
    await assertOracle(provider, "g", [c("t", "eq", new Date(0)), c("t", "eq", "1970-01-01T00:00:00.000Z"), c("r", "eq", u1), c("t", "exists", true)]);
  } finally {
    await cleanup(client);
  }
});

integration(`filter: Fields mixing numeric types or holding regexps fail UNSUPPORTED before reading (D208)${suffix}`, async () => {
  const { client, provider } = await fresh();
  try {
    await insert(provider, "mixed", [
      { _id: "number", v: 5 },
      { _id: "bigint", v: 5n },
      { _id: "decimal", v: new ecson.Decimal128("5.0") },
      { _id: "string", w: "abc" },
      { _id: "regexp", w: /abc/ },
      { _id: "likeRegexp", w: new RegExp("\\Aabc\\z", "s") },
      { _id: "rel5", r: new Rel({ collection: "users", id: 5 }) },
      { _id: "rel5n", r: new Rel({ collection: "users", id: 5n }) },
      { _id: "nested", a: [[5n]], o: [{ x: 1 }, { x: [2n] }] },
      { _id: "flat", a: [1], o: { x: 3 } },
    ]);
    const refused = [
      c("v", "eq", 5),
      c("v", "gt", 4),
      c("v", "eq", 5n),
      c("v", "eq", new ecson.Decimal128("5")),
      c("v", "ne", 5), // the guard looks at every document, not only matched ones
      c("v", "nin", [5n]),
      not(c("v", "lt", 0)),
      c("w", "regex", /abc/),
      c("w", "like", "abc"),
      c("r", "eq", new Rel({ collection: "users", id: 5 })),
      c("a", "eq", [5]),
      c("a", "elemMatch", e("", "eq", 5)),
      c("o", "elemMatch", e("x", "eq", 2)),
      c("o.x", "eq", 1),
    ];
    // Several guards, one query; on a hit the error names the Field whose guard matched.
    await assert.rejects(find(provider, "mixed", ID_KEY, and([c("s", "eq", 1), c("v", "eq", 5)])), (error: unknown) => error instanceof CrudError && error.data.field === "v");
    for (const filter of refused) {
      await assert.rejects(find(provider, "mixed", ID_KEY, filter), (error: unknown) => {
        assert.ok(error instanceof CrudError, String(error));
        assert.equal(error.code, "UNSUPPORTED");
        assert.equal(error.rule, "SEARCH_QUERY_UNQUERY");
        assert.equal(error.data.unqueryCode, "PROVIDER_EXACT_OR_FAIL");
        assert.equal(typeof error.data.field, "string");
        return true;
      }, label(filter));
    }
    // The same kinds of filters on Fields of one type run, and equal the evaluator.
    await insert(provider, "single", [
      { _id: "a", v: 5, b: 5n, d: new ecson.Decimal128("5"), w: "abc", r: new Rel({ collection: "users", id: 5 }), a: [[5]] },
      { _id: "b", v: 4.5, b: 6n, d: new ecson.Decimal128("4.5"), w: "xabc", r: new Rel({ collection: "users", id: 6 }), a: [5] },
      { _id: "c" },
    ]);
    await assertOracle(provider, "single", [
      c("v", "eq", 5),
      c("v", "gt", 4),
      c("v", "ne", 5),
      c("b", "eq", 5n),
      c("b", "nin", [5n]),
      c("d", "eq", new ecson.Decimal128("5.00")),
      c("w", "regex", /abc/),
      c("w", "like", "abc"),
      c("r", "eq", new Rel({ collection: "users", id: 5 })),
      c("a", "eq", [5]),
      c("a", "elemMatch", e("", "eq", 5)),
    ]);
  } finally {
    await cleanup(client);
  }
});
