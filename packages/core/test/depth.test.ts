// The iterative nesting check shared by the core and the adapters (D108).
import { assert, harness } from "../../../test-support/harness.ts";
import { DEPTH_LIMIT, exceedsDepth, RESOURCE_MAX_DEPTH } from "../src/depth.ts";

const { describe, test } = harness(import.meta.url);

/** Arrays nested `depth` levels deep, built without recursion: `[]` is 1, `[[]]` is 2. */
export function deepArray(depth: number): unknown {
  let node: unknown[] = [];
  for (let i = 1; i < depth; i++) node = [node];
  return node;
}

describe("exceedsDepth", () => {
  test("counts arrays and objects; scalars are depth 0", () => {
    assert.equal(exceedsDepth(1, 0), false);
    assert.equal(exceedsDepth(null, 0), false);
    assert.equal(exceedsDepth({}, 0), true);
    assert.equal(exceedsDepth({}, 1), false);
    assert.equal(exceedsDepth({ a: [{ b: 1 }] }, 3), false);
    assert.equal(exceedsDepth({ a: [{ b: 1 }] }, 2), true);
    assert.equal(exceedsDepth(deepArray(10), 10), false);
    assert.equal(exceedsDepth(deepArray(11), 10), true);
  });
  test("iterative: 200,000 levels do not overflow the stack", () => {
    assert.equal(exceedsDepth(deepArray(200_000), DEPTH_LIMIT), true);
    assert.equal(exceedsDepth(deepArray(200_000), 300_000), false);
  });
  test("the Resource bound leaves one level for the list a Server answers", () => {
    assert.equal(DEPTH_LIMIT, 1000);
    assert.equal(RESOURCE_MAX_DEPTH, DEPTH_LIMIT - 1);
  });
});
