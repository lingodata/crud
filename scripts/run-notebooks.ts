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

/** The failed and errored test cases of a JUnit report, as `suite: message` lines. */
export function failuresOf(junit: string): string[] {
  const out: string[] = [];
  for (const suite of junit.split("<testsuite ").slice(1)) {
    const name = /^name="([^"]*)"/.exec(suite)?.[1] ?? "?";
    for (const m of suite.matchAll(/<testcase name="([^"]*)"[^>]*>\s*<(failure|error)/g)) out.push(`${name}: ${m[1]}`);
  }
  return out;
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
  console.log(`httpyac: ${notebooks.join(", ")}: ${tests} tests, ${failures} failures, ${errors} errors, ${skipped} skipped (exit ${run.exitCode}).`);
  return run.exitCode === 0 && failures === 0 && errors === 0 && Number.isFinite(tests) ? 0 : 1;
}

const isEntry = import.meta.main ?? (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isEntry) process.exit(await main(process.argv.slice(2)));
