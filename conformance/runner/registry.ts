import { assert } from "../../test-support/harness.ts";
import { matches, matchesJson, toDescription } from "./describe.ts";
import { ops } from "./ops/index.ts";
import type { VectorCase, VectorError, VectorFile } from "./vectors.ts";

/**
 * Runs the operation `testCase.op` for one case. It returns the actual output (compared by the
 * runner with `compareExpect`), or throws the failure (compared with `compareError`).
 * Engine handlers that seed `fixtures` also compare `error.state` themselves before rethrowing,
 * since only they can read the Collections after the failed case.
 */
export interface OperationHandler {
  run(input: unknown, options: Record<string, unknown> | undefined, testCase: VectorCase, file: VectorFile): unknown | Promise<unknown>;
  /**
   * Optional: how the output is compared with `testCase.expect` (default: `compareExpect`, the
   * described value). Engine and protocol handlers use it for `{ result, meta, state? }`.
   */
  compare?(actual: unknown, expected: unknown, testCase: VectorCase, file: VectorFile): void | Promise<void>;
}

/** Registered operations by `op` name; the files of `ops/` fill it. */
export const operations: Record<string, OperationHandler> = { ...ops };

const show = (value: unknown): string => JSON.stringify(toDescription(value));

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Pure operations: the actual output must match the described `expect` (matchers allowed). */
export function compareExpect(actual: unknown, expected: unknown): void {
  assert.ok(matches(actual, expected), `expected ${JSON.stringify(expected)}\n   got ${show(actual)}`);
}

/**
 * Whether the actual Warnings equal the expected ones as a multiset. An expected Warning is
 * `{ code, ...members }`: its listed members are compared (matchers allowed), the `message`
 * is never compared and unlisted members are ignored.
 */
export function warningsMatch(actual: readonly unknown[], expected: readonly unknown[]): boolean {
  if (actual.length !== expected.length) return false;
  const fits = (a: unknown, e: unknown): boolean => {
    if (!isRecord(a) || !isRecord(e)) return false;
    return Object.keys(e).every((k) => k === "message" || matchesJson(a[k], e[k]));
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
 * omitted means no Warnings were reported, present must match with `warningsMatch`.
 */
export function compareMeta(actual: unknown, expected: unknown): void {
  assert.ok(isRecord(actual), `expected meta to be an object, got ${show(actual)}`);
  const want = isRecord(expected) ? expected : {};
  for (const key of Object.keys(want)) {
    if (key === "warnings") continue;
    assert.ok(matchesJson(actual[key], want[key]), `meta.${key}: expected ${JSON.stringify(want[key])}, got ${show(actual[key])}`);
  }
  const reported = Array.isArray(actual.warnings) ? (actual.warnings as unknown[]) : [];
  const listed = Array.isArray(want.warnings) ? (want.warnings as unknown[]) : [];
  assert.ok(warningsMatch(reported, listed), `meta.warnings: expected ${JSON.stringify(listed)}, got ${show(reported)}`);
}

/**
 * Failures: `error` must carry `code` and `rule` (a CrudError) equal to `expected.code` and
 * `expected.rule`; `target` is compared when listed; `data` is compared as a subset (`warnings`
 * as a multiset, like meta). Messages are never compared. `state` is the handler's business.
 */
export function compareError(error: unknown, expected: VectorError): void {
  assert.ok(typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string", `expected a CrudError (code and rule properties), got ${String(error)}`);
  const failure = error as { code: string; rule?: unknown; target?: unknown; data?: Record<string, unknown> };
  assert.equal(failure.code, expected.code, `error code (rule ${String(failure.rule)}): ${String((error as Error).message)}`);
  assert.equal(failure.rule, expected.rule, `error rule for code ${failure.code}: ${String((error as Error).message)}`);
  if (expected.target !== undefined) assert.equal(failure.target, expected.target, "error target");
  if (expected.data !== undefined) {
    const data = failure.data ?? {};
    for (const [key, want] of Object.entries(expected.data)) {
      if (key === "warnings") {
        const reported = Array.isArray(data.warnings) ? (data.warnings as unknown[]) : [];
        assert.ok(Array.isArray(want) && warningsMatch(reported, want), `error.data.warnings: expected ${JSON.stringify(want)}, got ${show(reported)}`);
      } else assert.ok(matchesJson(data[key], want), `error.data.${key}: expected ${JSON.stringify(want)}, got ${show(data[key])}`);
    }
  }
}
