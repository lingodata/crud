import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError } from "../src/errors.ts";
import {
  formatSpecList,
  negotiateQueryFormat,
  negotiateRepresentation,
  negotiateSpecs,
  parseSpecList,
} from "../src/negotiation.ts";
import { UNQUERY_JSON, UNQUERY_SQL } from "../src/query.ts";

const { describe, test } = harness(import.meta.url);

function failure(run: () => unknown): CrudError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof CrudError, "expected a CrudError");
    return error;
  }
  throw new assert.AssertionError({ message: "expected the call to throw" });
}

const BOTH = ["ecson", "json"] as const;

describe("negotiateRepresentation (META_RES_PREFERENCE, META_RES_FALLBACK, META_RES_TIE)", () => {
  test("META_RES_FALLBACK: nothing declared gives ECSON when supported", () => {
    assert.equal(negotiateRepresentation(undefined, BOTH), "ecson");
    assert.equal(negotiateRepresentation([], BOTH), "ecson");
  });

  test("META_RES_FALLBACK: nothing declared gives JSON when ECSON is not supported", () => {
    assert.equal(negotiateRepresentation(undefined, ["json"]), "json");
    assert.equal(negotiateRepresentation([], ["json"]), "json");
  });

  test("META_RES_PREFERENCE: the declared Representation is used", () => {
    assert.equal(negotiateRepresentation([{ value: "json", q: 1 }], BOTH), "json");
    assert.equal(negotiateRepresentation([{ value: "ecson", q: 1 }], BOTH), "ecson");
  });

  test("META_RES_PREFERENCE: the highest q among supported wins", () => {
    assert.equal(negotiateRepresentation([{ value: "ecson", q: 0.5 }, { value: "json", q: 0.9 }], BOTH), "json");
    assert.equal(negotiateRepresentation([{ value: "ecson", q: 0.9 }, { value: "json", q: 0.5 }], BOTH), "ecson");
  });

  test("META_RES_PREFERENCE: a Representation the Server does not support is skipped", () => {
    assert.equal(negotiateRepresentation([{ value: "ecson", q: 1 }, { value: "json", q: 0.1 }], ["json"]), "json");
  });

  test("META_RES_TIE: equal q gives ECSON", () => {
    assert.equal(negotiateRepresentation([{ value: "json", q: 1 }, { value: "ecson", q: 1 }], BOTH), "ecson");
  });

  test("META_RES_TIE: a wildcard counts for both and ties to ECSON", () => {
    assert.equal(negotiateRepresentation([{ value: "*", q: 1 }], BOTH), "ecson");
    assert.equal(negotiateRepresentation([{ value: "*", q: 0.3 }], BOTH), "ecson");
    assert.equal(negotiateRepresentation([{ value: "json", q: 1 }, { value: "*", q: 1 }], BOTH), "ecson");
  });

  test("META_RES_TIE: JSON only when ECSON is not accepted or has lower q", () => {
    assert.equal(negotiateRepresentation([{ value: "*", q: 1 }], ["json"]), "json");
    assert.equal(negotiateRepresentation([{ value: "json", q: 1 }, { value: "*", q: 0.5 }], BOTH), "json");
    assert.equal(negotiateRepresentation([{ value: "ecson", q: 0 }, { value: "json", q: 1 }], BOTH), "json");
  });

  test("META_RES_PREFERENCE: q=0 is not acceptable", () => {
    const error = failure(() => negotiateRepresentation([{ value: "json", q: 0 }], ["json"]));
    assert.equal(error.code, "NEGOTIATION");
    assert.equal(error.rule, "META_RES_PREFERENCE");
    assert.deepEqual(error.data, { supported: ["json"] });
  });

  test("META_RES_PREFERENCE: an explicit entry beats the wildcard (ecson;q=0 with *;q=1)", () => {
    assert.equal(negotiateRepresentation([{ value: "ecson", q: 0 }, { value: "*", q: 1 }], BOTH), "json");
    assert.equal(negotiateRepresentation([{ value: "*", q: 1 }, { value: "ecson", q: 0 }], BOTH), "json");
    const error = failure(() => negotiateRepresentation([{ value: "ecson", q: 0 }, { value: "*", q: 1 }], ["ecson"]));
    assert.equal(error.code, "NEGOTIATION");
  });

  test("META_RES_PREFERENCE: nothing acceptable fails with NEGOTIATION listing supported", () => {
    const error = failure(() => negotiateRepresentation([{ value: "xml", q: 1 }], BOTH));
    assert.equal(error.code, "NEGOTIATION");
    assert.equal(error.rule, "META_RES_PREFERENCE");
    assert.deepEqual(error.data, { supported: ["ecson", "json"] });
    assert.equal(failure(() => negotiateRepresentation([{ value: "ecson", q: 1 }], ["json"])).code, "NEGOTIATION");
  });

  test("values are case-insensitive and the Input Representation plays no part", () => {
    assert.equal(negotiateRepresentation([{ value: "JSON", q: 1 }], BOTH), "json");
    // META_RES_PREFERENCE caution: the signature has no Input; accepting ECSON only selects the Output.
    assert.equal(negotiateRepresentation([{ value: "ecson", q: 1 }], BOTH), "ecson");
  });
});

describe("negotiateQueryFormat (META_RES_PREFERENCE, META_RES_FALLBACK, SEARCH_QUERY_UNQUERY, SEARCH_QUERY_FORMATS)", () => {
  test("SEARCH_QUERY_UNQUERY: both UnQuery syntaxes are plain media types", () => {
    assert.equal(UNQUERY_JSON, "application/vnd.unquery+json");
    assert.equal(UNQUERY_SQL, "text/vnd.unquery.sql");
    assert.equal(negotiateQueryFormat(UNQUERY_SQL, [UNQUERY_JSON, UNQUERY_SQL]), UNQUERY_SQL);
    assert.equal(negotiateQueryFormat(UNQUERY_JSON, [UNQUERY_JSON, UNQUERY_SQL]), UNQUERY_JSON);
  });

  test("META_RES_FALLBACK: nothing declared gives UnQuery JSON when supported", () => {
    assert.equal(negotiateQueryFormat(undefined, [UNQUERY_SQL, UNQUERY_JSON]), UNQUERY_JSON);
  });

  test("META_RES_FALLBACK: without UnQuery JSON, UnQuery SQL is used before a native format", () => {
    assert.equal(negotiateQueryFormat(undefined, ["application/x-native", UNQUERY_SQL]), UNQUERY_SQL);
    assert.equal(negotiateQueryFormat("", ["application/x-native", UNQUERY_SQL]), UNQUERY_SQL);
  });

  test("META_RES_FALLBACK: a Server without UnQuery uses its first format", () => {
    assert.equal(negotiateQueryFormat(undefined, ["application/x-native", "application/x-other"]), "application/x-native");
    assert.equal(failure(() => negotiateQueryFormat(undefined, [])).code, "NEGOTIATION");
  });

  test("SEARCH_QUERY_FORMATS: a provider native type is negotiable", () => {
    assert.equal(negotiateQueryFormat("application/x-native", [UNQUERY_JSON, "application/x-native"]), "application/x-native");
  });

  test("META_RES_PREFERENCE: a declared format that is not supported fails with NEGOTIATION", () => {
    const error = failure(() => negotiateQueryFormat("text/x-other", [UNQUERY_JSON]));
    assert.equal(error.code, "NEGOTIATION");
    assert.equal(error.rule, "META_RES_PREFERENCE");
    assert.deepEqual(error.data, { supported: [UNQUERY_JSON] });
  });
});

describe("formatSpecList (META_CRUD_SPECS)", () => {
  test("lists each spec with its version", () => {
    assert.equal(formatSpecList({ base: "0.3.0", async: "0.2.0" }), "base@0.3.0, async@0.2.0");
  });

  test("several versions of one spec are separate items", () => {
    assert.equal(formatSpecList({ base: ["0.3.0", "0.4.1"], async: ["0.2.0"] }), "base@0.3.0, base@0.4.1, async@0.2.0");
  });

  test("an empty set is an empty text", () => assert.equal(formatSpecList({}), ""));
});

describe("parseSpecList (META_CRUD_REQUIRE)", () => {
  test("parses versions and ranges with optional whitespace", () => {
    assert.deepEqual(parseSpecList("base@^0.3.0, async@~0.2.0"), { base: "^0.3.0", async: "~0.2.0" });
    assert.deepEqual(parseSpecList("base@0.3.0,async@0.2.0"), { base: "0.3.0", async: "0.2.0" });
    assert.deepEqual(parseSpecList("  base@0.3.0 ,  async@0.2.0  "), { base: "0.3.0", async: "0.2.0" });
  });

  test("a range may contain spaces; items split only on commas", () => {
    assert.deepEqual(parseSpecList("base@>=0.3.0 <0.5.0, async@0.2.0"), { base: ">=0.3.0 <0.5.0", async: "0.2.0" });
    assert.deepEqual(parseSpecList("base@^0.3.0 || ^0.4.0"), { base: "^0.3.0 || ^0.4.0" });
  });

  test("round-trips the declared form", () => {
    assert.deepEqual(parseSpecList(formatSpecList({ base: "0.3.0", async: "0.2.0" })), { base: "0.3.0", async: "0.2.0" });
  });

  test("malformed text fails with INVALID_INPUT", () => {
    for (const text of ["", "base", "base@", "@0.3.0", "base@0.3.0,", ",base@0.3.0", "base@0.3.0 async@0.2.0", "ba se@1.0.0", "base@not.a.range"]) {
      const error = failure(() => parseSpecList(text));
      assert.equal(error.code, "INVALID_INPUT", text);
      assert.equal(error.rule, "META_CRUD_REQUIRE", text);
    }
  });

  test("a spec named twice fails with INVALID_INPUT", () => {
    assert.equal(failure(() => parseSpecList("base@^0.3.0, base@^0.4.0")).code, "INVALID_INPUT");
  });
});

describe("negotiateSpecs (META_CRUD_SPECS, META_CRUD_RANGE_MATCH)", () => {
  const supported = { base: ["0.3.0", "0.4.1"], async: ["0.2.0"] };

  test("META_CRUD_RANGE_MATCH: the example selects base 0.3.0 and async 0.2.0", () => {
    assert.deepEqual(negotiateSpecs(supported, parseSpecList("base@^0.3.0, async@^0.2.0")), { base: "0.3.0", async: "0.2.0" });
  });

  test("META_CRUD_RANGE_MATCH: the highest satisfying version wins", () => {
    assert.deepEqual(negotiateSpecs(supported, { base: ">=0.3.0" }), { base: "0.4.1", async: "0.2.0" });
    assert.deepEqual(negotiateSpecs({ base: ["0.4.1", "0.3.0", "0.3.5"] }, { base: "^0.3.0" }), { base: "0.3.5" });
  });

  test("META_CRUD_RANGE_MATCH: specs not required get their highest version", () => {
    assert.deepEqual(negotiateSpecs(supported), { base: "0.4.1", async: "0.2.0" });
    assert.deepEqual(negotiateSpecs(supported, {}), { base: "0.4.1", async: "0.2.0" });
    assert.deepEqual(negotiateSpecs({ base: ["0.11.0", "0.10.0"] }), { base: "0.11.0" });
  });

  test("META_CRUD_RANGE_MATCH: a required spec not supported fails with NEGOTIATION (relationships@^0.2.0)", () => {
    const error = failure(() => negotiateSpecs(supported, { relationships: "^0.2.0" }));
    assert.equal(error.code, "NEGOTIATION");
    assert.equal(error.rule, "META_CRUD_RANGE_MATCH");
    assert.deepEqual(error.data["supported"], { base: ["0.3.0", "0.4.1"], async: ["0.2.0"] });
  });

  test("META_CRUD_RANGE_MATCH: no supported version satisfies the range", () => {
    const error = failure(() => negotiateSpecs(supported, { base: "^0.5.0", async: "^0.2.0" }));
    assert.equal(error.code, "NEGOTIATION");
    assert.deepEqual(error.data["supported"], { base: ["0.3.0", "0.4.1"], async: ["0.2.0"] });
  });

  test("META_CRUD_REQUIRE: an invalid range is INVALID_INPUT (malformed Metadata)", () => {
    const error = failure(() => negotiateSpecs(supported, { base: "not a range" }));
    assert.equal(error.code, "INVALID_INPUT");
    assert.equal(error.rule, "META_CRUD_REQUIRE");
  });

  test("META_CRUD_SPECS: supported versions must be valid semver", () => {
    assert.equal(failure(() => negotiateSpecs({ base: ["0.2"] })).code, "INTERNAL");
    assert.equal(failure(() => negotiateSpecs({ base: ["v0.3.0"] })).code, "INTERNAL");
    assert.equal(failure(() => negotiateSpecs({ base: [] })).code, "INTERNAL");
    assert.equal(failure(() => negotiateSpecs({ base: [" 0.3.0"] })).code, "INTERNAL");
    assert.equal(failure(() => negotiateSpecs({ base: ["0.3.0 "] })).code, "INTERNAL");
  });

  test("META_CRUD_SPECS: a SemVer version with build metadata is valid", () => {
    assert.deepEqual(negotiateSpecs({ base: ["0.3.0+b1"] }), { base: "0.3.0+b1" });
    assert.deepEqual(negotiateSpecs({ base: ["0.3.0-rc.1+b.2", "0.2.0"] }, { base: "^0.3.0-rc.1" }), { base: "0.3.0-rc.1+b.2" });
  });

  test("META_CRUD_SPECS: negotiation does not mutate its inputs", () => {
    const versions = ["0.3.0", "0.4.1"];
    negotiateSpecs({ base: versions });
    assert.deepEqual(versions, ["0.3.0", "0.4.1"]);
  });
});
