// `patchById`, `replaceById`, `deleteById` (Base 4.4.1, 4.5.1, 4.6.1; design 6.7).
import { assert, harness } from "../../../../test-support/harness.ts";
import { CrudError } from "../../src/errors.ts";
import type { Extension } from "../../src/extensions.ts";
import type { Resource } from "../../src/types.ts";
import type { MemoryProvider } from "../../../memory/src/index.ts";
import { codes, failed, ids, ok, okList, setup } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

/** Simulates a concurrent delete of `id` right before the first `remove` primitive the engine runs. */
function vanishBeforeRemove(provider: MemoryProvider, collection: string, id: string): void {
  const execute = provider.execute.bind(provider);
  let done = false;
  provider.execute = async (prepared, ctx) => {
    if (!done && prepared.request.kind === "remove") {
      done = true;
      await execute(provider.prepare({ kind: "remove", collection, key: prepared.request.key, ids: [id] }, { warn: () => {} }), ctx);
    }
    return execute(prepared, ctx);
  };
}

const seed = () => ({ items: [{ _id: "a", n: 1, tags: ["x"], nickname: "al" }, { _id: "b", n: 2 }] });
const cityKey = { kind: "composite" as const, paths: [["country"], ["city"]] };

function cities() {
  const s = setup({ seed: {} });
  s.provider.testing.seed("cities", [{ country: "BR", city: "SP", pop: 12 }], { key: cityKey });
  return s;
}

describe("patchById", () => {
  test("SUB_JSON_PATCH: RFC 6902 applied in memory, then written; RES_RESOURCES_WRITTEN", async () => {
    const { exec, snapshot } = setup({ seed: seed() });
    const r = okList(await exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "json-patch", ops: [{ op: "add", path: "/tags/-", value: "y" }, { op: "remove", path: "/nickname" }] } }));
    assert.deepEqual(r.resources, [{ _id: "a", n: 1, tags: ["x", "y"] }]);
    assert.equal(r.meta.modifiedCount, 1);
    assert.deepEqual(snapshot()[0], { _id: "a", n: 1, tags: ["x", "y"] });
  });
  test("SUB_MERGE_PATCH: RFC 7396 (null removes)", async () => {
    const { exec } = setup({ seed: seed() });
    const r = okList(await exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { n: 5, nickname: null } } }));
    assert.deepEqual(r.resources, [{ _id: "a", n: 5, tags: ["x"] }]);
  });
  test("RES_MATCHING_REQUIRED: NOT_FOUND target resource", async () => {
    const { exec } = setup({ seed: seed() });
    const r = failed(await exec({ operation: "patchById", collection: "items", id: "zz", patch: { type: "merge-patch", doc: {} } }), "NOT_FOUND", "RES_MATCHING_REQUIRED");
    assert.equal(r.error.target, "resource");
  });
  test("SUB_JSON_PATCH: a patch that cannot be applied is INVALID_PATCH and nothing is written", async () => {
    const { exec, snapshot } = setup({ seed: seed() });
    failed(await exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "json-patch", ops: [{ op: "replace", path: "/n", value: 9 }, { op: "test", path: "/n", value: 1 }] } }), "INVALID_PATCH");
    assert.equal(snapshot()[0]?.n, 1);
  });
  test("PATCH_NO_ID: changing or removing the Resource ID is INVALID_PATCH", async () => {
    const { exec } = setup({ seed: seed() });
    failed(await exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { _id: "z" } } }), "INVALID_PATCH", "PATCH_NO_ID");
    failed(await exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "json-patch", ops: [{ op: "remove", path: "/_id" }] } }), "INVALID_PATCH", "PATCH_NO_ID");
  });
  test("PATCH_NO_ID, ID_COMP_KEY_FIELDS: any Field of a composite key", async () => {
    const s = cities();
    failed(await s.exec({ operation: "patchById", collection: "cities", id: "country=BR&city=SP", patch: { type: "merge-patch", doc: { city: "RJ" } } }), "INVALID_PATCH", "PATCH_NO_ID");
    const r = okList(await s.exec({ operation: "patchById", collection: "cities", id: "%22country%22=BR&city=SP", patch: { type: "merge-patch", doc: { pop: 13 } } }));
    assert.deepEqual(r.resources, [{ country: "BR", city: "SP", pop: 13 }]);
  });
  test("D54: a patch producing an invalid Field name is INVALID_PATCH; FIELDS_RESERVED_UNSUPPORTED drops _meta", async () => {
    const { exec } = setup({ seed: seed() });
    failed(await exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { "@x": 1 } } }), "INVALID_PATCH", "FIELDS_NO_PREFIXES");
    failed(await exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "json-patch", ops: [{ op: "add", path: "/", value: 1 }] } }), "INVALID_PATCH", "FIELDS_NAMES");
    const r = okList(await exec({ operation: "patchById", collection: "items", id: "b", patch: { type: "merge-patch", doc: { _meta: { v: 1 } } } }));
    assert.deepEqual(r.resources, [{ _id: "b", n: 2 }]);
    assert.deepEqual(codes(r.meta.warnings), ["FIELD_IGNORED:_meta"]);
  });
  test("FIELDS_RESERVED: a patch cannot add `_id` in a Collection whose composite key is at the top level", async () => {
    const s = setup({ seed: {} });
    s.provider.testing.seed("pairs", [{ a: 1, b: 2, x: 0 }], { key: { kind: "composite", paths: [["a"], ["b"]] } });
    for (const patch of [{ type: "merge-patch" as const, doc: { _id: "zzz" } }, { type: "json-patch" as const, ops: [{ op: "add", path: "/_id", value: "zzz" }] }]) {
      const r = failed(await s.exec({ operation: "patchById", collection: "pairs", id: "a=1&b=2", patch }), "INVALID_PATCH", "FIELDS_RESERVED");
      assert.equal(r.meta.modifiedCount, 0);
    }
    assert.deepEqual(s.snapshot("pairs"), [{ a: 1, b: 2, x: 0 }]);
  });
  test("FIELDS_RESERVED_UNSUPPORTED: a stored _meta left untouched by the patch is kept without a Warning", async () => {
    const { exec, snapshot } = setup({ seed: { items: [{ _id: "a", n: 1, _meta: { v: 1 } }] } });
    const strict = { strict: true } as const;
    const r = okList(await exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { n: 2 } }, meta: { strict } }));
    assert.deepEqual(r.resources, [{ _id: "a", n: 2, _meta: { v: 1 } }]);
    assert.deepEqual(r.meta.warnings, []);
    // the same value sent again is no change either
    const same = okList(await exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { _meta: { v: 1 } } }, meta: { strict } }));
    assert.deepEqual(same.meta.warnings, []);
    assert.deepEqual(snapshot(), [{ _id: "a", n: 2, _meta: { v: 1 } }]);
  });
  test("FIELDS_RESERVED_UNSUPPORTED: a change to a stored _meta is undone with FIELD_IGNORED (changed or removed)", async () => {
    const { exec, snapshot } = setup({ seed: { items: [{ _id: "a", n: 1, _meta: { v: 1 } }] } });
    const changed = okList(await exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { n: 2, _meta: { v: 9 } } } }));
    assert.deepEqual(changed.resources, [{ _id: "a", n: 2, _meta: { v: 1 } }]);
    assert.deepEqual(codes(changed.meta.warnings), ["FIELD_IGNORED:_meta"]);
    const removed = okList(await exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "json-patch", ops: [{ op: "remove", path: "/_meta" }] } }));
    assert.deepEqual(removed.resources, [{ _id: "a", n: 2, _meta: { v: 1 } }]);
    assert.deepEqual(codes(removed.meta.warnings), ["FIELD_IGNORED:_meta"]);
    failed(await exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { _meta: null } }, meta: { strict: { strict: true } } }), "STRICT_WARNINGS");
    assert.deepEqual(snapshot(), [{ _id: "a", n: 2, _meta: { v: 1 } }]);
  });
  test("design 7: beforeWrite receives the previous state", async () => {
    let previous: Resource | null = null;
    const ext: Extension = { name: "x", spec: "x", versions: ["0.1.0"], beforeWrite: (input) => ((previous = input.previous), { ...input.next, touched: true }) };
    const { exec } = setup({ seed: seed(), server: { extensions: [ext] } });
    const r = okList(await exec({ operation: "patchById", collection: "items", id: "b", patch: { type: "merge-patch", doc: { n: 3 } } }));
    assert.deepEqual(previous, { _id: "b", n: 2 });
    assert.deepEqual(r.resources, [{ _id: "b", n: 3, touched: true }]);
  });
  test("PARAM_PROJECTION_WRITE, META_PREFER_STATUS", async () => {
    const { exec } = setup({ seed: seed() });
    assert.deepEqual(okList(await exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { n: 2 } }, params: { fields: "n" } })).resources, [{ _id: "a", n: 2 }]);
    const m = ok(await exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { n: 3 } }, meta: { returnPreference: "minimal" } }));
    assert.equal(m.resources, null);
    assert.equal(m.meta.modifiedCount, 1);
  });
  test("a failed write fails the operation with modifiedCount 0", async () => {
    const { exec } = setup({ seed: seed(), memory: { failWrites: () => new CrudError("UNSUPPORTED", "no") } });
    assert.equal(failed(await exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { n: 2 } } }), "UNSUPPORTED").meta.modifiedCount, 0);
  });
  test("WRITE_STRICT_LATE_WARNINGS: a late Warning under strict is undone inside the transaction", async () => {
    const { exec, snapshot } = setup({ seed: seed(), memory: { nativeTypes: [], lateWarnings: true } });
    const r = failed(await exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { when: new Date(0) } }, meta: { strict: { strict: true } } }), "STRICT_WARNINGS");
    assert.equal(r.meta.modifiedCount, 0);
    assert.equal("when" in (snapshot()[0] as Resource), false);
  });
});

describe("replaceById", () => {
  test("RES_RESOURCES_WRITTEN: an existing Resource is replaced; META_UPSERTED false", async () => {
    const { exec, snapshot } = setup({ seed: seed() });
    const r = okList(await exec({ operation: "replaceById", collection: "items", id: "a", resource: { m: 1 } }));
    assert.deepEqual(r.resources, [{ _id: "a", m: 1 }]);
    assert.equal(r.meta.upserted, false);
    assert.equal(r.meta.modifiedCount, 1);
    assert.deepEqual(snapshot()[0], { _id: "a", m: 1 });
  });
  test("META_UPSERTED: a missing Resource is created", async () => {
    const { exec, snapshot } = setup({ seed: seed() });
    const r = okList(await exec({ operation: "replaceById", collection: "items", id: "c", resource: { m: 1 } }));
    assert.deepEqual(r.resources, [{ _id: "c", m: 1 }]);
    assert.equal(r.meta.upserted, true);
    assert.equal(snapshot().length, 3);
  });
  test("RES_UPSERT_PREVENTED: denyUpsert on a missing Resource is UPSERT_DENIED", async () => {
    const { exec, snapshot } = setup({ seed: seed() });
    const r = failed(await exec({ operation: "replaceById", collection: "items", id: "c", resource: {}, params: { denyUpsert: true } }), "UPSERT_DENIED", "RES_UPSERT_PREVENTED");
    assert.equal(r.meta.upserted, undefined);
    assert.equal(snapshot().length, 2);
    okList(await exec({ operation: "replaceById", collection: "items", id: "a", resource: {}, params: { denyUpsert: true } }));
  });
  test("SUB_ID_REPLACE: the ID inside or separately; both and different is INVALID_INPUT", async () => {
    const { exec } = setup({ seed: seed() });
    assert.deepEqual(okList(await exec({ operation: "replaceById", collection: "items", resource: { _id: "b", k: 1 } })).resources, [{ _id: "b", k: 1 }]);
    okList(await exec({ operation: "replaceById", collection: "items", id: "b", resource: { _id: "b" } }));
    failed(await exec({ operation: "replaceById", collection: "items", id: "a", resource: { _id: "b" } }), "INVALID_INPUT", "SUB_ID_REPLACE");
    failed(await exec({ operation: "replaceById", collection: "items", resource: { k: 1 } }), "INVALID_INPUT", "SUB_ID_REPLACE");
    failed(await exec({ operation: "replaceById", collection: "items", id: "a", resource: { _id: 1 } }), "INVALID_INPUT", "ID_INVALID");
    failed(await exec({ operation: "replaceById", collection: "items", id: "", resource: {} }), "INVALID_INPUT", "ID_INVALID");
  });
  test("SUB_ID_REPLACE: composite IDs compare by canonical text; a partial key is INVALID_INPUT", async () => {
    const s = cities();
    const r = okList(await s.exec({ operation: "replaceById", collection: "cities", id: "%22country%22=BR&city=SP", resource: { country: "BR", city: "SP", pop: 20 } }));
    assert.deepEqual(r.resources, [{ country: "BR", city: "SP", pop: 20 }]);
    assert.equal(r.meta.upserted, false);
    assert.deepEqual(okList(await s.exec({ operation: "replaceById", collection: "cities", id: "country=BR&city=SP", resource: { pop: 21 } })).resources, [{ pop: 21, country: "BR", city: "SP" }]);
    failed(await s.exec({ operation: "replaceById", collection: "cities", id: "country=BR&city=SP", resource: { country: "AR", city: "SP" } }), "INVALID_INPUT", "SUB_ID_REPLACE");
    failed(await s.exec({ operation: "replaceById", collection: "cities", id: "country=BR&city=SP", resource: { city: "SP" } }), "INVALID_INPUT", "SUB_ID_REPLACE");
  });
  test("D56: an upsert with a Client ID the provider does not accept is NEGOTIATION (RES_NO_IDS)", async () => {
    const { exec } = setup({ seed: seed(), memory: { clientIds: false } });
    failed(await exec({ operation: "replaceById", collection: "items", id: "c", resource: {} }), "NEGOTIATION", "RES_NO_IDS");
    okList(await exec({ operation: "replaceById", collection: "items", id: "a", resource: {} }));
  });
  test("FIELDS_RESERVED_UNSUPPORTED and Field names on the replacement", async () => {
    const { exec } = setup({ seed: seed() });
    const r = okList(await exec({ operation: "replaceById", collection: "items", id: "a", resource: { _meta: {}, x: 1 } }));
    assert.deepEqual(r.resources, [{ _id: "a", x: 1 }]);
    assert.deepEqual(codes(r.meta.warnings), ["FIELD_IGNORED:_meta"]);
  });
});

describe("deleteById", () => {
  test("RES_EMPTY: no Resources by default; META_MODIFIED_COUNT", async () => {
    const { exec, snapshot } = setup({ seed: seed() });
    const r = ok(await exec({ operation: "deleteById", collection: "items", id: "a" }));
    assert.equal(r.resources, null);
    assert.equal(r.meta.returnApplied, "minimal");
    assert.equal(r.meta.modifiedCount, 1);
    assert.deepEqual(ids(snapshot()), ["b"]);
  });
  test("RES_EMPTY: the deleted Resource with the representation preference", async () => {
    const { exec } = setup({ seed: seed() });
    const r = okList(await exec({ operation: "deleteById", collection: "items", id: "b", meta: { returnPreference: "representation" } }));
    assert.deepEqual(r.resources, [{ _id: "b", n: 2 }]);
    assert.equal(r.meta.returnApplied, "representation");
  });
  test("RES_MATCHING_REQUIRED: NOT_FOUND target resource", async () => {
    const { exec } = setup({ seed: seed() });
    const r = failed(await exec({ operation: "deleteById", collection: "items", id: "zz" }), "NOT_FOUND", "RES_MATCHING_REQUIRED");
    assert.equal(r.error.target, "resource");
    assert.equal(r.meta.modifiedCount, 0);
  });
  test("RES_MATCHING_REQUIRED: without a transaction, a Resource removed by someone else after the read is NOT_FOUND", async () => {
    const s = setup({ seed: seed(), memory: { transactions: false } });
    vanishBeforeRemove(s.provider, "items", "a");
    const r = failed(await s.exec({ operation: "deleteById", collection: "items", id: "a", meta: { returnPreference: "representation" } }), "NOT_FOUND", "RES_MATCHING_REQUIRED");
    assert.equal(r.error.target, "resource");
    assert.equal(r.meta.modifiedCount, 0);
  });
  test("composite keys", async () => {
    const s = cities();
    ok(await s.exec({ operation: "deleteById", collection: "cities", id: "%22country%22=BR&city=SP" }));
    assert.deepEqual(s.snapshot("cities"), []);
  });
});
