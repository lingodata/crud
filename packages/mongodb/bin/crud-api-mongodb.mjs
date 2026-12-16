#!/usr/bin/env node

import { setupMongoDatabase } from "@crud-api/mongodb";
import { MongoClient } from "mongodb";

const USAGE = `usage: crud-api-mongodb setup [--db <name>] [--dry-run]

Adds to the database what the CRUD API MongoDB provider needs and it lacks (nothing else is changed):
  the index { expiresAt: 1 } named crud_expiresAt on @operations, read by the async sweep (D322)
and reports, without changing it, a validator that no longer is the one of the @schema Resource it keeps.
  --db <name>  the database (default: the one in the path of MONGODB_URL)
  --dry-run    print the command that would run, change nothing
The connection is MONGODB_URL.`;

function parse(argv) {
  const [command, ...rest] = argv;
  if (command !== "setup") return undefined;
  const options = { dryRun: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--db") {
      const value = rest[++i];
      if (value === undefined || value === "" || value.startsWith("--")) return undefined;
      options.db = value;
    } else return undefined;
  }
  return options;
}

/** The database in the path of a connection string, if any (`mongodb://host1,host2/<db>?...`). */
function databaseOf(url) {
  const match = /^mongodb(?:\+srv)?:\/\/[^/]*\/([^?]+)/.exec(url);
  return match === null ? undefined : decodeURIComponent(match[1]);
}

async function main(argv) {
  const options = parse(argv);
  const url = process.env.MONGODB_URL ?? "";
  const database = options?.db ?? databaseOf(url);
  if (options === undefined || database === undefined) {
    console.error(USAGE);
    return 2;
  }
  if (url === "") {
    console.error("crud-api-mongodb: MONGODB_URL is not set");
    return 1;
  }
  let client;
  try {
    client = await MongoClient.connect(url);
    const result = await setupMongoDatabase(client.db(database), { dryRun: options.dryRun });
    const where = `the database ${database}`;
    if (options.dryRun) {
      if (result.missing.length === 0) console.log(`${where} has everything; nothing to add`);
      else {
        console.log(`${where} would get:`);
        for (const item of result.missing) console.log(`  ${item.command}`);
      }
    } else if (result.added.length === 0) console.log(`${where} has everything; nothing was added`);
    else {
      console.log(`${where} got ${result.added.length} item(s):`);
      for (const item of result.added) console.log(`  ${item.kind} ${item.target}`);
    }
    for (const conflict of result.conflicts) console.error(`  conflict: ${conflict.target} is ${conflict.found}, expected ${conflict.expected}; left unchanged`);
    return result.conflicts.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(`crud-api-mongodb: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    await client?.close();
  }
}

process.exitCode = await main(process.argv.slice(2));
