import { CrudError } from "@crud-api/core";
import type { Warning } from "@crud-api/core";
import {
  correlationIdOf,
  decodeSpecs,
  decodeWarnings,
  encodeSpecs,
  encodeWarnings,
  formatEntityTag,
  formatLinks,
  formatPreferenceApplied,
  isEntityTagText,
  parseAccept,
  parseEntityTags,
  parseLinks,
  parsePrefer,
  representationWeights,
} from "@crud-api/http/headers";
import * as root from "@crud-api/http";
import { parseList } from "structured-headers";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

describe("representationWeights (HTTP_ACCEPT_WEIGHT)", () => {
  const w = representationWeights;
  test("no field, or an empty one, accepts both with weight 1", () => {
    assert.deepEqual(w(null), { ecson: 1, json: 1 });
    assert.deepEqual(w(""), { ecson: 1, json: 1 });
    assert.deepEqual(w("  "), { ecson: 1, json: 1 });
  });
  test("the table of HTTP section 4.1.1", () => {
    assert.deepEqual(w("*/*"), { ecson: 1, json: 1 });
    assert.deepEqual(w("application/json, text/plain, */*"), { ecson: 1, json: 1 });
    assert.deepEqual(w("application/json"), { ecson: 0, json: 1 });
    assert.deepEqual(w("application/json, */*;q=0.8"), { ecson: 0.8, json: 1 });
    assert.deepEqual(w("application/json, application/vnd.ecson+json;q=0"), { ecson: 0, json: 1 });
    assert.deepEqual(w("application/vnd.ecson+json"), { ecson: 1, json: 0 });
  });
  test("application/* matches both and is more specific than */*", () => {
    assert.deepEqual(w("application/*;q=0.5, */*;q=0.9"), { ecson: 0.5, json: 0.5 });
    assert.deepEqual(w("application/*;q=0.5, application/json;q=0.2"), { ecson: 0.5, json: 0.2 });
  });
  test("the most specific range wins even with a lower weight", () => {
    assert.deepEqual(w("*/*;q=1, application/vnd.ecson+json;q=0.1"), { ecson: 0.1, json: 1 });
  });
  test("ranges that match neither give weight 0", () => {
    assert.deepEqual(w("text/html, image/*"), { ecson: 0, json: 0 });
  });
  test("types, subtypes and the q name are case-insensitive", () => {
    assert.deepEqual(w("Application/JSON;Q=0.5"), { ecson: 0, json: 0.5 });
    assert.deepEqual(w("APPLICATION/VND.ECSON+JSON"), { ecson: 1, json: 0 });
  });
  test("q has up to 3 decimals between 0 and 1; an invalid q gives weight 0 to its range", () => {
    assert.deepEqual(w("application/json;q=0.125"), { ecson: 0, json: 0.125 });
    assert.deepEqual(w("application/json;q=1.000"), { ecson: 0, json: 1 });
    assert.deepEqual(w("application/json;q=0."), { ecson: 0, json: 0 });
    for (const q of ["1.5", "-1", "01", "0.1234", "1.001", "2", "1e0", "", "abc", "99999999999999999999", '"0.5"', "0x1"]) {
      assert.deepEqual(w(`application/json;q=${q}, application/vnd.ecson+json`), { ecson: 1, json: 0 }, `q=${q}`);
    }
  });
  test("parameters other than q do not change matching nor specificity", () => {
    assert.deepEqual(w("application/json;charset=utf-8"), { ecson: 0, json: 1 });
    assert.deepEqual(w("application/json;charset=utf-8;q=0.3, application/json;q=0.6"), { ecson: 0, json: 0.6 });
    assert.deepEqual(w('application/json;profile="a,b";q=0.4'), { ecson: 0, json: 0.4 });
    assert.deepEqual(w("application/json;q=0.4;level=1"), { ecson: 0, json: 0.4 });
  });
  test("the same range twice: the highest weight", () => {
    assert.deepEqual(w("application/json;q=0.2, application/json;q=0.7"), { ecson: 0, json: 0.7 });
  });
  test("malformed ranges are ignored, never thrown", () => {
    assert.deepEqual(w("json"), { ecson: 0, json: 0 });
    assert.deepEqual(w("*/json, application/json"), { ecson: 0, json: 1 });
    assert.deepEqual(w(",,application/json,,"), { ecson: 0, json: 1 });
    assert.deepEqual(w('application/json;q="unterminated'), { ecson: 0, json: 0 });
    assert.deepEqual(w("application/json extra, */*;q=0.1"), { ecson: 0.1, json: 0.1 });
    assert.deepEqual(w("/;;;=,=,;"), { ecson: 0, json: 0 });
  });
});

describe("parseAccept", () => {
  test("no field: nothing declared", () => {
    assert.deepEqual(parseAccept(null), []);
    assert.deepEqual(parseAccept(""), []);
  });
  test("one Accepted entry per Representation, with its weight", () => {
    assert.deepEqual(parseAccept("application/json, */*;q=0.8"), [
      { value: "ecson", q: 0.8 },
      { value: "json", q: 1 },
    ]);
    assert.deepEqual(parseAccept("text/html"), [
      { value: "ecson", q: 0 },
      { value: "json", q: 0 },
    ]);
  });
});

describe("parsePrefer (HTTP_PREFER, HTTP_PREFER_ALLOW)", () => {
  test("no field", () => {
    assert.deepEqual(parsePrefer(null), { unknown: [] });
    assert.deepEqual(parsePrefer(""), { unknown: [] });
  });
  test("return and handling", () => {
    assert.deepEqual(parsePrefer("return=minimal"), { return: "minimal", unknown: [] });
    assert.deepEqual(parsePrefer("return=representation, handling=strict"), { return: "representation", handling: "strict", unknown: [] });
    assert.deepEqual(parsePrefer("handling=lenient"), { handling: "lenient", unknown: [] });
  });
  test("names are case-insensitive, values may be quoted, BWS around =", () => {
    assert.deepEqual(parsePrefer('RETURN = "minimal"'), { return: "minimal", unknown: [] });
    assert.deepEqual(parsePrefer("Handling=strict"), { handling: "strict", unknown: [] });
  });
  test("values are case-sensitive (RFC 7240 section 2): another case is not understood", () => {
    assert.deepEqual(parsePrefer("return=Minimal"), { unknown: ["return"] });
    assert.deepEqual(parsePrefer('handling="STRICT"; allow="LIMIT_REDUCED"'), { unknown: ["handling"] });
    assert.deepEqual(parsePrefer("return=REPRESENTATION, handling=Lenient"), { unknown: ["return", "handling"] });
  });
  test("allow: the codes of the quoted parameter of handling=strict, split on spaces", () => {
    assert.deepEqual(parsePrefer('handling=strict; allow="LIMIT_REDUCED ORDER_NOT_PRESERVED"'), {
      handling: "strict",
      allow: ["LIMIT_REDUCED", "ORDER_NOT_PRESERVED"],
      unknown: [],
    });
    assert.deepEqual(parsePrefer('handling=strict;allow="  LIMIT_REDUCED   PARAM_IGNORED "'), {
      handling: "strict",
      allow: ["LIMIT_REDUCED", "PARAM_IGNORED"],
      unknown: [],
    });
    assert.deepEqual(parsePrefer("handling=strict; ALLOW=LIMIT_REDUCED"), { handling: "strict", allow: ["LIMIT_REDUCED"], unknown: [] });
    assert.deepEqual(parsePrefer('handling=strict; allow=""'), { handling: "strict", allow: [], unknown: [] });
  });
  test("allow is ignored outside handling=strict", () => {
    assert.deepEqual(parsePrefer('handling=lenient; allow="LIMIT_REDUCED"'), { handling: "lenient", unknown: [] });
    assert.deepEqual(parsePrefer('return=minimal; allow="LIMIT_REDUCED"'), { return: "minimal", unknown: [] });
  });
  test("unknown preferences, and known ones with an unknown value, are listed in unknown", () => {
    assert.deepEqual(parsePrefer("respond-async, wait=10, return=minimal"), { return: "minimal", unknown: ["respond-async", "wait"] });
    assert.deepEqual(parsePrefer("return=full, handling=maybe"), { unknown: ["return", "handling"] });
    assert.deepEqual(parsePrefer("Respond-Async"), { unknown: ["respond-async"] });
  });
  test("async=require: a parameter of respond-async only, value matched exactly (HTTP_ASYNC_EXPECT, S96)", () => {
    assert.deepEqual(parsePrefer("respond-async; async=require"), { requireAsync: true, unknown: ["respond-async"] });
    assert.deepEqual(parsePrefer('Respond-Async;ASYNC="require", return=minimal'), { return: "minimal", requireAsync: true, unknown: ["respond-async"] });
    assert.deepEqual(parsePrefer("respond-async; async=Require"), { unknown: ["respond-async"] });
    assert.deepEqual(parsePrefer("respond-async, async=require"), { unknown: ["respond-async", "async"] });
    assert.deepEqual(parsePrefer("return=minimal; async=require"), { return: "minimal", unknown: [] });
  });
  test("a preference given twice: only the first counts (RFC 7240 section 2)", () => {
    assert.deepEqual(parsePrefer("return=minimal, return=representation"), { return: "minimal", unknown: [] });
    assert.deepEqual(parsePrefer("return=bad, return=minimal"), { unknown: ["return"] });
  });
  test("several field lines, joined by the Headers API", () => {
    const headers = new Headers();
    headers.append("Prefer", "return=minimal");
    headers.append("Prefer", 'handling=strict; allow="LIMIT_REDUCED"');
    assert.deepEqual(parsePrefer(headers.get("prefer")), { return: "minimal", handling: "strict", allow: ["LIMIT_REDUCED"], unknown: [] });
  });
  test("quoted strings keep commas and semicolons, with backslash escapes", () => {
    assert.deepEqual(parsePrefer('foo="a, b; c", return=minimal'), { return: "minimal", unknown: ["foo"] });
    assert.deepEqual(parsePrefer('foo="a\\", return=x", return=minimal'), { return: "minimal", unknown: ["foo"] });
  });
  test("malformed input is ignored, never thrown", () => {
    for (const text of ['return="minimal', ";;;", "=minimal", ", ,", "return=", "ret urn=minimal", '"return"=minimal', "é=1"]) {
      const parsed = parsePrefer(text);
      assert.equal(parsed.return, undefined, text);
      assert.ok(Array.isArray(parsed.unknown), text);
    }
  });
});

describe("formatPreferenceApplied (HTTP_PREFERENCE_APPLIED)", () => {
  test("the applied preferences, or null", () => {
    assert.equal(formatPreferenceApplied({}), null);
    assert.equal(formatPreferenceApplied({ return: "minimal" }), "return=minimal");
    assert.equal(formatPreferenceApplied({ return: "representation", handling: "strict" }), "return=representation, handling=strict");
    assert.equal(formatPreferenceApplied({ handling: "lenient" }), "handling=lenient");
  });
});

describe("encodeWarnings and decodeWarnings (HTTP_WARNING, HTTP_WARNING_DATA)", () => {
  test("the example of HTTP section 4.7.2", () => {
    const warnings: Warning[] = [
      { code: "PARAM_IGNORED", message: "Unknown parameter @srot", parameter: "@srot" },
      { code: "LIMIT_REDUCED", message: "limit reduced to 100", parameter: "@limit" },
    ];
    assert.equal(
      encodeWarnings(warnings),
      '"PARAM_IGNORED";message="Unknown parameter @srot";parameter="@srot", "LIMIT_REDUCED";message="limit reduced to 100";parameter="@limit"',
    );
  });
  test("an SF List of Strings, message first, String parameters for the other members", () => {
    const text = encodeWarnings([{ code: "WRITE_FAILED", message: 'say "hi" \\ bye', error: "CONFLICT", id: "a1" }]);
    const list = parseList(text);
    assert.equal(list.length, 1);
    const [code, params] = list[0] as [string, Map<string, unknown>];
    assert.equal(code, "WRITE_FAILED");
    assert.deepEqual([...params], [
      ["message", 'say "hi" \\ bye'],
      ["error", "CONFLICT"],
      ["id", "a1"],
    ]);
  });
  test("never throws: bigint members are decimal text, members JSON.stringify cannot serialize are left out (D93)", () => {
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    const throwing = { toJSON(): never { throw new Error("no"); } };
    const text = encodeWarnings([{ code: "X_CUSTOM", message: "m", big: 12345678901234567890n, nested: { n: 2n }, loop: circular, bad: throwing, ok: "yes" } as unknown as Warning]);
    const [, params] = parseList(text)[0] as [string, Map<string, unknown>];
    assert.deepEqual([...params], [
      ["message", "m"],
      ["big", "12345678901234567890"],
      ["nested", '{"n":"2"}'],
      ["ok", "yes"],
    ]);
  });
  test("non-string members are serialized with JSON.stringify, undefined members are left out", () => {
    const text = encodeWarnings([{ code: "X_CUSTOM", message: "m", id: { store: 12, number: 345 } as unknown as string, max: 100, flag: true, none: null, skip: undefined }]);
    const [, params] = parseList(text)[0] as [string, Map<string, unknown>];
    assert.deepEqual([...params], [
      ["message", "m"],
      ["id", '{"store":12,"number":345}'],
      ["max", "100"],
      ["flag", "true"],
      ["none", "null"],
    ]);
  });
  test("no Warning: an empty field value", () => {
    assert.equal(encodeWarnings([]), "");
  });
  test("text outside printable ASCII is sent as a Display String (HTTP_WARNING, D93)", () => {
    const text = encodeWarnings([{ code: "FIELD_IGNORED", message: "campo ignorado: ação", field: "ação\n" }]);
    assert.equal(text, '"FIELD_IGNORED";message=%"campo ignorado: a%c3%a7%c3%a3o";field=%"a%c3%a7%c3%a3o%0a"');
    assert.deepEqual(decodeWarnings([text]), [{ code: "FIELD_IGNORED", message: "campo ignorado: ação", field: "ação\n" }]);
  });
  test("a Resource ID that is not printable ASCII goes as a Display String in the id member (ID_STRING, D113)", () => {
    const text = encodeWarnings([{ code: "ID_IGNORED", message: "ignored", id: "São Paulo" }]);
    assert.equal(text, '"ID_IGNORED";message="ignored";id=%"S%c3%a3o Paulo"');
    assert.deepEqual(decodeWarnings([text]), [{ code: "ID_IGNORED", message: "ignored", id: "São Paulo" }]);
  });
  test("members whose name does not follow WARN_MEMBER_NAMES are left out, the others keep their names (HTTP_WARNING_DATA, D114)", () => {
    const text = encodeWarnings([{ code: "X_CUSTOM", message: "m", docUrl: "https://x", "doc-url": "https://y", "9a": "z", "doc.url": "k", "*x": "k", doc_url: "u", "retry-after": 30 }]);
    assert.equal(text, '"X_CUSTOM";message="m";doc-url="https://y";doc_url="u";retry-after="30"');
  });
  test("decode: parameters whose names do not follow WARN_MEMBER_NAMES are ignored (HTTP_WARNING_DATA, D114)", () => {
    // `doc.url` and `*x` are Structured Field keys but no Warning member names; `message` is the message.
    const field = '"acme.DOC";message="see";doc.url="a";*x="b";doc_url="c";retry-after="30";x-1=2';
    assert.deepEqual(decodeWarnings([field]), [{ code: "acme.DOC", message: "see", doc_url: "c", "retry-after": "30", "x-1": 2 }]);
  });
  test("decode: several field lines are equivalent to one", () => {
    const one = decodeWarnings(['"A_CODE";message="a";parameter="@x", "B_CODE";message="b"']);
    const two = decodeWarnings(['"A_CODE";message="a";parameter="@x"', '"B_CODE";message="b"']);
    assert.deepEqual(one, [
      { code: "A_CODE", message: "a", parameter: "@x" },
      { code: "B_CODE", message: "b" },
    ]);
    assert.deepEqual(two, one);
  });
  test("decode: unknown codes are kept (WARN_UNKNOWN_CODES), round trip", () => {
    const warnings: Warning[] = [{ code: "acme.SOMETHING", message: "x", field: "a.b" }, { code: "ZZZ_NEW", message: "" }];
    assert.deepEqual(decodeWarnings([encodeWarnings(warnings)]), warnings);
  });
  test("decode: no field lines, or empty ones", () => {
    assert.deepEqual(decodeWarnings([]), []);
    assert.deepEqual(decodeWarnings(["", " "]), []);
  });
  test("decode: lenient with what a Server should not send", () => {
    // a Token code, a missing message, non-String parameters; members that are not Strings or Tokens are left out
    assert.deepEqual(decodeWarnings(["A_CODE;n=5;b;t=tok, 42, (\"x\"), \"B\";message=\"m\""]), [
      { code: "A_CODE", message: "", n: 5, b: true, t: "tok" },
      { code: "B", message: "m" },
    ]);
  });
  test("decode: a field that is not an SF List fails with INVALID_INPUT", () => {
    assert.throws(
      () => decodeWarnings(['"A";message="unterminated']),
      (error: unknown) => error instanceof CrudError && error.code === "INVALID_INPUT" && error.rule === "HTTP_WARNING",
    );
  });
});

describe("encodeSpecs and decodeSpecs (HTTP_CRUD_SPECS, HTTP_CRUD_REQUIRE)", () => {
  test("encode: an SF Dictionary of Strings", () => {
    assert.equal(encodeSpecs({ base: "0.2.0", async: "0.1.0" }), 'base="0.2.0", async="0.1.0"');
    assert.equal(encodeSpecs({}), "");
  });
  test("decode: the example of HTTP section 4.2", () => {
    assert.deepEqual(decodeSpecs('base="^0.2.0", async="~0.1.0"'), { base: "^0.2.0", async: "~0.1.0" });
    assert.deepEqual(decodeSpecs('base="0.2.0", async="0.1.0", relationships="0.1.0"'), { base: "0.2.0", async: "0.1.0", relationships: "0.1.0" });
  });
  test("decode: round trip, parameters ignored, last duplicate wins, empty field", () => {
    assert.deepEqual(decodeSpecs(encodeSpecs({ base: ">=0.2.0 <0.3.0" })), { base: ">=0.2.0 <0.3.0" });
    assert.deepEqual(decodeSpecs('base="^0.2.0";x=1'), { base: "^0.2.0" });
    assert.deepEqual(decodeSpecs('base="1", base="2"'), { base: "2" });
    assert.deepEqual(decodeSpecs(""), {});
  });
  test("decode: malformed fields and non-String values fail with INVALID_INPUT", () => {
    for (const text of ['base="^0.2.0', "base=^0.2.0", "base", "base=1", "base=(\"1\")", "Base=\"1\"", 'base="1",', "base=?1", 'base=%"1"', "@@@"]) {
      assert.throws(
        () => decodeSpecs(text),
        (error: unknown) => error instanceof CrudError && error.code === "INVALID_INPUT" && error.rule === "HTTP_CRUD_REQUIRE",
        text,
      );
    }
  });
  test("decode: the result is a plain object without inherited surprises", () => {
    const specs = decodeSpecs('constructor="1", tostring="2"');
    assert.deepEqual(specs, { constructor: "1", tostring: "2" });
    assert.equal(Object.getPrototypeOf(specs), Object.prototype);
  });
});

describe("correlationIdOf (HTTP_CORRELATION_ID, HTTP_TRACEPARENT)", () => {
  const id = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90";
  const traceparent = "00-0190a5f27c3e7b1a9f4e2d8c6b1e4a90-00f067aa0ba902b7-01";
  test("Correlation-ID in uuid-hex", () => {
    assert.equal(correlationIdOf(new Headers({ "Correlation-ID": id })), id);
  });
  test("no header: undefined", () => {
    assert.equal(correlationIdOf(new Headers()), undefined);
  });
  test("traceparent alone: its trace-id as uuid-hex (the example of HTTP section 4.7.1)", () => {
    assert.equal(correlationIdOf(new Headers({ traceparent })), id);
  });
  test("both present and different: Correlation-ID prevails", () => {
    const other = "0190a5f2-0000-7000-8000-000000000001";
    assert.equal(correlationIdOf(new Headers({ "Correlation-ID": other, traceparent })), other);
  });
  test("a Correlation-ID that is not uuid-hex is not used", () => {
    assert.equal(correlationIdOf(new Headers({ "Correlation-ID": id.toUpperCase() })), undefined);
    assert.equal(correlationIdOf(new Headers({ "Correlation-ID": "abc", traceparent })), id);
  });
  test("invalid traceparent values are ignored (W3C Trace Context)", () => {
    for (const value of [
      "00-00000000000000000000000000000000-00f067aa0ba902b7-01", // all-zero trace-id
      "00-0190a5f27c3e7b1a9f4e2d8c6b1e4a90-0000000000000000-01", // all-zero parent-id
      "00-0190A5F27C3E7B1A9F4E2D8C6B1E4A90-00f067aa0ba902b7-01", // uppercase
      "ff-0190a5f27c3e7b1a9f4e2d8c6b1e4a90-00f067aa0ba902b7-01", // version ff
      "00-0190a5f27c3e7b1a9f4e2d8c6b1e4a90-00f067aa0ba902b7-01-extra", // version 00 has no more fields
      "00-0190a5f27c3e7b1a9f4e2d8c6b1e4a9-00f067aa0ba902b7-01", // short trace-id
      "garbage",
      `${traceparent}, ${traceparent}`, // two field lines
    ]) {
      assert.equal(correlationIdOf(new Headers({ traceparent: value })), undefined, value);
    }
  });
  test("a later traceparent version is read by its first fields", () => {
    assert.equal(correlationIdOf(new Headers({ traceparent: "01-0190a5f27c3e7b1a9f4e2d8c6b1e4a90-00f067aa0ba902b7-01-future" })), id);
  });
});

describe("formatLinks and parseLinks (RFC 8288, HTTP_PAGINATION_LINKS)", () => {
  test("format", () => {
    assert.equal(
      formatLinks([
        { rel: "next", url: "/orders?status=paid&@page=3&@limit=20" },
        { rel: "prev", url: "/orders?status=paid&@page=1&@limit=20" },
      ]),
      '</orders?status=paid&@page=3&@limit=20>; rel="next", </orders?status=paid&@page=1&@limit=20>; rel="prev"',
    );
    assert.equal(formatLinks([]), "");
  });
  test("parse: round trip, several rels in one link, the first link of a rel wins", () => {
    assert.deepEqual(parseLinks('</a?x=1,2>; rel="next", </b>; rel=prev'), { next: "/a?x=1,2", prev: "/b" });
    assert.deepEqual(parseLinks('</a>; title="x, y"; rel="first PREV"'), { first: "/a", prev: "/a" });
    assert.deepEqual(parseLinks('</a>; rel="next", </b>; rel="next"'), { next: "/a" });
    assert.deepEqual(parseLinks('</a>; rel="next"; rel="prev"'), { next: "/a" });
  });
  test("parse: a relation type named __proto__ is an own member, not the prototype", () => {
    const links = parseLinks('</a>; rel="__proto__"');
    assert.equal(Object.getPrototypeOf(links), Object.prototype);
    assert.ok(Object.hasOwn(links, "__proto__"));
    assert.equal(Object.getOwnPropertyDescriptor(links, "__proto__")?.value, "/a");
  });
  test("parse: no field and malformed links", () => {
    assert.deepEqual(parseLinks(null), {});
    assert.deepEqual(parseLinks(""), {});
    assert.deepEqual(parseLinks('/a; rel="next", <unterminated; rel="prev"'), {});
    assert.deepEqual(parseLinks("</a>"), {});
  });
});

describe("entity tags (HTTP section 4.6, D125)", () => {
  test("* and lists of strong and weak tags, with optional whitespace and empty elements (RFC 9110 sections 5.6.1, 8.8.3)", () => {
    assert.equal(parseEntityTags("*"), "*");
    assert.deepEqual(parseEntityTags('"5fWJ6A"'), [{ opaque: "5fWJ6A", weak: false }]);
    assert.deepEqual(parseEntityTags('W/"a" ,\t"b",, "", '), [
      { opaque: "a", weak: true },
      { opaque: "b", weak: false },
      { opaque: "", weak: false },
    ]);
    // a comma is an etagc character, so it does not split inside the quotes
    assert.deepEqual(parseEntityTags('"a,b", "c"'), [
      { opaque: "a,b", weak: false },
      { opaque: "c", weak: false },
    ]);
    // obs-text is read (a Headers value is a ByteString)
    assert.deepEqual(parseEntityTags('"\u00e9"'), [{ opaque: "\u00e9", weak: false }]);
    // the list rule allows an empty list
    assert.deepEqual(parseEntityTags(""), []);
    assert.deepEqual(parseEntityTags(" , "), []);
  });
  test("malformed fields are undefined", () => {
    for (const text of ["abc", '"a" "b"', '"a', 'w/"a"', 'W/ "a"', '*, "a"', '"a", *', "**", '"a b"', '"a\tb"', '"a"x', 'W/a', '"\u0100"']) {
      assert.equal(parseEntityTags(text), undefined, text);
    }
  });
  test("what can be written: etagc without obs-text", () => {
    assert.ok(isEntityTagText("5fWJ6A"));
    assert.ok(isEntityTagText("-_~!#,"));
    assert.ok(isEntityTagText(""));
    for (const text of ['a"b', "a b", "\u00e9", "a\nb", "\u007f"]) assert.equal(isEntityTagText(text), false, text);
    assert.equal(formatEntityTag("5fWJ6A"), '"5fWJ6A"');
  });
});

describe("package entry points", () => {
  test("@crud-api/http re-exports the headers API and declares its conformance", () => {
    assert.equal(root.parseAccept, parseAccept);
    assert.equal(root.encodeWarnings, encodeWarnings);
    assert.equal(root.correlationIdOf, correlationIdOf);
    assert.equal(root.parseEntityTags, parseEntityTags);
    assert.equal(root.formatEntityTag, formatEntityTag);
    assert.equal(root.isEntityTagText, isEntityTagText);
    assert.deepEqual(root.conformance, { spec: "@crud-api/http", version: "0.2.0", base: "0.2.0", protocol: "@crud-api/http" });
  });
});
