# @crud-api/notion

`@crud-api/notion` is the Notion provider of the CRUD API reference implementation: the provider contract of `@crud-api/core` over Notion databases, through the public Notion API (`Notion-Version: 2026-12-01`). Each Collection is a data source of a database, each Resource a page of it and each Field a property of the same name, typed by Notion; nothing is ever stored as a document in a text property.

Notion is a cloud-only Data source: there is no server to start, every request spends the integration's rate limit (3 per second), and the API has no transactions and no locks. The provider follows the author's rulings for it (2026-12-14): Resource IDs are always Notion's; a query runs in Notion exactly as asked or fails `UNSUPPORTED`, never evaluated or sorted in memory; `_meta` lives in properties the provider names, and it never adds them to a user's database silently.

ESM only, requires Node 24 or later (also runs on Bun and Deno). Apache-2.0. Not published yet (0.1.0 is the first release; the coordinator publishes).

## Install

```sh
npm install @crud-api/core @crud-api/notion @ecson/core
```

`@ecson/core` is a peer dependency. There is no Notion SDK: the provider uses the global `fetch` (or the `fetch` option).

## Usage

```ts
import { createCrudServer } from "@crud-api/core";
import { createNotionProvider } from "@crud-api/notion";

const provider = await createNotionProvider({
  token: process.env.NOTION_TOKEN!, // an internal integration's secret, read from the environment
  parent: "2a3b4c5d-...", // the page whose child databases are the Collections
});
const server = createCrudServer({ provider });
const result = await server.execute({ operation: "get", collection: "books", id: "42" });
```

The integration must be connected to the parent page (and so to every database under it) in Notion's "Connections" menu. Each child database of `parent` is a Collection named by the database's title; the `collections` option maps Slugs to database or data source IDs by hand and wins over the discovery. The data source's properties are read again at the start of every operation (one request), because property types and select options change in Notion without notice.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `token` | required | The integration's secret. Never logged. |
| `parent` | none | The page under which Collections are found and created. Optional when `collections` maps every Collection and nothing is created. |
| `collections` | `{}` | Slug to database or data source ID; wins over the databases under `parent`. |
| `fetch`, `baseUrl` | global `fetch`, `https://api.notion.com/v1` | For tests and proxies. |
| `requestsPerSecond` | `3` | Requests are evenly paced below this rate (D280). Lower it when other software shares the integration. |
| `maxRetries` | `5` | Retries of a 429, 529 or failed request, waiting at least `Retry-After`, then exponential backoff. Exhausted retries throw an `Error` (`INTERNAL`). |
| `name` | `"notion"` | Provider name. |
| `count` | `true` | Matched Count on `find`, by paging through every match. |
| `offset` | `true` | Offset pages. |
| `cursor` | `true` | Cursor pages. |
| `maxLimit` | none | Largest page served; above it a `RangeError`, never a truncated page. |
| `defaultLimit` | none | Page size suggested when the Client sends none; above `maxLimit` it is a `RangeError` (D264). |
| `implicitCollections` | `false` | Databases created on the first `create`, under `parent`, with the ID and Metadata columns and no Field. |
| `systemCollections` | `true` | `@schema`, `@operations` and `<slug>/@views` as databases under `parent` (D289). |
| `sortFields` | `true` | Sorting by Fields, only where Notion's order is the spec's (D287). |
| `operators` | the core set | UnQuery operators declared; each condition runs in Notion exactly or fails `UNSUPPORTED` (D302). |
| `metadataColumns` | `true` | Databases the provider creates get the Metadata columns (D288). |
| `autoSetup` | `false` | Add the columns a feature needs to an existing database on first use (D296). |
| `testing` | `false` | The testing harness (`provider.testing`), for the conformance kit. |
| `failWrites` | none | Simulates the failure of one Resource's write (WRITE_PARTIAL), as `@crud-api/memory`. |

## Capabilities

`ids: { clientIds: false, generator: "provider", kinds: ["string"] }`; `projection: false` (every property is read, the core applies the Projection); `sort: { fields: true, nullsLowest: true }`; `transactions: false`; `conditionalWrite: false`; `queryFormats: []`; `nativeTypes: ["$date", "$plaindate"]` (`NOTION_NATIVE_TAGS`). No Collection is atomic: a write on several Resources that fails midway is partial (WRITE_PARTIAL).

## Values

Each property type holds one model type and receives only values of it; any other value is `UNSUPPORTED` in `prepare` (rule REPR_NATIVE_STORAGE), before anything is written (D282). There is no downgrade: no Notion property holds a plain JSON value, so objects, nested arrays and ECSON tags outside the table are `UNSUPPORTED`.

| Property type | Model type | Notes |
| --- | --- | --- |
| `title`, `rich_text` | string | Plain text objects, split every 2000 UTF-16 code units, at most 100 objects (200,000 characters); longer strings `UNSUPPORTED`. `\r`, control characters other than `\t` and `\n`, U+2028, U+2029 and lone surrogates `UNSUPPORTED` (Notion drops or rewrites them). Formatted text another tool wrote reads back as its plain text. |
| `url`, `email`, `phone_number` | string or `null` | `""` is `UNSUPPORTED` (Notion refuses it); `null` round-trips. Lengths 2000, 200 and 200. |
| `select`, `status` | string | An option of the data source, spelled exactly (Notion matches names case-insensitively and trimmed, so anything else is `UNSUPPORTED`). New options are added in Notion, never by a write or a schema write (D305). |
| `multi_select` | array of strings | Distinct option names, at most 100, order kept. |
| `number` | number | Finite doubles other than `-0`. Integers beyond 2^53 are not held exactly. |
| `checkbox` | boolean | |
| `date` | `$plaindate` or `$date` | A date-only `start` without `end`, or a datetime at a whole minute (Notion drops seconds), written in UTC. `$zoneddatetime`, ranges and `time_zone` are not stored; a stored range fails on read. One date property may hold both kinds, so its values read per page. |
| `created_time`, `last_edited_time` | `$date` | Read-only, used for `_meta` (below). |
| `unique_id` | the Resource ID | See Resource IDs. |
| `formula`, `rollup`, `button`, `created_by`, `last_edited_by` | never a Field | Computed or users; `created_by` and `last_edited_by` give `_meta` authors. |
| `relation` to a Collection of the provider | `$rel` | `{ collection, id }` (or `null`) when Notion limits it to one page, `{ collection, ids }` otherwise; see Relationships (D306). |
| `people`, `files`, `place`, `verification`, a `relation` to another data source | never a Field | Not mapped in this version; a page holding a value there cannot be read. |

The ECSON codec is the Server's (design 6.4): `$date` and `$plaindate` values are the codec's classes.

## Empty values

Notion has no "missing" value for most types, so the provider reads what Notion stores (D285): empty text is `""`, an empty `multi_select` is `[]`, an unset `checkbox` is `false`, an unset `status` is its default option, and `number`, `select`, `date`, `url`, `email` and `phone_number` read `null` when empty (rule FIELDS_MISSING_AS_NULL). Writes follow: `null` is accepted only on the types that store it (`number`, `select`, `date`, `url`, `email`, `phone_number`); a `null` text, `multi_select`, `checkbox` or `status` is `UNSUPPORTED`, since it would read back as something else. A Resource written without a Field clears its property, which then reads back as the empty value of its type, as a PostgreSQL column left out reads `null` (D231): a declared deviation, ruled by the author (S115), so a text Field is never missing. `""` round-trips on text (author ruling 5). The kit runs with `absentReadsAsNull` (D248).

## Resource IDs

Every ID is Notion's (author ruling 1; D284). A data source with a `unique_id` property keys by it: `_id` is its number in decimal (`"42"`), or `PREFIX-42` when the property has a prefix. Without one, `_id` is the page ID in lowercase dashed form. A create with an `_id` fails `NEGOTIATION` (rule RES_NO_IDS) in the core; composite keys are not offered. A property named `_id` is reserved and left empty, so a database created with the title column `_id` (what the provider creates) shows its pages by their ID column (D298).

Databases the provider creates get an `ID` column of type `unique_id`; for a user's database, see "Setting up an existing database". Pages in the trash are not found and never listed; `remove` moves pages to the trash (the API has no permanent delete).

## Sorting

Native or `UNSUPPORTED` (author ruling 2; D287), only where Notion's order is exactly the spec's: `number` descending (Notion puts empties last, the spec's `nullsLowest` descending); `checkbox` in both directions; `_meta.events.created.timestamp` and `_meta.events.updated.timestamp` in both directions. Everything else is `UNSUPPORTED` (rule SORTING_TYPES): `number` ascending (Notion puts empties last, the spec first), text, `select`, `status`, `multi_select`, `url`, `email`, `phone_number` (a collation or the option order), `date` (date-only and datetime values mix), and `_id` descending or before another key (numeric against string order). Several keys: each must be native. The ID column ascending is always appended as the tie-breaker, so pages are stable; the `_id` ascending key the core puts last (SORTING_DEFAULT) is that column, so without a sort a listing comes in Notion's numeric ID order (D301).

## Pagination and counts

Offset and cursor pages read Notion's pages (100 results each) in order and skip; Matched Count pages through every match, so `count: true` on a large Collection costs one request per 100 pages. A query whose result reaches Notion's cap of 10,000 fails `UNSUPPORTED` rather than answering with part of it. Pages of one listing are separate reads: a write between two of them is visible, as on a MongoDB standalone server.

## Filters

Native or `UNSUPPORTED` (rule PROVIDER_EXACT_OR_FAIL, author ruling 2): `prepare` translates the filter into a Notion filter from the request and the catalog alone, or fails; nothing is ever filtered in memory (D302 to D304).

| Property | What translates |
| --- | --- |
| `checkbox`, `select`, `status` | Any condition: it is decided on each possible value and becomes `equals` or `does_not_equal` the options it accepts (refused where Notion's loose option matching could confuse two options). |
| `multi_select` | Conditions on its elements (`contains` each matching option); `size`, `elemMatch` and whole-array comparisons are `UNSUPPORTED`. |
| `number` | `eq` (a number or `null`), the four orders, and their negations (`ne`, `nin`, `not`), where an empty number matches the complement. |
| `title`, `rich_text`, `url`, `email`, `phone_number` | Under the collation `notion` only (Notion ignores case and trailing spaces): `eq`, `in`, `like` as equals, contains, starts with or ends with (no `_`, no text between two `%`); `""` under any collation but `case-accent-insensitive`. Orders are `UNSUPPORTED`. Declare the Field with `"collation": "notion"` in the schema (D303). |
| `date` | `null` and not `null` only (Notion mixes date-only and datetime values). |
| `_id` | `eq` with a `unique_id` column; nothing with page IDs (D304). |
| relation | `exists` only (D306). |
| `_meta` | `UNSUPPORTED`. |

`not` is pushed down to the conditions and fails where Notion cannot state the complement exactly; a filter needing compound filters more than two levels deep, or more than 100 conditions in one, fails (Notion's limits). A Field the data source has no property for is missing in every Resource.

## Transactions

None: Notion has no transactions and no locks. `transactions: false`, `conditionalWrite: false`, every Collection `atomic: false`. A property retyped or removed in Notion between the catalog read and the write makes Notion refuse the write (a plain `Error`, `INTERNAL`), never a coercion.

## Writes

`insert` is one `POST /v1/pages` per Resource with every property the provider owns; `replace` reads the page first and sends nothing when nothing changed (an unchanged `PATCH` would move `last_edited_time`, which is `_meta.events.updated`), otherwise one `PATCH` with every property, the left-out ones cleared; `remove` sets `in_trash: true`.

## System Collections

`@schema`, `@operations` and `<slug>/@views` are databases of those names under `parent`, created on the first write (D289). A system document is a page whose title is the document's `_id` and whose body holds the document's canonical ECSON JSON in one code block (a `block` property keeps the block's ID for replaces); reads cost one extra request per document. Lookups by ID and whole listings only; the extensions' other queries on system Collections are `UNSUPPORTED` for now. System Collections are left out of `listCollections`.

## Where `_meta` lives

The Metadata extension's `_meta` is stored in properties of the data source the provider names (author ruling 3; D288), never inside a Field:

| Member | Property | Type |
| --- | --- | --- |
| `_meta.events.created` | any `created_time` and `created_by` property (found by type) | native |
| `_meta.events.updated` | any `last_edited_time` and `last_edited_by` property (found by type) | native |
| `_meta.version` | `_meta.version` | `number` |
| `_meta.hash` | `_meta.hash` | `rich_text` |
| `_meta.events` (the other events, plus `reason` and `comments` of `created` and `updated`) | `_meta.events` | `rich_text`, canonical ECSON JSON |
| `_meta.status` (the status feature) | `_meta.status` | `rich_text` |
| `_meta.ancestor`, `_meta.origin` (provenance) | `_meta.ancestor`, `_meta.origin` | `rich_text` |

`created` and `updated` come from Notion's own times and users: at minute precision, and the author is the Notion user or integration that wrote the page (S113). A property named `_meta`, or a `_meta.<member>` of another type, is reserved and never used. Databases the provider creates get these columns (`metadataColumns`). A Collection without a column Metadata needs fails `UNSUPPORTED` before writing, naming every missing column and quoting the setup command.

Edits made in Notion by hand move `_meta.events.updated` but not `_meta.version` or `_meta.hash`, so the stored hash no longer covers the Resource read (S116, open question 3 of the plan): `_meta` reads as stored.

## Setting up an existing database

The provider never adds columns to a user's database silently (D296). What each feature needs, and how to add it:

| Feature | Columns |
| --- | --- |
| Resource IDs as numbers (`id`) | `ID` (`unique_id`). Without it, IDs are page IDs. |
| Metadata (`metadata`) | `Created time` (`created_time`), `Created by` (`created_by`), `Last edited time` (`last_edited_time`), `Last edited by` (`last_edited_by`), `_meta.version` (`number`), `_meta.hash`, `_meta.events` (`rich_text`) |
| Metadata status (`metadataStatus`) | `_meta.status` (`rich_text`) |
| Metadata provenance (`metadataProvenance`) | `_meta.ancestor`, `_meta.origin` (`rich_text`) |

```sh
NOTION_TOKEN=... npx crud-api-notion setup <database-url-or-id> [--id] [--metadata] [--status] [--provenance] [--dry-run]
```

The command adds exactly the missing columns (one data source update) and prints what it added; a column with the right name and a wrong type is reported as a conflict and left unchanged; `--dry-run` prints what would be added. Without a feature flag every feature is set up. The same function is exported as `setupNotionCollection(client, id, { features, dryRun })`, with `missingColumns(catalog, features)` for the pure check, and the `autoSetup` option runs it on first use. The setup needs the integration to have "Update content" on the database.

## Integration permissions

An internal integration with "Read content", "Update content" and "Insert content", connected to the parent page (which shares every database under it). "Read user information" is not needed: `_meta` authors are user IDs. Creating databases (explicit or implicit creation, the system Collections) needs the parent page to be shared with the integration; the setup command needs "Update content" on the database.

## Own schema and Views

Every data source types its properties, so every data Collection has its own schema (`ownSchema`), derived from its properties: each Field with its `dbType` (the property type), the JSON type it reads as, its options as `enum`, its collation (`notion` for text, `exact` for options and `_id`), and no other Field. Notion has no transactions and `@schema` is a database of its own, so a schema write cannot change a data source together with the schema: it is accepted only when the data source already is what it describes (a derived schema always is), and changes nothing in Notion (D305). Add, remove or retype a property, or add an option, in Notion (or with the setup command), then derive the schema again. `viewFormats` is empty: the API has no query language worth a native View format, and the provider never saves a Notion view (D291).

## Relationships

A relation property whose related data source is a Collection of the provider is a `$rel` Field (D306): one reference (`id`, or `null` when empty) when the relation is limited to one page, a list (`ids`, `[]` when empty) otherwise. The provider translates between Resource IDs and the page IDs Notion stores, looking every referenced Resource up before writing anything, so a reference to a Resource that does not exist fails `INVALID_INPUT` (REL_VALIDATE), a declared deviation: Notion holds references to existing pages only, while the spec accepts them without `validate`. Relations are made in Notion (D305); filters on them are `UNSUPPORTED` but `exists`, and they never sort.

## Conformance

The kit (`packages/notion/test/conformance.test.ts`, `NOTION_TOKEN` and `NOTION_TEST_DATABASE_ID` set) runs live against Notion, under one run page of the shared test database that is trashed at the end. By default it runs the smoke subset, the first case of every rule code; `NOTION_KIT=full` runs every case (an hour or more at the live rate; manual dispatch and releases). It runs with `assignedIds` (D299): the fixtures are seeded without their `_id` and the IDs Notion assigns stand for the vectors'. Measured on 2026-12-15, smoke subset of 165 cases: 41 passed, 0 failed, 124 skipped, 230 requests, 0 retries. These numbers predate the filters, the own schema and the relations (D302 to D307); a new run is pending, and the table below is the one of that run.

A case is skipped only for a configuration or content Notion cannot honour, each with its reason (`SKIP_REASONS` in `test/kit-config.ts`); the run fails on any other skip:

| Reason | Smoke |
| --- | --- |
| `nativeTypesIncluding`: a tag Notion has no property type for | 33 |
| `assignedIds`: the case writes an ID of its own, names a View like a fixture, holds a `$rel` or a composite key, or depends on an ID's value (D299, D284) | 26 |
| `schema`: the in-memory `dbType` vocabulary (D149) | 16 |
| `operators`: a filter Notion could not run (on 2026-12-15 every filter; now only those D302 to D304 refuse) | 11 |
| `nestedValue`: an object or a nested array (D282) | 7 |
| `ownSchema: false`: every Notion data source types its properties (D290) | 6 |
| `untypedValue`: a value no property holds exactly (D282) | 6 |
| `compositeKey`: a composite key (D284) | 5 |
| `pipeline`: the in-memory pipeline format (D287) | 4 |
| `generator`: `generator: "core"` or an expected core-format ID (D284) | 3 |
| `transactions: true` (D286) | 2 |
| `idKinds` (D284), `lateWarnings: true`, `mixedTypes` (D282), `nativeTypes` (D282), `nonStringArray` (D282) | 1 each |

The HTTP notebooks run against the reference Server on this provider with `bun run notebooks:notion` (same variables), with assigned IDs (D300). The Server provisions the database of a data Collection from the first POST of Resources into it, typed from those Resources, as a user would design it (D307). Measured on 2026-12-16, one notebook at a time: relationships 22 cases, all skipped (the shared fixture holds a URL reference and one to a missing Resource, which a relation property cannot hold, D306); schema 6 of 7 skipped (a schema write cannot create a data source, D305); metadata 34 cases, 13 passed, 18 failed only on `_meta.events` (the fixtures' past times against Notion's own, D288, S113), 3 skipped (a Client ID, an `exact` text filter). Views, async and base are not measured again yet. Each case is listed with its reason in `EXPECTED_OUTCOMES.notion` of `scripts/run-notebooks.ts`. CI (`.github/workflows/notion.yml`) runs the offline tests on every change and the live probes, tests and smoke kit on dispatch and weekly (D293).

## Probes

`bun packages/notion/probes/run.ts` records Notion's actual behaviour (text matching, sort order of empties, dropped seconds, option matching, the 10,000 cap...) in `probes/results/latest.json`; `--check` fails when Notion changed. The decisions above cite the probes as P1 to P18 (`docs/superpowers/plans/2026-12-14-notion-provider.md`).

## Limitations

- Filters run only where Notion evaluates them exactly: text under the `notion` collation, dates by emptiness only, relations and `_meta` not at all (D302 to D306); sorting is native on a few types only (D287).
- No transactions, no atomic multi-Resource writes, no conditional writes; no locks, so a property changed in Notion between the catalog read and a write fails the write.
- Rate limit: 3 requests per second per integration; a `count` or a large page costs one request per 100 results; a query reaching 10,000 results fails.
- Values Notion would silently change are refused instead: `-0`, seconds in datetimes, `""` in `url`, `email` and `phone_number`, control characters in text, options spelled differently.
- A missing text Field reads back as `""` (S115, a declared deviation); edits made in Notion by hand do not move `_meta.version` or `_meta.hash` (S116).
- People, files, rollups, places, verification properties and relations to data sources outside the provider are not mapped; a page holding a value in one cannot be read.
- A schema write never changes a data source (D305); a reference to a missing Resource fails even without `validate` (D306); Views have no native format.
- Two databases with one title under `parent` make `collection()` fail as ambiguous.

## Conformance declaration

`conformance` declares the CRUD Base specification `0.4.0` with the ten Base operations and no extension.

```ts
import { conformance } from "@crud-api/notion";
```

## License

Apache 2.0. Copyright 2026 Gustavo Gondim. See [LICENSE](LICENSE).
