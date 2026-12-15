import { assert, harness } from "../../../test-support/harness.ts";
import { caseResources, checkInsertOrder, checkPreparePurity, ConformanceMismatch, defineProviderConformance, runProviderConformance, vectorFiles } from "@crud-api/conformance";
import type { BundledVectorFile, ProviderConfig, VectorCase } from "@crud-api/conformance";
import type { Extension, Provider, Resource } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import type { MemoryProvider } from "@crud-api/memory";
import { memoryProviderFor } from "../../../conformance/runner/memory-config.ts";
import { defineVectorFiles, runVectorFiles } from "../src/kit.ts";

const { describe, test } = harness(import.meta.url);

const item = (id: string, extra: Record<string, unknown> = {}) => ({ type: "object", value: { _id: id, ...extra } });

function caseOf(partial: Partial<VectorCase>): VectorCase {
  return {
    name: "get a",
    rule: "RES_RESOURCES_FOUND",
    op: "execute",
    input: { operation: "get", collection: "items", id: "a" },
    fixtures: { items: [item("a")] },
    expect: { result: item("a"), meta: {} },
    ...partial,
  };
}

const fileOf = (...cases: VectorCase[]): BundledVectorFile => ({ file: "base/kit.json", format: 1, spec: "crud-base", specVersion: "0.3.0", title: "kit tests", cases });

/** A memory provider honouring the members the tests use (transactions only). */
const memory = (config: ProviderConfig): Provider => createMemoryProvider(config.transactions === false ? { transactions: false } : {});

describe("runVectorFiles", () => {
  test("a case that matches passes", async () => {
    const report = await runVectorFiles([fileOf(caseOf({}))], { createProvider: memory });
    assert.deepEqual(report, {
      passed: 1,
      failed: 0,
      skipped: 0,
      outcomes: [{ file: "base/kit.json", name: "get a", rules: ["RES_RESOURCES_FOUND"], status: "passed" }],
      skippedRules: [],
    });
  });

  test("a mismatch fails with its message", async () => {
    const report = await runVectorFiles([fileOf(caseOf({ expect: { result: item("b"), meta: {} } }))], { createProvider: memory });
    assert.equal(report.failed, 1);
    const [outcome] = report.outcomes;
    assert.equal(outcome?.status, "failed");
    assert.match(outcome?.reason as string, /^result: expected/);
    assert.deepEqual(report.skippedRules, ["RES_RESOURCES_FOUND"]);
  });

  test("a factory returning null skips the case", async () => {
    const report = await runVectorFiles([fileOf(caseOf({}))], { createProvider: () => null });
    assert.deepEqual(report.outcomes[0], { file: "base/kit.json", name: "get a", rules: ["RES_RESOURCES_FOUND"], status: "skipped", reason: "provider cannot honour configuration" });
    assert.equal(report.skipped, 1);
    assert.deepEqual(report.skippedRules, ["RES_RESOURCES_FOUND"]);
  });

  test("an async factory is awaited", async () => {
    const report = await runVectorFiles([fileOf(caseOf({}))], { createProvider: async (config) => memory(config) });
    assert.equal(report.passed, 1);
  });

  test("a provider contradicting the configuration is skipped with the unmet requirement, not run", async () => {
    let created = 0;
    const createProvider = (): Provider => {
      created++;
      return createMemoryProvider({ transactions: true }); // ignores options.provider.transactions
    };
    const report = await runVectorFiles([fileOf(caseOf({ options: { provider: { transactions: false } } }))], { createProvider });
    assert.equal(created, 1);
    assert.deepEqual(report.outcomes[0]?.status, "skipped");
    assert.equal(report.outcomes[0]?.reason, "unmet requirements: transactions: requested false, the provider declares true");
    assert.equal(report.passed, 0);
  });

  test("system: separate asks the factory for a second provider, which holds the @ Collections; a null or unmet one skips the case (D140)", async () => {
    const schemaItem = { type: "object", value: { _id: "items", validation: "lenient", schema: { type: "object", value: { type: "object" } } } };
    const separate = caseOf({
      input: { operation: "get", collection: "@schema", id: "items" },
      fixtures: { items: [], "@schema": [schemaItem] },
      options: { server: { system: "separate", extensions: ["schema", "metadata"] } },
      expect: { result: schemaItem, meta: {}, state: { "@schema": [schemaItem] } },
    });
    const created: MemoryProvider[] = [];
    const createProvider = (): Provider => {
      const provider = createMemoryProvider();
      created.push(provider);
      return provider;
    };
    const report = await runVectorFiles([fileOf(separate)], { createProvider });
    assert.equal(report.passed, 1, JSON.stringify(report.outcomes));
    assert.equal(created.length, 2);
    assert.equal(created[0]?.testing.snapshot("@schema")?.length ?? 0, 0);
    assert.equal(created[1]?.testing.snapshot("@schema")?.length, 1);

    let calls = 0;
    const nullSecond = await runVectorFiles([fileOf(separate)], { createProvider: () => (++calls === 1 ? createMemoryProvider() : null) });
    assert.equal(nullSecond.outcomes[0]?.reason, "provider cannot honour configuration (system storage)");
    calls = 0;
    const withoutTransactions = fileOf({ ...separate, options: { ...separate.options, provider: { transactions: false } } });
    const lyingSecond = await runVectorFiles([withoutTransactions], { createProvider: () => createMemoryProvider({ transactions: ++calls === 1 ? false : true }) });
    assert.equal(lyingSecond.outcomes[0]?.reason, "unmet requirements of the system storage: transactions: requested false, the provider declares true");
    // Without separate, one provider only.
    created.length = 0;
    await runVectorFiles([fileOf(caseOf({}))], { createProvider });
    assert.equal(created.length, 1);
  });

  test("unknown members of options.provider skip the case", async () => {
    const report = await runVectorFiles([fileOf(caseOf({ options: { provider: { wat: 1 } } }))], { createProvider: memory });
    assert.equal(report.outcomes[0]?.reason, "unmet requirements: unknown option wat");
  });

  test("a provider without a testing harness is skipped", async () => {
    const report = await runVectorFiles([fileOf(caseOf({}))], { createProvider: () => ({ ...createMemoryProvider(), testing: undefined }) as Provider });
    assert.equal(report.outcomes[0]?.status, "skipped");
    assert.match(report.outcomes[0]?.reason as string, /testing\.seed: the provider has no testing harness/);
  });

  test("a case needing a host capability the host lacks is skipped before creating the provider", async () => {
    let created = 0;
    const report = await runVectorFiles([fileOf(caseOf({ requires: ["no-such-host-capability"] }))], {
      createProvider: (config) => {
        created++;
        return memory(config);
      },
    });
    assert.equal(created, 0);
    assert.deepEqual(report.outcomes[0]?.status, "skipped");
    assert.equal(report.outcomes[0]?.reason, "requires no-such-host-capability");
  });

  test("a factory that throws fails the case", async () => {
    const report = await runVectorFiles([fileOf(caseOf({}))], {
      createProvider: () => {
        throw new Error("boom");
      },
    });
    assert.equal(report.outcomes[0]?.status, "failed");
    assert.equal(report.outcomes[0]?.reason, "createProvider threw: Error: boom");
  });

  test("an invalid case fails, it never passes", async () => {
    const report = await runVectorFiles([fileOf(caseOf({ options: { provider: { transactions: "no" } } }))], { createProvider: memory });
    assert.equal(report.outcomes[0]?.status, "failed");
    assert.match(report.outcomes[0]?.reason as string, /options\.provider\.transactions must be a boolean/);
  });

  test("only engine cases run; other operations are not counted", async () => {
    const pure: VectorCase = { name: "pure", rule: "FIELD_LIST", op: "parseFieldList", input: "a", expect: ["a"] };
    const report = await runVectorFiles([fileOf(pure, caseOf({}))], { createProvider: memory });
    assert.deepEqual(
      report.outcomes.map((o) => o.name),
      ["get a"],
    );
  });

  test("filter keeps a case when it returns true", async () => {
    const seen: string[] = [];
    const report = await runVectorFiles([fileOf(caseOf({}), caseOf({ name: "other" }))], {
      createProvider: memory,
      filter: (c, f) => {
        seen.push(`${(f as BundledVectorFile).file}:${c.name}`);
        return c.name === "other";
      },
    });
    assert.deepEqual(seen, ["base/kit.json:get a", "base/kit.json:other"]);
    assert.deepEqual(
      report.outcomes.map((o) => o.name),
      ["other"],
    );
  });

  test("rules cite rule and error.rule; skippedRules are the rules with no passed case, sorted", async () => {
    const report = await runVectorFiles(
      [
        fileOf(
          caseOf({ name: "ok", rule: ["B_RULE", "A_RULE"] }),
          caseOf({ name: "skipped", rule: ["A_RULE", "Z_RULE"], options: { provider: { wat: true } } }),
          caseOf({ name: "fails", rule: "C_RULE", input: { operation: "get", collection: "items", id: "x" }, expect: undefined, error: { rule: "D_RULE", code: "NOT_FOUND" } }),
        ),
      ],
      { createProvider: memory },
    );
    assert.deepEqual(
      report.outcomes.map((o) => [o.name, o.status, o.rules]),
      [
        ["ok", "passed", ["B_RULE", "A_RULE"]],
        ["skipped", "skipped", ["A_RULE", "Z_RULE"]],
        ["fails", "failed", ["C_RULE", "D_RULE"]],
      ],
    );
    assert.deepEqual(report.skippedRules, ["C_RULE", "D_RULE", "Z_RULE"]);
  });

  test("sequences of engine steps run, citing the error rules of their steps; a sequence with a Protocol step is not counted (D176)", async () => {
    const id = "01a24613-4e00-7000-8000-000000000001";
    const options = { clock: "2026-12-05T12:00:00.000Z", server: { extensions: [{ extension: "async", options: { operationIds: [id] } }] } };
    const steps = [
      { op: "execute", input: { operation: "get", collection: "items", id: "a", meta: { async: "prefer" } }, expect: { accepted: { status: "pending", id }, meta: {} } },
      { op: "settle" },
      { op: "lookup", input: { id }, expect: { state: { status: "succeeded", result: { result: item("a"), meta: {} } } } },
      { op: "clock", input: "2026-12-07T00:00:00Z" },
      { op: "lookup", input: { id }, error: { rule: "ASYNC_RETENTION", code: "NOT_FOUND", target: "operation" } },
    ];
    const engine: VectorCase = { name: "engine steps", rule: "ASYNC_POLL_SUCCESS", op: "sequence", input: steps, options, fixtures: { items: [item("a")] }, expect: { state: { items: [item("a")] } } };
    const http: VectorCase = { ...engine, name: "with http", input: [...steps, { op: "http", input: { method: "GET", target: "/items" }, expect: { status: 200 } }] };
    const seen: string[] = [];
    const report = await runVectorFiles([fileOf(engine, http)], { createProvider: memory, filter: (c) => (seen.push(c.name), true) });
    assert.deepEqual(seen, ["engine steps"]);
    assert.deepEqual(report.outcomes, [{ file: "base/kit.json", name: "engine steps", rules: ["ASYNC_POLL_SUCCESS", "ASYNC_RETENTION"], status: "passed" }]);
    const noSystem = await runVectorFiles([fileOf(engine)], { createProvider: () => createMemoryProvider({ systemCollections: false }) });
    assert.deepEqual(noSystem.outcomes.map((o) => o.reason), ["unmet requirements: extensions.async: the system storage does not declare systemCollections"]);
  });

  test("extensions reach the server of every case", async () => {
    const extension: Extension = { name: "test", spec: "@test/ext", versions: ["0.2.0"], afterRead: ({ resources }) => resources.map((r) => ({ ...r, seen: true })) };
    const report = await runVectorFiles([fileOf(caseOf({}))], { createProvider: memory, extensions: [extension] });
    assert.equal(report.outcomes[0]?.status, "failed"); // the hook added a member the case does not expect
    assert.match(report.outcomes[0]?.reason as string, /seen/);
  });

  test("D248: absentReadsAsNull takes a top-level null member the case does not list as absent, in result and state only", async () => {
    const obj = (value: Record<string, unknown>) => ({ type: "object", value });
    // A provider that reads every column (D231): stored Resources carry `tag: null`, the cases do not list `tag`.
    const stored = { items: [item("a", { tag: null, doc: obj({ x: null }) }), item("b", { tag: "x" })] };
    const run = (testCase: VectorCase, absentReadsAsNull: boolean) =>
      runVectorFiles([fileOf(testCase)], { createProvider: memory, ...(absentReadsAsNull ? { absentReadsAsNull } : {}) }).then((r) => r.outcomes.map((o) => o.status));
    const get = caseOf({ fixtures: stored, expect: { result: item("a", { doc: obj({ x: null }) }), meta: {} } });
    assert.deepEqual(await run(get, false), ["failed"]);
    assert.deepEqual(await run(get, true), ["passed"]);
    const list = caseOf({ input: { operation: "list", collection: "items", sort: "_id" }, fixtures: stored, expect: { result: [item("a", { doc: obj({ x: null }) }), item("b", { tag: "x" })], meta: {}, state: { items: [item("b", { tag: "x" }), item("a", { doc: obj({ x: null }) })] } } });
    assert.deepEqual(await run(list, false), ["failed"]);
    assert.deepEqual(await run(list, true), ["passed"]);
    // Below the top level a member is compared as always, and so are a null the case lists and a non-null value.
    assert.deepEqual(await run(caseOf({ fixtures: stored, expect: { result: item("a", { doc: obj({}) }), meta: {} } }), true), ["failed"]);
    assert.deepEqual(await run(caseOf({ fixtures: stored, expect: { result: item("a", { tag: "x", doc: obj({ x: null }) }), meta: {} } }), true), ["failed"]);
    assert.deepEqual(await run(caseOf({ input: { operation: "get", collection: "items", id: "b" }, fixtures: stored, expect: { result: item("b"), meta: {} } }), true), ["failed"]);
    // An expected null the actual Resource lacks is still a mismatch.
    assert.deepEqual(await run(caseOf({ fixtures: { items: [item("a")] }, expect: { result: item("a", { tag: null }), meta: {} } }), true), ["failed"]);
  });
});

describe("runProviderConformance", () => {
  test("runs the bundled vectors", async () => {
    const first = vectorFiles.find((f) => f.cases.some((c) => c.op === "execute")) as BundledVectorFile;
    const target = first.cases.find((c) => c.op === "execute") as VectorCase;
    const report = await runProviderConformance({ createProvider: () => null, filter: (c, f) => c === target && f === first });
    assert.deepEqual(report.outcomes, [{ file: first.file, name: target.name, rules: report.outcomes[0]?.rules, status: "skipped", reason: "provider cannot honour configuration" }]);
  });

  test("Protocol cases (op http, op mcp) are neither offered to filter, run nor counted", async () => {
    assert.ok(vectorFiles.some((f) => f.cases.some((c) => c.op === "http")), "the bundle has http cases");
    assert.ok(vectorFiles.some((f) => f.cases.some((c) => c.op === "mcp")), "the bundle has mcp cases");
    const ops = new Set<string>();
    const report = await runProviderConformance({
      createProvider: () => null,
      filter: (c) => {
        ops.add(c.op);
        return false;
      },
    });
    // D176: sequences are offered too, only those whose steps are all engine steps (see "sequences of engine steps run").
    assert.deepEqual([...ops].filter((op) => op !== "sequence").sort(), ["check", "execute", "inspectNative"]);
    assert.deepEqual([report.passed, report.failed, report.skipped, report.outcomes.length], [0, 0, 0, 0]);
  });
});

/** The memory provider with a harness whose `seed` and `snapshot` do I/O: they answer through a Promise, after a microtask. */
function asynchronousHarness(inner: MemoryProvider): Provider {
  const { seed, snapshot } = inner.testing;
  return {
    ...inner,
    testing: {
      ...inner.testing,
      seed: (collection, resources, info) => Promise.resolve().then(() => seed(collection, resources, info)),
      snapshot: (collection) => Promise.resolve().then(() => snapshot(collection)),
    },
  } as Provider;
}

describe("an asynchronous harness", () => {
  test("an asynchronous harness (seed and snapshot returning promises) passes the kit", async () => {
    const plain = await runProviderConformance({ createProvider: (config) => memoryProviderFor(config) });
    const wrapped = await runProviderConformance({ createProvider: (config) => asynchronousHarness(memoryProviderFor(config)) });
    assert.ok(plain.passed > 0);
    assert.equal(wrapped.failed, 0, wrapped.outcomes.filter((o) => o.status === "failed").map((o) => `${o.name}: ${o.reason}`).join("\n"));
    assert.equal(wrapped.passed, plain.passed);
    assert.equal(wrapped.skipped, plain.skipped);
  });

  test("the harness checks await an asynchronous harness", async () => {
    await checkPreparePurity(asynchronousHarness(createMemoryProvider()));
    await checkInsertOrder(asynchronousHarness(createMemoryProvider({ generator: "provider" })));
  });
});

describe("assignedIds (D299)", () => {
  /** The memory provider assigning every Resource ID itself (sequential numbers), refusing the Client's, as Notion's (D284). */
  const assigning = (config: ProviderConfig): Provider => memoryProviderFor({ ...config, generator: "provider", clientIds: false });

  test("the bundled vectors pass or skip with an assignedIds reason against a provider that assigns every ID", async () => {
    const plain = await runProviderConformance({ createProvider: (config) => memoryProviderFor(config) });
    const report = await runProviderConformance({ assignedIds: true, createProvider: assigning });
    assert.equal(report.failed, 0, report.outcomes.filter((o) => o.status === "failed").map((o) => `${o.file} > ${o.name}: ${o.reason}`).join("\n"));
    const others = report.outcomes.filter((o) => o.status === "skipped" && !(o.reason ?? "").startsWith("assignedIds: "));
    assert.deepEqual(others, []);
    assert.ok(report.passed > plain.passed / 2, `${report.passed} of ${plain.passed} passed`);
    assert.equal(report.passed + report.skipped, plain.passed + plain.skipped);
  });

  test("fixtures are seeded without their IDs, and the assigned ones are swapped in the request, the result and the state", async () => {
    const seen: Resource[][] = [];
    const report = await runVectorFiles(
      [
        fileOf(
          caseOf({
            name: "patch b",
            rule: "RES_RESOURCES_FOUND",
            input: { operation: "patchById", collection: "items", id: "b", patch: { type: "merge-patch", doc: { n: 2 } } },
            fixtures: { items: [item("b", { n: 0 }), item("a", { n: 1 })] },
            expect: { result: [item("b", { n: 2 })], meta: { ids: ["b"] }, state: { items: [item("a", { n: 1 }), item("b", { n: 2 })] } },
          }),
        ),
      ],
      {
        assignedIds: true,
        createProvider: (config) => {
          const provider = assigning(config) as MemoryProvider;
          const { seed } = provider.testing;
          return { ...provider, testing: { ...provider.testing, seed: (collection: string, resources: readonly Resource[], info?: object) => (seen.push([...resources]), seed(collection, resources, info)) } } as Provider;
        },
      },
    );
    assert.deepEqual([report.passed, report.failed], [1, 0], report.outcomes[0]?.reason);
    // One empty seed (the Collection), then one per fixture in the order of the vectors' IDs, none carrying `_id`.
    assert.deepEqual(seen, [[], [{ n: 1 }], [{ n: 0 }]]);
  });

  test("a request that writes an ID of its own is skipped with the reason", async () => {
    const report = await runVectorFiles(
      [fileOf(caseOf({ name: "create z", input: { operation: "create", collection: "items", resources: [item("z")] }, expect: { result: [item("z")], meta: { ids: ["z"] } } }))],
      { assignedIds: true, createProvider: assigning },
    );
    assert.equal(report.skipped, 1);
    assert.match(report.outcomes[0]?.reason as string, /^assignedIds: the request writes the Resource ID z of its own/);
  });

  test("failWrites entries name the vectors' IDs and follow the assigned ones", async () => {
    const report = await runVectorFiles(
      [
        fileOf(
          caseOf({
            name: "delete b fails",
            rule: "WRITE_PARTIAL",
            input: { operation: "deleteById", collection: "items", id: "b" },
            fixtures: { items: [item("a"), item("b")] },
            options: { provider: { failWrites: [{ id: "b", code: "CONFLICT", rule: "RES_CONFLICT" }] } },
            error: { rule: "RES_CONFLICT", code: "CONFLICT", state: { items: [item("a"), item("b")] } },
          }),
        ),
      ],
      { assignedIds: true, createProvider: assigning },
    );
    assert.deepEqual([report.passed, report.failed], [1, 0], report.outcomes[0]?.reason);
  });
});

describe("defineVectorFiles", () => {
  /** Collects the tests registered through the `test` argument. */
  function collect(): { tests: { name: string; fn: () => Promise<void> }[]; test: (name: string, fn: () => Promise<void>) => void } {
    const tests: { name: string; fn: () => Promise<void> }[] = [];
    return { tests, test: (name, fn) => void tests.push({ name, fn }) };
  }

  test("registers one test per engine case synchronously, named file > case", () => {
    const { tests, test: register } = collect();
    const pure: VectorCase = { name: "pure", rule: "FIELD_LIST", op: "parseFieldList", input: "a", expect: ["a"] };
    defineVectorFiles([fileOf(caseOf({}), pure, caseOf({ name: "second" }))], { createProvider: memory }, register);
    assert.deepEqual(
      tests.map((t) => t.name),
      ["base/kit.json > get a", "base/kit.json > second"],
    );
  });

  test("filter applies at registration", () => {
    const { tests, test: register } = collect();
    defineVectorFiles([fileOf(caseOf({}), caseOf({ name: "second" }))], { createProvider: memory, filter: (c) => c.name === "second" }, register);
    assert.deepEqual(
      tests.map((t) => t.name),
      ["base/kit.json > second"],
    );
  });

  test("a passing case's test resolves; a failing one rejects with the ConformanceMismatch", async () => {
    const { tests, test: register } = collect();
    defineVectorFiles([fileOf(caseOf({}), caseOf({ name: "bad", expect: { result: item("b"), meta: {} } }))], { createProvider: memory }, register);
    await tests[0]?.fn();
    await assert.rejects(tests[1]?.fn() as Promise<void>, (e: unknown) => e instanceof ConformanceMismatch && /^result: expected/.test(e.message));
  });

  test("a factory error rejects the test", async () => {
    const { tests, test: register } = collect();
    defineVectorFiles(
      [fileOf(caseOf({}))],
      {
        createProvider: () => {
          throw new Error("boom");
        },
      },
      register,
    );
    await assert.rejects(tests[0]?.fn() as Promise<void>, /boom/);
  });

  test("a skipped case's test resolves and logs skipped: <reason> once", async () => {
    const { tests, test: register } = collect();
    defineVectorFiles([fileOf(caseOf({}))], { createProvider: () => null }, register);
    const logged: unknown[][] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => void logged.push(args);
    try {
      await tests[0]?.fn();
    } finally {
      console.log = original;
    }
    assert.deepEqual(logged, [["skipped: provider cannot honour configuration"]]);
  });

  test("defineProviderConformance registers one test per bundled engine, native storage and engine-only sequence case, then one per check", () => {
    const { tests, test: register } = collect();
    defineProviderConformance({ createProvider: memory }, register);
    const engineOnly = (c: VectorCase) => Array.isArray(c.input) && c.input.every((step: { op: string }) => ["execute", "lookup", "settle", "clock"].includes(step.op));
    const kitCases = vectorFiles.flatMap((f) => f.cases.filter((c) => c.op === "execute" || c.op === "inspectNative" || (c.op === "sequence" && engineOnly(c))).map((c) => `${f.file} > ${c.name}`));
    assert.ok(kitCases.length > 0);
    assert.deepEqual(
      tests.map((t) => t.name),
      [...kitCases, "check: prepare purity", "check: insert order"],
    );
  });
});

describe("what enabled extensions need from the providers (D153 amended)", () => {
  const schemaFiles = vectorFiles.filter((f) => f.file.startsWith("schema/"));
  const outcomesOf = (report: Awaited<ReturnType<typeof runVectorFiles>>) => report.outcomes.filter((o) => o.status !== "passed");

  test("the bundled Schema cases pass with the memory provider", async () => {
    const report = await runVectorFiles(schemaFiles, { createProvider: memoryProviderFor });
    assert.deepEqual(outcomesOf(report), []);
    assert.ok(report.passed > 200);
  });

  test("the bundled Views cases pass with the memory provider; without systemCollections or the pipeline format they are skipped with the reason (D165)", async () => {
    const viewsFiles = vectorFiles.filter((f) => f.file.startsWith("views/"));
    assert.ok(viewsFiles.length > 0);
    const report = await runVectorFiles(viewsFiles, { createProvider: memoryProviderFor });
    assert.deepEqual(outcomesOf(report), []);
    assert.ok(report.passed > 100);
    const noSystem = await runVectorFiles(viewsFiles, { createProvider: (config) => memoryProviderFor({ ...config, systemCollections: false }) });
    assert.equal(noSystem.failed, 0);
    assert.equal(noSystem.passed, 0);
    assert.ok(noSystem.outcomes.every((o) => String(o.reason).includes("extensions.views: the system storage does not declare systemCollections")), String(noSystem.outcomes[0]?.reason));
    // A provider that does not run the pipeline format skips only the cases that ask for it.
    const noPipeline = await runVectorFiles(viewsFiles, { createProvider: (config) => memoryProviderFor({ ...config, pipeline: false }) });
    assert.equal(noPipeline.failed, 0);
    const skipped = noPipeline.outcomes.filter((o) => o.status !== "passed");
    assert.ok(skipped.length > 0 && skipped.every((o) => String(o.reason).startsWith("unmet requirements: pipeline: requested the format")), String(skipped[0]?.reason));
    assert.equal(noPipeline.passed + skipped.length, report.passed);
  });

  test("without systemCollections the Schema cases are skipped, not failed, with the reason", async () => {
    const report = await runVectorFiles(schemaFiles, { createProvider: (config) => memoryProviderFor({ ...config, systemCollections: false }) });
    assert.equal(report.failed, 0);
    assert.equal(report.passed, 0);
    const reasons = new Set(report.outcomes.map((o) => o.reason));
    assert.ok(reasons.has("unmet requirements: extensions.schema: the system storage does not declare systemCollections"), [...reasons].join("\n"));
    assert.ok(reasons.has("unmet requirements of the system storage: extensions.schema: the system storage does not declare systemCollections"), [...reasons].join("\n"));
  });

  test("without listCollections the Schema cases are skipped, not failed, with the reason", async () => {
    const report = await runVectorFiles(schemaFiles, { createProvider: (config) => ({ ...memoryProviderFor(config), listCollections: undefined }) as Provider });
    assert.equal(report.failed, 0);
    assert.equal(report.passed, 0);
    assert.ok(report.outcomes.every((o) => o.reason === "unmet requirements: extensions.schema: the provider has no listCollections"), String(report.outcomes[0]?.reason));
  });

  test("a separate system storage only needs systemCollections; the data provider only listCollections", async () => {
    const separate = schemaFiles.map((f) => ({ ...f, cases: f.cases.filter((c) => (c.options?.server as { system?: string } | undefined)?.system === "separate") }));
    let calls = 0;
    const report = await runVectorFiles(separate, {
      // The first provider of each case is the data provider, the second its system storage.
      createProvider: (config) => (++calls % 2 === 1 ? memoryProviderFor({ ...config, systemCollections: false }) : ({ ...memoryProviderFor(config), listCollections: undefined } as Provider)),
    });
    assert.ok(report.passed > 0);
    assert.deepEqual(outcomesOf(report), []);
  });
});

describe("case-aware factories (D244)", () => {
  /** System Collections (`@schema`, `orders/@views`) hold what extensions write; data Collections what the case does. */
  const isSystem = (slug: string): boolean => slug.startsWith("@") || slug.includes("/@");

  test("the factory receives every case it is created for, and memory's run keeps its counts", async () => {
    const received: { config: ProviderConfig; testCase: VectorCase; provider: MemoryProvider }[] = [];
    const report = await runProviderConformance({
      createProvider: (config, testCase) => {
        const provider = memoryProviderFor(config);
        received.push({ config, testCase, provider });
        return provider;
      },
    });
    const plain = await runProviderConformance({ createProvider: (config) => memoryProviderFor(config) });
    assert.deepEqual([report.passed, report.failed, report.skipped], [plain.passed, plain.failed, plain.skipped]);
    assert.equal(report.failed + report.skipped, 0);
    // One call per case (two for system: "separate", D140), each with the case's own options.provider.
    const named = new Set(received.map((r) => r.testCase.name));
    assert.deepEqual(new Set(report.outcomes.map((o) => o.name)), named);
    for (const { config, testCase } of received) assert.deepEqual(config, testCase.options?.provider ?? {});
    const separate = received.filter((r) => (r.testCase.options?.server as { system?: string } | undefined)?.system === "separate");
    assert.ok(separate.length > 0 && separate.length % 2 === 0);
    // The harness checks get their synthetic case, whose input lists what they write.
    const purity = received.find((r) => r.testCase.name === "check: prepare purity")?.testCase as VectorCase;
    assert.deepEqual([...caseResources(purity).keys()], ["scratch"]);
    assert.deepEqual(caseResources(purity).get("scratch")?.map((r) => Object.keys(r).sort()), [["_id", "n"], ["_id", "n"], ["_id", "at", "n"], ["_id", "n"]]);

    // Completeness: every top-level Field memory holds in a data Collection after a case is listed by caseResources,
    // except the blind spots it documents (`_meta` written by Metadata, Resource IDs generated by the Server).
    const missing: string[] = [];
    for (const { testCase, provider } of received) {
      const listed = caseResources(testCase);
      for (const slug of (await provider.listCollections?.({} as never)) ?? []) {
        if (isSystem(slug)) continue;
        const names = new Set((listed.get(slug) ?? []).flatMap((r) => Object.keys(r)));
        for (const resource of provider.testing.snapshot(slug) ?? []) {
          for (const name of Object.keys(resource)) if (name !== "_meta" && name !== "_id" && !names.has(name)) missing.push(`${testCase.name}: ${slug}.${name}`);
        }
      }
    }
    assert.deepEqual(missing, []);
  });

  test("caseResources of a create case holds the fixtures and the body, decoded", () => {
    const resources = caseResources(
      caseOf({
        input: { operation: "create", collection: "items", resources: [item("b", { at: { type: "date", value: "2025-01-01T00:00:00.000Z" }, n: { type: "bigint", value: "5" } })] },
        options: { provider: { collections: { empty: {} } } },
      }),
    );
    assert.deepEqual([...resources.keys()], ["empty", "items"]);
    assert.deepEqual(resources.get("empty"), []);
    assert.deepEqual(resources.get("items"), [{ _id: "a" }, { _id: "b", at: new Date("2025-01-01T00:00:00.000Z"), n: 5n }]);
  });

  test("caseResources of a JSON Patch case holds the patched Resource; a Merge Patch's too", () => {
    const fixtures = { items: [item("a", { n: 1, tags: ["x"] }), item("b", { n: 2 })] };
    const json = caseResources(
      caseOf({
        input: {
          operation: "patchById",
          collection: "items",
          id: "a",
          patch: {
            type: "json-patch",
            ops: [
              { op: "test", path: "/n", value: 1 },
              { op: "replace", path: "/n", value: "one" },
              { op: "add", path: "/tags/-", value: "y" },
              { op: "add", path: "/address/city", value: "Lisbon" },
              { op: "copy", from: "/n", path: "/label" },
            ],
          },
        },
        fixtures,
      }),
    );
    assert.deepEqual(json.get("items"), [{ _id: "a", n: 1, tags: ["x"] }, { _id: "b", n: 2 }, { _id: "a", n: "one", tags: ["x", "y"], address: { city: "Lisbon" }, label: "one" }]);

    const merge = caseResources(caseOf({ input: { operation: "patchByQuery", collection: "items", query: null, patch: { type: "merge-patch", doc: { n: null, extra: { x: 1 } } } }, fixtures }));
    assert.deepEqual(merge.get("items")?.slice(2), [{ _id: "a", tags: ["x"], extra: { x: 1 } }, { _id: "b", extra: { x: 1 } }]);
  });

  test("caseResources reads expected states without their matchers, and the steps of a sequence in order", () => {
    const sequence: VectorCase = {
      name: "sequence",
      rule: "RES_RESOURCES_FOUND",
      op: "sequence",
      input: [
        { op: "execute", input: { operation: "create", collection: "items", resources: [item("c", { n: 3 })] }, expect: { result: null, meta: {} } },
        { op: "execute", input: { operation: "patchById", collection: "items", id: "c", patch: { type: "merge-patch", doc: { m: true } } }, expect: { result: null, meta: {} } },
      ],
      expect: { state: { items: [item("c", { n: 3, m: true, _meta: { type: "match", kind: "any" }, hash: { type: "match", kind: "crc32-base64url" } })], gone: null } },
    };
    const resources = caseResources(sequence);
    assert.deepEqual([...resources.keys()], ["items"]);
    const listed = resources.get("items") as Resource[];
    assert.deepEqual(listed.slice(0, 2), [{ _id: "c", n: 3 }, { _id: "c", n: 3, m: true }]);
    assert.deepEqual(Object.keys(listed[2] as Resource), ["_id", "n", "m", "_meta", "hash"]);
    assert.equal((listed[2] as Resource)._meta, undefined);
    assert.equal((listed[2] as Resource).hash, "");
  });

  test("caseResources never throws on a malformed case", () => {
    const resources = caseResources(caseOf({ input: { operation: "create", collection: "items", resources: [{ type: "nope" }] }, fixtures: { items: [{ type: "match", kind: "any" }] }, options: { provider: 3 } }));
    assert.deepEqual(resources.get("items"), []);
    for (const file of vectorFiles) for (const testCase of file.cases) caseResources(testCase);
  });
});
