# `@crud-api/notion` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:executing-plans (or superpowers:subagent-driven-development) to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status:** revised on 2026-12-14 with the author's rulings (below). Task 0 (probes against real Notion) runs first; its results update the "Notion facts" section.

**Goal:** a provider `@crud-api/notion` (`packages/notion`) that stores Resources in Notion data sources and runs every CRUD API operation on them exactly or fails `UNSUPPORTED`, with the filter translator `@unquery/notion` 0.2.0 back in the unquery repository as a superset pre-filter. Conformance kit: 0 failed, every skip justified; HTTP notebooks: 0 failures; both against real Notion.

**Architecture:** Notion is a typed store (properties of fixed types) with no transactions, no unique constraints on user data, no locks, no `not` in filters, documented semantics that leave case sensitivity and empty values open, a 10,000-result cap per query and a rate limit of about 3 requests per second shared with the author's workspace. The Resource ID is always Notion's (a `unique_id` property or the page ID), so the source guarantees uniqueness. Every `find` reads the pages Notion returns for a filter that provably includes every match of the UnQuery filter, decodes them exactly, and evaluates the filter, sort, count and page with `@unquery/core` and the core's `compareResources`: the pre-filter changes what is fetched, never what is returned. Refusals depend only on the request, the catalog snapshot and volume caps. Writes go one page per request, never atomic across Resources (`WRITE_PARTIAL`). Every Notion semantic the docs leave open is settled by a probe suite against real Notion before the code that depends on it is written (Task 0).

**Tech Stack:** TypeScript (ESM, Node 24, Bun, Deno), plain `fetch` against the Notion REST API pinned to `Notion-Version: 2026-12-01` (no SDK), `@crud-api/core`, `@crud-api/conformance`, `@unquery/core`, `@unquery/notion`, `node:test` through `test-support`'s `timedTest`.

**Spec pointers:** Base `RES_NO_IDS`, `SUB_WITH_IDS`, `REPR_NATIVE_STORAGE`, `REPR_DOWNGRADE`, `FIELDS_MISSING_AS_NULL` ruling (S105), S106, S107, S108, `WRITE_ATOMIC_STRICT`, `WRITE_PARTIAL` (its table names Notion), `SORTING_*`, `ID_*`; Metadata `META_FIELD` (S109; its note names Notion), `META_DOC_HASH` (S111), `META_EVENT_*`; Schema `SCHEMA_SOURCE_APPLY`, `SCHEMA_NO_META_FIELD`; Views `VIEW_QUERY_READ_ONLY` (S110); Relationships `REL_FIELD` (S99). Guide: `docs/building-a-provider.md`; peers: the [PostgreSQL plan](2026-12-10-postgres-provider.md) and the [MongoDB plan](2026-12-08-mongodb-provider.md).

## Ruled on 2026-12-14 (relayed by the coordinator, binding)

1. **IDs.** The Resource ID is always Notion's: the `unique_id` property when the database has one (the provider adds one to the databases it creates), otherwise the page ID. No uniqueness protocol of the provider's own. Client IDs on create fail as Base says for a Server that does not accept them: `NEGOTIATION` (`RES_NO_IDS`), which the core already raises when `capabilities.ids.clientIds` is false. Databases created outside the provider work with the page ID; the README says how to add the ID column. (Proposal pending with the author; implemented.)
2. **Filters.** Exact evaluation in the provider after reading is accepted only if it never returns a wrong result, never saves a Notion view or any other object to filter, never changes the meaning of the query, and fails `UNSUPPORTED` explicitly for anything it cannot do exactly. A broader Notion pre-filter followed by exact evaluation with `@unquery/core` meets this; the README says so plainly.
3. **`_meta`.** NOTION2 concerns long or rich text content only. `_meta` lives in properties named `_meta.<member>` (`_meta.version` number, `_meta.hash` text, others as needed); `created` comes from `created_time` and `created_by`, `updated` from `last_edited_time` and `last_edited_by`; the milliseconds Notion drops (it keeps minutes) are accepted if the README says so. The provider creates these properties in the databases it creates; databases created elsewhere need them (the README lists names and types), and without them the Metadata extension is not offered for that Collection (S109).
4. **Repository.** D202 does not apply: a provider library stays in the monorepo (`packages/notion`). CI: offline tests and the fake on every relevant push (path-filtered); real-Notion probes, kit and notebooks on manual dispatch and on a schedule, with the repository secret `NOTION_TOKEN` and variable `NOTION_TEST_DATABASE_ID`; without the secret the runs skip with a notice, never fail.
5. **Empty values.** Writing `""` to a text property is accepted and an empty text property reads back as `""` (verified by the coordinator: Notion stores `[{ content: "" }]` as `[]`), so `""` round-trips; writing `null` to a text property is `UNSUPPORTED` (it would read back as `""`), stated in the README. Other property types: empty reads `null`; checkbox and status missing on a write are `INVALID_INPUT`; unless the probes show otherwise. (Proposal pending with the author; implemented.)
6. **Test workspace.** No separate workspace: the rate limit is shared with the author's workspace, so runs are economical (no full kit on every push), and probes and tests trash what they create.

## Notion facts (checked 2026-12-13 on developers.notion.com)

Confirmed in the official docs:

1. Version `2026-12-01` is the latest. Its breaking changes that matter here: query responses carry only the title property unless `filter_properties` names the others (a name not in the schema is a `validation_error`); status `equals`/`does_not_equal` match option names only.
2. A database holds one or more data sources; pages live in a data source. `POST /v1/databases` (parent page, `initial_data_source.properties`) creates a database, its first data source and a table view; it needs "insert content". `PATCH /v1/data_sources/{id}` adds, renames (`{ name }`), retypes and removes (`null`) properties; it needs "update content". The title property cannot be removed or converted. Schema at most 50 KB; at most 1000 options per select, multi-select or status.
3. `POST /v1/data_sources/{id}/query`: body `filter`, `sorts`, `start_cursor`, `page_size`, `archive_status` (`active` default), `result_type`; query string `filter_properties` (repeated). At most 10,000 results per query; then every response page carries `request_status.type = "incomplete"`. No order is guaranteed without sorts.
4. Filters: `and`/`or` only, no `not`, two levels (NOTION1), at most 100 items per compound. Sections for rich_text, number, checkbox, select, multi_select, status, date, timestamp, files, people, relation, formula, rollup, unique_id (`equals`, `does_not_equal`, `greater_than`, `greater_than_or_equal_to`, `less_than`, `less_than_or_equal_to`, on the number), verification; title, url, email and phone_number use the rich_text operators under their own key. Dates with a time compare with millisecond precision, UTC by default.
5. Property values: title and rich_text are arrays of at most 100 rich text objects, `text.content` at most 2000 characters each; number a JSON number or `null`; checkbox `true`/`false`; select one option or `null` (a new name creates the option when the connection can write the schema; no commas); multi_select up to 100 options; status by name, a write never creates an option, `null` resets to the default; date `{ start, end, time_zone }`; url (2000), email (200), phone_number (200) strings or `null`; unique_id (`{ number, prefix }`, assigned by Notion, unique within the data source), created_time, last_edited_time, created_by, last_edited_by, formula, rollup, button read-only.
6. Pages: the client cannot choose a page ID; `PATCH /v1/pages/{id}` updates properties and `in_trash`; no optimistic concurrency; children at most 100 blocks per request; whole payload at most 1000 block elements and 500 KB. Page objects carry `created_time`, `last_edited_time`, `created_by` and `last_edited_by` outside `properties`.
7. Rate limits: 180 requests per minute per connection (600 on Business and Enterprise), bursts allowed within the 60 s window; data source queries about 3 per second per connection; a per-workspace limit shared by every connection. 429 `rate_limited` with `Retry-After` (seconds, at most 60 per connection) and `additional_data.rate_limit_reason`; 529 retried the same way; `public_api_request_blocked` never retried.
8. `created_time` and `last_edited_time` are rounded down to the minute (changelog; third parties measured it in 2026).

UNCONFIRMED, settled by the probe suite (Task 0):

- P1 Read after write: is a page created, updated or trashed visible to an immediate query? Is a property added to the schema visible to the next query?
- P2 Case sensitivity and Unicode normalization of `equals`, `contains`, `starts_with`, `ends_with` on title, rich_text, url, email, phone_number; of select and status option names on write and in filters.
- P3 Negative operators (`does_not_equal`, `does_not_contain`) on empty values, per type.
- P4 Text round trip: leading and trailing spaces, `\r\n`, `\t`, U+0000, lone surrogates, emoji, NFD; the unit of the 2000-character limit; a value split over several text objects reads back joined; `""` on rich_text as on title.
- P5 Number round trip: `-0`, `2**53 + 1`, `1e308`, `5e-324`, `0.1 + 0.2`.
- P6 Dates: precision kept on datetime writes, the offset returned, `time_zone` round trip, date-only conditions against datetime values.
- P7 select and multi_select: option matching on write (case, spaces), order and duplicates of multi_select values; empty multi_select reads `[]`.
- P8 status: `null` writes the default option; unknown option is a 400.
- P9 Nesting: two levels pass, three fail (NOTION1); 100 items per compound.
- P10 Property and data source names: `.`, `$`, `@`, `/`, case, length; a property named `_meta.version`.
- P11 A write whose payload no longer matches a property type changed meanwhile is a 400, never a coercion.
- P12 url, email, phone_number with `""`.
- P13 Layout: a database created inside a page that is a row of the shared test database; trashing the run page trashes its databases; trashed pages leave queries; `GET /v1/pages/{id}` of a trashed page.
- P14 `unique_id`: added to a database created with it; assigned on create; added to a database with existing pages (backfilled?); filter by number; more than one per database.
- P15 A `PATCH` with unchanged values: does `last_edited_time` change?
- P16 Rate limit behaviour: `Retry-After` values observed (only if a 429 happens; never provoked on purpose).

## Global Constraints

- Work in worktree `~/repos/lingodata/.worktrees/crud-notion` (branch `feat/notion`); never push, publish or tag; rebase on `main` before reporting. Everything written in English.
- Binding author rules: NOTION1 (at most 2 levels of `and`/`or`), NOTION2 (long or rich text content in page blocks, never in a text property), and the rulings above.
- Family principles (guide section 2): never match more than asked, never approximate, fail explicitly and early, refusals never depend on stored data (volume caps allowed: the 10,000-candidate cap and `sortInMemoryLimit`), results do not depend on the provider, no capability declarations outside responses, do not force extensions.
- `prepare` is pure and synchronous: request, options and the catalog snapshot only. `lateWarnings` stays false.
- Reads are exact: values decoded from Notion's raw JSON text (numbers checked for precision loss); a stored value without an exact host form fails `UNSUPPORTED` naming the Resource.
- The token is never printed, logged or committed: tests read `NOTION_TOKEN` from the environment (locally `set -a; . ~/.config/lingodata/notion.env; set +a`), error messages never include request headers.
- Integration tests run only with `NOTION_TOKEN` and `NOTION_TEST_DATABASE_ID` set, otherwise skip with the reason `NOTION_TOKEN not set`. Each run creates one row page in the test database, creates its databases inside it and trashes it at the end. Runs are economical: the shared rate limit also serves the author's workspace.

## Review Focus

1. **Superset pre-filter.** A Notion condition is emitted only where the probe results prove it includes every match of the UnQuery condition; `not`, a third level and unproven leaves become "no condition", never something narrower. Test: unquery's property-based superset test and `prefilter.live.test.ts` (Tasks U1, 0, 6).
2. **Silent coercions of Notion.** Trimmed spaces, normalized Unicode, rounded numbers and dates, option names matched loosely: each fails `UNSUPPORTED` in `prepare` or is proven absent by a probe (Task 3).
3. **Empty values.** `""` round-trips on text; `null` and a missing Field on text are refused; empty reads `null` elsewhere; the kit's `absentReadsAsNull` agrees (Tasks 3, 13).
4. **Volume caps and rate limits.** A query reaching 10,000 candidates fails `UNSUPPORTED` (never a truncated result); 429 and 529 retried after `Retry-After` (Tasks 2, 7).
5. **Stale catalog.** A property changed in Notion between `collection()` and `execute` makes the write fail, never write through a stale mapping (Task 4, P11).

## Open questions (author)

1. **The kit and notebooks with IDs Notion assigns (D294).** Almost every vector seeds fixtures with fixed `_id`s (`"a"`, `"b"`) and compares them; with ruling 1 no Notion Collection can hold them, so the kit would skip nearly everything. Suggested: a kit minor (D214) with an `assignedIds` option: `testing.seed` returns, per Collection, the ID Notion assigned to each fixture; the engine replaces each fixture `_id` by its assigned ID in the request and the expected result, and the cases whose outcome depends on the ID's value (sorting by `_id`, ranges on `_id`, ID format rules, Client IDs) skip with the reason `assignedIds`. The notebooks get the same treatment through variables. Alternative: run only the cases without fixture IDs (a few dozen).
2. **Missing text Field on a write (S115; Client-visible).** By ruling 5 an empty text property reads `""`, so a Resource written without a text Field (a full write leaving it out, a Merge Patch removing it) would read back with `""`. Suggested: refuse it as `null` is refused, `INVALID_INPUT` (REPR_NATIVE_STORAGE, `data.id`), the same outcome as checkbox and status, and the kit compares through that rule.
3. **Edits made in Notion and `_meta` (S116).** A user editing a page in Notion changes `last_edited_time` (so `updated`) but not `_meta.version` or `_meta.hash`; the stored hash then no longer covers the Resource read (META_DOC_HASH). Suggested: the provider recomputes `_meta.hash` on read when `last_edited_time` is later than the time the provider wrote (kept in `_meta.written`, a date property) and increments `_meta.version` on the next write; until ruled, the README states the limitation and `_meta` reads as stored.

## Decisions taken by this plan

Numbered in crud's sequence. Decisions that depend on a probe say which.

- **D279 Package and client.** `@crud-api/notion` 0.1.0 in `packages/notion` (D202 does not apply, ruling 4), depending on `@crud-api/core`, `@unquery/core`, `@unquery/notion`; `@crud-api/conformance` dev. No Notion SDK: a small `fetch` client pinned to `Notion-Version: 2026-12-01`, so rate limiting, retries and raw JSON decoding stay under the provider's control on Node, Bun and Deno. Options: `token`, `parent` (a page ID where the provider creates databases), `collections` (Slug to data source ID, optional), `fetch`, `requestsPerSecond` (default 3), `maxRetries`, `sortInMemoryLimit`, `implicitCollections` (default false).
- **D280 Rate limiting and retries.** One token bucket for all requests and one for queries, both at `requestsPerSecond`, in order. 429 and 529 wait at least `Retry-After` (or `additional_data.retry_after`), then exponential backoff with jitter up to `maxRetries`; `public_api_request_blocked` never retried. Exhausted retries throw a plain `Error` (`INTERNAL`); S114 proposes a Base code.
- **D281 Collections and catalog.** A Collection is a data source; its Slug is the data source name. Discovery lists the child databases of `parent` and their data sources; the `collections` option overrides it. Two data sources with one name make `collection()` fail (ambiguous). `collection(slug)` caches the catalog snapshot: property IDs, names, types, options, the `unique_id` property, the `_meta.*` properties, a fingerprint. Without locks, drift is caught by Notion: writes key properties by ID with type-shaped payloads, so a retyped or removed property rejects the write (P11; the 400 becomes `INTERNAL` "catalog changed"). `createCollection` (and `implicitCollections` when on) creates a database under `parent` with a title property `Name` (holding the Field `Name` only if the Resource has one, D282), an `ID` `unique_id` property and, with Metadata, the `_meta.*` properties.
- **D282 Value mapping (REPR_NATIVE_STORAGE, REPR_DOWNGRADE).** Each property type reads back as one model type and receives only values of it; anything else is `UNSUPPORTED` in `prepare` (`data.field`). No downgrade: no Notion property holds any plain JSON value (S107), so objects, nested arrays and ECSON tags outside the list are `UNSUPPORTED`.
  - string: title and rich_text (D283); url, email, phone_number (`null` allowed, `""` per P12); select (no comma; an existing option, or a new one when the integration can update the schema, per P7); status (existing options only).
  - number: number, finite doubles only; `-0` only if P5 shows it kept; reads checked against the raw text.
  - boolean: checkbox.
  - array of strings: multi_select, distinct option names, at most 100, order per P7.
  - `$plaindate`: date with a date-only `start` and no `end`; `$date`: date with a datetime `start` in UTC at the precision P6 proves kept; `$zoneddatetime` only if P6 shows an exact round trip. A stored range or any other form fails on read.
  - read-only (writing them is `UNSUPPORTED`): created_time and last_edited_time as `$date`, formula results.
  - unsupported in v1 (reads fail unless projected out): people, files, relation, rollup, verification, place, button, created_by, last_edited_by.
  - native tags (`NOTION_NATIVE_TAGS`): `$date`, `$plaindate`, and `$zoneddatetime` if P6 allows.
- **D283 Text (NOTION2, ruling 5).** A string goes into title or rich_text as plain text objects without annotations or links, split every 2000 characters (unit per P4) up to 100 objects; longer strings are `UNSUPPORTED` (long text belongs in page blocks, a later body mapping). `""` writes `[]` and `[]` reads `""`; `null` is `UNSUPPORTED`. Reads join the text objects only when all carry default annotations and no link, mention or equation; formatted text written in the Notion UI fails `UNSUPPORTED` naming the Resource (reading `plain_text` would drop the formatting).
- **D284 Resource IDs (ruling 1).** The data source's `unique_id` property, when it has one, gives `_id` as a string: the number in decimal (`"42"`) or `PREFIX-42` with a prefix; otherwise `_id` is the page ID in lowercase dashed form. `capabilities.ids = { clientIds: false, generator: "provider", kinds: ["string", "uuid-hex"] }`, so a create with an `_id` fails `NEGOTIATION` (`RES_NO_IDS`) in the core; composite keys are not offered (a key must be Notion's). The `_id` Field is read-only and never a property of its own. `findByIds`: with `unique_id`, a query `unique_id equals n` (exact string check after reading); with page IDs, `GET /v1/pages/{id}` checked for the Collection's data source and not trashed. The README tells how to add an ID column (`unique_id`) to an existing database, and what changes for Clients when one is added (P14).
- **D285 Empty values (ruling 5).** One module, `src/nulls.ts`. Text (title, rich_text): empty reads `""`; `null` and a missing Field refused (open question 2; until ruled, `INVALID_INPUT`). multi_select: empty reads `[]` if P7 confirms Notion returns `[]`, with `null` and a missing Field refused as text; otherwise `null`. checkbox and status: required on every write (`INVALID_INPUT`, `data.id`). Other types: empty reads `null` (FIELDS_MISSING_AS_NULL); `absentReadsAsNull` in the kit.
- **D286 Writes.** `insert`: one `POST /v1/pages` with every catalog property the provider owns. `replace`: one `PATCH` with every property (missing ones cleared per D285); if P15 shows that an unchanged `PATCH` moves `last_edited_time`, the provider reads the page first and sends nothing when nothing changes (META_EVENT_UPDATED). `remove`: `in_trash: true` (no permanent delete through the API). Queries use `archive_status: "active"`. `transactions` false, `conditionalWrite` false, every Collection `atomic: false`: several-Resource writes follow `WRITE_PARTIAL`, the strict preference makes them `UNSUPPORTED` before writing.
- **D287 `find` (ruling 2).** The translator's pre-filter (unquery D61) goes in `filter`; `filter_properties` names every property the read needs; `page_size` 100; all candidate pages are read; a response with `request_status.type = "incomplete"` fails `UNSUPPORTED` (volume cap: "narrow the Search Query"). The core's evaluator filters, `compareResources` sorts (default by `_id`), Matched Count and page come from the same candidate set. Cursors are memory's opaque offset (D196). Pages of one listing are separate reads (no snapshot): documented as MongoDB's standalone limit. No Notion view or other object is ever created to filter. Native Notion sorting is out of v1.
- **D288 `_meta` (ruling 3).** Properties: `_meta.version` (number), `_meta.hash` (rich_text), `_meta.status` (rich_text, only for the status feature), `_meta.events` (rich_text, the canonical ECSON JSON of the events other than `created` and `updated` plus their `reason` and `comments`, split into text objects of 2000 characters), `_meta.ancestor` and `_meta.origin` (rich_text, canonical ECSON JSON of the `$rel`). `created` is `{ timestamp: created_time, author: created_by.id }` and `updated` `{ timestamp: last_edited_time, author: last_edited_by.id }`, both at minute precision (the README says the author is the Notion user or integration that wrote the page). The Metadata extension is offered for a Collection only when `_meta.version`, `_meta.hash` and `_meta.events` exist with those types; an optional member without its property is `UNSUPPORTED` (REPR_NATIVE_STORAGE). `_meta.*` properties are excluded from Fields, the own schema and `deriveSchema`. Text edited in Notion that no longer parses fails the read naming the Resource.
- **D289 System Collections.** `@schema`, `@operations` and `<slug>/@views` are databases of those names under `parent` (P10 checks the names), created on first write, with a rich_text `key` property for the control member that names the document and the document's canonical ECSON JSON in code blocks of the page body (system documents are long JSON: NOTION2). Reads cost one extra request per document; system Collections are small. Left out of `listCollections`.
- **D290 Own schema.** Every data source has its own schema (`ownSchema: true`); `dbType` vocabulary: the supported property types of D282. `applySchema` is one `PATCH /v1/data_sources/{id}` (add, rename, remove; removal drops the values, S108); a type change and removing the title are `SCHEMA_INCOMPATIBLE` (without a lock the provider cannot prove a property empty). The `@schema` write follows the `PATCH`, not atomically: the race is documented, as MongoDB's S100.
- **D291 Views.** `viewFormats` stays empty: the API has no Notion query language worth a native View format, and the provider never saves a Notion view (ruling 2).
- **D292 Relationships not offered in v1.** A relation property holds page IDs of one data source only, and a rich_text form needs a design of its own; revisit later.
- **D293 Testing and CI (ruling 4).** See "Testing" below.
- **D294 Kit provisioning for Notion (D244; open question 1).** `createProvider(config, testCase)` creates one database per Collection of the case inside the run page, with an `ID` `unique_id`, one property per top-level Field typed from `caseResources(testCase)`, and the `_meta.*` properties when the case uses Metadata; content Notion cannot hold returns `null` with a reason from `PROVISION_REASONS` plus Notion's: `clientIds`, `nullText`, `longText`, `nestedValue`, `nonStringArray`, `untypedNumber`, `requiredCheckbox`. Cases run sequentially through one rate limiter. Until open question 1 is ruled, cases with fixture IDs skip with the reason `clientIds`.
- **D295 Versions.** `@crud-api/notion` 0.1.0 (first publication: ask the coordinator about burned versions, D247; `npm view` answers 404 on 2026-12-13); `@unquery/notion` 0.2.0 (0.1.0 to 0.1.2 are denied); a kit minor if open question 1 is ruled as suggested.

### unquery decisions (Task U1, `docs/decisions.md` of unquery)

- **D61 `@unquery/notion` returns as a superset pre-filter (overrides D48 for Notion).** `toNotionPrefilter(filter, { properties, semantics })` returns `{ filter?: NotionFilter; exact: boolean }`: a Notion filter whose matches include every match of the UnQuery filter (`filter` absent means "read everything"), and whether it is also exact. It starts from tag `translators-0.1.2` (leaf shapes, depth check) and changes the contract: where 0.1.2 failed, 0.2.0 relaxes (`not`, a third level, an unproven leaf become "no condition"); `or` with an unconditioned child loses its condition; `and` keeps its conditioned children.
- **D62 Semantics table.** A frozen table per (property type, operator) says whether Notion's condition is exact, a superset or unknown, from crud's probe results (Task 0); only exact and superset entries emit conditions.
- **D63 Tests.** Offline: shapes, depth at most 2, 100 items per compound, and a property-based test that each emitted condition, evaluated with the semantics table's model of Notion, includes every `createMatcher` match on random filters and data. Live checks run in crud (`prefilter.live.test.ts`), so unquery holds no Notion secret.
- **D64 Release.** `@unquery/notion` 0.2.0, published before the provider (D226).

### Spec issues to record (crud `docs/spec-issues.md`)

- **S113 Metadata events from native times.** Notion keeps `created_time` and `last_edited_time` to the minute and records the Notion user or integration as author: the mapped events differ from what the extension records (milliseconds, the Client identity of META_EVENT_AUTHOR, a SHOULD). Accepted by the author (ruling 3) when documented; proposal: the META_FIELD note says mapped members carry the Data source's precision and identity.
- **S114 Throttled or unavailable Data source.** Base has no code for 429/529 with `Retry-After`; the provider reports `INTERNAL` after retrying. Proposal: a Base code (for example `UNAVAILABLE`, HTTP 503 with `Retry-After`).
- **S115 Text Fields that cannot be missing** (open question 2).
- **S116 Edits made outside the API and `_meta`** (open question 3).

## Testing

**Layout.** The author shared the database "crud-api tests" (`NOTION_TEST_DATABASE_ID`, one title property `Name`). Every run creates one row page in it (`run-<UTC timestamp>-<random>`), creates its databases inside that page (P13), and trashes the page at the end; a sweep trashes run pages older than one day left by crashed runs.

**What runs where.**

1. Offline, on every push touching `packages/notion/**`, `packages/core/**`, `packages/conformance/**`, the workflow or the lockfile (Node, Bun, Deno): unit tests, the fake-backed tests, `prepare` purity. No secret.
2. Probe suite (`probes/`), on manual dispatch and weekly: about 150 requests; writes `probes/results/latest.json`; a change from the committed results fails the run, because a Notion semantic that changed silently invalidates the semantics table (D62) and the fake.
3. Live provider tests and a smoke subset of the kit (one case per rule code), on manual dispatch and weekly.
4. Full kit and HTTP notebooks, on manual dispatch only (and before releases).

Without the secret, the live jobs print a notice and succeed. A workflow `concurrency` group keeps two runs from sharing the budget.

**Cost (estimate, measured in Task 13).** About 1,100 kit cases, about 12 requests each: about 13,000 requests, about 75 minutes at 3 per second. Notebooks: about 420 HTTP requests, 3 to 10 Notion requests each, about 15 minutes.

**Fake (supplement only).** An in-process fake of the endpoints the provider uses (`test/fake/`), injected through the `fetch` option, implementing only the semantics the probes recorded; the probe suite runs against it too and both must agree. Conformance and notebooks run against real Notion only.

**Notion setup (done by the author, 2026-12-14).** Internal integration "scaleblocks_teste_provider" (read, update and insert content); database "crud-api tests" shared with it. The coordinator sets the repository secret `NOTION_TOKEN` and variable `NOTION_TEST_DATABASE_ID`.

## File Structure

`packages/notion/`:

- `src/index.ts` exports; `src/client.ts` fetch client; `src/limiter.ts` buckets and retries; `src/json.ts` raw JSON decoding.
- `src/catalog.ts`, `src/collections.ts`, `src/names.ts` (D281); `src/values.ts`, `src/text.ts`, `src/dates.ts`, `src/nulls.ts` (D282, D283, D285); `src/ids.ts` (D284); `src/write.ts` (D286); `src/filter.ts`, `src/find.ts` (D287); `src/meta.ts` (D288); `src/system.ts` (D289); `src/schema.ts` (D290); `src/testing.ts`; `src/provider.ts`; `src/conformance.ts`.
- `probes/*.probe.ts`, `probes/run.ts`, `probes/results/latest.json` (Task 0).
- `test/fake/`, `test/support.ts` (env, run pages), `test/kit-config.ts`, `test/conformance.test.ts`, `test/notebooks-provider.ts`, `*.test.ts`, `*.live.test.ts`.

Root: `.github/workflows/notion.yml`, `scripts/notebooks-server.ts` (`notion` provider), `scripts/run-notebooks.ts` (`EXPECTED_OUTCOMES`), `package.json` (`notebooks:notion`). unquery: `packages/notion/` (Task U1). Docs: `docs/decisions.md`, `docs/spec-issues.md`, the guide gaps, changelog.

## Tasks

Each task test-first: failing test, implementation, commit (`feat(notion): ...`). "Live" tasks need `NOTION_TOKEN`.

### Task 0: Probe suite (live; blocks Tasks 3, 5, 7, U1)
- [ ] `probes/run.ts`: a minimal client (bucket at 2 requests per second), a run page in the test database, one database per probe group inside it, trash at the end even on failure.
- [ ] Probes P1 to P16 record observations (request summary, response excerpt, verdict) to `probes/results/latest.json`; `--check` compares with the committed file.
- [ ] Update "Notion facts" and the decisions marked "per Pn" with the results; commit.

### Task 1: Scaffold `packages/notion`
- [ ] Memory's layout (ESM, `engines.node >= 24`, `sideEffects: false`, `@crud-api/source`, `conformance`); `test/support.ts` (env, skip reason, run pages, sweep).

### Task 2: Client, limiter, JSON (D279, D280)
- [ ] Fake-backed: pacing, `Retry-After`, 529, `public_api_request_blocked`, exhaustion `INTERNAL`, precision loss in raw numbers fails.

### Task 3: Values, text, dates, nulls (D282, D283, D285)
- [ ] `values.test.ts`: every ECSON tag and JSON type against every property type, in `prepare`.
- [ ] `values.live.test.ts`: round trip of every accepted value.

### Task 4: Catalog and Collections (D281)
- [ ] Discovery, ambiguity, explicit map, `createCollection`, `listCollections` without system names; live "catalog changed" test.

### Task 5: IDs and writes (D284, D286)
- [ ] `unique_id` and page-ID Collections: insert, replace, remove, `findByIds`; Client IDs `NEGOTIATION`; trashed pages not found.

### Task U1: `@unquery/notion` 0.2.0 (unquery repository; after Task 0)
- [ ] Worktree `~/repos/lingodata/.worktrees/unquery-notion`, branch `feat/notion`; restore `packages/notion` from `translators-0.1.2`; rework (D61, D62) with D63's tests.

### Task 6: Translator integration (no pre-filter until U1 lands)
- [ ] `prefilter.live.test.ts`: random filters over a mixed dataset; Notion's matches include every `createMatcher` match.

### Task 7: `find` (D287)
- [ ] Exact evaluation, sort, count, offset cursors, the 10,000 cap (fake), `sortInMemoryLimit`.

### Task 8: `_meta` (D288)
- [ ] Properties round trip, events from native times, Collections without `_meta.*`, tampered values.

### Task 9: Testing harness (D294)
- [ ] `seed`, `snapshot`, `inspectNative`, `provision` from `caseResources`.

### Task 10: System Collections (D289)

### Task 11: Own schema (D290)

### Task 12: Fake Notion (probe suite passes against it identically)

### Task 13: Conformance kit (D294; smoke subset first, full run once)

### Task 14: HTTP notebooks

### Task 15: CI (`.github/workflows/notion.yml`)

### Task 16: Documentation records (README: where `_meta` lives and which properties, how to add the ID column, integration capabilities per feature, the pre-filter, empty values, limitations; decisions, spec issues, changelog, guide gaps into `docs/building-a-provider.md`)

### Task 17: Final verification and report

## Guide gaps found while planning

1. The guide and the skill assume a Data source in Docker (`scripts/test-db.sh`, service containers, `CRUD_<SOURCE>_URL`, checklist steps 3 and 15); nothing covers cloud-only sources: credentials, a shared test workspace, rate-limited runs, cleanup by trash, manual or scheduled CI. D202 also reads as if a cloud-only source must leave the monorepo; the author ruled it does not (a provider is a library).
2. Typed-store drift is "checked in `execute` under the container lock" (4.3); a source without locks gets no guidance.
3. Transactions (4.8) cover sources with and without snapshots, not sources without any transaction: the provider side of `WRITE_PARTIAL` and `WRITE_ATOMIC_STRICT` (`atomic: false`, `WRITE_FAILED`) is not described.
4. Keys (4.4) assume the container enforces uniqueness on a key the Client may choose; nothing covers a source whose only unique keys are assigned by the source (`RES_NO_IDS`, `generator: "provider"`), nor what that does to the kit, whose vectors seed fixed IDs.
5. Filters (3, 4.6): the hybrid of a superset pre-filter plus exact evaluation, bounded by a source result cap, is not described, nor how such a cap relates to principle 4.
6. Undocumented source semantics: the guide never says to settle them empirically before coding and record them so a silent change is detected.
7. Rate limits and transient unavailability: no guidance, and Base has no code (S114).
8. The Metadata note (and the guide's 4.10) suggests mapping Notion's native times without saying they are kept to the minute (S113).
9. Null versus missing (5.10) covers `NULL` only; empty values a source cannot tell apart (`""` and empty text, `[]`, an unset checkbox, a status reset to its default) are not covered.
10. Exact reads of values other tools wrote (formatted rich text): failing the read conflicts with reading candidates that would not match the filter.
11. The kit assumes cheap provisioning and dropping a case's database; in a cloud source each case costs requests and can only be trashed.
12. Schema (4.10): a type change "only when the column holds no value" needs a read under a lock.
13. The skill's checklist step 15 cannot apply to a cloud-only provider.
14. Metadata on a source with native times: edits made outside the API move native times without updating version or hash (S116).
