# `@crud-api/notion` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:executing-plans (or superpowers:subagent-driven-development) to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status:** revised on 2026-12-14 with the author's rulings (below) and the results of Task 0 (probes against real Notion, "Probe results" below). Implementation starts at Task 1.

**Goal:** a provider `@crud-api/notion` (`packages/notion`) that stores Resources in Notion data sources and runs every CRUD API operation on them exactly or fails `UNSUPPORTED`, with the filter translator `@unquery/notion` 0.2.0 back in the unquery repository (exact translation or refusal). Conformance kit: 0 failed, every skip justified; HTTP notebooks: 0 failures; both against real Notion.

**Architecture:** Notion is a typed store (properties of fixed types) with no transactions, no unique constraints on user data, no locks, no `not` in filters, text filters that ignore case, trailing spaces and Unicode normalization, a 10,000-result cap per query and a rate limit of about 3 requests per second shared with the author's workspace. The Resource ID is always Notion's (a `unique_id` property or the page ID), so the source guarantees uniqueness. A query runs natively as asked or fails: `@unquery/notion` translates the filter into an equivalent Notion filter, the provider sends the sort only where Notion's order is exactly the spec's for that property type, and anything else fails `UNSUPPORTED` statically, from the request and the catalog alone; there is no evaluation or sorting in memory. Matched Count and pages come from paging through Notion's own results. Writes go one page per request, never atomic across Resources (`WRITE_PARTIAL`). Columns a feature needs (the ID column, the native time and author columns, `_meta.*`) are never added silently: the operation fails naming them, and a setup function and CLI add them. The probe suite recorded how Notion behaves where its documentation is silent; it runs again on a schedule to catch silent changes.

**Tech Stack:** TypeScript (ESM, Node 24, Bun, Deno), plain `fetch` against the Notion REST API pinned to `Notion-Version: 2026-12-01` (no SDK), `@crud-api/core`, `@crud-api/conformance`, `@unquery/core`, `@unquery/notion`, `node:test` through `test-support`'s `timedTest`.

**Spec pointers:** Base `RES_NO_IDS`, `SUB_WITH_IDS`, `REPR_NATIVE_STORAGE`, `REPR_DOWNGRADE`, `FIELDS_MISSING_AS_NULL` ruling (S105), S106, S107, S108, `WRITE_ATOMIC_STRICT`, `WRITE_PARTIAL` (its table names Notion), `SORTING_*`, `ID_*`; Metadata `META_FIELD` (S109; its note names Notion), `META_DOC_HASH` (S111), `META_EVENT_*`; Schema `SCHEMA_SOURCE_APPLY`, `SCHEMA_NO_META_FIELD`; Views `VIEW_QUERY_READ_ONLY` (S110); Relationships `REL_FIELD` (S99). Guide: `docs/building-a-provider.md`; peers: the [PostgreSQL plan](2026-12-10-postgres-provider.md) and the [MongoDB plan](2026-12-08-mongodb-provider.md).

## Ruled on 2026-12-14 (relayed by the coordinator, binding)

1. **IDs (approved).** The Resource ID is always Notion's: the `unique_id` property when the database has one, otherwise the page ID. No uniqueness protocol of the provider's own. Client IDs on create fail as Base says for a Server that does not accept them: `NEGOTIATION` (`RES_NO_IDS`), which the core already raises when `capabilities.ids.clientIds` is false. Databases created outside the provider work with the page ID.
2. **Filters and sorting (final, second ruling).** A query runs natively as asked or fails `UNSUPPORTED` (`PROVIDER_EXACT_OR_FAIL`), statically from the request alone: no opt-in, no evaluation or sorting in memory, no `sortInMemoryLimit`. Sorting is native only when Notion's order is exactly the spec's order for that property type. Matched Count and pagination by paging through Notion's own results are fine. `@unquery/notion` exposes exactly what it can translate natively and refuses the rest (unquery D53 standard). The provider never saves a Notion view or any other object to filter. (The first ruling's opt-in `queryEvaluation: "provider"` was withdrawn the same day.)
3. **`_meta` and ID columns.** NOTION2 concerns long or rich text content only. `_meta` lives in properties named `_meta.<member>` (`_meta.version` number, `_meta.hash` text, others as needed); `created` comes from `created_time` and `created_by`, `updated` from `last_edited_time` and `last_edited_by`; the milliseconds Notion drops are accepted if the README says so. The provider proposes and automates the columns, never altering a user's database silently: (a) an operation needing columns a Collection lacks fails with an error naming every missing column and its type and pointing to the setup command; (b) an exported idempotent `setupNotionCollection` and a CLI `crud-api-notion setup <database-url-or-id> [--metadata] [--id]` (token from `NOTION_TOKEN`) add exactly the missing columns and print what they added; (c) a provider option `autoSetup` (default false) adds them on first use; (d) databases the provider creates get them automatically. Without the Metadata columns the extension is not offered for that Collection (S109).
4. **Repository (approved).** D202 does not apply: the provider stays in the monorepo (`packages/notion`). CI: offline tests and the fake on every relevant push (path-filtered); real-Notion probes, kit and notebooks on manual dispatch and on a schedule, with the repository secret `NOTION_TOKEN` and variable `NOTION_TEST_DATABASE_ID`; without the secret the runs skip with a notice.
5. **Empty text (approved).** Writing `""` to a text property is accepted and an empty text property reads back as `""` (verified by the coordinator: Notion stores `[{ content: "" }]` as `[]`); writing `null` to a text property is `UNSUPPORTED` (it would read back as `""`), stated in the README. Other property types: empty reads `null`; checkbox and status missing on a write are `INVALID_INPUT`; unless the probes show otherwise.
7. **Setup as a family pattern.** The setup function, CLI, `autoSetup` and automatic setup of created Collections become a recommended part of every provider, written into `docs/building-a-provider.md` and the skill checklist; the guide names the providers that lack it (MongoDB, PostgreSQL), changed separately.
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

## Text collation (ruled on 2026-12-14, spec change on branches `spec/collation`)

The author approved a spec change instead of refusing text filters: the Schema gets a `collation` keyword (Collection level, default for text Fields, and Field level) whose values are UnQuery's named collations `exact` (default, code points), `case-insensitive`, `case-accent-insensitive`, or a native collation named by the provider; UnQuery gets a per-condition modifier (`@collate` in JSON, `COLLATE "..."` in SQL, a `~` value prefix in query strings for case-insensitive). Providers honor a named collation exactly or fail `UNSUPPORTED`.

For Notion (D297, implemented after the core and Schema change lands on `main` and this branch is rebased):

1. The derived schema of every database declares `"collation": "notion"` at Collection level: Notion's native text comparison (P2: ignores case and trailing spaces, treats NFC and NFD as equal, keeps accents).
2. Plain text conditions (`eq`, `ne`, `in`, `nin`, and `like` where a Notion operator matches the pattern: `contains`, `starts_with`, `ends_with`) run natively under `notion` on title, rich_text, url, email and phone_number; `eq ""` keeps the `is_empty` translation (P2: `equals ""` is no condition).
3. Any other collation on a Notion text Field (the `~` shortcut, `exact`, `@collate` with another name, a `@schema` write asking a non-`notion` collation) fails `UNSUPPORTED`.
4. Text sorting stays `UNSUPPORTED`: Notion's order (P17) is not describable by the `notion` collation (it orders digits numerically, `9` before `10`, and puts empty text last in both directions, while `""` is the lowest string).
5. Until then, text filters are `UNSUPPORTED` (D287), and the tasks that do not depend on collation go ahead.

## Probe results (Task 0, 2026-12-14)

`packages/notion/probes/run.ts` (162 requests, under 4 minutes at 2 requests per second); observations in `packages/notion/probes/results/latest.json`. Each finding names the probe and the decision it drives.

1. P1 Read after write holds: created, updated and trashed pages, and a property just added, are visible to the next query.
2. P2 Text filters are not exact: `equals`, `contains`, `starts_with`, `ends_with` on title, rich_text and url ignore case (`equals "abc"` matches `ABC`), `equals "ABC "` matches `ABC` (trailing spaces ignored), `equals` with NFD text matches NFC text. `equals ""` is no condition at all (matches every page). select `equals` validates the option name case-sensitively and fails 400 on an unknown name.
3. P3 Negative conditions (`does_not_equal`, `does_not_contain`) match empty values on every type tested (rich_text, select, multi_select, number); `is_empty` matches `""` and empty text alike; `is_empty: false` is a 400.
4. P4 Text: the 2000 limit counts UTF-16 code units; several text objects read back as sent and join exactly; leading and trailing spaces, `\t`, emoji, NFD, U+007F, U+FEFF, U+FFFE are kept; `\r\n` becomes `\n`, and `\r`, U+0000, U+0001, U+000B, U+2028 and lone surrogates are dropped silently. `[{ content: "" }]` reads back as one empty object (title: `[]`, per the coordinator); `[]` reads `[]`; both are `""`. Annotations come back on read.
5. P5 Numbers: finite doubles round-trip exactly (`1e308`, `5e-324`, `0.30000000000000004`); `-0` becomes `0`; integers beyond 2^53 are rounded silently (only doubles are ever sent).
6. P6 Dates: datetimes are truncated to the minute (`10:11:12.345Z` reads `10:11:00.000+00:00`); the offset is kept; `time_zone` is converted to an offset and dropped; date-only values and ranges round-trip; year 0001 accepted. One date property holds date-only and datetime values side by side.
7. P7 select writes match an existing option case-insensitively and trim spaces (`"b"` stored as `B`, `" a "` as `a`): silent coercions. Commas are a 400. multi_select keeps order and drops duplicates silently; empty reads `[]`.
8. P8 status: `null` and an unset status both read the default option (`Not started`); an unknown option is a 400; `is_empty` matches nothing. Default options on creation: Not started, In progress, Done.
9. P9 Two levels of `and`/`or` pass, three fail 400 (NOTION1); 100 items per compound pass, 101 fail.
10. P10 Property names `_meta.version`, `a.b`, `$x`, `@y`, `c/d`, 200 characters, and `name` next to `Name` are accepted; database titles `@schema` and `items/@views` are accepted, and two databases with one title coexist.
11. P11 A property retyped in Notion converts its values (number 1 to text `"1"`); a write with the old type fails 400 ("expected to be rich_text"); a write to a removed property fails 400. Never a coercion of the write.
12. P12 `""` on url, email and phone_number is a 400; their values keep case.
13. P13 A database inside a row page of the shared database works; trashing the run page takes its databases along; a trashed page is absent from queries and `GET` returns it with `in_trash: true`; an unset checkbox reads `false`; native times read at whole minutes.
14. P14 `unique_id` is assigned on create (1, 2, ...), added later it numbers existing pages, one per data source (a second is a 400), and `unique_id equals n` filters exactly.
15. P15 A `PATCH` with unchanged values moves `last_edited_time`.
16. P16 No 429 was observed at 2 requests per second.
17. P17 Native sort order: text and title sort by a collation (case-insensitive, `9` before `10`, `ä` after `a`, empty last in both directions); numbers numerically with empties last in both directions; dates mix date-only and datetime values by instant, empties last; checkbox `false` before `true`; select by option order in the schema; `unique_id` numerically; created time by instant. Ties follow Notion's own order.
18. P18 number `equals` is exact on doubles (`0.30000000000000004` matches, `0.3` does not); number ranges exclude empties. date `equals "2026-12-14"` matches datetimes of that day; `equals "2026-12-14T00:00:00Z"` matches the date-only value; `before` a datetime matches date-only values; datetime `equals` at a non-midnight minute matches only datetimes of that minute. multi_select `contains` is membership.

## Global Constraints

- Work in worktree `~/repos/lingodata/.worktrees/crud-notion` (branch `feat/notion`); never push, publish or tag; rebase on `main` before reporting. Everything written in English.
- Binding author rules: NOTION1 (at most 2 levels of `and`/`or`), NOTION2 (long or rich text content in page blocks, never in a text property), and the rulings above.
- Family principles (guide section 2): never match more than asked, never approximate, fail explicitly and early, refusals never depend on stored data (volume caps allowed: the 10,000-result cap), results do not depend on the provider, no capability declarations outside responses, do not force extensions.
- `prepare` is pure and synchronous: request, options and the catalog snapshot only. `lateWarnings` stays false.
- Reads are exact: values decoded from Notion's raw JSON text (numbers checked for precision loss); a stored value without an exact host form fails `UNSUPPORTED` naming the Resource.
- The token is never printed, logged or committed: tests read `NOTION_TOKEN` from the environment (locally `set -a; . ~/.config/lingodata/notion.env; set +a`), error messages never include request headers.
- Integration tests run only with `NOTION_TOKEN` and `NOTION_TEST_DATABASE_ID` set, otherwise skip with the reason `NOTION_TOKEN not set`. Each run creates one row page in the test database, creates its databases inside it and trashes it at the end. Runs are economical: the shared rate limit also serves the author's workspace.

## Review Focus

1. **Exact native translation.** A Notion condition is emitted only where the probe results prove it equivalent to the UnQuery condition (text filters never are, P2; dates mixing date-only and datetime values never are, P18); everything else fails `UNSUPPORTED` in `prepare`. Test: unquery's comparison of each emitted filter (through a model of Notion built from the probe results) with `createMatcher`, and `filter.live.test.ts` comparing real Notion's matches with `createMatcher` on a mixed dataset (Tasks U1, 6).
2. **Silent coercions of Notion.** Dropped control characters and `\r`, `-0`, seconds of datetimes, `time_zone`, select names matched case-insensitively and trimmed, multi_select duplicates, a `null` status: each fails `UNSUPPORTED` (or `INVALID_INPUT`) in `prepare` (Task 3, P4 to P8).
3. **Empty values.** `""` round-trips on text; `null` and a missing Field on text are refused; empty reads `null` elsewhere; the kit's `absentReadsAsNull` agrees (Tasks 3, 13).
4. **Sort order and caps.** Native sorting only where P17 shows Notion's order equals the spec's (D287's table), everything else `UNSUPPORTED`; a query reaching 10,000 results fails `UNSUPPORTED` (never a truncated result); 429 and 529 retried after `Retry-After` (Tasks 2, 7).
5. **Stale catalog.** A property changed in Notion between `collection()` and `execute` makes the write fail, never write through a stale mapping (Task 4, P11).

## Open questions (author)

1. **The kit and notebooks with IDs Notion assigns (D294).** Almost every vector seeds fixtures with fixed `_id`s (`"a"`, `"b"`) and compares them; with ruling 1 no Notion Collection can hold them, so the kit would skip nearly everything. Suggested: a kit minor (D214) with an `assignedIds` option: `testing.seed` returns, per Collection, the ID Notion assigned to each fixture; the engine replaces each fixture `_id` by its assigned ID in the request and the expected result, and the cases whose outcome depends on the ID's value (sorting by `_id`, ranges on `_id`, ID format rules, Client IDs) skip with the reason `assignedIds`. The notebooks get the same treatment through variables. Alternative: run only the cases without fixture IDs (a few dozen). **Done (2026-12-15): D299 (kit) and D300 (notebooks), `@crud-api/conformance` 0.15.0; the fixtures are seeded one at a time and the assigned IDs read from the snapshots, so `testing.seed` keeps its signature.**
2. **Missing text Field on a write (S115; Client-visible).** By ruling 5 an empty text property reads `""`, so a Resource written without a text Field (a full write leaving it out, a Merge Patch removing it) would read back with `""`. Suggested: refuse it as `null` is refused, `INVALID_INPUT` (REPR_NATIVE_STORAGE, `data.id`), the same outcome as checkbox and status, and the kit compares through that rule.
3. **Edits made in Notion and `_meta` (S116).** A user editing a page in Notion changes `last_edited_time` (so `updated`) but not `_meta.version` or `_meta.hash`; the stored hash then no longer covers the Resource read (META_DOC_HASH). Suggested: the provider recomputes `_meta.hash` on read when `last_edited_time` is later than the time the provider wrote (kept in `_meta.written`, a date property) and increments `_meta.version` on the next write; until ruled, the README states the limitation and `_meta` reads as stored.

4. **Ascending sorts on nullable properties (Client-visible).** Notion puts empty values last in both directions (P17), so a number sorted ascending is `UNSUPPORTED` under ruling 2. Suggested: allow it as two native queries paged in sequence, the empties (`is_empty`) first and then the rest sorted ascending, both with `unique_id` as tie-breaker; nothing is evaluated or sorted in memory, but it is a composition the ruling does not name. Only for a single sort key (plus `unique_id`), and only when the added `is_empty` condition keeps the filter within two levels.

## Decisions taken by this plan

Numbered in crud's sequence. Decisions that depend on a probe say which.

- **D279 Package and client.** `@crud-api/notion` 0.1.0 in `packages/notion` (D202 does not apply, ruling 4), depending on `@crud-api/core`, `@unquery/core`, `@unquery/notion`; `@crud-api/conformance` dev. No Notion SDK: a small `fetch` client pinned to `Notion-Version: 2026-12-01`, so rate limiting, retries and raw JSON decoding stay under the provider's control on Node, Bun and Deno. Options: `token`, `parent` (a page ID where the provider creates databases), `collections` (Slug to data source ID, optional), `fetch`, `requestsPerSecond` (default 3), `maxRetries`, `autoSetup` (default false; D296), `implicitCollections` (default false). A `bin` `crud-api-notion` (D296).
- **D280 Rate limiting and retries.** One token bucket for all requests and one for queries, both at `requestsPerSecond`, in order. 429 and 529 wait at least `Retry-After` (or `additional_data.retry_after`), then exponential backoff with jitter up to `maxRetries`; `public_api_request_blocked` never retried. Exhausted retries throw a plain `Error` (`INTERNAL`); S114 proposes a Base code.
- **D281 Collections and catalog.** A Collection is a data source; its Slug is the data source name. Discovery lists the child databases of `parent` and their data sources; the `collections` option overrides it. Two data sources with one name make `collection()` fail (ambiguous; P10 shows Notion allows it). The snapshot is read again at the start of each operation (one `GET /v1/data_sources/{id}`), because select options and property types change in Notion without notice and a stale option list would fold a filter to the wrong constant. `collection(slug)` caches the catalog snapshot: property IDs, names, types, options, the `unique_id` property, the `_meta.*` properties, a fingerprint. Without locks, drift is caught by Notion: writes key properties by ID with type-shaped payloads, so a retyped or removed property rejects the write (P11; the 400 becomes `INTERNAL` "catalog changed"). `createCollection` (and `implicitCollections` when on) creates a database under `parent` with a title property `Name`, the `ID` `unique_id` property and, with Metadata, the columns of D288 (ruling 3 (d)).
- **D282 Value mapping (REPR_NATIVE_STORAGE, REPR_DOWNGRADE; P4 to P8, P12).** Each property type reads back as one model type and receives only values of it; anything else is `UNSUPPORTED` in `prepare` (`data.field`). No downgrade: no Notion property holds any plain JSON value (S107), so objects, nested arrays and ECSON tags outside the list are `UNSUPPORTED`.
  - string: title and rich_text (D283); url, email, phone_number (`null` allowed, `""` `UNSUPPORTED` since Notion refuses it, P12; length 2000, 200, 200); select (an option of the snapshot spelled exactly, P7: Notion matches names case-insensitively and trims, so a new or differently spelled name is `UNSUPPORTED`; new options come through the schema); status (an option of the snapshot spelled exactly).
  - number: number, finite doubles other than `-0` (P5).
  - boolean: checkbox.
  - array of strings: multi_select, distinct options of the snapshot spelled exactly, at most 100, order kept (P7).
  - `$plaindate`: a date-only `start` without `end`; `$date`: a datetime `start` at a whole minute (seconds and milliseconds zero, P6), written in UTC, read from any offset. `$zoneddatetime`, ranges and `time_zone` are not stored (P6: Notion drops `time_zone`); a stored range fails on read. A date property may hold both kinds (P6), so its values read as `$plaindate` or `$date` per page: the one property type exception, which is why D287 refuses filters and sorts on date properties.
  - read-only (writing them is `UNSUPPORTED`): created_time and last_edited_time as `$date`, formula results; the `unique_id` is `_id` (D284).
  - unsupported in v1 (reads fail unless projected out): people, files, relation, rollup, verification, place, button, created_by, last_edited_by (except as `_meta` authors, D288).
  - native tags (`NOTION_NATIVE_TAGS`): `$date`, `$plaindate`.
- **D283 Text (NOTION2, ruling 5; P4).** A string goes into title or rich_text as plain text objects without annotations or links, split every 2000 UTF-16 code units (never inside a surrogate pair) up to 100 objects; longer strings are `UNSUPPORTED` (long text belongs in page blocks, a later body mapping). Strings holding `\r`, U+0000 to U+001F other than `\t` and `\n`, U+2028, U+2029 or lone surrogates are `UNSUPPORTED` (Notion drops or rewrites them, P4). `""` writes `[]`; empty text reads `""`; `null` is `UNSUPPORTED`. Reads join the text objects only when all carry default annotations and no link, mention or equation; text formatted in Notion fails `UNSUPPORTED` naming the Resource (reading `plain_text` would drop the formatting).
- **D284 Resource IDs (ruling 1).** The data source's `unique_id` property, when it has one, gives `_id` as a string: the number in decimal (`"42"`) or `PREFIX-42` with a prefix; otherwise `_id` is the page ID in lowercase dashed form. `capabilities.ids = { clientIds: false, generator: "provider", kinds: ["string"] }`, so a create with an `_id` fails `NEGOTIATION` (`RES_NO_IDS`) in the core; composite keys are not offered (a key must be Notion's). The `_id` Field is read-only and never a property of its own. `findByIds`: with `unique_id`, a query `unique_id equals n` (exact string check after reading); with page IDs, `GET /v1/pages/{id}` checked for the Collection's data source and not trashed. Adding an `ID` column to an existing database (D296) changes every Resource ID of that Collection from the page ID to the number (Notion numbers the existing pages, P14); the setup command warns about it and the README says so. Implemented with `kinds: ["string"]` only: page IDs are served in dashed form, not as `uuid-hex`.
- **D285 Empty values (ruling 5; P4, P7, P8, P13).** One module, `src/nulls.ts`. Text (title, rich_text): empty reads `""`; `null` `UNSUPPORTED`, a missing Field refused (open question 2; until ruled, `INVALID_INPUT`). multi_select: empty reads `[]` (P7), so `null` is `UNSUPPORTED` and a missing Field refused as text. checkbox (unset reads `false`, P13) and status (unset and `null` read the default option, P8): `null` `UNSUPPORTED`, missing `INVALID_INPUT` (`data.id`). Other types (number, select, date, url, email, phone_number): empty reads `null` (FIELDS_MISSING_AS_NULL); `absentReadsAsNull` in the kit. Implementation (2026-12-15): a Field a Resource leaves out clears its property and reads back as the empty value of its type (`""`, `[]`, `false`, the default status option), as a PostgreSQL column left out reads `null` (D231); the refusal above stays as the alternative in open question 2 and S115.
- **D286 Writes.** `insert`: one `POST /v1/pages` with every catalog property the provider owns. `replace`: one `PATCH` with every property (missing ones cleared per D285); since an unchanged `PATCH` moves `last_edited_time` (P15), with Metadata on the provider reads the page first and sends nothing when nothing changes (META_EVENT_UPDATED). `remove`: `in_trash: true` (no permanent delete through the API). Queries use `archive_status: "active"`. `transactions` false, `conditionalWrite` false, every Collection `atomic: false`: several-Resource writes follow `WRITE_PARTIAL`, the strict preference makes them `UNSUPPORTED` before writing.
- **D287 `find`: native or `UNSUPPORTED` (ruling 2; P2, P3, P9, P17, P18).** `@unquery/notion` translates the filter exactly or throws, and the provider rethrows `UNSUPPORTED` (`PROVIDER_EXACT_OR_FAIL`) in `prepare`. What translates, per property type (unquery D62):
  - title, rich_text: only `eq ""`/`ne ""` (`is_empty`/`is_not_empty`, exact since empty text is `""`); every other comparison, `like` and `regex` `UNSUPPORTED` (P2) until the `notion` collation lands (D297).
  - url, email, phone_number: only `eq null`/`ne null` (`is_empty`/`is_not_empty`); text comparisons as above.
  - number: `eq`, `ne` (Notion's `does_not_equal` matches empties as UnQuery's `ne` matches `null`, P3), `gt`, `gte`, `lt`, `lte` (empties excluded, P18), `in`/`nin` as `or`/`and` of at most 100; an operand of another type folds to a constant (unquery D56).
  - checkbox: `eq`, `ne`. select, status: `eq`, `ne`, `in`, `nin` with option names; a name absent from the snapshot folds to "matches nothing" (Notion would answer 400). multi_select: `eq` element membership (`contains`), `ne`, `all` (an `and` of `contains`), `eq null` never (empty is `[]`).
  - date: only `eq null`/`ne null`; every comparison `UNSUPPORTED` (P18: date-only and datetime values match across kinds). created_time, last_edited_time: `eq`, `ne`, ranges with `$date` operands (always datetimes, minute values).
  - `_id`: with `unique_id`, `eq`/`ne`/`in`/`nin` on canonical strings (`"42"`, `"TS-42"`; others fold to constants); ranges `UNSUPPORTED` (string order is not numeric order). With page IDs, every `_id` condition `UNSUPPORTED` in `find` (`findByIds` reads by `GET`).
  - `not` only where De Morgan reaches leaves with exact negations; more than two `and`/`or` levels after normalization, or more than 100 items in one compound, `UNSUPPORTED` (NOTION1, P9). Paths into objects or array indexes `UNSUPPORTED`.
  - Sorting (P17), native only where Notion's order equals the spec's: number descending (empties last, which is `nullsLowest` descending); checkbox both directions (never empty, `false` first); created_time and last_edited_time both directions (never empty); `_id` never (numeric versus string order); text, title, url, email, phone, select, status, multi_select and date never (collation, option order, mixed kinds); number ascending never (empties last). Several keys: each key must be native; ties then follow Notion's order, and the provider adds `unique_id` ascending as the last key when the Collection has one (a total order, so pages are stable). Without a Sorting Parameter: `unique_id` ascending when present (SORTING_DEFAULT's "sort by Resource ID" is a SHOULD that string order cannot meet natively; the README says the default order is creation order), else Notion's unspecified order (page-ID Collections: pages may be unstable, documented).
  - Pagination and count: offset cursors (D196) read Notion's pages in order and skip; Notion's `start_cursor` is reused when an offset falls on a page boundary; Matched Count pages through every match. A result reaching 10,000 fails `UNSUPPORTED` (volume cap). `filter_properties` names every property the read needs; `page_size` 100; no Notion view or other object is ever created; pages of one listing are separate reads (no snapshot), documented as MongoDB's standalone limit.
  - The README says plainly: filters and sorts run in Notion exactly as asked or fail; nothing is evaluated or sorted in memory.
- **D288 `_meta` (ruling 3).** Columns: `Created time` (created_time), `Created by` (created_by), `Last edited time` (last_edited_time), `Last edited by` (last_edited_by), `_meta.version` (number), `_meta.hash` (rich_text), `_meta.events` (rich_text, the canonical ECSON JSON of the events other than `created` and `updated` plus their `reason` and `comments`, split into text objects of 2000 characters), and for optional features `_meta.status` (rich_text), `_meta.ancestor` and `_meta.origin` (rich_text, canonical ECSON JSON of the `$rel`). The native columns are found by type, whatever their name. `created` is `{ timestamp: created_time, author: created_by }` and `updated` `{ timestamp: last_edited_time, author: last_edited_by }`, at minute precision; the author is the Notion user or integration ID (README). With Metadata enabled, an operation on a Collection missing any required column fails before any request with `UNSUPPORTED` (REPR_NATIVE_STORAGE) naming every missing column, its type and the setup command (D296), unless `autoSetup` is on; an optional member without its column fails the same way. `_meta.*` properties are excluded from Fields, the own schema and `deriveSchema`. Text edited in Notion that no longer parses fails the read naming the Resource.
- **D289 System Collections.** `@schema`, `@operations` and `<slug>/@views` are databases of those names under `parent` (P10 checks the names), created on first write, with a rich_text `key` property for the control member that names the document and the document's canonical ECSON JSON in code blocks of the page body (system documents are long JSON: NOTION2). Reads cost one extra request per document; system Collections are small. Left out of `listCollections`.
- **D290 Own schema.** Every data source has its own schema (`ownSchema: true`); `dbType` vocabulary: the supported property types of D282. `applySchema` is one `PATCH /v1/data_sources/{id}` (add, rename, remove; removal drops the values, S108); a type change and removing the title are `SCHEMA_INCOMPATIBLE` (without a lock the provider cannot prove a property empty). The `@schema` write follows the `PATCH`, not atomically: the race is documented, as MongoDB's S100. Implementation (2026-12-15): `applySchema` is `UNSUPPORTED` in 0.1.0 (Task 11 pending); `ownSchema: true` is declared, the kit skips `ownSchema: false` cases. Superseded on 2026-12-16 by D305: no transactions, so a schema write is accepted only when the data source already is what it describes, and properties change in Notion.
- **D291 Views.** `viewFormats` stays empty: the API has no Notion query language worth a native View format, and the provider never saves a Notion view (ruling 2).
- **D292 Relationships not offered in v1.** A relation property holds page IDs of one data source only, and a rich_text form needs a design of its own; revisit later. Superseded on 2026-12-16 by D306: a relation property maps to a `$rel` Field (one reference, or `null`, when Notion limits it to one page).
- **D293 Testing and CI (ruling 4).** See "Testing" below.
- **D294 Kit provisioning for Notion (D244; open question 1).** `createProvider(config, testCase)` creates one database per Collection of the case inside the run page, with an `ID` `unique_id`, one property per top-level Field typed from `caseResources(testCase)`, and the `_meta.*` properties when the case uses Metadata; content Notion cannot hold returns `null` with a reason from `PROVISION_REASONS` plus Notion's: `clientIds`, `nullText`, `longText`, `nestedValue`, `nonStringArray`, `untypedNumber`, `requiredCheckbox`. Cases run sequentially through one rate limiter. Until open question 1 is ruled, cases with fixture IDs skip with the reason `clientIds`.
- **D296 Setup of existing databases (ruling 3).** `src/setup.ts` exports `missingColumns(catalog, features)` (pure: `{ name, type }[]`) and `setupNotionCollection(client, databaseOrDataSourceId, { features })`, idempotent: one `PATCH /v1/data_sources/{id}` adding exactly the missing columns, returning what it added; a column with the right name and a wrong type is a conflict it reports and never changes. Features: `id` (`ID`, unique_id) and `metadata` (D288's required columns; `metadataStatus`, `metadataProvenance` for the optional ones). `bin/crud-api-notion.mjs`: `crud-api-notion setup <database-url-or-id> [--id] [--metadata] [--dry-run]`, token from `NOTION_TOKEN`, prints each column added (or that nothing was missing). Errors naming missing columns quote the exact command. `autoSetup: true` runs the same function on the first operation that needs it, under the integration's "update content" capability. Databases the provider creates get the columns of the features enabled.
- **D297 Text collation `notion`.** See "Text collation" above; implemented once the core and Schema change is on `main`.
- **D295 Versions.** `@crud-api/notion` 0.1.0 (first publication: ask the coordinator about burned versions, D247; `npm view` answers 404 on 2026-12-13); `@unquery/notion` 0.2.0 (0.1.0 to 0.1.2 are denied); a kit minor if open question 1 is ruled as suggested.
- **D298 A title property named `_id` (2026-12-15).** The databases the provider creates have their title column named `_id`, so Notion shows pages by their ID; the title property is never a Field and is left empty on writes, and a property named `_id` (or `_meta`, or a `_meta.<member>` of the wrong type) in a user's database is reserved the same way. A Field named `_id` or `_meta` is `UNSUPPORTED`.

### unquery decisions (Task U1, `docs/decisions.md` of unquery)

Superseded on 2026-12-16 by crud D302: the translator lives in the provider (`src/filter.ts`), not in `@unquery/notion`; D61 to D64 below were never recorded in unquery.


- **D61 `@unquery/notion` returns, exact or refuse (overrides D48 for Notion; D53 standard).** `toNotionFilter(filter, { properties, semantics })` returns a Notion filter equivalent to the UnQuery filter or throws `PROVIDER_EXACT_OR_FAIL`/`OPS_UNSUPPORTED_FAIL`/`SEC_LIMITS_FAIL`, from the filter and the property map alone. It starts from tag `translators-0.1.2` (leaf shapes, constant folding, depth check of NOTION1) and keeps its contract; `supportedOperators` lists exactly what it can translate. `not` is translated only where its complement is an exact Notion condition (De Morgan down to leaves with exact negations, P3); a filter needing a third level after normalization fails.
- **D62 Semantics table.** A frozen table per (property type, operator) records whether Notion's condition equals the UnQuery one, from crud's probe results (Task 0); a leaf without an exact entry fails. Changing the table needs new probe results.
- **D63 Tests.** Offline: shapes, depth at most 2, 100 items per compound, refusals, and a comparison of each emitted filter, evaluated by a model of Notion built from the semantics table, with `createMatcher` on random filters and data. Live comparison runs in crud (`filter.live.test.ts`), so unquery holds no Notion secret.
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
- `src/catalog.ts`, `src/collections.ts`, `src/names.ts` (D281); `src/setup.ts`, `bin/crud-api-notion.mjs` (D296); `src/values.ts`, `src/text.ts`, `src/dates.ts`, `src/nulls.ts` (D282, D283, D285); `src/ids.ts` (D284); `src/write.ts` (D286); `src/filter.ts`, `src/find.ts` (D287); `src/meta.ts` (D288); `src/system.ts` (D289); `src/schema.ts` (D290); `src/testing.ts`; `src/provider.ts`; `src/conformance.ts`.
- `probes/*.probe.ts`, `probes/run.ts`, `probes/results/latest.json` (Task 0).
- `test/fake/`, `test/support.ts` (env, run pages), `test/kit-config.ts`, `test/conformance.test.ts`, `test/notebooks-provider.ts`, `*.test.ts`, `*.live.test.ts`.

Root: `.github/workflows/notion.yml`, `scripts/notebooks-server.ts` (`notion` provider), `scripts/run-notebooks.ts` (`EXPECTED_OUTCOMES`), `package.json` (`notebooks:notion`). unquery: `packages/notion/` (Task U1). Docs: `docs/decisions.md`, `docs/spec-issues.md`, the guide gaps, changelog.

## Tasks

Each task test-first: failing test, implementation, commit (`feat(notion): ...`). "Live" tasks need `NOTION_TOKEN`.

### Task 0: Probe suite (done 2026-12-14)
- [x] `probes/lib.ts`, `probes/run.ts`: run page in the test database, databases inside it, trash at the end; observations in `probes/results/latest.json`; `--check` compares with the committed file (volatile fields excluded).
- [x] Results applied above ("Probe results") and in D281 to D287.

### Task 1: Scaffold `packages/notion` (done 2026-12-15, `173e8b0`)
- [ ] Memory's layout (ESM, `engines.node >= 24`, `sideEffects: false`, `@crud-api/source`, `conformance`); `test/support.ts` (env, skip reason, run pages, sweep).

### Task 2: Client, limiter, JSON (D279, D280) (done 2026-12-15, `042b7d6`)
- [ ] Fake-backed: pacing, `Retry-After`, 529, `public_api_request_blocked`, exhaustion `INTERNAL`, precision loss in raw numbers fails.

### Task 3: Values, text, dates, nulls (D282, D283, D285) (done 2026-12-15, `9901925`)
- [ ] `values.test.ts`: every ECSON tag and JSON type against every property type, in `prepare`.
- [ ] `values.live.test.ts`: round trip of every accepted value.

### Task 4: Catalog and Collections (D281) (done 2026-12-15, `9901925`)
- [ ] Discovery, ambiguity, explicit map, `createCollection`, `listCollections` without system names; live "catalog changed" test.

### Task 5: IDs and writes (D284, D286) (done 2026-12-15, `9901925`)
- [ ] `unique_id` and page-ID Collections: insert, replace, remove, `findByIds`; Client IDs `NEGOTIATION`; trashed pages not found.

### Task U1: `@unquery/notion` 0.2.0 (unquery repository; after Task 0) (after the collation ruling) (dropped 2026-12-16: D302, the translator lives in the provider)
- [ ] Worktree `~/repos/lingodata/.worktrees/unquery-notion`, branch `feat/notion`; restore `packages/notion` from `translators-0.1.2`; update to the probe results (D61, D62) with D63's tests.

### Task 6: Translator integration (every filter `UNSUPPORTED` until U1 lands) (done 2026-12-15, `6704a3f`; filters all `UNSUPPORTED`, no live filter test until U1)
- [ ] `filter.live.test.ts`: random filters over a mixed dataset; Notion's matches equal `createMatcher`'s for every translated filter.

### Task 7: `find` (D287) (done 2026-12-15, `aae0ef4`)
- [ ] Translation, the sort table of D287, refusals, count, cursors through Notion's pages, the 10,000 cap (fake).

### Task 8: `_meta` and setup (D288, D296) (done 2026-12-15, `6704a3f`)
- [ ] Properties round trip, events from native times, missing-column errors naming every column, `setupNotionCollection` idempotent, CLI (`--dry-run` offline against the fake), `autoSetup`.

### Task 9: Testing harness (D294) (done 2026-12-15, `aae0ef4`)
- [ ] `seed`, `snapshot`, `inspectNative`, `provision` from `caseResources`.

### Task 10: System Collections (D289) (done 2026-12-15, `aae0ef4`)

### Task 11: Own schema (D290) (done 2026-12-16 as D305: `sourceUnchanged` hook, schema writes that would change the data source fail `UNSUPPORTED` with `SCHEMA_SOURCE_APPLY`)

### Task 12: Fake Notion (probe suite passes against it identically) (done 2026-12-15, `aae0ef4`)

### Task 13: Conformance kit (D294; smoke subset first, full run once) (done 2026-12-15, `52c4bea`: smoke 3 passed, 0 failed, 162 skipped, 116 of them `clientIds`; 22 requests, 0 retries, about 35 s. With `assignedIds` (D299, D301): smoke 41 passed, 0 failed, 124 skipped, 26 of them `assignedIds`; 230 requests, 0 retries, about 10 min)

### Task 14: HTTP notebooks (done 2026-12-15: `test/notebooks-provider.ts`, `--provider notion`, `EXPECTED_OUTCOMES.notion`; measured: 419 cases, 0 failed, 397 skipped for fixtures carrying `_id`, 22 expected skips. With assigned IDs (D300): the same 397 skip because an implicitly created database has no Field property (D281, D282), 22 expected skips, about 75 min)

### Task 14b: Notebooks with provisioned databases (D307) (in progress 2026-12-16)

Measured live, one notebook at a time: relationships (22 cases, all skipped, D306), schema (6 skipped here, D305), metadata (13 passed, 18 failed on `_meta.events` only, D288 and S113, 3 skipped). `EXPECTED_OUTCOMES.notion` lists them by case with their reasons.

- [ ] Pending: views, async and base, still listed as of 2026-12-15 (`NOTION_UNMEASURED_CASES` in `scripts/run-notebooks.ts`); run each alone, then give each case its own reason or remove it.
- [ ] Pending: the full kit (`NOTION_KIT=full`) and the smoke again after D302 to D307, then the README's Conformance table.

### Task 15: CI (`.github/workflows/notion.yml`) (done 2026-12-15, `ea75c8f`)

### Task 16: Documentation records (README: where `_meta` lives and which properties, how to add the ID column, integration capabilities per feature, what runs natively and what fails, the setup command, empty values, limitations; decisions, spec issues, changelog, guide gaps into `docs/building-a-provider.md`) (done 2026-12-15)

### Task 17: Final verification and report (done 2026-12-15: `bun run verify` exit 0 without Notion credentials; Node 8682 passed, 0 failed, 163 skipped; Bun 8682 passed, 0 failed; Deno 4434 passed, 0 failed, 161 ignored; memory notebooks 1797 tests, 0 failures, with assigned IDs 1793 tests, 0 failures)

## Guide gaps found while planning

1. The guide and the skill assume a Data source in Docker (`scripts/test-db.sh`, service containers, `CRUD_<SOURCE>_URL`, checklist steps 3 and 15); nothing covers cloud-only sources: credentials, a shared test workspace, rate-limited runs, cleanup by trash, manual or scheduled CI. D202 also reads as if a cloud-only source must leave the monorepo; the author ruled it does not (a provider is a library).
2. Typed-store drift is "checked in `execute` under the container lock" (4.3); a source without locks gets no guidance.
3. Transactions (4.8) cover sources with and without snapshots, not sources without any transaction: the provider side of `WRITE_PARTIAL` and `WRITE_ATOMIC_STRICT` (`atomic: false`, `WRITE_FAILED`) is not described.
4. Keys (4.4) assume the container enforces uniqueness on a key the Client may choose; nothing covers a source whose only unique keys are assigned by the source (`RES_NO_IDS`, `generator: "provider"`), nor what that does to the kit, whose vectors seed fixed IDs.
5. Filters and sorting (3, 4.6, 4.7): the guide describes an in-memory sort fallback (`sortInMemoryLimit`) as allowed; for Notion the author ruled native or `UNSUPPORTED` only, with no in-memory filtering or sorting. Whether that is the family rule or a Notion choice is not written down.
6. Undocumented source semantics: the guide never says to settle them empirically before coding and record them so a silent change is detected.
7. Rate limits and transient unavailability: no guidance, and Base has no code (S114).
8. The Metadata note (and the guide's 4.10) suggests mapping Notion's native times without saying they are kept to the minute (S113).
9. Null versus missing (5.10) covers `NULL` only; empty values a source cannot tell apart (`""` and empty text, `[]`, an unset checkbox, a status reset to its default) are not covered.
10. Exact reads of values other tools wrote (formatted rich text): failing the read conflicts with reading candidates that would not match the filter.
11. The kit assumes cheap provisioning and dropping a case's database; in a cloud source each case costs requests and can only be trashed.
12. Schema (4.10): a type change "only when the column holds no value" needs a read under a lock.
13. The skill's checklist step 15 cannot apply to a cloud-only provider.
14. Metadata on a source with native times: edits made outside the API move native times without updating version or hash (S116).
15. Columns a feature needs in a user's container (the ID column, `_meta`): the guide says PostgreSQL's DBA adds them, but not that the provider names them in its error, offers an idempotent setup function and CLI, and never adds them silently.
