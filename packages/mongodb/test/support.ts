import { randomBytes } from "node:crypto";
import { MongoClient } from "mongodb";

/** The URL of the MongoDB server the integration tests run against (`CRUD_MONGODB_URL`), if any. */
export function mongoUrl(): string | undefined {
  const url = process.env.CRUD_MONGODB_URL;
  return url === undefined || url === "" ? undefined : url;
}

/** Why the integration tests are skipped: set when no server URL is given. */
export const skipReason: string | undefined = mongoUrl() === undefined ? "CRUD_MONGODB_URL not set" : undefined;

let shared: Promise<MongoClient> | undefined;
const registered = new Set<string>();

/** The client shared by the tests of the process (each test file calls `cleanup` at its end), created on the first call; close it with `close()` once the file's tests are done (Deno's node:test has no `after`). */
export function connect(): Promise<MongoClient> {
  const url = mongoUrl();
  if (url === undefined) return Promise.reject(new Error(skipReason));
  shared ??= MongoClient.connect(url).catch((error: unknown) => {
    shared = undefined;
    throw error;
  });
  return shared;
}

/** Closes the shared client, if one was created. */
export async function close(): Promise<void> {
  const pending = shared;
  shared = undefined;
  if (pending !== undefined) await (await pending).close();
}

/** A new database name (`crud_test_` and 12 hex characters), registered to be dropped by `dropDatabases`. */
// The client parameter is unused on purpose: it ties the name to a connection in the signature, as the brief fixes it.
export function freshDatabase(_client: MongoClient): string {
  const name = `crud_test_${randomBytes(6).toString("hex")}`;
  registered.add(name);
  return name;
}

/** Drops every database registered by `freshDatabase`; a name is forgotten only once its drop succeeded, failures are rethrown after all drops settled. */
export async function dropDatabases(client: MongoClient): Promise<void> {
  const names = [...registered];
  const results = await Promise.allSettled(
    names.map(async (name) => {
      await client.db(name).dropDatabase();
      registered.delete(name);
    }),
  );
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
  if (errors.length > 0) throw new AggregateError(errors, `could not drop ${errors.length} of ${names.length} test databases`);
}

/** End of a test: drops the registered databases, then closes the client even if a drop failed. */
export async function cleanup(client: MongoClient): Promise<void> {
  try {
    await dropDatabases(client);
  } finally {
    await close();
  }
}
