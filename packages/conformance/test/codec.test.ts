// The description language with the Server codec of a case (D88).
import { assert, harness } from "../../../test-support/harness.ts";
import { conformance, fromDescription, hostEquals, keySpecOf, matches, toDescription } from "@crud-api/conformance";
import { createCodec, Rel, UnknownTag } from "@ecson/core";

const { describe, test } = harness(import.meta.url);

// The default codec reads `$rel` since @ecson/core 0.2.0; `core` leaves the References and Error type sets out (D111).
const codec = createCodec();
const core = createCodec({ typeSets: { references: false, error: false } });
const rel = (id: string) => ({ type: "unknown", tag: "$rel", value: { collection: "users", id } });

describe("description options: codec", () => {
  test("an unknown description whose tag the codec knows builds the codec's host value", () => {
    assert.ok(fromDescription(rel("u1"), { codec }) instanceof Rel);
    assert.ok(fromDescription(rel("u1")) instanceof UnknownTag);
    assert.ok(fromDescription(rel("u1"), { codec: core }) instanceof UnknownTag);
    const nested = fromDescription({ type: "object", value: { list: [rel("u1")], set: { type: "set", values: [rel("u2")] } } }, { codec }) as { list: unknown[]; set: Set<unknown> };
    assert.ok(nested.list[0] instanceof Rel);
    assert.ok([...nested.set][0] instanceof Rel);
    const other = fromDescription({ type: "unknown", tag: "$acme.x", value: 1 }, { codec });
    assert.ok(other instanceof UnknownTag);
    assert.throws(() => fromDescription({ type: "unknown", tag: "$date", value: "2025-01-01T00:00:00Z" }, { codec }), /core ECSON tag/);
  });

  test("extension host values compare by their typed value", () => {
    const a = fromDescription(rel("u1"), { codec });
    assert.ok(hostEquals(a, fromDescription(rel("u1"), { codec }), { codec }));
    assert.equal(hostEquals(a, fromDescription(rel("u2"), { codec }), { codec }), false);
    assert.equal(hostEquals(a, fromDescription(rel("u1"), { codec })), false); // without the codec, two class instances differ
    assert.equal(hostEquals(a, new UnknownTag("$rel", { collection: "users", id: "u1" }), { codec }), false);
    assert.equal(hostEquals(a, { $rel: { collection: "users", id: "u1" } }, { codec }), false); // a plain object is no typed value
    class Point {
      x = 1;
    }
    assert.equal(hostEquals(new Point(), new Point(), { codec }), false);
    assert.ok(matches({ owner: a, tags: [a] }, { type: "object", value: { owner: rel("u1"), tags: [rel("u1")] } }, { codec }));
    assert.equal(matches({ owner: a }, { type: "object", value: { owner: rel("u2") } }, { codec }), false);
    assert.ok(matches(new Map([[a, a]]), { type: "map", entries: [[rel("u1"), { type: "match", kind: "any" }]] }, { codec }));
  });

  test("toDescription describes an extension value as its typed value", () => {
    const a = fromDescription(rel("u1"), { codec });
    assert.deepEqual(toDescription({ owner: a }, { codec }), { type: "object", value: { owner: rel("u1") } });
    assert.deepEqual(toDescription(a), { type: "host", name: "object", constructor: "Rel" });
    class Point {
      x = 1;
    }
    assert.deepEqual(toDescription(new Point(), { codec }), { type: "host", name: "object", constructor: "Point" });
  });
});

describe("keySpecOf", () => {
  test('"_id", missing, or a list of field path texts', () => {
    assert.deepEqual(keySpecOf(undefined), { kind: "id" });
    assert.deepEqual(keySpecOf("_id"), { kind: "id" });
    assert.deepEqual(keySpecOf(["store", "_id.n"]), { kind: "composite", paths: [["store"], ["_id", "n"]] });
    assert.throws(() => keySpecOf([]), /key must be/);
    assert.throws(() => keySpecOf("x"), /key must be/);
  });
});

test("conformance declares the kit for the CRUD Base vectors", () => {
  assert.equal(conformance.spec, "crud-base");
  assert.equal(conformance.version, "0.2.0");
  assert.equal(conformance.kit, "@crud-api/conformance");
  assert.equal(conformance.vectorFormat, 1);
  assert.ok(Object.isFrozen(conformance));
});
