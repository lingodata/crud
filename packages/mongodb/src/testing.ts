// The `testing` harness (options.testing: true): seeding, state snapshots and native storage inspection for the
// conformance kit (design 10.4), as `testing` of `@crud-api/memory` but over MongoDB, so every member is async.

import { compareResources, CrudError, ID_KEY, idOf, isPlainObject, setKey, tagOf, type CollectionInfo, type KeySpec, type Resource, type ResourceId, type TestHarness } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { ObjectId, type AnyBulkWriteOperation, type Db, type Document } from "mongodb";
import { keyProblem, readId, toResource } from "./keys.ts";
import { isSystemCollection } from "./names.ts";
import { SCHEMA_COLLECTION } from "./schema.ts";
import { escapeName, fromBson, READ_OPTIONS } from "./values.ts";

/** The harness of the MongoDB provider: `seed`, `snapshot` and `inspectNative` always return promises. */
export interface MongoTestHarness extends TestHarness {
  seed(collection: string, resources: readonly Resource[], info?: Partial<Omit<CollectionInfo, "slug">>): Promise<void>;
  snapshot(collection: string): Promise<Resource[] | undefined>;
  inspectNative: (collection: string, id: ResourceId, path: readonly string[]) => Promise<{ readonly ecsonTag: string | null; readonly nativeType: string }>;
}

/** What the harness needs from the provider that owns it. */
export interface TestingDeps {
  readonly db: Db;
  /** Whether the provider has transactions: a Collection is `atomic` only then. */
  readonly transactions: boolean;
  readonly generator: "core" | "provider";
  readonly nativeTypes: ReadonlySet<string>;
  readonly systemCollections: boolean;
  /** The in-process Collection options (declared ones, and the `info` of `seed`): the provider reads its keys from it too. */
  readonly registry: Map<string, CollectionInfo>;
  /**
   * The Server's codec, from the last executed primitive (design 6.4). Decision: before any primitive ran the provider
   * passes a default codec with the BSON types (memory uses the plain default), so that fixtures with BSON values seed
   * and read back; IDs of composite keys seeded before and after the first primitive may thus be formatted by different codecs.
   */
  readonly codec: () => Codec;
  /** The MongoDB document of a Resource under its key (the provider's `storedRow`), without Warnings. */
  readonly documentOf: (resource: Resource, key: KeySpec, codec: Codec) => Document;
  readonly exists: (slug: string) => Promise<boolean>;
  /** The documents that may hold a Resource ID (`idFilter`). */
  readonly filterOf: (id: ResourceId, key: KeySpec, codec: Codec) => Document;
  /** D199: the `@schema` Resources kept in validators (`SchemaSource.resources`), and keeping one there on `seed` (`SchemaSource.keep`). */
  readonly schema: {
    readonly resources: (codec: Codec) => Promise<Map<ResourceId, Resource>>;
    readonly keep: (document: Document) => Promise<boolean>;
  };
}

const SIMPLE = Object.freeze({ locale: "simple" });

/** The value at `path` of a stored document, and how it was reached (one step per path segment): array index or member. */
function walk(document: Document, path: readonly string[]): { value: unknown; steps: ({ index: number } | { member: string })[] } {
  let value: unknown = document;
  const steps: ({ index: number } | { member: string })[] = [];
  for (let i = 0; i < path.length; i++) {
    const segment = path[i] as string;
    if (Array.isArray(value) && /^(0|[1-9][0-9]*)$/.test(segment) && Number(segment) < value.length) {
      steps.push({ index: Number(segment) });
      value = value[Number(segment)];
      continue;
    }
    const member = escapeName(segment);
    if (isPlainObject(value) && Object.hasOwn(value, member)) {
      steps.push({ member });
      value = value[member];
      continue;
    }
    throw new Error(`inspectNative: no value at ${path.slice(0, i + 1).join(".")}`);
  }
  return { value, steps };
}

export function createTestHarness(deps: TestingDeps): MongoTestHarness {
  const { db, registry } = deps;

  /** The info `seed` leaves for a Collection: the registered one with `info` over it; refused values throw before anything changes. */
  function merged(collection: string, info: Partial<Omit<CollectionInfo, "slug">>): CollectionInfo {
    if (info.atomic === true && !deps.transactions) throw new TypeError(`seed: ${collection} cannot be atomic, the provider has no transactions`);
    const next: CollectionInfo = Object.freeze({
      ...(registry.get(collection) ?? { slug: collection, key: ID_KEY }),
      ...info,
      ...(info.idKinds === undefined ? {} : { idKinds: Object.freeze([...info.idKinds]) }),
      slug: collection,
    });
    const problem = keyProblem(next.key);
    if (problem !== undefined) throw new RangeError(`seed: the key of ${collection}: ${problem} (D194)`);
    return next;
  }

  return {
    async seed(collection, resources, info) {
      const next = merged(collection, info ?? {});
      const before = registry.get(collection);
      // Documents stored under another key would no longer read as Resources of this one: refused, not re-indexed.
      if (before !== undefined && JSON.stringify(before.key) !== JSON.stringify(next.key) && (await db.collection(collection).countDocuments({}, { limit: 1 })) > 0) {
        throw new TypeError(`seed: ${collection} holds documents under another key`);
      }
      registry.set(collection, next);
      const { key } = next;
      const codec = deps.codec();
      const documents = resources.map((resource) => {
        let stored = resource;
        if (idOf(resource, key, { codec }) === undefined) {
          if (deps.generator !== "provider" || key.kind !== "id") throw new TypeError(`seed: a Resource of ${collection} has no Resource ID`);
          stored = setKey(resource, key, new ObjectId().toHexString(), { codec });
        }
        return deps.documentOf(stored, key, codec);
      });
      const operations: AnyBulkWriteOperation[] = [];
      for (const document of documents) {
        // D199: the `@schema` Resource of a Collection with a `$jsonSchema` validator is kept in it (one `collMod` each).
        if (collection === SCHEMA_COLLECTION && (await deps.schema.keep(document))) continue;
        // Decision: seeding an existing ID replaces it; no transaction, so a seed is visible at once and repeatable.
        operations.push({ replaceOne: { filter: { _id: document._id }, replacement: document, upsert: true, collation: SIMPLE } });
      }
      if (operations.length > 0) await db.collection(collection).bulkWrite(operations, { ordered: true });
    },

    async snapshot(collection) {
      const info = registry.get(collection);
      const absent = info === undefined && !(await deps.exists(collection));
      const none = (): Resource[] | undefined => (deps.systemCollections && isSystemCollection(collection) ? [] : undefined);
      if (absent && collection !== SCHEMA_COLLECTION) return none();
      const key = (info ?? { key: ID_KEY }).key;
      const codec = deps.codec();
      const documents = absent ? [] : await db.collection(collection).find({}, { ...READ_OPTIONS, collation: SIMPLE, sort: { _id: 1 } }).toArray();
      const resources = documents.map((document) => toResource(document, key, codec));
      if (collection !== SCHEMA_COLLECTION) return resources;
      // D199: as a `find` on `@schema` reads it, the Resources kept in validators over the documents, in `_id` order;
      // they exist without the `@schema` MongoDB collection (a first own-schema write creates only the validator).
      const all = new Map(resources.map((resource) => [resource._id as ResourceId, resource]));
      for (const [id, resource] of await deps.schema.resources(codec)) all.set(id, resource);
      if (absent && all.size === 0) return none();
      return [...all.values()].sort(compareResources([{ path: ["_id"], direction: "asc" }], { codec }));
    },

    // REPR_NATIVE_STORAGE: `nativeType` is MongoDB's `$type` of the stored value (aggregation, on the resolved path);
    // `ecsonTag` the tag the stored value reads back as (null: stored in its plain JSON form, REPR_DOWNGRADE). D91: the
    // one exception is `$bigint`, whose plain JSON form can be a number too; it counts only when it is native.
    async inspectNative(collection, id, path) {
      const info = registry.get(collection);
      const key = (info ?? { key: ID_KEY }).key;
      const codec = deps.codec();
      let filter: Document;
      try {
        filter = deps.filterOf(id, key, codec);
      } catch (error) {
        // An ID the key rejects names no stored Resource.
        if (error instanceof CrudError) throw new Error(`inspectNative: no Resource ${id} in ${collection}`, { cause: error });
        throw error;
      }
      const candidates = await db.collection(collection).find(filter, { ...READ_OPTIONS, collation: SIMPLE }).toArray();
      const document = candidates.find((candidate) => readId(candidate, key, codec) === id);
      if (document === undefined) throw new Error(`inspectNative: no Resource ${id} in ${collection}`);
      const { value, steps } = walk(document, path);
      let expression: unknown = "$$ROOT";
      for (const step of steps) {
        expression = "index" in step ? { $arrayElemAt: [expression, step.index] } : { $getField: { field: { $literal: step.member }, input: expression } };
      }
      const [typed] = await db
        .collection(collection)
        .aggregate([{ $match: { _id: document._id } }, { $project: { _id: 0, type: { $type: expression } } }], { collation: SIMPLE })
        .toArray();
      if (typed === undefined) throw new Error(`inspectNative: the Resource ${id} of ${collection} was removed while it was inspected`);
      const tag = tagOf(fromBson(value, codec), codec);
      const downgraded = tag === "$bigint" && !deps.nativeTypes.has(tag);
      return { ecsonTag: tag === undefined || downgraded ? null : tag, nativeType: String(typed.type) };
    },
  };
}
