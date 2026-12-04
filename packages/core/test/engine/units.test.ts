// Unit tests of the engine's pure helpers: Subject checks, write policy, extension registry.
import { createCodec } from "@ecson/core";
import { assert, harness } from "../../../../test-support/harness.ts";
import { CrudError } from "../../src/errors.ts";
import { ExtensionRegistry } from "../../src/extensions.ts";
import type { CollectionInfo, ProviderCapabilities } from "../../src/provider.ts";
import { assertClientId, assertNoStrayId, canonicalId, checkFieldNames, dropReservedFields } from "../../src/subject.ts";
import { ID_KEY, type KeySpec } from "../../src/types.ts";
import type { Warning } from "../../src/warnings.ts";
import { decideWriteMode, type Atomicity } from "../../src/write-policy.ts";

const { describe, test } = harness(import.meta.url);

function crud(fn: () => unknown, code: string, rule?: string): void {
  assert.throws(fn, (e: unknown) => e instanceof CrudError && e.code === code && (rule === undefined || e.rule === rule));
}

describe("subject: Field names", () => {
  test("FIELDS_NAMES: empty names fail at any depth, also inside arrays", () => {
    crud(() => checkFieldNames({ "": 1 }), "INVALID_INPUT", "FIELDS_NAMES");
    crud(() => checkFieldNames({ a: { b: { "": 1 } } }), "INVALID_INPUT", "FIELDS_NAMES");
    crud(() => checkFieldNames({ a: [{ ok: 1 }, { "": 1 }] }), "INVALID_INPUT", "FIELDS_NAMES");
  });
  test("FIELDS_NO_PREFIXES: names starting with $ or @ fail; elsewhere they are fine", () => {
    crud(() => checkFieldNames({ $a: 1 }), "INVALID_INPUT", "FIELDS_NO_PREFIXES");
    crud(() => checkFieldNames({ a: { "@b": 1 } }), "INVALID_INPUT", "FIELDS_NO_PREFIXES");
    checkFieldNames({ "a$": 1, "Customer name": 2, "Total.value": 3, _x: 4 });
  });
  test("INVALID_PATCH variant for patch results", () => {
    crud(() => checkFieldNames({ $a: 1 }, "INVALID_PATCH"), "INVALID_PATCH", "FIELDS_NO_PREFIXES");
  });
  test("host values are not entered (D47)", () => {
    checkFieldNames({ m: new Map([["$x", 1]]), d: new Date(0) });
  });
});

describe("subject: reserved Fields", () => {
  test("FIELDS_RESERVED_UNSUPPORTED: _meta dropped with FIELD_IGNORED unless an extension handles it", () => {
    const warnings: Warning[] = [];
    const out = dropReservedFields({ _id: "a", _meta: { version: 1 }, x: 1 }, new Set(), (w) => warnings.push(w));
    assert.deepEqual(out, { _id: "a", x: 1 });
    assert.deepEqual(warnings.map((w) => [w.code, w.field]), [["FIELD_IGNORED", "_meta"]]);
    const kept = dropReservedFields({ _meta: {} }, new Set(["_meta"]), () => assert.fail("no Warning"));
    assert.deepEqual(kept, { _meta: {} });
  });
  test("FIELDS_RESERVED: _id with a top-level composite key fails", () => {
    const key: KeySpec = { kind: "composite", paths: [["country"], ["city"]] };
    crud(() => assertNoStrayId({ _id: "x", country: "BR", city: "SP" }, key), "INVALID_INPUT", "FIELDS_RESERVED");
    assertNoStrayId({ country: "BR", city: "SP" }, key);
    assertNoStrayId({ _id: { country: "BR" } }, { kind: "composite", paths: [["_id", "country"]] });
  });
});

describe("subject: Resource IDs", () => {
  const caps = (ids: Partial<ProviderCapabilities["ids"]> = {}) =>
    ({ ids: { clientIds: true, generator: "core", kinds: ["uuid-hex", "uuid-base64url", "slug"], ...ids } }) as ProviderCapabilities;
  const info: CollectionInfo = { slug: "items", key: ID_KEY };
  test("ID_INVALID, RES_NO_IDS: Client IDs must be valid, then need clientIds and an accepted kind", () => {
    assertClientId("order_1", info, caps());
    crud(() => assertClientId("order_1", info, caps({ clientIds: false })), "NEGOTIATION", "RES_NO_IDS");
    crud(() => assertClientId(42, info, caps()), "INVALID_INPUT", "ID_INVALID");
    crud(() => assertClientId("", info, caps({ clientIds: false })), "INVALID_INPUT", "ID_INVALID");
    crud(() => assertClientId("a b", info, caps()), "NEGOTIATION", "RES_NO_IDS"); // a valid string, but `string` is not among the kinds
    assertClientId("a b", info, caps({ kinds: ["string"] }));
    crud(() => assertClientId("order_1", info, caps({ kinds: ["uuid-hex"] })), "NEGOTIATION", "RES_NO_IDS");
    assertClientId("0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90", info, caps({ kinds: ["uuid-hex"] }));
    crud(() => assertClientId("order_1", { ...info, idKinds: ["uuid-base64url"] }, caps()), "NEGOTIATION", "RES_NO_IDS");
  });
  test("composite keys are not Client IDs (D48)", () => {
    assertClientId("a=1", { slug: "x", key: { kind: "composite", paths: [["a"]] } }, caps({ clientIds: false }));
  });
  test("canonicalId: composite IDs compare by canonical text (D30)", () => {
    const key: KeySpec = { kind: "composite", paths: [["country"], ["city"]] };
    assert.equal(canonicalId("%22country%22=BR&city=SP", key), "country=BR&city=SP");
    assert.equal(canonicalId("abc", ID_KEY), "abc");
  });
});

describe("write policy (design 6.8)", () => {
  const none: Atomicity = { transaction: false, atomic: false };
  const tx: Atomicity = { transaction: true, atomic: true };
  const declared: Atomicity = { transaction: false, atomic: true };
  const strict = { strict: true } as const;
  const lenient = { strict: false } as const;
  test("single Resource", () => {
    assert.equal(decideWriteMode({ strict, several: false, atomicity: none, lateWarnings: false }), "single");
  });
  test("WRITE_ATOMIC_TRANSACTIONAL: several Resources with atomicity are atomic", () => {
    assert.equal(decideWriteMode({ strict, several: true, atomicity: tx, lateWarnings: false }), "atomic");
    assert.equal(decideWriteMode({ strict: lenient, several: true, atomicity: declared, lateWarnings: false }), "atomic");
  });
  test("WRITE_ATOMIC_STRICT: strict, several, not atomic fails unless WRITE_FAILED is allowed", () => {
    crud(() => decideWriteMode({ strict, several: true, atomicity: none, lateWarnings: false }), "UNSUPPORTED", "WRITE_ATOMIC_STRICT");
    crud(() => decideWriteMode({ strict: { strict: true, allow: ["LIMIT_REDUCED"] }, several: true, atomicity: none, lateWarnings: false }), "UNSUPPORTED", "WRITE_ATOMIC_STRICT");
    assert.equal(decideWriteMode({ strict: { strict: true, allow: ["WRITE_FAILED"] }, several: true, atomicity: none, lateWarnings: false }), "partial");
  });
  test("WRITE_PARTIAL: lenient, several, not atomic", () => {
    assert.equal(decideWriteMode({ strict: lenient, several: true, atomicity: none, lateWarnings: false }), "partial");
  });
  test("WRITE_STRICT_LATE_WARNINGS: strict with late Warnings needs a transaction, one or several Resources", () => {
    crud(() => decideWriteMode({ strict, several: false, atomicity: none, lateWarnings: true }), "UNSUPPORTED", "WRITE_STRICT_LATE_WARNINGS");
    crud(() => decideWriteMode({ strict, several: true, atomicity: declared, lateWarnings: true }), "UNSUPPORTED", "WRITE_STRICT_LATE_WARNINGS");
    assert.equal(decideWriteMode({ strict, several: false, atomicity: tx, lateWarnings: true }), "single");
    assert.equal(decideWriteMode({ strict: lenient, several: false, atomicity: none, lateWarnings: true }), "single");
  });
});

describe("extension registry", () => {
  test("claimant: exact names and */ patterns over Slugs", () => {
    const registry = new ExtensionRegistry([
      { name: "schema", spec: "schema", versions: ["0.1.0"], reservedCollections: ["@schema"] },
      { name: "views", spec: "views", versions: ["0.1.0"], reservedCollections: ["*/@views"] },
    ]);
    assert.equal(registry.claimant("@schema")?.name, "schema");
    assert.equal(registry.claimant("orders/@views")?.name, "views");
    assert.equal(registry.claimant("a b/@views"), undefined);
    assert.equal(registry.claimant("@operations"), undefined);
  });
  test("hooks run in order", async () => {
    const registry = new ExtensionRegistry([
      { name: "a", spec: "a", versions: ["0.1.0"], beforeWrite: ({ next }) => ({ ...next, a: 1 }), afterRead: ({ resources }) => resources.map((r) => ({ ...r, ra: 1 })) },
      { name: "b", spec: "b", versions: ["0.1.0"], beforeWrite: async ({ next }) => ({ ...next, b: next.a }) },
    ]);
    const ctx = { warn: () => {}, warnOnce: () => {}, stored: (r: never) => r, clock: () => 0, principal: undefined, codec: createCodec(), read: async () => null, annotate: () => {}, local: new Map(), input: "ecson" as const };
    assert.deepEqual(await registry.beforeWrite({ operation: "create", collection: "x", previous: null, next: {} }, ctx), { a: 1, b: 1 });
    assert.deepEqual(await registry.afterRead({ operation: "get", collection: "x", resources: [{}] }, ctx), [{ ra: 1 }]);
  });
});
