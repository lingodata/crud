// The MongoDB provider of the reference Server the HTTP notebooks run against (scripts/notebooks-server.ts,
// `--provider mongodb`). It lives here, outside the published files, so the driver stays a dependency of this
// package only: the root scripts import this module lazily and never import `mongodb` themselves.
import { randomBytes } from "node:crypto";
import { MongoClient } from "mongodb";
import { createMongoProvider, type MongoProvider } from "../src/index.ts";

/** The prefix of the databases the reference Server creates (`crud_notebooks_` and 12 hex characters). */
export const NOTEBOOKS_PREFIX = "crud_notebooks_";

export interface MongoReferenceStorage {
  readonly provider: MongoProvider;
  /** The fresh database the provider uses. */
  readonly database: string;
  /** Drops the database, then closes the client even if the drop failed. */
  release(): Promise<void>;
}

/**
 * Connects to the MongoDB server at `url` and creates the provider of a fresh database, with implicit Collections
 * (the notebooks seed through POST) and its own system Collections. A failure after connecting releases what it made.
 */
export async function startMongoProvider(url: string): Promise<MongoReferenceStorage> {
  const client = await MongoClient.connect(url);
  const database = `${NOTEBOOKS_PREFIX}${randomBytes(6).toString("hex")}`;
  const release = async (): Promise<void> => {
    try {
      await client.db(database).dropDatabase();
    } finally {
      await client.close();
    }
  };
  try {
    return { provider: await createMongoProvider({ client, database, implicitCollections: true }), database, release };
  } catch (error) {
    await release().catch(() => {}); // the creation error is the one to report
    throw error;
  }
}

/** The names of the databases of the MongoDB server at `url` that start with `prefix`, sorted. */
export async function databasesNamed(url: string, prefix: string): Promise<string[]> {
  const client = await MongoClient.connect(url);
  try {
    const { databases } = await client.db().admin().listDatabases({ nameOnly: true });
    return databases.map((d) => d.name).filter((name) => name.startsWith(prefix)).sort();
  } finally {
    await client.close();
  }
}
