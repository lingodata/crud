// D108: a write never stores a Resource the Server's codec cannot encode back inside a list (REPR_DEPTH_LIMIT). The check
// runs on the Resource about to be written (after the patch and the hooks), before the first write.
import { assert, harness } from "../../../../test-support/harness.ts";
import { RESOURCE_MAX_DEPTH } from "../../src/depth.ts";
import type { OperationResult } from "../../src/operation.ts";
import type { Resource } from "../../src/types.ts";
import { failed, okList, setup, sql } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

/** Objects nested `depth` levels deep ({ a: { a: ... leaf } }), built without recursion. */
function deepObject(depth: number, leaf: unknown = 1): Record<string, unknown> {
  let node: Record<string, unknown> = { a: leaf };
  for (let i = 1; i < depth; i++) node = { a: node };
  return node;
}

/** A Resource nesting `depth` levels in all (the Resource itself is level 1). */
const deepResource = (id: string, depth: number, leaf?: unknown): Resource => ({ _id: id, v: deepObject(depth - 1, leaf) });

const AT = RESOURCE_MAX_DEPTH;

/** State unchanged, compared as JSON text: `assert.deepEqual` recurses too deep for these trees on some runtimes. */
function sameState(s: ReturnType<typeof setup>, before: Resource[]): void {
  assert.equal(JSON.stringify(s.snapshot()), JSON.stringify(before));
}
const OVER = RESOURCE_MAX_DEPTH + 1;

function depthFailure(result: OperationResult): void {
  const r = failed(result, "INVALID_INPUT", "REPR_DEPTH_LIMIT");
  assert.equal(r.error.data.ecsonCode, "DEPTH_LIMIT");
  assert.equal(r.meta.modifiedCount, 0);
}

/** The Collection can still be listed and encoded by the Server's codec (the failure mode of D104 item 3). */
async function listable(s: ReturnType<typeof setup>, collection = "items"): Promise<void> {
  const r = okList(await s.exec({ operation: "list", collection }));
  assert.doesNotThrow(() => s.server.codec.stringify(r.resources));
}

describe("D108 depth of written Resources", () => {
  test("create: at the bound is written and listable; one level more is INVALID_INPUT, nothing written", async () => {
    const s = setup({ seed: { items: [] } });
    okList(await s.exec({ operation: "create", collection: "items", resources: deepResource("ok", AT) }));
    await listable(s);
    depthFailure(await s.exec({ operation: "create", collection: "items", resources: [{ _id: "x" }, deepResource("deep", OVER)] }));
    assert.deepEqual(s.snapshot().map((r) => r._id), ["ok"]);
    await listable(s);
  });
  test("create: partial writes check every Resource before the first write", async () => {
    const s = setup({ seed: { items: [] }, memory: { transactions: false } });
    depthFailure(await s.exec({ operation: "create", collection: "items", resources: [{ _id: "x" }, deepResource("deep", OVER)] }));
    assert.deepEqual(s.snapshot(), []);
  });
  test("create: 200,000 levels fail with INVALID_INPUT, not a stack overflow", async () => {
    const s = setup({ seed: { items: [] } });
    depthFailure(await s.exec({ operation: "create", collection: "items", resources: deepResource("deep", 200_000) }));
    assert.deepEqual(s.errors, []);
    assert.deepEqual(s.snapshot(), []);
  });
  test("create: an implicit Collection is not created by a failing create", async () => {
    const s = setup({ seed: {}, memory: { implicitCollections: true } });
    depthFailure(await s.exec({ operation: "create", collection: "fresh", resources: deepResource("deep", OVER) }));
    assert.equal(s.provider.testing.snapshot("fresh"), undefined);
  });
  test("typed values: the ECSON form counts (a bigint at the deepest level is one level more)", async () => {
    const s = setup({ seed: { items: [] } });
    depthFailure(await s.exec({ operation: "create", collection: "items", resources: deepResource("big", AT, 5n) }));
    okList(await s.exec({ operation: "create", collection: "items", resources: deepResource("big", AT - 1, 5n) }));
    await listable(s);
  });
  test("patchById: JSON Patch and Merge Patch checked after applying the patch", async () => {
    const s = setup({ seed: { items: [{ _id: "a", n: 1, o: {} }] } });
    // A value of depth AT - 1 added at /v gives a Resource of depth AT.
    okList(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "json-patch", ops: [{ op: "add", path: "/v", value: deepObject(AT - 1) }] } }));
    await listable(s);
    const before = s.snapshot();
    depthFailure(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "json-patch", ops: [{ op: "add", path: "/o/w", value: deepObject(AT - 1) }] } }));
    depthFailure(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: { w: deepObject(AT) } } }));
    sameState(s, before);
    await listable(s);
  });
  test("patchById: a patch whose value nests under a deep stored path", async () => {
    const s = setup({ seed: { items: [deepResource("a", AT - 2)] } });
    // /v/a/.../a holds 1 at depth AT - 2; {x:{}} there gives AT, {x:{y:{}}} one level more.
    const path = "/v" + "/a".repeat(AT - 3);
    depthFailure(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "json-patch", ops: [{ op: "replace", path, value: { x: { y: {} } } }] } }));
    okList(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "json-patch", ops: [{ op: "replace", path, value: { x: {} } }] } }));
    await listable(s);
  });
  test("patchByQuery: one matched Resource over the bound fails the whole operation, nothing written", async () => {
    // `b` was stored over the bound before this check existed (seeded directly): it cannot be written back as it is.
    const s = setup({ seed: { items: [{ _id: "a", n: 1 }, deepResource("b", OVER)] } });
    const before = s.snapshot();
    depthFailure(await s.exec({ operation: "patchByQuery", collection: "items", query: sql("_id != 'none'"), patch: { type: "merge-patch", doc: { n: 5 } } }));
    sameState(s, before);
  });
  test("replaceById and replaceByQuery: at the bound written, over the bound INVALID_INPUT", async () => {
    const s = setup({ seed: { items: [{ _id: "a", n: 1 }, { _id: "b", n: 2 }] } });
    okList(await s.exec({ operation: "replaceById", collection: "items", id: "a", resource: deepResource("a", AT) }));
    await listable(s);
    const before = s.snapshot();
    depthFailure(await s.exec({ operation: "replaceById", collection: "items", id: "b", resource: deepResource("b", OVER) }));
    depthFailure(await s.exec({ operation: "replaceById", collection: "items", id: "new", resource: deepResource("new", OVER) }));
    depthFailure(await s.exec({ operation: "replaceByQuery", collection: "items", query: sql("_id != 'none'"), resource: { v: deepObject(AT) } }));
    sameState(s, before);
  });
  test("clone: the copy after its patch is checked; nothing written on failure", async () => {
    const s = setup({ seed: { items: [deepResource("a", AT)] } });
    okList(await s.exec({ operation: "clone", collection: "items", id: "a", newId: "b" }));
    await listable(s);
    const before = s.snapshot();
    depthFailure(await s.exec({ operation: "clone", collection: "items", id: "a", newId: "c", patch: { type: "merge-patch", doc: { v: deepObject(AT - 1, { z: 1 }) } } }));
    sameState(s, before);
  });
  test("patches deeper than the codec limit are INVALID_PATCH before they are applied (no stack overflow)", async () => {
    const s = setup({ seed: { items: [{ _id: "a", n: 1 }] } });
    const r = failed(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "json-patch", ops: [{ op: "add", path: "/v", value: deepObject(200_000) }] } }), "INVALID_PATCH", "SUB_JSON_PATCH");
    assert.equal(r.error.data.ecsonCode, "DEPTH_LIMIT");
    // A value DEPTH_LIMIT deep (what a codec reads) inside the list of operations passes this check and fails later.
    const value = failed(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "json-patch", ops: [{ op: "add", path: "/v", value: deepObject(AT + 1) }] } }), "INVALID_INPUT", "REPR_DEPTH_LIMIT");
    assert.equal(value.error.data.ecsonCode, "DEPTH_LIMIT");
    const m = failed(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "merge-patch", doc: deepObject(200_000) } }), "INVALID_PATCH", "SUB_MERGE_PATCH");
    assert.equal(m.error.data.ecsonCode, "DEPTH_LIMIT");
    assert.deepEqual(s.errors, []);
    assert.deepEqual(s.snapshot(), [{ _id: "a", n: 1 }]);
  });
});
