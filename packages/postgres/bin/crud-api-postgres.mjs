#!/usr/bin/env node

import { setupPostgresCollections } from "@crud-api/postgres";
import pg from "pg";

const USAGE = `usage: crud-api-postgres setup [<table>...] [--schema <name>] [--metadata] [--views-role <role>] [--dry-run]

Adds to the schema what the CRUD API PostgreSQL provider needs and it lacks (nothing else is changed):
  --metadata           the composite types crud_meta_event and crud_meta, and a "_meta" column on each table (D235, D320)
  --views-role <role>  the login role native SQL Views run as (NOSUPERUSER NOBYPASSRLS), USAGE on the schema and
                       SELECT on each table (D243, D321); a new role's password is read from CRUD_VIEWS_PASSWORD
  --schema <name>      the provider's schema (default public)
  --dry-run            print the SQL that would run, change nothing
Without --metadata or --views-role, --metadata. The connection is DATABASE_URL, or the PG* variables of libpq.`;

function parse(argv) {
  const [command, ...rest] = argv;
  if (command !== "setup") return undefined;
  const options = { tables: [], features: [], schema: "public", dryRun: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--metadata") options.features.push("metadata");
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--schema" || arg === "--views-role") {
      const value = rest[++i];
      if (value === undefined || value.startsWith("--")) return undefined;
      if (arg === "--schema") options.schema = value;
      else {
        options.features.push("views");
        options.viewsRole = value;
      }
    } else if (arg.startsWith("--")) return undefined;
    else options.tables.push(arg);
  }
  if (options.features.length === 0) options.features.push("metadata");
  return options;
}

async function main(argv) {
  const options = parse(argv);
  if (options === undefined) {
    console.error(USAGE);
    return 2;
  }
  const password = process.env.CRUD_VIEWS_PASSWORD;
  if (password !== undefined && password !== "") options.viewsPassword = password;
  const url = process.env.DATABASE_URL;
  const pool = new pg.Pool(url === undefined || url === "" ? {} : { connectionString: url });
  try {
    const result = await setupPostgresCollections(pool, options);
    const where = `the schema ${options.schema}`;
    if (options.dryRun) {
      if (result.missing.length === 0) console.log(`${where} has everything; nothing to add`);
      else {
        console.log(`${where} would get:`);
        for (const item of result.missing) console.log(`  ${item.sql};`);
      }
    } else if (result.added.length === 0) console.log(`${where} has everything; nothing was added`);
    else {
      console.log(`${where} got ${result.added.length} item(s):`);
      for (const item of result.added) console.log(`  ${item.kind} ${item.target}`);
    }
    for (const conflict of result.conflicts) console.error(`  conflict: ${conflict.target} is ${conflict.found}, expected ${conflict.expected}; left unchanged`);
    return result.conflicts.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(`crud-api-postgres: ${describe(error)}`);
    return 1;
  } finally {
    await pool.end();
  }
}

/** An error's message; a connection that failed (one error, or an AggregateError per address) names its code and the variables. */
function describe(error) {
  if (!(error instanceof Error)) return String(error);
  const code = error.code ?? error.errors?.[0]?.code;
  if (typeof code === "string" && /^E[A-Z]+$/.test(code)) return `cannot connect to PostgreSQL (${code}); set DATABASE_URL or the PG* variables of libpq`;
  return error.message === "" ? String(error) : error.message;
}

process.exitCode = await main(process.argv.slice(2));
