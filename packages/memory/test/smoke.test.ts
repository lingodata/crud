import { assert, harness } from "../../../test-support/harness.ts";
import { conformance } from "@crud-api/memory";

const { test } = harness(import.meta.url);

test("memory declares the CRUD Base spec for the in-memory provider", () => {
  assert.equal(conformance.spec, "crud-base");
  assert.equal(conformance.version, "0.2.0");
  assert.equal(conformance.provider, "@crud-api/memory");
  assert.ok(Object.isFrozen(conformance));
});
