import { assert, harness } from "../../../../test-support/harness.ts";
import { createMemoryProvider } from "../../../memory/src/index.ts";
import type { Extension } from "../../src/extensions.ts";
import { createCrudServer } from "../../src/server.ts";
import { createCodec, references, Rel } from "@ecson/core";
import { formatCompositeId } from "../../src/ids.ts";
import { counterRandom, failed, NOW, ok, okList, setup } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

const ext = (name: string, more: Partial<Extension> = {}): Extension => ({ name, spec: name, versions: ["0.1.0"], ...more });

describe("design 7: extensions at construction", () => {
  test("extension names are unique", () => {
    const provider = createMemoryProvider();
    assert.throws(() => createCrudServer({ provider, extensions: [ext("a"), ext("a")] }), /extension a is enabled twice/);
  });
  test("a required extension must be enabled; the error names both", () => {
    const provider = createMemoryProvider();
    assert.throws(() => createCrudServer({ provider, extensions: [ext("schema", { requires: ["metadata"] })] }), /schema requires extension metadata/);
    createCrudServer({ provider, extensions: [ext("metadata"), ext("schema", { requires: ["metadata"] })] });
  });
  test("ERROR_EXTENSION_CODES, WARN_EXTENSION_CODES: Base codes cannot be reused", () => {
    const provider = createMemoryProvider();
    assert.throws(() => createCrudServer({ provider, extensions: [ext("x", { errorCodes: ["CONFLICT"] })] }), /Base code/);
    assert.throws(() => createCrudServer({ provider, extensions: [ext("x", { warningCodes: ["PARAM_IGNORED"] })] }), /Base code/);
    createCrudServer({ provider, extensions: [ext("x", { errorCodes: ["X_FAILED"], warningCodes: ["X_NOTICE"] })] });
  });
  test("META_CRUD_SPECS: the description lists the Base and each extension spec, and the extension names", () => {
    const { server } = setup({ server: { extensions: [ext("metadata", { versions: ["0.1.0", "0.2.0"] })] } });
    assert.deepEqual(server.description.specs, { base: ["0.2.0"], metadata: ["0.1.0", "0.2.0"] });
    assert.deepEqual(server.description.extensions, ["metadata"]);
    assert.ok(Object.isFrozen(server.description));
  });
  test("META_CRUD_SPECS: `specs` replaces the default Base declaration", () => {
    const { server } = setup({ server: { specs: { base: ["0.1.0", "0.2.0"] } } });
    assert.deepEqual(server.description.specs, { base: ["0.1.0", "0.2.0"] });
  });
  test("an invalid supported version is a configuration error", () => {
    assert.throws(() => createCrudServer({ provider: createMemoryProvider(), specs: { base: ["0.2"] } }));
  });
});

describe("design 6.10: system storage resolution", () => {
  test("`system` when given", () => {
    const provider = createMemoryProvider({ systemCollections: false });
    const system = createMemoryProvider({ name: "sys" });
    assert.equal(createCrudServer({ provider, system }).system, system);
  });
  test("otherwise the data provider when it declares systemCollections", () => {
    const provider = createMemoryProvider();
    assert.equal(createCrudServer({ provider }).system, provider);
  });
  test("otherwise null, which is fine without extensions that need it", () => {
    const provider = createMemoryProvider({ systemCollections: false });
    assert.equal(createCrudServer({ provider, extensions: [ext("metadata")] }).system, null);
  });
  test("the server does not start when an extension needs system storage and there is none", () => {
    const provider = createMemoryProvider({ systemCollections: false });
    assert.throws(
      () => createCrudServer({ provider, extensions: [ext("views", { needsSystemStorage: true }), ext("async", { needsSystemStorage: true })] }),
      (e: unknown) => e instanceof Error && /views, async/.test(e.message) && /systemCollections/.test(e.message) && /`system`/.test(e.message),
    );
    const system = createMemoryProvider();
    assert.equal(createCrudServer({ provider, system, extensions: [ext("views", { needsSystemStorage: true })] }).system, system);
  });
  test("the server does not start when the given `system` does not declare systemCollections", () => {
    const provider = createMemoryProvider();
    const system = createMemoryProvider({ name: "sys", systemCollections: false });
    assert.throws(
      () => createCrudServer({ provider, system, extensions: [ext("views", { needsSystemStorage: true })] }),
      (e: unknown) => e instanceof Error && /views/.test(e.message) && /sys/.test(e.message) && /systemCollections/.test(e.message),
    );
    assert.equal(createCrudServer({ provider, system, extensions: [ext("metadata")] }).system, system);
  });
});

describe("defaults", () => {
  test("ID_UUID: the core generates UUIDv7 in uuid-hex from the injected clock and random source", async () => {
    const { exec } = setup();
    const created = okList(await exec({ operation: "create", collection: "items", resources: { a: 1 } }));
    const id = created.resources[0]?._id as string;
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(Number.parseInt(id.replaceAll("-", "").slice(0, 12), 16), NOW);
  });
  test("generateId overrides the generator (D63)", async () => {
    let n = 0;
    const { exec } = setup({ server: { generateId: () => `gen-${++n}` } });
    const created = okList(await exec({ operation: "create", collection: "items", resources: [{ a: 1 }, { a: 2 }] }));
    assert.deepEqual(created.resources.map((r) => r._id), ["gen-1", "gen-2"]);
  });
  test("META_RES_FALLBACK: representations default to ECSON then JSON", async () => {
    const { exec } = setup();
    assert.equal(ok(await exec({ operation: "list", collection: "items" })).meta.representation, "ecson");
    const json = setup({ server: { representations: ["json"] } });
    assert.equal(ok(await json.exec({ operation: "list", collection: "items" })).meta.representation, "json");
  });
  test("the default random source works without injection", async () => {
    const provider = createMemoryProvider();
    provider.testing.seed("items", []);
    const server = createCrudServer({ provider, clock: () => NOW });
    const a = ok(await server.execute({ operation: "list", collection: "items" })).meta.correlationId;
    const b = ok(await server.execute({ operation: "list", collection: "items" })).meta.correlationId;
    assert.notEqual(a, b);
  });
  test("execute never throws for operation failures", async () => {
    const server = createCrudServer({ provider: createMemoryProvider(), clock: () => NOW, random: counterRandom() });
    const result = await server.execute({ operation: "get", collection: "missing", id: "x" });
    assert.equal(result.ok, false);
  });
});

describe("design 6.4: the Server's ECSON codec (D75)", () => {
  const codec = createCodec({ types: [references] });
  const coreCodec = createCodec({ typeSets: { references: false, error: false } });
  const a = new Rel({ collection: "users", id: "a" });
  const b = new Rel({ collection: "users", id: "b" });
  const seed = { items: [{ _id: "x", owner: b }, { _id: "y", owner: new Set([1]) }, { _id: "z", owner: a }] };

  test("defaults to the default codec of @ecson/core (with References and Error) and is exposed on the server", () => {
    assert.deepEqual(setup().server.codec.tags, createCodec().tags);
    assert.ok(setup().server.codec.tags.includes("$rel"));
    assert.equal(setup({ server: { codec } }).server.codec, codec);
  });
  test("SORTING_TYPES: the provider sorts a Rel Field by its tag $rel with the Server's codec", async () => {
    const withCodec = setup({ seed, server: { codec } });
    const sorted = okList(await withCodec.exec({ operation: "list", collection: "items", params: { sort: "owner" } }));
    assert.deepEqual(sorted.resources.map((r) => r._id), ["z", "x", "y"]); // $rel < $set
    // without one, the default codec, which knows `$rel` (D111)
    const byDefault = setup({ seed });
    const sortedByDefault = okList(await byDefault.exec({ operation: "list", collection: "items", params: { sort: "owner" } }));
    assert.deepEqual(sortedByDefault.resources.map((r) => r._id), ["z", "x", "y"]);
    // with the References type set left out a Rel is outside the ECSON model and sorts after every ECSON type
    const core = setup({ seed, server: { codec: coreCodec } });
    const plain = okList(await core.exec({ operation: "list", collection: "items", params: { sort: "owner" } }));
    assert.equal(plain.resources[0]?._id, "y");
  });
  test("SUB_SEARCH_QUERY: ECSON values of a Search Query are read with the Server's codec and the evaluator matches them (D82)", async () => {
    const holdsRel = (value: unknown): boolean =>
      value instanceof Rel || (typeof value === "object" && value !== null && Object.values(value).some(holdsRel));
    for (const [options, expected] of [[{ codec }, true], [{}, true], [{ codec: coreCodec }, false]] as const) {
      const s = setup({ seed, server: options });
      let filter: unknown;
      const prepare = s.provider.prepare.bind(s.provider);
      s.provider.prepare = (request, ctx) => {
        if (request.kind === "find") filter = request.filter;
        return prepare(request, ctx);
      };
      const r = await s.exec({ operation: "list", collection: "items", query: { format: "application/vnd.unquery+json", text: '{"owner":{"$rel":{"collection":"users","id":"a"}}}' } });
      assert.equal(holdsRel(filter), expected);
      // D82: the memory provider hands the Server's codec to the UnQuery evaluator, so a Rel operand matches exactly;
      // without References the operand is an UnknownTag, which matches nothing here (no stored Rel is an unknown tag).
      assert.deepEqual(okList(r).resources.map((x) => x._id), expected ? ["z"] : []);
    }
  });
  test("ID_COMP_KEY_URLENCODED: a composite key holding a Rel is written, read and conflicts with the Server's codec", async () => {
    const s = setup({ seed: {}, server: { codec } });
    const key = { kind: "composite" as const, paths: [["country"], ["owner"]] };
    s.provider.testing.seed("grants", [], { key });
    const created = okList(await s.exec({ operation: "create", collection: "grants", resources: { country: "BR", owner: a, n: 1 } }));
    assert.ok(created.resources[0]?.owner instanceof Rel);
    const id = formatCompositeId(["BR", a], key.paths, { codec });
    const got = ok(await s.exec({ operation: "get", collection: "grants", id }));
    assert.equal((got.resources as { n: number }).n, 1);
    failed(await s.exec({ operation: "create", collection: "grants", resources: { country: "BR", owner: a } }), "CONFLICT", "RES_CONFLICT");
    const patched = okList(await s.exec({ operation: "patchById", collection: "grants", id, patch: { type: "merge-patch", doc: { n: 2 } } }));
    assert.equal(patched.resources[0]?.n, 2);
    assert.ok(patched.resources[0]?.owner instanceof Rel);
  });
});
