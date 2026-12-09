# 2026-12-09: Provider guide

## Summary

A guide for building the next CRUD API providers (PostgreSQL first, then others such as Notion) from the repository alone: `docs/building-a-provider.md` distils the provider contract, the family principles, the step order of the MongoDB plan, the pitfalls MongoDB revealed, how to record decisions and spec issues, when to escalate, and the definition of done. `scripts/test-db.sh` starts a provider's Data source with Docker and public images (MongoDB standalone and single-node replica set today), and both MongoDB CI jobs now use it (D227). A project skill (`.claude/skills/crud-provider`) points agents to the guide. No package code changed; nothing published, nothing pushed.

Analogy: the MongoDB provider was the first trip through unmapped land; the guide is the map drawn on return, with the swamps marked, and `test-db.sh` is the same vehicle for every later trip, the one CI drives too.

## Changes

- `docs/building-a-provider.md`: what a provider is (`packages/core/src/provider.ts`), eight family principles, when a provider needs an UnQuery translator and how the two packages split the work (unquery D48, D50 to D53), fifteen steps in the order that worked, nine pitfall families from MongoDB, the test database script and how to add a provider to it (with a PostgreSQL sketch), decisions, spec issues and escalation, definition of done, checklist.
- `scripts/test-db.sh <provider> up|down|url [topology]`: idempotent `up` (reuse, restart, initiate once), readiness waits as CI had them, `<ENV_VAR>=<url>` on stdout for `$GITHUB_ENV`, fixed container names `crud-test-<provider>-<topology>`, host ports 27117 and 27118 for MongoDB, clear errors without Docker or its daemon. Shellcheck clean.
- `.github/workflows/mongodb.yml`: the standalone service container and the inline replica set script are replaced by `scripts/test-db.sh mongodb up <topology> >> "$GITHUB_ENV"`; same `mongo:8` image, readiness checks and timeouts; the script joins the path filter; the stale note about `@unquery/mongodb` not being on npm is gone (it is, since 52d2ada).
- `packages/mongodb/README.md`: the test section uses the script.
- `.claude/skills/crud-provider/SKILL.md`: when to use it, rules of engagement, step checklist.
- `README.md`: links the guide from the Reference implementation section. There is no CONTRIBUTING file.
- `docs/decisions.md`: D227.

## Decisions

- D227: one script starts the test Data source locally and in CI (amends D202's job setup).

## Tests

- `scripts/test-db.sh mongodb up` and `up replica-set` (MongoDB 8.3.17), then the whole `packages/mongodb` suite on Node and `bun run notebooks:mongodb` against each, in parallel:
  - standalone: 1243 tests, 1222 passed, 0 failed, 21 skipped (replica-set-only tests); notebooks 1797 tests, 0 failures, 46 skipped, 0 unexpected skips;
  - replica set: 1243 tests, 1241 passed, 0 failed, 2 skipped; notebooks 1797 tests, 0 failures, 0 unexpected skips.
- Idempotency: a second `up` reuses the running container; `up` after `docker stop` restarts it (the replica set is not initiated again and returns to PRIMARY); `down <topology>` removes one container, `down` all, a second `down` is a no-op; without `docker` on `PATH` the script exits 1 with an install hint.
- `bun install --frozen-lockfile && bun run verify` (without `CRUD_MONGODB_URL`): green; test:node 8589 tests (8510 passed, 79 skipped, 0 failed), test:bun 8510 passed of 8589, test:deno 4305 passed and 78 ignored; vectors, notebooks and coverage up to date; notebooks on memory 1797 tests, 0 failures.

## Learnings

- Running CI's start commands from a script, rather than copying them into a README, is what keeps local runs honest: the workflow is now the script's first user.
- Separate host ports per topology let a developer keep both MongoDB topologies up at once and run the two kits in parallel (about 25 seconds standalone, about 4 minutes replica set).
- The provider contract has no count primitive: the Matched Count is the `count` flag of `find`. The guide says so, since a list of primitives including `count` is easy to assume.

## Gaps and next steps

- The guide cannot yet answer, for PostgreSQL: where its UnQuery translator lives (unquery D48 keeps PostgreSQL out of the unquery repository; the last code is the tag `translators-0.1.2`), how ECSON types map onto columns versus JSONB (a schemaless Collection is likely one JSONB column, which loses native types such as `$date` and `bigint` beyond JSON numbers), how JSONB compares numbers and sorts mixed types against `SORTING_TYPES`, what the `dbType` vocabulary of an own schema is (SQL types) and whether own schema means real columns, and how a composite key maps to a primary key. Each needs a decision in the PostgreSQL plan, and some may need the author.
- `scripts/test-db.sh` has no PostgreSQL branch yet (the guide sketches one).
- `scripts/notebooks-server.ts` still chooses storage with a two-way ternary; the third provider turns it into a switch.
