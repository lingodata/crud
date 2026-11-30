import { assert, harness } from "../../../test-support/harness.ts";
import { conformance } from "@crud-api/core";

const { test } = harness(import.meta.url);

test("core declares the CRUD Base spec", () => {
  assert.equal(conformance.spec, "crud-base");
  assert.equal(conformance.version, "0.2.0");
  assert.deepEqual(conformance.operations, ["get", "list", "create", "clone", "patchById", "patchByQuery", "replaceById", "replaceByQuery", "deleteById", "deleteByQuery"]);
  assert.deepEqual(conformance.extensions, []);
  assert.ok(Object.isFrozen(conformance));
});
