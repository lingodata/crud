// D157: the functions `@crud-api/schema` exports for the Views extension: `checkSchemaDefinition` (the schema checks of
// D142 without the Collection-specific `_id` and `_meta` checks) and `checkValue` (the validation and conversion of
// D147 without the strict or lenient policy).
import { CrudError } from "@crud-api/core";
import { createCodec, Rel } from "@ecson/core";
import { assert, harness } from "../../../test-support/harness.ts";
import { ajvValidator, checkSchemaDefinition, checkValue } from "../src/index.ts";

const { describe, test } = harness(import.meta.url);

const validator = ajvValidator();
const codec = createCodec();

function failure(run: () => void): CrudError {
  try {
    run();
  } catch (error) {
    if (error instanceof CrudError) return error;
    throw error;
  }
  throw new assert.AssertionError({ message: "expected a CrudError, nothing was thrown" });
}

describe("checkSchemaDefinition (D157.1)", () => {
  test("accepts a schema without an _id property", () => {
    checkSchemaDefinition({ type: "object", properties: { name: { type: "string" } } }, validator);
    checkSchemaDefinition(true, validator);
    checkSchemaDefinition({ type: "string" }, validator);
  });

  test("an unsupported dialect is NEGOTIATION SCHEMA_DIALECT with the supported ones", () => {
    const error = failure(() => checkSchemaDefinition({ $schema: "https://example.com/other", type: "object" }, validator));
    assert.equal(error.code, "NEGOTIATION");
    assert.equal(error.rule, "SCHEMA_DIALECT");
    assert.ok(Array.isArray((error.data as { supported: unknown }).supported));
  });

  test("a schema that breaks its meta-schema is INVALID_INPUT SCHEMA_META_SCHEMA with data.errors", () => {
    const error = failure(() => checkSchemaDefinition({ type: "nope" }, validator));
    assert.equal(error.code, "INVALID_INPUT");
    assert.equal(error.rule, "SCHEMA_META_SCHEMA");
    assert.ok(Array.isArray((error.data as { errors: unknown }).errors));
  });

  test("an invalid estype is INVALID_INPUT SCHEMA_META_SCHEMA with the ESType code and path", () => {
    const error = failure(() => checkSchemaDefinition({ type: "object", properties: { price: { estype: "acme.money" } } }, validator));
    assert.equal(error.code, "INVALID_INPUT");
    assert.equal(error.rule, "SCHEMA_META_SCHEMA");
    assert.equal((error.data as { estypeCode: unknown }).estypeCode, "COMPILE_NO_DEFAULT");
    assert.ok(Array.isArray((error.data as { path: unknown }).path));
  });

  test("refCollection without estype rel is SCHEMA_REF_COLLECTION, or the rule given", () => {
    const schema = { type: "object", properties: { owner: { type: "string", refCollection: "users" } } };
    assert.equal(failure(() => checkSchemaDefinition(schema, validator)).rule, "SCHEMA_REF_COLLECTION");
    const custom = failure(() => checkSchemaDefinition(schema, validator, "VIEW_DEFINITION_VALIDATE"));
    assert.equal(custom.code, "INVALID_INPUT");
    assert.equal(custom.rule, "VIEW_DEFINITION_VALIDATE");
  });

  test("the rule given replaces SCHEMA_META_SCHEMA for the meta-schema, ESType and validator compilation failures", () => {
    const rule = "VIEW_DEFINITION_VALIDATE";
    const meta = failure(() => checkSchemaDefinition({ type: "nope" }, validator, rule));
    assert.equal(meta.rule, rule);
    assert.ok(Array.isArray((meta.data as { errors: unknown }).errors));
    assert.equal(failure(() => checkSchemaDefinition({ type: "object", properties: { price: { estype: "acme.money" } } }, validator, rule)).rule, rule);
    const unresolved = failure(() => checkSchemaDefinition({ type: "object", properties: { a: { $ref: "#/$defs/missing" } } }, validator, rule));
    assert.equal(unresolved.code, "INVALID_INPUT");
    assert.equal(unresolved.rule, rule);
    assert.equal(typeof (unresolved.data as { reason: unknown }).reason, "string");
  });

  test("the dialect failure keeps SCHEMA_DIALECT whatever the rule given", () => {
    const error = failure(() => checkSchemaDefinition({ $schema: "https://example.com/other" }, validator, "VIEW_DEFINITION_VALIDATE"));
    assert.equal(error.code, "NEGOTIATION");
    assert.equal(error.rule, "SCHEMA_DIALECT");
  });
});

const dated = { type: "object", properties: { from: { type: "string", format: "date-time", estype: "date" } } };

describe("checkValue (D157.2)", () => {
  test("converts an ISO string (json) and a Date (ecson) to the same Date", () => {
    const iso = "2026-01-01T00:00:00.000Z";
    const fromJson = checkValue(dated, { from: iso } as never, { validator, codec, input: "json" });
    assert.deepEqual(fromJson.units, []);
    const fromEcson = checkValue(dated, { from: new Date(iso) } as never, { validator, codec, input: "ecson" });
    assert.deepEqual(fromEcson.units, []);
    assert.ok(fromJson.value.from instanceof Date);
    assert.equal((fromJson.value.from as Date).getTime(), Date.parse(iso));
    assert.equal((fromEcson.value.from as Date).getTime(), Date.parse(iso));
  });

  test("a value of the wrong type gives units and comes back as received", () => {
    const value = { from: 5 };
    const result = checkValue(dated, value as never, { validator, codec, input: "json" });
    assert.ok(result.units.length > 0);
    assert.equal(result.value, value);
    assert.ok(result.units.every((unit) => typeof unit.instanceLocation === "string" && typeof unit.keywordLocation === "string" && typeof unit.error === "string"));
  });

  test("a string that is no date is a unit and the value comes back as received", () => {
    const value = { from: "yesterday" };
    const result = checkValue({ type: "object", properties: { from: { estype: "date" } } }, value as never, { validator, codec, input: "json" });
    assert.ok(result.units.length > 0);
    assert.equal(result.value, value);
  });

  test("an ecson Subject is validated as its ECSON tree, a json Subject as plain JSON", () => {
    const schema = { type: "object", properties: { at: { estype: "date" } } };
    const ecson = checkValue(schema, { at: new Date(0) } as never, { validator, codec, input: "ecson" });
    assert.deepEqual(ecson.units, []);
    const json = checkValue(schema, { at: { $date: "1970-01-01T00:00:00.000Z" } } as never, { validator, codec, input: "json" });
    assert.deepEqual(json.units, []);
    assert.ok(json.value.at instanceof Date);
  });

  test("convertDbType is called for the values with dbType and no estype", () => {
    const calls: [string, unknown][] = [];
    const schema = { type: "object", properties: { n: { dbType: "integer" }, at: { estype: "date", dbType: "timestamp" }, log: { type: "object", properties: { m: { dbType: "bigint" } } } } };
    const result = checkValue(schema, { n: "7", at: "1970-01-01T00:00:00.000Z", log: { m: "9" } } as never, {
      validator,
      codec,
      input: "json",
      convertDbType: (dbType, value) => {
        calls.push([dbType, value]);
        return Number(value);
      },
    });
    assert.deepEqual(result.units, []);
    assert.deepEqual(calls, [["integer", "7"], ["bigint", "9"]]);
    assert.deepEqual({ n: result.value.n, m: (result.value.log as { m: unknown }).m }, { n: 7, m: 9 });
  });

  test("a dbType conversion that fails is a unit at dbType and the value comes back as received", () => {
    const schema = { type: "object", properties: { n: { dbType: "integer" } } };
    const value = { n: "x" };
    const result = checkValue(schema, value as never, {
      validator,
      codec,
      input: "json",
      convertDbType: () => {
        throw new CrudError("INVALID_INPUT", "not an integer");
      },
    });
    assert.deepEqual(result.units, [{ instanceLocation: "/n", keywordLocation: "/properties/n/dbType", error: "not an integer" }]);
    assert.equal(result.value, value);
  });

  test("without convertDbType the dbType values are left alone", () => {
    const value = { n: "7" };
    const result = checkValue({ type: "object", properties: { n: { dbType: "integer" } } }, value as never, { validator, codec, input: "json" });
    assert.deepEqual(result.units, []);
    assert.deepEqual(result.value, value);
  });

  test("refCollection is checked on the plain form of the converted value (second pass)", () => {
    const schema = { type: "object", properties: { owner: { estype: "rel", refCollection: "users" } } };
    const good = checkValue(schema, { owner: { $rel: { collection: "users", id: "ann" } } } as never, { validator, codec, input: "json" });
    assert.deepEqual(good.units, []);
    assert.ok(good.value.owner instanceof Rel);
    const bad = checkValue(schema, { owner: new Rel({ collection: "orders", id: "o1" }) } as never, { validator, codec, input: "ecson" });
    assert.ok(bad.units.some((unit) => unit.keywordLocation.endsWith("/refCollection")));
  });

  test("never throws for a value that breaks the schema, whatever the strictness: it has no policy", () => {
    const result = checkValue({ type: "object", required: ["a"], properties: { a: { type: "string" } } }, {} as never, { validator, codec, input: "json" });
    assert.equal(result.units.length, 1);
  });
});
