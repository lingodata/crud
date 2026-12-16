// D322 (building-a-provider 4.16, D296): what the provider needs in a database it did not create. MongoDB needs almost
// nothing (collections come with the first insert, `_meta` is a plain subdocument, validators are written by
// `applySchema`); what remains is an index on `@operations.expiresAt`, so the async sweep (`expiresAt <= now`) does
// not scan the collection. Not a TTL index: expiration belongs to the async module, and a pending operation never
// expires (ASYNC_RETENTION, S97). `setupMongoDatabase` (and the CLI `crud-api-mongodb setup`) also reports, without
// changing it, a validator edited by hand so that it no longer is the one of the `@schema` Resource it keeps.

import { ID_KEY, isPlainObject } from "@crud-api/core";
import { createCodec } from "@ecson/core";
import type { Collection, Db, Document } from "mongodb";
import { serverCode } from "./errors.ts";
import { toResource } from "./keys.ts";
import { isDataCollectionName } from "./names.ts";
import { validatorSchema } from "./schema.ts";

/** The system Collection of async operation states (D198). */
export const OPERATIONS_COLLECTION = "@operations";

/** The name of the index the provider creates on `@operations`. */
export const EXPIRES_INDEX = "crud_expiresAt";

/** The key of that index. */
export const EXPIRES_KEY: Readonly<Document> = Object.freeze({ expiresAt: 1 });

/** MongoDB's codes for a missing collection, a missing privilege, and an index name or key already taken. */
const NAMESPACE_NOT_FOUND = 26;
const UNAUTHORIZED = 13;
const INDEX_OPTIONS_CONFLICT = 85;
const INDEX_KEY_SPECS_CONFLICT = 86;

/** One thing the setup adds, with the `mongosh` command that adds it. */
export interface MongoSetupItem {
  readonly kind: "index";
  readonly target: string;
  readonly command: string;
}

/** Something that exists with another shape than the provider needs: reported, never changed. */
export interface MongoSetupConflict {
  readonly target: string;
  readonly found: string;
  readonly expected: string;
}

export interface MongoSetupOptions {
  /** Report what is missing without changing anything. */
  readonly dryRun?: boolean;
}

export interface MongoSetupResult {
  /** The items added (none in a dry run or when nothing was missing). */
  readonly added: readonly MongoSetupItem[];
  /** The items missing before the run (what a dry run would add). */
  readonly missing: readonly MongoSetupItem[];
  readonly conflicts: readonly MongoSetupConflict[];
}

/** The index the provider needs on `@operations`: there (an index whose first key is `expiresAt`, TTL or not), missing, or its name taken by another key. */
type IndexState = { readonly state: "present" | "missing" } | { readonly state: "taken"; readonly key: Document };

async function expiresIndex(collection: Collection<Document>): Promise<IndexState> {
  let indexes: Document[];
  try {
    indexes = await collection.listIndexes().toArray();
  } catch (error) {
    if (serverCode(error) === NAMESPACE_NOT_FOUND) return { state: "missing" };
    throw error;
  }
  if (indexes.some((index) => Object.keys((index.key ?? {}) as Document)[0] === "expiresAt")) return { state: "present" };
  const taken = indexes.find((index) => index.name === EXPIRES_INDEX);
  return taken === undefined ? { state: "missing" } : { state: "taken", key: taken.key as Document };
}

/**
 * D322: creates the `expiresAt` index on `@operations` unless it is there, outside any session (an index is not part
 * of a transaction's writes). Resolves with whether a retry may help: never rejects, the index only spares the sweep a
 * scan, so a failure must not fail the write it precedes. A missing privilege (a role without `createIndex`) or a
 * name taken by another index is final for the provider instance; `setupMongoDatabase` reports it.
 */
export async function ensureOperationsIndex(db: Db): Promise<boolean> {
  const collection = db.collection(OPERATIONS_COLLECTION);
  try {
    if ((await expiresIndex(collection)).state === "missing") await collection.createIndex(EXPIRES_KEY, { name: EXPIRES_INDEX });
    return false;
  } catch (error) {
    const code = serverCode(error);
    return code !== UNAUTHORIZED && code !== INDEX_OPTIONS_CONFLICT && code !== INDEX_KEY_SPECS_CONFLICT;
  }
}

/** Reads the `@schema` Resource of a `$comment` as the provider does (`$` names unescaped, D204). */
const CODEC = createCodec();

/** Structural equality of plain JSON-like values, member order ignored (the runtime-neutral `isDeepStrictEqual`). */
function sameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameJson(item, b[i]));
  if (isPlainObject(a)) {
    if (!isPlainObject(b) || Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]));
  }
  return Object.is(a, b);
}

/** The validators that keep a `@schema` Resource (`$comment` with the collection's `_id` and a `schema`) and whose `$jsonSchema` is not the one of that schema. */
async function divergedValidators(db: Db): Promise<MongoSetupConflict[]> {
  const conflicts: MongoSetupConflict[] = [];
  // The driver's default decoding (numbers, no BigInt): the documents are printed as JSON.
  for (const info of await db.listCollections({ type: "collection" }).toArray()) {
    if (!isDataCollectionName(info.name)) continue;
    const validator: unknown = (info as { options?: { validator?: unknown } }).options?.validator;
    if (!isPlainObject(validator) || !isPlainObject(validator.$jsonSchema)) continue;
    const comment: unknown = validator.$comment;
    if (!isPlainObject(comment) || comment._id !== info.name) continue;
    let expected: Document | undefined;
    try {
      const schema: unknown = toResource(comment as Document, ID_KEY, CODEC).schema;
      if (!isPlainObject(schema)) continue;
      expected = validatorSchema(schema);
    } catch {
      expected = undefined; // a schema no validator expresses: reported below
    }
    if (expected !== undefined && sameJson(validator.$jsonSchema, expected)) continue;
    conflicts.push({
      target: `${info.name}.validator`,
      found: JSON.stringify(validator.$jsonSchema),
      expected: expected === undefined ? "the $jsonSchema of the @schema Resource it keeps" : JSON.stringify(expected),
    });
  }
  return conflicts;
}

/**
 * D322: adds to `db` what the provider needs and it lacks (the `expiresAt` index on `@operations`) and reports, without
 * changing them, an index named `crud_expiresAt` with another key and a validator that diverged from the `@schema`
 * Resource it keeps. Idempotent: nothing missing, nothing sent.
 */
export async function setupMongoDatabase(db: Db, options: MongoSetupOptions = {}): Promise<MongoSetupResult> {
  const missing: MongoSetupItem[] = [];
  const conflicts: MongoSetupConflict[] = [];
  const target = `${OPERATIONS_COLLECTION}.${EXPIRES_INDEX}`;
  const index = await expiresIndex(db.collection(OPERATIONS_COLLECTION));
  if (index.state === "missing") {
    const command = `db.getCollection(${JSON.stringify(OPERATIONS_COLLECTION)}).createIndex(${JSON.stringify(EXPIRES_KEY)}, ${JSON.stringify({ name: EXPIRES_INDEX })})`;
    missing.push(Object.freeze({ kind: "index", target, command }));
  } else if (index.state === "taken") conflicts.push({ target, found: JSON.stringify(index.key), expected: JSON.stringify(EXPIRES_KEY) });
  conflicts.push(...(await divergedValidators(db)));
  if (options.dryRun === true || missing.length === 0) return { added: [], missing, conflicts };
  await db.collection(OPERATIONS_COLLECTION).createIndex(EXPIRES_KEY, { name: EXPIRES_INDEX });
  return { added: missing, missing, conflicts };
}
