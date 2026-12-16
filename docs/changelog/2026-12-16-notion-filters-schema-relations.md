# 2026-12-16: Notion filters, own schema and relations

## Summary

After the rebase on the collation work (`main`, 2026-12-15), the Notion provider runs filters in Notion, derives its own schema, accepts schema writes that change nothing in Notion, and maps relation properties to `$rel` Fields. Every query still runs in Notion exactly as asked or fails `UNSUPPORTED`; nothing is evaluated in memory. Not published: the coordinator integrates and publishes.

## Code changes

- **Filters (D302, D304).** `packages/notion/src/filter.ts` translates the UnQuery filter of a `find` into a Notion filter in `prepare`, from the request and the catalog snapshot, or throws `UNSUPPORTED`: checkbox, select and status decided option by option under the condition's collation; multi_select by `contains`; number by `equals` and the four orders; date only null and not null; `_id` `eq` on a `unique_id` column; Notion's two levels and 100 filters per compound. The translator lives in the provider, not in `@unquery/notion` (Task U1 dropped); the unquery repository is unchanged. `operators` defaults to the core set.
- **Collation `notion` (D303).** Text compares under `notion` (case and trailing spaces ignored) or fails; the derived schema declares it at the root and `exact` on `_id` and the option types.
- **Own schema without transactions (D305).** `@crud-api/core` 0.13.0: optional `ProviderSchemaHooks.sourceUnchanged`; `@crud-api/schema` 0.5.0: an own-schema write without a shared transaction is accepted when the Data source already is what it describes. Notion's `src/schema.ts` derives the schema from the catalog and compares it with the live catalog; properties change in Notion.
- **Relations (D306).** `src/relations.ts`: a relation to a Collection of the provider is a `$rel` Field (one reference or `null` when Notion limits it to one page, a list otherwise); page IDs and Resource IDs translated in `execute`; references to missing Resources fail `INVALID_INPUT`.
- **Test tooling (D307).** The kit's `emptyIsPresent` skip (S115); `provision` types `$rel` Fields as relations; the notebooks' Server provisions the database of a data Collection from the first POST into it (`beforeRequest` hook of the storage).
- **Docs.** README (options, values, empty values, filters, own schema, relationships, limitations, conformance), guide sections 3, 4.10, 4.12 and 5.12, plan (Tasks U1, 11 and 14b), decisions D302 to D307 (D282, D287, D290, D292 and D297 superseded in part), S115 ruled by the author (a missing Field reads as the type's empty value, a declared deviation).

## Versions

`@crud-api/core` 0.13.0, `@crud-api/schema` 0.5.0, `@crud-api/notion` 0.1.0 (unpublished). None published.

## Tests

Offline: the Notion suite against the fake, with new `filter`, `schema`, `relations` and `notebooks-provider` tests; `bun run verify` without Notion credentials, 2026-12-16: exit 0; Node 8767 passed, 0 failed, 170 skipped; Bun 8767 passed, 0 failed; Deno 4509 passed, 0 failed, 168 ignored; memory notebooks 1797 tests, 0 failures, with assigned IDs 1793 tests, 0 failures; coverage up to date.

Live, 2026-12-16, notebooks one at a time with provisioned databases: relationships 22 cases, all skipped (URL reference and reference to a missing Resource in the shared fixture, D306); schema 6 of 7 skipped (a schema write cannot create a data source, D305); metadata 34 cases, 13 passed, 18 failed only on `_meta.events` (fixture times in the past against Notion's own times, D288, S113), 3 skipped. Listed by case with their reasons in `EXPECTED_OUTCOMES.notion`.

## Pending

1. Notebooks views, async and base with provisioning, one at a time; until then their cases keep the list of 2026-12-15 (`NOTION_UNMEASURED_CASES`).
2. The kit again, smoke and `NOTION_KIT=full`, after D302 to D307; then the README's Conformance table.
