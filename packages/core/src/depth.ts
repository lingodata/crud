// Nesting depth of values (D108): the iterative check the engine runs on every Resource it writes, and the adapters
// on the bodies and arguments they read, so that hostile nesting can neither overflow the stack nor store a Resource
// the Server could not answer back.
import type { Codec } from "@ecson/core";
import { CrudError } from "./errors.ts";

/**
 * The deepest nesting of arrays and objects an ECSON codec reads and writes: the documented default `DEPTH_LIMIT` of
 * ECSON (`maxDepth`, 1000). A `Codec` does not expose its own limit, so the engine and the adapters use this one.
 */
export const DEPTH_LIMIT = 1000;

/** The deepest Resource a write may store: one level is left for the list a `list` answers (D108). */
export const RESOURCE_MAX_DEPTH = DEPTH_LIMIT - 1;

type Scan = "exceeds" | "plain" | "typed";

/** True when a value is written by ECSON as itself: JSON scalars other than negative zero. */
function plainScalar(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  return typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0);
}

/**
 * One iterative walk: "exceeds" when arrays and objects nest deeper than `max`; otherwise "plain" when every value is
 * a JSON scalar, an array or a plain object (its ECSON tree has the same depth), "typed" when some value has an ECSON
 * form of its own (bigint, Date, Map, a class, negative zero, ...), whose tree may be deeper than the host value.
 */
function scan(tree: unknown, max: number): Scan {
  let plain = true;
  const stack: [unknown, number][] = [[tree, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop() as [unknown, number];
    if (node === null || typeof node !== "object") {
      if (plain && !plainScalar(node)) plain = false;
      continue;
    }
    if (depth + 1 > max) return "exceeds";
    if (plain && !Array.isArray(node)) {
      const proto: unknown = Object.getPrototypeOf(node);
      if (proto !== Object.prototype && proto !== null) plain = false;
    }
    for (const item of Object.values(node)) stack.push([item, depth + 1]);
  }
  return plain ? "plain" : "typed";
}

/**
 * True when `tree` nests arrays and objects deeper than `max` (`[]` and `{}` are depth 1, scalars 0). Iterative, so
 * hostile nesting cannot overflow the stack.
 */
export function exceedsDepth(tree: unknown, max: number): boolean {
  return scan(tree, max) === "exceeds";
}

const tooDeep = (): CrudError =>
  new CrudError("INVALID_INPUT", `the Resource nests deeper than the Server can represent in a list (${RESOURCE_MAX_DEPTH} levels)`, {
    rule: "REPR_DEPTH_LIMIT",
    data: { ecsonCode: "DEPTH_LIMIT" },
  });

/**
 * D108: fails with INVALID_INPUT (rule REPR_DEPTH_LIMIT, `ecsonCode: "DEPTH_LIMIT"`) when `resource` could not be encoded
 * by `codec` inside a list. A plain tree is measured by the iterative walk alone; a tree holding typed values is
 * then encoded inside a list, since their ECSON form may nest deeper than the host value (the walk already bounds
 * that recursion).
 */
export function assertWritableDepth(resource: unknown, codec: Codec): void {
  const result = scan(resource, RESOURCE_MAX_DEPTH);
  if (result === "exceeds") throw tooDeep();
  if (result === "plain") return;
  try {
    codec.encode([resource]);
  } catch (error) {
    if (error instanceof RangeError || (error instanceof Error && (error as { code?: unknown }).code === "DEPTH_LIMIT")) throw tooDeep();
    // Other encoding failures are not about depth: the write goes on as before.
  }
}
