// Derivation (D146) and Data sources with their own schema (D148), with the schema simulation of memory (D149).
import { CrudError, type OperationRequest, type Resource } from "@crud-api/core";
import { assert, harness } from "../../../test-support/harness.ts";
import { create, failed, ID_ONLY, many, one, setup, type SetupOptions, warnings } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

/** `accounts` enforces its own schema: columns `name` (text) and `born` (timestamp). */
const OWN: SetupOptions = { memory: { schema: { ownSchema: { accounts: { name: "text", born: "timestamp" } } } } };
const DERIVED = {
  type: "object",
  properties: {
    _id: { type: "string", dbType: "text" },
    name: { type: "string", dbType: "text" },
    born: { type: "string", format: "date-time", dbType: "timestamp" },
  },
};
const derive = { derive: true };

describe("derivation (SCHEMA_DERIVE, D146)", () => {
  test("create with derive stores the schema the Data source builds", async () => {
    const s = setup(OWN);
    const { resource, meta } = one(await create(s, { _id: "accounts" }, derive));
    assert.deepEqual(resource.schema, DERIVED);
    assert.equal(resource.validation, "strict"); // SCHEMA_FORCED_STRICT, not sent: no Warning
    assert.deepEqual(warnings(meta), []);
    assert.deepEqual(s.stored("accounts")?.schema, DERIVED);
  });

  test("derive may come with validation, and with replaceById on a placeholder", async () => {
    const s = setup(OWN);
    const { resource, meta } = one(await s.exec({ operation: "replaceById", collection: "@schema", id: "accounts", resource: { validation: "lenient" }, params: derive }));
    assert.deepEqual(resource.schema, DERIVED);
    assert.equal(resource.validation, "strict");
    assert.deepEqual(warnings(meta), [{ code: "VALIDATION_FORCED", id: "accounts" }]);
  });

  test("derive with replaceByQuery derives each matched schema", async () => {
    const s = setup(OWN);
    const result = await s.exec({ operation: "replaceByQuery", collection: "@schema", query: { text: '{"_id":"accounts"}' }, resource: {}, params: derive });
    assert.deepEqual(many(result).resources.map((r) => r.schema), [DERIVED]);
  });

  test("a schema sent with derive is INVALID_INPUT (SCHEMA_DERIVE_NO_SCHEMA)", async () => {
    const s = setup(OWN);
    failed(await create(s, { _id: "accounts", schema: ID_ONLY }, derive), "INVALID_INPUT", "SCHEMA_DERIVE_NO_SCHEMA");
    failed(await create(s, { _id: "accounts", schema: null }, derive), "INVALID_INPUT", "SCHEMA_DERIVE_NO_SCHEMA");
  });

  test("a Collection the Data source cannot derive is UNSUPPORTED (SCHEMA_DERIVE_UNSUPPORTED)", async () => {
    failed(await create(setup(OWN), { _id: "orders" }, derive), "UNSUPPORTED", "SCHEMA_DERIVE_UNSUPPORTED");
    failed(await create(setup(), { _id: "orders" }, derive), "UNSUPPORTED", "SCHEMA_DERIVE_UNSUPPORTED"); // no hooks
  });

  test("derive: false is the same as not sending it; another value is INVALID_INPUT", async () => {
    const s = setup(OWN);
    failed(await create(s, { _id: "accounts" }, { derive: false }), "INVALID_INPUT", "SCHEMA_RESOURCE_FIELDS");
    failed(await create(s, { _id: "accounts" }, { derive: "yes" }), "INVALID_INPUT", "SCHEMA_DERIVE");
    assert.equal(s.stored("accounts"), undefined);
  });

  test("derive is not a Parameter of patch operations", async () => {
    const s = setup(OWN);
    const result = await s.exec({ operation: "patchById", collection: "@schema", id: "orders", patch: { type: "merge-patch", doc: { schema: ID_ONLY } }, params: derive });
    assert.deepEqual(warnings(one(result).meta), [{ code: "PARAM_IGNORED", parameter: "derive" }]);
  });
});

describe("Data sources with their own schema (SCHEMA_SOURCE_APPLY, SCHEMA_DB_TYPE_INFER, SCHEMA_FORCED_STRICT, D148)", () => {
  const SENT = { type: "object", properties: { _id: { type: "string" }, name: { type: "string" }, age: { type: "integer" }, born: { type: "string", format: "date-time", dbType: "timestamp" } } };
  const INFERRED = {
    type: "object",
    properties: {
      _id: { type: "string", dbType: "text" },
      name: { type: "string", dbType: "text" },
      age: { type: "integer", dbType: "integer" },
      born: { type: "string", format: "date-time", dbType: "timestamp" },
    },
  };

  test("dbType is inferred for top-level properties, stored and returned; lenient is forced to strict with VALIDATION_FORCED", async () => {
    const s = setup(OWN);
    const { resource, meta } = one(await create(s, { _id: "accounts", validation: "lenient", schema: SENT }));
    assert.deepEqual(resource.schema, INFERRED);
    assert.equal(resource.validation, "strict");
    assert.deepEqual(warnings(meta), [{ code: "VALIDATION_FORCED", id: "accounts" }]);
    assert.deepEqual(s.stored("accounts")?.schema, INFERRED);
  });

  test("the schema is applied to the Data source (SCHEMA_SOURCE_APPLY)", async () => {
    const s = setup(OWN);
    one(await create(s, { _id: "accounts", schema: SENT }));
    assert.deepEqual(await s.provider.schema?.deriveSchema?.("accounts", {}), INFERRED);
  });

  test("a change the Data source cannot apply rolls the system write back (SCHEMA_SOURCE_INCOMPATIBLE)", async () => {
    const s = setup({ ...OWN, seed: { accounts: [{ _id: "a1", name: "Ana", age: "old" }] } });
    failed(await create(s, { _id: "accounts", schema: SENT }), "SCHEMA_INCOMPATIBLE", "SCHEMA_SOURCE_INCOMPATIBLE");
    assert.equal(s.stored("accounts"), undefined);
    assert.deepEqual(await s.provider.schema?.deriveSchema?.("accounts", {}), DERIVED);
    assert.deepEqual(one(await s.exec({ operation: "get", collection: "@schema", id: "accounts" })).resource, { _id: "accounts", schema: null });
  });

  test("a change of a registered schema the Data source cannot apply keeps the stored one", async () => {
    const s = setup(OWN);
    one(await create(s, { _id: "accounts", schema: ID_ONLY }));
    const before = s.stored("accounts");
    one(await s.exec({ operation: "create", collection: "accounts", resources: { _id: "a1", age: "old" } }));
    failed(await s.exec({ operation: "replaceById", collection: "@schema", id: "accounts", resource: { schema: SENT } }), "SCHEMA_INCOMPATIBLE", "SCHEMA_SOURCE_INCOMPATIBLE");
    assert.deepEqual(s.stored("accounts"), before);
  });

  /** OWN with a second own-schema Collection, `people`, and a switch that fails the writes on `@schema`. */
  function failing(seed: Record<string, Resource[]> = {}) {
    const control = { fail: false };
    const failWrites = (request: { collection: string }) => (control.fail && request.collection === "@schema" ? new CrudError("CONFLICT", "simulated failure of the system write") : undefined);
    const s = setup({ memory: { schema: { ownSchema: { accounts: { name: "text", born: "timestamp" }, people: { name: "text" } } }, failWrites }, seed });
    const columns = (collection: string) => s.provider.schema?.deriveSchema?.(collection, {});
    return { s, control, columns };
  }

  test("a system write that fails after the Data source changed undoes the Data source change (create, SCHEMA_SOURCE_APPLY)", async () => {
    const { s, control, columns } = failing();
    control.fail = true;
    failed(await create(s, { _id: "accounts", schema: SENT }), "CONFLICT");
    assert.deepEqual(await columns("accounts"), DERIVED);
    assert.equal(s.system.testing.snapshot("@schema")?.length ?? 0, 0);
  });

  test("a system write that fails after the Data source changed undoes the Data source change (replaceById)", async () => {
    const { s, control, columns } = failing();
    s.provider.testing.seed("@schema", [{ _id: "accounts", validation: "strict", schema: DERIVED, _meta: { version: 1 } }]); // registered, as derived
    const before = { stored: s.stored("accounts"), columns: await columns("accounts") };
    control.fail = true;
    const replace: OperationRequest = { operation: "replaceById", collection: "@schema", id: "accounts", resource: { schema: SENT } };
    failed(await s.exec(replace), "CONFLICT");
    assert.deepEqual(await columns("accounts"), before.columns);
    assert.deepEqual(s.stored("accounts"), before.stored);
  });

  test("a create of several schemas whose second apply fails undoes the first apply", async () => {
    const { s, columns } = failing({ people: [{ _id: "p1", name: "Ana", age: "old" }] });
    const resources = [
      { _id: "accounts", schema: SENT },
      { _id: "people", schema: { type: "object", properties: { _id: { type: "string" }, age: { type: "integer" } } } },
    ];
    failed(await s.exec({ operation: "create", collection: "@schema", resources }), "SCHEMA_INCOMPATIBLE", "SCHEMA_SOURCE_INCOMPATIBLE");
    assert.deepEqual(await columns("accounts"), DERIVED);
    assert.equal(s.system.testing.snapshot("@schema")?.length ?? 0, 0);
  });

  // Each Resource breaks the named check and the later ones, so only the order makes the expected failure.
  test("the order of the checks of D148: D142, then own schema (SCHEMA_SOURCE_APPLY), then dbType", async () => {
    const separate = setup({ ...OWN, system: {} });
    failed(await create(separate, { _id: "accounts", schema: { properties: { n: { dbType: "varchar(9)" } } } }), "INVALID_INPUT", "SCHEMA_ID_FIELD");
    failed(await create(separate, { _id: "accounts", schema: { properties: { _id: { type: "string" }, n: { dbType: "varchar(9)" } } } }), "UNSUPPORTED", "SCHEMA_SOURCE_APPLY");
    failed(await create(setup(), { _id: "orders", schema: { properties: { n: { dbType: "text" } } } }), "INVALID_INPUT", "SCHEMA_ID_FIELD");
  });

  test("a separate system storage is UNSUPPORTED before anything changes", async () => {
    const s = setup({ ...OWN, system: {} });
    failed(await create(s, { _id: "accounts", schema: SENT }), "UNSUPPORTED", "SCHEMA_SOURCE_APPLY");
    assert.equal(s.stored("accounts"), undefined);
    assert.deepEqual(await s.provider.schema?.deriveSchema?.("accounts", {}), DERIVED);
    one(await create(s, { _id: "orders", schema: ID_ONLY })); // other Collections are not affected
  });

  test("a system storage without transactions is UNSUPPORTED", async () => {
    const s = setup({ memory: { ...OWN.memory, transactions: false } });
    failed(await create(s, { _id: "accounts", schema: SENT }), "UNSUPPORTED", "SCHEMA_SOURCE_APPLY");
  });

  test("deleting the schema is UNSUPPORTED (SCHEMA_SOURCE_DELETE)", async () => {
    const s = setup(OWN);
    one(await create(s, { _id: "accounts", schema: SENT }));
    failed(await s.exec({ operation: "deleteById", collection: "@schema", id: "accounts" }), "UNSUPPORTED", "SCHEMA_SOURCE_DELETE");
    failed(await s.exec({ operation: "deleteByQuery", collection: "@schema", query: { text: "{}" } }), "UNSUPPORTED", "SCHEMA_SOURCE_DELETE");
    assert.notEqual(s.stored("accounts"), undefined);
    one(await s.exec({ operation: "deleteById", collection: "@schema", id: "orders" }));
  });

  test("Collections without their own schema keep lenient and get no inferred dbType", async () => {
    const s = setup(OWN);
    const schema = { type: "object", properties: { _id: { type: "string" }, n: { type: "integer" } } };
    const { resource } = one(await create(s, { _id: "orders", validation: "lenient", schema }));
    assert.deepEqual(resource.schema, schema);
    assert.equal(resource.validation, "lenient");
  });

  test("forceStrict forces strict for every Collection", async () => {
    const s = setup({ options: { forceStrict: true } });
    const absent = one(await create(s, { _id: "orders", schema: ID_ONLY }));
    assert.equal(absent.resource.validation, "strict");
    assert.deepEqual(warnings(absent.meta), []);
    const lenient = one(await create(s, { _id: "users", validation: "lenient", schema: ID_ONLY }));
    assert.equal(lenient.resource.validation, "strict");
    assert.deepEqual(warnings(lenient.meta), [{ code: "VALIDATION_FORCED", id: "users" }]);
  });
});
