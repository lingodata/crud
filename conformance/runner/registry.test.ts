import { assert, harness } from "../../test-support/harness.ts";
import { operations } from "./registry.ts";

const { describe, test } = harness(import.meta.url);

describe("registry", () => {
  test("operations is a plain table of handlers", () => {
    for (const handler of Object.values(operations)) assert.equal(typeof (handler.run ?? handler.runCase), "function");
  });
});
