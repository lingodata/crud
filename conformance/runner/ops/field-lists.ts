// Pure operations: field lists, Projection Parameter (Base 3.3.1, 3.3.2).
import { applyProjection, normalizeProjection, parseFieldList } from "@crud-api/core";
import type { OperationHandler } from "../registry.ts";
import { fromDescription } from "@crud-api/conformance";
import { inputOf, jsonOp, keySpecOf } from "./util.ts";

const fieldsOf = (input: Record<string, unknown>): string | string[] => {
  const fields = input.fields;
  if (typeof fields === "string" || (Array.isArray(fields) && fields.every((f) => typeof f === "string"))) return fields as string | string[];
  throw new Error("fields must be text or a list of strings");
};

/** `parseFieldList`: input text or list of strings; expect (JSON) a list of `{ path, modifier }`. */
const parseFieldListOp: OperationHandler = jsonOp((input) => {
  if (typeof input !== "string" && !(Array.isArray(input) && input.every((i) => typeof i === "string"))) {
    throw new Error("parseFieldList: input must be text or a list of strings");
  }
  return parseFieldList(input as string | string[]).map((item) => ({ path: [...item.path], modifier: item.modifier }));
});

/** `normalizeProjection`: input `{ fields, key? }`; expect (JSON) `{ include: [path...] | null, exclude: [path...] }`. */
const normalizeProjectionOp: OperationHandler = jsonOp((input) => {
  const { key } = inputOf(input, "normalizeProjection");
  const projection = normalizeProjection(parseFieldList(fieldsOf(input as Record<string, unknown>)), keySpecOf(key));
  return { include: projection.include === null ? null : projection.include.map((p) => [...p]), exclude: projection.exclude.map((p) => [...p]) };
});

/** `applyProjection`: input `{ resource: <description>, fields, key? }`; expect the described projected Resource. */
const applyProjectionOp: OperationHandler = {
  run(input) {
    const i = inputOf(input, "applyProjection");
    const resource = fromDescription(i.resource) as Record<string, unknown>;
    const projection = normalizeProjection(parseFieldList(fieldsOf(i)), keySpecOf(i.key));
    return applyProjection(resource, projection);
  },
};

export const fieldListOps: Record<string, OperationHandler> = {
  parseFieldList: parseFieldListOp,
  normalizeProjection: normalizeProjectionOp,
  applyProjection: applyProjectionOp,
};
