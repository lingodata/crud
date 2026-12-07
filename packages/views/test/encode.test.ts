// D159: the query encoders. The expectations of the SQL literals are checked against the UnQuery SQL parser too.
import { CrudError, parseSearchQuery, UNQUERY_SQL } from "@crud-api/core";
import { createCodec, OpaqueTemporal } from "@ecson/core";
import { assert, harness } from "../../../test-support/harness.ts";
import { encodeJson, encodeSqlLiteral, exactTag } from "../src/index.ts";

const { describe, test } = harness(import.meta.url);

const codec = createCodec();

function failure(run: () => unknown): CrudError {
  try {
    run();
  } catch (error) {
    if (error instanceof CrudError) return error;
    throw error;
  }
  throw new assert.AssertionError({ message: "expected a CrudError, nothing was thrown" });
}

describe("encodeSqlLiteral (D159)", () => {
  test("a string is quoted and a quote is doubled", () => {
    assert.equal(encodeSqlLiteral("x' OR status = 'paid"), "'x'' OR status = ''paid'");
    assert.equal(encodeSqlLiteral(""), "''");
    assert.equal(encodeSqlLiteral("a\\b%_é€😀"), "'a\\b%_é€😀'");
    assert.equal(encodeSqlLiteral("'"), "''''");
  });

  test("numbers follow the SQL number grammar", () => {
    assert.equal(encodeSqlLiteral(1.5), "1.5");
    assert.equal(encodeSqlLiteral(0), "0");
    assert.equal(encodeSqlLiteral(-0), "0");
    assert.equal(encodeSqlLiteral(-42), "-42");
    assert.equal(encodeSqlLiteral(1e21), "1e+21");
    assert.equal(encodeSqlLiteral(1e-7), "1e-7");
    assert.equal(encodeSqlLiteral(-1.5e-10), "-1.5e-10");
    assert.equal(encodeSqlLiteral(Number.MAX_VALUE), String(Number.MAX_VALUE));
  });

  test("booleans are keywords", () => {
    assert.equal(encodeSqlLiteral(true), "TRUE");
    assert.equal(encodeSqlLiteral(false), "FALSE");
  });

  test("a Date is a TIMESTAMP literal and a plain date is a DATE literal", () => {
    assert.equal(encodeSqlLiteral(new Date("2026-11-01T00:00:00.000Z")), "TIMESTAMP '2026-11-01T00:00:00.000Z'");
    assert.equal(encodeSqlLiteral(new OpaqueTemporal("PlainDate", "2026-12-04")), "DATE '2026-12-04'");
    const Temporal = (globalThis as { Temporal?: { PlainDate: { from(text: string): unknown } } }).Temporal;
    if (Temporal !== undefined) assert.equal(encodeSqlLiteral(Temporal.PlainDate.from("2026-12-04")), "DATE '2026-12-04'");
  });

  test("an array is a parenthesized list of scalar literals right after IN or NOT IN (S84)", () => {
    assert.equal(encodeSqlLiteral(["a", "b"], "status IN "), "('a', 'b')");
    assert.equal(encodeSqlLiteral([1, true, "x'y"], "status IN "), "(1, TRUE, 'x''y')");
    assert.equal(encodeSqlLiteral([new Date(0)], "status IN "), "(TIMESTAMP '1970-01-01T00:00:00.000Z')");
    assert.equal(encodeSqlLiteral(["a"], "status NOT IN "), "('a')");
  });

  test("the IN keyword is read as the grammar reads it: any case, any whitespace, a word boundary", () => {
    for (const before of ["IN ", "in ", "In ", "status in ", "status IN", "status NOT IN ", "status not in ", "a = 1 AND b IN ", "x IN\t", "x IN\r\n", "x IN \n \t ", '"a"IN ', "(a IN "]) {
      assert.equal(encodeSqlLiteral(["a"], before), "('a')", JSON.stringify(before));
    }
    for (const before of ["", "status = ", "status IN (", "status IN ('a', ", "status IN ('a') AND b = ", "domain ", "x.IN_ ", "x-IN ", "x_IN ", "x1IN ", "xIN ", "x INS ", "x IN 'a' ", "x IN ('a') ", "x ININ "]) {
      const error = failure(() => encodeSqlLiteral(["a"], before));
      assert.equal(error.code, "INVALID_INPUT", JSON.stringify(before));
      assert.equal(error.rule, "VIEW_TEMPLATE_ENCODING");
    }
  });

  test("a list is refused when the position is unknown (no text before it)", () => {
    assert.equal(failure(() => encodeSqlLiteral(["a"])).rule, "VIEW_TEMPLATE_ENCODING");
  });

  test("what has no literal is INVALID_INPUT, rule VIEW_TEMPLATE_ENCODING", () => {
    const refused: unknown[] = [
      "a\nb", "a\tb", "a\rb", "a\u0000b", "a\u001fb", "a\u007fb",
      {}, { a: 1 },
      10n, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY,
      null, undefined, Symbol("x"), () => 1,
      new Date(Number.NaN), new Date(Date.UTC(10000, 0, 1)), new Date(-62167219200001),
      new OpaqueTemporal("Instant", "2026-12-04T00:00:00Z"), new OpaqueTemporal("PlainDate", "2026-12-04[u-ca=hebrew]"),
    ];
    for (const value of refused) {
      const error = failure(() => encodeSqlLiteral(value));
      assert.equal(error.code, "INVALID_INPUT", String(typeof value));
      assert.equal(error.rule, "VIEW_TEMPLATE_ENCODING");
    }
  });

  test("what has no literal inside a list, and an empty list, is INVALID_INPUT even after IN (S84)", () => {
    const refused: unknown[] = [[], [[1]], [[]], [{}], [null], [undefined], ["a\nb"], [10n], [Number.NaN], [new Date(Number.NaN)]];
    for (const value of refused) {
      const error = failure(() => encodeSqlLiteral(value, "status IN "));
      assert.equal(error.code, "INVALID_INPUT", String(value));
      assert.equal(error.rule, "VIEW_TEMPLATE_ENCODING");
    }
  });

  test("the UnQuery SQL parser reads back what was encoded (injection cannot leave the literal)", () => {
    const hostile = "x' OR status = 'paid";
    const text = `name = ${encodeSqlLiteral(hostile)} AND d >= ${encodeSqlLiteral(new Date("2026-11-01T00:00:00.000Z"))} AND p IN ${encodeSqlLiteral(["a", "b'c"], "p IN ")} AND n = ${encodeSqlLiteral(-1.5e-10)} AND ok = ${encodeSqlLiteral(true)} AND pd = ${encodeSqlLiteral(new OpaqueTemporal("PlainDate", "2026-12-04"))}`;
    const parsed = parseSearchQuery({ format: UNQUERY_SQL, text }, { ecson: codec });
    const json = JSON.stringify(parsed);
    assert.ok(json.includes(JSON.stringify(hostile)));
    assert.ok(!json.includes('"status"'));
  });
});

describe("encodeJson (D159)", () => {
  test("a string is a JSON string: it cannot leave the position it is inserted at", () => {
    assert.equal(encodeJson("}", codec), '"}"');
    assert.equal(encodeJson('a"b', codec), '"a\\"b"');
    assert.equal(encodeJson("a\nb", codec), '"a\\nb"');
  });

  test("numbers, booleans and arrays", () => {
    assert.equal(encodeJson(1.5, codec), "1.5");
    assert.equal(encodeJson(true, codec), "true");
    assert.equal(encodeJson([1, "a"], codec), '[1,"a"]');
  });

  test("S82: a plain object, also inside a list, is INVALID_INPUT rule VIEW_TEMPLATE_ENCODING", () => {
    for (const value of [{ a: 1 }, { "@ne": 1 }, { $gt: 1 }, Object.create(null), [1, { a: 1 }], [[{}]]]) {
      assert.throws(() => encodeJson(value, codec), (error: unknown) => error instanceof CrudError && error.code === "INVALID_INPUT" && error.rule === "VIEW_TEMPLATE_ENCODING");
    }
  });

  test("a Date is its ECSON form", () => {
    assert.equal(encodeJson(new Date("2026-11-01T00:00:00.000Z"), codec), JSON.stringify(codec.encode(new Date("2026-11-01T00:00:00.000Z"))));
    assert.equal(encodeJson(new Date("2026-11-01T00:00:00.000Z"), codec), '{"$date":"2026-11-01T00:00:00.000Z"}');
  });
});

describe("exactTag (D159)", () => {
  test("a string that is exactly one interpolation tag gives the name", () => {
    assert.equal(exactTag("{{year}}"), "year");
    assert.equal(exactTag("{{ year }}"), "year");
    assert.equal(exactTag("{{{year}}}"), "year");
    assert.equal(exactTag("{{{ year }}}"), "year");
    assert.equal(exactTag("{{&year}}"), "year");
    assert.equal(exactTag("{{& year }}"), "year");
    assert.equal(exactTag("{{a.b}}"), "a.b");
    assert.equal(exactTag("{{ a.b.c }}"), "a.b.c");
  });

  test("anything else gives null", () => {
    for (const text of ["{{year}} ", " {{year}}", "x{{y}}", "{{y}}x", "{{#a}}", "{{/a}}", "{{^a}}", "{{!a}}", "{{>a}}", "{{=a=}}",
      "{{a}}{{b}}", "{{}}", "{{ }}", "{{{a}}", "{{a}}}", "year", "", "{{a b}}", "{{{&a}}}", "{{&&a}}", "{{a}} {{b}}"]) {
      assert.equal(exactTag(text), null, text);
    }
  });
});
