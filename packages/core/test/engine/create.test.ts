// `create` and `clone` (Base 4.3; design 6.7, 6.8).
import { assert, harness } from "../../../../test-support/harness.ts";
import { CrudError } from "../../src/errors.ts";
import type { Extension } from "../../src/extensions.ts";
import type { Resource } from "../../src/types.ts";
import { codes, failed, ids, okList, ok, setup } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

const seed = { items: [{ _id: "a", n: 1, tags: ["x"] }] };
const failOn = (id: string) => (_request: unknown, resource: Resource) =>
  resource._id === id ? new CrudError("UNSUPPORTED", `cannot store ${id}`) : undefined;

describe("create", () => {
  test("SUB_RESOURCES_CREATE, RES_RESOURCES_WRITTEN, RES_WITH_IDS: one Resource, returned with its new ID", async () => {
    const { exec, snapshot } = setup({ seed });
    const r = okList(await exec({ operation: "create", collection: "items", resources: { name: "x" } }));
    assert.equal(r.resources.length, 1);
    assert.equal(typeof r.resources[0]?._id, "string");
    assert.equal(r.meta.modifiedCount, 1);
    assert.equal(r.meta.returnApplied, "representation");
    assert.equal(snapshot().length, 2);
  });
  test("RES_DETERMINISTIC_WRITES: a list is returned in Subject order", async () => {
    const { exec } = setup({ seed });
    const r = okList(await exec({ operation: "create", collection: "items", resources: [{ _id: "z" }, { _id: "m" }, { _id: "b" }] }));
    assert.deepEqual(ids(r.resources), ["z", "m", "b"]);
    assert.equal(r.meta.modifiedCount, 3);
    assert.deepEqual(r.meta.warnings, []);
  });
  test("D53: an empty list creates nothing", async () => {
    const { exec } = setup({ seed });
    const r = okList(await exec({ operation: "create", collection: "items", resources: [] }));
    assert.deepEqual(r.resources, []);
    assert.equal(r.meta.modifiedCount, 0);
  });
  test("SUB_WITH_IDS: Client IDs of an accepted kind", async () => {
    const { exec } = setup({ seed, memory: { idKinds: ["uuid-hex"] } });
    okList(await exec({ operation: "create", collection: "items", resources: { _id: "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90" } }));
    failed(await exec({ operation: "create", collection: "items", resources: { _id: "order_1" } }), "NEGOTIATION", "RES_NO_IDS");
    failed(await exec({ operation: "create", collection: "items", resources: { _id: "São Paulo" } }), "NEGOTIATION", "RES_NO_IDS");
  });
  test("ID_STRING: by default any valid string is a Client ID, Slug or not", async () => {
    const { exec, snapshot } = setup({ seed });
    okList(await exec({ operation: "create", collection: "items", resources: [{ _id: "São Paulo" }, { _id: "@home" }, { _id: "a=1&b=2" }] }));
    assert.deepEqual(ids(snapshot()), ["a", "São Paulo", "@home", "a=1&b=2"]);
  });
  test("RES_NO_IDS: a provider that does not accept Client IDs fails with NEGOTIATION", async () => {
    const { exec, snapshot } = setup({ seed, memory: { clientIds: false } });
    failed(await exec({ operation: "create", collection: "items", resources: [{ x: 1 }, { _id: "b" }] }), "NEGOTIATION", "RES_NO_IDS");
    assert.equal(snapshot().length, 1);
  });
  test("ID_INVALID: an invalid Client ID is INVALID_INPUT, before NEGOTIATION (D113)", async () => {
    const open = setup({ seed });
    for (const _id of [7, "", "a\nb", null]) {
      failed(await open.exec({ operation: "create", collection: "items", resources: [{ _id: "ok" }, { _id }] }), "INVALID_INPUT", "ID_INVALID");
    }
    assert.deepEqual(ids(open.snapshot()), ["a"]);
    const closed = setup({ seed, memory: { clientIds: false } });
    failed(await closed.exec({ operation: "create", collection: "items", resources: { _id: "" } }), "INVALID_INPUT", "ID_INVALID");
  });
  test("RES_CONFLICT: an existing ID fails with CONFLICT and nothing is written", async () => {
    const { exec, snapshot } = setup({ seed });
    const r = failed(await exec({ operation: "create", collection: "items", resources: [{ _id: "new" }, { _id: "a" }] }), "CONFLICT", "RES_CONFLICT");
    assert.equal(r.meta.modifiedCount, 0);
    assert.deepEqual(ids(snapshot()), ["a"]);
  });
  test("RES_CONFLICT: the same ID twice in the Subject fails with CONFLICT", async () => {
    const { exec, snapshot } = setup({ seed });
    failed(await exec({ operation: "create", collection: "items", resources: [{ _id: "q" }, { _id: "q" }] }), "CONFLICT", "RES_CONFLICT");
    assert.deepEqual(ids(snapshot()), ["a"]);
  });
  test("ID_UUID: generator provider leaves the ID to the provider", async () => {
    const { exec } = setup({ seed: { items: [] }, memory: { generator: "provider" } });
    assert.deepEqual(ids(okList(await exec({ operation: "create", collection: "items", resources: [{ n: 1 }, { n: 2 }] })).resources), ["1", "2"]);
  });
  test("ID_COMP_KEY: every composite key Field needs a value; FIELDS_RESERVED: no _id with a top-level key", async () => {
    const s = setup({ seed: {} });
    s.provider.testing.seed("cities", [], { key: { kind: "composite", paths: [["country"], ["city"]] } });
    const r = okList(await s.exec({ operation: "create", collection: "cities", resources: { country: "BR", city: "SP" } }));
    assert.deepEqual(r.resources, [{ country: "BR", city: "SP" }]);
    failed(await s.exec({ operation: "create", collection: "cities", resources: { country: "BR" } }), "INVALID_INPUT", "ID_COMP_KEY");
    failed(await s.exec({ operation: "create", collection: "cities", resources: { _id: "x", country: "AR", city: "BA" } }), "INVALID_INPUT", "FIELDS_RESERVED");
    failed(await s.exec({ operation: "create", collection: "cities", resources: { country: "BR", city: "SP" } }), "CONFLICT", "RES_CONFLICT");
  });
  test("META_PREFER_STATUS: minimal returns no Resources", async () => {
    const { exec } = setup({ seed });
    const r = ok(await exec({ operation: "create", collection: "items", resources: { x: 1 }, meta: { returnPreference: "minimal" } }));
    assert.equal(r.resources, null);
    assert.equal(r.meta.returnApplied, "minimal");
    assert.equal(r.meta.modifiedCount, 1);
  });
  test("PARAM_PROJECTION_WRITE: the projection reduces the returned Resources only", async () => {
    const { exec, snapshot } = setup({ seed });
    const r = okList(await exec({ operation: "create", collection: "items", resources: { _id: "p", a: 1, b: 2 }, params: { fields: "a" } }));
    assert.deepEqual(r.resources, [{ _id: "p", a: 1 }]);
    assert.deepEqual(snapshot().find((d) => d._id === "p"), { _id: "p", a: 1, b: 2 });
  });
  test("design 7: beforeWrite sees each Resource with previous null; its Warnings reach the result", async () => {
    const seen: unknown[] = [];
    const ext: Extension = {
      name: "stamp",
      spec: "stamp",
      versions: ["0.1.0"],
      warningCodes: ["STAMPED"],
      beforeWrite: ({ operation, previous, next }, ctx) => {
        seen.push([operation, previous]);
        ctx.warn({ code: "STAMPED", message: "stamped" });
        return { ...next, stamped: true };
      },
    };
    const { exec } = setup({ seed, server: { extensions: [ext] } });
    const r = okList(await exec({ operation: "create", collection: "items", resources: [{ _id: "s1" }, { _id: "s2" }] }));
    assert.deepEqual(r.resources, [{ _id: "s1", stamped: true }, { _id: "s2", stamped: true }]);
    assert.deepEqual(seen, [["create", null], ["create", null]]);
    assert.deepEqual(codes(r.meta.warnings), ["STAMPED", "STAMPED"]);
  });
  test("REPR_DOWNGRADE: TYPE_DOWNGRADED is reported; under strict it fails before anything is written", async () => {
    const when = new Date(Date.UTC(2025, 0, 1));
    const { exec, snapshot } = setup({ seed, memory: { nativeTypes: [] } });
    const r = okList(await exec({ operation: "create", collection: "items", resources: { _id: "d", when } }));
    assert.deepEqual(codes(r.meta.warnings), ["TYPE_DOWNGRADED:when"]);
    const s = failed(await exec({ operation: "create", collection: "items", resources: { _id: "e", when }, meta: { strict: { strict: true } } }), "STRICT_WARNINGS");
    assert.deepEqual(codes(s.error.data.warnings as never), ["TYPE_DOWNGRADED:when"]);
    assert.equal(s.meta.modifiedCount, 0);
    assert.equal(snapshot().some((d) => d._id === "e"), false);
  });
});

describe("create: writes on several Resources (Base 4.7)", () => {
  const three = [{ _id: "w1" }, { _id: "w2" }, { _id: "w3" }];
  test("WRITE_ATOMIC_TRANSACTIONAL: with transactions, one failure fails the whole write and nothing is written", async () => {
    const { exec, snapshot } = setup({ seed, memory: { failWrites: failOn("w2") } });
    const r = failed(await exec({ operation: "create", collection: "items", resources: three }), "UNSUPPORTED");
    assert.equal(r.meta.modifiedCount, 0);
    assert.deepEqual(ids(snapshot()), ["a"]);
  });
  test("WRITE_PARTIAL: without transactions and lenient, written Resources are returned and failures are WRITE_FAILED", async () => {
    const { exec, snapshot } = setup({ seed, memory: { transactions: false, failWrites: failOn("w2") } });
    const r = okList(await exec({ operation: "create", collection: "items", resources: three }));
    assert.deepEqual(ids(r.resources), ["w1", "w3"]);
    assert.equal(r.meta.modifiedCount, 2);
    assert.deepEqual(r.meta.warnings.map((w) => [w.code, w.error, w.id]), [["WRITE_FAILED", "UNSUPPORTED", "w2"]]);
    assert.deepEqual(ids(snapshot()), ["a", "w1", "w3"]);
  });
  test("WRITE_PARTIAL: a provider CONFLICT during a partial insert is WRITE_FAILED with error CONFLICT", async () => {
    const { exec } = setup({
      seed,
      memory: { transactions: false, failWrites: (_r, res) => (res._id === "w3" ? new CrudError("CONFLICT", "raced", { rule: "RES_CONFLICT" }) : undefined) },
    });
    const r = okList(await exec({ operation: "create", collection: "items", resources: three }));
    assert.deepEqual(r.meta.warnings.map((w) => [w.code, w.error, w.id]), [["WRITE_FAILED", "CONFLICT", "w3"]]);
  });
  test("WRITE_PARTIAL: a non-CrudError failure is WRITE_FAILED with INTERNAL, the original goes to onError", async () => {
    const boom = new Error("disk full at /var/db");
    const s = setup({ seed, memory: { transactions: false } });
    const execute = s.provider.execute.bind(s.provider);
    s.provider.execute = async (p, c) => {
      if (p.request.kind === "insert" && p.request.resources[0]?._id === "w1") throw boom;
      return execute(p, c);
    };
    const r = okList(await s.exec({ operation: "create", collection: "items", resources: three }));
    assert.deepEqual(ids(r.resources), ["w2", "w3"]);
    assert.deepEqual(r.meta.warnings.map((w) => [w.code, w.error, w.id]), [["WRITE_FAILED", "INTERNAL", "w1"]]);
    assert.doesNotMatch(r.meta.warnings[0]?.message ?? "", /disk/);
    assert.deepEqual(s.errors, [boom]);
  });
  test("WRITE_ATOMIC_STRICT: strict, several Resources, no atomicity fails with UNSUPPORTED before anything is written", async () => {
    const { exec, snapshot } = setup({ seed, memory: { transactions: false } });
    const r = failed(await exec({ operation: "create", collection: "items", resources: three, meta: { strict: { strict: true } } }), "UNSUPPORTED", "WRITE_ATOMIC_STRICT");
    assert.equal(r.meta.modifiedCount, 0);
    assert.deepEqual(ids(snapshot()), ["a"]);
    // one Resource is not "several"
    okList(await exec({ operation: "create", collection: "items", resources: { _id: "one" }, meta: { strict: { strict: true } } }));
  });
  test("META_WARN_PREFERENCE_EXCEPT: strict allowing WRITE_FAILED brings back partial writes", async () => {
    const { exec } = setup({ seed, memory: { transactions: false, failWrites: failOn("w3") } });
    const r = okList(await exec({ operation: "create", collection: "items", resources: three, meta: { strict: { strict: true, allow: ["WRITE_FAILED"] } } }));
    assert.deepEqual(ids(r.resources), ["w1", "w2"]);
    assert.deepEqual(codes(r.meta.warnings), ["WRITE_FAILED:w3"]);
  });
  test("D49: a Collection declared atomic writes the batch in one primitive, all or nothing, also under strict", async () => {
    const { exec, snapshot } = setup({ seed: {}, memory: { transactions: false, collections: { items: { atomic: true } }, failWrites: failOn("w2") } });
    failed(await exec({ operation: "create", collection: "items", resources: three, meta: { strict: { strict: true } } }), "UNSUPPORTED");
    assert.deepEqual(snapshot(), []);
    const ok3 = setup({ seed: {}, memory: { transactions: false, collections: { items: { atomic: true } } } });
    assert.deepEqual(ids(okList(await ok3.exec({ operation: "create", collection: "items", resources: three, meta: { strict: { strict: true } } })).resources), ["w1", "w2", "w3"]);
  });
  test("single Resource: a failure fails the operation", async () => {
    const { exec } = setup({ seed, memory: { transactions: false, failWrites: failOn("w1") } });
    const r = failed(await exec({ operation: "create", collection: "items", resources: { _id: "w1" } }), "UNSUPPORTED");
    assert.equal(r.meta.modifiedCount, 0);
  });
  test("WRITE_STRICT_LATE_WARNINGS: with transactions, a late Warning under strict is undone", async () => {
    const when = new Date(0);
    const { exec, snapshot } = setup({ seed, memory: { nativeTypes: [], lateWarnings: true } });
    const r = failed(await exec({ operation: "create", collection: "items", resources: [{ _id: "l1", when }, { _id: "l2" }], meta: { strict: { strict: true } } }), "STRICT_WARNINGS");
    assert.deepEqual(codes(r.error.data.warnings as never), ["TYPE_DOWNGRADED:when"]);
    assert.equal(r.meta.modifiedCount, 0);
    assert.deepEqual(ids(snapshot()), ["a"]);
    const lenient = okList(await exec({ operation: "create", collection: "items", resources: { _id: "l3", when } }));
    assert.deepEqual(codes(lenient.meta.warnings), ["TYPE_DOWNGRADED:when"]);
  });
  test("WRITE_STRICT_LATE_WARNINGS: without transactions, strict fails with UNSUPPORTED before writing, also for one Resource", async () => {
    const { exec, snapshot } = setup({ seed, memory: { lateWarnings: true, transactions: false } });
    failed(await exec({ operation: "create", collection: "items", resources: { _id: "x" }, meta: { strict: { strict: true } } }), "UNSUPPORTED", "WRITE_STRICT_LATE_WARNINGS");
    assert.deepEqual(ids(snapshot()), ["a"]);
  });
  test("RES_DETERMINISTIC_WRITES: a provider order is put back into Subject order when every ID is known", async () => {
    const s = setup({ seed: {}, memory: { transactions: false, collections: { items: { atomic: true } } } });
    const execute = s.provider.execute.bind(s.provider);
    s.provider.execute = async (p, c) => {
      const r = await execute(p, c);
      return r.kind === "insert" ? { ...r, resources: [...r.resources].reverse() } : r;
    };
    const r = okList(await s.exec({ operation: "create", collection: "items", resources: [{ _id: "x1" }, { _id: "x2" }] }));
    assert.deepEqual(ids(r.resources), ["x1", "x2"]);
    assert.deepEqual(r.meta.warnings, []);
  });
  test("RES_DETERMINISTIC_WRITES: ORDER_NOT_PRESERVED when the order cannot be restored", async () => {
    const s = setup({ seed: {}, memory: { transactions: false, generator: "provider", collections: { items: { atomic: true } } } });
    const execute = s.provider.execute.bind(s.provider);
    s.provider.execute = async (p, c) => {
      const r = await execute(p, c);
      return r.kind === "insert" ? { ...r, resources: [...r.resources].reverse() } : r;
    };
    const r = okList(await s.exec({ operation: "create", collection: "items", resources: [{ _id: "x" }, { n: 1 }] }));
    assert.deepEqual(codes(r.meta.warnings), ["ORDER_NOT_PRESERVED"]);
  });
});

describe("clone", () => {
  test("RES_CLONE: a copy with a new ID; the source is unchanged", async () => {
    const { exec, snapshot } = setup({ seed });
    const r = okList(await exec({ operation: "clone", collection: "items", id: "a" }));
    assert.equal(r.resources.length, 1);
    const copy = r.resources[0] as Resource;
    assert.notEqual(copy._id, "a");
    assert.deepEqual({ ...copy, _id: "a" }, seed.items[0]);
    assert.equal(r.meta.modifiedCount, 1);
    assert.equal(snapshot().length, 2);
  });
  test("RES_MATCHING_REQUIRED: a missing source is NOT_FOUND target resource", async () => {
    const { exec } = setup({ seed });
    const r = failed(await exec({ operation: "clone", collection: "items", id: "zz" }), "NOT_FOUND", "RES_MATCHING_REQUIRED");
    assert.equal(r.error.target, "resource");
  });
  test("SUB_CLONE: the ID of the copy from newId, or from the patch (exception to PATCH_NO_ID)", async () => {
    const { exec } = setup({ seed });
    assert.equal(okList(await exec({ operation: "clone", collection: "items", id: "a", newId: "b" })).resources[0]?._id, "b");
    const p = okList(await exec({ operation: "clone", collection: "items", id: "a", patch: { type: "json-patch", ops: [{ op: "replace", path: "/_id", value: "c" }, { op: "add", path: "/n", value: 5 }] } }));
    assert.deepEqual(p.resources[0], { _id: "c", n: 5, tags: ["x"] });
    assert.equal(okList(await exec({ operation: "clone", collection: "items", id: "a", newId: "d", patch: { type: "merge-patch", doc: { _id: "d" } } })).resources[0]?._id, "d");
  });
  test("SUB_CLONE: the ID sent both ways with different values is INVALID_INPUT", async () => {
    const { exec, snapshot } = setup({ seed });
    failed(await exec({ operation: "clone", collection: "items", id: "a", newId: "b", patch: { type: "merge-patch", doc: { _id: "c" } } }), "INVALID_INPUT", "SUB_CLONE");
    assert.equal(snapshot().length, 1);
  });
  test("RES_CONFLICT, RES_NO_IDS: the Client ID of the copy is checked like a create", async () => {
    const { exec } = setup({ seed: { items: [{ _id: "a" }, { _id: "b" }] } });
    failed(await exec({ operation: "clone", collection: "items", id: "a", newId: "b" }), "CONFLICT", "RES_CONFLICT");
    const closed = setup({ seed, memory: { clientIds: false } });
    failed(await closed.exec({ operation: "clone", collection: "items", id: "a", newId: "b" }), "NEGOTIATION", "RES_NO_IDS");
    failed(await closed.exec({ operation: "clone", collection: "items", id: "a", patch: { type: "merge-patch", doc: { _id: "c" } } }), "NEGOTIATION", "RES_NO_IDS");
    failed(await closed.exec({ operation: "clone", collection: "items", id: "a", patch: { type: "merge-patch", doc: { _id: 5 } } }), "INVALID_INPUT", "ID_INVALID");
    failed(await closed.exec({ operation: "clone", collection: "items", id: "a", newId: "a\u0000" }), "INVALID_INPUT", "ID_INVALID");
    okList(await closed.exec({ operation: "clone", collection: "items", id: "a" }));
  });
  test("RES_CLONE: generated as in create (generator provider)", async () => {
    const { exec } = setup({ seed, memory: { generator: "provider" } });
    assert.equal(okList(await exec({ operation: "clone", collection: "items", id: "a" })).resources[0]?._id, "1");
  });
  test("D54: a patch that produces an invalid Field name is INVALID_PATCH; reserved Fields are dropped", async () => {
    const { exec } = setup({ seed });
    failed(await exec({ operation: "clone", collection: "items", id: "a", patch: { type: "merge-patch", doc: { $x: 1 } } }), "INVALID_PATCH", "FIELDS_NO_PREFIXES");
    const r = okList(await exec({ operation: "clone", collection: "items", id: "a", newId: "m", patch: { type: "merge-patch", doc: { _meta: {} } } }));
    assert.deepEqual(r.resources[0], { _id: "m", n: 1, tags: ["x"] });
    assert.deepEqual(codes(r.meta.warnings), ["FIELD_IGNORED:_meta"]);
  });
  test("FIELDS_RESERVED_UNSUPPORTED: the source's stored _meta is copied unchanged without a Warning; a patch changing it is undone", async () => {
    const { exec } = setup({ seed: { items: [{ _id: "a", n: 1, _meta: { v: 1 } }] } });
    const r = okList(await exec({ operation: "clone", collection: "items", id: "a", newId: "c1", meta: { strict: { strict: true } } }));
    assert.deepEqual(r.resources, [{ _id: "c1", n: 1, _meta: { v: 1 } }]);
    assert.deepEqual(r.meta.warnings, []);
    const p = okList(await exec({ operation: "clone", collection: "items", id: "a", newId: "c2", patch: { type: "merge-patch", doc: { _meta: { v: 5 } } } }));
    assert.deepEqual(p.resources, [{ _id: "c2", n: 1, _meta: { v: 1 } }]);
    assert.deepEqual(codes(p.meta.warnings), ["FIELD_IGNORED:_meta"]);
  });
  test("composite keys: newId sets every key Field; without one the copy keeps the key and conflicts (D55)", async () => {
    const s = setup({ seed: {} });
    s.provider.testing.seed("cities", [{ country: "BR", city: "SP", pop: 12 }], { key: { kind: "composite", paths: [["country"], ["city"]] } });
    const r = okList(await s.exec({ operation: "clone", collection: "cities", id: "country=BR&city=SP", newId: "country=BR&city=RJ" }));
    assert.deepEqual(r.resources[0], { country: "BR", city: "RJ", pop: 12 });
    const p = okList(await s.exec({ operation: "clone", collection: "cities", id: "country=BR&city=SP", patch: { type: "merge-patch", doc: { city: "BH" } } }));
    assert.deepEqual(p.resources[0], { country: "BR", city: "BH", pop: 12 });
    failed(await s.exec({ operation: "clone", collection: "cities", id: "country=BR&city=SP" }), "CONFLICT", "RES_CONFLICT");
    // FIELDS_RESERVED: the patch of a clone cannot add `_id` when the composite key is at the top level
    failed(await s.exec({ operation: "clone", collection: "cities", id: "country=BR&city=SP", patch: { type: "merge-patch", doc: { city: "PA", _id: "z" } } }), "INVALID_PATCH", "FIELDS_RESERVED");
  });
  test("PARAM_PROJECTION_WRITE and minimal on clone", async () => {
    const { exec } = setup({ seed });
    assert.deepEqual(okList(await exec({ operation: "clone", collection: "items", id: "a", newId: "q", params: { fields: "n" } })).resources, [{ _id: "q", n: 1 }]);
    assert.equal(ok(await exec({ operation: "clone", collection: "items", id: "a", meta: { returnPreference: "minimal" } })).resources, null);
  });
});
