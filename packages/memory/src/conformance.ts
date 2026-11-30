import { OPERATIONS } from "@crud-api/core";

/** Conformance declaration of the in-memory provider: the ten Base operations, no extension. */
export const conformance = Object.freeze({
  spec: "crud-base",
  version: "0.2.0",
  provider: "@crud-api/memory",
  operations: Object.freeze([...OPERATIONS] as readonly string[]),
  extensions: Object.freeze([] as readonly string[]),
});
