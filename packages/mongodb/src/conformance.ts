import { OPERATIONS } from "@crud-api/core";

/** Conformance declaration of the MongoDB provider: the ten Base operations, no extension. */
export const conformance = Object.freeze({
  spec: "crud-base",
  version: "0.2.0",
  provider: "@crud-api/mongodb",
  operations: Object.freeze([...OPERATIONS] as readonly string[]),
  extensions: Object.freeze([] as readonly string[]),
});
