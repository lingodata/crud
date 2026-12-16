# Idempotent setup for PostgreSQL and MongoDB Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** apply the setup pattern of `docs/building-a-provider.md` section 4.16 (D296) to `@crud-api/postgres` and `@crud-api/mongodb`.

**Architecture:** one exported, idempotent setup function per provider that reads the catalog, computes what is missing and what conflicts, and applies only the missing items (PostgreSQL: in one transaction under the advisory lock `setupMeta` already takes). A `bin` CLI wraps it; `--dry-run` prints the SQL or command of each missing item, so a DBA can run it by hand. PostgreSQL gets `autoSetup` (default false) for the `_meta` column; MongoDB needs nothing in a user's collection, so it gets no `autoSetup`.

**Tech Stack:** TypeScript (Node 24, Bun, Deno), `pg` 8, `mongodb` driver, `node:test`.

**Spec:** `docs/building-a-provider.md` 4.16; reference implementation `packages/notion/src/setup.ts`, `packages/notion/bin/crud-api-notion.mjs`.

## Global Constraints

- Never alter a user's table, collection, type or role silently: only the setup function, the CLI, `autoSetup` or a Collection the provider creates.
- An existing item with the wrong shape (type, column type, role attribute, extra privilege, index, validator) is reported in `conflicts`, never changed; the CLI exits 1 when there are conflicts.
- Idempotent: a second run adds nothing and sends no DDL.
- Credentials from the environment only (`DATABASE_URL` or libpq `PG*` variables; `MONGODB_URL`; a new views role's password from `CRUD_VIEWS_PASSWORD`), never from arguments.
- Decisions numbered from D320 (D308 to D319 reserved for `fix/security-contract`). English in code and docs. Minor versions: `@crud-api/postgres` 0.5.0, `@crud-api/mongodb` 0.6.0.

## Review Focus

1. A table named in the CLI that does not exist: error naming it, nothing applied (all-or-nothing transaction).
2. Two providers running `autoSetup` on the same table at once: one `ADD COLUMN`, no error (advisory lock, catalog read after the lock).
3. `_meta` column of another type, or `crud_meta` of another shape: reported, that item untouched; a conflict does not block the other items (Notion behaviour), and the CLI exits 1. With wrong-shaped types, no `_meta` column is added (it would have the wrong type).
4. Views role that exists as a superuser, or with `INSERT` on a table: reported, no `ALTER ROLE`, no `REVOKE`.
5. A setup error in `autoSetup` (no ownership of the table): `collection()` fails with the PostgreSQL message plus the setup command, not a generic error.

---

### Task 1: PostgreSQL setup function

**Files:**
- Create: `packages/postgres/src/setup.ts`
- Modify: `packages/postgres/src/meta.ts` (export the shape check so `setup.ts` reports a wrong shape instead of throwing), `packages/postgres/src/index.ts`
- Test: `packages/postgres/test/setup.test.ts`

**Interfaces (produces):**
```ts
export type PostgresFeature = "metadata" | "views";
export interface SetupItem { readonly kind: "type" | "column" | "role" | "grant"; readonly target: string; readonly sql: string }
export interface SetupConflict { readonly target: string; readonly found: string; readonly expected: string }
export interface PostgresSetupOptions {
  readonly schema?: string;            // default "public"
  readonly tables?: readonly string[]; // tables to set up (metadata: `_meta` column; views: SELECT grant)
  readonly features: readonly PostgresFeature[];
  readonly viewsRole?: string;         // required with "views"
  readonly viewsPassword?: string;     // only used when the role is created
  readonly dryRun?: boolean;
}
export interface PostgresSetupResult { readonly added: readonly SetupItem[]; readonly missing: readonly SetupItem[]; readonly conflicts: readonly SetupConflict[] }
export async function setupPostgresCollections(pool: Pool, options: PostgresSetupOptions): Promise<PostgresSetupResult>;
export function setupCommand(schema: string, tables: readonly string[], features: readonly PostgresFeature[]): string; // the hint quoted in errors
```
Items per feature: `metadata` = the two `CREATE TYPE` of `meta.ts` when missing, then `ALTER TABLE ... ADD COLUMN "_meta" "schema".crud_meta` per table lacking it. `views` = `CREATE ROLE r LOGIN NOSUPERUSER NOBYPASSRLS [PASSWORD '...']` when missing, `GRANT USAGE ON SCHEMA`, `GRANT SELECT ON` each table lacking it. Conflicts: types of another shape; `_meta` of another type; role superuser or `BYPASSRLS`; role holding `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE` or ownership on a named table. A table that does not exist throws (RangeError) before anything is applied. One transaction, `pg_advisory_xact_lock` with the key `setupMeta` uses, catalog read after the lock. The password is quoted with `escapeLiteral` and never appears in `missing`/`added` (`PASSWORD '***'`).

- [ ] Step 1: tests (`CRUD_POSTGRES_URL` set, else skipped like the other DB tests), each in its own schema dropped after:
  `adds the types and the _meta column`, `second run adds nothing`, `dry run changes nothing and lists the SQL`, `reports _meta of another type and leaves it`, `reports types of another shape`, `missing table throws and applies nothing`, `creates the views role with USAGE and SELECT` (role name unique per run, dropped after), `reports a superuser views role and an INSERT grant without changing them`, `concurrent setups add the column once` (two `Promise.all` calls).
- [ ] Step 2: run, see them fail. `CRUD_POSTGRES_URL=$(scripts/test-db.sh postgres url) node --conditions=@crud-api/source --test packages/postgres/test/setup.test.ts`
- [ ] Step 3: implement; `setupMeta` becomes a call of `setupPostgresCollections` with `features: ["metadata"]` and no tables (one code path).
- [ ] Step 4: run, pass; run `packages/postgres/test/meta.test.ts` too.
- [ ] Step 5: commit `feat(postgres): idempotent setup of the _meta types, column and views role (D320, D321)`.

### Task 2: PostgreSQL errors, `autoSetup` and CLI

**Files:**
- Modify: `packages/postgres/src/write.ts:56-57` (the `_meta` error quotes `setupCommand`), `packages/postgres/src/views.ts:929-933` (the superuser error quotes the views setup command), `packages/postgres/src/options.ts` (`autoSetup?: boolean`, default false), `packages/postgres/src/provider.ts` (`collection()`), `packages/postgres/src/collections.ts` if the catalog cache needs an invalidation, `packages/postgres/package.json` (`bin`, `files`)
- Create: `packages/postgres/bin/crud-api-postgres.mjs`
- Test: `packages/postgres/test/setup.test.ts` (continued), `packages/postgres/test/provider.test.ts`

**Interfaces (consumes):** `setupPostgresCollections`, `setupCommand` from Task 1.

CLI: `crud-api-postgres setup [<table>...] [--schema <name>] [--metadata] [--views-role <role>] [--dry-run]`. Without `--metadata` or `--views-role`, `--metadata`. Output as Notion's: what was added, or "nothing to add"; dry run prints each item's SQL; conflicts on stderr; exit 0, 1 (conflicts or error), 2 (usage). `autoSetup`: when a data table has no `_meta` column, `collection()` runs the setup for that table with `metadata` and reloads the catalog; a failure rethrows with the setup command appended.

- [ ] Step 1: tests: `a _meta write to a table without the column quotes the setup command` (UNSUPPORTED, REPR_NATIVE_STORAGE, message contains `crud-api-postgres setup`), `autoSetup adds _meta on collection()`, `autoSetup off leaves the table unchanged`, `CLI dry run prints the ALTER and changes nothing` and `CLI adds then reports nothing to add` (spawn `node bin/crud-api-postgres.mjs` with `DATABASE_URL`), `CLI usage error exits 2`.
- [ ] Step 2: fail; Step 3: implement; Step 4: pass, then the whole package and the PostgreSQL kit: `CRUD_POSTGRES_URL=... node --conditions=@crud-api/source --test "packages/postgres/test/**/*.test.ts"`.
- [ ] Step 5: commit `feat(postgres): autoSetup, setup CLI and errors quoting it (D320)`.

### Task 3: MongoDB `@operations` index and setup function

Findings that shape this task (MongoDB needs almost nothing): `_meta` is a plain subdocument, uniqueness comes from the `_id` index, collections are created by the first insert, and validators are written by `applySchema`. What remains:

- the async sweep reads `@operations` with `expiresAt <= now` and today scans the collection: an index `{ expiresAt: 1 }` named `crud_expiresAt` (not TTL: expiration belongs to the async module, a pending operation never expires, ASYNC_RETENTION, S97). An existing index whose first key is `expiresAt` (a user's TTL included) counts as present.
- a validator edited by hand so its `$jsonSchema` no longer is `validatorSchema` of the `@schema` Resource in its `$comment`: reported only.

**Files:**
- Create: `packages/mongodb/src/setup.ts`, `packages/mongodb/bin/crud-api-mongodb.mjs`
- Modify: `packages/mongodb/src/provider.ts` (first `insert` into `@operations` per provider instance: `createIndex` outside any session before the write; a Collection the provider creates, rule 5), `packages/mongodb/src/index.ts`, `packages/mongodb/package.json` (`bin`, `files`)
- Test: `packages/mongodb/test/setup.test.ts`

**Interfaces (produces):**
```ts
export interface MongoSetupItem { readonly kind: "index"; readonly target: string; readonly command: string }
export interface MongoSetupConflict { readonly target: string; readonly found: string; readonly expected: string }
export interface MongoSetupResult { readonly added: readonly MongoSetupItem[]; readonly missing: readonly MongoSetupItem[]; readonly conflicts: readonly MongoSetupConflict[] }
export async function setupMongoDatabase(db: Db, options?: { readonly dryRun?: boolean }): Promise<MongoSetupResult>;
```
CLI: `crud-api-mongodb setup [--db <name>] [--dry-run]`, `MONGODB_URL`, database from the URL path unless `--db`.

- [ ] Step 1: tests (`CRUD_MONGODB_URL`, both topologies): `creates the expiresAt index`, `second run adds nothing`, `dry run creates nothing and lists the command`, `an existing TTL index on expiresAt counts`, `reports a validator that diverged from its @schema Resource`, `the first @operations insert creates the index`, `CLI dry run and add`.
- [ ] Step 2: fail; Step 3: implement; Step 4: pass, then the package and the MongoDB kit on standalone and replica set.
- [ ] Step 5: commit `feat(mongodb): expiresAt index on @operations and setup command (D322)`.

### Task 4: Docs, decisions, versions

**Files:** `docs/building-a-provider.md` 4.16 (drop "Existing providers without it"; name the three implementations), `packages/postgres/README.md` (section "Setting up an existing table": per feature what is needed, the command, the grants the setup itself needs: `CREATE` on the schema for the types, ownership of the table for `_meta`, `CREATEROLE` and grant option for the views role; replace the DBA-only paragraphs, keep the SQL as the manual alternative), `packages/mongodb/README.md` (the index, the command, `createIndex` privilege, why no `autoSetup`), `docs/decisions.md` (D320 PostgreSQL setup and `autoSetup`, D321 views role, D322 MongoDB), `docs/changelog/2026-12-16-provider-setup.md`, versions per Global Constraints, `bun.lock` checked.

- [ ] Step 1: write; Step 2: `bun run verify` and `env -u NOTION_TOKEN bun run verify` green; package tests with both databases; containers down.
- [ ] Step 3: commit `docs: provider setup for PostgreSQL and MongoDB (D320 to D322)`.

## Open points for the author

1. MongoDB: is the index plus the validator report worth a setup function and CLI, or only the automatic index on `@operations` (no CLI, no export)? Recommendation: keep the CLI, because a read-only deployment (no `createIndex` for the app role) needs a way to create it once.
2. PostgreSQL `setup: true` (types created at provider creation) stays as is: it creates the provider's own types, not a change to a user's table, and changing the default would break current users. `autoSetup` covers only the `_meta` column; the views role always needs the CLI or the function (it needs a role name and the tables to expose).
