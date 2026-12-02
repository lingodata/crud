// Pure operations: Sorting Parameter (Base 4.2.3).
import { compareResources, compareSortValues, parseFieldList, sortKeys } from "@crud-api/core";
import { assert } from "../../../test-support/harness.ts";
import type { OperationHandler } from "../registry.ts";
import { fromDescription } from "@crud-api/conformance";
import { inputOf, jsonOp, keySpecOf } from "./util.ts";

const sign = (n: number): number => (n < 0 ? -1 : n > 0 ? 1 : 0);

function sortItems(sort: unknown): ReturnType<typeof parseFieldList> | null {
  if (sort === null || sort === undefined) return null;
  if (typeof sort === "string" || (Array.isArray(sort) && sort.every((s) => typeof s === "string"))) return parseFieldList(sort as string | string[], { indexes: true }); // SORTING_ARRAY_PATH
  throw new Error("sort must be null, text or a list of strings");
}

/** `sortKeys`: input `{ sort: text | list | null, key? }`; expect (JSON) a list of `{ path, direction: "asc" | "desc" }`. */
const sortKeysOp: OperationHandler = jsonOp((input) => {
  const i = inputOf(input, "sortKeys");
  return sortKeys(sortItems(i.sort), keySpecOf(i.key)).map((k) => ({ path: [...k.path], direction: k.direction }));
});

/**
 * `sortCompare`: input `{ values: [<description>, ...] }`, a list in strictly ascending order for the total order of
 * sorted values (no two values are equal for sorting). The comparator must be antisymmetric on every pair; the operation
 * sorts a deterministically shuffled copy (reversed, then rotated by a third of the length) and returns it. Expect: the
 * described list in ascending order (the input itself, when the order is right).
 */
const sortCompareOp: OperationHandler = {
  run(input) {
    const values = inputOf(input, "sortCompare").values;
    if (!Array.isArray(values)) throw new Error("sortCompare: values must be a list");
    const list = values.map((d) => fromDescription(d));
    for (let a = 0; a < list.length; a++) {
      for (let b = 0; b < list.length; b++) {
        assert.equal(sign(compareSortValues(list[a], list[b])), sign(b === a ? 0 : a < b ? -1 : 1), `values[${a}] against values[${b}] (SORTING_TYPES, SORTING_SAME_TYPE)`);
      }
    }
    const reversed = [...list].reverse();
    const shift = Math.floor(reversed.length / 3);
    const shuffled = [...reversed.slice(shift), ...reversed.slice(0, shift)];
    return shuffled.sort(compareSortValues);
  },
};

/** `sortCompareValues`: input `{ a, b }` (descriptions); expect `-1`, `0` or `1`: the sign of the comparison of `a` with `b`. */
const sortCompareValuesOp: OperationHandler = {
  run(input) {
    const i = inputOf(input, "sortCompareValues");
    const forward = sign(compareSortValues(fromDescription(i.a), fromDescription(i.b)));
    const backward = sign(compareSortValues(fromDescription(i.b), fromDescription(i.a)));
    assert.equal(backward, forward === 0 ? 0 : -forward, "the comparison is not antisymmetric");
    return forward;
  },
};

/**
 * `sortResources`: input `{ resources: [<description>, ...], sort: text | list | null, key? }`; expect the described list
 * of Resources, sorted by the sort keys of `sortKeys` (stable, in the given order for equal keys).
 */
const sortResourcesOp: OperationHandler = {
  run(input) {
    const i = inputOf(input, "sortResources");
    if (!Array.isArray(i.resources)) throw new Error("sortResources: resources must be a list");
    const resources = i.resources.map((d) => fromDescription(d)) as Record<string, unknown>[];
    return resources.sort(compareResources(sortKeys(sortItems(i.sort), keySpecOf(i.key))));
  },
};

export const sortingOps: Record<string, OperationHandler> = {
  sortKeys: sortKeysOp,
  sortCompare: sortCompareOp,
  sortCompareValues: sortCompareValuesOp,
  sortResources: sortResourcesOp,
};
