import { compile as estypeCompile, DIALECT_URI } from "@estype/core";
import { createCodec, UnknownTag } from "@ecson/core";
import { assert, harness } from "../../../test-support/harness.ts";
import { jsonTree } from "../src/json-tree.ts";
import {
  ajvValidator,
  conformance,
  META_SCHEMA_URI,
  SUPPORTED_DIALECTS,
  VOCABULARY_URI,
  vocabularyMetaSchema,
  type OutputUnit,
} from "../src/index.ts";

const { describe, test } = harness(import.meta.url);

const DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";
const locations = (units: readonly OutputUnit[]): string[] => units.map((unit) => unit.keywordLocation);

describe("constants and meta-schema (D143)", () => {
  test("the URIs of the vocabulary and its meta-schema", () => {
    assert.equal(VOCABULARY_URI, "https://lingodata.dev/crud/schema/vocab/0.1");
    assert.equal(META_SCHEMA_URI, "https://lingodata.dev/crud/schema/meta/0.1");
    assert.equal(vocabularyMetaSchema.$id, META_SCHEMA_URI);
    assert.equal(vocabularyMetaSchema.$dynamicAnchor, "meta");
    assert.deepEqual(SUPPORTED_DIALECTS, [DRAFT_2020_12, DIALECT_URI]);
  });

  test("the conformance declaration names the specification", () => {
    assert.equal(conformance.spec, "@crud-api/schema");
    assert.equal(conformance.version, "0.1.0");
  });
});

describe("checkSchema (SCHEMA_META_SCHEMA, D142, D143)", () => {
  const validator = ajvValidator();

  test("accepts a 2020-12 schema with estype, refCollection, dbType, $defs and $ref", () => {
    const schema = {
      $schema: DRAFT_2020_12,
      type: "object",
      properties: {
        _id: { type: "string", dbType: "varchar(120)" },
        born: { estype: "date", dbType: "timestamptz" },
        company: { estype: "rel", refCollection: "companies", type: ["object", "string"] },
        address: { $ref: "#/$defs/address" },
      },
      $defs: { address: { type: "object", properties: { zip: { type: "string" } } } },
      required: ["_id"],
    };
    assert.deepEqual(validator.checkSchema(schema), []);
  });

  test("accepts the ESType dialect and boolean subschemas", () => {
    assert.deepEqual(validator.checkSchema({ $schema: DIALECT_URI, properties: { a: { estype: "bigint" }, b: true } }), []);
    assert.deepEqual(validator.checkSchema(true), []);
  });

  test("refuses a refCollection that is not a Slug", () => {
    const units = validator.checkSchema({ properties: { company: { estype: "rel", refCollection: 5 } } });
    assert.ok(units.length > 0);
    assert.ok(locations(units).some((location) => location.endsWith("/properties/refCollection/type")), locations(units).join());
    assert.ok(validator.checkSchema({ refCollection: "not a slug!" }).length > 0);
  });

  test("refuses an empty dbType, an estype that is not a type and a wrong standard keyword", () => {
    assert.ok(locations(validator.checkSchema({ dbType: "" })).some((location) => location.endsWith("/properties/dbType/minLength")));
    assert.ok(locations(validator.checkSchema({ estype: 5 })).some((location) => location.endsWith("/properties/estype/type")));
    assert.ok(locations(validator.checkSchema({ type: 3 })).some((location) => location.includes("/type")));
  });

  test("the vocabularies apply to nested subschemas", () => {
    const nested = {
      properties: { a: { items: { properties: { b: { allOf: [{ refCollection: 5 }] } } } } },
      $defs: { x: { dbType: "" } },
    };
    const units = validator.checkSchema(nested);
    const instances = units.map((unit) => unit.instanceLocation);
    assert.ok(instances.includes("/properties/a/items/properties/b/allOf/0/refCollection"), instances.join());
    assert.ok(instances.includes("/$defs/x/dbType"), instances.join());
    assert.ok(units.every((unit) => unit.error.length > 0));
    const nestedType = validator.checkSchema({ properties: { a: { properties: { b: { type: 3 } } } } });
    assert.ok(nestedType.some((unit) => unit.instanceLocation === "/properties/a/properties/b/type"));
  });

  test("units are not repeated", () => {
    const units = validator.checkSchema({ type: 3 });
    const keys = units.map((unit) => JSON.stringify(unit));
    assert.equal(new Set(keys).size, keys.length);
  });
});

describe("compile (SCHEMA_VIOLATION_DETAILS, D143)", () => {
  const validator = ajvValidator();

  test("units of the basic output format for a compiled schema", () => {
    const compiled = estypeCompile({ type: "object", properties: { age: { type: "number" } } });
    const validate = validator.compile(compiled);
    assert.deepEqual(validate({ age: 3 }), []);
    assert.deepEqual(validate({ age: "x" }), [
      { instanceLocation: "/age", keywordLocation: "/properties/age/type", error: "must be number" },
    ]);
  });

  test("reports every violation (allErrors)", () => {
    const validate = validator.compile({ type: "object", properties: { a: { type: "number" }, b: { type: "string" } } });
    assert.deepEqual(validate({ a: "x", b: 1 }).map((unit) => unit.instanceLocation), ["/a", "/b"]);
  });

  test("estype values are validated in their ECSON form and in their plain form", () => {
    const validate = validator.compile(estypeCompile({ properties: { born: { estype: "date" } } }));
    assert.deepEqual(validate({ born: "2026-12-04T10:00:00Z" }), []);
    assert.deepEqual(validate({ born: { $date: "2026-12-04T10:00:00.000Z" } }), []);
    assert.ok(validate({ born: 12 }).length > 0);
  });

  test("refCollection checks the plain form of a reference", () => {
    const validate = validator.compile(estypeCompile({ estype: "rel", refCollection: "companies" }));
    assert.deepEqual(validate({ collection: "companies", id: "1" }), []);
    assert.deepEqual(validate({ collection: "companies", ids: ["1", "2"] }), []);
    assert.deepEqual(validate("https://example.com/companies/1"), []);
    assert.deepEqual(validate({ href: "https://example.com/companies/1", rel: "company" }), []);
    assert.deepEqual(validate([{ collection: "companies", id: "1" }, "urn:x:y", { href: "https://example.com/c" }]), []);
    // The compiled `estype` Field is a `oneOf`, so its units include those of the ECSON branch and of the `oneOf` itself.
    const refUnits = (instance: unknown): OutputUnit[] => validate(instance).filter((unit) => unit.keywordLocation.endsWith("/refCollection"));
    const wrong = refUnits({ collection: "users", id: "1" });
    assert.deepEqual(wrong, [
      { instanceLocation: "", keywordLocation: "/oneOf/1/allOf/0/refCollection", error: 'must refer to the collection "companies"' },
    ]);
    assert.ok(validate({ collection: "users", id: "1" }).length > wrong.length);
    assert.equal(refUnits([{ collection: "companies", id: "1" }, { collection: "users", id: "2" }]).length, 1);
    assert.equal(validate([{ collection: "companies", id: "1" }, { collection: "users", id: "2" }]).length > 0, true);
  });

  test("refCollection inside a Field points the unit at the Field", () => {
    const validate = validator.compile(
      estypeCompile({ type: "object", properties: { company: { estype: "rel", refCollection: "companies" } } }),
    );
    const units = validate({ company: { collection: "users", id: "1" } });
    assert.ok(units.length > 0);
    assert.ok(units.every((unit) => unit.instanceLocation === "/company" || unit.instanceLocation === ""));
    assert.ok(units.some((unit) => unit.keywordLocation.endsWith("/refCollection")));
  });

  test("equal schemas share the compiled function; the cache is bounded", () => {
    const first = validator.compile({ type: "string", minLength: 1 });
    const again = validator.compile({ minLength: 1, type: "string" });
    assert.equal(first, again);
    const functions = new Set<unknown>();
    for (let i = 0; i < 100; i++) functions.add(validator.compile({ type: "string", maxLength: i }));
    assert.equal(functions.size, 100);
    // The oldest entries were removed (64 at most): the first schema compiles again to a new function.
    assert.notEqual(validator.compile({ type: "string", maxLength: 0 }), [...functions][0]);
    // The recent ones are still cached.
    assert.equal(validator.compile({ type: "string", maxLength: 99 }), [...functions][99]);
  });

  test("a compiled schema with $id can be compiled again after its eviction", () => {
    const own = ajvValidator();
    const schema = { $id: "https://example.com/own", type: "number" };
    assert.deepEqual(own.compile(schema)(1), []);
    for (let i = 0; i < 70; i++) own.compile({ type: "number", minimum: i });
    assert.deepEqual(own.compile(schema)("x").length, 1);
  });

  test("a function does not see later changes of the schema it was built from", () => {
    const schema: Record<string, unknown> = { type: "string" };
    const validate = validator.compile(schema);
    schema.type = "number";
    assert.deepEqual(validate("a"), []);
  });
});

describe("jsonTree (D141)", () => {
  const codec = createCodec();

  test("keeps plain objects and their $ keys as they are", () => {
    const schema = { $schema: DRAFT_2020_12, $defs: { a: { type: "string" } }, properties: { x: { $ref: "#/$defs/a" } }, $$odd: 1 };
    assert.deepEqual(jsonTree(schema, codec), schema);
  });

  test("a host value becomes its ECSON form", () => {
    const tree = jsonTree({ default: new Date("2026-12-04T10:00:00.000Z"), const: 10n }, codec) as Record<string, unknown>;
    assert.deepEqual(tree.default, { $date: "2026-12-04T10:00:00.000Z" });
    assert.deepEqual(tree.const, { $bigint: "10" });
  });

  test("an UnknownTag becomes its single member object", () => {
    const decoded = codec.decode({ properties: { x: { $ref: "#/x" } } }) as { properties: { x: unknown } };
    assert.ok(decoded.properties.x instanceof UnknownTag);
    assert.deepEqual(jsonTree(decoded, codec), { properties: { x: { $ref: "#/x" } } });
    assert.deepEqual(jsonTree([new UnknownTag("$ref", "#/y")], codec), [{ $ref: "#/y" }]);
  });

  test("arrays, null and finite numbers are kept; the input is not changed", () => {
    const input = { enum: [1, "a", null, true, [2]], nested: { a: [{ b: 1 }] } };
    const copy = structuredClone(input);
    const tree = jsonTree(input, codec);
    assert.deepEqual(tree, copy);
    assert.deepEqual(input, copy);
    assert.notEqual(tree, input);
  });
});

describe("the regular expression engine and own properties (D143 amended)", () => {
  test("Ajv uses the engine given to ajvValidator for pattern, and exposes it", () => {
    const seen: [string, string][] = [];
    const regExp = (pattern: string, flags: string) => {
      seen.push([pattern, flags]);
      const re = new RegExp(pattern, flags);
      return { test: (text: string) => re.test(text) };
    };
    const validator = ajvValidator({ regExp });
    assert.equal(validator.regExp, regExp);
    const validate = validator.compile({ type: "object", properties: { a: { type: "string", pattern: "^x" }, b: { type: "string", pattern: "^y" } } });
    // The patterns of the meta-schemas go through the engine too.
    assert.deepEqual(seen.filter(([pattern]) => pattern.length === 2), [["^x", "u"], ["^y", "u"]]);
    assert.deepEqual(locations(validate({ a: "x1", b: "y1" })), []);
    assert.deepEqual(locations(validate({ a: "z", b: "z" })), ["/properties/a/pattern", "/properties/b/pattern"]);
  });

  test("the default engine is ECMAScript's; regExp must be a function", () => {
    assert.equal(typeof ajvValidator().regExp, "function");
    assert.throws(() => ajvValidator({ regExp: "re2" as never }), TypeError);
  });

  test("required checks own properties, so __proto__ is required too", () => {
    const validate = ajvValidator().compile({ type: "object", required: ["__proto__", "toString"] });
    assert.deepEqual(locations(validate({})), ["/required", "/required"]);
  });

  test("a schema Ajv cannot compile throws, and the validator keeps working", () => {
    const validator = ajvValidator();
    assert.throws(() => validator.compile({ type: "string", pattern: "(" }), SyntaxError);
    assert.throws(() => validator.compile({ $id: DRAFT_2020_12, $ref: "#/$defs/missing" }));
    assert.deepEqual(validator.checkSchema({ $schema: DRAFT_2020_12, type: "object" }), []);
    assert.equal(validator.compile({ $schema: DRAFT_2020_12, type: "string" })(1).length, 1);
  });

  test("evicting a schema whose $id is a meta-schema URI keeps the meta-schema", () => {
    const validator = ajvValidator();
    validator.compile({ $id: DRAFT_2020_12, type: "string" });
    for (let i = 0; i < 64; i++) validator.compile({ const: i }); // the first schema is evicted
    assert.equal(validator.compile({ $schema: DRAFT_2020_12, type: "string" })(1).length, 1);
  });
});

describe("runtime smoke (Node, Bun and Deno)", () => {
  test("a schema is checked and a value validated", () => {
    const validator = ajvValidator();
    assert.deepEqual(validator.checkSchema({ type: "object", properties: { a: { estype: "date" } } }), []);
    assert.equal(validator.compile({ type: "object", required: ["a"] })({}).length, 1);
  });
});
