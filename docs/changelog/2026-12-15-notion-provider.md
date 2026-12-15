# 2026-12-15: `@crud-api/notion` 0.1.0, the Notion provider

## Summary

The first provider over a cloud-only Data source: `@crud-api/notion` maps Collections onto Notion data sources, Resources onto pages and Fields onto typed properties, through the public API (`Notion-Version: 2026-12-01`) with a `fetch` client of its own. It follows the author's rulings of 2026-12-14: Resource IDs are always Notion's; queries run natively as asked or fail `UNSUPPORTED`, never in memory; `_meta` lives in properties the provider names, with an error, a setup function, a CLI and an `autoSetup` option instead of silent changes to a user's database; the package in the monorepo; `""` round-trips on text; text filters wait for the `collation` keyword of the Schema extension (branch `spec/collation`), so every filter is `UNSUPPORTED` in 0.1.0. Not published: the coordinator integrates and publishes.

## Code changes

- **Probes (Task 0).** `packages/notion/probes`: eighteen observations of real Notion (text matching, sort order of empties, dropped seconds, option matching, the 10,000 cap, ...) committed in `results/latest.json`, `--check` fails when Notion changed. The decisions cite them as P1 to P18.
- **Client (D279, D280).** Even pacing below `requestsPerSecond`, retries of 429 and 529 after `Retry-After` with backoff, `INTERNAL` after `maxRetries`, request and retry counters.
- **Catalog and values (D281 to D285, D298).** The data source's properties reloaded at the start of every operation; one model type per property type, every other value `UNSUPPORTED` in `prepare`; text split into 2000-character objects; `$date` at minute precision and `$plaindate`; empty values read as the type's empty value or `null`; the title property named `_id` reserved and left empty.
- **IDs, writes and reads (D284, D286, D287).** `unique_id` or page IDs; insert, replace (unchanged Resources send nothing), remove to the trash; native sorts only where Notion's order is the spec's (number descending, checkbox, the native times), the ID column as tie-breaker; offset and cursor pages, Matched Count, the 10,000 cap as `UNSUPPORTED`.
- **`_meta` and setup (D288, D296).** `_meta.<member>` properties plus Notion's own times and users; `missingColumns`, `setupNotionCollection`, the CLI `crud-api-notion setup`, `autoSetup`; created databases get the columns.
- **System Collections (D289).** `@schema`, `@operations`, `<slug>/@views` as databases whose pages hold the document's JSON in a code block.
- **Testing (D293, D294).** A fake Notion that passes the probe suite; a live smoke test; the conformance kit with `SKIP_REASONS` and `PROVISION_REASONS`, smoke subset by default, `NOTION_KIT=full` for every case; the HTTP notebooks through `--provider notion` with `EXPECTED_OUTCOMES.notion`; `.github/workflows/notion.yml` (offline on push, live on dispatch and weekly).
- **Docs.** README with where `_meta` lives, the columns and permissions each feature needs, the setup command, empty values, native-or-`UNSUPPORTED`, the kit's skip table and limitations; guide section 5.12 (cloud-only Data sources) and two checklist items.

## Versions

`@crud-api/notion` 0.1.0, not published (first publication is the coordinator's; burned versions to be checked, D295). No other package changes.

## Decisions

D279 to D298 (`docs/decisions.md`, section `@crud-api/notion (2026-12-15)`); spec issues S113 (Metadata events from native times), S114 (throttled or unavailable Data source), S115 (text Fields that cannot be missing), S116 (edits made outside the API and `_meta`).

Open questions for the author, ranked (plan, "Open questions"): 1. the kit and notebooks with IDs Notion assigns (nearly every case skips as `clientIds`); 2. a Resource written without a text Field reads back `""` (refuse instead?); 3. edits made in Notion and `_meta.version`/`_meta.hash`; 4. ascending sorts on nullable properties.

Pending after the collation ruling: text filters (`@unquery/notion` 0.2.0, Task U1) and `collation: "notion"` (D297). Pending in a later release: `applySchema` (Task 11), Relationships (D292).

## Tests

Offline (fake Notion): `node --conditions=@crud-api/source --test packages/notion/test/*.test.ts` green on Node; Bun and Deno through the workflow's offline job. Live, 2026-12-15, under a run page of the shared test database: the smoke test (`provider.live.test.ts`); the kit smoke subset 3 passed, 0 failed, 162 skipped (116 `clientIds`, 16 `schema`, 8 `nativeTypesIncluding`, 6 `ownSchema`, 5 `compositeKey`, 4 `pipeline`, 3 `generator`, 2 `transactions`, 1 `idKinds`, 1 `lateWarnings`), 22 requests, 0 retries, about 35 s; the notebooks 419 cases, 0 failed, 397 skipped for fixtures carrying `_id` (listed in `EXPECTED_OUTCOMES.notion`), 22 expected skips.

## Follow-up: assigned IDs (same day)

Open question 1 answered by an option of the kit and the notebooks rather than by the vectors: `assignedIds` (`@crud-api/conformance` 0.15.0, D299; notebooks D300) seeds the fixtures without their `_id` and lets the IDs the Data source assigns stand for the vectors'. The Notion provider takes the core's default `_id` sort key as its ID column (D301). Measured live on 2026-12-15: the kit smoke subset 41 passed, 0 failed, 124 skipped, every skip explained (33 `nativeTypesIncluding`, 26 `assignedIds`, 16 `schema`, 11 `operators`, 7 `nestedValue`, 6 `ownSchema`, 6 `untypedValue`, 5 `compositeKey`, 4 `pipeline`, 3 `generator`, 2 `transactions`, 1 each `idKinds`, `lateWarnings`, `mixedTypes`, `nativeTypes`, `nonStringArray`), 230 requests, 0 retries; the notebooks 419 cases, 0 failed, 397 still skipped, now because their fixtures go into a Collection the Server creates implicitly, a database with no Field property (D281, D282), 22 expected skips.
