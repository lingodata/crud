import { harness, assert } from "../../../test-support/harness.ts";
import { CrudError, ID_KEY, type PrimitiveRequest, type PrimitiveResult, type Resource, type Warning } from "@crud-api/core";
import { createMemoryProvider, type MemoryProvider } from "../src/index.ts";

const { describe, test } = harness(import.meta.url);

// ---- helpers ----

function sink() {
  const warnings: Warning[] = [];
  return { warnings, warn: (w: Warning) => void warnings.push(w) };
}

async function run(p: MemoryProvider, request: PrimitiveRequest): Promise<PrimitiveResult> {
  const ctx = sink();
  return p.execute(p.prepare(request, ctx), ctx);
}

function throws(fn: () => unknown, code: string): CrudError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof CrudError, `expected CrudError, got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  throw new assert.AssertionError({ message: "expected the call to fail" });
}

async function rejects(fn: () => Promise<unknown>, code: string): Promise<CrudError> {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof CrudError, `expected CrudError, got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  throw new assert.AssertionError({ message: "expected the call to fail" });
}

const withSchema = (): MemoryProvider => createMemoryProvider({ schema: { ownSchema: { people: { name: "text", age: "integer" } } } });
const applySchema = (collection: string, properties: Record<string, unknown>): PrimitiveRequest => ({
  kind: "applySchema",
  collection,
  key: ID_KEY,
  schema: { type: "object", properties },
});
const insert = (collection: string, resources: Resource[]): PrimitiveRequest => ({ kind: "insert", collection, key: ID_KEY, resources });
const hooks = (p: MemoryProvider) => {
  assert.ok(p.schema !== undefined);
  return p.schema;
};

// ---- tests ----

describe("without the schema option (D148, D149)", () => {
  test("the provider has no schema hooks and applySchema is UNSUPPORTED", () => {
    const p = createMemoryProvider({ collections: { people: {} } });
    assert.equal(p.schema, undefined);
    throws(() => p.prepare(applySchema("people", {}), sink()), "UNSUPPORTED");
  });

  test("an empty schema option still gives the hooks, with no Collection of its own schema", async () => {
    const p = createMemoryProvider({ schema: {} });
    assert.equal(await hooks(p).ownSchema("people", {}), false);
  });
});

describe("hooks (D149)", () => {
  test("acceptsDbType: membership in the vocabulary (SCHEMA_DB_TYPE_CLIENT)", () => {
    const { acceptsDbType } = hooks(withSchema());
    for (const dbType of ["text", "integer", "number", "boolean", "timestamp", "bigint", "json"]) assert.equal(acceptsDbType(dbType, {}), true, dbType);
    for (const dbType of ["decimal", "Text", "", "varchar"]) assert.equal(acceptsDbType(dbType, { type: "string" }), false, dbType);
  });

  test("inferDbType (SCHEMA_DB_TYPE_INFER)", () => {
    const { inferDbType } = hooks(withSchema());
    assert.equal(inferDbType({ estype: "date" }), "timestamp");
    assert.equal(inferDbType({ estype: "instant" }), "timestamp");
    assert.equal(inferDbType({ type: "string", format: "date-time" }), "timestamp");
    assert.equal(inferDbType({ estype: "bigint" }), "bigint");
    assert.equal(inferDbType({ type: "integer", estype: "bigint" }), "bigint");
    assert.equal(inferDbType({ type: "string", estype: "date" }), "timestamp");
    assert.equal(inferDbType({ type: "string" }), "text");
    assert.equal(inferDbType({ type: "string", format: "date" }), "text");
    assert.equal(inferDbType({ type: "integer" }), "integer");
    assert.equal(inferDbType({ type: "number" }), "number");
    assert.equal(inferDbType({ type: "boolean" }), "boolean");
    assert.equal(inferDbType({ type: "object" }), "json");
    assert.equal(inferDbType({ type: "array" }), "json");
    assert.equal(inferDbType({}), "json");
    assert.equal(inferDbType({ type: ["string", "null"] }), "json");
  });

  test("convertValue: timestamp from an ISO 8601 date-time and from an epoch integer", () => {
    const { convertValue } = hooks(withSchema());
    const fromString = convertValue("timestamp", "2026-01-02T03:04:05.000Z");
    assert.ok(fromString instanceof Date);
    assert.equal(fromString.toISOString(), "2026-01-02T03:04:05.000Z");
    const offset = convertValue("timestamp", "2026-01-02T03:04:05+02:00") as Date;
    assert.equal(offset.toISOString(), "2026-01-02T01:04:05.000Z");
    // Years 0000 to 0099 are not 1900 to 1999: 0000 is a leap year, 1900 is not.
    assert.equal((convertValue("timestamp", "0000-02-29T00:00:00Z") as Date).toISOString(), "0000-02-29T00:00:00.000Z");
    assert.equal((convertValue("timestamp", "0099-12-31T23:59:59Z") as Date).getUTCFullYear(), 99);
    assert.throws(() => convertValue("timestamp", "0001-02-29T00:00:00Z"), (e: unknown) => e instanceof CrudError && e.code === "INVALID_INPUT");
    const epoch = convertValue("timestamp", 0);
    assert.ok(epoch instanceof Date);
    assert.equal(epoch.getTime(), 0);
    const date = new Date(5);
    assert.equal(convertValue("timestamp", date), date);
  });

  test("convertValue: timestamp failures are INVALID_INPUT", () => {
    const { convertValue } = hooks(withSchema());
    for (const value of ["yesterday", "2026-01-02", "2026-02-31T00:00:00Z", "2026-13-01T00:00:00Z", 1.5, Number.NaN, new Date(Number.NaN), true, {}]) {
      throws(() => convertValue("timestamp", value), "INVALID_INPUT");
    }
  });

  test("convertValue: bigint from a digit string and from an integer number", () => {
    const { convertValue } = hooks(withSchema());
    assert.equal(convertValue("bigint", "42"), 42n);
    assert.equal(convertValue("bigint", "-7"), -7n);
    assert.equal(convertValue("bigint", "123456789012345678901234567890"), 123456789012345678901234567890n);
    assert.equal(convertValue("bigint", 42), 42n);
    assert.equal(convertValue("bigint", 5n), 5n);
    for (const value of ["4x", "", "1.5", 1.5, Number.NaN, 2 ** 60, true, {}]) throws(() => convertValue("bigint", value), "INVALID_INPUT");
  });

  test("convertValue: the other dbTypes keep a value of their type, null stays null, anything else is INVALID_INPUT", () => {
    const { convertValue } = hooks(withSchema());
    assert.equal(convertValue("text", "a"), "a");
    assert.equal(convertValue("integer", 3), 3);
    assert.equal(convertValue("number", 1.5), 1.5);
    assert.equal(convertValue("boolean", false), false);
    const json = { a: [1, { b: null }] };
    assert.equal(convertValue("json", json), json);
    for (const dbType of ["text", "integer", "number", "boolean", "timestamp", "bigint", "json"]) assert.equal(convertValue(dbType, null), null, dbType);
    throws(() => convertValue("text", 1), "INVALID_INPUT");
    throws(() => convertValue("integer", 1.5), "INVALID_INPUT");
    throws(() => convertValue("integer", "1"), "INVALID_INPUT");
    throws(() => convertValue("number", "1"), "INVALID_INPUT");
    throws(() => convertValue("number", Number.NaN), "INVALID_INPUT");
    throws(() => convertValue("boolean", "true"), "INVALID_INPUT");
    throws(() => convertValue("decimal", 1), "INVALID_INPUT");
  });

  test("ownSchema is true only for the listed Collections, which exist from the start", async () => {
    const p = createMemoryProvider({ schema: { ownSchema: { people: { name: "text" } } }, collections: { notes: {} } });
    assert.equal(await hooks(p).ownSchema("people", {}), true);
    assert.equal(await hooks(p).ownSchema("notes", {}), false);
    assert.equal(await hooks(p).ownSchema("nothing", {}), false);
    assert.deepEqual(await p.listCollections?.({}), ["notes", "people"]);
    assert.deepEqual(await p.collection("people", {}), { slug: "people", key: ID_KEY });
    assert.deepEqual(p.testing.snapshot("people"), []);
  });

  test("a listed Collection keeps the options of collections", async () => {
    const p = createMemoryProvider({ schema: { ownSchema: { people: {} } }, collections: { people: { atomic: true } } });
    assert.equal((await p.collection("people", {}))?.atomic, true);
  });

  test("an unknown dbType in the option is a programming error", () => {
    assert.throws(() => createMemoryProvider({ schema: { ownSchema: { people: { name: "varchar" } } } }), RangeError);
  });

  test("deriveSchema builds the schema from the columns (SCHEMA_DERIVE), null for any other Collection", async () => {
    const p = createMemoryProvider({
      schema: { ownSchema: { people: { name: "text", age: "integer", score: "number", active: "boolean", born: "timestamp", views: "bigint", extra: "json" } } },
      collections: { notes: {} },
    });
    const derived = (await hooks(p).deriveSchema?.("people", {})) ?? null;
    assert.deepEqual(derived, {
      type: "object",
      properties: {
        _id: { type: "string", dbType: "text" },
        name: { type: "string", dbType: "text" },
        age: { type: "integer", dbType: "integer" },
        score: { type: "number", dbType: "number" },
        active: { type: "boolean", dbType: "boolean" },
        born: { type: "string", format: "date-time", dbType: "timestamp" },
        views: { estype: "bigint", dbType: "bigint" },
        extra: { dbType: "json" },
      },
    });
    assert.equal(await hooks(p).deriveSchema?.("notes", {}), null);
    assert.equal(await hooks(p).deriveSchema?.("nothing", {}), null);
  });

  test("deriveSchema keeps a column named __proto__ as an own property", async () => {
    const p = createMemoryProvider({ schema: { ownSchema: { people: JSON.parse('{"__proto__":"text"}') as Record<string, string> } } });
    const derived = (await hooks(p).deriveSchema?.("people", {})) as { properties: Record<string, unknown> };
    assert.ok(Object.hasOwn(derived.properties, "__proto__"));
    assert.equal(Object.getPrototypeOf(derived.properties), Object.prototype);
    assert.deepEqual(Object.keys(derived.properties), ["_id", "__proto__"]);
  });

  test("a derived property infers back its own dbType", async () => {
    const p = createMemoryProvider({ schema: { ownSchema: { people: { a: "text", b: "integer", c: "number", d: "boolean", e: "timestamp", f: "bigint", g: "json" } } } });
    const properties = ((await hooks(p).deriveSchema?.("people", {}))?.properties ?? {}) as Record<string, Record<string, unknown>>;
    for (const [field, property] of Object.entries(properties)) {
      const { dbType, ...described } = property;
      assert.equal(hooks(p).inferDbType(described), dbType, field);
    }
  });
});

describe("applySchema (SCHEMA_SOURCE_APPLY, SCHEMA_SOURCE_INCOMPATIBLE, D149)", () => {
  test("prepare is the dry run: an unknown dbType is SCHEMA_INCOMPATIBLE", () => {
    const p = withSchema();
    throws(() => p.prepare(applySchema("people", { name: { type: "string", dbType: "varchar" } }), sink()), "SCHEMA_INCOMPATIBLE");
    p.prepare(applySchema("people", { name: { type: "string", dbType: "text" }, note: { type: "string" } }), sink());
  });

  test("prepare refuses a Collection without a schema of its own (UNSUPPORTED)", () => {
    const p = createMemoryProvider({ schema: { ownSchema: { people: {} } }, collections: { notes: {} } });
    throws(() => p.prepare(applySchema("notes", {}), sink()), "UNSUPPORTED");
  });

  test("execute accepts a compatible change: new column, changed type, dropped column", async () => {
    const p = withSchema();
    await run(p, insert("people", [{ _id: "a", name: "Ann", age: 3, extra: "x" }, { _id: "b", name: null }, { _id: "c" }]));
    const result = await run(
      p,
      applySchema("people", {
        _id: { type: "string", dbType: "text" },
        name: { type: "string", dbType: "text" },
        age: { type: "number", dbType: "number" }, // integer values are numbers
        extra: { dbType: "json" }, // new column, any value
        nothing: { type: "string", dbType: "text" }, // new column nobody has
      }),
    );
    assert.deepEqual(result, { kind: "applySchema" });
    assert.deepEqual(await p.schema?.deriveSchema?.("people", {}), {
      type: "object",
      properties: {
        _id: { type: "string", dbType: "text" },
        name: { type: "string", dbType: "text" },
        age: { type: "number", dbType: "number" },
        extra: { dbType: "json" },
        nothing: { type: "string", dbType: "text" },
      },
    });
    assert.equal(p.testing.snapshot("people")?.length, 3);
  });

  test("execute refuses a column change the stored values do not satisfy, and changes nothing", async () => {
    const p = withSchema();
    await run(p, insert("people", [{ _id: "a", name: "Ann", age: 3 }]));
    const before = await p.schema?.deriveSchema?.("people", {});
    const error = await rejects(() => run(p, applySchema("people", { name: { type: "string", dbType: "text" }, age: { type: "boolean", dbType: "boolean" } })), "SCHEMA_INCOMPATIBLE");
    assert.equal(error.rule, "SCHEMA_SOURCE_INCOMPATIBLE");
    assert.deepEqual(await p.schema?.deriveSchema?.("people", {}), before);
    assert.deepEqual(p.testing.snapshot("people"), [{ _id: "a", name: "Ann", age: 3 }]);
  });

  test("a new column is checked as well; an unchanged column is not", async () => {
    const p = withSchema();
    p.testing.seed("people", [{ _id: "a", name: 7, born: "2026" }]); // `name` already violates its own column: not re-checked
    await rejects(() => run(p, applySchema("people", { name: { dbType: "text" }, born: { dbType: "timestamp" } })), "SCHEMA_INCOMPATIBLE");
    await run(p, applySchema("people", { name: { type: "string", dbType: "text" }, age: { type: "integer", dbType: "integer" }, born: { dbType: "text" } }));
  });

  test("values are matched by dbType: timestamp is a Date, bigint a bigint, integer a safe integer", async () => {
    const p = createMemoryProvider({ schema: { ownSchema: { events: {} } } });
    p.testing.seed("events", [{ _id: "a", at: new Date(0), big: 1n, n: 2, f: 1.5, flag: true, o: { x: 1 } }]);
    for (const [field, dbType, ok] of [
      ["at", "timestamp", true],
      ["at", "text", false],
      ["big", "bigint", true],
      ["big", "integer", false],
      ["n", "integer", true],
      ["n", "bigint", false],
      ["f", "number", true],
      ["f", "integer", false],
      ["flag", "boolean", true],
      ["flag", "text", false],
      ["o", "json", true],
      ["o", "text", false],
    ] as const) {
      const request = applySchema("events", { [field]: { dbType } });
      if (ok) await run(p, request);
      else await rejects(() => run(p, request), "SCHEMA_INCOMPATIBLE");
    }
  });

  test("inside a transaction a later throw rolls the columns back (D149)", async () => {
    const p = withSchema();
    const before = await p.schema?.deriveSchema?.("people", {});
    const boom = new Error("boom");
    try {
      await p.transaction!(async (tx) => {
        const ctx = sink();
        await tx.execute(tx.prepare(applySchema("people", { name: { dbType: "json" }, nick: { dbType: "text" } }), ctx), ctx);
        throw boom;
      }, {});
    } catch (error) {
      assert.equal(error, boom);
    }
    assert.deepEqual(await p.schema?.deriveSchema?.("people", {}), before);
  });

  test("inside a transaction that commits the columns stay", async () => {
    const p = withSchema();
    await p.transaction!(async (tx) => {
      const ctx = sink();
      await tx.execute(tx.prepare(applySchema("people", { nick: { dbType: "text" } }), ctx), ctx);
    }, {});
    assert.deepEqual(await p.schema?.deriveSchema?.("people", {}), { type: "object", properties: { _id: { type: "string", dbType: "text" }, nick: { type: "string", dbType: "text" } } });
  });

  test("a Collection with its own schema is not dropped when empty", async () => {
    const p = withSchema();
    assert.equal(await p.dropEmptyCollection?.("people", {}), false);
    assert.equal(await hooks(p).ownSchema("people", {}), true);
    assert.notEqual(await p.collection("people", {}), null);
  });
});

describe("fixedFields (S105, S106: FIELDS_MISSING_AS_NULL, REPR_NATIVE_STORAGE)", () => {
  const fixed = (): MemoryProvider =>
    createMemoryProvider({ schema: { ownSchema: { people: { name: "text", age: "integer" } }, fixedFields: true }, collections: { notes: {} } });
  const replace = (collection: string, id: string, resource: Resource): PrimitiveRequest => ({ kind: "replace", collection, key: ID_KEY, id, resource });

  test("a column without a value is stored and read as null; _id and _meta need no column", async () => {
    const p = fixed();
    const result = await run(p, insert("people", [{ _id: "a", name: "Ann", _meta: { version: 1 } }]));
    assert.deepEqual(result, { kind: "insert", resources: [{ _id: "a", name: "Ann", _meta: { version: 1 }, age: null }] });
    await run(p, replace("people", "a", { name: "Bo" }));
    assert.deepEqual(p.testing.snapshot("people"), [{ _id: "a", name: "Bo", age: null }]);
  });

  test("a Field without a column is UNSUPPORTED in prepare, naming the Field", () => {
    const p = fixed();
    for (const request of [insert("people", [{ _id: "a", name: "Ann" }, { _id: "b", nick: "B" }]), replace("people", "a", { nick: "B" })]) {
      const error = throws(() => p.prepare(request, sink()), "UNSUPPORTED");
      assert.equal(error.rule, "REPR_NATIVE_STORAGE");
      assert.deepEqual(error.data, { field: "nick" });
    }
    assert.deepEqual(p.testing.snapshot("people"), []);
  });

  test("a value its column cannot hold is UNSUPPORTED; null fits every column", () => {
    const p = fixed();
    for (const value of ["ten", 1.5, 3n, true, { n: 1 }]) {
      const error = throws(() => p.prepare(insert("people", [{ _id: "a", age: value }]), sink()), "UNSUPPORTED");
      assert.deepEqual(error.data, { field: "age" });
    }
    p.prepare(insert("people", [{ _id: "a", name: null, age: null }]), sink());
  });

  test("a composite key's Fields need no column", async () => {
    const p = createMemoryProvider({ schema: { ownSchema: { people: { name: "text" } }, fixedFields: true } });
    const key = { kind: "composite", paths: [["org"], ["n"]] } as const;
    p.testing.seed("people", [], { key });
    await run(p, { kind: "insert", collection: "people", key, resources: [{ org: "x", n: 1 }] });
    assert.deepEqual(p.testing.snapshot("people"), [{ org: "x", n: 1, name: null }]);
  });

  test("Collections without a schema of its own, and the option off, are unchanged", async () => {
    const p = fixed();
    await run(p, insert("notes", [{ _id: "a", anything: 1 }]));
    assert.deepEqual(p.testing.snapshot("notes"), [{ _id: "a", anything: 1 }]);
    const off = withSchema();
    await run(off, insert("people", [{ _id: "a", nick: "x" }]));
    assert.deepEqual(off.testing.snapshot("people"), [{ _id: "a", nick: "x" }]);
    assert.throws(() => createMemoryProvider({ schema: { fixedFields: "yes" as unknown as boolean } }), RangeError);
  });

  test("seed fills the columns with null and refuses nothing", () => {
    const p = fixed();
    p.testing.seed("people", [{ _id: "a", nick: "x" }]);
    assert.deepEqual(p.testing.snapshot("people"), [{ _id: "a", nick: "x", name: null, age: null }]);
  });

  test("a column added by applySchema reads null in the Resources already stored, and takes writes", async () => {
    const p = fixed();
    await run(p, insert("people", [{ _id: "a", name: "Ann", age: 3 }]));
    await run(p, applySchema("people", { name: { dbType: "text" }, age: { dbType: "integer" }, tag: { dbType: "text" } }));
    assert.deepEqual(p.testing.snapshot("people"), [{ _id: "a", name: "Ann", age: 3, tag: null }]);
    await run(p, replace("people", "a", { tag: "t" }));
    assert.deepEqual(p.testing.snapshot("people"), [{ _id: "a", tag: "t", name: null, age: null }]);
  });

  test("inside a transaction, prepare sees the columns the transaction applied", async () => {
    const p = fixed();
    await p.transaction!(async (tx) => {
      const ctx = sink();
      await tx.execute(tx.prepare(applySchema("people", { nick: { dbType: "text" } }), ctx), ctx);
      await tx.execute(tx.prepare(insert("people", [{ _id: "a", nick: "x" }]), ctx), ctx);
      throws(() => tx.prepare(insert("people", [{ _id: "b", name: "Ann" }]), ctx), "UNSUPPORTED");
    }, {});
    assert.deepEqual(p.testing.snapshot("people"), [{ _id: "a", nick: "x" }]);
  });

  test("a column removed by applySchema is dropped with its values (S108, D261); without fixedFields the values stay", async () => {
    const p = fixed();
    await run(p, insert("people", [{ _id: "a", name: "Ann", age: 3, _meta: { version: 1 } }]));
    await run(p, applySchema("people", { name: { dbType: "text" } }));
    assert.deepEqual(p.testing.snapshot("people"), [{ _id: "a", name: "Ann", _meta: { version: 1 } }]);
    throws(() => p.prepare(insert("people", [{ _id: "b", age: 1 }]), sink()), "UNSUPPORTED");
    // Rolled back with the transaction that applied it.
    await assert.rejects(
      p.transaction!(async (tx) => {
        const ctx = sink();
        await tx.execute(tx.prepare(applySchema("people", {}), ctx), ctx);
        throw new Error("rollback");
      }, {}),
      /rollback/,
    );
    assert.deepEqual(p.testing.snapshot("people"), [{ _id: "a", name: "Ann", _meta: { version: 1 } }]);
    const off = withSchema();
    await run(off, insert("people", [{ _id: "a", name: "Ann", age: 3 }]));
    await run(off, applySchema("people", { name: { dbType: "text" } }));
    assert.deepEqual(off.testing.snapshot("people"), [{ _id: "a", name: "Ann", age: 3 }]);
  });
});

describe("constraints (S106, D261: INVALID_INPUT naming the Resource, CONFLICT for an existing ID)", () => {
  const constrained = (fixedFields = true): MemoryProvider =>
    createMemoryProvider({
      schema: {
        ownSchema: { people: { name: "text", email: "text", age: "integer", org: "text" } },
        fixedFields,
        constraints: {
          people: [
            { name: "people_name_not_null", notNull: "name" },
            { name: "people_email_key", unique: ["email"] },
            { name: "people_org_name_key", unique: ["org", "name"] },
            { name: "people_age_check", check: { "@or": [{ age: null }, { age: { "@gte": 0 } }] } },
          ],
        },
      },
    });
  const replace = (id: string, resource: Resource): PrimitiveRequest => ({ kind: "replace", collection: "people", key: ID_KEY, id, resource });
  async function refused(p: MemoryProvider, request: PrimitiveRequest, id: string, constraint: string): Promise<void> {
    const error = await rejects(() => run(p, request), "INVALID_INPUT");
    assert.equal(error.rule, "REPR_NATIVE_STORAGE");
    assert.deepEqual(error.data, { id });
    assert.match(error.message, new RegExp(`the Resource ${id} does not satisfy .* constraint of its table \\(the constraint ${constraint}\\)`));
  }

  test("each kind refuses at execute, before any Resource of the write is stored, the first Resource in order named", async () => {
    const p = constrained();
    await run(p, insert("people", [{ _id: "a", name: "Ann", email: "a@x", org: "o" }]));
    // NOT NULL: a missing column reads null.
    await refused(p, insert("people", [{ _id: "b", name: "Bo" }, { _id: "c", email: "c@x" }]), "c", "people_name_not_null");
    await refused(p, insert("people", [{ _id: "b", name: null }]), "b", "people_name_not_null");
    // Unique against the stored Resources and the earlier ones of the same request; null shares nothing.
    await refused(p, insert("people", [{ _id: "b", name: "Bo", email: "a@x" }]), "b", "people_email_key");
    await refused(p, insert("people", [{ _id: "b", name: "Bo", email: "b@x" }, { _id: "c", name: "Cy", email: "b@x" }]), "c", "people_email_key");
    await refused(p, insert("people", [{ _id: "b", name: "Ann", org: "o" }]), "b", "people_org_name_key");
    await run(p, insert("people", [{ _id: "b", name: "Ann", org: "p" }, { _id: "c", name: "Ann" }, { _id: "d", name: "Ann" }]));
    // CHECK: the filter must match.
    await refused(p, insert("people", [{ _id: "e", name: "Ed", age: -1 }]), "e", "people_age_check");
    await run(p, insert("people", [{ _id: "e", name: "Ed", age: 0 }]));
    assert.deepEqual(p.testing.snapshot("people")?.map((r) => r._id), ["a", "b", "c", "d", "e"]);
  });

  test("an existing ID stays CONFLICT; a replace is checked against the other Resources, not itself", async () => {
    const p = constrained();
    await run(p, insert("people", [{ _id: "a", name: "Ann", email: "a@x" }, { _id: "b", name: "Bo", email: "b@x" }]));
    const conflict = await rejects(() => run(p, insert("people", [{ _id: "a", name: "Ann", email: "a@x" }])), "CONFLICT");
    assert.equal(conflict.rule, "RES_CONFLICT");
    await run(p, replace("a", { name: "Ann", email: "a@x", age: 4 }));
    await refused(p, replace("a", { name: "Ann", email: "b@x" }), "a", "people_email_key");
    await refused(p, replace("a", { email: "a@x" }), "a", "people_name_not_null");
    assert.deepEqual(p.testing.snapshot("people"), [
      { _id: "a", name: "Ann", email: "a@x", age: 4, org: null },
      { _id: "b", name: "Bo", email: "b@x", age: null, org: null },
    ]);
  });

  test("without fixedFields a missing Field reads null for the constraints too; seeding refuses nothing", async () => {
    const p = constrained(false);
    await refused(p, insert("people", [{ _id: "a", email: "a@x" }]), "a", "people_name_not_null");
    p.testing.seed("people", [{ _id: "a" }]);
    assert.deepEqual(p.testing.snapshot("people"), [{ _id: "a" }]);
  });

  test("a constraint on a column applySchema removes goes with it; a check constraint stays", async () => {
    const p = constrained();
    await run(p, applySchema("people", { email: { dbType: "text" }, age: { dbType: "integer" } }));
    await run(p, insert("people", [{ _id: "a", email: "a@x" }]));
    await refused(p, insert("people", [{ _id: "b", email: "a@x" }]), "b", "people_email_key");
    await refused(p, insert("people", [{ _id: "b", age: -2 }]), "b", "people_age_check");
  });

  test("constraints are checked when the provider is created (RangeError)", () => {
    const make = (constraints: unknown, ownSchema: Record<string, Record<string, string>> = { people: { name: "text" } }) => () =>
      createMemoryProvider({ schema: { ownSchema, constraints: constraints as Record<string, never[]> } });
    for (const bad of [
      { notes: [] },
      { people: {} },
      { people: [{ notNull: "name" }] },
      { people: [{ name: "x", notNull: "nick" }] },
      { people: [{ name: "x", notNull: "name", unique: ["name"] }] },
      { people: [{ name: "x", unique: [] }] },
      { people: [{ name: "x", notNull: "name" }, { name: "x", unique: ["name"] }] },
      { people: [{ name: "x", check: { name: { "@nope": 1 } } }] },
      { people: [{ name: "x", check: [] }] },
    ]) {
      assert.throws(make(bad), RangeError, JSON.stringify(bad));
    }
    make({ people: [{ name: "x", check: { name: { "@like": "A%" } } }] })();
  });
});

describe("text collations (D270, Schema SCHEMA_COLLATION_SOURCE)", () => {
  test("acceptsCollation: the three named collations, no native name", () => {
    const p = createMemoryProvider({ collections: { people: {} } });
    assert.ok(p.acceptsCollation !== undefined);
    for (const name of ["exact", "case-insensitive", "case-accent-insensitive"]) assert.equal(p.acceptsCollation(name), true, name);
    for (const name of ["notion", "postgres:C", "mongodb:en/2", "Exact"]) assert.equal(p.acceptsCollation(name), false, name);
  });

  test("schema.collation: only Collections of ownSchema, only named collations", () => {
    assert.throws(() => createMemoryProvider({ schema: { ownSchema: { people: { name: "text" } }, collation: { other: "exact" } } }), RangeError);
    assert.throws(() => createMemoryProvider({ schema: { ownSchema: { people: { name: "text" } }, collation: { people: "notion" } } }), RangeError);
  });

  test("find: the request's resolver reaches the evaluator, and sort keys carry their collation", async () => {
    const p = createMemoryProvider({ collections: { people: {} } });
    p.testing.seed("people", [{ _id: "1", name: "Ana" }, { _id: "2", name: "ana" }, { _id: "3", name: "Bia" }]);
    const find = (extra: Partial<Extract<PrimitiveRequest, { kind: "find" }>>): PrimitiveRequest => ({
      kind: "find",
      collection: "people",
      key: ID_KEY,
      filter: null,
      sort: [],
      projection: null,
      page: { kind: "offset", offset: 0, limit: null },
      count: false,
      ...extra,
    });
    const ids = (r: PrimitiveResult) => (r as Extract<PrimitiveResult, { kind: "find" }>).resources.map((x) => x._id);
    const filter = { type: "condition", path: ["name"], op: "eq", operand: "ana" } as const;
    assert.deepEqual(ids(await run(p, find({ filter }))), ["2"]);
    assert.deepEqual(ids(await run(p, find({ filter, collation: () => "case-insensitive" }))), ["1", "2"]);
    const sort = (collation?: string) => [{ path: ["name"], direction: "asc" as const, ...(collation === undefined ? {} : { collation }) }, { path: ["_id"], direction: "asc" as const }];
    assert.deepEqual(ids(await run(p, find({ sort: sort() }))), ["1", "3", "2"]);
    assert.deepEqual(ids(await run(p, find({ sort: sort("case-insensitive") }))), ["1", "2", "3"]);
    throws(() => p.prepare(find({ sort: sort("postgres:C") }), sink()), "UNSUPPORTED");
  });
});
