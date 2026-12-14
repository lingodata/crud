# `@crud-api/notion` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:executing-plans (or superpowers:subagent-driven-development) to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status:** phase 1 (plan only). Nothing is implemented until the author rules on the open questions below and the coordinator relays the rulings.

**Goal:** a provider `@crud-api/notion` that stores Resources in Notion data sources and runs every CRUD API operation on them exactly or fails `UNSUPPORTED`, with the filter translator `@unquery/notion` 0.2.0 returning to the unquery repository as a superset pre-filter. Conformance kit: 0 failed, every skip justified; HTTP notebooks: 0 failures; both against real Notion.

**Architecture:** Notion is a typed store (properties of fixed types) with no transactions, no unique constraints, no locks, no `not` in filters, documented semantics that leave case sensitivity and empty values open, a 10,000-result cap per query and a rate limit of about 3 requests per second. The provider therefore treats Notion as a typed key-value store with a pre-filter: every `find` reads the candidate pages Notion returns for a filter that is provably a superset of the UnQuery filter, decodes them exactly, and evaluates the filter, sort, count and page with `@unquery/core` and the core's `compareResources`. Refusals depend only on the request, the catalog snapshot and volume caps (principle 4). Writes go one page per request, never atomic across Resources (`WRITE_PARTIAL`). Every Notion semantic the docs leave open is settled by a probe suite against real Notion before the code that depends on it is written (Task 0).

**Tech Stack:** TypeScript (ESM, Node 24, Bun, Deno), plain `fetch` against the Notion REST API pinned to `Notion-Version: 2026-12-01` (no SDK), `@crud-api/core`, `@crud-api/conformance`, `@unquery/core`, `@unquery/notion`, `node:test` through `test-support`'s `timedTest`.

**Spec pointers:** Base `REPR_NATIVE_STORAGE`, `REPR_DOWNGRADE`, `FIELDS_MISSING_AS_NULL` ruling (S105), S106, S107, S108, `WRITE_ATOMIC_STRICT`, `WRITE_PARTIAL` (its table names Notion), `SORTING_*`, `ID_*`; Metadata `META_FIELD` (S109; its note names Notion), `META_DOC_HASH` (S111); Schema `SCHEMA_SOURCE_APPLY`, `SCHEMA_NO_META_FIELD`; Views `VIEW_QUERY_READ_ONLY` (S110); Relationships `REL_FIELD` (S99). Guide: `docs/building-a-provider.md`; peers: the [PostgreSQL plan](2026-12-10-postgres-provider.md) and the [MongoDB plan](2026-12-08-mongodb-provider.md).

## Notion facts (checked 2026-12-13 on developers.notion.com)

Confirmed in the official docs:

1. Version `2026-12-01` is the latest (`database-create` accepts `2026-03-11` and `2026-12-01`). Breaking changes that matter here: query responses carry only the title property unless `filter_properties` names the others (a name not in the schema is a `validation_error`); status `equals`/`does_not_equal` match option names only (`group_equals` for groups).
2. A database holds one or more data sources; pages live in a data source. `POST /v1/databases` (parent page, `initial_data_source.properties`) creates a database, its first data source and a table view; it needs the "insert content" capability. `PATCH /v1/data_sources/{id}` adds (new key), renames (`{ name }`), changes the type of (new configuration) and removes (`null`) properties; it needs "update content". The title property cannot be removed or converted, and no other property can become title. Schema at most 50 KB; select, multi-select and status at most 1000 options each.
3. `POST /v1/data_sources/{id}/query`: body `filter`, `sorts`, `start_cursor`, `page_size` (min 1), `archive_status` (`active` default, `archived`, `all`), `result_type`; query string `filter_properties` (repeated). At most 10,000 results per query (per filter and sort): then `has_more` is false and every page carries `request_status.type = "incomplete"`. "Notion doesn't guarantee any particular sort order when no sort parameters are provided."
4. Filters: `and`/`or` only, no `not`; "Nesting is supported up to two levels deep" (NOTION1: a third level is a 400); compound arrays at most 100 items. Sections exist for rich_text, number, checkbox, select, multi_select, status, date, timestamp, files, people, relation, formula, rollup, unique_id, verification; none for title, url, email, phone_number (they use their own key with the rich_text operators, per the 2022-02-22 changelog and a secondary source). Dates with a time compare "with millisecond precision"; no time zone means UTC; one operator per date condition.
5. Property values: title and rich_text are arrays of rich text objects, `text.content` at most 2000 characters, at most 100 objects per array (NOTION2: long text belongs in blocks). number is a JSON number or `null`; checkbox `true`/`false`; select one option or `null` (writing a new name creates the option when the connection can write the schema; option names cannot contain commas); multi_select up to 100 options; status by name or id, a write never creates an option and `null` resets to the default option; date `{ start, end, time_zone }`; url (2000), email (200), phone_number (200, no format enforced) strings or `null`; unique_id, created_time, last_edited_time, formula, rollup, button read-only. Clearing: `[]` for arrays, `null` for scalars, `false` for checkbox.
6. Pages: the client cannot choose a page ID; `PATCH /v1/pages/{id}` updates properties and `in_trash`; no optimistic concurrency (no precondition on `last_edited_time`); `erase_content` clears blocks irreversibly. Children at most 100 blocks per request; whole payload at most 1000 block elements and 500 KB.
7. Rate limits: 180 requests per minute per connection (about 3 per second) on plans below Business, 600 per minute on Business and Enterprise, spendable in bursts within the 60 s window; data source queries have their own cap of about 3 per second per connection; a per-workspace limit shared by every connection of the workspace (no numbers). 429 `rate_limited` with `Retry-After` (integer seconds, at most 60 for the per-connection limit) and `additional_data.rate_limit_reason`; 529 `service_overload` retried the same way; `public_api_request_blocked` must not be retried.
8. `created_time` and `last_edited_time` are rounded down to the minute (changelog, confirmed by several third parties measuring in 2026): they cannot carry the `_meta` event timestamps, which have milliseconds.

UNCONFIRMED, settled by the probe suite (Task 0) before the code that depends on each:

- P1 Read after write: is a page created, updated or trashed visible to an immediate data source query? The key protocol (D284) and the whole kit depend on it.
- P2 Case sensitivity and Unicode normalization of `equals`, `contains`, `starts_with`, `ends_with` on title, rich_text, url, email, phone_number; of select and status option names on write and in filters.
- P3 Negative operators (`does_not_equal`, `does_not_contain`) on empty values, per type.
- P4 Text round trip: `""` (is `[{ content: "" }]` accepted, and how does it read back?), leading and trailing spaces, `\r\n`, `\t`, U+0000, lone surrogates, emoji, NFD text; the unit of the 2000-character limit (UTF-16 code units or code points).
- P5 Number round trip and equality: `-0`, `2**53 + 1`, `1e308`, `5e-324`, `0.1 + 0.2`, integers typed in the UI beyond double precision.
- P6 Dates: precision kept on datetime writes (seconds, milliseconds), the offset returned, `time_zone` round trip, how date-only conditions compare with datetime values and the reverse.
- P7 select and multi_select: option matching on write (case, surrounding spaces), option name length, order and duplicates of multi_select values.
- P8 status: `null` writes the default option; unknown option is a 400; empty status possible at all.
- P9 Nesting: two levels pass, three fail (NOTION1), and 100 items per compound.
- P10 Property and data source names: length limits, case-insensitive uniqueness, `.`, `$`, `@`, `/` allowed; duplicate data source titles allowed.
- P11 A write whose payload no longer matches the property type (changed between `prepare` and `execute`) is a 400, never a coercion.
- P12 `filter_properties` with many properties: URL length limit.
- P13 checkbox default on create, archived pages and `archive_status`, trashed pages excluded from queries.
- P14 Native sort order of strings, numbers and empties (only for a later push-down, not v1).
- P15 Rate limit behaviour observed: `Retry-After` values, the query cap, burst handling.

## Global Constraints

- Work in worktrees on new branches; never push, publish or tag; rebase on `main` before reporting. Everything written in English.
- Binding author rules: NOTION1 (at most 2 levels of `and`/`or` in a Notion filter) and NOTION2 (long or rich text in page blocks, never in a text property; 2000 characters per text object).
- Family principles (guide section 2): never match more than asked, never approximate, fail explicitly and early (`UNSUPPORTED` in `prepare`), refusals never depend on stored data (volume caps allowed: the 10,000-candidate cap and `sortInMemoryLimit`), results do not depend on the provider, no capability declarations outside responses, do not force extensions.
- `prepare` is pure and synchronous: it reads the request, the options and the catalog snapshot of the Collection only. `lateWarnings` stays false.
- Reads are exact: values decoded from Notion's raw JSON text (numbers checked for precision loss), a stored value without an exact host form fails `UNSUPPORTED` naming the Resource, never coerced.
- Integration tests run only with `NOTION_TOKEN` and `NOTION_TEST_PAGE_ID` set; otherwise they skip with the reason `NOTION_TOKEN not set`. Each test file works inside its own child page of the test page and trashes it at the end.

## Review Focus

1. **Superset pre-filter.** A Notion condition is emitted only where the probe results prove it a superset of the UnQuery condition (case, normalization, empty values, dates); `not`, a third level and unproven leaves are relaxed to "no condition", never to something narrower. Test: unquery's property-based superset test and crud-notion's `prefilter.live.test.ts` (Tasks U1, 0, 7).
2. **Key uniqueness without constraints.** Concurrent inserts of the same key never leave two pages, and a success is never undone afterwards (Task 5 `keys.live.test.ts`, 20 parallel inserts of one key, repeated).
3. **Silent coercions of Notion.** Empty strings, trimmed spaces, normalized Unicode, rounded numbers and dates, option names matched loosely: each fails `UNSUPPORTED` in `prepare` or is proven absent by a probe (Task 3 `values.test.ts` and `values.live.test.ts`).
4. **Volume caps and rate limits.** A query that reaches 10,000 candidates fails `UNSUPPORTED` (never a truncated result), 429 and 529 are retried after `Retry-After`, and the kit runs within the limit without flakes (Tasks 2, 7, 13).
5. **Stale catalog.** A property changed in Notion between `collection()` and `execute` makes the write fail, never write through a stale mapping (Task 4 "catalog changed" test, P11).

## Open questions (author)

Ranked by impact. Each has a suggestion the code would follow if the author agrees; until ruled, nothing is implemented.

1. **Client-chosen keys on a store without unique constraints (S115; Client-visible).** Notion assigns page IDs and enforces no uniqueness on any property. Options: (a) only Notion page IDs as `_id` (`generator: "provider"`, `clientIds: false`, no composite keys): exact by construction, but most kit vectors and notebooks seed client IDs and would skip; (b) suggested: a Collection whose data source has a property named `_id` (title or rich_text, strings only) keys by it, with client IDs and composite keys (the `keys` option names the properties); insert runs "check, create, verify": query the key, create the page, query again; if another page holds the key, trash the own page and fail `CONFLICT`. Under contention both writers may get `CONFLICT` and none is stored, but a returned success is never undone and two pages never survive. It requires P1 (read after write); twins created outside the provider (a user typing a duplicate in Notion) make reads by that key fail `INTERNAL`, as MongoDB refuses stored records that break its key convention. A data source without an `_id` property keys by page ID as in (a). Cost: 2 queries per insert.
2. **Filters: exact evaluation after reading versus static refusal.** Options: (a) suggested: Notion receives a superset pre-filter (Review Focus 1) and the provider evaluates the full UnQuery filter, sort, count and page with `@unquery/core` and `compareResources`; every UnQuery operator is supported; the only refusals are the 10,000-candidate cap and `sortInMemoryLimit` (volume, principle 4); cost: reads proportional to the candidates, about 3 queries of 100 pages per second; (b) translate exactly or refuse: with no `not`, two levels, unconfirmed case and empty semantics, most filters beyond equality would be `UNSUPPORTED`, and pagination over Notion cursors would still need a sort Notion orders exactly, which strings do not (P14).
3. **Where `_meta` lives (META_FIELD, S109, S113).** Native times are rounded down to the minute, so mapping the `created` and `updated` events from them would change what the extension recorded; the spec's note suggesting it is misleading (S113). Options: (a) suggested: a provider-managed rich_text property `_meta` holding the canonical ECSON JSON of `_meta` in one text object of at most 2000 characters, read by the same query as the Fields; when the JSON is longer, the property holds a marker `{"$blocks":n}` and the JSON goes to a code block in the page body (NOTION2), read with one extra request for that page only; the property is excluded from Fields, the own schema and `deriveSchema`; (b) always in page blocks: one extra request per Resource read (a `find` of 100 Resources costs 100 more requests).
4. **Repository and CI (D202).** Options: (a) suggested: own repository `lingodata/crud-notion` for `@crud-api/notion` (cloud-only source: a secret, runs bounded by the rate limit, a release cadence free from the core's); `@unquery/notion` back in the unquery repository with offline tests only, its live checks run by crud-notion's probe suite; CI: offline tests and the fake on every push, the probe suite and a smoke subset of the kit nightly, the full kit and notebooks weekly, on manual dispatch and before each release; (b) stay in the monorepo with a manually dispatched or scheduled workflow: no cross-repository releases, but the secret and the slow workflow live next to every core change, and the monorepo's path-filtered CI model (service containers, minutes) does not fit.
5. **Values Notion cannot tell apart (S116; Client-visible).** Notion cannot store `""` distinctly from empty, an empty multi_select from `null`, an unset checkbox from `false`, or a `null` status (it writes the default option). Suggested, following FIELDS_MISSING_AS_NULL: empty reads `null`; writing `""` or `[]` is `UNSUPPORTED` (REPR_NATIVE_STORAGE, `data.field`), unless P4 shows `""` round-trips; a checkbox or status Field missing or `null` on a write is `INVALID_INPUT` (REPR_NATIVE_STORAGE, `data.id`), as a `NOT NULL` column (S106).

## Decisions taken by this plan

Numbered in crud's sequence (D279 on) because the plan lives here; the new repository's `docs/decisions.md` starts by citing them and continues with its own numbering. Decisions that depend on an open question say so.

- **D279 Package, repository and client (Q4).** `@crud-api/notion` 0.1.0 in `lingodata/crud-notion`, depending on `@crud-api/core`, `@crud-api/conformance` (dev), `@unquery/core` and `@unquery/notion` from npm, `scripts/link-local.sh` style linking for unpublished versions. No Notion SDK: a small `fetch` client (about ten endpoints) pinned to `Notion-Version: 2026-12-01`, so rate limiting, retries and raw JSON decoding stay under the provider's control and it runs on Node, Bun and Deno. Options: `token`, `rootPageId`, `collections` (slug to data source ID, optional), `keys` (slug to key properties), `fetch`, `requestsPerSecond` (default 3; 10 on Business), `maxRetries`, `sortInMemoryLimit`, `implicitCollections` (default false), `transactions` absent.
- **D280 Rate limiting and retries.** One token bucket per provider for all requests and a second one for queries, both at `requestsPerSecond`; requests queue in order. 429 and 529 wait at least `Retry-After` (or `additional_data.retry_after`), then exponential backoff with jitter up to `maxRetries`; `public_api_request_blocked` is never retried. Exhausted retries throw a plain `Error` (`INTERNAL`); S114 proposes a Base code for a throttled or unavailable Data source.
- **D281 Collections and catalog.** A Collection is a data source; its Slug is the data source name. Discovery lists the child databases of `rootPageId` (block children of type `child_database`) and their data sources; the `collections` option overrides it. Two data sources with one name make `collection()` fail with the reason (ambiguous). `collection(slug)` caches the catalog snapshot: property IDs, names, types, options, a fingerprint. Without locks, drift is caught by Notion: writes key properties by ID with type-shaped payloads, so a property whose type changed rejects the write (P11; a 400 becomes `INTERNAL` "catalog changed"), and a removed property is a 400 too. `implicitCollections` defaults to false (D237's reasoning); when on, the first insert creates a database under `rootPageId` with the title property `_id` and, with Metadata, `_meta`. `createCollection` does the same explicitly.
- **D282 Value mapping (REPR_NATIVE_STORAGE, REPR_DOWNGRADE).** Each property type reads back as one model type and receives only values of it; anything else is `UNSUPPORTED` in `prepare` (`data.field`). No downgrade at all: Notion has no property that holds any plain JSON value (S107), so objects, nested arrays and every ECSON tag outside the list are `UNSUPPORTED`.
  - string: title, rich_text (D283), url (at most 2000), email and phone_number (at most 200), each per the P4 results; select (no comma, an existing option or a new one when the integration can update the schema, P7); status (an existing option only, D285).
  - number: number, finite doubles only (`NaN`, `±Infinity` have no JSON form); `-0` only if P5 shows it kept; reads checked for precision loss against the raw text.
  - boolean: checkbox.
  - array of strings: multi_select, distinct option names, at most 100, order kept only if P7 shows it.
  - `$plaindate`: date property with a date-only `start`, no `end`; `$date`: date property with a datetime `start` in UTC, only at the precision P6 proves kept (values with finer precision `UNSUPPORTED`); `$zoneddatetime`: `start` without offset plus `time_zone`, only if P6 shows an exact round trip. A stored range (`end` set) or a form outside these fails on read. The shapes are disjoint, so reads stay unambiguous.
  - read-only: created_time and last_edited_time as `$date` (minute precision, what Notion keeps), unique_id as a number (no prefix) or string (`PREFIX-n`), formula results; writing them is `UNSUPPORTED`.
  - unsupported in v1 (reads fail unless projected out, as PostgreSQL's unsupported columns, D230): people, files, relation, rollup, verification, place, button, created_by, last_edited_by.
  - native tags (`NOTION_NATIVE_TAGS`): `$date`, `$plaindate`, and `$zoneddatetime` if P6 allows.
- **D283 Text (NOTION2).** A string is written as one plain text object (no annotations, no link), so at most 2000 characters in the unit P4 finds; longer strings are `UNSUPPORTED` (long text belongs in page blocks, a later body mapping). Reads concatenate the text objects whose annotations are all default and that carry no link, mention or equation; anything else (text formatted in the Notion UI) fails `UNSUPPORTED` naming the Resource, since reading `plain_text` would drop the formatting.
- **D284 Keys (open question 1).** As suggested in question 1: a data source with an `_id` property (title or rich_text) keys by it (`{ kind: "id" }`, strings only), the `keys` option declares a composite key over top-level string or integer number properties; otherwise `_id` is the page ID in lowercase dashed hex (`generator: "provider"`, `clientIds: false`). Key lookups use the Notion `equals` pre-filter plus exact string comparison in memory, so a case-insensitive `equals` (P2) never returns a twin. Insert follows the check, create, verify protocol; twins found on read fail `INTERNAL` naming the key. Keys never change (a `replace` cannot move a page to another key).
- **D285 Empty values (open question 5).** One module, `src/nulls.ts`: every property is read (`absentReadsAsNull`), empty reads `null`; `""`, `[]` unwritable unless P4 or P7 prove otherwise; checkbox and status Fields required on every write (`INVALID_INPUT`, `data.id`).
- **D286 Writes.** `insert`: D284's protocol, every property of the catalog sent (missing Fields cleared). `replace`: one `PATCH` with every property (missing ones cleared, `null` for scalars, `[]` for multi_select). `remove`: `in_trash: true` (the API has no permanent delete; Notion empties the trash after 30 days). Queries use `archive_status: "active"`, so pages archived or trashed by users do not exist for the API. `capabilities.transactions` false, `conditionalWrite` false (no compare-and-set), every Collection `atomic: false`: several-Resource writes follow `WRITE_PARTIAL`, and the strict preference makes them `UNSUPPORTED` before writing (`WRITE_ATOMIC_STRICT`).
- **D287 `find` (open question 2).** The translator's pre-filter (unquery D61) goes in `filter`; `filter_properties` names every catalog property the read needs; `page_size` 100; all candidate pages are read; a response with `request_status.type = "incomplete"` fails `UNSUPPORTED` (volume cap, "narrow the Search Query"). The core's evaluator filters, `compareResources` sorts (default: by key, `SORTING_DEFAULT`), the Matched Count and the page come from the same candidate set, so they agree within one request. Cursors are memory's opaque offset (D196). Pages of one listing are separate reads (Notion has no snapshot): a write between them may shift items, documented as MongoDB's standalone limit. Projection is applied by the core. Native Notion sorting and cursors are out of v1 (P14 decides whether a later version can push down any of them).
- **D288 `_meta` (open question 3).** As suggested in question 3: a provider-managed rich_text property `_meta` (created by `createCollection`, by the harness, or by the administrator, as PostgreSQL's composite column), one text object up to 2000 characters, overflow to a code block in the page body; native times are not mapped. A Collection without the property fails `_meta` writes `UNSUPPORTED` (REPR_NATIVE_STORAGE). Text edited in Notion that no longer parses fails the read naming the Resource.
- **D289 System Collections.** `@schema`, `@operations` and `<slug>/@views` are databases of those names under `rootPageId` (P10 checks the names), created on first write. A system Resource is a page whose title holds its ID and whose body holds its canonical ECSON JSON in code blocks (NOTION2: system documents are long JSON). Reads cost one extra request per Resource; system Collections are small, and finds over them read every page. Left out of `listCollections`.
- **D290 Own schema.** Every data source has its own schema (`ownSchema: true`); the `dbType` vocabulary is the supported property types of D282. `applySchema` is one `PATCH /v1/data_sources/{id}` (add, rename, remove; removal drops the values as Notion does, S108); a type change is `SCHEMA_INCOMPATIBLE` (without a lock the provider cannot prove the property empty); removing the title property is `SCHEMA_INCOMPATIBLE`. The `@schema` write follows the `PATCH` and is not atomic with it: the remaining race is documented, as MongoDB's S100.
- **D291 Views.** `viewFormats` stays empty: the API exposes no Notion query language worth a native View format, and a JSON filter format would carry the open semantics of P2 and P3 into results. Views in UnQuery work through the core.
- **D292 Relationships not offered in v1.** A relation property holds page IDs of one data source only, and a rich_text `{ "$rel": ... }` form cannot hold every `$rel` within 2000 characters (REL_FIELD); revisit with page-ID keyed Collections.
- **D293 Testing.** See "Testing and repository" below: probe suite, fake, kit, notebooks, CI.
- **D294 Kit provisioning for Notion (D244).** `createProvider(config, testCase)` creates one database per Collection of the case under a fresh run page, with a title `_id` and one property per top-level Field typed from `caseResources(testCase)`, plus `_meta` when the case uses Metadata; content Notion cannot hold returns `null` with a reason from `PROVISION_REASONS` plus Notion's: `emptyValue` (`""`, `[]`), `longText`, `nestedValue`, `nonStringArray`, `untypedNumber` (`bigint`, decimals, `NaN`), `requiredCheckbox`. Cases run sequentially through one provider rate limiter; `timedTest`'s per-case timeout is raised for Notion (a kit option if the kit has none, D214).
- **D295 Versions.** `@crud-api/notion` 0.1.0 (first publication: ask the coordinator about burned versions, D247; `npm view` answers 404 on 2026-12-13); `@unquery/notion` 0.2.0 (0.1.0 to 0.1.2 are in unquery's `DENIED_VERSIONS`); no core change expected; a kit minor only if D294 needs an option.

### unquery decisions (Task U1, `docs/decisions.md` of unquery)

- **D61 `@unquery/notion` returns as a superset pre-filter (overrides D48 for Notion).** `toNotionPrefilter(filter, { properties, semantics })` returns `{ filter?: NotionFilter; exact: boolean }`: a Notion filter whose matches include every Resource the UnQuery filter matches (`filter` absent means "read everything"), and whether it is also exact. It starts from tag `translators-0.1.2` (`properties.ts`, `translate.ts`, `normalize.ts`), keeping its leaf shapes and depth check (NOTION1), and changes its contract: where 0.1.2 failed, 0.2.0 relaxes (a `not`, a third level, a leaf without a proven condition, an empty string become "no condition"); `or` with an unconditioned child loses its condition; `and` keeps its conditioned children.
- **D62 Semantics table.** A frozen table per (property type, operator) says whether Notion's condition is exact, a superset, or unknown, from crud-notion's probe results (Task 0); only exact and superset entries emit conditions. Negative text operators emit only if P2 and P3 prove them exact.
- **D63 Tests.** Offline: shapes, depth at most 2, 100 items per compound, and a property-based test that the model of each emitted condition, evaluated with the semantics table's model of Notion, includes every match of `createMatcher` on random filters and datasets. Live: in crud-notion (`prefilter.live.test.ts`), the same filters against real Notion, so the unquery repository holds no Notion secret.
- **D64 Release.** `@unquery/notion` 0.2.0, published before the provider (D226).

### Spec issues to record (crud `docs/spec-issues.md`)

- **S113 META_FIELD note and Notion's native times.** The note says a Notion provider can map `created` and `updated` from the created and last edited times; Notion rounds both down to the minute, so the mapped events would differ from what the extension recorded. Proposal: qualify the note ("when the Data source keeps them at the model's precision").
- **S114 Throttled or unavailable Data source.** Base has no code for 429/529 with `Retry-After`; the provider reports `INTERNAL` after its retries. Proposal: a Base code (for example `UNAVAILABLE`, HTTP 503 with `Retry-After`).
- **S115 Client keys without unique constraints** (open question 1).
- **S116 Empty values a Data source cannot tell apart** (open question 5).

## Testing and repository

**Repository (open question 4).** D202 moves a provider out of the monorepo when its CI needs more than service containers and a few minutes; Notion is cloud-only, needs a secret, and a full run is bounded by the rate limit, not by CPU. Suggested: `lingodata/crud-notion`, holding `@crud-api/notion`, its probe suite and its fake; the plan, the decisions D279 to D295 and the spec issues stay in crud, where the family's rules live; the new repository's README links them. The kit and notebooks come from npm: `@crud-api/conformance` ships the vectors, the `http/` notebooks and the `crud-api-conformance` bin.

**What runs where.**

1. Offline, on every push and pull request (Node, Bun, Deno): unit tests of values, nulls, keys, catalog, translator integration and `find` against the fake (below), plus `prepare` purity. No secret.
2. Probe suite (`probes/`), nightly and on manual dispatch: about 200 requests; writes `probes/results/<date>.json`; any change from the committed results fails the run, because a semantic Notion changed silently invalidates the semantics table (D62) and the fake.
3. Live provider tests (`*.live.test.ts`), nightly: keys under concurrency, catalog drift, rate limiting, `_meta` overflow.
4. Smoke kit, nightly and on manual dispatch: one case per rule code (a fixed list, a few hundred cases at most).
5. Full kit and HTTP notebooks, weekly, on manual dispatch and before every release.

**Run time under the rate limit (estimate, to be measured in Task 13).** About 1,100 kit cases; per case about 12 requests (create one or two databases, seed the Resources one page each, the operation with its queries and verify queries, a snapshot query, trash the run page): about 13,000 requests, about 75 minutes at 3 per second, about 25 at 10 per second (Business). The notebooks send about 420 HTTP requests, each 3 to 10 Notion requests: about 15 minutes at 3 per second. A workflow `concurrency` group keeps two runs from sharing one connection's budget.

**Isolation and cleanup.** Every run creates a child page `run-<UTC timestamp>-<random>` under `NOTION_TEST_PAGE_ID`; every database of the run lives under it; the run trashes it at the end. A nightly sweep trashes run pages older than one day (crashed runs). Trash is emptied by Notion after 30 days.

**A local fake (supplement only).** An in-process fake of the endpoints the provider uses (`test/fake/`), injected through the `fetch` option, implementing only the semantics the probe suite recorded. The probe suite runs against the fake too, and both must give identical results, so the fake cannot drift from Notion unnoticed. The fake makes the offline tests fast and deterministic; conformance and notebooks run against real Notion only.

**What the author creates in Notion** (the coordinator asks for it):

1. A dedicated workspace for tests, on its own plan: the per-workspace limit is shared by every connection of a workspace, so tests in a production workspace would throttle the integrations that run there. A single-member Free workspace is enough at 3 requests per second; a Business plan makes the full kit about three times faster (a cost decision).
2. An internal integration (Settings, Connections, "Develop or manage integrations", New integration, type Internal) in that workspace, with capabilities Read content, Update content and Insert content; no comment capabilities; user information "No user information" (people properties are not supported in v1).
3. A page named "crud-api tests" in that workspace, shared with the integration (page menu, Connections, add the integration).
4. The integration secret stored in the vault and as the repository secret `NOTION_TOKEN` of `lingodata/crud-notion`, and the page ID as the repository variable `NOTION_TEST_PAGE_ID`; locally both as environment variables. The coordinator creates the repository and its secret settings once the author rules on question 4.

## File Structure

`lingodata/crud-notion` (suggested; in the monorepo the same files go under `packages/notion/`):

- `src/index.ts` exports `createNotionProvider`, `NOTION_NATIVE_TAGS`, types.
- `src/client.ts` fetch client, endpoints, pagination helpers; `src/limiter.ts` token buckets and retries; `src/json.ts` raw JSON decoding with number precision checks.
- `src/catalog.ts` data source schema snapshot and fingerprint; `src/collections.ts` discovery, create, list; `src/names.ts` name checks.
- `src/values.ts`, `src/text.ts`, `src/dates.ts`, `src/nulls.ts` value mapping (D282, D283, D285).
- `src/keys.ts` keys and the insert protocol (D284); `src/write.ts` insert, replace, remove (D286).
- `src/filter.ts` translator call and candidate reads; `src/find.ts` exact evaluation, sort, count, page (D287).
- `src/meta.ts` (D288); `src/system.ts` (D289); `src/schema.ts` (D290); `src/testing.ts` harness (seed, snapshot, provision); `src/provider.ts` assembly; `src/conformance.ts`.
- `probes/*.probe.ts`, `probes/results/*.json` (Task 0).
- `test/fake/` (Task 12), `test/support.ts` (env, run pages), `test/kit-config.ts` (`SKIP_REASONS`), `test/conformance.test.ts`, `test/notebooks-*.ts`, `*.test.ts`, `*.live.test.ts`.
- `.github/workflows/ci.yml` (offline), `.github/workflows/notion.yml` (nightly, weekly, dispatch).

unquery: `packages/notion/` restored from `translators-0.1.2` and reworked (Task U1).

crud: `docs/decisions.md` (D279 to D295), `docs/spec-issues.md` (S113 to S116), `docs/building-a-provider.md` (the guide gaps below, after the implementation), changelog.

## Tasks

Each task test-first: failing test, implementation, commit (`feat(notion): ...`). Tasks marked "live" need `NOTION_TOKEN`.

### Task 0: Probe suite (live; blocks Tasks 3, 5, 7, U1)
- [ ] One probe file per P1 to P15, each creating its own database under a run page and asserting nothing: it records observations (request, response excerpt, verdict) to `probes/results/<date>.json`.
- [ ] `probes/compare.ts` fails when the observations differ from the last committed results.
- [ ] Commit the first results; update the "Notion facts" section of this plan and the semantics table with them.

### Task 1: Scaffold (new repository or `packages/notion`)
- [ ] Copy memory's package layout (ESM, `engines.node >= 24`, `sideEffects: false`, `@crud-api/source` condition, `conformance` declaration).
- [ ] `test/support.ts`: env variables, skip reason, run page creation and trash, sweep of old run pages.

### Task 2: Client, rate limiter, JSON (D279, D280)
- [ ] Fake-backed tests: bucket pacing, `Retry-After` honoured, 529 retried, `public_api_request_blocked` not retried, exhaustion is `INTERNAL`; raw JSON numbers losing precision fail.
- [ ] Live test: a burst of 300 requests completes without an unretried 429.

### Task 3: Values, text, dates, nulls (D282, D283, D285; after Task 0)
- [ ] `values.test.ts`: every ECSON tag and JSON type against every property type: stored, `UNSUPPORTED` or `INVALID_INPUT`, in `prepare`.
- [ ] `values.live.test.ts`: round trip of every accepted value, compared exactly.

### Task 4: Catalog and Collections (D281)
- [ ] Discovery, ambiguity, explicit map, `createCollection`, `listCollections` without system names.
- [ ] Live "catalog changed" test: change a property type between `collection()` and `execute`; the write fails and writes nothing.

### Task 5: Keys and writes (D284, D286; after Task 0 P1)
- [ ] Insert, replace, remove, `findByIds`, composite keys, page-ID keys.
- [ ] `keys.live.test.ts`: 20 parallel inserts of one key, 10 rounds: never two pages, never a success undone; a twin made outside the provider fails reads `INTERNAL`.

### Task U1: `@unquery/notion` 0.2.0 (unquery repository; after Task 0)
- [ ] Worktree `~/repos/lingodata/.worktrees/unquery-notion`, branch `feat/notion`; restore `packages/notion` from `translators-0.1.2`.
- [ ] Rework to `toNotionPrefilter` (D61, D62) with the offline tests of D63; D61 to D64 in unquery's `docs/decisions.md`.

### Task 6: Translator integration (stub until U1 is on unquery's `main`)
- [ ] Until then `src/filter.ts` sends no pre-filter: every `find` reads all candidates, still exact.
- [ ] `prefilter.live.test.ts`: random filters over a mixed dataset; Notion's matches include every `createMatcher` match.

### Task 7: `find` (D287)
- [ ] Exact evaluation, sort, count, offset cursors, the 10,000 cap (fake-backed: `incomplete` fails `UNSUPPORTED`), `sortInMemoryLimit`.

### Task 8: `_meta` (D288)
- [ ] Property round trip, overflow to blocks and back, a Collection without `_meta`, a tampered `_meta`.

### Task 9: Testing harness (D294)
- [ ] `seed`, `snapshot`, `inspectNative`, `provision` from `caseResources`.

### Task 10: System Collections (D289)
- [ ] Databases created on first write, bodies in code blocks, never-created ones read empty.

### Task 11: Own schema (D290)
- [ ] Add, rename, remove; type change and title removal `SCHEMA_INCOMPATIBLE`; values dropped on removal.

### Task 12: Fake Notion
- [ ] Implements the recorded semantics only; the probe suite passes against it with identical results.

### Task 13: Conformance kit (D294)
- [ ] `SKIP_REASONS` with every Notion reason; 0 failed on the full kit; measure the run time and replace the estimate above.

### Task 14: HTTP notebooks
- [ ] Provisioning fixture (databases per notebook Collection, as PostgreSQL's DDL fixture), fixed prefixes, `absentReadsAsNull=true`, `EXPECTED_OUTCOMES` for Notion; run through `crud-api-conformance` or a local runner.

### Task 15: CI
- [ ] `ci.yml` offline; `notion.yml` nightly (probes, live tests, smoke kit), weekly and dispatch (full kit, notebooks), `concurrency` group, sweep of old run pages.

### Task 16: Documentation records
- [ ] README with the required sections: where `_meta` lives, the integration capabilities each feature needs, the run-page layout, limitations (rate limit, volume cap, no snapshots, no atomicity, formatted text); decisions, spec issues, changelog; guide gaps written into `docs/building-a-provider.md`.

### Task 17: Final verification and report
- [ ] Offline suite green on Node, Bun and Deno without `NOTION_TOKEN`; full kit and notebooks green against real Notion; rebased; nothing pushed or published.

## Guide gaps found while planning

1. The guide and the skill assume a Data source in Docker (`scripts/test-db.sh`, service containers, `CRUD_<SOURCE>_URL`, checklist steps 3 and 15); nothing covers cloud-only sources: credentials, a dedicated test workspace, rate-limited run times, cleanup by trash, a nightly or manual CI, or what subset runs per change. D202 is one sentence.
2. It does not say where the plan, the decisions and the spec issues live, or how they are numbered, when the provider itself moves to its own repository (section 3 covers only a translator in another repository).
3. Typed-store drift is "checked in `execute` under the container lock" (4.3); a source without locks gets no guidance.
4. Transactions (4.8) cover sources with and without snapshots, not sources without any transaction: the provider side of `WRITE_PARTIAL` and `WRITE_ATOMIC_STRICT` (`atomic: false`, `WRITE_FAILED`) is not described.
5. Keys (4.4) assume the container enforces uniqueness (a primary key, MongoDB's `_id`); nothing covers a source that assigns its own record IDs and enforces no uniqueness on any field.
6. Filters (3, 4.6): the translator "refuses what it cannot translate exactly", and evaluation after reading is mentioned only for sources without a query language. The hybrid (a superset pre-filter plus exact evaluation, bounded by a source result cap) is not described, nor how a cap such as Notion's 10,000 results relates to principle 4.
7. Undocumented source semantics: the guide never says to settle them empirically before coding, nor to record the observations so a silent change in the source is detected (the probe suite here).
8. No guidance on rate limits and transient unavailability, and Base has no code for them (S114).
9. The Metadata note (and the guide's 4.10, "Notion's created and last edited times") suggests mapping native times that Notion keeps only to the minute (S113).
10. Null versus missing (5.10) covers `NULL` only; values the source cannot tell apart from empty (`""`, `[]`, an unset checkbox read as `false`, a status reset to its default) are not covered.
11. Exact reads of values other tools wrote (formatted rich text): the guide says to fail, but not how that interacts with reading candidates that would not match the filter (a failure caused by stored data unrelated to the answer).
12. The kit assumes cheap test-only provisioning and dropping a case's database; for a cloud source each case costs API requests, the database can only be trashed, and `timedTest` timeouts may need raising.
13. HTTP notebooks are wired into the monorepo (`REFERENCE_PROVIDERS`, `scripts/notebooks-server.ts`, `scripts/run-notebooks.ts`, `EXPECTED_OUTCOMES`); the guide does not say how a provider in its own repository runs them.
14. Schema (4.10): "change a column type only when the change is exact or the column holds no value" needs a read under a lock; nothing covers a source without locks.
15. The skill's checklist step 15 ("path-filtered CI workflow using `scripts/test-db.sh`") cannot apply to a cloud-only provider.
