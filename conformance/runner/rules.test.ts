import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, harness } from "../../test-support/harness.ts";
import { loadRules } from "./rules.ts";
import { repoRoot } from "./vectors.ts";

const { describe, test } = harness(import.meta.url);

describe("loadRules", () => {
  test("finds every rule of the specifications", () => {
    const rules = loadRules(repoRoot);
    assert.equal(rules.length, 328);
    assert.equal(new Set(rules.map((r) => r.code)).size, 328);
    const perSpec: Record<string, number> = {};
    for (const rule of rules) perSpec[rule.spec] = (perSpec[rule.spec] ?? 0) + 1;
    assert.deepEqual(perSpec, { async: 15, base: 114, http: 73, mcp: 35, metadata: 14, relationships: 11, schema: 41, views: 25 });
  });

  test("reads spec, file and requirement", () => {
    const rule = loadRules(repoRoot).find((r) => r.code === "COLLECTION_NOT_FOUND");
    assert.deepEqual(rule, { code: "COLLECTION_NOT_FOUND", spec: "base", file: "03-general-rules.md", requirement: "MUST" });
  });

  test("ignores rule-ref blocks and keeps the first definition of a code", () => {
    const root = mkdtempSync(join(tmpdir(), "crud-rules-"));
    try {
      mkdirSync(join(root, "specs", "demo", "sections"), { recursive: true });
      writeFileSync(
        join(root, "specs", "demo", "sections", "01.md"),
        [
          "```yaml rule",
          "code: A_ONE",
          "requirement: MUST",
          "text: >",
          "  x",
          "```",
          "```yaml rule-ref",
          "code: A_REF",
          "requirement: MUST",
          "```",
          "```yaml rule",
          "code: A_ONE",
          "requirement: SHOULD",
          "```",
          "```yaml rule",
          "code: A_TWO",
          "requirement: MAY",
          "```",
        ].join("\n"),
      );
      assert.deepEqual(loadRules(root), [
        { code: "A_ONE", spec: "demo", file: "01.md", requirement: "MUST" },
        { code: "A_TWO", spec: "demo", file: "01.md", requirement: "MAY" },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
