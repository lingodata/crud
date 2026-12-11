import { assert, harness } from "../../../test-support/harness.ts";
import { requirementsOf, unmetRequirements } from "@crud-api/conformance";
import type { Requirement } from "@crud-api/conformance";
import type { Provider, ProviderCapabilities } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import type { MemoryOptions } from "@crud-api/memory";
import { hostCapabilities, missingHostCapabilities } from "../src/requirements.ts";

const { describe, test } = harness(import.meta.url);

/** The unmet requirements of `config` against a memory provider built from `options`. */
function unmetFor(config: Record<string, unknown>, options: MemoryOptions = {}): string[] {
  const provider = createMemoryProvider(options);
  return unmetRequirements(requirementsOf(config), provider.capabilities(), provider);
}

/** A provider that declares `capabilities` and has (or lacks) a testing harness. */
function fakeProvider(capabilities: ProviderCapabilities, testing: Provider["testing"]): Provider {
  return { ...createMemoryProvider(), capabilities: () => capabilities, testing } as Provider;
}

describe("requirementsOf", () => {
  test("a case without options.provider needs only the testing harness", () => {
    const requirements = requirementsOf({});
    assert.deepEqual(
      requirements.map((r) => r.option),
      ["testing.seed", "testing.snapshot"],
    );
    assert.ok(requirements.every((r) => r.kind === "harness"));
  });

  test("one requirement per member of options.provider", () => {
    const config = { transactions: false, maxLimit: 2, generator: "provider", idKinds: ["slug"], nativeTypes: ["$date"], operators: ["eq"], queryFormats: ["application/x"], collections: {}, failWrites: [], nativeQuery: {}, wat: 1 };
    const byOption = new Map(requirementsOf(config).map((r) => [r.option, r] as const));
    assert.deepEqual(byOption.get("transactions"), { kind: "equal", option: "transactions", value: false });
    assert.deepEqual(byOption.get("maxLimit"), { kind: "equal", option: "maxLimit", value: 2 });
    assert.deepEqual(byOption.get("generator"), { kind: "equal", option: "generator", value: "provider" });
    assert.deepEqual(byOption.get("idKinds"), { kind: "set", option: "idKinds", value: ["slug"] });
    assert.deepEqual(byOption.get("nativeTypes"), { kind: "set", option: "nativeTypes", value: ["$date"] });
    assert.deepEqual(byOption.get("operators"), { kind: "set", option: "operators", value: ["eq"] });
    assert.deepEqual(byOption.get("queryFormats"), { kind: "list", option: "queryFormats", value: ["application/x"] });
    assert.deepEqual(byOption.get("collections"), { kind: "harness", option: "collections", member: "seed" });
    assert.deepEqual(byOption.get("failWrites"), { kind: "configurable", option: "failWrites" });
    assert.deepEqual(byOption.get("nativeQuery"), { kind: "configurable", option: "nativeQuery" });
    assert.deepEqual(byOption.get("wat"), { kind: "unknown", option: "wat" });
  });

  test("nativeTypes 'all' is kept as 'all'", () => {
    const r = requirementsOf({ nativeTypes: "all" }).find((x) => x.option === "nativeTypes");
    assert.deepEqual(r, { kind: "set", option: "nativeTypes", value: "all" });
  });

  test("nativeTypesIncluding: at least the listed tags, 'all' meets any list (D124)", () => {
    assert.deepEqual(requirementsOf({ nativeTypesIncluding: ["$date"] }).at(-1), { kind: "subset", option: "nativeTypesIncluding", value: ["$date"] });
    assert.deepEqual(unmetFor({ nativeTypesIncluding: ["$date", "$rel"] }), []);
    assert.deepEqual(unmetFor({ nativeTypesIncluding: ["$date"] }, { nativeTypes: ["$date", "$bigint"] }), []);
    assert.deepEqual(unmetFor({ nativeTypesIncluding: ["$date", "$rel"] }, { nativeTypes: ["$date"] }), [
      'nativeTypesIncluding: requested at least ["$date","$rel"], the provider declares ["$date"]',
    ]);
    assert.throws(() => requirementsOf({ nativeTypesIncluding: "all" }), /must be a list of strings/);
  });

  test("a member of the wrong type is a bug of the case", () => {
    assert.throws(() => requirementsOf({ transactions: "yes" }), /options\.provider\.transactions must be a boolean/);
    assert.throws(() => requirementsOf({ maxLimit: "2" }), /options\.provider\.maxLimit must be a number/);
    assert.throws(() => requirementsOf({ generator: 1 }), /options\.provider\.generator must be "core" or "provider"/);
    assert.throws(() => requirementsOf({ idKinds: "slug" }), /options\.provider\.idKinds must be a list of strings/);
    assert.throws(() => requirementsOf({ nativeTypes: 3 }), /options\.provider\.nativeTypes must be "all" or a list of strings/);
  });

  test("ownSchema: false is honoured by the factory; any other value is a bug of the case (S112)", () => {
    assert.deepEqual(requirementsOf({ ownSchema: false }).at(-1), { kind: "configurable", option: "ownSchema" });
    assert.deepEqual(unmetFor({ ownSchema: false }), []);
    assert.throws(() => requirementsOf({ ownSchema: true }), /options\.provider\.ownSchema must be false/);
    assert.throws(() => requirementsOf({ ownSchema: ["orders"] }), /options\.provider\.ownSchema must be false/);
  });
});

describe("requirements of enabled extensions (D153 amended)", () => {
  test("schema needs system storage and listCollections; other extensions nothing", () => {
    const requirements = requirementsOf({}, ["metadata", "schema", "schema", "relationships"]);
    assert.deepEqual(
      requirements.slice(2).map((r) => [r.kind, r.option]),
      [
        ["systemStorage", "extensions.schema"],
        ["listCollections", "extensions.schema"],
      ],
    );
  });

  test("views needs system storage only (D165)", () => {
    assert.deepEqual(requirementsOf({}, ["views", "metadata"]).slice(2).map((r) => [r.kind, r.option]), [["systemStorage", "extensions.views"]]);
    const without = createMemoryProvider({ systemCollections: false });
    const requirements = requirementsOf({}, ["views"]);
    assert.deepEqual(unmetRequirements(requirements, without.capabilities(), without), ["extensions.views: the system storage does not declare systemCollections"]);
    assert.deepEqual(unmetRequirements(requirements, without.capabilities(), without, "data"), []);
    assert.deepEqual(unmetRequirements(requirements, createMemoryProvider().capabilities(), createMemoryProvider()), []);
  });

  test("async needs system storage only (D176)", () => {
    assert.deepEqual(requirementsOf({}, ["async"]).slice(2).map((r) => [r.kind, r.option]), [["systemStorage", "extensions.async"]]);
    const without = createMemoryProvider({ systemCollections: false });
    const requirements = requirementsOf({}, ["async"]);
    assert.deepEqual(unmetRequirements(requirements, without.capabilities(), without), ["extensions.async: the system storage does not declare systemCollections"]);
    assert.deepEqual(unmetRequirements(requirements, without.capabilities(), without, "data"), []);
    assert.deepEqual(unmetRequirements(requirements, createMemoryProvider().capabilities(), createMemoryProvider()), []);
  });

  test("systemStorage applies to the system storage, listCollections to the data provider", () => {
    const requirements = requirementsOf({}, ["schema"]);
    const without = createMemoryProvider({ systemCollections: false });
    const noList = { ...createMemoryProvider(), listCollections: undefined } as Provider;
    assert.deepEqual(unmetRequirements(requirements, without.capabilities(), without), ["extensions.schema: the system storage does not declare systemCollections"]);
    assert.deepEqual(unmetRequirements(requirements, without.capabilities(), without, "data"), []);
    assert.deepEqual(unmetRequirements(requirements, without.capabilities(), without, "system"), ["extensions.schema: the system storage does not declare systemCollections"]);
    assert.deepEqual(unmetRequirements(requirements, noList.capabilities(), noList), ["extensions.schema: the provider has no listCollections"]);
    assert.deepEqual(unmetRequirements(requirements, noList.capabilities(), noList, "system"), []);
  });
});

describe("unmetRequirements", () => {
  test("every boolean member must equal the declared capability", () => {
    const members: [string, MemoryOptions][] = [
      ["transactions", { transactions: true }],
      ["count", { count: true }],
      ["offset", { offset: true }],
      ["cursor", { cursor: true }],
      ["clientIds", { clientIds: true }],
      ["implicitCollections", { implicitCollections: true }],
      ["systemCollections", { systemCollections: true }],
      ["projection", { projection: true }],
      ["lateWarnings", { lateWarnings: true }],
      ["sortFields", { sortFields: true }],
      ["sortNullsLowest", { sortNullsLowest: true }],
    ];
    for (const [member, options] of members) {
      assert.deepEqual(unmetFor({ [member]: true }, options), [], `${member} met`);
      const unmet = unmetFor({ [member]: false }, options);
      assert.equal(unmet.length, 1, `${member} unmet`);
      assert.match(unmet[0] as string, new RegExp(`^${member}: requested false, the provider declares true$`));
    }
  });

  test("lateWarnings absent from the capabilities means false", () => {
    const provider = createMemoryProvider();
    const { lateWarnings: _, ...rest } = provider.capabilities();
    const caps = rest as ProviderCapabilities;
    assert.deepEqual(unmetRequirements(requirementsOf({ lateWarnings: false }), caps, provider), []);
    assert.equal(unmetRequirements(requirementsOf({ lateWarnings: true }), caps, provider).length, 1);
  });

  test("maxLimit, defaultLimit and generator must be equal", () => {
    assert.deepEqual(unmetFor({ maxLimit: 2, defaultLimit: 1, generator: "provider" }, { maxLimit: 2, defaultLimit: 1, generator: "provider" }), []);
    assert.deepEqual(unmetFor({ maxLimit: 2 }, { maxLimit: 3 }), ["maxLimit: requested 2, the provider declares 3"]);
    assert.deepEqual(unmetFor({ maxLimit: 2 }), ["maxLimit: requested 2, the provider declares none"]);
    assert.deepEqual(unmetFor({ defaultLimit: 1 }, { defaultLimit: 5 }), ["defaultLimit: requested 1, the provider declares 5"]);
    assert.deepEqual(unmetFor({ generator: "provider" }), ['generator: requested "provider", the provider declares "core"']);
  });

  test("idKinds and operators are compared as sets", () => {
    assert.deepEqual(unmetFor({ idKinds: ["uuid-hex", "slug"] }, { idKinds: ["slug", "uuid-hex"] }), []);
    assert.deepEqual(unmetFor({ idKinds: ["slug"] }, { idKinds: ["slug", "uuid-hex"] }), ['idKinds: requested ["slug"], the provider declares ["slug","uuid-hex"]']);
    assert.deepEqual(unmetFor({ operators: ["eq", "ne"] }, { operators: ["ne", "eq"] }), []);
    assert.equal(unmetFor({ operators: ["eq"] }, { operators: ["eq", "ne"] }).length, 1);
  });

  test("nativeTypes: a set of tags, 'all' only equals 'all'", () => {
    assert.deepEqual(unmetFor({ nativeTypes: ["$date", "$bigint"] }, { nativeTypes: ["$bigint", "$date"] }), []);
    assert.deepEqual(unmetFor({ nativeTypes: "all" }), []);
    assert.deepEqual(unmetFor({ nativeTypes: ["$date"] }), ['nativeTypes: requested ["$date"], the provider declares "all"']);
    assert.deepEqual(unmetFor({ nativeTypes: "all" }, { nativeTypes: ["$date"] }), ['nativeTypes: requested "all", the provider declares ["$date"]']);
  });

  test("queryFormats is compared as a list, in order", () => {
    const nativeQuery = () => null;
    assert.deepEqual(unmetFor({ queryFormats: ["a/x", "b/y"] }, { queryFormats: ["a/x", "b/y"], nativeQuery }), []);
    assert.equal(unmetFor({ queryFormats: ["a/x", "b/y"] }, { queryFormats: ["b/y", "a/x"], nativeQuery }).length, 1);
  });

  test("failWrites and nativeQuery are the factory's business: met once it returned a provider", () => {
    assert.deepEqual(unmetFor({ failWrites: [{ id: "b", code: "CONFLICT" }], nativeQuery: {} }), []);
  });

  test("pipeline (D165) is met by the memory pipeline format with the same combination flags", () => {
    assert.deepEqual(requirementsOf({ pipeline: true }).find((r) => r.option === "pipeline"), { kind: "pipeline", option: "pipeline", filter: true, sort: true });
    assert.deepEqual(requirementsOf({ pipeline: { sort: false } }).find((r) => r.option === "pipeline"), { kind: "pipeline", option: "pipeline", filter: true, sort: false });
    assert.deepEqual(unmetFor({ pipeline: true }, { pipeline: true }), []);
    assert.deepEqual(unmetFor({ pipeline: {} }, { pipeline: { filter: true } }), []);
    assert.deepEqual(unmetFor({ pipeline: { sort: false } }, { pipeline: { sort: false } }), []);
    const format = "application/vnd.crud-api.memory-pipeline+json";
    assert.deepEqual(unmetFor({ pipeline: true }), [`pipeline: requested the format ${format} with nativeCombination {"filter":true,"sort":true}, the provider declares [] with nativeCombination none`]);
    assert.equal(unmetFor({ pipeline: true }, { pipeline: { sort: false } }).length, 1, "another combination is unmet");
    assert.equal(unmetFor({ pipeline: { filter: false, sort: false } }, { pipeline: true }).length, 1);
    // An undeclared nativeCombination means the provider cannot combine (the core reads it so): it meets { filter: false, sort: false }.
    const bare = createMemoryProvider({ pipeline: true });
    const caps = { ...bare.capabilities() };
    delete (caps as { nativeCombination?: unknown }).nativeCombination;
    assert.deepEqual(unmetRequirements(requirementsOf({ pipeline: { filter: false, sort: false } }), caps, bare), []);
    assert.equal(unmetRequirements(requirementsOf({ pipeline: true }), caps, bare).length, 1);
    assert.throws(() => requirementsOf({ pipeline: false }), /options\.provider\.pipeline must be true or an object/);
    assert.throws(() => requirementsOf({ pipeline: { sort: 1 } }), /options\.provider\.pipeline\.sort must be a boolean/);
  });

  test("schema (D149) is met by a provider with schema hooks, unmet without them", () => {
    assert.deepEqual(requirementsOf({ schema: { ownSchema: {} } }).find((r) => r.option === "schema"), { kind: "schemaHooks", option: "schema" });
    assert.deepEqual(unmetFor({ schema: { ownSchema: { orders: { total: "integer" } } } }, { schema: { ownSchema: { orders: { total: "integer" } } } }), []);
    assert.deepEqual(unmetFor({ schema: { ownSchema: {} } }), ["schema: the provider has no schema hooks (provider.schema)"]);
    assert.throws(() => requirementsOf({ schema: 1 }), /options\.provider\.schema must be an object/);
  });

  test("unknown members are unmet, never ignored", () => {
    assert.deepEqual(unmetFor({ wat: true, name: "x" }), ["unknown option wat", "unknown option name"]);
  });

  test("the testing harness must have seed and snapshot", () => {
    const caps = createMemoryProvider().capabilities();
    assert.deepEqual(unmetRequirements(requirementsOf({}), caps, fakeProvider(caps, undefined)), [
      "testing.seed: the provider has no testing harness",
      "testing.snapshot: the provider has no testing harness",
    ]);
    const noSnapshot = { seed: () => undefined } as unknown as Provider["testing"];
    assert.deepEqual(unmetRequirements(requirementsOf({ collections: {} }), caps, fakeProvider(caps, noSnapshot)), ["testing.snapshot: the provider has no testing.snapshot"]);
    const noSeed = { snapshot: () => undefined } as unknown as Provider["testing"];
    assert.deepEqual(unmetRequirements(requirementsOf({ collections: {} }), caps, fakeProvider(caps, noSeed)), [
      "testing.seed: the provider has no testing.seed",
      "collections: the provider has no testing.seed",
    ]);
  });

  test("a requirement list built by hand is checked the same way", () => {
    const requirements: Requirement[] = [{ kind: "equal", option: "transactions", value: false }];
    assert.equal(unmetFor({}).length, 0);
    const provider = createMemoryProvider();
    assert.deepEqual(unmetRequirements(requirements, provider.capabilities(), provider), ["transactions: requested false, the provider declares true"]);
  });
});

describe("host capabilities (common format, section 5)", () => {
  test("missingHostCapabilities lists what the host lacks", () => {
    assert.deepEqual(missingHostCapabilities({}), []);
    assert.deepEqual(missingHostCapabilities({ requires: ["temporal-native", "nope"] }, { "temporal-native": true }), ["nope"]);
    assert.deepEqual(missingHostCapabilities({ requires: ["toString"] }, {}), ["toString"]);
  });

  test("hostCapabilities detects the host", () => {
    assert.equal(hostCapabilities["temporal-native"], (globalThis as { Temporal?: unknown }).Temporal !== undefined);
    assert.equal(typeof hostCapabilities.float16array, "boolean");
    assert.equal(typeof hostCapabilities.buffer, "boolean");
  });
});
