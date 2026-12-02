// Comparison of actual outputs with the `expect` and `error` of a vector case (common vector format, CRUD additions:
// conformance README, sections 2, 4 and 5), moved from the repository runner. Mismatches throw `ConformanceMismatch`
// with the messages the runner printed, so that no `node:assert` is needed and any runtime can host the kit.
import { matches, matchesJson, toDescription } from "./describe.ts";
import type { DescriptionOptions } from "./describe.ts";
import type { VectorError } from "./vectors.ts";

/** The actual output of a case does not match what the case expects (a conformance failure, not a vector bug). */
export class ConformanceMismatch extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConformanceMismatch";
  }
}

/** Throws a `ConformanceMismatch` with `message` unless `condition` holds. */
export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ConformanceMismatch(message);
}

/** A host value in the description language, as JSON text, for failure messages. */
export const show = (value: unknown, options?: DescriptionOptions): string => JSON.stringify(toDescription(value, options));

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Pure operations: the actual output must match the described `expect` (matchers allowed). */
export function compareExpect(actual: unknown, expected: unknown, options?: DescriptionOptions): void {
  check(matches(actual, expected, options), `expected ${JSON.stringify(expected)}\n   got ${show(actual, options)}`);
}

// WARN_MEMBER_NAMES, written here rather than imported from the core, so that the kit checks what it does not implement.
const WARNING_MEMBER_NAME = /^[a-z][a-z0-9_-]*$/;

/**
 * The names of the members of `warnings` that a Server must never produce (WARN_MEMBER_NAMES): any name other than
 * `code` and `message` that is not lowercase ASCII letters, digits, `_` and `-`, starting with a letter. Entries that
 * are not objects are skipped (other checks report them).
 */
export function invalidWarningMembers(warnings: readonly unknown[]): string[] {
  const invalid: string[] = [];
  for (const warning of warnings) {
    if (!isRecord(warning)) continue;
    for (const name of Object.keys(warning)) if (name !== "code" && name !== "message" && !WARNING_MEMBER_NAME.test(name)) invalid.push(name);
  }
  return invalid;
}

/** Throws a `ConformanceMismatch` when a Warning of `warnings` has a member WARN_MEMBER_NAMES forbids. */
function checkWarningMembers(warnings: readonly unknown[], where: string): void {
  const invalid = invalidWarningMembers(warnings);
  check(invalid.length === 0, `${where}: member names WARN_MEMBER_NAMES forbids: ${JSON.stringify(invalid)}`);
}

/**
 * Whether the actual Warnings equal the expected ones as a multiset. An expected Warning is
 * `{ code, ...members }`: its listed members are compared (matchers allowed), the `message`
 * is never compared, unlisted members are ignored and a listed member must be present, also when its expected
 * value is a matcher.
 */
export function warningsMatch(actual: readonly unknown[], expected: readonly unknown[]): boolean {
  if (actual.length !== expected.length) return false;
  const fits = (a: unknown, e: unknown): boolean => {
    if (!isRecord(a) || !isRecord(e)) return false;
    return Object.keys(e).every((k) => k === "message" || (Object.hasOwn(a, k) && matchesJson(a[k], e[k])));
  };
  const used = new Array<boolean>(actual.length).fill(false);
  const assign = (i: number): boolean => {
    if (i === expected.length) return true;
    for (let j = 0; j < actual.length; j++) {
      if (used[j] || !fits(actual[j], expected[i])) continue;
      used[j] = true;
      if (assign(i + 1)) return true;
      used[j] = false;
    }
    return false;
  };
  return assign(0);
}

/**
 * `expect.meta` of an engine case: only the listed members are compared, except `warnings`:
 * omitted means no Warnings were reported, present must match with `warningsMatch`. Every reported Warning must also
 * follow WARN_MEMBER_NAMES, listed or not.
 */
export function compareMeta(actual: unknown, expected: unknown): void {
  check(isRecord(actual), `expected meta to be an object, got ${show(actual)}`);
  const want = isRecord(expected) ? expected : {};
  for (const key of Object.keys(want)) {
    if (key === "warnings") continue;
    check(matchesJson(actual[key], want[key]), `meta.${key}: expected ${JSON.stringify(want[key])}, got ${show(actual[key])}`);
  }
  const reported = Array.isArray(actual.warnings) ? (actual.warnings as unknown[]) : [];
  const listed = Array.isArray(want.warnings) ? (want.warnings as unknown[]) : [];
  checkWarningMembers(reported, "meta.warnings");
  check(warningsMatch(reported, listed), `meta.warnings: expected ${JSON.stringify(listed)}, got ${show(reported)}`);
}

/**
 * Failures: `error` must carry `code` and `rule` (a CrudError) equal to `expected.code` and
 * `expected.rule`; `target` is compared when listed; `data` is compared as a subset (`warnings`
 * as a multiset, like meta). Messages are never compared. `state` is the handler's business. Warnings in `data.warnings`
 * must follow WARN_MEMBER_NAMES, listed or not.
 */
export function compareError(error: unknown, expected: VectorError): void {
  check(typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string", `expected a CrudError (code and rule properties), got ${String(error)}`);
  const failure = error as { code: string; rule?: unknown; target?: unknown; data?: Record<string, unknown> };
  check(Object.is(failure.code, expected.code), `error code (rule ${String(failure.rule)}): ${String((error as Error).message)}`);
  check(Object.is(failure.rule, expected.rule), `error rule for code ${failure.code}: ${String((error as Error).message)}`);
  if (expected.target !== undefined) check(Object.is(failure.target, expected.target), "error target");
  if (Array.isArray(failure.data?.warnings)) checkWarningMembers(failure.data.warnings as unknown[], "error.data.warnings");
  if (expected.data !== undefined) {
    const data = failure.data ?? {};
    for (const [key, want] of Object.entries(expected.data)) {
      if (key === "warnings") {
        const reported = Array.isArray(data.warnings) ? (data.warnings as unknown[]) : [];
        check(Array.isArray(want) && warningsMatch(reported, want), `error.data.warnings: expected ${JSON.stringify(want)}, got ${show(reported)}`);
      } else check(matchesJson(data[key], want), `error.data.${key}: expected ${JSON.stringify(want)}, got ${show(data[key])}`);
    }
  }
}
