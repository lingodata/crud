// The Relationships extension (specs/relationships, design 7.2): `$rel` references stored as references, optional
// integrity checks, and the Expand Parameter on `get` and `list`.
import type { Extension } from "@crud-api/core";
import { expand, parseExpand } from "./expand.ts";
import { beforeWrite, withoutData } from "./write.ts";

export interface RelationshipsOptions {
  /**
   * REL_VALIDATE: the internal references a write introduces must refer to existing Resources, else the write fails with
   * INVALID_INPUT (INVALID_PATCH from a patch). Default false.
   */
  validate?: boolean;
  /**
   * REL_EXPAND_NESTED: how many relationships an Expand path may cross, the first one included; a deeper one is not
   * expanded and is reported as EXPAND_DEPTH_LIMITED. An integer from 1 (1: no nested expansion). Default 3.
   */
  maxDepth?: number;
  /**
   * REL_EXPAND_LIMIT: how many Resources expansion may place in one Result, every level counted, the first one
   * included; a level that would go beyond is not expanded and is reported as EXPAND_DEPTH_LIMITED (D137, D325). An
   * integer from 0. Default 10000.
   */
  maxExpanded?: number;
  /**
   * REL_EXPAND_LIMIT: how many bytes (UTF-8 of the ECSON text) the Resources expansion places in one Result may take,
   * each occurrence counted; a level that would go beyond is not expanded and is reported as EXPAND_DEPTH_LIMITED
   * (D325). An integer from 0. Default 16 MiB.
   */
  maxExpandedBytes?: number;
}

/** The specification version this package implements. */
export const RELATIONSHIPS_VERSION = "0.3.0";

/** The default depth of nested expansion (D130). */
export const DEFAULT_MAX_DEPTH = 3;

/** The default number of Resources expansion may place in one Result (D137, D325). */
export const DEFAULT_MAX_EXPANDED = 10_000;

/** The default size, in bytes, of the Resources expansion may place in one Result (D325): 16 MiB. */
export const DEFAULT_MAX_EXPANDED_BYTES = 16 * 1024 * 1024;

/**
 * The Relationships extension: pass it to `createCrudServer({ extensions: [relationships()] })`, before `metadata()`
 * when both are enabled, so the content hash covers the references as stored, without `data`.
 */
export function relationships(options: RelationshipsOptions = {}): Extension {
  const validate = options.validate ?? false;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  if (typeof validate !== "boolean") throw new TypeError("relationships: validate must be a boolean");
  const maxExpanded = options.maxExpanded ?? DEFAULT_MAX_EXPANDED;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1) throw new TypeError("relationships: maxDepth must be an integer from 1");
  if (!Number.isSafeInteger(maxExpanded) || maxExpanded < 0) throw new TypeError("relationships: maxExpanded must be an integer from 0");
  const maxExpandedBytes = options.maxExpandedBytes ?? DEFAULT_MAX_EXPANDED_BYTES;
  if (!Number.isSafeInteger(maxExpandedBytes) || maxExpandedBytes < 0) throw new TypeError("relationships: maxExpandedBytes must be an integer from 0");
  return {
    name: "relationships",
    spec: "relationships",
    versions: [RELATIONSHIPS_VERSION],
    before: ["metadata"], // the hash of META_DOC_HASH covers references without `data` (D137)
    warningCodes: ["REFERENCE_NOT_FOUND", "EXPAND_IGNORED", "EXPAND_DEPTH_LIMITED"],
    parameters: [{ name: "expand", operations: ["get", "list"], check: (value) => void parseExpand(value) }], // REL_EXPAND
    beforeWrite: (input, ctx) => beforeWrite(input, ctx, validate),
    afterRead: (input, ctx) => {
      // REL_FIELD: references are returned as references; one stored with `data` (seeded or older data) loses it (D137).
      const resources = input.resources.map(withoutData);
      return input.params.expand === undefined ? resources : expand(resources, parseExpand(input.params.expand), ctx, maxDepth, input.projection, maxExpanded, maxExpandedBytes);
    },
  };
}
