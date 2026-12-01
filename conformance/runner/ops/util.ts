// Helpers shared by the pure operations (conformance README, "Operations").
import { parsePath } from "@unquery/core";
import type { Path } from "@crud-api/core";
import { assert } from "../../../test-support/harness.ts";
import { matchesJson } from "@crud-api/conformance";
import type { OperationHandler } from "../registry.ts";

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The input of a case as an object, or a readable failure of the case itself (a vector bug, not a core bug). */
export function inputOf(input: unknown, op: string): Record<string, unknown> {
  if (!isRecord(input)) throw new Error(`${op}: input must be an object`);
  return input;
}

// `key` of an operation input: one implementation, shared with the engine cases of the kit.
export { keySpecOf } from "@crud-api/conformance";

/** Field paths of an input list of path texts. */
export function pathsOf(texts: unknown): Path[] {
  if (!Array.isArray(texts) || !texts.every((p) => typeof p === "string")) throw new Error("key must be a list of field path texts");
  return texts.map((text: string): Path => parsePath(text).map(String));
}

/** Result compared as plain JSON: same members in any order, same items in order, matchers allowed. */
export function compareJson(actual: unknown, expected: unknown): void {
  assert.ok(matchesJson(actual, expected), `expected ${JSON.stringify(expected)}\n   got ${JSON.stringify(actual)}`);
}

/** A handler whose output is plain JSON (compared with `compareJson`). */
export function jsonOp(run: NonNullable<OperationHandler["run"]>): OperationHandler {
  return { run, compare: compareJson };
}
