// Helpers shared by the pure operations (conformance README, "Operations").
import { parsePath } from "@unquery/core";
import type { KeySpec, Path } from "@crud-api/core";
import { assert } from "../../../test-support/harness.ts";
import { matchesJson } from "../describe.ts";
import type { OperationHandler } from "../registry.ts";

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The input of a case as an object, or a readable failure of the case itself (a vector bug, not a core bug). */
export function inputOf(input: unknown, op: string): Record<string, unknown> {
  if (!isRecord(input)) throw new Error(`${op}: input must be an object`);
  return input;
}

/**
 * `key` of an operation input: `"_id"` (or missing) is the `_id` key, a list of field path texts (UnQuery
 * PATH_DOT_NOTATION, such as `"store"` or `"_id.store"`) is a composite key, in key order.
 */
export function keySpecOf(key: unknown): KeySpec {
  if (key === undefined || key === "_id") return { kind: "id" };
  if (!Array.isArray(key) || key.length === 0 || !key.every((p) => typeof p === "string")) {
    throw new Error('key must be "_id" or a non-empty list of field path texts');
  }
  return { kind: "composite", paths: key.map((text: string): Path => parsePath(text).map(String)) };
}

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
export function jsonOp(run: OperationHandler["run"]): OperationHandler {
  return { run, compare: compareJson };
}
