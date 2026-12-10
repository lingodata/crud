// Runs the HTTP conformance notebooks (conformance/http/*.http) with httpyac against the reference Server
// (scripts/notebooks-server.ts) on a free port, and fails unless every request passes or is skipped (D188). Node only:
// httpyac is a Node program.
//
//   node --conditions=@crud-api/source scripts/run-notebooks.ts [--clock] [--provider memory|mongodb|postgres] [--junit <file>] [notebook.http ...]
//
// --clock also runs the cases that wait for the Server's clock (clockTests=true; the reference Server keeps
// operation states RETENTION_MS). --provider mongodb runs the reference Server on a fresh database of the MongoDB
// server at CRUD_MONGODB_URL, dropped at the end (default: memory); --provider postgres on a fresh schema of the
// PostgreSQL server at CRUD_POSTGRES_URL holding the tables of packages/postgres/test/notebooks.sql (D245), dropped at
// the end. Without notebook names, every notebook runs.
import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../conformance/runner/vectors.ts";
import { REFERENCE_PROVIDERS, startReferenceServer, type ReferenceProvider } from "./notebooks-server.ts";

export interface NotebookRun {
  readonly exitCode: number;
  readonly junit: string;
  readonly summary: { readonly tests: number; readonly failures: number; readonly errors: number; readonly skipped: number };
}

/** The httpyac CLI of the repository's devDependencies. */
function httpyacBin(): string {
  const require = createRequire(import.meta.url);
  return join(dirname(require.resolve("httpyac/package.json")), "bin", "httpyac.js");
}

const count = (junit: string, attribute: string): number => Number(new RegExp(`<testsuites[^>]* ${attribute}="(\\d+)"`).exec(junit)?.[1] ?? NaN);

/** Runs httpyac on `notebooks` (file names under conformance/http/) with `vars`; its exit code and JUnit report. */
async function httpyac(notebooks: readonly string[], vars: readonly string[]): Promise<{ exitCode: number; junit: string }> {
  const args = [httpyacBin(), "send", ...notebooks, "--all", "--junit", ...vars.flatMap((v) => ["--var", v])];
  const out = mkdtempSync(join(tmpdir(), "crud-notebooks-"));
  try {
    const fd = openSync(join(out, "junit.xml"), "w");
    const child = spawn(process.execPath, args, { cwd: join(repoRoot, "conformance", "http"), stdio: ["ignore", fd, "inherit"] });
    const stop = (): void => void child.kill("SIGTERM");
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    const exitCode = await new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? 1))).finally(() => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    });
    closeSync(fd);
    return { exitCode, junit: readFileSync(join(out, "junit.xml"), "utf8") };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/** The summary of a JUnit report, from its `<testsuites>` attributes. */
const summaryOf = (junit: string): NotebookRun["summary"] => ({ tests: count(junit, "tests"), failures: count(junit, "failures"), errors: count(junit, "errors"), skipped: count(junit, "disabled") });

/** One JUnit report holding the suites of `reports` (one httpyac run each), with the summed counts. */
export function mergeJunit(reports: readonly string[]): string {
  const sums = reports.map(summaryOf).reduce((a, b) => ({ tests: a.tests + b.tests, failures: a.failures + b.failures, errors: a.errors + b.errors, skipped: a.skipped + b.skipped }));
  const suites = reports.map((junit) => /<testsuites[^>]*>([\s\S]*)<\/testsuites>/.exec(junit)?.[1]?.replace(/^\n|\n$/g, "") ?? "").filter((body) => body.trim() !== "");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="httpyac" tests="${sums.tests}" errors="${sums.errors}" disabled="${sums.skipped}" failures="${sums.failures}">\n${suites.join("\n")}\n</testsuites>\n`;
}

/**
 * Runs `notebooks` (file names under conformance/http/) against a fresh reference Server. When the Server fixes the
 * Collection prefix of each notebook (`prefixOf`: tables made in advance, D245), each notebook runs in its own httpyac
 * process with that prefix, so the runtime's case numbers, and with them the Collection names, restart at 1 per
 * notebook; the reports are merged into one.
 */
export async function runNotebooks(notebooks: readonly string[], options: { clock?: boolean; provider?: ReferenceProvider } = {}): Promise<NotebookRun> {
  const server = await startReferenceServer(0, { provider: options.provider ?? "memory" });
  try {
    const vars = [`baseUrl=${server.url}`, "confirmWrites=true", ...(options.clock === true ? ["clockTests=true"] : []), ...(server.variables ?? [])];
    const { prefixOf } = server;
    const runs = prefixOf === undefined ? [await httpyac(notebooks, vars)] : [];
    if (prefixOf !== undefined) for (const notebook of notebooks) runs.push(await httpyac([notebook], [...vars, `prefix=${prefixOf(notebook)}`]));
    const junit = runs.length === 1 ? (runs[0]?.junit ?? "") : mergeJunit(runs.map((r) => r.junit));
    return { exitCode: runs.find((r) => r.exitCode !== 0)?.exitCode ?? 0, junit, summary: summaryOf(junit) };
  } finally {
    await server.close();
  }
}

/** The test cases of a JUnit report whose body holds `<tag`, as `suite: test name` lines. */
function casesWith(junit: string, tag: string): string[] {
  const out: string[] = [];
  for (const suite of junit.split("<testsuite ").slice(1)) {
    const name = /^name="([^"]*)"/.exec(suite)?.[1] ?? "?";
    // A test case may hold <properties> before its <failure> or <error> (httpyac does for script errors).
    for (const m of suite.matchAll(/<testcase name="([^"]*)"[^>]*?(?:\/>|>([\s\S]*?)<\/testcase>)/g)) if ((m[2] ?? "").includes(`<${tag}`)) out.push(`${name}: ${m[1]}`);
  }
  return out;
}

/** The failed and errored test cases of a JUnit report, as `suite: message` lines. */
export const failuresOf = (junit: string): string[] => [...casesWith(junit, "failure"), ...casesWith(junit, "error")];

/**
 * The reasons a correct reference Server may give for a skip (D188): it has every extension, so the cases that check
 * a Server without one are skipped, and so are the clock cases without --clock. `request is skipped` is httpyac's own
 * result for a request the runtime cancelled, which always comes with one of these. Any other reason (fixtures that
 * cannot be created, UNSUPPORTED, a missing extension) means the reference Server or the notebooks regressed.
 */
const EXPECTED_SKIPS = [/^skipped: the case checks a Server without [a-z, ]+, and this Server announces it$/, /^skipped: the case moves the clock: set clockTests=true to run it$/, /^request is skipped$/];

/** The skipped test cases of a JUnit report whose reason is not one EXPECTED_SKIPS allows. */
export function unexpectedSkipsOf(junit: string): string[] {
  const unescape = (t: string): string => t.replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  return casesWith(junit, "skipped").filter((line) => {
    const reason = unescape(line.slice(line.indexOf(": ") + 2));
    return !EXPECTED_SKIPS.some((re) => re.test(reason));
  });
}

/** What a correct reference Server gives for a case on one provider: a failure or a skip, and why. */
export interface ExpectedOutcome {
  readonly outcome: "failed" | "skipped";
  readonly reason: string;
}

const REGEXP_FIXTURE =
  "the fixture's pattern is a $regexp, which no PostgreSQL column type stores (D230): jsonb holds its plain JSON form, downgraded (D233), so the Resource never reads back with the vector's regular expression";

/**
 * D245: the cases a correct reference Server fails or skips on one provider only, because the provider cannot store
 * what the vector, written against memory, expects. A closed list per provider, by case ID, each with its reason; a
 * failure or skip of any other case fails the run, and so does a listed case that no longer fails or skips (the list
 * never outlives its reason). Not listed, because the runtime compares them as absent (absentReadsAsNull): the `null`
 * of a column a Resource does not set (D231, S105).
 */
export const EXPECTED_OUTCOMES: Readonly<Record<ReferenceProvider, Readonly<Record<string, ExpectedOutcome>>>> = {
  memory: {},
  mongodb: {},
  postgres: {
    base_269: {
      outcome: "skipped",
      reason: "the JSON5 patch writes the number 13 into big, an int8 column (its fixture value is a $bigint): a typed column never receives a value of another model type (D230, S107), so the patch is UNSUPPORTED",
    },
    base_272: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_279: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_284: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_285: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_286: { outcome: "failed", reason: `${REGEXP_FIXTURE}; the patch's test of /pattern against the regular expression fails (INVALID_PATCH)` },
    base_287: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_288: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_289: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_290: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_292: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_293: { outcome: "failed", reason: REGEXP_FIXTURE },
    ...Object.fromEntries(
      ["metadata_009", "metadata_010", "metadata_013", "metadata_016", "metadata_018", "metadata_031"].map((id) => [
        id,
        {
          outcome: "failed",
          reason:
            "the runtime replays the fixture's _meta.version through the marker Field crudConformanceSeed, whose column then reads null; the hash covers the Resource as stored, nulls included (D231, S105, S111), so the ETag is not the vector's and If-Match with the vector's hash fails",
        } satisfies ExpectedOutcome,
      ]),
    ),
    ...Object.fromEntries(
      ["schema_002", "schema_003"].map((id) => [
        id,
        {
          outcome: "failed",
          reason: "a PostgreSQL table enforces its own schema (D242): the stored schema carries each column's dbType (SCHEMA_DB_TYPE_INFER), so the raw schema read back is not the one written",
        } satisfies ExpectedOutcome,
      ]),
    ),
  },
};

/** The case ID of a `suite: test` line of a JUnit report (`base_007_put_...: body` is `base_007`). */
const caseIdOf = (line: string): string => /^[a-z]+_\d+/.exec(line)?.[0] ?? line;

/**
 * The failures and unexpected skips of a run, less the cases `expected` lists with that outcome; and the listed cases
 * of the notebooks that ran that neither failed nor skipped as listed.
 */
export function checkOutcomes(junit: string, expected: Readonly<Record<string, ExpectedOutcome>>, notebooks: readonly string[]): { failed: string[]; unexpectedSkips: string[]; expected: string[]; unmet: string[] } {
  const failedAll = failuresOf(junit);
  const skippedAll = unexpectedSkipsOf(junit);
  const listed = (line: string, outcome: ExpectedOutcome["outcome"]): boolean => expected[caseIdOf(line)]?.outcome === outcome;
  const ran = new Set(notebooks.map((n) => n.replace(/\.http$/, "")));
  const seen = new Set([...failedAll.filter((l) => listed(l, "failed")), ...skippedAll.filter((l) => listed(l, "skipped"))].map(caseIdOf));
  return {
    failed: failedAll.filter((l) => !listed(l, "failed")),
    unexpectedSkips: skippedAll.filter((l) => !listed(l, "skipped")),
    expected: [...seen].sort(),
    unmet: Object.keys(expected).filter((id) => ran.has(id.slice(0, id.lastIndexOf("_"))) && !seen.has(id)),
  };
}

export interface RunOptions {
  readonly clock: boolean;
  readonly provider: ReferenceProvider;
  readonly junitFile: string | undefined;
  /** The notebooks named on the command line (none: every notebook). */
  readonly notebooks: readonly string[];
}

/** The options of a command line (`argv` without the program); fails on a `--provider` it does not know. */
export function parseArgs(argv: readonly string[]): RunOptions {
  const valueOf = (flag: string): { at: number; value: string | undefined } => {
    const at = argv.indexOf(flag);
    return { at, value: at >= 0 ? argv[at + 1] : undefined };
  };
  const junit = valueOf("--junit");
  const provider = valueOf("--provider");
  if (provider.at >= 0 && !REFERENCE_PROVIDERS.includes(provider.value as ReferenceProvider)) throw new Error(`run-notebooks: --provider takes ${REFERENCE_PROVIDERS.slice(0, -1).join(", ")} or ${REFERENCE_PROVIDERS.at(-1)}, not ${provider.value ?? "nothing"}`);
  const values = new Set([junit.at, provider.at].filter((at) => at >= 0).map((at) => at + 1));
  return {
    clock: argv.includes("--clock"),
    provider: (provider.value as ReferenceProvider | undefined) ?? "memory",
    junitFile: junit.value,
    notebooks: argv.filter((a, i) => a.endsWith(".http") && !values.has(i)),
  };
}

export async function main(argv: readonly string[]): Promise<number> {
  const { clock, provider, junitFile, notebooks: named } = parseArgs(argv);
  const notebooks = named.length > 0 ? named : readdirSync(join(repoRoot, "conformance", "http")).filter((f) => f.endsWith(".http")).sort();
  const run = await runNotebooks(notebooks, { clock, provider });
  if (junitFile !== undefined) writeFileSync(junitFile, run.junit);
  const { tests, failures, errors, skipped } = run.summary;
  const outcomes = checkOutcomes(run.junit, EXPECTED_OUTCOMES[provider], notebooks);
  for (const line of outcomes.failed) console.error(`FAILED ${line}`);
  for (const line of outcomes.unexpectedSkips) console.error(`UNEXPECTED SKIP ${line}`);
  for (const id of outcomes.unmet) console.error(`EXPECTED ${EXPECTED_OUTCOMES[provider][id]?.outcome.toUpperCase()} BUT DID NOT ${id}: ${EXPECTED_OUTCOMES[provider][id]?.reason}`);
  const listed = outcomes.expected.length > 0 ? `, ${outcomes.expected.length} cases failed or skipped as EXPECTED_OUTCOMES lists for ${provider}` : "";
  console.log(`httpyac (${provider}): ${notebooks.join(", ")}: ${tests} tests, ${failures} failures, ${errors} errors, ${skipped} skipped, ${outcomes.unexpectedSkips.length} unexpected skips${listed} (exit ${run.exitCode}).`);
  // httpyac exits non-zero on any failed test, the listed ones too: then only the lists decide.
  const clean = outcomes.failed.length === 0 && outcomes.unexpectedSkips.length === 0 && outcomes.unmet.length === 0 && Number.isFinite(tests);
  return clean && (run.exitCode === 0 || outcomes.expected.length > 0) ? 0 : 1;
}

const isEntry = import.meta.main ?? (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isEntry) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (error) {
    // A missing CRUD_MONGODB_URL or an unknown --provider: the message says what to do, a stack trace would bury it.
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
