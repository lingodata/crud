import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);
import { assertBuiltinDepth, condition, CORE_OPERATORS, and, parsePath, UnQueryError } from "@unquery/core";
import { CrudError } from "../src/errors.ts";
import { assertOperators, mapUnQueryError, parseSearchQuery, UNQUERY_JSON, UNQUERY_SQL } from "../src/query.ts";

function fails(fn: () => unknown): CrudError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof CrudError, `expected CrudError, got ${String(error)}`);
    return error;
  }
  throw new assert.AssertionError({ message: "expected the call to fail" });
}

describe("SEARCH_QUERY_UNQUERY, SUB_SEARCH_QUERY, SUB_SEARCH_QUERY_WRITE", () => {
  test("media types", () => {
    assert.equal(UNQUERY_JSON, "application/vnd.unquery+json");
    assert.equal(UNQUERY_SQL, "text/vnd.unquery.sql");
  });

  test("UnQuery JSON text becomes a Filter", () => {
    const filter = parseSearchQuery({ format: UNQUERY_JSON, text: '{"a":1}' });
    assert.equal(filter.type, "condition");
  });

  test("UnQuery SQL text becomes a Filter", () => {
    const filter = parseSearchQuery({ format: UNQUERY_SQL, text: "a = 1 AND b = 2" });
    assert.equal(filter.type, "and");
  });

  test("a model passes through", () => {
    const model = condition(parsePath("a"), "eq", 1);
    assert.equal(parseSearchQuery({ filter: model }), model);
  });

  test("invalid JSON text is INVALID_INPUT (SUB_SEARCH_QUERY)", () => {
    const error = fails(() => parseSearchQuery({ format: UNQUERY_JSON, text: "{not json" }));
    assert.equal(error.code, "INVALID_INPUT");
    assert.equal(error.rule, "SUB_SEARCH_QUERY");
    assert.equal(typeof error.data.unqueryCode, "string");
  });

  test("invalid SQL text is INVALID_INPUT", () => {
    assert.equal(fails(() => parseSearchQuery({ format: UNQUERY_SQL, text: "a = = 1" })).code, "INVALID_INPUT");
  });

  test("non string text is INVALID_INPUT", () => {
    assert.equal(fails(() => parseSearchQuery({ format: UNQUERY_JSON, text: 5 as unknown as string })).code, "INVALID_INPUT");
  });

  test("limits fail as INVALID_INPUT with the UnQuery code", () => {
    const error = fails(() => parseSearchQuery({ format: UNQUERY_SQL, text: "a = 1 AND b = 2" }, { limits: { maxConditions: 1 } }));
    assert.equal(error.code, "INVALID_INPUT");
    assert.equal(error.data.unqueryCode, "SEC_LIMITS_FAIL");
    assert.ok(error.cause instanceof UnQueryError);
  });

  test("limits apply to a model too", () => {
    const model = and([condition(parsePath("a"), "eq", 1), condition(parsePath("b"), "eq", 2)]);
    assert.equal(fails(() => parseSearchQuery({ filter: model }, { limits: { maxConditions: 1 } })).data.unqueryCode, "SEC_LIMITS_FAIL");
  });

  test("a hidden field is ACCESS_DENIED", () => {
    const options = { canRead: (path: readonly unknown[]) => path[0] !== "secret" };
    const error = fails(() => parseSearchQuery({ format: UNQUERY_JSON, text: '{"secret":1}' }, options));
    assert.equal(error.code, "ACCESS_DENIED");
    assert.equal(error.data.unqueryCode, "SEC_HIDDEN_FIELDS");
    assert.equal(parseSearchQuery({ format: UNQUERY_JSON, text: '{"open":1}' }, options).type, "condition");
    assert.equal(fails(() => parseSearchQuery({ filter: condition(parsePath("secret"), "eq", 1) }, options)).code, "ACCESS_DENIED");
  });

  test("a model deeper than the built-in cap fails", () => {
    let model = condition(parsePath("a"), "eq", 1) as ReturnType<typeof and> | ReturnType<typeof condition>;
    for (let i = 0; i < 300; i++) model = and([model]);
    assert.throws(() => assertBuiltinDepth(model));
    assert.equal(fails(() => parseSearchQuery({ filter: model })).code, "INVALID_INPUT");
  });
});

describe("SEARCH_QUERY_FORMATS", () => {
  test("a format this function does not parse is NEGOTIATION", () => {
    const error = fails(() => parseSearchQuery({ format: "application/sql", text: "select 1" }));
    assert.equal(error.code, "NEGOTIATION");
    assert.equal(error.rule, "SEARCH_QUERY_FORMATS");
    assert.deepEqual(error.data.supported, [UNQUERY_JSON, UNQUERY_SQL]);
  });
});

describe("UnQueryError mapping (design 6.4, RES_ERROR_MORE_DATA)", () => {
  const cases: [string, string][] = [
    ["syntax", "INVALID_INPUT"],
    ["operand", "INVALID_INPUT"],
    ["limit", "INVALID_INPUT"],
    ["unsupported", "UNSUPPORTED"],
    ["translation", "UNSUPPORTED"],
    ["access", "ACCESS_DENIED"],
  ];
  for (const [category, code] of cases) {
    test(`${category} gives ${code}`, () => {
      const source = new UnQueryError("SOME_CODE", category as never, "boom");
      const error = mapUnQueryError(source);
      assert.equal(error.code, code);
      assert.equal(error.data.unqueryCode, "SOME_CODE");
      assert.equal(error.cause, source);
    });
  }

  test("rule codes", () => {
    assert.equal(mapUnQueryError(new UnQueryError("X", "syntax", "m")).rule, "SUB_SEARCH_QUERY");
    assert.equal(mapUnQueryError(new UnQueryError("X", "unsupported", "m")).rule, "SEARCH_QUERY_UNQUERY");
    assert.equal(mapUnQueryError(new UnQueryError("X", "access", "m")).rule, "SEARCH_QUERY_UNQUERY");
  });

  test("assertOperators passes supported and fails others with UNSUPPORTED", () => {
    const filter = parseSearchQuery({ format: UNQUERY_JSON, text: '{"a":{"@size":2}}' });
    assertOperators(parseSearchQuery({ format: UNQUERY_JSON, text: '{"a":1}' }), CORE_OPERATORS);
    const error = fails(() => assertOperators(filter, CORE_OPERATORS));
    assert.equal(error.code, "UNSUPPORTED");
    assert.equal(error.data.unqueryCode, "OPS_UNSUPPORTED_FAIL");
  });
});
