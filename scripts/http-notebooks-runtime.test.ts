import { createRequire } from "node:module";
import { assert, harness } from "../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

// The runtime is CommonJS (httpyac's script sandbox cannot import ES modules), so it is loaded with `require`.
const runtime = createRequire(import.meta.url)("../conformance/http/crud-conformance.cjs");
const { defaultPrefix, parseList, parseDictionary, decodeSpecs, decodeLinks, decodeAcceptQuery, matchesJson, warningsMatch, restore, variablesOf, swapIds, swapUrl, restoreBodyIds, restorePathIds } = runtime;

const ID = "0190a5f2-9a00-7c00-8000-00000000abcd";
const INSTANT = "2025-12-01T00:00:00.000Z";
const match = (kind: string, rest: Record<string, unknown> = {}) => ({ type: "match", kind, ...rest });

describe("http-notebooks runtime Structured Fields", () => {
  test("parseList reads Strings with parameters", () => {
    assert.deepEqual(parseList('"WARN_A";message="m";field="a", "WARN_B";message="n"'), [
      ["WARN_A", new Map([["message", "m"], ["field", "a"]])],
      ["WARN_B", new Map([["message", "n"]])],
    ]);
  });

  test("parseList reads Tokens, numbers, booleans and inner lists", () => {
    assert.deepEqual(parseList("application/json;q=0.5, ?1, 42"), [
      [{ token: "application/json" }, new Map([["q", 0.5]])],
      [true, new Map()],
      [42, new Map()],
    ]);
    assert.deepEqual(parseList("(a b);p, c"), [
      [[[{ token: "a" }, new Map()], [{ token: "b" }, new Map()]], new Map([["p", true]])],
      [{ token: "c" }, new Map()],
    ]);
  });

  test("parseList of an empty text is empty and a trailing comma fails", () => {
    assert.deepEqual(parseList("  "), []);
    assert.throws(() => parseList('"a",'), /trailing comma/);
    assert.throws(() => parseList('"a", '), /trailing comma/);
    assert.throws(() => parseList('"a" "b"'), /expected ","/);
    assert.throws(() => parseList('"open'), /unterminated string/);
  });

  test("parseDictionary reads members, bare keys and parameters", () => {
    assert.deepEqual(parseDictionary('a=1, b;x, c="s";y=?0'), new Map<string, unknown>([
      ["a", [1, new Map()]],
      ["b", [true, new Map([["x", true]])]],
      ["c", ["s", new Map([["y", false]])]],
    ]));
    assert.throws(() => parseDictionary("a=1,"), /trailing comma/);
  });

  test("decodeSpecs", () => {
    assert.deepEqual(decodeSpecs('base="0.2.0", async="0.1.0"'), { base: "0.2.0", async: "0.1.0" });
    assert.throws(() => decodeSpecs("base=0.2"), /not a String/);
  });

  test("decodeLinks keeps the first link of each relation type", () => {
    assert.deepEqual(decodeLinks('<http://x/a?p=2>; rel="next", <http://x/a>; rel="first prev", <http://x/b>; rel=next'), {
      next: "http://x/a?p=2",
      first: "http://x/a",
      prev: "http://x/a",
    });
    assert.deepEqual(decodeLinks("<http://x/a>"), {});
  });

  test("decodeAcceptQuery", () => {
    assert.deepEqual(decodeAcceptQuery('application/json, "application/ecson+json"'), ["application/json", "application/ecson+json"]);
  });
});

describe("http-notebooks runtime matchesJson", () => {
  test("plain values and structures compare exactly", () => {
    assert.equal(matchesJson({ a: 1, b: ["x", null] }, { a: 1, b: ["x", null] }), true);
    assert.equal(matchesJson({ a: 1, b: 2 }, { a: 1 }), false, "extra member");
    assert.equal(matchesJson({ a: 1 }, { a: 1, b: 2 }), false, "missing member");
    assert.equal(matchesJson([1, 2], [1, 2, 3]), false, "length");
    assert.equal(matchesJson({ a: 1 }, { a: "1" }), false, "type");
    assert.equal(matchesJson(null, {}), false);
  });

  test("any, uuidv7, uuid-base64url and crc32-base64url", () => {
    assert.equal(matchesJson({ a: 1 }, match("any")), true);
    assert.equal(matchesJson(undefined, match("any")), false);
    assert.equal(matchesJson(ID, match("uuidv7")), true);
    assert.equal(matchesJson("0190a5f2-9a00-4c00-8000-00000000abcd", match("uuidv7")), false, "version 4");
    assert.equal(matchesJson(Buffer.from(ID.replaceAll("-", ""), "hex").toString("base64url"), match("uuid-base64url")), true);
    assert.equal(matchesJson(ID, match("uuid-base64url")), false);
    assert.equal(matchesJson(Buffer.from([1, 2, 3, 4]).toString("base64url"), match("crc32-base64url")), true);
    assert.equal(matchesJson("AQID", match("crc32-base64url")), false);
  });

  test("instant and http-date check the form and remember the first value under bind", () => {
    const bindings = new Map();
    assert.equal(matchesJson(INSTANT, match("instant", { bind: `instant:${INSTANT}` }), bindings), true);
    assert.equal(matchesJson("2025-12-01T00:00:09.000Z", match("instant", { bind: `instant:${INSTANT}` }), bindings), true);
    assert.deepEqual([...bindings], [[`instant:${INSTANT}`, INSTANT]], "the first one stays");
    assert.equal(matchesJson("2025-12-01", match("instant")), false);
    assert.equal(matchesJson(5, match("instant")), false);
    assert.equal(matchesJson("Mon, 01 Dec 2025 00:00:00 GMT", match("http-date")), true);
    assert.equal(matchesJson(INSTANT, match("http-date")), false);
    assert.equal(matchesJson("Mon, 01 Dec 2025 00:00:00 GMT", match("instant")), false);
  });

  test("bind takes the first value and then requires equality", () => {
    const bindings = new Map();
    const expected = { a: match("bind", { name: "id1" }), b: match("bind", { name: "id1" }) };
    assert.equal(matchesJson({ a: ID, b: ID }, expected, bindings), true);
    assert.equal(bindings.get("id1"), ID);
    assert.equal(matchesJson({ a: ID, b: "other" }, expected, bindings), false);
    assert.equal(matchesJson({ a: "other", b: "other" }, expected, new Map()), true, "a new map binds again");
    assert.equal(matchesJson({ a: "other", b: "other" }, expected, bindings), false, "id1 is already the first value");
    assert.equal(matchesJson(7, match("bind", { name: "n" }), new Map()), false, "only strings");
  });

  test("absentReadsAsNull takes a top-level null the expectation lacks as absent, in Resources only (D231, as D248)", () => {
    const options = { absentReadsAsNull: true };
    // A PostgreSQL row has every column of its table: `total` reads null where the vector's Resource has no total.
    assert.equal(matchesJson({ _id: "a", total: null }, { _id: "a" }), false, "off by default");
    assert.equal(matchesJson({ _id: "a", total: null }, { _id: "a" }, undefined, options), true);
    assert.equal(matchesJson([{ _id: "a", total: null }, { _id: "b", total: 1 }], [{ _id: "a" }, { _id: "b", total: 1 }], undefined, options), true, "elements of a body");
    assert.equal(matchesJson({ _id: "a", total: 0 }, { _id: "a" }, undefined, options), false, "only null");
    assert.equal(matchesJson({ _id: "a" }, { _id: "a", total: null }, undefined, options), false, "an expected null is still required");
    assert.equal(matchesJson({ _id: "a", doc: { x: null } }, { _id: "a", doc: {} }, undefined, options), false, "members inside a Field compare as always");
    assert.equal(matchesJson({ _id: "a", total: null }, { _id: "a" }, undefined, options, false), false, "not a Resource (Problem Details members)");
  });

  test("template holds bound values between the literal parts", () => {
    const expected = match("template", { parts: ["http://crud.test/@operations/", { bind: "op1" }] });
    const bindings = new Map();
    assert.equal(matchesJson(`http://crud.test/@operations/${ID}`, expected, bindings), true);
    assert.equal(bindings.get("op1"), ID);
    assert.equal(matchesJson(`http://crud.test/@operations/${ID}`, expected, bindings), true);
    assert.equal(matchesJson("http://crud.test/@operations/0190a5f2-9a00-7c00-8000-00000000abce", expected, bindings), false, "another value");
    assert.equal(matchesJson(`http://crud.test/@operations/${ID}/more`, expected, new Map()), false, "a slash ends the value");
    assert.equal(matchesJson(`http://other.test/@operations/${ID}`, expected, new Map()), false);
    assert.equal(matchesJson(1, expected, new Map()), false);
  });

  test("an unknown matcher kind throws", () => {
    assert.throws(() => matchesJson("x", match("nope")), /unknown matcher kind nope/);
  });

  test("ignoreMeta ignores an unlisted _meta member only", () => {
    const actual = { _id: "a", _meta: { version: 1 } };
    assert.equal(matchesJson(actual, { _id: "a" }), false);
    assert.equal(matchesJson(actual, { _id: "a" }, undefined, { ignoreMeta: true }), true);
    assert.equal(matchesJson(actual, { _id: "a", _meta: { version: 1 } }, undefined, { ignoreMeta: true }), true, "listed");
    assert.equal(matchesJson(actual, { _id: "a", _meta: { version: 2 } }, undefined, { ignoreMeta: true }), false, "listed and different");
    assert.equal(matchesJson({ ...actual, extra: 1 }, { _id: "a" }, undefined, { ignoreMeta: true }), false, "another extra member");
    assert.equal(matchesJson([actual], [{ _id: "a" }], undefined, { ignoreMeta: true }), true, "inside lists");
  });

  test("with metaIds, ignoreMeta ignores the _meta of those Resources only (META_PROTOCOL_MIRROR stays strict)", () => {
    const options = { ignoreMeta: true, metaIds: new Set(["b"]) };
    assert.equal(matchesJson({ _id: "a", name: "Ana", _meta: { version: 1 } }, { _id: "a", name: "Ana" }, undefined, options), false);
    assert.equal(matchesJson({ _id: "b", _meta: { version: 1 } }, { _id: "b" }, undefined, options), true);
  });

  test("a bind or template part with format uuidv7 also checks the form of an Operation ID (ASYNC_OPERATION_ID)", () => {
    assert.equal(matchesJson("42", match("bind", { name: "op1", format: "uuidv7" }), new Map()), false);
    assert.equal(matchesJson(ID, match("bind", { name: "op1", format: "uuidv7" }), new Map()), true);
    const template = match("template", { parts: ["http://crud.test/@operations/", { bind: "op1", format: "uuidv7" }] });
    assert.equal(matchesJson("http://crud.test/@operations/42", template, new Map()), false);
    assert.equal(matchesJson(`http://crud.test/@operations/${ID}`, template, new Map()), true);
  });
});

describe("http-notebooks runtime warnings, restore and variables", () => {
  test("warningsMatch compares multisets and ignores the message", () => {
    const actual = [
      { code: "WARN_A", message: "first", field: "x" },
      { code: "WARN_B", message: "second" },
    ];
    assert.equal(warningsMatch(actual, [{ code: "WARN_B", message: "other" }, { code: "WARN_A", field: "x" }], new Map()), true);
    assert.equal(warningsMatch(actual, [{ code: "WARN_A", field: "y" }, { code: "WARN_B" }], new Map()), false, "member differs");
    assert.equal(warningsMatch(actual, [{ code: "WARN_A" }], new Map()), false, "count differs");
    assert.equal(warningsMatch(actual, [{ code: "WARN_A" }, { code: "WARN_A" }], new Map()), false, "multiplicity");
    assert.equal(warningsMatch([], [], new Map()), true);
  });

  test("warningsMatch binds values across warnings", () => {
    const actual = [{ code: "A", field: ID }, { code: "B", field: ID }];
    const bound = (name: string) => match("bind", { name });
    assert.equal(warningsMatch(actual, [{ code: "A", field: bound("id1") }, { code: "B", field: bound("id1") }], new Map()), true);
    assert.equal(warningsMatch([{ code: "A", field: ID }, { code: "B", field: "x" }], [{ code: "A", field: bound("id1") }, { code: "B", field: bound("id1") }], new Map()), false);
  });

  test("restore puts the vectors' origin and Collection names back", () => {
    const run = { baseUrl: "http://127.0.0.1:1234", prefix: "ctX" };
    const current = { prefix: "ctX1_", names: { orders: "ctX1_orders" } };
    assert.equal(restore(run, current, '{"self":"http://127.0.0.1:1234/ctX1_orders/a"}'), '{"self":"http://crud.test/orders/a"}');
    assert.equal(restore(run, current, "no change"), "no change");
  });

  test("restore renames the shared Collection of the collection variable in paths and $rel collections only", () => {
    const run = { baseUrl: "http://127.0.0.1:1234", prefix: "ctX", collection: "shared" };
    const current = { prefix: "ctX1_", names: { orders: "shared" } };
    assert.equal(restore(run, current, "http://127.0.0.1:1234/shared/a /shared?x /shared-more"), "http://crud.test/orders/a /orders?x /shared-more");
    assert.equal(restore(run, current, '<http://127.0.0.1:1234/shared>; rel="describedby"'), '<http://crud.test/orders>; rel="describedby"');
    assert.equal(restore(run, current, '{"$rel":{"collection":"shared","id":"a"}}'), '{"$rel":{"collection":"orders","id":"a"}}');
    // A Field value equal to the slug is data, not a Collection name.
    assert.equal(restore(run, current, '{"state":"shared"}'), '{"state":"shared"}');
  });

  test("defaultPrefix names a run's Collections for people: crud-conformance-test-<UTC date and time>-<random>, a Slug", () => {
    const prefix = defaultPrefix(new Date("2026-12-07T21:30:45.123Z"));
    assert.match(prefix, /^crud-conformance-test-20261207t213045-[a-z0-9]{4}$/);
    // With a three-digit case number and the longest vector name (9 characters), under 63 characters.
    assert.ok(`${prefix}-419-customers`.length <= 63);
  });

  test("variablesOf reads the notebook variables as text", () => {
    assert.deepEqual(variablesOf({ variables: { baseUrl: "u", confirmWrites: true } }), {
      baseUrl: "u",
      confirmWrites: "true",
      collection: undefined,
      clockTests: undefined,
      prefix: undefined,
      settleTimeout: undefined,
      maxClockWait: undefined,
      absentReadsAsNull: undefined,
      assignedIds: undefined,
    });
    assert.equal(variablesOf({ variables: { settleTimeout: 500, prefix: null } }).settleTimeout, "500");
    assert.equal(variablesOf({ variables: { prefix: null } }).prefix, undefined);
    assert.equal(variablesOf({ variables: { absentReadsAsNull: true } }).absentReadsAsNull, "true");
    assert.equal(variablesOf({ variables: { assignedIds: true } }).assignedIds, "true");
    assert.equal(variablesOf(undefined).baseUrl, undefined);
  });
});

describe("http-notebooks runtime assignedIds", () => {
  // A case whose fixtures `users` u1, u2 and `posts` p1 got the IDs the Server assigned; Collection names unchanged.
  const pair = (entries: [string, string][]) => ({ to: new Map(entries), from: new Map(entries.map(([a, b]) => [b, a])) });
  const current = () => ({
    names: { users: "users", posts: "posts" },
    bindings: new Map<string, string>(),
    assigned: new Map([
      ["users", pair([["u1", "10"], ["u2", "11"]])],
      ["posts", pair([["p1", "20"]])],
    ]),
  });
  const run = { baseUrl: "http://h:1", collection: undefined };

  test("swapIds swaps _id, ids and $rel references, and the expanded Resource by the target's IDs", () => {
    const c = current();
    const sent = { _id: "p1", author: { $rel: { collection: "users", id: "u2" } }, ids: ["p1", "zz"] };
    assert.deepEqual(swapIds(c, sent, "posts", "to"), { _id: "20", author: { $rel: { collection: "users", id: "11" } }, ids: ["20", "zz"] });
    const read = { _id: "20", author: { $rel: { collection: "users", id: "11", data: { _id: "11", name: "Ana" } } } };
    assert.deepEqual(swapIds(c, read, "posts", "from"), { _id: "p1", author: { $rel: { collection: "users", id: "u2", data: { _id: "u2", name: "Ana" } } } });
  });

  test("swapIds reads the plain JSON form of a reference and stops at a depth no ID reaches", () => {
    const c = current();
    assert.deepEqual(swapIds(c, { author: { collection: "users", id: "10", data: { _id: "10" } } }, "posts", "from"), { author: { collection: "users", id: "u1", data: { _id: "u1" } } });
    let deep: unknown = { _id: "20" };
    for (let i = 0; i < 100_000; i++) deep = { a: deep };
    assert.doesNotThrow(() => swapIds(c, deep, "posts", "from"));
  });

  test("swapIds reports an _id compared by value and an ID the Server gave another fixture", () => {
    const reasons: string[] = [];
    swapIds(current(), { _id: { $gt: "u1" } }, "users", "to", reasons);
    assert.match(reasons[0]!, /\$gt/);
    const ambiguous: string[] = [];
    swapIds(current(), { _id: "11" }, "users", "to", ambiguous);
    assert.match(ambiguous[0]!, /assigned to the fixture u2|which the Server assigned/);
  });

  test("swapUrl swaps the item segment and every @q, and leaves other URLs as they are", () => {
    const c = current();
    assert.equal(swapUrl(run, c, "http://h:1/users/u1?x=1", []), "http://h:1/users/10?x=1");
    const url = new URL(swapUrl(run, c, `http://h:1/users?@q=${encodeURIComponent('{"_id":"u1"}')}&@q=${encodeURIComponent('{"_id":"u2"}')}`, []));
    assert.deepEqual(url.searchParams.getAll("@q"), ['{"_id":"10"}', '{"_id":"11"}']);
    const untouched = "http://h:1/users?b=1&@q=%7B%22n%22%3A1%7D&a=2";
    assert.equal(swapUrl(run, c, untouched, []), untouched);
    assert.equal(swapUrl(run, c, "http://h:1/users/@views", []), "http://h:1/users/@views");
  });

  test("restorePathIds and restoreBodyIds put the vectors' IDs back, a body of no case Collection by every fixture's ID", () => {
    const c = current();
    assert.equal(restorePathIds(c, '</users/10>; rel="self", /posts/20/x'), '</users/u1>; rel="self", /posts/p1/x');
    assert.equal(restoreBodyIds(c, '[{"_id":"10"},{"_id":"99"}]', "users"), '[{"_id":"u1"},{"_id":"99"}]');
    assert.equal(restoreBodyIds(c, '[{"_id":"20"}]', undefined), '[{"_id":"p1"}]');
    assert.equal(restoreBodyIds(c, "not json", "users"), "not json");
  });
});
