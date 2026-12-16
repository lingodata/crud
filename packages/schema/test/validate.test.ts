// D147: validation and conversion of the Resources written to a data Collection with a registered schema.
import { createCrudServer, type OperationRequest, type OperationResult, type Resource } from "@crud-api/core";
import { createMemoryProvider, type MemoryOptions, type MemoryProvider } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";
import { relationships } from "@crud-api/relationships";
import { Rel } from "@ecson/core";
import { assert, harness } from "../../../test-support/harness.ts";
import { createCollectingConverter } from "../src/convert.ts";
import { ajvValidator, defaultRegExp, schema } from "../src/index.ts";
import { ownedValues, patternTest } from "../src/owned.ts";
import { failed, many, merge, NOW, one, warnings } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

interface Env {
  readonly provider: MemoryProvider;
  exec(request: OperationRequest): Promise<OperationResult>;
  /** The stored Resources of a data Collection. */
  stored(collection: string): Resource[];
}

/**
 * An engine with memory (with the schema hooks of D149, no Collection with its own schema), `[schema(), relationships(),
 * metadata()]`, Collections `orders`, `users` and `companies`, and the given schema registered for `orders`.
 */
async function env(registered: unknown, validation: "strict" | "lenient" = "strict", seed: readonly Resource[] = [], memory: MemoryOptions = {}): Promise<Env> {
  const provider = createMemoryProvider({ collections: { orders: {}, users: {}, companies: {} }, schema: {}, ...memory });
  provider.testing.seed("orders", seed);
  provider.testing.seed("companies", [{ _id: "acme" }]);
  provider.testing.seed("users", [{ _id: "ann" }]);
  const server = createCrudServer({ provider, extensions: [schema(), relationships(), metadata()], clock: () => NOW });
  const exec = (request: OperationRequest) => server.execute(request);
  one(await exec({ operation: "create", collection: "@schema", resources: { _id: "orders", validation, schema: registered } }));
  return { provider, exec, stored: (collection) => provider.testing.snapshot(collection) ?? [] };
}

const objectSchema = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: "object",
  properties: { _id: { type: "string" }, ...properties },
  ...extra,
});
const AGE = objectSchema({ age: { type: "integer" } });
const DATE = objectSchema({ at: { estype: "date", type: "string", format: "date-time" } });
const JSON_INPUT = { input: "json" as const };
const STRICT = { strict: { strict: true } };
const ISO = "2026-01-02T03:04:05.000Z";

const create = (e: Env, resources: Resource | Resource[], meta?: OperationRequest["meta"]) =>
  e.exec({ operation: "create", collection: "orders", resources, ...(meta !== undefined ? { meta } : {}) });
const bodies = (e: Env, collection = "orders") => e.stored(collection).map(({ _meta: _, ...rest }) => rest);

describe("strict schemas (SCHEMA_VALIDATE_WRITES, SCHEMA_STRICT, SCHEMA_VIOLATION_DETAILS)", () => {
  test("refuses a non-conforming Resource with INVALID_INPUT, data.errors and the Resource ID, and writes nothing", async () => {
    const e = await env(AGE);
    const error = failed(await create(e, { _id: "o1", age: "x" }), "INVALID_INPUT", "SCHEMA_STRICT");
    assert.deepEqual(error.data, {
      errors: [{ instanceLocation: "/age", keywordLocation: "/properties/age/type", error: "must be integer" }],
      id: "o1",
    });
    assert.deepEqual(e.stored("orders"), []);
  });

  test("writes a conforming Resource", async () => {
    const e = await env(AGE);
    const { meta } = one(await create(e, { _id: "o1", age: 3 }));
    assert.deepEqual(meta.warnings, []);
    assert.deepEqual(bodies(e), [{ _id: "o1", age: 3 }]);
  });

  test("a create of several Resources with one non-conforming writes none of them (Base 4.7)", async () => {
    const e = await env(AGE);
    failed(await create(e, [{ _id: "o1", age: 1 }, { _id: "o2", age: "x" }, { _id: "o3", age: 3 }]), "INVALID_INPUT", "SCHEMA_STRICT");
    assert.deepEqual(e.stored("orders"), []);
  });

  test("a patchByQuery that makes one matched Resource non-conforming changes none of them", async () => {
    // `o1` conforms after the patch, `o2` does not (its `label` is not a string): neither is written.
    const e = await env(objectSchema({ age: { type: "integer" }, label: { type: "string" } }), "strict", [{ _id: "o1", age: 1 }, { _id: "o2", age: 2, label: 3 }]);
    const before = e.stored("orders");
    const error = failed(await e.exec({ operation: "patchByQuery", collection: "orders", query: { format: "text/vnd.unquery.sql", text: "age >= 1" }, patch: merge({ age: 10 }) }), "INVALID_INPUT", "SCHEMA_STRICT");
    assert.equal((error.data as { id: string }).id, "o2");
    assert.deepEqual(e.stored("orders"), before);
  });

  test("validates the Resource after the patch, without _meta", async () => {
    const e = await env(objectSchema({ age: { type: "integer" } }, { additionalProperties: false }), "strict", [{ _id: "o1", age: "x" }]);
    // The stored Resource does not conform; the patch makes it conform, and `_meta` is never validated.
    one(await e.exec({ operation: "patchById", collection: "orders", id: "o1", patch: merge({ age: 4 }) }));
    assert.ok(Object.hasOwn(e.stored("orders")[0] as Resource, "_meta"));
    const { resource } = one(await e.exec({ operation: "patchById", collection: "orders", id: "o1", patch: merge({ age: 5 }) }));
    assert.equal(resource.age, 5);
    const error = failed(await e.exec({ operation: "patchById", collection: "orders", id: "o1", patch: merge({ extra: 1 }) }), "INVALID_INPUT", "SCHEMA_STRICT");
    assert.deepEqual((error.data as { errors: { keywordLocation: string }[] }).errors.map((u) => u.keywordLocation), ["/additionalProperties"]);
    // replace and clone are validated too
    failed(await e.exec({ operation: "replaceById", collection: "orders", id: "o1", resource: { age: "y" } }), "INVALID_INPUT", "SCHEMA_STRICT");
    failed(await e.exec({ operation: "clone", collection: "orders", id: "o1", patch: merge({ age: "z" }) }), "INVALID_INPUT", "SCHEMA_STRICT");
  });

  test("a registered schema the validator cannot compile (seeded) fails the write with INTERNAL and writes nothing (D147 amended)", async () => {
    const provider = createMemoryProvider({ collections: { orders: {} } });
    const bad = objectSchema({ n: { type: "string", pattern: "(" } });
    provider.testing.seed("@schema", [{ _id: "orders", validation: "strict", schema: bad, _meta: { version: 1 } }]);
    const server = createCrudServer({ provider, extensions: [schema(), metadata()], clock: () => NOW });
    const error = failed(await server.execute({ operation: "create", collection: "orders", resources: { _id: "o1", n: "x" } }), "INTERNAL", "SCHEMA_VALIDATE_WRITES");
    assert.match(error.message, /orders/);
    assert.match(error.message, /cannot be compiled/);
    assert.deepEqual(provider.testing.snapshot("orders") ?? [], []);
  });

  test("a registered schema whose recursion branches (seeded) fails the write with INTERNAL and writes nothing (SCHEMA_RECURSION_BRANCHING, D326)", async () => {
    const provider = createMemoryProvider({ collections: { orders: {} } });
    const node = { type: "object", properties: { child: { allOf: [{ $ref: "#/$defs/node" }, { $ref: "#/$defs/node" }] } } };
    const bad = { ...objectSchema({ child: { $ref: "#/$defs/node" } }), $defs: { node } };
    provider.testing.seed("@schema", [{ _id: "orders", validation: "strict", schema: bad, _meta: { version: 1 } }]);
    const server = createCrudServer({ provider, extensions: [schema(), metadata()], clock: () => NOW });
    const error = failed(await server.execute({ operation: "create", collection: "orders", resources: { _id: "o1" } }), "INTERNAL", "SCHEMA_VALIDATE_WRITES");
    assert.match(String((error.cause as Error)?.message), /SCHEMA_RECURSION_BRANCHING/);
    assert.deepEqual(provider.testing.snapshot("orders") ?? [], []);
  });
});

describe("lenient schemas (SCHEMA_LENIENT, SCHEMA_VIOLATION_DETAILS)", () => {
  test("writes a non-conforming Resource with one SCHEMA_VIOLATION per output unit", async () => {
    const e = await env(objectSchema({ age: { type: "integer" }, name: { type: "string" } }), "lenient");
    const { meta } = one(await create(e, { _id: "o1", age: "x", name: 2 }));
    assert.deepEqual(warnings(meta), [
      { code: "SCHEMA_VIOLATION", instance: "/age", keyword: "/properties/age/type", id: "o1" },
      { code: "SCHEMA_VIOLATION", instance: "/name", keyword: "/properties/name/type", id: "o1" },
    ]);
    assert.deepEqual(meta.warnings.map((w) => w.message), ["must be integer", "must be string"]);
    assert.deepEqual(bodies(e), [{ _id: "o1", age: "x", name: 2 }]);
  });

  test("under the strict preference, fails with STRICT_WARNINGS and writes nothing", async () => {
    const e = await env(AGE, "lenient");
    failed(await create(e, { _id: "o1", age: "x" }, STRICT), "STRICT_WARNINGS");
    assert.deepEqual(e.stored("orders"), []);
  });
});

describe("estype (SCHEMA_ESTYPE_VALIDATE, SCHEMA_VALUE_CONVERSION)", () => {
  test("accepts the plain JSON form and the ECSON form from a plain JSON body and stores a Date", async () => {
    const e = await env(DATE);
    one(await create(e, [{ _id: "o1", at: ISO }, { _id: "o2", at: { $date: ISO } }], JSON_INPUT));
    assert.deepEqual(bodies(e), [
      { _id: "o1", at: new Date(ISO) },
      { _id: "o2", at: new Date(ISO) },
    ]);
  });

  test("with ECSON input, a Date validates through the ECSON branch", async () => {
    const e = await env(DATE);
    const { meta } = one(await create(e, { _id: "o1", at: new Date(ISO) }));
    assert.deepEqual(meta.warnings, []);
    assert.deepEqual(bodies(e), [{ _id: "o1", at: new Date(ISO) }]);
  });

  test("converts values under arrays and patch results", async () => {
    const e = await env(objectSchema({ days: { type: "array", items: { estype: "date" } } }), "strict", [{ _id: "o1", days: [new Date(0)] }]);
    one(await e.exec({ operation: "patchById", collection: "orders", id: "o1", patch: { type: "json-patch", ops: [{ op: "add", path: "/days/-", value: ISO }] }, meta: JSON_INPUT }));
    assert.deepEqual(bodies(e), [{ _id: "o1", days: [new Date(0), new Date(ISO)] }]);
  });

  test("a $date object in a Field without estype stays FIELDS_NO_PREFIXES", async () => {
    const e = await env(objectSchema({ at: { estype: "date" } }), "lenient");
    failed(await create(e, { _id: "o1", note: { $date: ISO } }, JSON_INPUT), "INVALID_INPUT", "FIELDS_NO_PREFIXES");
    assert.deepEqual(e.stored("orders"), []);
  });

  test("strict: a value that cannot be converted is a violation at the estype keyword", async () => {
    const e = await env(objectSchema({ at: { estype: "date" } }));
    const error = failed(await create(e, { _id: "o1", at: "not a date" }, JSON_INPUT), "INVALID_INPUT", "SCHEMA_STRICT");
    const units = (error.data as { errors: { instanceLocation: string; keywordLocation: string; error: string }[] }).errors;
    assert.deepEqual(units.map(({ error: _, ...unit }) => unit), [{ instanceLocation: "/at", keywordLocation: "/properties/at/estype" }]);
    assert.match(units[0]?.error ?? "", /date/);
    assert.deepEqual(e.stored("orders"), []);
  });

  test("the keywordLocation of a conversion failure follows properties and items", async () => {
    const e = await env(objectSchema({ log: { type: "object", properties: { days: { type: "array", items: { estype: "date" } } } } }));
    const error = failed(await create(e, { _id: "o1", log: { days: [ISO, "x"] } }, JSON_INPUT), "INVALID_INPUT", "SCHEMA_STRICT");
    const units = (error.data as { errors: { instanceLocation: string; keywordLocation: string }[] }).errors;
    assert.deepEqual(units.map((u) => [u.instanceLocation, u.keywordLocation]), [["/log/days/1", "/properties/log/properties/days/items/estype"]]);
  });

  test("lenient: only the value that cannot be converted is stored as received, the others converted", async () => {
    const e = await env(objectSchema({ at: { estype: "date" }, b: { estype: "date" } }), "lenient");
    const { meta } = one(await create(e, { _id: "o1", at: "not a date", b: ISO }, JSON_INPUT));
    assert.deepEqual(warnings(meta), [{ code: "SCHEMA_VIOLATION", instance: "/at", keyword: "/properties/at/estype", id: "o1" }]);
    assert.deepEqual(bodies(e), [{ _id: "o1", at: "not a date", b: new Date(ISO) }]);
  });

  test("every value that cannot be converted is reported, each kept as received; the others are converted", async () => {
    const schemaOf = objectSchema({ a: { estype: "date" }, b: { estype: "date" }, c: { estype: "date" }, days: { type: "array", items: { estype: "date" } }, n: { dbType: "integer" }, m: { dbType: "integer" } });
    const sent = { _id: "o1", a: "bad", b: { $date: ISO }, c: "worse", days: ["x", ISO], n: "abc", m: "def" };
    const lenient = await env(schemaOf, "lenient");
    const { meta } = one(await create(lenient, sent, JSON_INPUT));
    assert.deepEqual(warnings(meta).map((w) => [w.instance, w.keyword]), [
      ["/a", "/properties/a/estype"],
      ["/c", "/properties/c/estype"],
      ["/days/0", "/properties/days/items/estype"],
      ["/n", "/properties/n/dbType"],
      ["/m", "/properties/m/dbType"],
    ]);
    assert.deepEqual(bodies(lenient), [{ _id: "o1", a: "bad", b: new Date(ISO), c: "worse", days: ["x", new Date(ISO)], n: "abc", m: "def" }]);
    const strict = await env(schemaOf, "strict");
    const error = failed(await create(strict, sent, JSON_INPUT), "INVALID_INPUT", "SCHEMA_STRICT");
    assert.equal((error.data as { errors: unknown[] }).errors.length, 5);
    assert.deepEqual(strict.stored("orders"), []);
  });

  test("the conversion is linear: 4000 values that cannot be converted are all reported quickly (D147 amended)", async () => {
    const e = await env(objectSchema({ xs: { type: "array", items: { estype: "date" } } }), "strict");
    const xs = Array.from({ length: 4000 }, (_, i) => (i === 1 ? ISO : `bad ${i}`));
    const started = performance.now();
    const error = failed(await create(e, { _id: "o1", xs }, JSON_INPUT), "INVALID_INPUT", "SCHEMA_STRICT");
    const elapsed = performance.now() - started;
    const units = (error.data as { errors: { instanceLocation: string; keywordLocation: string }[] }).errors;
    const conversion = units.filter((u) => u.keywordLocation === "/properties/xs/items/estype");
    assert.equal(conversion.length, 3999);
    assert.deepEqual(conversion.slice(0, 2).map((u) => u.instanceLocation), ["/xs/0", "/xs/2"]);
    assert.ok(elapsed < 2000, `took ${Math.round(elapsed)} ms`);
  });

  test("lenient: a dbType failure does not undo the conversion of another Field", async () => {
    const e = await env(objectSchema({ at: { estype: "date" }, n: { dbType: "integer" } }), "lenient");
    const { meta } = one(await create(e, { _id: "o1", at: { $date: ISO }, n: "abc" }, JSON_INPUT));
    assert.deepEqual(warnings(meta), [{ code: "SCHEMA_VIOLATION", instance: "/n", keyword: "/properties/n/dbType", id: "o1" }]);
    assert.deepEqual(bodies(e), [{ _id: "o1", at: new Date(ISO), n: "abc" }]);
  });

  test("the keywordLocation of a conversion failure behind $ref or anyOf is the last subschema reached", async () => {
    const e = await env({ ...objectSchema({ at: { $ref: "#/$defs/when" }, either: { anyOf: [{ estype: "date" }, { type: "integer" }] } }), $defs: { when: { estype: "date" } } }, "lenient");
    const { meta } = one(await create(e, { _id: "o1", at: "bad", either: "bad" }, JSON_INPUT));
    assert.deepEqual(warnings(meta).map((w) => [w.instance, w.keyword]), [
      ["/at", "/properties/at"],
      ["/either", "/properties/either"],
    ]);
  });

  test("the keywordLocation of a conversion failure follows patternProperties before additionalProperties", async () => {
    const e = await env(objectSchema({}, { patternProperties: { "^d_": { estype: "date" } }, additionalProperties: { estype: "bigint" } }), "lenient");
    const { meta } = one(await create(e, { _id: "o1", d_1: "bad" }, JSON_INPUT));
    assert.deepEqual(warnings(meta).map((w) => w.keyword), ["/patternProperties/^d_/estype"]);
  });

  test("a Resource without a string Resource ID gets no id in its Warnings nor in the error data", async () => {
    const memory: MemoryOptions = { generator: "provider" };
    const lenient = await env(AGE, "lenient", [], memory);
    assert.deepEqual(warnings(one(await create(lenient, { age: "x" })).meta), [{ code: "SCHEMA_VIOLATION", instance: "/age", keyword: "/properties/age/type" }]);
    const strict = await env(AGE, "strict", [], memory);
    const error = failed(await create(strict, { age: "x" }), "INVALID_INPUT", "SCHEMA_STRICT");
    assert.equal(Object.hasOwn(error.data as object, "id"), false);
  });

  test("lenient: an unconverted value with a $ name is FIELDS_NO_PREFIXES", async () => {
    const e = await env(objectSchema({ at: { estype: "date" } }), "lenient");
    failed(await create(e, { _id: "o1", at: { $date: "not a date" } }, JSON_INPUT), "INVALID_INPUT", "FIELDS_NO_PREFIXES");
    assert.deepEqual(e.stored("orders"), []);
  });

  test("an unconverted value with a $ name from a patch is INVALID_PATCH", async () => {
    const e = await env(objectSchema({ at: { estype: "date" } }), "lenient", [{ _id: "o1" }]);
    failed(
      await e.exec({ operation: "patchById", collection: "orders", id: "o1", patch: merge({ at: { $date: "nope" } }), meta: JSON_INPUT }),
      "INVALID_PATCH",
      "FIELDS_NO_PREFIXES",
    );
  });
});

describe("refCollection (SCHEMA_REF_COLLECTION, SCHEMA_ESTYPE_TYPE)", () => {
  const COMPANY = objectSchema({ company: { estype: "rel", type: "object", refCollection: "companies" } });

  test("accepts a reference to the Collection in both forms and stores a reference", async () => {
    const e = await env(COMPANY);
    one(await create(e, { _id: "o1", company: { collection: "companies", id: "acme" } }, JSON_INPUT));
    one(await create(e, { _id: "o2", company: new Rel({ collection: "companies", id: "acme" }) }));
    for (const resource of e.stored("orders")) assert.ok(resource.company instanceof Rel);
  });

  test("refuses a reference to another Collection in its plain form", async () => {
    const e = await env(COMPANY);
    const error = failed(await create(e, { _id: "o1", company: { collection: "users", id: "ann" } }, JSON_INPUT), "INVALID_INPUT", "SCHEMA_STRICT");
    const units = (error.data as { errors: { keywordLocation: string }[] }).errors;
    assert.ok(units.some((u) => u.keywordLocation.endsWith("/refCollection")), JSON.stringify(units));
  });

  test("refuses a reference to another Collection in its ECSON form", async () => {
    const e = await env(COMPANY);
    const error = failed(await create(e, { _id: "o1", company: new Rel({ collection: "users", id: "ann" }) }), "INVALID_INPUT", "SCHEMA_STRICT");
    const units = (error.data as { errors: { instanceLocation: string; keywordLocation: string }[] }).errors;
    assert.deepEqual(units.map((u) => [u.instanceLocation, u.keywordLocation]), [["/company", "/properties/company/oneOf/1/allOf/0/refCollection"]]);
  });

  // SCHEMA_REF_COLLECTION: every internal reference, whatever form it arrived in: plain in a plain JSON body, ECSON in a
  // plain JSON body, ECSON (a host `Rel`) in an ECSON body; one reference, `ids`, and an array of collection objects.
  const LOOSE = objectSchema({ company: { estype: "rel", refCollection: "companies" } });
  const REF_KEYWORD = "/properties/company/oneOf/1/allOf/0/refCollection";
  const shapes: [string, unknown, unknown][] = [
    ["one reference", { collection: "companies", id: "acme" }, { collection: "users", id: "ann" }],
    ["ids", { collection: "companies", ids: ["acme", "initech"] }, { collection: "users", ids: ["ann", "bob"] }],
    ["an array", [{ collection: "companies", id: "acme" }, { collection: "companies", id: "initech" }], [{ collection: "companies", id: "acme" }, { collection: "users", id: "ann" }]],
  ];
  const forms: [string, (value: unknown) => unknown, OperationRequest["meta"] | undefined][] = [
    ["plain form, plain JSON body", (value) => value, JSON_INPUT],
    ["ECSON form, plain JSON body", (value) => ({ $rel: value }), JSON_INPUT],
    ["ECSON form, ECSON body", (value) => new Rel(value), undefined],
  ];
  for (const [shape, good, bad] of shapes) {
    for (const [form, wrap, meta] of forms) {
      test(`${shape}, ${form}: accepted for the Collection, refused (strict) or reported (lenient) for another`, async () => {
        const strict = await env(LOOSE);
        assert.deepEqual(one(await create(strict, { _id: "o1", company: wrap(good) }, meta)).meta.warnings, []);
        assert.ok(strict.stored("orders")[0]?.company instanceof Rel);
        const error = failed(await create(strict, { _id: "o2", company: wrap(bad) }, meta), "INVALID_INPUT", "SCHEMA_STRICT");
        const units = (error.data as { errors: { instanceLocation: string; keywordLocation: string }[] }).errors;
        // The plain form also fails the ECSON branch of the `oneOf` (units of the `basic` output format); the ECSON forms
        // only through the second pass. Either way the refCollection unit is reported once.
        const onRef = (keyword: unknown) => String(keyword).endsWith("/refCollection");
        assert.deepEqual(units.filter((u) => onRef(u.keywordLocation)).map((u) => [u.instanceLocation, u.keywordLocation]), [["/company", REF_KEYWORD]]);
        if (form !== "plain form, plain JSON body") assert.equal(units.length, 1);
        assert.equal(strict.stored("orders").length, 1);
        const lenient = await env(LOOSE, "lenient");
        const reported = warnings(one(await create(lenient, { _id: "o2", company: wrap(bad) }, meta)).meta);
        assert.deepEqual(reported.filter((w) => onRef(w.keyword)), [{ code: "SCHEMA_VIOLATION", instance: "/company", keyword: REF_KEYWORD, id: "o2" }]);
        assert.equal(reported.length, units.length);
        assert.ok(lenient.stored("orders")[0]?.company instanceof Rel);
      });
    }
  }

  test("strict: 123 without type is refused, as a value that cannot be converted", async () => {
    const e = await env(LOOSE);
    const error = failed(await create(e, { _id: "o1", company: 123 }, JSON_INPUT), "INVALID_INPUT", "SCHEMA_STRICT");
    const units = (error.data as { errors: { instanceLocation: string; keywordLocation: string }[] }).errors;
    assert.deepEqual(units.map((u) => [u.instanceLocation, u.keywordLocation]), [["/company", "/properties/company/estype"]]);
    assert.deepEqual(e.stored("orders"), []);
  });

  test("without type the validator accepts 123, with type: object it refuses it; 123 never converts to a reference", async () => {
    // SCHEMA_ESTYPE_TYPE: without `type` the plain branch is `{ refCollection }` alone, which 123 passes; the value is
    // still not a reference, so its conversion fails (SCHEMA_VALUE_CONVERSION) and the write is lenient here.
    const loose = await env(objectSchema({ company: { estype: "rel", refCollection: "companies" } }), "lenient");
    const { meta } = one(await create(loose, { _id: "o1", company: 123 }, JSON_INPUT));
    assert.deepEqual(warnings(meta), [{ code: "SCHEMA_VIOLATION", instance: "/company", keyword: "/properties/company/estype", id: "o1" }]);
    assert.deepEqual(bodies(loose), [{ _id: "o1", company: 123 }]);
    const typed = await env(COMPANY, "lenient");
    const keywords = warnings(one(await create(typed, { _id: "o1", company: 123 }, JSON_INPUT)).meta).map((w) => w.keyword);
    assert.ok(keywords.includes("/properties/company/oneOf/1/allOf/0/type"), JSON.stringify(keywords));
    assert.ok(keywords.includes("/properties/company/estype"), JSON.stringify(keywords));
  });
});

describe("dbType without estype and Fields without either (SCHEMA_VALUE_NO_ESTYPE)", () => {
  test("dbType timestamp converts a string through the provider's hook", async () => {
    const e = await env(objectSchema({ at: { type: "string", dbType: "timestamp" }, log: { type: "object", properties: { n: { dbType: "bigint" } } } }));
    one(await create(e, { _id: "o1", at: ISO, log: { n: "12" } }, JSON_INPUT));
    assert.deepEqual(bodies(e), [{ _id: "o1", at: new Date(ISO), log: { n: 12n } }]);
  });

  test("a value the provider cannot convert is a violation at the dbType keyword", async () => {
    const e = await env(objectSchema({ n: { dbType: "integer" } }), "lenient");
    const { meta } = one(await create(e, { _id: "o1", n: "abc" }, JSON_INPUT));
    assert.deepEqual(warnings(meta), [{ code: "SCHEMA_VIOLATION", instance: "/n", keyword: "/properties/n/dbType", id: "o1" }]);
    assert.deepEqual(bodies(e), [{ _id: "o1", n: "abc" }]);
  });

  test("a Field with neither is stored as sent", async () => {
    const e = await env(objectSchema({ at: { type: "string" } }));
    one(await create(e, { _id: "o1", at: ISO, other: "12" }, JSON_INPUT));
    assert.deepEqual(bodies(e), [{ _id: "o1", at: ISO, other: "12" }]);
  });
});

describe("no read validation, no revalidation (SCHEMA_NO_READ_VALIDATION, SCHEMA_NO_REVALIDATION)", () => {
  test("reads of a non-conforming stored Resource report nothing", async () => {
    const e = await env(AGE, "lenient", [{ _id: "o1", age: "x" }]);
    assert.deepEqual(one(await e.exec({ operation: "get", collection: "orders", id: "o1" })).meta.warnings, []);
    assert.deepEqual(many(await e.exec({ operation: "list", collection: "orders" })).meta.warnings, []);
  });

  test("changing a schema touches no Resource", async () => {
    const e = await env(AGE, "lenient", [{ _id: "o1", age: "x", at: ISO }]);
    const before = e.stored("orders");
    one(await e.exec({ operation: "replaceById", collection: "@schema", id: "orders", resource: { validation: "strict", schema: DATE } }));
    assert.deepEqual(e.stored("orders"), before);
  });

  test("a Collection without a schema is not validated", async () => {
    const e = await env(AGE);
    one(await e.exec({ operation: "create", collection: "users", resources: { _id: "bob", age: "x" } }));
  });
});

describe("owned values (D138, D147.1)", () => {
  test("own the values under estype through properties, patternProperties, items, prefixItems, applicators and local $ref", () => {
    const owned = ownedValues({
      type: "object",
      $defs: { when: { estype: "date" } },
      properties: {
        at: { $ref: "#/$defs/when" },
        list: { type: "array", prefixItems: [{ type: "string" }], items: { estype: "bigint" } },
        either: { anyOf: [{ type: "string" }, { estype: "date" }] },
        plain: { type: "object" },
      },
      patternProperties: { "^d_": { estype: "date" } },
      additionalProperties: { allOf: [{ estype: "date" }] },
    });
    assert.ok(owned !== null);
    const yes: (string | number)[][] = [["at"], ["list", 1], ["either"], ["d_1"], ["other"]];
    for (const path of yes) assert.equal(owned(path), true, JSON.stringify(path));
    const no: (string | number)[][] = [["list"], ["list", 0], ["plain"], ["plain", "x"], ["_meta"], ["at", "x"]];
    for (const path of no) assert.equal(owned(path), false, JSON.stringify(path));
  });

  test("a $ref to the ESType definitions document states a type (DEFS_EQUIVALENT); a $ref cycle ends", () => {
    const owned = ownedValues({ $defs: { loop: { $ref: "#/$defs/loop" } }, properties: { at: { $ref: "https://lingodata.dev/estype/defs/0.1#/$defs/date" }, l: { $ref: "#/$defs/loop" } } });
    assert.ok(owned !== null);
    assert.equal(owned(["at"]), true);
    assert.equal(owned(["l"]), false);
  });

  test("a local $ref with a malformed percent-encoding is unresolved, never an error", () => {
    const owned = ownedValues({ properties: { at: { $ref: "#/%E0%A4%A" }, b: { estype: "date" } } });
    assert.ok(owned !== null);
    assert.equal(owned(["at"]), false);
    assert.equal(owned(["b"]), true);
  });

  test("patternProperties are matched with the given test, each pattern compiled once (D143 amended)", () => {
    const compiled: string[] = [];
    const matches = patternTest((pattern, flags) => {
      compiled.push(pattern);
      return new RegExp(pattern, flags);
    });
    const owned = ownedValues({ patternProperties: { "^d_": { estype: "date" }, "(": { estype: "date" } } }, matches);
    assert.ok(owned !== null);
    assert.equal(owned(["d_1"]), true);
    assert.equal(owned(["d_2"]), true);
    assert.equal(owned(["x"]), false);
    assert.deepEqual(compiled, ["^d_", "("]); // an invalid pattern matches nothing and is not compiled again
  });

  test("null without estype", () => {
    assert.equal(ownedValues({ type: "object", properties: { a: { type: "string" } } }), null);
    assert.equal(ownedValues(true), null);
  });

  test("the engine of the validator decides patternProperties for validation, owned values and conversion (D143 amended)", async () => {
    // An engine that reads "^d." as a literal prefix: it matches "d.x" but not "dx", unlike ECMAScript. The other patterns
    // (those of the meta-schemas) keep ECMAScript's meaning.
    const literal = (pattern: string, flags: string) => (pattern === "^d." ? { test: (text: string) => text.startsWith("d.") } : new RegExp(pattern, flags));
    const registered = objectSchema({}, { patternProperties: { "^d.": { estype: "date" } } });
    const run = async (extension: ReturnType<typeof schema>) => {
      const provider = createMemoryProvider({ collections: { orders: {} } });
      const server = createCrudServer({ provider, extensions: [extension, metadata()], clock: () => NOW });
      one(await server.execute({ operation: "create", collection: "@schema", resources: { _id: "orders", validation: "strict", schema: registered } }));
      one(await server.execute({ operation: "create", collection: "orders", resources: { _id: "o1", dx: ISO, "d.x": ISO }, meta: JSON_INPUT }));
      return (provider.testing.snapshot("orders") ?? []).map(({ _meta: _, ...rest }) => rest);
    };
    assert.deepEqual(await run(schema()), [{ _id: "o1", dx: new Date(ISO), "d.x": new Date(ISO) }]);
    assert.deepEqual(await run(schema({ validator: ajvValidator({ regExp: literal }) })), [{ _id: "o1", dx: ISO, "d.x": new Date(ISO) }]);
  });

  test("a local $ref with estype converts a plain JSON body's ECSON form", async () => {
    const e = await env({ ...objectSchema({ at: { $ref: "#/$defs/when" } }), $defs: { when: { estype: "date" } } });
    one(await create(e, { _id: "o1", at: { $date: ISO } }, JSON_INPUT));
    assert.deepEqual(bodies(e), [{ _id: "o1", at: new Date(ISO) }]);
  });
});

describe("the conversion walk runs once per subschema, location and value (D276)", () => {
  const matches = patternTest(defaultRegExp);
  // Each level reaches the next one three times (properties, then two allOf branches): 3^depth walks before D276.
  const branching = (leaf: Record<string, unknown>) => ({
    $defs: { T: { type: "object", properties: { c: { $ref: "#/$defs/T" }, ...leaf }, allOf: [{ $ref: "#/$defs/A" }, { $ref: "#/$defs/A" }] }, A: { properties: { c: { $ref: "#/$defs/T" } } } },
    $ref: "#/$defs/T",
  });
  const nest = (depth: number, at: (level: number) => Record<string, unknown>): Record<string, unknown> => {
    let value = at(depth);
    for (let level = depth - 1; level >= 0; level--) value = { ...at(level), c: value };
    return value;
  };
  const timed = <T>(run: () => T): T => {
    const start = Date.now();
    const out = run();
    assert.ok(Date.now() - start < 1000, `took ${Date.now() - start} ms`);
    return out;
  };

  test("a $ref that branches twice per level is walked in linear time", () => {
    const convert = createCollectingConverter(branching({}) as never, { matches });
    const value = nest(60, () => ({}));
    const { value: out, failures } = timed(() => convert(value));
    assert.equal(out, value); // nothing to convert: the input itself
    assert.deepEqual(failures, []);
  });

  test("values are converted and failures reported as when every walk ran", () => {
    const convert = createCollectingConverter(branching({ t: { estype: "bigint" } }) as never, { matches });
    const value = nest(40, (level) => ({ t: { $bigint: level % 2 === 1 ? "x" : String(level) } }));
    const { value: out, failures } = timed(() => convert(value));
    const expected = nest(40, (level) => ({ t: level % 2 === 1 ? { $bigint: "x" } : BigInt(level) }));
    assert.deepEqual(out, expected);
    assert.deepEqual(value, nest(40, (level) => ({ t: { $bigint: level % 2 === 1 ? "x" : String(level) } }))); // the input is not changed
    const paths = [...new Set(failures.map((f) => JSON.stringify(f.path)))];
    const odd = Array.from({ length: 20 }, (_, i) => 39 - 2 * i); // the deepest first, as before D276
    assert.deepEqual(paths, odd.map((level) => JSON.stringify([...Array.from({ length: level }, () => "c"), "t"])));
    for (const failure of failures) assert.equal(failure.error.code, "TYPEDEF_VALIDATE", failure.error.message);
  });

  test("a chain of subschemas that doubles at each step is walked once per subschema", () => {
    const $defs: Record<string, unknown> = { D40: { properties: { x: { estype: "bigint" } } } };
    for (let i = 0; i < 40; i++) $defs[`D${i}`] = { allOf: [{ $ref: `#/$defs/D${i + 1}` }, { $ref: `#/$defs/D${i + 1}` }] };
    const convert = createCollectingConverter({ $defs, $ref: "#/$defs/D0" } as never, { matches });
    const { value: out, failures } = timed(() => convert({ x: { $bigint: "7" } }));
    assert.deepEqual(out, { x: 7n });
    assert.deepEqual(failures, []);
  });

  test("a walk cut by the cycle guard is not reused where the guard would not cut it", () => {
    // B at /a is first reached inside A at /a (where the guard cuts A again), then directly: the second walk must run.
    const convert = createCollectingConverter({ $defs: { A: { allOf: [{ $ref: "#/$defs/B" }], properties: { n: { estype: "bigint" } } }, B: { $ref: "#/$defs/A" } }, properties: { a: { allOf: [{ $ref: "#/$defs/A" }, { $ref: "#/$defs/B" }] } } } as never, { matches });
    const { value: out, failures } = convert({ a: { n: { $bigint: "1" } } });
    assert.deepEqual(out, { a: { n: 1n } });
    assert.deepEqual(failures, []);
  });
});
