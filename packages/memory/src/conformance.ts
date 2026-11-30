/** Conformance declaration of the in-memory provider (later tasks fill the supported operations and extensions). */
export const conformance = Object.freeze({
  spec: "crud-base",
  version: "0.2.0",
  provider: "@crud-api/memory",
  operations: Object.freeze([] as readonly string[]),
  extensions: Object.freeze([] as readonly string[]),
});
