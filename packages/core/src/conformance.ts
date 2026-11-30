import { OPERATIONS } from "./types.ts";

/** Conformance declaration of the CRUD Base spec: the ten Base operations, no extension yet. */
export const conformance = Object.freeze({
  spec: "crud-base",
  version: "0.2.0",
  operations: Object.freeze([...OPERATIONS] as readonly string[]),
  extensions: Object.freeze([] as readonly string[]),
});
