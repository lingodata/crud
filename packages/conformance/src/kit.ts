// The provider conformance kit (design 10.4, D90): runs the bundled engine vectors against a provider factory. Each
// case gets a fresh provider created from its `options.provider`; a case the provider cannot honour is skipped with
// the reason, never reported as passed.
import type { Extension, Provider } from "@crud-api/core";
import { ConformanceMismatch } from "./compare.ts";
import { providerConfigOf, runEngineCase } from "./engine.ts";
import type { EngineCaseOptions, ProviderConfig } from "./engine.ts";
import { missingHostCapabilities, requirementsOf, unmetRequirements } from "./requirements.ts";
import { vectorFiles } from "./vectors.generated.ts";
import type { BundledVectorFile, VectorCase, VectorFile } from "./vectors.ts";

/** Options of `runProviderConformance` and `defineProviderConformance`. */
export interface ProviderConformanceOptions {
  /**
   * Returns a fresh provider honouring `config` (a case's `options.provider`, plain JSON), or null when it cannot (the
   * case is skipped and reported). Called once per case. Members such as `failWrites` and `nativeQuery` are honoured
   * by the factory alone: returning a provider for such a config is the promise that it does (D90).
   */
  createProvider(config: ProviderConfig): Provider | null | Promise<Provider | null>;
  /** Extensions enabled in the server of every case. */
  extensions?: readonly Extension[];
  /** Keeps a case when true. */
  filter?(testCase: VectorCase, file: VectorFile): boolean;
}

/** What happened to one case. */
export interface CaseOutcome {
  /** Path of the vector file, relative to `conformance/vectors` (`base/engine-create.json`). */
  file: string;
  name: string;
  /** The rules the case cites: `rule`, then `error.rule`. */
  rules: string[];
  status: "passed" | "failed" | "skipped";
  /** Why the case failed (the mismatch) or was skipped (the unmet requirements); absent when it passed. */
  reason?: string;
}

/** The report of a run: counts, one outcome per case run, and the rules no passed case covers. */
export interface ConformanceReport {
  passed: number;
  failed: number;
  skipped: number;
  outcomes: CaseOutcome[];
  /** Rules cited only by skipped or failed cases (no passed case cites them), sorted. */
  skippedRules: string[];
}

/** Runs one case against a provider created for it; resolves when it passes, throws otherwise (as `runEngineCase`). */
type CaseRunner = (testCase: VectorCase, file: VectorFile, provider: Provider, options: EngineCaseOptions) => Promise<void>;

/**
 * The operations the kit runs, by `op`: the engine cases. Every other operation (pure functions, Protocol adapters)
 * is not a provider's business and is neither run nor counted. Task 5 adds `inspectNative`.
 */
const caseRunners: Readonly<Record<string, CaseRunner>> = Object.freeze({
  execute: runEngineCase,
});

type Attempt = { status: "passed" } | { status: "skipped"; reason: string } | { status: "failed"; reason: string; error: unknown };

const failure = (error: unknown, prefix = ""): Attempt => ({
  status: "failed",
  reason: prefix + (error instanceof ConformanceMismatch ? error.message : String(error)),
  error,
});

/** `rule` and `error.rule` of a case, without duplicates. */
function citedRules(testCase: VectorCase): string[] {
  const rules = new Set(Array.isArray(testCase.rule) ? testCase.rule : [testCase.rule]);
  if (testCase.error !== undefined && typeof testCase.error.rule === "string") rules.add(testCase.error.rule);
  return [...rules];
}

/** The cases the kit runs: an operation it knows, kept by `filter`. */
function selectedCases(files: readonly BundledVectorFile[], options: ProviderConformanceOptions): { file: BundledVectorFile; testCase: VectorCase }[] {
  const selected: { file: BundledVectorFile; testCase: VectorCase }[] = [];
  for (const file of files) {
    for (const testCase of file.cases) {
      if (!Object.hasOwn(caseRunners, testCase.op)) continue;
      if (options.filter !== undefined && !options.filter(testCase, file)) continue;
      selected.push({ file, testCase });
    }
  }
  return selected;
}

/**
 * Runs one case (D90): host capabilities (`requires`) first, then the requirements of `options.provider`, the
 * factory (null skips), the unmet requirements against the created provider (skip with the list), and only then the
 * case. A thrown error anywhere, the case's own bugs included, is a failure: nothing passes unless it ran and matched.
 */
async function attempt(testCase: VectorCase, file: VectorFile, options: ProviderConformanceOptions): Promise<Attempt> {
  const missing = missingHostCapabilities(testCase);
  if (missing.length > 0) return { status: "skipped", reason: `requires ${missing.join(", ")}` };
  let config: ProviderConfig;
  let requirements;
  try {
    config = providerConfigOf(testCase);
    requirements = requirementsOf(config);
  } catch (error) {
    return failure(error);
  }
  let provider: Provider | null;
  try {
    provider = await options.createProvider(config);
  } catch (error) {
    return failure(error, "createProvider threw: ");
  }
  if (provider === null) return { status: "skipped", reason: "provider cannot honour configuration" };
  try {
    const unmet = unmetRequirements(requirements, provider.capabilities(), provider);
    if (unmet.length > 0) return { status: "skipped", reason: `unmet requirements: ${unmet.join("; ")}` };
    const run = caseRunners[testCase.op] as CaseRunner;
    await run(testCase, file, provider, options.extensions === undefined ? {} : { extensions: options.extensions });
    return { status: "passed" };
  } catch (error) {
    return failure(error);
  }
}

/** `runProviderConformance` over the given vector files (the bundle, or files of a test). */
export async function runVectorFiles(files: readonly BundledVectorFile[], options: ProviderConformanceOptions): Promise<ConformanceReport> {
  const report: ConformanceReport = { passed: 0, failed: 0, skipped: 0, outcomes: [], skippedRules: [] };
  const passedRules = new Set<string>();
  const otherRules = new Set<string>();
  for (const { file, testCase } of selectedCases(files, options)) {
    const result = await attempt(testCase, file, options);
    const rules = citedRules(testCase);
    const outcome: CaseOutcome = { file: file.file, name: testCase.name, rules, status: result.status };
    if (result.status !== "passed") outcome.reason = result.reason;
    report.outcomes.push(outcome);
    report[result.status]++;
    for (const rule of rules) (result.status === "passed" ? passedRules : otherRules).add(rule);
  }
  report.skippedRules = [...otherRules].filter((rule) => !passedRules.has(rule)).sort();
  return report;
}

/** `defineProviderConformance` over the given vector files. */
export function defineVectorFiles(
  files: readonly BundledVectorFile[],
  options: ProviderConformanceOptions,
  test: (name: string, fn: () => Promise<void>) => void,
): void {
  for (const { file, testCase } of selectedCases(files, options)) {
    test(`${file.file} > ${testCase.name}`, async () => {
      const result = await attempt(testCase, file, options);
      if (result.status === "failed") throw result.error;
      // D90 (as D17): test runners share no skip API, so a skipped case's test passes and says why, once.
      if (result.status === "skipped") console.log(`skipped: ${result.reason}`);
    });
  }
}

/**
 * Runs every engine case of the bundled vectors (`vectorFiles`) kept by `filter` against providers from
 * `createProvider`, one fresh provider per case, and reports each case as passed, failed (with the mismatch) or
 * skipped (with the unmet requirements). Never throws for a case: failures are in the report.
 */
export function runProviderConformance(options: ProviderConformanceOptions): Promise<ConformanceReport> {
  return runVectorFiles(vectorFiles, options);
}

/**
 * Registers one test per engine case of the bundled vectors kept by `filter`, through `test` (`node:test`,
 * `bun:test` or `Deno.test`: the kit imports no test runner). Tests are registered synchronously, so call it at the
 * top level of a test module. Each test creates the provider and runs the case when it runs: a failure rejects with
 * the `ConformanceMismatch` (or the error thrown); a skipped case passes after logging `skipped: <reason>` (D90).
 * `runProviderConformance` gives the authoritative count of skipped cases.
 */
export function defineProviderConformance(options: ProviderConformanceOptions, test: (name: string, fn: () => Promise<void>) => void): void {
  defineVectorFiles(vectorFiles, options, test);
}
