import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);
import { Buffer } from "node:buffer";
import { OpaqueTemporal, UnknownTag } from "@ecson/core";
import { applyJsonPatch, applyMergePatch, assertKeyUnchanged, cloneValue, decodePatch, DEFAULT_MAX_PATCHED_SIZE, validateJsonPatch, validateMergePatch, valueSize } from "../src/patch.ts";
import { createCodec } from "@ecson/core";
import { CrudError } from "../src/errors.ts";
import type { Resource } from "../src/types.ts";

const J = (text: string) => JSON.parse(text) as Resource;
const invalid = (rule: string) => (e: unknown) => e instanceof CrudError && e.code === "INVALID_PATCH" && e.rule === rule;
const patchFails = (doc: Resource, ops: unknown) => assert.throws(() => applyJsonPatch(doc, ops), invalid("SUB_JSON_PATCH"));

describe("SUB_JSON_PATCH: RFC 6902 appendix A", () => {
  test("A.1 adding an object member", () => {
    assert.deepEqual(applyJsonPatch(J('{"foo":"bar"}'), [{ op: "add", path: "/baz", value: "qux" }]), { foo: "bar", baz: "qux" });
  });
  test("A.2 adding an array element", () => {
    assert.deepEqual(applyJsonPatch(J('{"foo":["bar","baz"]}'), [{ op: "add", path: "/foo/1", value: "qux" }]), { foo: ["bar", "qux", "baz"] });
  });
  test("A.3 removing an object member", () => {
    assert.deepEqual(applyJsonPatch(J('{"baz":"qux","foo":"bar"}'), [{ op: "remove", path: "/baz" }]), { foo: "bar" });
  });
  test("A.4 removing an array element", () => {
    assert.deepEqual(applyJsonPatch(J('{"foo":["bar","qux","baz"]}'), [{ op: "remove", path: "/foo/1" }]), { foo: ["bar", "baz"] });
  });
  test("A.5 replacing a value", () => {
    assert.deepEqual(applyJsonPatch(J('{"baz":"qux","foo":"bar"}'), [{ op: "replace", path: "/baz", value: "boo" }]), { baz: "boo", foo: "bar" });
  });
  test("A.6 moving a value", () => {
    const doc = J('{"foo":{"bar":"baz","waldo":"fred"},"qux":{"corge":"grault"}}');
    assert.deepEqual(applyJsonPatch(doc, [{ op: "move", from: "/foo/waldo", path: "/qux/thud" }]), {
      foo: { bar: "baz" },
      qux: { corge: "grault", thud: "fred" },
    });
  });
  test("A.7 moving an array element", () => {
    assert.deepEqual(applyJsonPatch(J('{"foo":["all","grass","cows","eat"]}'), [{ op: "move", from: "/foo/1", path: "/foo/3" }]), {
      foo: ["all", "cows", "eat", "grass"],
    });
  });
  test("A.8 testing a value: success", () => {
    const doc = J('{"baz":"qux","foo":["a",2,"c"]}');
    assert.deepEqual(applyJsonPatch(doc, [{ op: "test", path: "/baz", value: "qux" }, { op: "test", path: "/foo/1", value: 2 }]), doc);
  });
  test("A.9 testing a value: error", () => {
    patchFails(J('{"baz":"qux"}'), [{ op: "test", path: "/baz", value: "bar" }]);
  });
  test("A.10 adding a nested member object", () => {
    assert.deepEqual(applyJsonPatch(J('{"foo":"bar"}'), [{ op: "add", path: "/child", value: { grandchild: {} } }]), { foo: "bar", child: { grandchild: {} } });
  });
  test("A.11 ignoring unrecognized elements", () => {
    assert.deepEqual(applyJsonPatch(J('{"foo":"bar"}'), [{ op: "add", path: "/baz", value: "qux", xyz: 123 }]), { foo: "bar", baz: "qux" });
  });
  test("A.12 adding to a nonexistent target", () => {
    patchFails(J('{"foo":"bar"}'), [{ op: "add", path: "/baz/bat", value: "qux" }]);
  });
  test("A.13 invalid JSON Patch document (duplicate op member)", () => {
    patchFails(J('{"foo":"bar"}'), JSON.parse('[{"op":"add","path":"/baz","value":"qux","op":"remove"}]'));
  });
  test("A.14 ~ escape ordering", () => {
    const doc = J('{"/":9,"~1":10}');
    assert.deepEqual(applyJsonPatch(doc, [{ op: "test", path: "/~01", value: 10 }]), doc);
  });
  test("A.15 comparing strings and numbers", () => {
    patchFails(J('{"/":9,"~1":10}'), [{ op: "test", path: "/~01", value: "10" }]);
  });
  test("A.16 adding an array value", () => {
    assert.deepEqual(applyJsonPatch(J('{"foo":["bar"]}'), [{ op: "add", path: "/foo/-", value: ["abc", "def"] }]), { foo: ["bar", ["abc", "def"]] });
  });
});

describe("SUB_JSON_PATCH: rules beyond the appendix", () => {
  test("copy duplicates the value (not aliased)", () => {
    const out = applyJsonPatch({ a: { x: [1] } }, [{ op: "copy", from: "/a", path: "/b" }]);
    (out["a"] as { x: number[] }).x.push(2);
    assert.deepEqual(out, { a: { x: [1, 2] }, b: { x: [1] } });
  });
  test("the whole document is validated before applying", () => {
    const doc = { a: 1 };
    patchFails(doc, [{ op: "add", path: "/b", value: 2 }, { op: "nope", path: "/c" }]);
    patchFails(doc, [{ op: "add", path: "/b" }]);
    patchFails(doc, [{ op: "move", path: "/b" }]);
    patchFails(doc, [{ op: "add", path: "b", value: 1 }]);
    patchFails(doc, [{ op: "add", path: "/a~2", value: 1 }]);
    patchFails(doc, [{ op: "add", path: 3, value: 1 }]);
    patchFails(doc, { op: "add" });
    patchFails(doc, [null]);
    assert.deepEqual(doc, { a: 1 });
  });
  test("atomic: a failing operation leaves the document untouched", () => {
    const doc = { a: [1, 2], b: { c: 1 } };
    patchFails(doc, [{ op: "add", path: "/a/-", value: 3 }, { op: "replace", path: "/b/c", value: 9 }, { op: "remove", path: "/missing" }]);
    assert.deepEqual(doc, { a: [1, 2], b: { c: 1 } });
  });
  test("input document and op values are not mutated or aliased", () => {
    const doc = { a: { b: 1 } };
    const value = { n: [1] };
    const out = applyJsonPatch(doc, [{ op: "add", path: "/x", value }, { op: "replace", path: "/a/b", value: 2 }]);
    (out["x"] as { n: number[] }).n.push(2);
    assert.deepEqual(doc, { a: { b: 1 } });
    assert.deepEqual(value, { n: [1] });
    assert.notEqual(out, doc);
  });
  test("array index rules", () => {
    assert.deepEqual(applyJsonPatch({ a: [1] }, [{ op: "add", path: "/a/1", value: 2 }]), { a: [1, 2] });
    patchFails({ a: [1] }, [{ op: "add", path: "/a/2", value: 2 }]);
    patchFails({ a: [1] }, [{ op: "add", path: "/a/01", value: 2 }]);
    patchFails({ a: [1] }, [{ op: "add", path: "/a/-1", value: 2 }]);
    patchFails({ a: [1] }, [{ op: "add", path: "/a/x", value: 2 }]);
    patchFails({ a: [1] }, [{ op: "remove", path: "/a/1" }]);
    patchFails({ a: [1] }, [{ op: "replace", path: "/a/1", value: 2 }]);
    patchFails({ a: [1] }, [{ op: "remove", path: "/a/-" }]);
    patchFails({ a: [1] }, [{ op: "test", path: "/a/-", value: 1 }]);
    assert.deepEqual(applyJsonPatch({ a: [1, 2] }, [{ op: "remove", path: "/a/0" }]), { a: [2] });
  });
  test("replace and remove need an existing target", () => {
    patchFails({ a: 1 }, [{ op: "replace", path: "/b", value: 1 }]);
    patchFails({ a: 1 }, [{ op: "remove", path: "/b" }]);
    patchFails({ a: 1 }, [{ op: "move", from: "/b", path: "/c" }]);
    patchFails({ a: 1 }, [{ op: "copy", from: "/b", path: "/c" }]);
  });
  test("move into its own child fails; move onto itself is a no-op", () => {
    patchFails({ a: { b: 1 } }, [{ op: "move", from: "/a", path: "/a/b" }]);
    assert.deepEqual(applyJsonPatch({ a: 1 }, [{ op: "move", from: "/a", path: "/a" }]), { a: 1 });
    assert.deepEqual(applyJsonPatch({ ab: 1 }, [{ op: "move", from: "/ab", path: "/abc" }]), { abc: 1 });
  });
  test("the empty pointer addresses the whole Resource, which stays an object", () => {
    assert.deepEqual(applyJsonPatch({ a: 1 }, [{ op: "replace", path: "", value: { b: 2 } }]), { b: 2 });
    assert.deepEqual(applyJsonPatch({ a: 1 }, [{ op: "copy", from: "", path: "/self" }]), { a: 1, self: { a: 1 } });
    patchFails({ a: 1 }, [{ op: "replace", path: "", value: [1] }]);
    patchFails({ a: 1 }, [{ op: "add", path: "", value: null }]);
    patchFails({ a: 1 }, [{ op: "remove", path: "" }]);
  });
  test("test compares by type and deeply, ignoring member order", () => {
    const doc = { n: 1, o: { x: 1, y: [1, 2] } };
    applyJsonPatch(doc, [{ op: "test", path: "/o", value: { y: [1, 2], x: 1 } }]);
    patchFails(doc, [{ op: "test", path: "/o", value: { x: 1, y: [2, 1] } }]);
    patchFails(doc, [{ op: "test", path: "/o", value: { x: 1 } }]);
    patchFails(doc, [{ op: "test", path: "/n", value: "1" }]);
    patchFails(doc, [{ op: "test", path: "/n", value: null }]);
    patchFails(doc, [{ op: "test", path: "/missing", value: null }]);
  });
  test("__proto__ keys stay own data properties", () => {
    const doc = JSON.parse('{"__proto__":{"a":1}}') as Resource;
    const out = applyJsonPatch(doc, [{ op: "add", path: "/__proto__/b", value: 2 }, { op: "add", path: "/c", value: JSON.parse('{"__proto__":{"d":1}}') }]);
    assert.ok(Object.hasOwn(out, "__proto__"));
    assert.deepEqual(Object.getPrototypeOf(out), Object.prototype);
    assert.deepEqual(Object.getOwnPropertyDescriptor(out, "__proto__")?.value, { a: 1, b: 2 });
    assert.ok(Object.hasOwn(out["c"] as object, "__proto__"));
    const added = applyJsonPatch({}, [{ op: "add", path: "/__proto__", value: { polluted: true } }]);
    assert.ok(Object.hasOwn(added, "__proto__"));
    assert.equal(({} as Record<string, unknown>)["polluted"], undefined);
    assert.equal(Object.getPrototypeOf(added), Object.prototype);
    assert.ok(Object.hasOwn(applyMergePatch({}, JSON.parse('{"__proto__":{"x":1}}')), "__proto__"));
  });
});

describe("SUB_JSON_PATCH: host values", () => {
  const t0 = new Date("2026-01-01T00:00:00Z");
  test("Date and bigint are values; replace swaps the Date", () => {
    const doc = { at: t0, n: 5n };
    const out = applyJsonPatch(doc, [
      { op: "test", path: "/at", value: new Date("2026-01-01T00:00:00Z") },
      { op: "test", path: "/n", value: 5n },
      { op: "replace", path: "/at", value: new Date("2027-01-01T00:00:00Z") },
    ]);
    assert.equal((out["at"] as Date).toISOString(), "2027-01-01T00:00:00.000Z");
    assert.equal(doc.at, t0);
    assert.equal(t0.toISOString(), "2026-01-01T00:00:00.000Z");
  });
  test("test does not coerce 1 and 1n", () => {
    patchFails({ n: 1 }, [{ op: "test", path: "/n", value: 1n }]);
    patchFails({ n: 1n }, [{ op: "test", path: "/n", value: 1 }]);
  });
  test("a pointer cannot go inside Date, Map, Set, bytes or tags", () => {
    for (const leaf of [t0, new Map([["k", 1]]), new Set([1]), new Uint8Array([1]), new UnknownTag("$x", 1)]) {
      patchFails({ v: leaf }, [{ op: "add", path: "/v/k", value: 1 }]);
      patchFails({ v: leaf }, [{ op: "remove", path: "/v/0" }]);
      patchFails({ v: leaf }, [{ op: "test", path: "/v/k", value: 1 }]);
    }
  });
  test("copy of a host value is a copy", () => {
    const out = applyJsonPatch({ m: new Map([["k", [1]]]) }, [{ op: "copy", from: "/m", path: "/m2" }]);
    assert.notEqual(out["m"], out["m2"]);
    assert.deepEqual(out["m2"], out["m"]);
  });
});

describe("SUB_JSON_PATCH, SUB_MERGE_PATCH: well-formedness without a document", () => {
  const invalid = (fn: () => void, rule: string) =>
    assert.throws(fn, (e: unknown) => e instanceof CrudError && e.code === "INVALID_PATCH" && e.rule === rule);
  test("validateJsonPatch accepts a well-formed document that might not apply", () => {
    validateJsonPatch([{ op: "remove", path: "/missing" }, { op: "test", path: "/a", value: 1 }]);
  });
  test("validateJsonPatch rejects malformed documents", () => {
    invalid(() => validateJsonPatch({ op: "add" }), "SUB_JSON_PATCH");
    invalid(() => validateJsonPatch([{ op: "add", path: "/b" }]), "SUB_JSON_PATCH");
    invalid(() => validateJsonPatch([{ op: "nope", path: "/b" }]), "SUB_JSON_PATCH");
  });
  test("validateMergePatch needs an object", () => {
    validateMergePatch({ a: null });
    invalid(() => validateMergePatch(["c"]), "SUB_MERGE_PATCH");
    invalid(() => validateMergePatch(null), "SUB_MERGE_PATCH");
  });
});

describe("decodePatch: patches read as ECSON (MCP_ARGS_ECSON, HTTP_PATCH_ECSON, D115)", () => {
  const codec = createCodec();
  const seen: string[] = [];
  const decode = (tree: unknown, what: string): unknown => {
    seen.push(what);
    return codec.decode(tree as never);
  };
  test("the whole Merge Patch document is decoded, escaped names included", () => {
    const patch = decodePatch({ type: "merge-patch", doc: { at: { $date: "2026-11-06T12:00:00.000Z" }, meta: { $$x: 1 }, gone: null } }, decode);
    assert.equal(patch.type, "merge-patch");
    const doc = (patch as { doc: Record<string, unknown> }).doc;
    assert.ok(doc.at instanceof Date && doc.at.toISOString() === "2026-11-06T12:00:00.000Z");
    assert.deepEqual(doc.meta, { $x: 1 });
    assert.equal(doc.gone, null);
  });
  test("only the value members of JSON Patch operations are decoded, on copies; other members and operations stay", () => {
    seen.length = 0;
    const ops = [{ op: "add", path: "/$date", value: { $bigint: "12" } }, { op: "remove", path: "/a" }, { op: "copy", from: "/a", path: "/b" }, "junk"];
    const patch = decodePatch({ type: "json-patch", ops }, decode) as { ops: unknown[] };
    assert.deepEqual(patch.ops[0], { op: "add", path: "/$date", value: 12n });
    assert.equal(patch.ops[1], ops[1]);
    assert.equal(patch.ops[3], "junk");
    assert.deepEqual(ops[0], { op: "add", path: "/$date", value: { $bigint: "12" } }, "the input is not changed");
    assert.deepEqual(seen, ["the value of a patch operation"]);
  });
  test("a JSON Patch that is not an array is returned as it is, for SUB_JSON_PATCH to refuse", () => {
    const patch = { type: "json-patch" as const, ops: { op: "add" } };
    assert.equal(decodePatch(patch, decode), patch);
  });
});

describe("SUB_MERGE_PATCH: RFC 7396 appendix A", () => {
  const cases: [string, string, string][] = [
    ['{"a":"b"}', '{"a":"c"}', '{"a":"c"}'],
    ['{"a":"b"}', '{"b":"c"}', '{"a":"b","b":"c"}'],
    ['{"a":"b"}', '{"a":null}', "{}"],
    ['{"a":"b","b":"c"}', '{"a":null}', '{"b":"c"}'],
    ['{"a":["b"]}', '{"a":"c"}', '{"a":"c"}'],
    ['{"a":"c"}', '{"a":["b"]}', '{"a":["b"]}'],
    ['{"a":{"b":"c"}}', '{"a":{"b":"d","c":null}}', '{"a":{"b":"d"}}'],
    ['{"a":[{"b":"c"}]}', '{"a":[1]}', '{"a":[1]}'],
    ['{"e":null}', '{"a":1}', '{"e":null,"a":1}'],
    ["[1,2]", '{"a":"b","c":null}', '{"a":"b"}'],
    ["{}", '{"a":{"bb":{"ccc":null}}}', '{"a":{"bb":{}}}'],
  ];
  for (const [doc, patch, expected] of cases) {
    test(`${doc} + ${patch}`, () => assert.deepEqual(applyMergePatch(JSON.parse(doc), JSON.parse(patch)), JSON.parse(expected)));
  }
  test("a top level patch that is not an object fails (a Resource stays an object)", () => {
    for (const patch of ['["c","d"]', '["c"]', "null", '"bar"', "1"]) {
      assert.throws(() => applyMergePatch({ a: "foo" }, JSON.parse(patch)), invalid("SUB_MERGE_PATCH"));
    }
  });
});

describe("SUB_MERGE_PATCH: host values", () => {
  test("a Date replaces and is copied; arrays replace; inputs are untouched", () => {
    const when = new Date("2026-05-05T00:00:00Z");
    const doc = { at: new Date(0), tags: ["a"], keep: { x: 1 } };
    const patch = { at: when, tags: ["b"], keep: { y: 2 } };
    const out = applyMergePatch(doc, patch);
    assert.deepEqual(out, { at: when, tags: ["b"], keep: { x: 1, y: 2 } });
    assert.notEqual(out["at"], when);
    assert.notEqual(out["tags"], patch.tags);
    assert.deepEqual(doc, { at: new Date(0), tags: ["a"], keep: { x: 1 } });
    assert.deepEqual(patch, { at: when, tags: ["b"], keep: { y: 2 } });
  });
  test("a target member that is a host value is replaced by {} before merging", () => {
    assert.deepEqual(applyMergePatch({ a: new Date(0) }, { a: { b: 1, c: null } }), { a: { b: 1 } });
    assert.deepEqual(applyMergePatch({ a: 5n }, { a: { b: 1 } }), { a: { b: 1 } });
  });
  test("an undefined member is ignored", () => {
    assert.deepEqual(applyMergePatch({ a: 1 }, { a: undefined, b: 2 }), { a: 1, b: 2 });
  });
});

describe("PATCH_NO_ID, ID_COMP_KEY_FIELDS", () => {
  const id = { kind: "id" } as const;
  const noId = (before: Resource, after: Resource, key: Parameters<typeof assertKeyUnchanged>[2]) =>
    assert.throws(() => assertKeyUnchanged(before, after, key), invalid("PATCH_NO_ID"));
  test("_id key: same value passes; changed, removed or added fails", () => {
    assertKeyUnchanged({ _id: "a", x: 1 }, { _id: "a", x: 2 }, id);
    assertKeyUnchanged({ _id: { k: new Date(0) } }, { _id: { k: new Date(0) } }, id);
    noId({ _id: "a" }, { _id: "b" }, id);
    noId({ _id: "a" }, { _id: "São Paulo" }, id);
    noId({ _id: "a" }, {}, id);
    noId({}, { _id: "a" }, id);
  });
  test("ID_INVALID: an _id changed to an invalid Resource ID is INVALID_INPUT (D113)", () => {
    const invalidId = (e: unknown) => e instanceof CrudError && e.code === "INVALID_INPUT" && e.rule === "ID_INVALID";
    for (const value of [1, 1n, "", "a\nb", null, { k: 1 }]) {
      assert.throws(() => assertKeyUnchanged({ _id: "a" }, { _id: value }, id), invalidId);
    }
    assert.throws(() => assertKeyUnchanged({ _id: 1 }, { _id: 1n }, id), invalidId);
    assertKeyUnchanged({ _id: 1 }, { _id: 1, x: 2 }, id); // unchanged: the patch did not send it
  });
  test("composite key: every path is checked, also inside _id", () => {
    const key = { kind: "composite", paths: [["store"], ["number"]] } as const;
    assertKeyUnchanged({ store: 12, number: 345, total: 1 }, { store: 12, number: 345, total: 2 }, key);
    noId({ store: 12, number: 345 }, { store: 12, number: 346 }, key);
    noId({ store: 12, number: 345 }, { store: 12 }, key);
    const nested = { kind: "composite", paths: [["_id", "store"], ["_id", "number"]] } as const;
    assertKeyUnchanged({ _id: { store: 1, number: 2 } }, { _id: { number: 2, store: 1 } }, nested);
    noId({ _id: { store: 1, number: 2 } }, { _id: { store: 1, number: 3 } }, nested);
    noId({ _id: { store: 1, number: 2 } }, { _id: 7 }, nested);
  });
  test("end to end with a patch", () => {
    const before = { _id: "a", n: 1 };
    assertKeyUnchanged(before, applyJsonPatch(before, [{ op: "replace", path: "/n", value: 2 }]), id);
    noId(before, applyJsonPatch(before, [{ op: "replace", path: "/_id", value: "b" }]), id);
    noId(before, applyMergePatch(before, { _id: null }), id);
  });
  test("PATCH_NO_ID: the message names the key path with UnQuery formatPath", () => {
    const key = { kind: "composite", paths: [["_id", "a.b"], ["_id", "n"]] } as const;
    const error = (() => {
      try {
        assertKeyUnchanged({ _id: { "a.b": 1, n: 2 } }, { _id: { "a.b": 2, n: 2 } }, key);
      } catch (e) {
        return e as CrudError;
      }
      throw new assert.AssertionError({ message: "expected PATCH_NO_ID" });
    })();
    assert.equal(error.rule, "PATCH_NO_ID");
    assert.ok(error.message.includes('_id."a.b"'), error.message);
  });
});

describe("cloneValue", () => {
  test("copies plain objects, arrays, Date, Map, Set, RegExp and bytes", () => {
    const source = {
      d: new Date(5),
      m: new Map([["k", { v: 1 }]]),
      s: new Set([{ a: 1 }]),
      r: /a+/gi,
      u8: new Uint8Array([1, 2, 3]),
      f64: new Float64Array([1.5]),
      ab: new Uint8Array([9]).buffer,
      dv: new DataView(new Uint8Array([7, 8]).buffer),
      list: [{ x: [1] }],
    };
    const copy = cloneValue(source);
    assert.deepEqual(copy, source);
    assert.notEqual(copy.d, source.d);
    assert.notEqual(copy.m, source.m);
    assert.notEqual(copy.m.get("k"), source.m.get("k"));
    assert.notEqual(copy.r, source.r);
    assert.equal(copy.r.flags, "gi");
    assert.notEqual(copy.list[0], source.list[0]);
    copy.u8[0] = 99;
    new Uint8Array(copy.ab)[0] = 0;
    new Uint8Array(copy.dv.buffer)[0] = 0;
    assert.equal(source.u8[0], 1);
    assert.equal(new Uint8Array(source.ab)[0], 9);
    assert.equal(source.dv.getUint8(0), 7);
    assert.ok(copy.f64 instanceof Float64Array);
    assert.equal(copy.dv.byteLength, 2);
  });
  test("a typed array view copies only its window", () => {
    const view = new Uint8Array(new Uint8Array([1, 2, 3, 4]).buffer, 1, 2);
    const copy = cloneValue(view);
    assert.deepEqual([...copy], [2, 3]);
    assert.equal(copy.buffer.byteLength, 2);
  });
  test("opaque values are kept by reference; primitives pass through", () => {
    const tag = new UnknownTag("$x", 1);
    const opaque = new OpaqueTemporal("Instant", "2026-01-01T00:00:00Z");
    class Foo {}
    const foo = new Foo();
    const copy = cloneValue({ tag, opaque, foo, n: 1n, nil: null });
    assert.equal(copy.tag, tag);
    assert.equal(copy.opaque, opaque);
    assert.equal(copy.foo, foo);
    assert.equal(copy.n, 1n);
    assert.equal(copy.nil, null);
  });
  test("a Node Buffer is copied as a Buffer, without the deprecated Buffer constructor (DEP0005)", async () => {
    const node = typeof process !== "undefined" && process.release?.name === "node" && !("Bun" in globalThis) && !("Deno" in globalThis);
    const seen: string[] = [];
    const listen = (warning: Error & { code?: string }) => seen.push(warning.code ?? warning.name);
    if (node) process.on("warning", listen);
    try {
      const source = Buffer.from(new Uint8Array([0, 1, 2, 3, 4]).buffer, 1, 3);
      const copy = cloneValue(source);
      assert.ok(Buffer.isBuffer(copy));
      assert.deepEqual([...copy], [1, 2, 3]);
      assert.equal(copy.byteOffset, 0);
      assert.equal(copy.buffer.byteLength, 3);
      copy[0] = 9;
      assert.equal(source[0], 1);
      await new Promise((resolve) => setTimeout(resolve, 0)); // process warnings are emitted on a later tick
    } finally {
      if (node) process.off("warning", listen);
    }
    assert.ok(!seen.includes("DEP0005"), `deprecation warnings: ${seen.join(", ")}`);
  });
  test("__proto__ stays an own data property", () => {
    const source = JSON.parse('{"__proto__":{"a":1}}');
    const copy = cloneValue(source);
    assert.ok(Object.hasOwn(copy, "__proto__"));
    assert.equal(Object.getPrototypeOf(copy), Object.prototype);
  });
});

describe("PATCH_SIZE_LIMIT (D323)", () => {
  const tooLarge = invalid("PATCH_SIZE_LIMIT");
  test("valueSize counts every value and stops past the cap", () => {
    assert.equal(valueSize({ a: [1, 2, { b: null }], c: "x" }), 7);
    assert.equal(valueSize(new Date(0)), 1);
    assert.ok(valueSize(Array.from({ length: 1000 }, () => 0), 10) <= 11);
  });
  test("copies that double the Resource stop at the default limit, quickly", () => {
    const ops: unknown[] = [{ op: "add", path: "/a", value: [0, 0, 0, 0] }];
    for (let i = 0; i < 40; i++) ops.push({ op: "copy", from: "/a", path: "/a/-" });
    const started = Date.now();
    assert.throws(() => applyJsonPatch(J("{}"), ops), tooLarge);
    assert.ok(Date.now() - started < 2000, "the patch stops before building a Resource of 2^40 values");
    assert.equal(DEFAULT_MAX_PATCHED_SIZE, 1_000_000);
  });
  test("the count follows add on an existing member, remove, replace and move", () => {
    const doc = J('{"a":[1,2,3],"b":1}'); // 6 values
    assert.deepEqual(applyJsonPatch(doc, [{ op: "add", path: "/a", value: [1, 2, 3, 4] }], 7), { a: [1, 2, 3, 4], b: 1 });
    assert.throws(() => applyJsonPatch(doc, [{ op: "add", path: "/a", value: [1, 2, 3, 4, 5] }], 7), tooLarge);
    assert.deepEqual(applyJsonPatch(doc, [{ op: "replace", path: "/b", value: [0] }], 7), { a: [1, 2, 3], b: [0] });
    assert.deepEqual(applyJsonPatch(doc, [{ op: "move", from: "/a", path: "/c" }, { op: "copy", from: "/b", path: "/d" }], 7), { b: 1, c: [1, 2, 3], d: 1 });
    assert.throws(() => applyJsonPatch(doc, [{ op: "replace", path: "", value: { x: [1, 2, 3, 4, 5, 6, 7] } }], 7), tooLarge);
    assert.deepEqual(doc, { a: [1, 2, 3], b: 1 }); // never touched
  });
  test("a Merge Patch result above the limit fails", () => {
    assert.throws(() => applyMergePatch(J('{"a":1}'), { b: [1, 2, 3] }, 4), tooLarge);
    assert.deepEqual(applyMergePatch(J('{"a":1}'), { b: [1, 2] }, 5), { a: 1, b: [1, 2] });
  });
});
