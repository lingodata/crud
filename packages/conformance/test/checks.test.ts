// Harness checks of the kit (design 10.4): native storage cases (`inspectNative`), `prepare` purity and insert order,
// with negative self-tests: providers that break each property must fail (or be skipped), never pass.
import { assert, harness } from "../../../test-support/harness.ts";
import { checkInsertOrder, checkPreparePurity, ConformanceMismatch, defineProviderConformance, runInspectNativeCase, runProviderConformance } from "@crud-api/conformance";
import type { BundledVectorFile, ProviderConfig, VectorCase } from "@crud-api/conformance";
import type { PrimitiveRequest, PrimitiveResult, Provider, Resource, TestHarness } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import type { MemoryOptions } from "@crud-api/memory";
import { createCodec } from "@ecson/core";
import { harnessChecks } from "../src/checks.ts";
import { defineVectorFiles, runVectorFiles } from "../src/kit.ts";

const { describe, test } = harness(import.meta.url);

const fileOf = (...cases: VectorCase[]): BundledVectorFile => ({ file: "base/native.json", format: 1, spec: "crud-base", specVersion: "0.2.0", title: "native tests", cases });

const at = { type: "date", value: "2025-12-01T10:00:00.000Z" };

function nativeCase(partial: Partial<VectorCase> = {}): VectorCase {
  return {
    name: "a native $date",
    rule: "REPR_NATIVE_STORAGE",
    op: "inspectNative",
    input: { collection: "items", resource: { type: "object", value: { _id: "a", at } }, path: ["at"] },
    fixtures: { items: [] },
    expect: { ecsonTag: "$date" },
    ...partial,
  };
}

const mismatch = (pattern: RegExp) => (e: unknown) => e instanceof ConformanceMismatch && pattern.test(e.message);

/** A memory provider honouring `nativeTypes` and `generator` (the members these tests use). */
const memory = (config: ProviderConfig): Provider => createMemoryProvider(config as MemoryOptions);

/** The memory provider with some members replaced. */
const wrap = (overrides: (base: ReturnType<typeof createMemoryProvider>) => Partial<Provider>, options: MemoryOptions = {}): Provider => {
  const base = createMemoryProvider(options);
  return { ...base, ...overrides(base) } as Provider;
};

const withoutInspect = (provider: Provider): Provider => {
  const { inspectNative: _, ...testing } = provider.testing as TestHarness;
  return { ...provider, testing };
};

describe("runInspectNativeCase", () => {
  test("passes when the stored value reads back as the expected tag", async () => {
    await runInspectNativeCase(nativeCase(), fileOf(), createMemoryProvider());
  });

  test("passes a downgrade: null and the TYPE_DOWNGRADED Warning of the create", async () => {
    const testCase = nativeCase({ expect: { ecsonTag: null, warnings: [{ code: "TYPE_DOWNGRADED", field: "at" }] } });
    await runInspectNativeCase(testCase, fileOf(), createMemoryProvider({ nativeTypes: [] }));
  });

  test("another tag is a ConformanceMismatch naming both and the native type", async () => {
    await assert.rejects(runInspectNativeCase(nativeCase(), fileOf(), createMemoryProvider({ nativeTypes: [] })), mismatch(/^ecsonTag: expected "\$date", got null \(nativeType string\)/));
  });

  test("Warnings are compared like meta.warnings: omitted means none", async () => {
    await assert.rejects(runInspectNativeCase(nativeCase({ expect: { ecsonTag: null } }), fileOf(), createMemoryProvider({ nativeTypes: [] })), mismatch(/^warnings: expected \[\], got/));
  });

  test("a create that fails is a ConformanceMismatch", async () => {
    await assert.rejects(runInspectNativeCase(nativeCase({ fixtures: {} }), fileOf(), createMemoryProvider()), mismatch(/^create failed: NOT_FOUND \(rule COLLECTION_NOT_FOUND\)/));
  });

  test("a provider without testing.inspectNative is an Error", async () => {
    await assert.rejects(runInspectNativeCase(nativeCase(), fileOf(), withoutInspect(createMemoryProvider())), /testing\.inspectNative missing/);
  });

  test("an invalid case is an Error, not a mismatch", async () => {
    await assert.rejects(runInspectNativeCase(nativeCase({ input: { collection: "items", resource: { type: "object", value: { _id: "a" } }, path: "at" } }), fileOf(), createMemoryProvider()), (e: unknown) => e instanceof Error && !(e instanceof ConformanceMismatch) && /path must be a list of strings/.test(e.message));
    await assert.rejects(runInspectNativeCase(nativeCase({ expect: { ecsonTag: 1 } }), fileOf(), createMemoryProvider()), /expect\.ecsonTag must be a string or null/);
  });
});

describe("native storage cases in the kit", () => {
  test("pass against a provider that stores natively", async () => {
    const report = await runVectorFiles([fileOf(nativeCase())], { createProvider: memory });
    assert.deepEqual(report.outcomes, [{ file: "base/native.json", name: "a native $date", rules: ["REPR_NATIVE_STORAGE"], status: "passed" }]);
  });

  test("are skipped with testing.inspectNative missing when the harness lacks it, never passed", async () => {
    const report = await runVectorFiles([fileOf(nativeCase())], { createProvider: (config) => withoutInspect(memory(config)) });
    assert.deepEqual(report.outcomes[0], { file: "base/native.json", name: "a native $date", rules: ["REPR_NATIVE_STORAGE"], status: "skipped", reason: "testing.inspectNative missing" });
    assert.deepEqual(report.skippedRules, ["REPR_NATIVE_STORAGE"]);
  });

  test("fail against a provider that stores the ECSON serialization", async () => {
    const codec = createCodec();
    const serializing = (): Provider =>
      wrap((base) => ({
        prepare: (request: PrimitiveRequest, ctx) =>
          base.prepare(request.kind === "insert" ? { ...request, resources: request.resources.map((r) => codec.encode(r) as Resource) } : request, ctx),
      }), { transactions: false }); // without transactions the core calls the provider's own prepare
    const report = await runVectorFiles([fileOf(nativeCase())], { createProvider: serializing });
    assert.equal(report.outcomes[0]?.status, "failed");
    assert.match(report.outcomes[0]?.reason as string, /^ecsonTag: expected "\$date", got null \(nativeType Object\)/);
  });
});

describe("check: prepare purity", () => {
  test("passes against the memory provider", async () => {
    await checkPreparePurity(createMemoryProvider());
  });

  test("a prepare that writes fails", async () => {
    const writing = wrap((base) => ({
      prepare: (request: PrimitiveRequest, ctx) => {
        if (request.kind === "remove") base.testing.seed(request.collection, [{ _id: "zz" }]);
        return base.prepare(request, ctx);
      },
    }));
    await assert.rejects(checkPreparePurity(writing), mismatch(/^prepare of remove changed the Collection scratch/));
  });

  test("a prepare whose result changes between calls fails", async () => {
    let calls = 0;
    const counting = wrap((base) => ({ prepare: (request: PrimitiveRequest, ctx) => ({ ...base.prepare(request, ctx), call: ++calls }) }));
    await assert.rejects(checkPreparePurity(counting), mismatch(/^prepare of find gave different results on two calls/));
  });

  test("a prepare whose Warnings change between calls fails", async () => {
    let calls = 0;
    const warning = wrap((base) => ({
      prepare: (request: PrimitiveRequest, ctx) => {
        if (request.kind === "insert" && ++calls === 2) ctx.warn({ code: "TYPE_DOWNGRADED", message: "x", field: "n" });
        return base.prepare(request, ctx);
      },
    }));
    await assert.rejects(checkPreparePurity(warning), mismatch(/^prepare of insert reported different Warnings on two calls/));
  });

  test("a prepare that returns a Promise fails: it must be synchronous", async () => {
    const asynchronous = wrap((base) => ({ prepare: ((request: PrimitiveRequest, ctx: Parameters<Provider["prepare"]>[1]) => Promise.resolve(base.prepare(request, ctx))) as unknown as Provider["prepare"] }));
    await assert.rejects(checkPreparePurity(asynchronous), mismatch(/^prepare of find returned a Promise/));
  });

  test("a prepare that throws the same way twice passes; differently fails", async () => {
    await checkPreparePurity(wrap(() => ({ prepare: () => {
      throw new Error("unsupported");
    } })));
    let calls = 0;
    const flaky = wrap((base) => ({
      prepare: (request: PrimitiveRequest, ctx) => {
        if (++calls === 2) throw new Error("flaky");
        return base.prepare(request, ctx);
      },
    }));
    await assert.rejects(checkPreparePurity(flaky), mismatch(/^prepare of find gave different results on two calls/));
  });

  test("a provider without testing.seed and testing.snapshot fails with the reason", async () => {
    await assert.rejects(checkPreparePurity({ ...createMemoryProvider(), testing: undefined } as Provider), mismatch(/needs testing\.seed and testing\.snapshot/));
  });
});

describe("check: insert order", () => {
  test("passes against the memory provider generating IDs", async () => {
    await checkInsertOrder(createMemoryProvider({ generator: "provider" }));
  });

  test("a provider that returns inserted Resources in another order fails, citing D74", async () => {
    const reversing = wrap(
      (base) => ({
        execute: async (prepared, ctx): Promise<PrimitiveResult> => {
          const result = await base.execute(prepared, ctx);
          return result.kind === "insert" ? { kind: "insert", resources: [...result.resources].reverse() } : result;
        },
      }),
      { generator: "provider" },
    );
    await assert.rejects(checkInsertOrder(reversing), mismatch(/^insert returned the Resources in another order than the request: n \[3,2,1\].*ORDER_NOT_PRESERVED/s));
  });

  test("a provider that returns Resources without IDs fails", async () => {
    const idless = wrap(
      (base) => ({
        execute: async (prepared, ctx): Promise<PrimitiveResult> => {
          const result = await base.execute(prepared, ctx);
          return result.kind === "insert" ? { kind: "insert", resources: result.resources.map(({ _id, ...rest }) => rest) } : result;
        },
      }),
      { generator: "provider" },
    );
    await assert.rejects(checkInsertOrder(idless), mismatch(/^insert must return the Resources with the IDs the provider generated/));
  });
});

describe("harness checks in the kit", () => {
  test("run once per provider after the cases, reported as check: <name> with their rules", async () => {
    const created: ProviderConfig[] = [];
    const report = await runVectorFiles([fileOf(nativeCase())], {
      createProvider: (config) => {
        created.push(config);
        return memory(config);
      },
    }, harnessChecks);
    assert.deepEqual(
      report.outcomes.map((o) => [o.file, o.name, o.status]),
      [
        ["base/native.json", "a native $date", "passed"],
        ["checks", "check: prepare purity", "passed"],
        ["checks", "check: insert order", "passed"],
      ],
    );
    assert.deepEqual(report.outcomes[1]?.rules, ["WRITE_ATOMIC_STRICT", "META_WARN_PREFERENCE"]);
    assert.deepEqual(report.outcomes[2]?.rules, ["RES_DETERMINISTIC_WRITES"]);
    assert.deepEqual(created, [{}, {}, { generator: "provider" }]);
  });

  test("a provider that cannot generate IDs skips the insert order check with the unmet requirement", async () => {
    const report = await runVectorFiles([], { createProvider: () => createMemoryProvider() }, harnessChecks);
    assert.deepEqual(report.outcomes[1], {
      file: "checks",
      name: "check: insert order",
      rules: ["RES_DETERMINISTIC_WRITES"],
      status: "skipped",
      reason: 'unmet requirements: generator: requested "provider", the provider declares "core"',
    });
  });

  test("a provider without testing.seed and testing.snapshot fails the checks with the reason, cases are skipped", async () => {
    const report = await runVectorFiles([fileOf(nativeCase())], { createProvider: (config) => ({ ...memory(config), testing: undefined }) as Provider }, harnessChecks);
    assert.deepEqual(report.outcomes.map((o) => o.status), ["skipped", "failed", "failed"]);
    assert.match(report.outcomes[1]?.reason as string, /^prepare purity needs testing\.seed and testing\.snapshot: the provider memory has no testing harness/);
    assert.match(report.outcomes[2]?.reason as string, /^insert order needs testing\.seed and testing\.snapshot/);
  });

  test("a failing check is a failure with the mismatch; its rules are skipped rules", async () => {
    let calls = 0;
    const report = await runVectorFiles([], { createProvider: () => wrap((base) => ({ prepare: (request: PrimitiveRequest, ctx) => ({ ...base.prepare(request, ctx), call: ++calls }) })) }, harnessChecks);
    assert.equal(report.outcomes[0]?.status, "failed");
    assert.match(report.outcomes[0]?.reason as string, /^prepare of find gave different results/);
    assert.deepEqual(report.skippedRules, ["META_WARN_PREFERENCE", "RES_DETERMINISTIC_WRITES", "WRITE_ATOMIC_STRICT"]);
  });

  test("filter sees each check as a case of the file checks", async () => {
    const seen: string[] = [];
    const report = await runVectorFiles([], {
      createProvider: memory,
      filter: (c, f) => {
        seen.push(`${(f as BundledVectorFile).file}:${c.name}:${c.op}`);
        return c.name === "check: insert order";
      },
    }, harnessChecks);
    assert.deepEqual(seen, ["checks:check: prepare purity:check", "checks:check: insert order:check"]);
    assert.deepEqual(report.outcomes.map((o) => o.name), ["check: insert order"]);
  });

  test("runProviderConformance runs them; defineProviderConformance registers a test named check: <name> each", async () => {
    const report = await runProviderConformance({ createProvider: memory, filter: (c) => c.op === "check" });
    assert.deepEqual(report.outcomes.map((o) => [o.name, o.status]), [
      ["check: prepare purity", "passed"],
      ["check: insert order", "passed"],
    ]);
    const names: string[] = [];
    defineProviderConformance({ createProvider: memory, filter: (c) => c.op === "check" }, (name) => names.push(name));
    assert.deepEqual(names, ["check: prepare purity", "check: insert order"]);
  });

  test("a registered check test rejects on failure", async () => {
    const tests: (() => Promise<void>)[] = [];
    let calls = 0;
    defineVectorFiles([], { createProvider: () => wrap((base) => ({ prepare: (request: PrimitiveRequest, ctx) => ({ ...base.prepare(request, ctx), call: ++calls }) })) }, (_name, fn) => tests.push(fn), harnessChecks);
    await assert.rejects((tests[0] as () => Promise<void>)(), mismatch(/different results/));
  });
});
