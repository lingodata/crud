// D322 (building-a-provider 4.16, D296): what the provider needs in a database it did not create. MongoDB needs almost
// nothing (collections come with the first insert, `_meta` is a plain subdocument, validators are written by
// `applySchema`); what remains is an index on `@operations.expiresAt`, so the async sweep (`expiresAt <= now`) does
// not scan the collection. Not a TTL index: expiration belongs to the async module, and a pending operation never
// expires (ASYNC_RETENTION, S97).

import type { Collection, Db, Document } from "mongodb";
import { serverCode } from "./errors.ts";

/** The system Collection of async operation states (D198). */
export const OPERATIONS_COLLECTION = "@operations";

/** The name of the index the provider creates on `@operations`. */
export const EXPIRES_INDEX = "crud_expiresAt";

/** The key of that index. */
export const EXPIRES_KEY: Readonly<Document> = Object.freeze({ expiresAt: 1 });

/** MongoDB's codes for a missing collection and for a missing privilege. */
const NAMESPACE_NOT_FOUND = 26;
const UNAUTHORIZED = 13;

/** Whether `collection` has an index whose first key is `expiresAt` (any direction, TTL or not: it serves the sweep). */
export async function hasExpiresIndex(collection: Collection<Document>): Promise<boolean> {
  try {
    const indexes = await collection.listIndexes().toArray();
    return indexes.some((index) => Object.keys((index.key ?? {}) as Document)[0] === "expiresAt");
  } catch (error) {
    if (serverCode(error) === NAMESPACE_NOT_FOUND) return false;
    throw error;
  }
}

/**
 * D322: creates the `expiresAt` index on `@operations` unless an index with that first key exists, outside any session
 * (an index is not part of a transaction's writes). Resolves with whether a retry may help: never rejects, the index
 * only spares the sweep a scan, so a failure must not fail the write it precedes. A missing privilege (a role without
 * `createIndex`) is final for the provider instance; the setup command creates the index once with another role.
 */
export async function ensureOperationsIndex(db: Db): Promise<boolean> {
  const collection = db.collection(OPERATIONS_COLLECTION);
  try {
    if (!(await hasExpiresIndex(collection))) await collection.createIndex(EXPIRES_KEY, { name: EXPIRES_INDEX });
    return false;
  } catch (error) {
    return serverCode(error) !== UNAUTHORIZED;
  }
}
