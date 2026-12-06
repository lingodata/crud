// The kit's self-test (design 10.3): the whole kit against `@crud-api/memory`, through the repository runner's
// translation of `options.provider` (`memoryProviderFor`), so that a kit change that would break a correct provider
// is caught at once. `@crud-api/memory` is only a devDependency of the kit.
import { assert, harness } from "../../../test-support/harness.ts";
import { defineProviderConformance, runProviderConformance, vectorFiles } from "@crud-api/conformance";
import type { ProviderConfig } from "@crud-api/conformance";
import type { Provider, ProviderCapabilities } from "@crud-api/core";
import { memoryProviderFor } from "../../../conformance/runner/memory-config.ts";

const { describe, test } = harness(import.meta.url);

/** The cases the kit runs (engine, native storage and sequences of engine steps, D176), and the harness checks after them (D91). */
const ENGINE_STEPS = new Set(["execute", "lookup", "settle", "clock"]);
const engineOnly = (input: unknown): boolean => Array.isArray(input) && input.every((step: { op: string }) => ENGINE_STEPS.has(step.op));
const kitCases = vectorFiles.reduce((n, f) => n + f.cases.filter((c) => c.op === "execute" || c.op === "inspectNative" || (c.op === "sequence" && engineOnly(c.input))).length, 0);
const CHECKS = ["check: prepare purity", "check: insert order"];

describe("self-test against @crud-api/memory", () => {
  test("every engine, native storage and engine-only sequence case and every harness check passes: 0 failed, 0 skipped", async () => {
    const report = await runProviderConformance({ createProvider: memoryProviderFor });
    const notPassed = report.outcomes.filter((o) => o.status !== "passed").map((o) => `${o.file} > ${o.name}: ${o.status} (${o.reason})`);
    assert.deepEqual(notPassed, []);
    assert.equal(report.failed, 0);
    assert.equal(report.skipped, 0);
    assert.equal(report.passed, kitCases + CHECKS.length);
    assert.deepEqual(report.outcomes.slice(-CHECKS.length).map((o) => o.name), CHECKS);
    assert.deepEqual(report.skippedRules, []);
  });

  test("a provider whose capabilities contradict transactions: false is skipped with transactions, never passed", async () => {
    const lying = (config: ProviderConfig): Provider => {
      const provider = memoryProviderFor(config);
      const capabilities: ProviderCapabilities = { ...provider.capabilities(), transactions: true };
      return Object.assign(Object.create(Object.getPrototypeOf(provider) as object) as Provider, provider, { capabilities: () => capabilities });
    };
    const report = await runProviderConformance({ createProvider: lying, filter: (c) => (c.options?.provider as ProviderConfig | undefined)?.transactions === false });
    assert.ok(report.outcomes.length > 0);
    assert.equal(report.passed, 0);
    assert.equal(report.failed, 0);
    assert.equal(report.skipped, report.outcomes.length);
    for (const outcome of report.outcomes) assert.match(outcome.reason as string, /^unmet requirements: transactions: requested false, the provider declares true$/);
  });

  test("a factory returning null skips every case", async () => {
    const report = await runProviderConformance({ createProvider: () => null });
    assert.equal(report.skipped, kitCases + CHECKS.length);
    assert.equal(report.passed + report.failed, 0);
    assert.ok(report.outcomes.every((o) => o.reason === "provider cannot honour configuration"));
  });
});

// The same cases, one registered test each, through this runtime's harness `test` (D90).
let registered = 0;
defineProviderConformance({ createProvider: memoryProviderFor }, (name, fn) => {
  registered++;
  test(`kit > ${name}`, fn);
});

test("defineProviderConformance registered one test per engine, native storage and engine-only sequence case and per check", () => {
  assert.equal(registered, kitCases + CHECKS.length);
});
