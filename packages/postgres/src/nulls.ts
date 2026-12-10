// D231 (S105; author ruling Q1 (b)): how SQL NULL and the model's `null` and missing Fields meet in typed columns,
// which cannot tell `{ a: null }` from `{}`. The convention lives here only, so that another ruling changes this file
// (and its tests) rather than the writers, readers and filters that ask it.
//
// - Reads: every column of the table is a Field of every Resource read (subject to projection); SQL NULL reads as
//   `null`, in typed and `jsonb` columns alike (JSON `null` at the top of a `jsonb` reads as `null` too).
// - Writes: a `null` Field stores SQL NULL in any column, and so does a Field the Resource omits (a write lists every
//   writable column), so Merge Patch removal (a member deleted) stores NULL as well.
// - Inside values nothing changes: an array element `null` and a `null` inside a JSON tree stay `null`.
// - Filters: the translator sees a column as always present (`nullAs: "null"`), and a path without a column as
//   missing in every row.

/** D231: the `nullAs` of the translator's field mappings (unquery D55): a column always exists, NULL is `null`. */
export const NULL_AS = "null" as const;

/** D231: a Field without a column is missing in every row (the translator's `unmapped`). */
export const UNMAPPED = "missing" as const;

/** D231: what a SQL NULL reads as; `OMIT` would leave the Field out of the Resource instead. */
export const OMIT: unique symbol = Symbol("@crud-api/postgres omitted Field");

/** D231: the host value of a SQL NULL read from a column (`OMIT`: no Field). */
export function readNull(): unknown {
  return null;
}

/** D231: whether a top-level Field value is stored as SQL NULL (any column, typed or `jsonb`). */
export function storesNull(value: unknown): boolean {
  return value === null;
}

/** D231: whether a writable column the Resource leaves out is written as SQL NULL (true) or left to its default. */
export const OMITTED_STORES_NULL = true;
