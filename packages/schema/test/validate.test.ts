// D147: validation and conversion of the Resources written to a data Collection with a registered schema.
import { createCrudServer, type OperationRequest, type OperationResult, type Resource } from "@crud-api/core";
import { createMemoryProvider, type MemoryProvider } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";
import { relationships } from "@crud-api/relationships";
import { Rel } from "@ecson/core";
import { assert, harness } from "../../../test-support/harness.ts";
import { schema } from "../src/index.ts";
import { ownedValues } from "../src/owned.ts";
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
async function env(registered: unknown, validation: "strict" | "lenient" = "strict", seed: readonly Resource[] = []): Promise<Env> {
  const provider = createMemoryProvider({ collections: { orders: {}, users: {}, companies: {} }, schema: {} });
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

  test("lenient: a value that cannot be converted is stored as received when its names allow it", async () => {
    const e = await env(objectSchema({ at: { estype: "date" }, b: { estype: "date" } }), "lenient");
    const { meta } = one(await create(e, { _id: "o1", at: "not a date", b: ISO }, JSON_INPUT));
    assert.deepEqual(warnings(meta), [{ code: "SCHEMA_VIOLATION", instance: "/at", keyword: "/properties/at/estype", id: "o1" }]);
    assert.deepEqual(bodies(e), [{ _id: "o1", at: "not a date", b: ISO }]); // as received: nothing converted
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

  test("null without estype", () => {
    assert.equal(ownedValues({ type: "object", properties: { a: { type: "string" } } }), null);
    assert.equal(ownedValues(true), null);
  });

  test("a local $ref with estype converts a plain JSON body's ECSON form", async () => {
    const e = await env({ ...objectSchema({ at: { $ref: "#/$defs/when" } }), $defs: { when: { estype: "date" } } });
    one(await create(e, { _id: "o1", at: { $date: ISO } }, JSON_INPUT));
    assert.deepEqual(bodies(e), [{ _id: "o1", at: new Date(ISO) }]);
  });
});
