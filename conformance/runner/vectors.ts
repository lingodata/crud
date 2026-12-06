import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { hostCapabilities, missingHostCapabilities } from "@crud-api/conformance";
import type { VectorCase, VectorFile } from "@crud-api/conformance";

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

// The pure types live in the kit; this module adds what reads the disk.
export type { VectorCase, VectorError, VectorFile } from "@crud-api/conformance";

export interface LoadedVectorFile extends VectorFile {
  /** Path relative to the conformance directory, with forward slashes. */
  file: string;
}

// Resolved from this module, so the runner works regardless of the current directory.
export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const conformanceDir = join(repoRoot, "conformance");
/** Only this directory is read; conformance/third-party/ is never loaded. */
export const vectorsDir = join(conformanceDir, "vectors");

/** Capabilities of the host (common format, section 5); the detection lives in the kit, shared with providers. */
export const capabilities: Readonly<Record<string, boolean>> = hostCapabilities;

export function rulesOf(testCase: Pick<VectorCase, "rule" | "error">): string[] {
  return Array.isArray(testCase.rule) ? testCase.rule : [testCase.rule];
}

/** Every rule code a case cites: `rule` plus `error.rule`, and the `error.rule` of the steps of a sequence (what coverage counts). */
export function citedRules(testCase: Pick<VectorCase, "rule" | "error"> & Partial<Pick<VectorCase, "op" | "input">>): string[] {
  const cited = new Set(rulesOf(testCase));
  if (testCase.error !== undefined && typeof testCase.error.rule === "string") cited.add(testCase.error.rule);
  if (testCase.op === "sequence" && Array.isArray(testCase.input)) {
    for (const step of testCase.input as unknown[]) {
      const rule = isRecord(step) && isRecord(step.error) ? step.error.rule : undefined;
      if (typeof rule === "string") cited.add(rule);
    }
  }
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

/** The ops of the steps of a `sequence` case (D176): the engine steps, then the Protocol steps (repository runner only). */
export const SEQUENCE_STEP_OPS: ReadonlySet<string> = new Set(["execute", "lookup", "settle", "clock", "http", "mcp"]);
/** The steps that compare an outcome: exactly one of `expect` and `error`, as the cases of the same op. */
const COMPARED_STEPS: ReadonlySet<string> = new Set(["execute", "lookup", "http", "mcp"]);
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
  const checkError = (where: string, e: unknown): void => {
    if (!isRecord(e) || typeof e.rule !== "string" || typeof e.code !== "string") fail(`${where} has an invalid error (rule and code strings expected)`);
    else {
      if (e.target !== undefined && typeof e.target !== "string") fail(`${where} has an invalid error.target (string expected)`);
      if (e.data !== undefined && !isRecord(e.data)) fail(`${where} has an invalid error.data (object expected)`);
      if (e.state !== undefined && !isRecord(e.state)) fail(`${where} has an invalid error.state (object expected)`);
      checkRule(`${where} error`, e.rule);
    }
  };
  // D176: `expect.accepted` of an `execute` case or step is the pending state the kit compares (`status`, and when
  // fixed `expiresAt` and `id`), never beside `result`, which the kit would silently skip for an accepted operation.
  const checkAccepted = (where: string, expect: unknown): void => {
    if (!isRecord(expect) || !("accepted" in expect)) return;
    const accepted = expect.accepted;
    if ("result" in expect) fail(`${where} has expect.accepted together with result`);
    if (!isRecord(accepted)) return fail(`${where}: expect.accepted must be an object { status, expiresAt?, id? }`);
    const unknown = Object.keys(accepted).filter((k) => !["status", "expiresAt", "id"].includes(k));
    if (unknown.length > 0) fail(`${where}: expect.accepted holds only status, expiresAt and id (not ${unknown.join(", ")})`);
    if (typeof accepted.status !== "string") fail(`${where}: expect.accepted.status must be a string`);
    if ((accepted.expiresAt !== undefined && typeof accepted.expiresAt !== "string") || (accepted.id !== undefined && typeof accepted.id !== "string")) {
      fail(`${where}: expect.accepted.expiresAt and id must be strings`);
    }
  };
  // D176: a sequence lists its steps in `input`; its `expect` holds only `state` (and `ordered`), its steps the rest.
  const checkSequence = (where: string, c: Record<string, unknown>): void => {
    if (!Array.isArray(c.input) || c.input.length === 0) return fail(`${where} needs input: a non-empty list of steps`);
    if (c.error !== undefined) fail(`${where}: a sequence has expect (state only); errors belong to its steps`);
    if (!isRecord(c.expect) || Object.keys(c.expect).some((k) => k !== "state" && k !== "ordered")) fail(`${where}: a sequence's expect is an object holding only state (and ordered)`);
    for (const [i, step] of (c.input as unknown[]).entries()) {
      const at = `${where} step ${i + 1}`;
      if (!isRecord(step) || typeof step.op !== "string" || !SEQUENCE_STEP_OPS.has(step.op)) {
        fail(`${at} needs op, one of ${[...SEQUENCE_STEP_OPS].join(", ")}`);
        continue;
      }
      const s = step as Record<string, unknown> & { op: string };
      const unknown = Object.keys(s).filter((k) => !["op", "input", "expect", "error"].includes(k));
      if (unknown.length > 0) fail(`${at} has unknown members ${unknown.join(", ")}`);
      if (COMPARED_STEPS.has(s.op)) {
        if (!("input" in s)) fail(`${at} needs input`);
        if (("expect" in s) === (s.error !== undefined)) fail(`${at} needs exactly one of expect and error`);
        if (s.error !== undefined) checkError(at, s.error);
      } else if (s.error !== undefined) fail(`${at}: a ${s.op} step has no error`);
      if (s.op === "execute") checkAccepted(at, s.expect);
      if (s.op === "lookup" && !(isRecord(s.input) && typeof s.input.id === "string")) fail(`${at}: a lookup step's input is { id, meta? }`);
      if (s.op === "lookup" && s.expect !== undefined && !(isRecord(s.expect) && isRecord(s.expect.state) && typeof s.expect.state.status === "string")) {
        fail(`${at}: a lookup step's expect is { state: { status, ... } }`);
      }
      if (s.op === "clock" && (typeof s.input !== "string" || Number.isNaN(Date.parse(s.input)) || "expect" in s)) fail(`${at}: a clock step has an ISO 8601 instant as input and no expect`);
      if (s.op === "settle" && ("input" in s || (s.expect !== undefined && !isRecord(s.expect)))) fail(`${at}: a settle step has no input, and expect is an object`);
    }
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
    if (c.error !== undefined) checkError(where, c.error);
    if (c.op === "sequence") checkSequence(where, c);
    if (c.op === "execute") checkAccepted(where, c.expect);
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
  const missing = missingHostCapabilities(testCase, available);
  return missing.length > 0 ? `requires ${missing.join(", ")}` : undefined;
}
