// The provider conformance kit (design 10.4, D90, D91): runs the bundled engine and native storage vectors, then the
// harness checks, against a provider factory. Each case gets a fresh provider created from its `options.provider`; a
// case the provider cannot honour is skipped with the reason, never reported as passed.
import { conformance as base } from "@crud-api/core";
import type { Extension, Provider } from "@crud-api/core";
import { harnessChecks, SCRATCH } from "./checks.ts";
import type { HarnessCheck } from "./checks.ts";
import { CaseSkipped, mergedTo, type AssignedIds } from "./assigned.ts";
import { ConformanceMismatch } from "./compare.ts";
import { caseExtensionList, extensionItemName, providerConfigOf, runEngineCase, runInspectNativeCase, separateSystem } from "./engine.ts";
import type { EngineCaseOptions, ProviderConfig } from "./engine.ts";
import { missingHostCapabilities, requirementsOf, unmetRequirements } from "./requirements.ts";
import { engineOnlySequence, runSequenceCase } from "./sequence.ts";
import { vectorFiles } from "./vectors.generated.ts";
import type { BundledVectorFile, VectorCase, VectorFile } from "./vectors.ts";

/** Options of `runProviderConformance` and `defineProviderConformance`. */
export interface ProviderConformanceOptions {
  /**
   * Returns a fresh provider honouring `config` (a case's `options.provider`, plain JSON), or null when it cannot (the
   * case is skipped and reported). Called once per case. Members such as `failWrites` and `nativeQuery` are honoured
   * by the factory alone: returning a provider for such a config is the promise that it does (D90). A case with
   * `options.server.system: "separate"` makes one more call with the same config, for the system storage (D140).
   *
   * D244: `testCase` is the case the provider is created for (for a harness check, its synthetic case `check: <name>`,
   * whose input lists what the check writes in its scratch Collection), so that a Data source with typed storage can
   * provision it first (`caseResources`). A factory that does not need it ignores it.
   */
  createProvider(config: ProviderConfig, testCase: VectorCase): Provider | null | Promise<Provider | null>;
  /** Extensions enabled in the server of every case. */
  extensions?: readonly Extension[];
  /**
   * D248: the providers read every column of a table, a missing value as `null` (`@crud-api/postgres`, D231): a
   * top-level `null` member of a `result` or `state` Resource the case does not list counts as absent. Test tooling
   * for such a Data source, not a capability (`EngineCaseOptions.absentReadsAsNull`).
   */
  absentReadsAsNull?: boolean;
  /**
   * D299: every Resource ID of the provider's Data Collections is its own (as Notion's, D284). The kit seeds the fixtures
   * without their IDs and swaps the IDs the provider assigns (`EngineCaseOptions.assignedIds`); a case that depends on
   * an ID's value, or writes an ID of its own, is skipped with the reason. Test tooling, not a capability.
   */
  assignedIds?: boolean;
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

/** How the kit runs the cases of one operation. */
interface CaseRunner {
  /** Runs one case against a provider created for it; resolves when it passes, throws otherwise (as `runEngineCase`). */
  run(testCase: VectorCase, file: VectorFile, provider: Provider, options: EngineCaseOptions): Promise<void>;
  /** What the provider lacks to run such a case (the skip reason), checked after the requirements; none by default. */
  missing?(provider: Provider): string | undefined;
  /** Whether the kit runs this case at all (a case it does not is neither run nor counted); every case by default. */
  accepts?(testCase: VectorCase): boolean;
}

/**
 * The operations the kit runs, by `op`: the engine cases, the native storage cases and the sequences of engine steps
 * (D176). Every other operation (pure functions, Protocol adapters), and every sequence with a Protocol step, is not the
 * provider's business and is neither run nor counted.
 */
const caseRunners: Readonly<Record<string, CaseRunner>> = Object.freeze({
  execute: { run: runEngineCase },
  // REPR_NATIVE_STORAGE: `inspectNative` is optional in the harness; without it the cases are skipped (D91).
  inspectNative: {
    run: runInspectNativeCase,
    missing: (provider: Provider) => (typeof provider.testing?.inspectNative === "function" ? undefined : "testing.inspectNative missing"),
  },
  // D176: `execute`, `lookup`, `settle` and `clock` steps only; `http` and `mcp` steps run in the repository runner.
  sequence: { run: runSequenceCase, accepts: engineOnlySequence },
});

/**
 * The harness checks as the kit presents them to `filter`, to `createProvider` and in reports (D91): cases of op
 * `check`, named `check: <name>`, citing the check's rules, with its configuration as `options.provider` and, as input,
 * the Resources it seeds or writes (`{ collection: "scratch", resources }`, D244), in the file `checks`.
 */
function checksFile(checks: readonly HarnessCheck[]): BundledVectorFile {
  const cases = checks.map(
    (check): VectorCase => ({
      name: `check: ${check.name}`,
      rule: [...check.rules],
      op: "check",
      input: { collection: SCRATCH, resources: structuredClone(check.resources ?? []) },
      options: { provider: { ...check.config } },
    }),
  );
  return { file: "checks", format: 1, spec: base.spec, specVersion: base.version, title: "Provider harness checks (design 10.4)", cases };
}

/** D299: points the `failWrites` entries of a case's configuration (as `failWritesOf` reads them) at the assigned IDs. */
function pointFailWrites(config: ProviderConfig, ids: AssignedIds): void {
  const entries = config.failWrites;
  if (!Array.isArray(entries)) return;
  const to = mergedTo(ids);
  for (const entry of entries as unknown[]) {
    if (typeof entry === "object" && entry !== null && typeof (entry as { id?: unknown }).id === "string") {
      const record = entry as { id: string };
      record.id = to.get(record.id) ?? record.id;
    }
  }
}

type Attempt = { status: "passed" } | { status: "skipped"; reason: string } | { status: "failed"; reason: string; error: unknown };

const failure = (error: unknown, prefix = ""): Attempt => ({
  status: "failed",
  reason: prefix + (error instanceof ConformanceMismatch ? error.message : String(error)),
  error,
});

/** The `rule` and `error.rule` of a case, without duplicates. */
function citedRules(testCase: VectorCase): string[] {
  const rules = new Set(Array.isArray(testCase.rule) ? testCase.rule : [testCase.rule]);
  if (testCase.error !== undefined && typeof testCase.error.rule === "string") rules.add(testCase.error.rule);
  // D176: the steps of a sequence cite the rules of their errors too.
  if (testCase.op === "sequence" && Array.isArray(testCase.input)) {
    for (const step of testCase.input as unknown[]) {
      const error = typeof step === "object" && step !== null ? (step as { error?: { rule?: unknown } }).error : undefined;
      if (typeof error?.rule === "string") rules.add(error.rule);
    }
  }
  return [...rules];
}

/** A case the kit runs, with its runner and the name of its test. */
interface Selected {
  file: BundledVectorFile;
  testCase: VectorCase;
  runner: CaseRunner;
  testName: string;
}

/**
 * The cases the kit runs: those of an operation it knows, then the harness checks (once per run, after the cases,
 * D91), all kept by `filter`.
 */
function selectedCases(files: readonly BundledVectorFile[], options: ProviderConformanceOptions, checks: readonly HarnessCheck[]): Selected[] {
  const selected: Selected[] = [];
  for (const file of files) {
    for (const testCase of file.cases) {
      if (!Object.hasOwn(caseRunners, testCase.op)) continue;
      const runner = caseRunners[testCase.op] as CaseRunner;
      if (runner.accepts !== undefined && !runner.accepts(testCase)) continue;
      if (options.filter !== undefined && !options.filter(testCase, file)) continue;
      selected.push({ file, testCase, runner, testName: `${file.file} > ${testCase.name}` });
    }
  }
  if (checks.length > 0) {
    const file = checksFile(checks);
    checks.forEach((check, i) => {
      const testCase = file.cases[i] as VectorCase;
      if (options.filter !== undefined && !options.filter(testCase, file)) return;
      selected.push({ file, testCase, runner: { run: (_c, _f, provider, engine) => check.run(provider, { assignedIds: engine?.assignedIds === true }) }, testName: testCase.name });
    });
  }
  return selected;
}

/**
 * Runs one case (D90): host capabilities (`requires`) first, then the requirements of `options.provider`, the
 * factory (null skips), the unmet requirements against the created provider (skip with the list), what the
 * operation needs from the provider (`missing`, D91), and only then the case. A thrown error anywhere, the case's own
 * bugs included, is a failure: nothing passes unless it ran and matched.
 */
async function attempt({ testCase, file, runner }: Selected, options: ProviderConformanceOptions): Promise<Attempt> {
  const missing = missingHostCapabilities(testCase);
  if (missing.length > 0) return { status: "skipped", reason: `requires ${missing.join(", ")}` };
  let config: ProviderConfig;
  let requirements;
  try {
    config = providerConfigOf(testCase);
    // D153 amended: the extensions of the case's server, the kit's own included, need things from the providers too.
    const extensions = [...(options.extensions ?? []).map((e) => e.name), ...caseExtensionList(testCase).map(extensionItemName)];
    requirements = requirementsOf(config, extensions);
    // D91: a harness check needs `testing.seed` and `testing.snapshot` as any case, but a provider without them fails
    // the check with that reason instead of being skipped: the checks are properties every provider must have.
    if (testCase.op === "check") requirements = requirements.filter((r) => r.kind !== "harness");
  } catch (error) {
    return failure(error);
  }
  // D299: a copy of the case's configuration, whose `failWrites` entries are pointed at the assigned IDs once seeded.
  if (options.assignedIds === true) config = structuredClone(config) as ProviderConfig;
  let provider: Provider | null;
  try {
    provider = await options.createProvider(config, testCase);
  } catch (error) {
    return failure(error, "createProvider threw: ");
  }
  if (provider === null) return { status: "skipped", reason: "provider cannot honour configuration" };
  try {
    const separate = separateSystem(testCase);
    const unmet = unmetRequirements(requirements, provider.capabilities(), provider, separate ? "data" : "both");
    if (unmet.length > 0) return { status: "skipped", reason: `unmet requirements: ${unmet.join("; ")}` };
    const lacking = runner.missing?.(provider);
    if (lacking !== undefined) return { status: "skipped", reason: lacking };
    // D140: `options.server.system: "separate"` needs a second provider for the system storage, created like the first.
    let system: Provider | undefined;
    if (separate) {
      const created = await options.createProvider(config, testCase);
      if (created === null) return { status: "skipped", reason: "provider cannot honour configuration (system storage)" };
      const unmetSystem = unmetRequirements(requirements, created.capabilities(), created, "system");
      if (unmetSystem.length > 0) return { status: "skipped", reason: `unmet requirements of the system storage: ${unmetSystem.join("; ")}` };
      system = created;
    }
    await runner.run(testCase, file, provider, {
      ...(options.extensions === undefined ? {} : { extensions: options.extensions }),
      ...(system === undefined ? {} : { system }),
      ...(options.absentReadsAsNull === true ? { absentReadsAsNull: true } : {}),
      ...(options.assignedIds === true ? { assignedIds: true, onAssigned: (ids: AssignedIds) => pointFailWrites(config, ids) } : {}),
    });
    return { status: "passed" };
  } catch (error) {
    // D299: a case that cannot run with the IDs the provider assigns is skipped with the reason.
    if (error instanceof CaseSkipped) return { status: "skipped", reason: error.reason };
    return failure(error);
  }
}

/** `runProviderConformance` over the given vector files (the bundle, or files of a test). */
export async function runVectorFiles(files: readonly BundledVectorFile[], options: ProviderConformanceOptions, checks: readonly HarnessCheck[] = []): Promise<ConformanceReport> {
  const report: ConformanceReport = { passed: 0, failed: 0, skipped: 0, outcomes: [], skippedRules: [] };
  const passedRules = new Set<string>();
  const otherRules = new Set<string>();
  for (const selected of selectedCases(files, options, checks)) {
    const { file, testCase } = selected;
    const result = await attempt(selected, options);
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
  checks: readonly HarnessCheck[] = [],
): void {
  for (const selected of selectedCases(files, options, checks)) {
    test(selected.testName, async () => {
      const result = await attempt(selected, options);
      if (result.status === "failed") throw result.error;
      // D90 (as D17): test runners share no skip API, so a skipped case's test passes and says why, once.
      if (result.status === "skipped") console.log(`skipped: ${result.reason}`);
    });
  }
}

/**
 * Runs every engine and native storage case of the bundled vectors (`vectorFiles`) kept by `filter` against providers
 * from `createProvider`, one fresh provider per case, then the harness checks (`check: <name>`, D91), and reports each
 * as passed, failed (with the mismatch) or skipped (with the unmet requirements). Never throws for a case: failures
 * are in the report.
 */
export function runProviderConformance(options: ProviderConformanceOptions): Promise<ConformanceReport> {
  return runVectorFiles(vectorFiles, options, harnessChecks);
}

/**
 * Registers one test per engine and native storage case of the bundled vectors kept by `filter` (`<file> > <case>`),
 * then one per harness check (`check: <name>`, D91), through `test` (`node:test`,
 * `bun:test` or `Deno.test`: the kit imports no test runner). Tests are registered synchronously, so call it at the
 * top level of a test module. Each test creates the provider and runs the case when it runs: a failure rejects with
 * the `ConformanceMismatch` (or the error thrown); a skipped case passes after logging `skipped: <reason>` (D90).
 * `runProviderConformance` gives the authoritative count of skipped cases.
 */
export function defineProviderConformance(options: ProviderConformanceOptions, test: (name: string, fn: () => Promise<void>) => void): void {
  defineVectorFiles(vectorFiles, options, test, harnessChecks);
}
