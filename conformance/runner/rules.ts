import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface Rule {
  code: string;
  /** Directory name under specs/ (base, async, http, ...). */
  spec: string;
  /** Section file name (for example 03-general-rules.md). */
  file: string;
  requirement: string;
}

/**
 * Reads every block opened by a line that is exactly "```yaml rule" in specs/<spec>/sections/*.md.
 * Blocks opened by "```yaml rule-ref" are references, not definitions, and are ignored.
 * Rules are unique by code; the first definition wins. `root` is the repository root.
 */
export function loadRules(root: string): Rule[] {
  const rules = new Map<string, Rule>();
  const specsDir = join(root, "specs");
  for (const spec of readdirSync(specsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
    const sectionsDir = join(specsDir, spec, "sections");
    let files: string[];
    try {
      files = readdirSync(sectionsDir).filter((f) => f.endsWith(".md")).sort();
    } catch {
      continue; // a spec directory without sections
    }
    for (const file of files) {
      const lines = readFileSync(join(sectionsDir, file), "utf8").split(/\r?\n/);
      let body: string[] | undefined;
      for (const line of lines) {
        if (body === undefined) {
          if (line === "```yaml rule") body = [];
        } else if (line.startsWith("```")) {
          const text = body.join("\n");
          const code = /^code:\s*(\S+)\s*$/m.exec(text)?.[1];
          const requirement = /^requirement:\s*(.+?)\s*$/m.exec(text)?.[1];
          if (code !== undefined && requirement !== undefined && !rules.has(code)) rules.set(code, { code, spec, file, requirement });
          body = undefined;
        } else body.push(line);
      }
    }
  }
  return [...rules.values()];
}
