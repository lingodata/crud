// Pure operations: patches (Base 4.4).
import { applyJsonPatch, applyMergePatch, assertKeyUnchanged } from "@crud-api/core";
import { assert } from "../../../test-support/harness.ts";
import type { OperationHandler } from "../registry.ts";
import { fromDescription, hostEquals } from "@crud-api/conformance";
import { inputOf, keySpecOf } from "./util.ts";

// Runs `apply` on a described document; the document is never modified, whether the patch applies or fails (RFC 6902
// section 5: a patch is atomic).
function onDocument(input: unknown, op: string, apply: (doc: Record<string, unknown>, patch: unknown) => unknown): unknown {
  const i = inputOf(input, op);
  const doc = fromDescription(i.doc) as Record<string, unknown>;
  const untouched = fromDescription(i.doc);
  try {
    return apply(doc, i.patch);
  } finally {
    assert.ok(hostEquals(doc, untouched), `${op} modified its input document`);
  }
}

/** `jsonPatch`: input `{ doc: <description>, patch: <JSON Patch document, plain JSON> }`; expect the described patched Resource. Error: `INVALID_PATCH`. */
const jsonPatchOp: OperationHandler = { run: (input) => onDocument(input, "jsonPatch", applyJsonPatch) };

/** `mergePatch`: input `{ doc: <description>, patch: <JSON Merge Patch, plain JSON> }`; expect the described patched Resource. Error: `INVALID_PATCH`. */
const mergePatchOp: OperationHandler = { run: (input) => onDocument(input, "mergePatch", applyMergePatch) };

/**
 * `assertKeyUnchanged`: input `{ before: <description>, after: <description>, key? }` (`key` as in `normalizeProjection`);
 * expect `true`. Error: `INVALID_PATCH` when the patch changed, removed or added a Field of the Resource ID.
 */
const assertKeyUnchangedOp: OperationHandler = {
  run(input) {
    const i = inputOf(input, "assertKeyUnchanged");
    assertKeyUnchanged(fromDescription(i.before) as Record<string, unknown>, fromDescription(i.after) as Record<string, unknown>, keySpecOf(i.key));
    return true;
  },
};

export const patchOps: Record<string, OperationHandler> = {
  jsonPatch: jsonPatchOp,
  mergePatch: mergePatchOp,
  assertKeyUnchanged: assertKeyUnchangedOp,
};
