# 2026-12-16: provider setup for PostgreSQL and MongoDB

## Summary

The setup pattern of `docs/building-a-provider.md` 4.16 (D296), first built for Notion, now covers `@crud-api/postgres` and `@crud-api/mongodb`: an exported, idempotent function and a `bin` command that add only what a provider needs and a database it did not create lacks, report what exists with another shape without changing it, and print the SQL or command in a dry run. Not published: the coordinator integrates and publishes.

## Code changes

- **PostgreSQL setup (D320).** `packages/postgres/src/setup.ts`: `setupPostgresCollections`, `setupCommand`, `POSTGRES_FEATURES`. The `_meta` types and column in one transaction under the advisory lock `setupMeta` already took (now a call of the same function); conflicts reported, never changed. `bin/crud-api-postgres.mjs` (`setup [<table>...] [--schema] [--metadata] [--views-role] [--dry-run]`, `DATABASE_URL` or the `PG*` variables). The option `autoSetup` (default `false`) adds the `_meta` column from `collection()`. The `_meta` write error quotes the command.
- **Views role (D321).** The `views` feature creates the login role of native SQL Views (`NOSUPERUSER NOBYPASSRLS`, password from `CRUD_VIEWS_PASSWORD`, masked in the output) and grants `USAGE` and `SELECT`; a superuser role or one with write privileges or ownership is reported. The superuser error of Views quotes the command.
- **MongoDB (D322).** `packages/mongodb/src/setup.ts`: the first insert into `@operations` creates `{ expiresAt: 1 }` named `crud_expiresAt` (no TTL, outside any session, never failing the write); `setupMongoDatabase` and `bin/crud-api-mongodb.mjs` (`setup [--db] [--dry-run]`, `MONGODB_URL`) create it for deployments whose application user cannot, and report a validator that diverged from its `@schema` Resource.
- **Docs.** Guide 4.16 names the three implementations; the PostgreSQL README gets "Setting up an existing schema", the `autoSetup` option and the setup in the `_meta`, privileges and role sections; the MongoDB README gets "Setup"; decisions D320 to D322.

## Versions

`@crud-api/postgres` 0.5.0, `@crud-api/mongodb` 0.6.0. None published.

## Tests

2026-12-16, local containers of `scripts/test-db.sh`, Node: PostgreSQL package and kit 1287 passed, 0 failed; MongoDB standalone 1279 passed, 0 failed, 23 skipped; MongoDB replica set 1300 passed, 0 failed, 2 skipped. The new `setup.test.ts` files also pass on Bun and Deno. `bun run verify` and `env -u NOTION_TOKEN bun run verify` (without the database variables), 2026-12-16: exit 0 both; Node 8775 passed, 0 failed, 186 skipped; Bun 8775 passed, 0 failed; Deno 4512 passed, 0 failed, 184 ignored; memory notebooks 1797 tests, 0 failures, with assigned IDs 1793 tests, 0 failures.

## Pending

1. Publish `@crud-api/postgres` 0.5.0 and `@crud-api/mongodb` 0.6.0 after the integration.
