---
name: crud-provider
description: Use when building, extending or reviewing a CRUD API provider (a package that stores Resources in a Data source such as PostgreSQL, MongoDB or Notion) or its UnQuery filter translator in this repository. Points to the provider guide, gives the step checklist and the rules of engagement.
---

# Building a CRUD API provider

Read [`docs/building-a-provider.md`](../../../docs/building-a-provider.md) first, in full. It holds the substance: the contract, the family principles, the pitfalls MongoDB and PostgreSQL revealed (schemaless and typed Data sources) and the definition of done. This file is only the checklist and the rules.

## Rules of engagement

- Work in a git worktree on a new branch (`git worktree add ../.worktrees/<name> -b <type>/<name> main`), never on `main`. Rebase on `main` before reporting.
- Never push, publish to npm or tag. Commit on the branch and report; the coordinator integrates and releases.
- Everything written in the repository is in English: code, comments, docs, commit messages.
- Never interpret a spec question the guide does not answer. Record it as an `Snn` in `docs/spec-issues.md` with the most conservative reading, and stop and ask the coordinator when the answer changes behaviour Clients can see (what matches, what fails, what is returned). Decisions inside the spec's room go to `docs/decisions.md` as `Dnn`.
- Exact or `UNSUPPORTED`: never approximate, never refuse based on stored content (limits on volume, such as an in-memory sort bound or a statement timeout, are allowed).
- A translator in another repository keeps that repository's `Dnn`/`Snn` numbering; one plan, in the provider repository, lists both sets.
- Before a package's first npm publication, ask the coordinator whether burned versions exist: `npm view` returns 404 both for a name never published and for one fully unpublished.

## Checklist

1. Plan in `docs/superpowers/plans/<date>-<provider>-provider.md`, modelled on the MongoDB or PostgreSQL plan; pre-number its decisions (each repository in its own numbering); list the open questions for the author.
2. Decide whether a UnQuery translator package is needed, and where it lives (ask the coordinator); link it locally until published, then fix `bun.lock`.
3. Scaffold `packages/<provider>` from `packages/memory` (driver as peer and devDependency of the package, never the root); add `scripts/test-db.sh` support for the Data source.
4. Native storage of every ECSON type (native, downgraded with a Warning, or `UNSUPPORTED`), the Data source's limits, its silent coercions, and exact decoding (raw text by type, never the driver's default parsers).
5. Typed store: catalog snapshot loaded in `collection()` and cached, `prepare` reading only it; drift checked in `execute` under the container lock (fingerprint, or what the locked container returns inside a snapshot).
6. Typed store: null versus missing ruled by the author, isolated in one module, consequences recorded as `Snn`.
7. Resource IDs, composite keys included; no ID twins; no key types with loose equality.
8. Filters exact by construction (translator), checked against the UnQuery evaluator.
9. Sorting (exact or in-memory fallback or `UNSUPPORTED`), pagination, counts, projection. Text collations (guide section 4.7.1): `acceptsCollation` only for what the Data source honours exactly, `find.collation` given to the translator, `SortKey.collation` in the native sort, the own schema's `collation` written and derived.
10. Transactions and snapshot reads, detected at creation.
11. System storage through CRUD itself: `@schema`, `<collection>/@views`, `@operations` (typed store: fixed containers following each extension's shape).
12. Extension hooks: Metadata (typed store: managed `_meta` storage), Relationships, Schema (own schema), Views (native format: real parser, bound parameters only, allow-lists, read-only, timeout), Async.
13. Setup of existing Data sources (guide 4.16): an error naming everything a feature needs and is missing, an idempotent setup function and CLI that add it, an opt-in `autoSetup`, Collections the provider creates set up automatically.
14. Conformance kit with `SKIP_REASONS`: 0 failed, every skip justified (typed store: provisioning through `createProvider(config, testCase)` and `caseResources`, content reasons, `absentReadsAsNull` if reads carry every column).
15. HTTP notebooks with `--provider <provider>`: 0 failures (typed store: generated DDL fixture, fixed Collection prefix, `absentReadsAsNull` variable, `EXPECTED_OUTCOMES` with reasons).
16. Path-filtered CI workflow using `scripts/test-db.sh`.
17. README (required sections: where `_meta` lives, and the Data source permissions each feature needs, with the exact commands an administrator runs), decisions, spec issues, session changelog, `CHANGELOG.md` entry.
18. `bun install --frozen-lockfile && bun run verify` green on Node, Bun and Deno; report.
