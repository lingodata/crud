import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/** Specification ids a vector file may declare, with the version of that specification (README, section 1). */
export const SPEC_IDS: Readonly<Record<string, string>> = {
  "crud-base": "0.2.0",
  "@crud-api/async": "0.1.0",
  "@crud-api/metadata": "0.1.0",
  "@crud-api/relationships": "0.1.0",
  "@crud-api/schema": "0.1.0",
  "@crud-api/views": "0.1.0",
  "@crud-api/http": "0.2.0",
  "@crud-api/mcp": "0.2.0",
};

export interface VectorError {
  /** Rule code the failure is attributed to. */
  rule: string;
  /** CRUD error code (INVALID_INPUT, NOT_FOUND, ...). */
  code: string;
  /** NOT_FOUND target. */
  target?: string;
  /** Subset of the extra Problem Details members (warnings, unqueryCode, supported, ...). */
  data?: Record<string, unknown>;
  /** Collections after the failed case, in the host value description language. */
  state?: Record<string, unknown>;
}

export interface VectorCase {
  name: string;
  rule: string | string[];
  op: string;
  input: unknown;
  expect?: unknown;
  error?: VectorError;
  /** Collections before the case: { "orders": [<description>, ...] }. */
  fixtures?: Record<string, unknown[]>;
  options?: Record<string, unknown>;
  requires?: string[];
  note?: string;
}

export interface VectorFile {
  format: 1;
  spec: string;
  specVersion: string;
  title: string;
  cases: VectorCase[];
}

export interface LoadedVectorFile extends VectorFile {
  /** Path relative to the conformance directory, with forward slashes. */
  file: string;
}

// Resolved from this module, so the runner works regardless of the current directory.
export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const conformanceDir = join(repoRoot, "conformance");
/** Only this directory is read; conformance/third-party/ is never loaded. */
export const vectorsDir = join(conformanceDir, "vectors");

/** Capabilities of the host (common format, section 5). */
export const capabilities: Record<string, boolean> = {
  "temporal-native": (globalThis as { Temporal?: unknown }).Temporal !== undefined,
  float16array: typeof (globalThis as { Float16Array?: unknown }).Float16Array === "function",
  buffer: typeof (globalThis as { Buffer?: unknown }).Buffer === "function",
};

export function rulesOf(testCase: Pick<VectorCase, "rule" | "error">): string[] {
  return Array.isArray(testCase.rule) ? testCase.rule : [testCase.rule];
}

/** Every rule code a case cites: `rule` plus `error.rule` (what coverage counts). */
export function citedRules(testCase: Pick<VectorCase, "rule" | "error">): string[] {
  const cited = new Set(rulesOf(testCase));
  if (testCase.error !== undefined && typeof testCase.error.rule === "string") cited.add(testCase.error.rule);
  return [...cited];
}

function listJson(dir: string): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out; // no vectors directory yet
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJson(full));
    else if (entry.name.endsWith(".json")) out.push(full);
  }
  return out.sort();
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Validates a parsed vector file against the common format (version 1) and the CRUD additions.
 * When `rules` is given (the set of rule codes of the specifications), every rule cited by
 * `rule` and `error.rule` must be in it.
 */
export function validate(file: string, data: unknown, rules?: ReadonlySet<string>): asserts data is VectorFile {
  const fail = (message: string): never => {
    throw new Error(`${file}: ${message}`);
  };
  if (!isRecord(data)) return fail("a vector file must be a JSON object");
  if (data.format !== 1) fail("format must be 1");
  if (typeof data.spec !== "string" || typeof data.specVersion !== "string" || typeof data.title !== "string") fail("missing spec, specVersion or title");
  if (!Object.hasOwn(SPEC_IDS, data.spec as string)) fail(`unknown spec "${String(data.spec)}" (one of ${Object.keys(SPEC_IDS).join(", ")})`);
  if (!Array.isArray(data.cases)) return fail("missing cases");
  const checkRule = (where: string, code: unknown): void => {
    if (rules !== undefined && typeof code === "string" && !rules.has(code)) fail(`${where} cites unknown rule ${code}`);
  };
  const names = new Set<string>();
  for (const c of data.cases as unknown[]) {
    if (!isRecord(c) || typeof c.name !== "string") return fail("case without name");
    if (names.has(c.name)) fail(`duplicate case name "${c.name}"`);
    names.add(c.name);
    const where = `case "${c.name}"`;
    if (typeof c.rule !== "string" && !(isStringArray(c.rule) && c.rule.length > 0)) fail(`${where} needs a rule (string or non-empty array of strings)`);
    for (const code of Array.isArray(c.rule) ? c.rule : [c.rule]) checkRule(where, code);
    if (typeof c.op !== "string") fail(`${where} needs op`);
    if (!("input" in c)) fail(`${where} needs input`);
    if (("expect" in c) === (c.error !== undefined)) fail(`${where} needs exactly one of expect and error`);
    if (c.error !== undefined) {
      const e = c.error;
      if (!isRecord(e) || typeof e.rule !== "string" || typeof e.code !== "string") fail(`${where} has an invalid error (rule and code strings expected)`);
      else {
        if (e.target !== undefined && typeof e.target !== "string") fail(`${where} has an invalid error.target (string expected)`);
        if (e.data !== undefined && !isRecord(e.data)) fail(`${where} has an invalid error.data (object expected)`);
        if (e.state !== undefined && !isRecord(e.state)) fail(`${where} has an invalid error.state (object expected)`);
        checkRule(`${where} error`, e.rule);
      }
    }
    if (c.fixtures !== undefined && !(isRecord(c.fixtures) && Object.values(c.fixtures).every(Array.isArray))) {
      fail(`${where} has invalid fixtures (object of arrays expected)`);
    }
    if (c.requires !== undefined && !isStringArray(c.requires)) fail(`${where} has invalid requires (array of strings expected)`);
    if (c.options !== undefined && !isRecord(c.options)) fail(`${where} has invalid options (object expected)`);
  }
}

/**
 * Loads every vector file under conformance/vectors/, sorted by path. `rules`, when given, is
 * passed to `validate`.
 */
export function loadVectorFiles(root: string = repoRoot, rules?: ReadonlySet<string>): LoadedVectorFile[] {
  const base = join(root, "conformance");
  return listJson(join(base, "vectors")).map((path) => {
    const file = relative(base, path).split("\\").join("/");
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    validate(file, value, rules);
    return { ...value, file };
  });
}

/** Why a case cannot run (operation or capability missing); undefined when runnable. */
export function skipReason(
  _file: VectorFile,
  testCase: Pick<VectorCase, "op" | "requires">,
  registry: Record<string, unknown>,
  available: Readonly<Record<string, boolean>> = capabilities,
): string | undefined {
  if (!Object.hasOwn(registry, testCase.op)) return `operation ${testCase.op} not registered`;
  const missing = (testCase.requires ?? []).filter((capability) => !available[capability]);
  return missing.length > 0 ? `requires ${missing.join(", ")}` : undefined;
}
