---
name: crud-provider
description: Use when building, extending or reviewing a CRUD API provider (a package that stores Resources in a Data source such as PostgreSQL, MongoDB or Notion) or its UnQuery filter translator in this repository. Points to the provider guide, gives the step checklist and the rules of engagement.
---

# Building a CRUD API provider

Read [`docs/building-a-provider.md`](../../../docs/building-a-provider.md) first, in full. It holds the substance: the contract, the family principles, the pitfalls MongoDB revealed and the definition of done. This file is only the checklist and the rules.

## Rules of engagement

- Work in a git worktree on a new branch (`git worktree add ../.worktrees/<name> -b <type>/<name> main`), never on `main`. Rebase on `main` before reporting.
- Never push, publish to npm or tag. Commit on the branch and report; the coordinator integrates and releases.
- Everything written in the repository is in English: code, comments, docs, commit messages.
- Never interpret a spec question the guide does not answer. Record it as an `Snn` in `docs/spec-issues.md` with the most conservative reading, and stop and ask the coordinator when the answer changes behaviour Clients can see (what matches, what fails, what is returned). Decisions inside the spec's room go to `docs/decisions.md` as `Dnn`.
- Exact or `UNSUPPORTED`: never approximate, never refuse based on stored data.

## Checklist

1. Plan in `docs/superpowers/plans/<date>-<provider>-provider.md`, modelled on the MongoDB plan; pre-number its decisions.
2. Decide whether a UnQuery translator package is needed, and where it lives (ask the coordinator).
3. Scaffold `packages/<provider>` from `packages/memory`; add `scripts/test-db.sh` support for the Data source.
4. Native storage of every ECSON type (native, downgraded with a Warning, or `UNSUPPORTED`), and the Data source's limits.
5. Resource IDs, composite keys included.
6. Filters exact by construction (translator), checked against the UnQuery evaluator.
7. Sorting (exact or in-memory fallback or `UNSUPPORTED`), pagination, counts, projection.
8. Transactions and snapshot reads, detected at creation.
9. System storage through CRUD itself: `@schema`, `<collection>/@views`, `@operations`.
10. Extension hooks: Metadata, Relationships, Schema (own schema), Views (native format), Async.
11. Conformance kit with `SKIP_REASONS`: 0 failed, every skip justified.
12. HTTP notebooks with `--provider <provider>`: 0 failures.
13. Path-filtered CI workflow using `scripts/test-db.sh`.
14. README, decisions, spec issues, session changelog, `CHANGELOG.md` entry.
15. `bun install --frozen-lockfile && bun run verify` green on Node, Bun and Deno; report.
