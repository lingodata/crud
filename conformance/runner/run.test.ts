import { assert, harness } from "../../test-support/harness.ts";
import { compareError, compareExpect, toDescription } from "@crud-api/conformance";
import { operations } from "./registry.ts";
import { loadRules } from "./rules.ts";
import { loadVectorFiles, repoRoot, skipReason } from "./vectors.ts";

const { test } = harness(import.meta.url);

const rules = new Set(loadRules(repoRoot).map((r) => r.code));
const files = loadVectorFiles(repoRoot, rules);

if (files.length === 0) test("no vectors yet", () => assert.equal(files.length, 0));

const skipped = new Map<string, number>();
for (const file of files) {
  for (const c of file.cases) {
    const reason = skipReason(file, c, operations);
    const handler = operations[c.op];
    if (reason !== undefined || handler === undefined) {
      skipped.set(reason ?? "operation not registered", (skipped.get(reason ?? "operation not registered") ?? 0) + 1);
      continue;
    }
    test(`${file.file} > ${c.name}`, async () => {
      if (handler.runCase !== undefined) return handler.runCase(c, file); // compares the whole case itself
      if (handler.run === undefined) throw new Error(`operation ${c.op} has neither run nor runCase`);
      let actual: unknown;
      try {
        actual = await handler.run(c.input, c.options, c, file);
      } catch (error) {
        if (c.error === undefined) throw error;
        compareError(error, c.error);
        return;
      }
      assert.ok(c.error === undefined, `expected error ${c.error?.code}, got ${JSON.stringify(toDescription(actual))}`);
      await (handler.compare ?? compareExpect)(actual, c.expect, c, file);
    });
  }
}

// The harness has no skip option on every runtime: skipped cases are counted and reported here.
if (skipped.size > 0) {
  test("skipped cases are reported", () => {
    const total = [...skipped.values()].reduce((a, b) => a + b, 0);
    console.log(`skipped ${total} case(s): ${[...skipped].map(([reason, n]) => `${reason} (${n})`).join("; ")}`);
  });
}
