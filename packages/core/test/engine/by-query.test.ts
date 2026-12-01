// `patchByQuery`, `replaceByQuery`, `deleteByQuery` and the write policy (Base 4.4.2, 4.5.2, 4.6.2, 4.7; design 6.7, 6.8).
import { assert, harness } from "../../../../test-support/harness.ts";
import { CrudError } from "../../src/errors.ts";
import type { Resource } from "../../src/types.ts";
import type { MemoryProvider } from "../../../memory/src/index.ts";
import { codes, failed, ids, items, ok, okList, setup, sql } from "./helpers.ts";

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

// r1..r6, odd ones tagged "odd".
const seed = () => ({ items: items(6, (i) => ({ tag: i % 2 === 1 ? "odd" : "even" })) });
const odd = sql("tag = 'odd'");
const merge = (doc: Record<string, unknown>) => ({ type: "merge-patch" as const, doc });
const failOn = (id: string) => (_r: unknown, res: Resource) => (res._id === id ? new CrudError("UNSUPPORTED", `cannot write ${id}`) : undefined);

describe("patchByQuery", () => {
  test("RES_RESOURCES_WRITTEN, META_MATCHED_COUNT, META_MODIFIED_COUNT: every matched Resource is patched", async () => {
    const { exec, snapshot } = setup({ seed: seed() });
    const r = okList(await exec({ operation: "patchByQuery", collection: "items", query: odd, patch: merge({ seen: true }) }));
    assert.deepEqual(ids(r.resources), ["r1", "r3", "r5"]);
    assert.ok(r.resources.every((x) => x.seen === true));
    assert.equal(r.meta.matchedCount, 3);
    assert.equal(r.meta.modifiedCount, 3);
    assert.deepEqual(snapshot().filter((d) => d.seen).map((d) => d._id), ["r1", "r3", "r5"]);
  });
  test("RES_NO_RESULTS: nothing matched modifies nothing, Modified Count 0", async () => {
    const { exec } = setup({ seed: seed() });
    const r = okList(await exec({ operation: "patchByQuery", collection: "items", query: sql("tag = 'none'"), patch: merge({ x: 1 }) }));
    assert.deepEqual(r.resources, []);
    assert.equal(r.meta.matchedCount, 0);
    assert.equal(r.meta.modifiedCount, 0);
  });
  test("PARAM_EXPECT_MATCH: a different count fails with EXPECT_MISMATCH and nothing is modified", async () => {
    const { exec, snapshot } = setup({ seed: seed() });
    const r = failed(await exec({ operation: "patchByQuery", collection: "items", query: odd, patch: merge({ x: 1 }), params: { expectMatch: 2 } }), "EXPECT_MISMATCH", "PARAM_EXPECT_MATCH");
    assert.equal(r.meta.modifiedCount, 0);
    assert.equal(r.meta.matchedCount, 3);
    assert.equal(snapshot().some((d) => "x" in d), false);
    okList(await exec({ operation: "patchByQuery", collection: "items", query: odd, patch: merge({ x: 1 }), params: { expectMatch: 3 } }));
  });
  test("PATCH_NO_ID: a patch that changes the Resource ID fails before anything is written", async () => {
    const { exec, snapshot } = setup({ seed: seed() });
    failed(await exec({ operation: "patchByQuery", collection: "items", query: odd, patch: merge({ _id: "same" }) }), "INVALID_PATCH", "PATCH_NO_ID");
    assert.deepEqual(ids(snapshot()), ["r1", "r2", "r3", "r4", "r5", "r6"]);
  });
  test("D58: a patch that cannot be applied to one matched Resource fails the operation with nothing written", async () => {
    const { exec, snapshot } = setup({ seed: seed(), memory: { transactions: false } });
    const ops = [{ op: "test", path: "/n", value: 3 }];
    failed(await exec({ operation: "patchByQuery", collection: "items", query: odd, patch: { type: "json-patch", ops: [...ops, { op: "add", path: "/x", value: 1 }] } }), "INVALID_PATCH");
    assert.equal(snapshot().some((d) => "x" in d), false);
  });
  test("principle 5: the write touches the matched set only, never a re-run of the filter", async () => {
    const s = setup({ seed: seed(), memory: { transactions: false } });
    const execute = s.provider.execute.bind(s.provider);
    let injected = false;
    s.provider.execute = async (p, c) => {
      if (p.request.kind === "replace" && !injected) {
        injected = true;
        s.provider.testing.seed("items", [{ _id: "r9", tag: "odd" }]); // a concurrent insert that matches
      }
      return execute(p, c);
    };
    const r = okList(await s.exec({ operation: "patchByQuery", collection: "items", query: odd, patch: merge({ seen: true }) }));
    assert.equal(r.meta.matchedCount, 3);
    assert.deepEqual(s.snapshot().find((d) => d._id === "r9"), { _id: "r9", tag: "odd" });
  });
  test("design 6.7: all pages are collected (offset pages with the provider's maximum)", async () => {
    const { exec } = setup({ seed: { items: items(7) }, memory: { maxLimit: 2 } });
    const r = okList(await exec({ operation: "patchByQuery", collection: "items", query: sql("n > 0"), patch: merge({ p: 1 }) }));
    assert.equal(r.meta.matchedCount, 7);
    assert.equal(r.resources.length, 7);
  });
  test("design 6.7: all pages are collected (cursor pages only)", async () => {
    const { exec } = setup({ seed: { items: items(5) }, memory: { maxLimit: 2, offset: false } });
    const r = okList(await exec({ operation: "deleteByQuery", collection: "items", query: sql("n > 1"), meta: { returnPreference: "representation" } }));
    assert.deepEqual(ids(r.resources), ["r2", "r3", "r4", "r5"]);
  });
});

describe("replaceByQuery", () => {
  test("REPLACE_QUERY_EACH: each matched Resource replaced, keeping its own ID", async () => {
    const { exec, snapshot } = setup({ seed: seed() });
    const r = okList(await exec({ operation: "replaceByQuery", collection: "items", query: odd, resource: { tag: "new" } }));
    assert.deepEqual(r.resources, [{ _id: "r1", tag: "new" }, { _id: "r3", tag: "new" }, { _id: "r5", tag: "new" }]);
    assert.deepEqual(snapshot().filter((d) => d.tag === "new").length, 3);
    assert.equal(snapshot().length, 6);
  });
  test("REPLACE_QUERY_EACH: never creates (no upsert)", async () => {
    const { exec, snapshot } = setup({ seed: seed() });
    const r = okList(await exec({ operation: "replaceByQuery", collection: "items", query: sql("tag = 'none'"), resource: { x: 1 } }));
    assert.deepEqual(r.resources, []);
    assert.equal(r.meta.modifiedCount, 0);
    assert.equal(snapshot().length, 6);
  });
  test("SUB_NO_ID: a Resource ID in the replacement is ignored with ID_IGNORED", async () => {
    const { exec } = setup({ seed: seed() });
    const r = okList(await exec({ operation: "replaceByQuery", collection: "items", query: sql("n = 2"), resource: { _id: "zz", x: 1 } }));
    assert.deepEqual(r.resources, [{ _id: "r2", x: 1 }]);
    assert.deepEqual(codes(r.meta.warnings), ["ID_IGNORED:zz"]);
  });
  test("SUB_NO_ID: composite key Fields in the replacement are ignored too", async () => {
    const s = setup({ seed: {} });
    s.provider.testing.seed("cities", [{ country: "BR", city: "SP", pop: 1 }, { country: "BR", city: "RJ", pop: 2 }], { key: { kind: "composite", paths: [["country"], ["city"]] } });
    const r = okList(await s.exec({ operation: "replaceByQuery", collection: "cities", query: sql("country = 'BR'"), resource: { country: "AR", city: "BA", pop: 0 } }));
    assert.deepEqual(r.resources.map((x) => [x.country, x.city, x.pop]), [["BR", "RJ", 0], ["BR", "SP", 0]]);
    assert.deepEqual(codes(r.meta.warnings), ["ID_IGNORED:country=AR&city=BA"]);
  });
  test("FIELDS_RESERVED: patchByQuery cannot add `_id` in a Collection whose composite key is at the top level", async () => {
    const s = setup({ seed: {} });
    s.provider.testing.seed("pairs", [{ a: 1, b: 2, x: 0 }, { a: 1, b: 3, x: 0 }], { key: { kind: "composite", paths: [["a"], ["b"]] } });
    const r = failed(await s.exec({ operation: "patchByQuery", collection: "pairs", query: sql("a = 1"), patch: { type: "merge-patch", doc: { _id: "zzz" } } }), "INVALID_PATCH", "FIELDS_RESERVED");
    assert.equal(r.meta.modifiedCount, 0);
    assert.deepEqual(s.snapshot("pairs"), [{ a: 1, b: 2, x: 0 }, { a: 1, b: 3, x: 0 }]);
  });
  test("FIELDS_RESERVED_UNSUPPORTED: patchByQuery reports a dropped _meta once for the operation", async () => {
    const { exec, snapshot } = setup({ seed: { items: [{ _id: "a", n: 1 }, { _id: "b", n: 1 }, { _id: "c", n: 1, _meta: { v: 1 } }] } });
    const r = okList(await exec({ operation: "patchByQuery", collection: "items", query: sql("n = 1"), patch: { type: "merge-patch", doc: { n: 2, _meta: { v: 2 } } } }));
    assert.deepEqual(codes(r.meta.warnings), ["FIELD_IGNORED:_meta"]);
    assert.deepEqual(snapshot(), [{ _id: "a", n: 2 }, { _id: "b", n: 2 }, { _id: "c", n: 2, _meta: { v: 1 } }]);
    // a stored _meta the patch leaves untouched: no Warning
    const quiet = okList(await exec({ operation: "patchByQuery", collection: "items", query: sql("n = 2"), patch: { type: "merge-patch", doc: { n: 3 } }, meta: { strict: { strict: true } } }));
    assert.deepEqual(quiet.meta.warnings, []);
  });
  test("PARAM_EXPECT_MATCH on replaceByQuery", async () => {
    const { exec } = setup({ seed: seed() });
    failed(await exec({ operation: "replaceByQuery", collection: "items", query: odd, resource: {}, params: { expectMatch: 1 } }), "EXPECT_MISMATCH");
  });
});

describe("deleteByQuery", () => {
  test("RES_EMPTY: removes the matched Resources and returns none by default", async () => {
    const { exec, snapshot } = setup({ seed: seed() });
    const r = ok(await exec({ operation: "deleteByQuery", collection: "items", query: odd }));
    assert.equal(r.resources, null);
    assert.equal(r.meta.modifiedCount, 3);
    assert.equal(r.meta.matchedCount, 3);
    assert.deepEqual(ids(snapshot()), ["r2", "r4", "r6"]);
  });
  test("RES_EMPTY: the deleted Resources with the representation preference", async () => {
    const { exec } = setup({ seed: seed() });
    const r = okList(await exec({ operation: "deleteByQuery", collection: "items", query: sql("n <= 2"), meta: { returnPreference: "representation" } }));
    assert.deepEqual(r.resources, [{ _id: "r1", n: 1, tag: "odd" }, { _id: "r2", n: 2, tag: "even" }]);
  });
  test("RES_EMPTY: without a transaction, the returned Resources follow what was removed (one remove per Resource)", async () => {
    const s = setup({ seed: seed(), memory: { transactions: false } });
    vanishBeforeRemove(s.provider, "items", "r1");
    const r = okList(await s.exec({ operation: "deleteByQuery", collection: "items", query: odd, meta: { returnPreference: "representation" } }));
    assert.deepEqual(ids(r.resources), ["r3", "r5"]);
    assert.equal(r.meta.matchedCount, 3);
    assert.equal(r.meta.modifiedCount, 2);
  });
  test("RES_EMPTY: a batch remove that removed fewer returns its matched Resources; Modified Count counts the removals", async () => {
    const s = setup({ seed: {}, memory: { transactions: false } });
    s.provider.testing.seed("items", seed().items, { atomic: true });
    vanishBeforeRemove(s.provider, "items", "r1");
    const r = okList(await s.exec({ operation: "deleteByQuery", collection: "items", query: odd, meta: { returnPreference: "representation" } }));
    assert.deepEqual(ids(r.resources), ["r1", "r3", "r5"]);
    assert.equal(r.meta.modifiedCount, 2);
    // a single matched Resource that is gone before its remove: nothing returned
    const t = setup({ seed: seed(), memory: { transactions: false } });
    vanishBeforeRemove(t.provider, "items", "r2");
    const one = okList(await t.exec({ operation: "deleteByQuery", collection: "items", query: sql("n = 2"), meta: { returnPreference: "representation" } }));
    assert.deepEqual(one.resources, []);
    assert.equal(one.meta.modifiedCount, 0);
  });
  test("PARAM_EXPECT_MATCH on deleteByQuery", async () => {
    const { exec, snapshot } = setup({ seed: seed() });
    failed(await exec({ operation: "deleteByQuery", collection: "items", query: odd, params: { expectMatch: 0 } }), "EXPECT_MISMATCH");
    assert.equal(snapshot().length, 6);
  });
});

describe("ByQuery: writes on several Resources (Base 4.7)", () => {
  test("WRITE_ATOMIC_TRANSACTIONAL: one failure fails the operation and nothing is written", async () => {
    const { exec, snapshot } = setup({ seed: seed(), memory: { failWrites: failOn("r3") } });
    const r = failed(await exec({ operation: "patchByQuery", collection: "items", query: odd, patch: merge({ x: 1 }) }), "UNSUPPORTED");
    assert.equal(r.meta.modifiedCount, 0);
    assert.equal(snapshot().some((d) => "x" in d), false);
  });
  test("WRITE_PARTIAL: without transactions, lenient: written Resources returned, failures as WRITE_FAILED", async () => {
    const { exec, snapshot } = setup({ seed: seed(), memory: { transactions: false, failWrites: failOn("r3") } });
    const r = okList(await exec({ operation: "patchByQuery", collection: "items", query: odd, patch: merge({ x: 1 }) }));
    assert.deepEqual(ids(r.resources), ["r1", "r5"]);
    assert.equal(r.meta.modifiedCount, 2);
    assert.equal(r.meta.matchedCount, 3);
    assert.deepEqual(r.meta.warnings.map((w) => [w.code, w.error, w.id]), [["WRITE_FAILED", "UNSUPPORTED", "r3"]]);
    assert.deepEqual(snapshot().filter((d) => "x" in d).map((d) => d._id), ["r1", "r5"]);
  });
  test("WRITE_PARTIAL: deleteByQuery removes one by one and reports failures", async () => {
    const { exec, snapshot } = setup({ seed: seed(), memory: { transactions: false, failWrites: failOn("r5") } });
    const r = okList(await exec({ operation: "deleteByQuery", collection: "items", query: odd, meta: { returnPreference: "representation" } }));
    assert.deepEqual(ids(r.resources), ["r1", "r3"]);
    assert.equal(r.meta.modifiedCount, 2);
    assert.deepEqual(codes(r.meta.warnings), ["WRITE_FAILED:r5"]);
    assert.deepEqual(ids(snapshot()), ["r2", "r4", "r5", "r6"]);
  });
  test("WRITE_ATOMIC_STRICT: strict without atomicity fails with UNSUPPORTED before writing; one match is fine", async () => {
    const { exec, snapshot } = setup({ seed: seed(), memory: { transactions: false } });
    const strict = { strict: true } as const;
    const r = failed(await exec({ operation: "replaceByQuery", collection: "items", query: odd, resource: {}, meta: { strict } }), "UNSUPPORTED", "WRITE_ATOMIC_STRICT");
    assert.equal(r.meta.modifiedCount, 0);
    assert.equal(snapshot().filter((d) => d.tag === "odd").length, 3);
    okList(await exec({ operation: "patchByQuery", collection: "items", query: sql("n = 1"), patch: merge({ x: 1 }), meta: { strict } }));
  });
  test("WRITE_ATOMIC_STRICT with transactions: strict writes are atomic", async () => {
    const { exec } = setup({ seed: seed() });
    const r = okList(await exec({ operation: "patchByQuery", collection: "items", query: odd, patch: merge({ x: 1 }), meta: { strict: { strict: true } } }));
    assert.equal(r.meta.modifiedCount, 3);
  });
  test("D49: a Collection declared atomic deletes in one call under strict; other ByQuery writes are not atomic", async () => {
    const make = () => setup({ seed: {}, memory: { transactions: false, collections: { items: { atomic: true } } } });
    const a = make();
    a.provider.testing.seed("items", seed().items);
    ok(await a.exec({ operation: "deleteByQuery", collection: "items", query: odd, meta: { strict: { strict: true } } }));
    assert.deepEqual(ids(a.snapshot()), ["r2", "r4", "r6"]);
    failed(await a.exec({ operation: "patchByQuery", collection: "items", query: sql("n > 0"), patch: merge({ x: 1 }), meta: { strict: { strict: true } } }), "UNSUPPORTED", "WRITE_ATOMIC_STRICT");
  });
  test("WRITE_STRICT_LATE_WARNINGS: undone inside the transaction", async () => {
    const { exec, snapshot } = setup({ seed: seed(), memory: { nativeTypes: [], lateWarnings: true } });
    const r = failed(await exec({ operation: "patchByQuery", collection: "items", query: odd, patch: merge({ when: new Date(0) }), meta: { strict: { strict: true } } }), "STRICT_WARNINGS");
    assert.equal(r.meta.modifiedCount, 0);
    assert.equal(snapshot().some((d) => "when" in d), false);
  });
  test("WRITE_STRICT_LATE_WARNINGS: without transactions, UNSUPPORTED before writing", async () => {
    const { exec } = setup({ seed: seed(), memory: { lateWarnings: true, transactions: false } });
    failed(await exec({ operation: "deleteByQuery", collection: "items", query: sql("n = 1"), meta: { strict: { strict: true } } }), "UNSUPPORTED", "WRITE_STRICT_LATE_WARNINGS");
  });
  test("REPR_DOWNGRADE under strict: every TYPE_DOWNGRADED is known in prepare, nothing written", async () => {
    const { exec, snapshot } = setup({ seed: seed(), memory: { nativeTypes: [], transactions: false } });
    const r = failed(await exec({ operation: "replaceByQuery", collection: "items", query: sql("n = 1"), resource: { when: new Date(0) }, meta: { strict: { strict: true } } }), "STRICT_WARNINGS");
    assert.deepEqual(codes(r.error.data.warnings as never), ["TYPE_DOWNGRADED:when"]);
    assert.equal(snapshot()[0]?.tag, "odd");
  });
});
