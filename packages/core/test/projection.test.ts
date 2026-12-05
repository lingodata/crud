import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);
import { parseFieldList } from "../src/field-list.ts";
import { applyProjection, intersectProjections, keyPaths, normalizeProjection, samePath } from "../src/projection.ts";
import type { KeySpec, Projection, Resource } from "../src/types.ts";

const ID: KeySpec = { kind: "id" };
const COMPOSITE: KeySpec = { kind: "composite", paths: [["store"], ["number"]] };
const NESTED: KeySpec = { kind: "composite", paths: [["_id", "store"], ["_id", "number"]] };

const project = (fields: string, resource: Resource, key: KeySpec = ID): Resource =>
  applyProjection(resource, normalizeProjection(parseFieldList(fields), key));

const user = (): Resource => ({
  _id: "u1",
  name: "Ana",
  password: "secret",
  address: { street: "Rua A", zip: "01000", city: "SP" },
  tags: ["a", "b"],
});

describe("normalizeProjection (PROJECTION_FIELD_LIST)", () => {
  test("PROJECTION_INCLUDE_DEFAULT: listed paths plus _id (PROJECTION_ID)", () => {
    assert.deepEqual(normalizeProjection(parseFieldList("name,address"), ID), { include: [["name"], ["address"], ["_id"]], exclude: [] });
  });

  test("PROJECTION_EXCLUDE: only omitted paths keep include null", () => {
    assert.deepEqual(normalizeProjection(parseFieldList("-password"), ID), { include: null, exclude: [["password"]] });
  });

  test("PROJECTION_HYPHEN_OMITS: listed and omitted paths", () => {
    assert.deepEqual(normalizeProjection(parseFieldList("address,-address.zip"), ID), {
      include: [["address"], ["_id"]],
      exclude: [["address", "zip"]],
    });
  });

  test("PROJECTION_ID: an explicitly omitted _id is not added", () => {
    assert.deepEqual(normalizeProjection(parseFieldList("name,-_id"), ID), { include: [["name"]], exclude: [["_id"]] });
  });

  test("PROJECTION_ID: _id already listed is not repeated", () => {
    assert.deepEqual(normalizeProjection(parseFieldList("_id,name"), ID), { include: [["_id"], ["name"]], exclude: [] });
  });

  test("an empty list returns every Field", () => {
    assert.deepEqual(normalizeProjection([], ID), { include: null, exclude: [] });
  });

  test("ID_COMP_KEY_FIELDS: every composite key path is added, in key order", () => {
    assert.deepEqual(normalizeProjection(parseFieldList("total"), COMPOSITE).include, [["total"], ["store"], ["number"]]);
    assert.deepEqual(normalizeProjection(parseFieldList("total"), NESTED).include, [["total"], ["_id", "store"], ["_id", "number"]]);
  });

  test("ID_COMP_KEY_FIELDS: a key path omitted explicitly is not added, the others are", () => {
    assert.deepEqual(normalizeProjection(parseFieldList("total,-number"), COMPOSITE), {
      include: [["total"], ["store"]],
      exclude: [["number"]],
    });
  });
});

describe("applyProjection: the example table of section 3.3.2", () => {
  test("PROJECTION_INCLUDE_DEFAULT, PROJECTION_ID: name,address returns _id, name, address", () => {
    assert.deepEqual(project("name,address", user()), { _id: "u1", name: "Ana", address: { street: "Rua A", zip: "01000", city: "SP" } });
  });

  test("PROJECTION_EXCLUDE: -password returns every Field except password", () => {
    assert.deepEqual(project("-password", user()), {
      _id: "u1",
      name: "Ana",
      address: { street: "Rua A", zip: "01000", city: "SP" },
      tags: ["a", "b"],
    });
  });

  test("PROJECTION_HYPHEN_OMITS: address,-address.zip returns _id and address without zip", () => {
    assert.deepEqual(project("address,-address.zip", user()), { _id: "u1", address: { street: "Rua A", city: "SP" } });
  });

  test("PROJECTION_ID: name,-_id returns name only", () => {
    assert.deepEqual(project("name,-_id", user()), { name: "Ana" });
  });
});

describe("applyProjection details", () => {
  test("ID_COMP_KEY_FIELDS: composite key Fields are returned", () => {
    const order = { store: 12, number: 345, total: 99.9, notes: "x" };
    assert.deepEqual(project("total", order, COMPOSITE), { store: 12, number: 345, total: 99.9 });
    const mongo = { _id: { store: 12, number: 345, extra: 1 }, total: 99.9 };
    assert.deepEqual(project("total", mongo, NESTED), { _id: { store: 12, number: 345 }, total: 99.9 });
    assert.deepEqual(project("total,-_id", mongo, NESTED), { total: 99.9 });
  });

  test("Field order is the order of the Resource, not of the list", () => {
    assert.deepEqual(Object.keys(project("tags,name", user())), ["_id", "name", "tags"]);
  });

  test("nested selection keeps only the selected member", () => {
    assert.deepEqual(project("address.city,-_id", user()), { address: { city: "SP" } });
    assert.deepEqual(project("address.city,address,-_id", user()), { address: { street: "Rua A", zip: "01000", city: "SP" } });
    assert.deepEqual(project("address,address.city,-_id", user()), { address: { street: "Rua A", zip: "01000", city: "SP" } });
  });

  test("a path that does not exist is ignored", () => {
    assert.deepEqual(project("missing,-_id", user()), {});
    assert.deepEqual(project("-missing,-address.nothing.deeper", user()), user());
    assert.deepEqual(project("name.first", user()), { _id: "u1" }); // `name` is a string: not returned
  });

  test("decision: selecting inside an existing object keeps it, possibly empty", () => {
    assert.deepEqual(project("address.country,-_id", user()), { address: {} });
  });

  test("decision: selecting through an array selects in each plain-object element", () => {
    const doc = { _id: 1, items: [{ sku: "a", qty: 1 }, { qty: 2 }, 3, [{ sku: "n" }], null] };
    assert.deepEqual(project("items.sku", doc), { _id: 1, items: [{ sku: "a" }, {}] });
  });

  test("decision: omitting through an array removes in each plain-object element", () => {
    const doc = { _id: 1, items: [{ sku: "a", qty: 1 }, 3, { qty: 2 }] };
    assert.deepEqual(project("-items.qty", doc), { _id: 1, items: [{ sku: "a" }, 3, {}] });
  });

  test("host values are kept as they are", () => {
    const when = new Date(0);
    const doc = { _id: 1, when, big: 10n, bytes: new Uint8Array([1]) };
    const out = project("when,big,bytes", doc);
    assert.equal(out.when, when);
    assert.equal(out.big, 10n);
    assert.equal(out.bytes, doc.bytes);
  });

  test("a Field named __proto__ stays an own Field", () => {
    const doc = JSON.parse('{"_id":1,"__proto__":{"x":1},"y":2}') as Resource;
    const out = project("-y", doc);
    assert.deepEqual(Object.keys(out), ["_id", "__proto__"]);
    assert.equal(Object.getPrototypeOf(out), Object.prototype);
    assert.deepEqual(Object.getOwnPropertyDescriptor(out, "__proto__")?.value, { x: 1 });
  });

  test("never mutates and never shares containers with the Resource", () => {
    const source = user();
    const before = structuredClone(source);
    for (const fields of ["", "name,address", "-password", "address,-address.zip", "address.city"]) {
      const out = project(fields, source);
      assert.notEqual(out, source);
      if (out.address !== undefined) {
        assert.notEqual(out.address, source.address);
        (out.address as Record<string, unknown>).city = "changed";
      }
      if (out.tags !== undefined) {
        assert.notEqual(out.tags, source.tags);
        (out.tags as unknown[]).push("c");
      }
    }
    assert.deepEqual(source, before);
  });

  test("idempotent: applying the same Projection twice gives the same result", () => {
    const doc = { _id: 1, a: { b: 1, c: 2 }, items: [{ sku: "a", qty: 1 }, 3, { qty: 2 }], z: 0 };
    const projections: Projection[] = [
      { include: null, exclude: [] },
      { include: [["a", "b"], ["items", "sku"], ["_id"]], exclude: [] },
      { include: null, exclude: [["a", "c"], ["items", "qty"]] },
      { include: [["a"], ["items"]], exclude: [["a", "b"], ["items", "sku"]] },
      { include: [["a", "x"]], exclude: [] },
    ];
    for (const projection of projections) {
      const once = applyProjection(doc, projection);
      assert.deepEqual(applyProjection(once, projection), once);
    }
  });
});

describe("keyPaths and samePath (ID_COMP_KEY_FIELDS)", () => {
  test("keyPaths", () => {
    assert.deepEqual(keyPaths(ID), [["_id"]]);
    assert.deepEqual(keyPaths(NESTED), [["_id", "store"], ["_id", "number"]]);
  });

  test("samePath compares segment by segment", () => {
    assert.equal(samePath(["a", "b"], ["a", "b"]), true);
    assert.equal(samePath(["a.b"], ["a", "b"]), false);
    assert.equal(samePath(["a"], ["a", "b"]), false);
  });
});

describe("intersectProjections (D155, VIEW_COMBO_FIELDS)", () => {
  const p = (fields: string): Projection => normalizeProjection(parseFieldList(fields), ID);
  // Plain objects, arrays of objects and scalars, scalars where a path expects an object, and missing Fields.
  const resources: Resource[] = [
    user(),
    { _id: "u2", name: "Bia", address: { street: "Rua B", city: "RJ", geo: { lat: 1, lng: 2 } }, tags: [] },
    { _id: "u3", address: "unknown", items: [{ sku: "a", qty: 1, meta: { color: "red", size: 2 } }, 7, [1], { sku: "b" }] },
    { _id: "u4", items: { sku: "c", qty: 3 }, password: null },
    { _id: "u5" },
  ];
  const pairs: [string, Projection | null, Projection | null][] = [
    ["include / include", p("name,address"), p("name,password")],
    ["include / include, nested prefix kept longer", p("address,name"), p("address.city,tags")],
    ["include / include, longer path on the first side", p("address.geo.lat,items.sku"), p("address,items")],
    ["include / include, divergent siblings keep the emptied container", p("address.city,items.meta.color"), p("address.zip,items.meta.size,items.qty")],
    ["include / exclude", p("address,name,password"), p("-address.zip,-password")],
    ["exclude / include", p("-address.street,-tags"), p("address,items.sku")],
    ["exclude / exclude", p("-password"), p("-address.zip,-tags")],
    ["the Resource ID omitted on one side", p("name,-_id"), p("name,address")],
    ["null / include", null, p("items.qty,name")],
    ["exclude / null", p("-items.meta,-name"), null],
  ];
  for (const [name, a, b] of pairs) {
    test(`${name}: equals the sequential application`, () => {
      const both = intersectProjections(a, b);
      for (const resource of resources) {
        const sequential = [a, b].reduce<Resource>((r, projection) => (projection === null ? r : applyProjection(r, projection)), resource);
        assert.deepEqual(both === null ? resource : applyProjection(resource, both), sequential, JSON.stringify(resource));
      }
    });
  }

  test("null is the identity", () => {
    assert.equal(intersectProjections(null, null), null);
    assert.deepEqual(intersectProjections(p("name"), null), p("name"));
    assert.deepEqual(intersectProjections(null, p("-tags")), p("-tags"));
  });

  test("include lists intersected by prefix (the longer path kept), exclude lists united", () => {
    assert.deepEqual(intersectProjections(p("_id,total,name"), p("name,status")), { include: [["_id"], ["name"]], exclude: [] });
    assert.deepEqual(intersectProjections(p("address,-address.zip"), p("address.city,-tags")), {
      include: [["address", "city"], ["_id"]],
      exclude: [["address", "zip"], ["tags"]],
    });
  });
});
