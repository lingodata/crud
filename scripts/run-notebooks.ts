// Runs the HTTP conformance notebooks (conformance/http/*.http) with httpyac against the reference Server
// (scripts/notebooks-server.ts) on a free port, and fails unless every request passes or is skipped (D188). Node only:
// httpyac is a Node program.
//
//   node --conditions=@crud-api/source scripts/run-notebooks.ts [--clock] [--junit <file>] [notebook.http ...]
//
// --clock also runs the cases that wait for the Server's clock (clockTests=true; the reference Server keeps
// operation states RETENTION_MS). Without notebook names, every notebook runs.
import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../conformance/runner/vectors.ts";
import { startReferenceServer } from "./notebooks-server.ts";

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

/** Runs `notebooks` (file names under conformance/http/) against a fresh reference Server. */
export async function runNotebooks(notebooks: readonly string[], options: { clock?: boolean } = {}): Promise<NotebookRun> {
  const dir = join(repoRoot, "conformance", "http");
  const server = await startReferenceServer();
  try {
    const args = [httpyacBin(), "send", ...notebooks, "--all", "--junit", "--var", `baseUrl=${server.url}`, "--var", "confirmWrites=true"];
    if (options.clock === true) args.push("--var", "clockTests=true");
    // httpyac exits with process.exit, which cuts a piped stdout short: the report goes to a file instead. httpyac
    // refuses files outside its working directory, so it runs in the notebooks' directory.
    const out = mkdtempSync(join(tmpdir(), "crud-notebooks-"));
    try {
      const fd = openSync(join(out, "junit.xml"), "w");
      const child = spawn(process.execPath, args, { cwd: dir, stdio: ["ignore", fd, "inherit"] });
      const exitCode = await new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? 1)));
      closeSync(fd);
      const junit = readFileSync(join(out, "junit.xml"), "utf8");
      return { exitCode, junit, summary: { tests: count(junit, "tests"), failures: count(junit, "failures"), errors: count(junit, "errors"), skipped: count(junit, "disabled") } };
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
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

export async function main(argv: readonly string[]): Promise<number> {
  const clock = argv.includes("--clock");
  const at = argv.indexOf("--junit");
  const junitFile = at >= 0 ? argv[at + 1] : undefined;
  const named = argv.filter((a, i) => a.endsWith(".http") && i !== at + 1);
  const notebooks = named.length > 0 ? named : readdirSync(join(repoRoot, "conformance", "http")).filter((f) => f.endsWith(".http")).sort();
  const run = await runNotebooks(notebooks, { clock });
  if (junitFile !== undefined) writeFileSync(junitFile, run.junit);
  const { tests, failures, errors, skipped } = run.summary;
  const failed = failuresOf(run.junit);
  for (const line of failed) console.error(`FAILED ${line}`);
  const unexpected = unexpectedSkipsOf(run.junit);
  for (const line of unexpected) console.error(`UNEXPECTED SKIP ${line}`);
  console.log(`httpyac: ${notebooks.join(", ")}: ${tests} tests, ${failures} failures, ${errors} errors, ${skipped} skipped, ${unexpected.length} unexpected skips (exit ${run.exitCode}).`);
  return run.exitCode === 0 && failures === 0 && errors === 0 && unexpected.length === 0 && Number.isFinite(tests) ? 0 : 1;
}

const isEntry = import.meta.main ?? (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isEntry) process.exit(await main(process.argv.slice(2)));
