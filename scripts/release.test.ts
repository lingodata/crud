import { assert, harness } from "../test-support/harness.ts";
import { deniedVersion } from "./release.ts";

const { describe, test } = harness(import.meta.url);

describe("release deny list", () => {
  test("@crud-api/core refuses 1.0.0 up to 1.5.0", () => {
    for (const version of ["1.0.0", "1.1.0", "1.2.3", "1.3.0", "1.5.0"]) {
      const reason = deniedVersion("@crud-api/core", version);
      assert.ok(reason !== undefined, `${version} must be denied`);
      assert.match(reason, /npm never allows/);
    }
  });

  test("@crud-api/core allows versions outside that range", () => {
    for (const version of ["0.1.0", "0.9.9", "1.5.1", "1.6.0", "2.0.0"]) {
      assert.equal(deniedVersion("@crud-api/core", version), undefined, version);
    }
  });

  test("@crud-api/mongodb refuses exactly 1.0.0", () => {
    assert.ok(deniedVersion("@crud-api/mongodb", "1.0.0") !== undefined);
    assert.equal(deniedVersion("@crud-api/mongodb", "1.0.1"), undefined);
    assert.equal(deniedVersion("@crud-api/mongodb", "1.1.0"), undefined);
    assert.equal(deniedVersion("@crud-api/mongodb", "0.1.0"), undefined);
  });

  test("other packages are unaffected", () => {
    assert.equal(deniedVersion("@crud-api/memory", "1.0.0"), undefined);
    assert.equal(deniedVersion("@crud-api/http", "1.3.0"), undefined);
    assert.equal(deniedVersion("@unquery/core", "1.0.0"), undefined);
  });
});
