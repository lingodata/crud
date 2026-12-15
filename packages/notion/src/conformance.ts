import { OPERATIONS } from "@crud-api/core";

/** Conformance declaration of the Notion provider: the ten Base operations, no extension. */
export const conformance = Object.freeze({
  spec: "crud-base",
  version: "0.3.0",
  provider: "@crud-api/notion",
  operations: Object.freeze([...OPERATIONS] as readonly string[]),
  extensions: Object.freeze([] as readonly string[]),
});
