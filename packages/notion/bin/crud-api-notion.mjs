#!/usr/bin/env node
// crud-api-notion: sets up an existing Notion database for the features the provider offers (D292): adds the
// missing columns, never changes an existing one, prints what it added.
//
//   crud-api-notion setup <database-url-or-id> [--id] [--metadata] [--status] [--provenance] [--dry-run]
//
// The integration token comes from NOTION_TOKEN. Without a feature flag, every feature is set up.

import { NotionClient, setupNotionCollection } from "@crud-api/notion";

const USAGE = `usage: crud-api-notion setup <database-url-or-id> [--id] [--metadata] [--status] [--provenance] [--dry-run]

Adds to the database the columns the CRUD API Notion provider needs and it lacks (nothing else is changed):
  --id           the "ID" column (unique_id): the Resource IDs become its numbers (D280)
  --metadata     the Metadata columns: created and last edited time and user, _meta.version, _meta.hash, _meta.events (D284)
  --status       _meta.status (the status feature of the Metadata extension)
  --provenance   _meta.ancestor and _meta.origin (the provenance members)
  --dry-run      print what would be added, change nothing
Without a feature flag, every feature is set up. The token is read from NOTION_TOKEN.`;

const FLAGS = { "--id": "id", "--metadata": "metadata", "--status": "metadataStatus", "--provenance": "metadataProvenance" };

function main(argv) {
  const [command, target, ...rest] = argv;
  if (command !== "setup" || target === undefined || rest.some((arg) => !(arg in FLAGS) && arg !== "--dry-run")) {
    console.error(USAGE);
    return 2;
  }
  const token = process.env.NOTION_TOKEN;
  if (token === undefined || token === "") {
    console.error("crud-api-notion: NOTION_TOKEN is not set");
    return 2;
  }
  const features = rest.filter((arg) => arg in FLAGS).map((arg) => FLAGS[arg]);
  const dryRun = rest.includes("--dry-run");
  const client = new NotionClient({ token });
  return setupNotionCollection(client, target, { features: features.length === 0 ? Object.values(FLAGS) : features, dryRun }).then(
    (result) => {
      const where = `the database ${result.databaseId} (data source ${result.dataSourceId})`;
      if (dryRun) {
        console.log(result.missing.length === 0 ? `${where} has every column; nothing to add` : `${where} would get: ${result.missing.map((c) => `${c.name} (${c.type})`).join(", ")}`);
      } else if (result.added.length === 0) console.log(`${where} has every column; nothing was added`);
      else {
        console.log(`${where} got ${result.added.length} column(s):`);
        for (const column of result.added) console.log(`  ${column.name} (${column.type})`);
        if (result.added.some((column) => column.type === "unique_id")) console.log("  note: the Resource IDs of this Collection are now the numbers of the ID column (D280)");
      }
      for (const conflict of result.conflicts) console.error(`  conflict: ${conflict.column.name} exists with the type ${conflict.type}, not ${conflict.column.type}; left unchanged`);
      return result.conflicts.length === 0 ? 0 : 1;
    },
    (error) => {
      console.error(`crud-api-notion: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    },
  );
}

process.exitCode = await main(process.argv.slice(2));
