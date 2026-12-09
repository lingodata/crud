# 2026-12-09: exact numeric types in MongoDB filters

## Summary

S104 resolved without spec change: the refusal of a filter never depends on stored data; a Provider makes the translation exact by construction. `@unquery/mongodb` 0.3.0 (its D53) restricts every numeric, `like` and `regex` comparison to the operand's BSON types for the same value it compares, so one query returns what the model would match. `@crud-api/mongodb` 0.2.0 relies on it and drops the guard query of D208 (D224 to D226). Branch `feat/mongodb-exact-types`, worktree `~/repos/lingodata/.worktrees/crud-exact`, rebased on `main` (`960155e`, triage 3). Nothing was pushed or published.

Analogy: before, the Provider looked through the whole shelf for books in other languages before answering, and refused if any was there. Now the question itself says "only books in Portuguese", so the answer is right whatever the shelf holds, and nobody looks at the shelf first.

## Problem

MongoDB compares int32, int64, double and Decimal128 as one numeric family (`5` matches `5n` and a decimal `5.0`), and `$regex` also matches a stored BSON regular expression. UnQuery's NO_COERCION and PROVIDER_EXACT_OR_FAIL, and SEARCH_QUERY_UNQUERY here, require exact matches. D208 ran a guard query over the Collection (or a View's items) before each read and failed `UNSUPPORTED` when stored data mixed types. The author rejected it: no prior scan, no data-dependent refusal.

## Decisions

- D224 (supersedes D208): exactness by construction in `@unquery/mongodb`. A number operand matches only `int` and `double` (how D192 stores numbers), a `bigint` only `long`, a decimal only `decimal`, `like` and `regex` only strings. Each array on the path is entered with `$elemMatch`, so the type and the value hold for the same element (`{ f: { $eq: 5n, $type: "long" } }` alone matches `[5, 7n]`, checked); a value that is no array is read after `$not: { $type: "array" }`. Example, `{ "n": { "@eq": { "$bigint": "5" } } }`:
  `{ $or: [{ n: { $elemMatch: { $eq: 5n, $type: ["long"] } } }, { n: { $eq: 5n, $type: ["long"], $not: { $type: "array" } } }] }`.
  `ne` and `nin` are the complement of the exact `eq` and `in` (`ne 5` matches a stored `5n`). Array and object operands holding numbers (whole arrays, DBRefs with numeric ids, `{ $rel }` documents) keep the plain condition for the index and add an `$expr` with the types at each numeric position.
- Refused statically (filter only, `UNSUPPORTED`, `data.unqueryCode: "PROVIDER_EXACT_OR_FAIL"`):
  - an array or object operand holding numbers inside `elemMatch`, value form (`{ "tags": { "@elemMatch": { "@eq": [1, 2] } } }`, `{ "m": { "@elemMatch": { "@in": [[1], "x"] } } }`) or document form (`{ "items": { "@elemMatch": { "dims": [1, 2] } } }`, `{ "items": { "@elemMatch": { "ref": { "$rel": { "collection": "users", "id": 5 } } } } }`, `@all` with such values): `$expr` cannot appear inside `$elemMatch`, and MongoDB reads `$id` there as a literal;
  - a numeric, `like` or `regex` condition on a path of more than six segments (`{ "a.b.c.d.e.f.g": 1 }`): the exact form doubles per segment.
  D208's refusal of a numeric DBRef id inside an array operand at the top level is gone (now translated with the `$expr`).
- D225: guard machinery removed (`FilterGuard`, `TranslatedFilter.guards`, `guardQuery`, `guardError`, the guard pass of `executeFind`); D210's snapshot session now serves only the statistics pass and the page.
- D226: `@crud-api/mongodb` 0.2.0 on `@unquery/mongodb` `^0.3.0`.

## Trade-offs

- Index use stays: query operators for scalar operands (checked with `explain`: index scans for `eq`, ranges, `in`, `like`, dotted paths). An index orders the numeric types together, so a range over a Field that mixes them reads the keys of every numeric type before `$type` drops the others; each segment's `$or` is two index scans.
- The `$expr` of array and object operands runs on the documents the plain condition selects.
- Translated filters are larger (an `$or` per path segment).

## Tests

- `packages/mongodb/test/filter.test.ts`: the guard unit test became a test of the translator's typed forms and the static refusals; the mixed-Fields integration test of D208 now asserts that 24 filters (numbers, bigints, decimals, references, nested arrays, patterns, complements) equal the evaluator, and that a numeric array operand inside `elemMatch` is refused. The CORE list replaces `elemMatch` with `eq [1, 2]` (now refused) by a string array.
- `views.test.ts`: the View test now shows exact results over a View's items that mix a number and a long (`gt 4`, `gt 4n`, `ne 5`).
- `transaction.test.ts`: a filter inside a transaction stays exact over the transaction's own bigint write, and outside sees it only after commit.

## Verification

- `bun run verify` (link-local with the unquery worktree): build, typecheck, `test:node` 8589 tests (8510 pass, 79 skipped without a MongoDB URL), `test:bun` 8510 pass, `test:deno` 4305 passed, vectors and notebooks checks, notebooks on memory (1797 tests, 0 failures), coverage check.
- MongoDB 8.3 (Docker), `packages/mongodb` tests on Node: standalone 1243 tests (1222 pass, 21 skipped), replica set 1243 (1241 pass, 2 skipped, 0 failures); the conformance kit (its own report): standalone 970 passed, 0 failed, 130 skipped; replica set 979 passed, 0 failed, 121 skipped; the same on Bun (both deployments) and Deno (replica set, 1241 tests passed); the kit of `@crud-api/conformance` 0.11.0 has more cases than the 967 and 976 of 2026-12-08. `run-notebooks.ts --provider mongodb`: 1797 tests, 0 failures, on both deployments; with `--clock` (standalone): 1806 tests, 0 failures.
- `bun install --frozen-lockfile` cannot pass until `@unquery/mongodb` 0.3.0 is on npm: `bun.lock` has the workspace at 0.2.0 with `^0.3.0`, and still resolves 0.2.0. The coordinator fixes the lock after publication.

## Gaps and next steps

- Publish `@unquery/mongodb` 0.3.0, then `bun install` here to lock it, then publish `@crud-api/mongodb` 0.2.0.
- Local note: `link-local` links ECSON from the sibling checkout while the unquery worktree had ECSON from npm, giving two copies of `@ecson/core` (`values.test.ts` and kit schema cases fail with "no storage mapping for unknown-tag"); linking both to the same ECSON checkout fixed it. Not a code issue.
