import { assert, harness } from "../../../test-support/harness.ts";
import { ConformanceMismatch, failWritesOf, prepareEngineCase, providerConfigOf, runEngineCase, separateSystem, toDescription } from "@crud-api/conformance";
import type { VectorCase, VectorFile } from "@crud-api/conformance";
import { createMemoryProvider } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";
import { relationships } from "@crud-api/relationships";
import { Rel, UnknownTag } from "@ecson/core";

const { describe, test } = harness(import.meta.url);

const file: VectorFile = { format: 1, spec: "crud-base", specVersion: "0.2.0", title: "engine tests", cases: [] };

const item = (id: string, extra: Record<string, unknown> = {}) => ({ type: "object", value: { _id: id, ...extra } });
const relOf = (id: string) => ({ type: "unknown", tag: "$rel", value: { collection: "users", id } });

function caseOf(partial: Partial<VectorCase>): VectorCase {
  return { name: "case", rule: "RES_RESOURCES_FOUND", op: "execute", input: { operation: "get", collection: "items", id: "a" }, ...partial };
}

const mismatch = (pattern: RegExp) => (e: unknown) => e instanceof ConformanceMismatch && pattern.test(e.message);

describe("runEngineCase", () => {
  test("passes a case whose result, meta and state match", async () => {
    await runEngineCase(
      caseOf({ fixtures: { items: [item("a", { n: 1 })] }, expect: { result: item("a", { n: 1 }), meta: {}, state: { items: [item("a", { n: 1 })], other: null } } }),
      file,
      createMemoryProvider(),
    );
  });

  test("passes an expected failure (code, rule, target) and its error.state", async () => {
    await runEngineCase(
      caseOf({ fixtures: { items: [] }, error: { rule: "RES_MATCHING_REQUIRED", code: "NOT_FOUND", target: "resource", state: { items: [] } } }),
      file,
      createMemoryProvider(),
    );
  });

  test("a different result is a ConformanceMismatch", async () => {
    const testCase = caseOf({ fixtures: { items: [item("a", { n: 1 })] }, expect: { result: item("a", { n: 2 }), meta: {} } });
    await assert.rejects(runEngineCase(testCase, file, createMemoryProvider()), mismatch(/^result: expected .*\n {3}got /s));
  });

  test("meta and state mismatches name the member", async () => {
    const meta = caseOf({ fixtures: { items: [item("a")] }, expect: { result: item("a"), meta: { representation: "json" } } });
    await assert.rejects(runEngineCase(meta, file, createMemoryProvider()), mismatch(/^meta\.representation: expected "json"/));
    const state = caseOf({ fixtures: { items: [item("a")] }, expect: { result: item("a"), meta: {}, state: { items: [] } } });
    await assert.rejects(runEngineCase(state, file, createMemoryProvider()), mismatch(/^expect\.state\.items: expected \[\]/));
    const missing = caseOf({ fixtures: { items: [item("a")] }, expect: { result: item("a"), meta: {}, state: { items: null } } });
    await assert.rejects(runEngineCase(missing, file, createMemoryProvider()), mismatch(/^expect\.state\.items: expected no Collection/));
    const absent = caseOf({ fixtures: { items: [item("a")] }, expect: { result: item("a"), meta: {}, state: { other: [] } } });
    await assert.rejects(runEngineCase(absent, file, createMemoryProvider()), mismatch(/^expect\.state\.other: the Collection does not exist/));
  });

  test("success when a failure is expected, and the opposite, are mismatches", async () => {
    const success = caseOf({ fixtures: { items: [item("a")] }, error: { rule: "RES_MATCHING_REQUIRED", code: "NOT_FOUND" } });
    await assert.rejects(runEngineCase(success, file, createMemoryProvider()), mismatch(/^expected error NOT_FOUND, got \{"type":"object"/));
    const failure = caseOf({ fixtures: { items: [] }, expect: { result: null, meta: {} } });
    await assert.rejects(runEngineCase(failure, file, createMemoryProvider()), mismatch(/^expected success, got NOT_FOUND \(rule RES_MATCHING_REQUIRED\)/));
  });

  test("a failure with other code, or a wrong error.state, is a mismatch", async () => {
    const code = caseOf({ fixtures: { items: [] }, error: { rule: "RES_CONFLICT", code: "CONFLICT" } });
    await assert.rejects(runEngineCase(code, file, createMemoryProvider()), mismatch(/^error code \(rule RES_MATCHING_REQUIRED\)/));
    const state = caseOf({ fixtures: { items: [] }, error: { rule: "RES_MATCHING_REQUIRED", code: "NOT_FOUND", state: { items: [item("x")] } } });
    await assert.rejects(runEngineCase(state, file, createMemoryProvider()), mismatch(/^NOT_FOUND \(rule RES_MATCHING_REQUIRED\) as expected, but error\.state\.items: expected/));
  });

  test("a case without expect.result is reported", async () => {
    const testCase = caseOf({ fixtures: { items: [item("a")] }, expect: { meta: {} } });
    await assert.rejects(runEngineCase(testCase, file, createMemoryProvider()), mismatch(/needs expect\.result/));
  });

  test("options.clock and options.ids reach the server", async () => {
    await runEngineCase(
      caseOf({
        input: { operation: "create", collection: "items", resources: [{ type: "object", value: { n: 1 } }] },
        fixtures: { items: [] },
        options: { ids: ["new-1"], clock: "2026-01-01T00:00:00Z" },
        expect: { result: [item("new-1", { n: 1 })], meta: { ids: ["new-1"] }, state: { items: [item("new-1", { n: 1 })] } },
      }),
      file,
      createMemoryProvider(),
    );
  });

  test("options.server.extensions enables extensions by name (D124)", async () => {
    const created = { _id: "a", _meta: { type: "object", value: { version: 1, hash: { type: "match", kind: "crc32-base64url" }, events: { type: "match", kind: "any" } } } };
    await runEngineCase(
      caseOf({
        input: { operation: "create", collection: "items", resources: { type: "object", value: { _id: "a" } } },
        fixtures: { items: [] },
        options: { server: { extensions: ["metadata"] } },
        expect: { result: [{ type: "object", value: created }], meta: {} },
      }),
      file,
      createMemoryProvider(),
    );
    const prepared = await prepareEngineCase(caseOf({ options: { server: { extensions: ["metadata"] } } }), file, createMemoryProvider(), { extensions: [] });
    assert.deepEqual(prepared.server.description.extensions, ["metadata"]);
  });

  test("an unknown extension name is a bug of the case", async () => {
    await assert.rejects(prepareEngineCase(caseOf({ options: { server: { extensions: ["nope"] } } }), file, createMemoryProvider()), /unknown extension "nope"/);
    await assert.rejects(prepareEngineCase(caseOf({ options: { server: { extensions: [{ extension: "nope" }] } } }), file, createMemoryProvider()), /unknown extension "nope"/);
    await assert.rejects(prepareEngineCase(caseOf({ options: { server: { extensions: [{ extension: "relationships", options: 1 }] } } }), file, createMemoryProvider()), /options must be an object/);
  });

  test("{ extension, options } builds an extension with options (D133)", async () => {
    const rel = (value: unknown) => ({ type: "unknown", tag: "$rel", value });
    const posts = [{ type: "object", value: { _id: "p1", a: rel({ collection: "posts", id: "p1" }) } }];
    await runEngineCase(
      caseOf({
        input: { operation: "get", collection: "posts", id: "p1", params: { expand: "a.a" } },
        fixtures: { posts },
        options: { server: { extensions: [{ extension: "relationships", options: { maxDepth: 1 } }] } },
        expect: {
          result: { type: "object", value: { _id: "p1", a: rel({ collection: "posts", id: "p1", data: { _id: "p1", a: { $rel: { collection: "posts", id: "p1" } } } }) } },
          meta: { warnings: [{ code: "EXPAND_DEPTH_LIMITED", field: "a.a" }] },
        },
      }),
      file,
      createMemoryProvider(),
    );
    const prepared = await prepareEngineCase(caseOf({ options: { server: { extensions: ["relationships", "metadata"] } } }), file, createMemoryProvider());
    assert.deepEqual(prepared.server.description.extensions, ["relationships", "metadata"]);
  });

  test("the case's options and order win over the kit's extensions; before constraints hold (D137)", async () => {
    const given = [metadata(), relationships()];
    const one = await prepareEngineCase(caseOf({ options: { server: { extensions: [{ extension: "relationships", options: { maxDepth: 1 } }] } } }), file, createMemoryProvider(), { extensions: given });
    assert.deepEqual(one.server.description.extensions, ["relationships", "metadata"]);
    const two = await prepareEngineCase(caseOf({ options: { server: { extensions: ["metadata"] } } }), file, createMemoryProvider(), { extensions: [relationships()] });
    assert.deepEqual(two.server.description.extensions, ["relationships", "metadata"]);
  });
});

describe("the Schema extension in the kit (D139, D140)", () => {
  const ID_SCHEMA = { type: "object", properties: { _id: { type: "string" } } };
  const schemaItem = (id: string, extra: Record<string, unknown> = {}) => toDescription({ _id: id, validation: "lenient", schema: ID_SCHEMA, ...extra });
  const hasSchema = (extensions: unknown[]) => caseOf({ options: { server: { extensions } } });

  test("schema is built by the kit, with options, and runs before metadata and relationships (before)", async () => {
    const prepared = await prepareEngineCase(hasSchema(["metadata", "relationships", "schema"]), file, createMemoryProvider());
    assert.deepEqual(prepared.server.description.extensions, ["schema", "relationships", "metadata"]);
    await assert.rejects(prepareEngineCase(hasSchema([{ extension: "schema", options: { forceStrict: 1 } }]), file, createMemoryProvider()), /forceStrict must be a boolean/);
  });

  test("forceStrict: true stores every schema as strict, with VALIDATION_FORCED (SCHEMA_FORCED_STRICT)", async () => {
    const testCase = caseOf({
      input: { operation: "create", collection: "@schema", resources: schemaItem("items") },
      fixtures: { items: [] },
      options: { server: { extensions: ["metadata", { extension: "schema", options: { forceStrict: true } }] } },
      expect: { result: [toDescription({ _id: "items", validation: "strict", schema: ID_SCHEMA, _meta: { version: 1, hash: "L2_l7Q", events: { created: { timestamp: new Date("2025-12-01T00:00:00.000Z") } } } })], meta: { warnings: [{ code: "VALIDATION_FORCED" }] } },
    });
    await runEngineCase(testCase, file, createMemoryProvider());
  });

  test("system: separate seeds the @ fixtures into the system storage and reads their state from it", async () => {
    const system = createMemoryProvider();
    const data = createMemoryProvider();
    const testCase = caseOf({
      input: { operation: "get", collection: "@schema", id: "items" },
      fixtures: { items: [], "@schema": [schemaItem("items")] },
      options: { server: { system: "separate", extensions: ["schema", "metadata"] } },
      expect: { result: schemaItem("items"), meta: {}, state: { items: [], "@schema": [schemaItem("items")] } },
    });
    await runEngineCase(testCase, file, data, { system });
    assert.deepEqual(data.testing.snapshot("@schema") ?? [], [], "the data provider holds no @schema Resource");
    assert.equal(system.testing.snapshot("@schema")?.length, 1);
    assert.equal(system.testing.snapshot("items"), undefined, "the system storage holds no data Collection");
    const prepared = await prepareEngineCase(testCase, file, createMemoryProvider(), { system });
    assert.equal(prepared.system, system);
  });

  test("system: separate needs the system storage from the caller; other values are bugs of the case", async () => {
    const separate = caseOf({ options: { server: { system: "separate" } } });
    await assert.rejects(prepareEngineCase(separate, file, createMemoryProvider()), /"separate": the caller must give the system storage/);
    await assert.rejects(prepareEngineCase(caseOf({ options: { server: { system: "own" } } }), file, createMemoryProvider()), /options\.server\.system must be "separate", got "own"/);
    assert.equal(separateSystem(separate), true);
    assert.equal(separateSystem(caseOf({})), false);
    // Without "separate" the system storage given is ignored.
    assert.equal((await prepareEngineCase(caseOf({}), file, createMemoryProvider(), { system: createMemoryProvider() })).system, undefined);
  });

  test("options.provider.schema reaches the memory provider; meta.annotations is compared like other meta members", async () => {
    const testCase = caseOf({
      input: { operation: "get", collection: "items", id: "a" },
      fixtures: { items: [item("a")], "@schema": [schemaItem("items", { _meta: { version: 3 } })] },
      options: { server: { extensions: ["schema", "metadata"] } },
      expect: { result: item("a"), meta: { annotations: { schema: { collection: "items", version: 3 } } } },
    });
    await runEngineCase(testCase, file, createMemoryProvider());
    const wrong = { ...testCase, expect: { result: item("a"), meta: { annotations: { schema: { collection: "items", version: 4 } } } } };
    await assert.rejects(runEngineCase(wrong, file, createMemoryProvider()), mismatch(/^meta\.annotations: expected /));
  });
});

describe("the Views extension in the kit (D165)", () => {
  const view = (id: string, extra: Record<string, unknown> = {}) => toDescription({ _id: id, query: { total: { "@gte": 10 } }, ...extra });
  const viewsCase = (partial: Partial<VectorCase>) => caseOf({ options: { server: { extensions: ["schema", "views", "metadata"] } }, ...partial });

  test("views is built by the kit; a View read on <slug>/@views is a stored Resource", async () => {
    const prepared = await prepareEngineCase(viewsCase({}), file, createMemoryProvider());
    assert.ok(prepared.server.description !== undefined);
    await runEngineCase(
      viewsCase({ input: { operation: "get", collection: "items/@views", id: "big" }, fixtures: { items: [], "items/@views": [view("big")] }, expect: { result: view("big"), meta: {} } }),
      file,
      createMemoryProvider(),
    );
  });

  test("{ extension: views, options: { views } } gives configuration Views; listByView runs them with the pipeline format", async () => {
    const testCase = viewsCase({
      input: { operation: "listByView", collection: "items", view: "big" },
      options: { server: { extensions: ["schema", "metadata", { extension: "views", options: { views: { items: [{ _id: "big", query: { total: { "@gte": 10 } } }] } } }] }, provider: { pipeline: true } },
      fixtures: { items: [item("a", { total: 5 }), item("b", { total: 15 })] },
      expect: { result: [item("b", { total: 15 })], meta: {} },
    });
    await runEngineCase(testCase, file, createMemoryProvider({ pipeline: true }));
    await assert.rejects(prepareEngineCase(viewsCase({ options: { server: { extensions: ["schema", "metadata", { extension: "views", options: { wat: 1 } }] } } }), file, createMemoryProvider()), /unknown option wat/);
  });

  test("viewParams is read as ECSON: a { $date } reaches the template as a Date, an ISO string as the string the Schema converts", async () => {
    const at = (iso: string) => new Date(iso);
    const since = view("since", {
      query: { at: { "@gte": "{{since}}" } },
      params: { type: "object", properties: { since: { type: "string", format: "date-time", estype: "date" } }, required: ["since"] },
    });
    const run = (viewParams: unknown, result: unknown[]) =>
      runEngineCase(
        viewsCase({
          input: { operation: "listByView", collection: "events", view: "since", viewParams },
          fixtures: { events: [toDescription({ _id: "e1", at: at("2026-01-10T00:00:00.000Z") }), toDescription({ _id: "e2", at: at("2026-09-10T00:00:00.000Z") })], "events/@views": [since] },
          expect: { result, meta: {} },
        }),
        file,
        createMemoryProvider(),
      );
    const e2 = toDescription({ _id: "e2", at: at("2026-09-10T00:00:00.000Z") });
    await run({ since: { $date: "2026-06-01T00:00:00.000Z" } }, [e2]);
    await run({ since: "2026-06-01T00:00:00.000Z" }, [e2]);
  });

  test("system: separate sends the <slug>/@views fixtures and state to the system storage", async () => {
    const system = createMemoryProvider();
    const data = createMemoryProvider();
    const testCase = viewsCase({
      input: { operation: "get", collection: "items/@views", id: "big" },
      fixtures: { items: [], "items/@views": [view("big")] },
      options: { server: { system: "separate", extensions: ["schema", "views", "metadata"] } },
      expect: { result: view("big"), meta: {}, state: { items: [], "items/@views": [view("big")] } },
    });
    await runEngineCase(testCase, file, data, { system });
    assert.deepEqual(data.testing.snapshot("items/@views") ?? [], [], "the data provider holds no View");
    assert.equal(system.testing.snapshot("items/@views")?.length, 1);
    assert.equal(system.testing.snapshot("items"), undefined);
  });
});

describe("prepareEngineCase", () => {
  test("seeds options.provider.collections info, so any provider gets the key; listed Collections exist", async () => {
    const provider = createMemoryProvider(); // knows nothing of the key: the info comes with seed
    const testCase = caseOf({
      input: { operation: "get", collection: "orders", id: "store=12&number=345" },
      fixtures: { orders: [{ type: "object", value: { store: 12, number: 345, total: 9 } }] },
      options: { provider: { collections: { orders: { key: ["store", "number"] }, empty: { atomic: true } } } },
      expect: { result: { type: "object", value: { store: 12, number: 345, total: 9 } }, meta: {}, state: { empty: [] } },
    });
    await runEngineCase(testCase, file, provider);
    assert.deepEqual(await provider.collection("empty", {}), { slug: "empty", key: { kind: "id" }, atomic: true });
  });

  test("a $rel fixture is a Rel with options.server.codec references or none, an UnknownTag with core (D88, D111)", async () => {
    const fixtures = { items: [item("a", { owner: relOf("u1") })] };
    const withCodec = await prepareEngineCase(caseOf({ fixtures, options: { server: { codec: "references" } } }), file, createMemoryProvider());
    assert.ok((await withCodec.provider.testing?.snapshot("items"))?.[0]?.owner instanceof Rel);
    assert.ok(withCodec.descriptionOptions.codec !== undefined);
    assert.equal(withCodec.server.codec, withCodec.descriptionOptions.codec);
    await withCodec.compareState({ items: [item("a", { owner: relOf("u1") })] }, false);
    await assert.rejects(withCodec.compareState({ items: [item("a", { owner: relOf("u2") })] }, false, "error.state"), mismatch(/^error\.state\.items: expected .*\n {3}got .*"tag":"\$rel","value":\{"collection":"users","id":"u1"\}/s));

    // without a name, the default codec, which reads `$rel` since @ecson/core 0.2.0
    const without = await prepareEngineCase(caseOf({ fixtures }), file, createMemoryProvider());
    assert.ok((await without.provider.testing?.snapshot("items"))?.[0]?.owner instanceof Rel);
    assert.equal(without.server.codec, without.descriptionOptions.codec);
    await without.compareState({ items: [item("a", { owner: relOf("u1") })] }, false);

    // `core` leaves the References type set out: `$rel` is an unknown tag
    const core = await prepareEngineCase(caseOf({ fixtures, options: { server: { codec: "core" } } }), file, createMemoryProvider());
    assert.ok((await core.provider.testing?.snapshot("items"))?.[0]?.owner instanceof UnknownTag);
    assert.ok(!core.server.codec.tags.includes("$rel"));
    await core.compareState({ items: [item("a", { owner: relOf("u1") })] }, false);
    await assert.rejects(prepareEngineCase(caseOf({ options: { server: { codec: "bson" } } }), file, createMemoryProvider()), /"references" or "core"/);
  });

  test("compareState: ordered and multiset comparison", async () => {
    const prepared = await prepareEngineCase(caseOf({ fixtures: { items: [item("a"), item("b")] } }), file, createMemoryProvider());
    await prepared.compareState({ items: [item("b"), item("a")] }, false);
    await prepared.compareState({ items: [item("a"), item("b")] }, true);
    await assert.rejects(prepared.compareState({ items: [item("b"), item("a")] }, true), mismatch(/\(ordered\)/));
    await assert.rejects(prepared.compareState({ items: [item("a")] }, false), mismatch(/^expect\.state\.items/));
    await assert.rejects(prepared.compareState([], false), /must be an object of Collections/);
    await prepared.compareState(undefined, false);
  });

  test("extensions reach the server; internal errors are collected", async () => {
    const extension = { name: "sample", spec: "sample", versions: ["0.1.0"] };
    const prepared = await prepareEngineCase(caseOf({}), file, createMemoryProvider(), { extensions: [extension] });
    assert.deepEqual(prepared.server.description.extensions, ["sample"]);
    assert.deepEqual(prepared.internalErrors, []);
  });

  test("bugs of the case are plain errors, not mismatches", async () => {
    await assert.rejects(prepareEngineCase(caseOf({ options: { server: { codec: "bson" } } }), file, createMemoryProvider()), (e: unknown) => !(e instanceof ConformanceMismatch) && /options\.server\.codec must be "references"/.test(String(e)));
    await assert.rejects(prepareEngineCase(caseOf({ options: { clock: "soon" } }), file, createMemoryProvider()), /options\.clock/);
    await assert.rejects(prepareEngineCase(caseOf({ options: { ids: [1] } }), file, createMemoryProvider()), /options\.ids must be a list of strings/);
    await assert.rejects(prepareEngineCase(caseOf({ options: { provider: { collections: [] } } }), file, createMemoryProvider()), /collections must be an object/);
    await assert.rejects(prepareEngineCase(caseOf({ options: { provider: { collections: { o: { key: [] } } } } }), file, createMemoryProvider()), /key must be/);
    const noHarness = { ...createMemoryProvider(), testing: undefined, name: "bare" };
    await assert.rejects(prepareEngineCase(caseOf({}), file, noHarness), /provider bare has no testing harness/);
    await assert.rejects(runEngineCase(caseOf({ input: 5, expect: { result: null, meta: {} } }), file, createMemoryProvider()), /execute: input must be an object/);
    const ids = caseOf({ input: { operation: "create", collection: "items", resources: [{ type: "object", value: {} }, { type: "object", value: {} }] }, fixtures: { items: [] }, options: { ids: ["one"] }, expect: { result: null, meta: {} } });
    await assert.rejects(runEngineCase(ids, file, createMemoryProvider()), /expected success, got INTERNAL.*original: options\.ids: the case needs more IDs than it lists/s);
  });
});

describe("providerConfigOf", () => {
  test("options.provider, {} when omitted, an error when not an object", () => {
    assert.deepEqual(providerConfigOf({}), {});
    assert.deepEqual(providerConfigOf({ options: { provider: { count: false } } }), { count: false });
    assert.throws(() => providerConfigOf({ options: { provider: [] } }), /options\.provider must be an object/);
  });
});

describe("failWritesOf", () => {
  const key = { kind: "id" } as const;
  const insert = { kind: "insert", collection: "items", key, resources: [] } as never;
  const replace = { kind: "replace", collection: "items", key, id: "a", resource: { _id: "a" } } as never;

  test("undefined stays undefined; a malformed list is a bug of the case", () => {
    assert.equal(failWritesOf(undefined), undefined);
    assert.throws(() => failWritesOf({ id: "a" }), /must be a list/);
    assert.throws(() => failWritesOf([{ id: "a" }]), /entries are/);
    assert.throws(() => failWritesOf([{ id: "a", code: "CONFLICT", data: 1 }]), /entries are/);
  });

  test("the listed Resource fails with code, rule and a copy of data; others and other kinds pass", () => {
    const data = { retryAfter: 30 };
    const fail = failWritesOf([{ id: "a", code: "INTERNAL", rule: "R", data }, { id: "b", code: "CONFLICT", on: "replace" }]);
    assert.ok(fail !== undefined);
    const error = fail(insert, { _id: "a" });
    assert.equal(error?.code, "INTERNAL");
    assert.equal(error?.rule, "R");
    assert.deepEqual(error?.data, { retryAfter: 30 });
    assert.notEqual(error?.data, data);
    assert.equal(fail(insert, { _id: "c" }), undefined);
    assert.equal(fail(insert, { _id: "b" }), undefined);
    assert.equal(fail(replace, { _id: "b" })?.code, "CONFLICT");
  });
});
