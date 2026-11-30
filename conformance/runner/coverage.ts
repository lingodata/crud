// Writes conformance/COVERAGE.md. `--check` regenerates it in memory and exits 1 when the file differs.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { computeCoverage, renderCoverage, type Exceptions } from "./report.ts";
import { loadRules } from "./rules.ts";
import { conformanceDir, loadVectorFiles, repoRoot } from "./vectors.ts";

const raw = JSON.parse(readFileSync(join(conformanceDir, "not-testable.json"), "utf8")) as Partial<Exceptions>;
const exceptions: Exceptions = { notTestable: raw.notTestable ?? {}, unsupported: raw.unsupported ?? {}, deferred: raw.deferred ?? {} };
const rules = loadRules(repoRoot);
const coverage = computeCoverage(rules, loadVectorFiles(repoRoot, new Set(rules.map((r) => r.code))), exceptions);
const output = renderCoverage(coverage);
const target = join(conformanceDir, "COVERAGE.md");

if (process.argv.includes("--check")) {
  const current = existsSync(target) ? readFileSync(target, "utf8") : "";
  if (current !== output) {
    console.error("conformance/COVERAGE.md is stale: run `bun run coverage` and commit the result.");
    process.exit(1);
  }
  if (coverage.problems.length > 0) {
    console.error(coverage.problems.join("\n"));
    process.exit(1);
  }
  console.log("conformance/COVERAGE.md is up to date.");
} else {
  writeFileSync(target, output);
  const total = coverage.rules.length;
  const count = (s: string) => coverage.rules.filter((r) => r.status === s).length;
  console.log(
    `Rules: ${total}. With vectors: ${count("covered")}. Not testable: ${count("not testable")}. Optional, unsupported: ${count("optional, unsupported")}. Deferred: ${count("deferred")}. Missing: ${count("missing")}.`,
  );
  if (coverage.problems.length > 0) {
    console.error(coverage.problems.join("\n"));
    process.exit(1);
  }
}
