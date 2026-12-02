// Pure operations: header codecs of the HTTP Protocol (HTTP section 4), spec `@crud-api/http`.
import { decodeSpecs, encodeWarnings, parseAccept, parsePrefer, representationWeights } from "@crud-api/http/headers";
import type { Warning } from "@crud-api/core";
import { parseList } from "structured-headers";
import type { OperationHandler } from "../registry.ts";
import { assert } from "../../../test-support/harness.ts";
import { isRecord, jsonOp } from "./util.ts";

function textOrNull(input: unknown, op: string): string | null {
  if (input !== null && typeof input !== "string") throw new Error(`${op}: input must be a text or null`);
  return input;
}

/**
 * `parseAccept`: input the `Accept` field value, or null (no field); expect (JSON) `{ ecson, json }`, the weights
 * `representationWeights` gives. The operation also checks that `parseAccept` agrees: `[]` without a field, else one
 * `Accepted` entry per Representation with the same weights.
 */
const parseAcceptOp: OperationHandler = jsonOp((input) => {
  const text = textOrNull(input, "parseAccept");
  const weights = representationWeights(text);
  const accepted = parseAccept(text);
  const expected = text === null || text.trim() === "" ? [] : [{ value: "ecson", q: weights.ecson }, { value: "json", q: weights.json }];
  assert.deepStrictEqual(accepted, expected, "parseAccept disagrees with representationWeights");
  return weights;
});

/** `parsePrefer`: input the `Prefer` field value, or null; expect (JSON) the object `parsePrefer` returns. */
const parsePreferOp: OperationHandler = jsonOp((input) => parsePrefer(textOrNull(input, "parsePrefer")));

/**
 * `encodeWarnings`: input a list of Warnings; expect (JSON) `{ items: [{ code, params: { "<name>": "<text>" } }] }`, the
 * field value parsed back as a Structured Field List, so serialization details (spacing, escapes) are not compared. The
 * operation fails when a member is not a String or a parameter value is not a String (HTTP_WARNING, HTTP_WARNING_DATA).
 */
const encodeWarningsOp: OperationHandler = jsonOp((input) => {
  if (!Array.isArray(input) || !input.every(isRecord)) throw new Error("encodeWarnings: input must be a list of Warnings");
  const text = encodeWarnings(input as Warning[]);
  const items = parseList(text).map((member, index) => {
    const [code, params] = member;
    if (typeof code !== "string") throw new Error(`encodeWarnings: member ${index} is not a String: ${text}`);
    const out: Record<string, string> = {};
    for (const [name, value] of params) {
      if (typeof value !== "string") throw new Error(`encodeWarnings: parameter ${name} of member ${index} is not a String: ${text}`);
      out[name] = value;
    }
    return { code, params: out };
  });
  return { items };
});

/**
 * `decodeSpecs`: input the `CRUD-Require` (or `CRUD-Specs`) field value; expect (JSON) `{ "<spec>": "<text>" }`. Error:
 * `INVALID_INPUT`, rule `HTTP_CRUD_REQUIRE`.
 */
const decodeSpecsOp: OperationHandler = jsonOp((input) => {
  if (typeof input !== "string") throw new Error("decodeSpecs: input must be a text");
  return decodeSpecs(input);
});

export const httpHeaderOps: Record<string, OperationHandler> = {
  parseAccept: parseAcceptOp,
  parsePrefer: parsePreferOp,
  encodeWarnings: encodeWarningsOp,
  decodeSpecs: decodeSpecsOp,
};
