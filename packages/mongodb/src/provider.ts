// The MongoDB provider: the provider contract of @crud-api/core over the collections of one MongoDB database. Each
// primitive follows the semantics of `@crud-api/memory` (its `executeOn`), with Resource IDs kept as D194 says and
// values mapped as D192 says (`values.ts`). `prepare` translates without I/O; `execute` reads with `READ_OPTIONS` and
// compares strings with the simple collation, so a collection's default collation never changes which IDs match.

import {
  applyProjection,
  assertNoStrayId,
  assertValidId,
  canonicalId,
  cloneValue,
  CrudError,
  idOf,
  setKey,
  type CollectionInfo,
  type Ctx,
  type ExecCtx,
  type KeySpec,
  type Prepared,
  type PrepareCtx,
  type PrimitiveRequest,
  type PrimitiveResult,
  type Provider,
  type ProviderCapabilities,
  type RenderedQuery,
  type Resource,
  type ResourceId,
  type Warning,
} from "@crud-api/core";
import { bson } from "@ecson/bson";
import { createCodec, type Codec } from "@ecson/core";
import { BSON, ObjectId, type Collection, type Db, type Document, type MongoClient } from "mongodb";
import { conflict, NAMESPACE_EXISTS, serverCode, writeError } from "./errors.ts";
import { executeFind, findAmong, prepareFind, type FindDeps, type FindPlan } from "./find.ts";
import { exactIdFilter, idFilter, idValue, keyShape, readId, storedId, toResource } from "./keys.ts";
import { isMongoSystemName, isDataCollectionName, isSystemCollection } from "./names.ts";
import { capabilitiesOf, collectionInfo, resolveOptions, type MongoProviderOptions, type WriteRequest } from "./options.ts";
import { acceptsCollation, createSchemaSource, SCHEMA_COLLECTION, validatorSchema } from "./schema.ts";
import { ensureOperationsIndex, OPERATIONS_COLLECTION } from "./setup.ts";
import { createTestHarness, type MongoTestHarness } from "./testing.ts";
import { transactionOf, type TxScope } from "./transaction.ts";
import { MAX_BSON_SIZE, prepareDocument, READ_OPTIONS } from "./values.ts";
import { checkPipelineReadOnly, MONGO_PIPELINE_FORMAT } from "./views.ts";

export interface MongoProvider extends Provider {
  capabilities(): ProviderCapabilities;
  /** Present only with `options.testing: true`. */
  readonly testing?: MongoTestHarness;
}

const BRAND = Symbol("@crud-api/mongodb prepared");

/** Binary comparison of strings, whatever the collection's default collation (Global Constraints). */
const SIMPLE = Object.freeze({ locale: "simple" });

/** The default codec of `@ecson/core`, when the primitive's context has none (design 6.4). */
const DEFAULT_CODEC: Codec = createCodec();

/** The codec of `testing` before any primitive ran (so no Server codec is known): the default one with the BSON types (Decision, see `TestingDeps.codec`). */
const SEED_CODEC: Codec = createCodec({ types: [bson] });

/** The length of a generated ID (ObjectId hex), so that `prepare` checks the size of a document before its `_id` exists. */
const GENERATED_ID_PLACEHOLDER = "0".repeat(24);

/** A document to insert: `_id` set, unless the provider generates it (`id` undefined). */
interface Row {
  readonly id: ResourceId | undefined;
  readonly document: Document;
}

interface MongoPrepared extends Prepared {
  readonly [BRAND]: true;
  /** findByIds, remove: the canonical Resource IDs looked up, without repetitions, in request order. */
  readonly ids?: readonly ResourceId[];
  /** remove: the MongoDB `_id` of each of `ids`. */
  readonly targets?: readonly unknown[];
  /** findByIds: the documents that may hold `ids` (`idFilter`); remove: exactly the `_id`s of `targets`. */
  readonly filter?: Document;
  /** insert: the documents, in request order. */
  readonly rows?: readonly Row[];
  /** replace: the replacing document, `_id` set. */
  readonly document?: Document;
  /** find: its pipelines and page. */
  readonly find?: FindPlan;
  /** applySchema: the `$jsonSchema` of the validator (D199). */
  readonly jsonSchema?: Document;
}

const codecOf = (ctx: PrepareCtx | ExecCtx): Codec => ctx.codec ?? DEFAULT_CODEC;

/** D197, D210: transactions and snapshot sessions need a replica set or a sharded cluster (`mongos`), as `hello` reports them. */
async function detectTransactions(client: MongoClient): Promise<boolean> {
  const hello = await client.db("admin").command({ hello: 1 });
  return typeof hello.setName === "string" || hello.msg === "isdbgrid";
}

function notFound(id: ResourceId): CrudError {
  return new CrudError("NOT_FOUND", `the Resource ${id} does not exist`, { target: "resource", rule: "RES_MATCHING_REQUIRED" });
}

/** REPR_NATIVE_STORAGE: MongoDB's size limit, again once the provider set `_id` (`prepareDocument` checked the Resource's document). */
function checkSize(document: Document): void {
  const size = BSON.calculateObjectSize(document);
  if (size > MAX_BSON_SIZE) throw new CrudError("UNSUPPORTED", `the document takes ${size} bytes of BSON, above MongoDB's ${MAX_BSON_SIZE}`, { rule: "REPR_NATIVE_STORAGE" });
}

/**
 * The canonical Resource IDs of a lookup, once each, with their MongoDB `_id`. An ID the key rejects, or with a key
 * value MongoDB cannot hold, is left out: no stored Resource has it (ID_INVALID: a lookup by it finds none).
 */
function lookup(ids: readonly ResourceId[], key: KeySpec, codec: Codec): { ids: ResourceId[]; targets: unknown[] } {
  const seen = new Map<ResourceId, unknown>();
  for (const id of ids) {
    try {
      assertValidId(id, key, { codec });
      const canonical = canonicalId(id, key, { codec });
      if (!seen.has(canonical)) seen.set(canonical, idValue(canonical, key, codec));
    } catch (error) {
      if (!(error instanceof CrudError)) throw error;
    }
  }
  return { ids: [...seen.keys()], targets: [...seen.values()] };
}

/**
 * Creates a provider over `options.database`. Detects transactions with `hello` unless `options.transactions` is false
 * (D197); then the first `find` that reads several times detects the topology for its snapshot session (D210).
 */
export async function createMongoProvider(options: MongoProviderOptions & { readonly testing: true }): Promise<MongoProvider & { readonly testing: MongoTestHarness }>;
export async function createMongoProvider(options: MongoProviderOptions): Promise<MongoProvider>;
export async function createMongoProvider(options: MongoProviderOptions): Promise<MongoProvider> {
  const settings = resolveOptions(options);
  let transactions = false;
  /** D210: whether the deployment has snapshot sessions, detected once (also with `transactions: false`). */
  let topology: Promise<boolean> | undefined;
  if (options.transactions !== false) {
    transactions = await detectTransactions(options.client);
    if (options.transactions === true && !transactions) throw new RangeError("transactions: true needs a replica set or a sharded cluster (D197)");
    topology = Promise.resolve(transactions);
  }
  const snapshots = (): Promise<boolean> =>
    (topology ??= detectTransactions(options.client).catch((error: unknown) => {
      topology = undefined; // detected again by the next find
      throw error;
    }));
  const capabilities = capabilitiesOf(options, settings, transactions);
  const db: Db = options.client.db(settings.database);
  const { generator, nativeTypes, failWrites, systemCollections } = settings;
  /** The Collection options in this process: the declared ones, and what `testing.seed` registers (its `info`). */
  const registry = new Map<string, CollectionInfo>(settings.collections);
  /** The Server's codec, from the context of the last executed primitive (design 6.4); `testing` reads values with it. */
  let serverCodec: Codec | undefined;
  const findDeps: FindDeps = { name: settings.name, capabilities, sortInMemoryLimit: settings.sortInMemoryLimit, maxTimeMS: settings.maxTimeMS, viewStages: settings.viewStages };

  /** D322: the `expiresAt` index on `@operations`, ensured once per instance before its first insert there. */
  let operationsIndex: Promise<void> | undefined;
  const ensureIndex = (): Promise<void> =>
    (operationsIndex ??= ensureOperationsIndex(db).then((retry) => {
      if (retry) operationsIndex = undefined; // a failure that may pass: tried again by the next insert
    }));

  const fail = (request: WriteRequest, resource: Resource): void => {
    const error = failWrites?.(request, cloneValue(resource));
    if (error !== undefined) throw error;
  };

  /** Copies out; with projection push-down, the Projection applied (the core applies it again either way). */
  const project = (resource: Resource, request: Extract<PrimitiveRequest, { kind: "findByIds" }>): Resource =>
    settings.projection && request.projection !== null ? applyProjection(resource, request.projection) : resource;

  const infoOf = (slug: string): CollectionInfo => registry.get(slug) ?? collectionInfo(slug);

  /** Whether a regular MongoDB collection of that name exists (views and time series collections are not Collections). */
  async function exists(slug: string, ctx: Ctx): Promise<boolean> {
    const found = await db.listCollections({ name: slug, type: "collection" }, { nameOnly: true, ...signalOf(ctx) }).toArray();
    return found.length > 0;
  }

  const schemaSource = createSchemaSource({ db, ownSchema: settings.ownSchema, nativeTypes, exists, keyOf: (slug) => infoOf(slug).key });

  // ---- prepare: pure, synchronous, no I/O ----

  /**
   * A Resource as its document: the value mapping (D192), the `_id` of D194 first, MongoDB's size limit with it.
   * TYPE_DOWNGRADED Warnings carry `warnId` when the Resource had its ID (as `@crud-api/memory`).
   */
  function storedRow(resource: Resource, key: KeySpec, codec: Codec, warnId: ResourceId | undefined, warnings: Warning[]): Row {
    // ID_KEY: a top-level composite key leaves `_id` to the provider (FIELDS_RESERVED, as the core checks it).
    if (keyShape(key) === "top") assertNoStrayId(resource, key);
    const id = idOf(resource, key, { codec });
    const _id = id === undefined ? undefined : storedId(resource, key, codec, nativeTypes);
    const prepared = prepareDocument(resource, nativeTypes, codec);
    for (const { field, message } of prepared.warnings) {
      const warning: Warning = { code: "TYPE_DOWNGRADED", message, field };
      if (warnId !== undefined) warning.id = warnId;
      warnings.push(warning);
    }
    const { _id: _, ...rest } = prepared.document;
    const document = _id === undefined ? rest : { _id, ...rest };
    checkSize(_id === undefined ? { _id: GENERATED_ID_PLACEHOLDER, ...rest } : document);
    return { id, document };
  }

  function prepare(request: PrimitiveRequest, ctx: PrepareCtx): Prepared {
    const base = { [BRAND]: true as const, request };
    const codec = codecOf(ctx);
    // D199, SCHEMA_SOURCE_APPLY: the dry run, every dbType one of the vocabulary (SCHEMA_DB_TYPE_CLIENT).
    if (request.kind === "applySchema") return Object.freeze({ ...base, jsonSchema: validatorSchema(request.schema, nativeTypes) });
    keyShape(request.key); // D194: a key MongoDB cannot keep exactly fails before anything else
    switch (request.kind) {
      case "find":
        // D199: `@schema` is read whole, with the Resources kept in validators, so it takes no filter (the Schema
        // extension, its one reader, sends none) and no View.
        if (request.collection === SCHEMA_COLLECTION && (request.filter !== null || request.view !== undefined)) {
          throw new CrudError("UNSUPPORTED", `a find on ${SCHEMA_COLLECTION} takes no filter and no View (D199)`);
        }
        return Object.freeze({ ...base, find: prepareFind(request, ctx, findDeps) });
      case "findByIds": {
        const { ids } = lookup(request.ids, request.key, codec);
        return Object.freeze({ ...base, ids: Object.freeze(ids), filter: idFilter(ids, request.key, codec) });
      }
      case "remove": {
        const { ids, targets } = lookup(request.ids, request.key, codec);
        return Object.freeze({ ...base, ids: Object.freeze(ids), targets: Object.freeze(targets), filter: exactIdFilter(targets, request.key) });
      }
      case "insert": {
        for (const resource of request.resources) {
          if (idOf(resource, request.key, { codec }) !== undefined) continue;
          // ID_UUID: with `generator: "core"` the core sends every ID; the provider only generates `_id` keys.
          if (generator === "core") throw new TypeError("insert: a Resource has no Resource ID and the core generates IDs (generator: core)");
          if (request.key.kind !== "id") throw new TypeError("insert: the provider cannot generate a composite key");
        }
        const warnings: Warning[] = [];
        const rows = request.resources.map((resource) => storedRow(resource, request.key, codec, idOf(resource, request.key, { codec }), warnings));
        // REPR_DOWNGRADE: reported in `prepare`, so that the strict policy runs before any write (design 6.1).
        for (const warning of warnings) ctx.warn(warning);
        return Object.freeze({ ...base, rows: Object.freeze(rows) });
      }
      case "replace": {
        if (request.ifVersion !== undefined) throw new CrudError("UNSUPPORTED", "conditional writes are not supported (capabilities.conditionalWrite)");
        const target = canonicalId(request.id, request.key, { codec });
        const own = idOf(request.resource, request.key, { codec });
        if (own !== undefined && own !== target) throw new TypeError(`replace: the Resource ID ${own} differs from the target ${request.id}`);
        const resource = own === undefined ? setKey(request.resource, request.key, target, { codec }) : request.resource;
        const warnings: Warning[] = [];
        const row = storedRow(resource, request.key, codec, own, warnings);
        for (const warning of warnings) ctx.warn(warning);
        return Object.freeze({ ...base, ids: Object.freeze([target]), document: row.document });
      }
      default:
        throw new TypeError(`unknown primitive ${String((request as { kind?: unknown }).kind)}`);
    }
  }

  // ---- execute: I/O, inside `session` when given (a transaction) ----

  const signalOf = (ctx: Ctx): { signal?: AbortSignal } => (ctx.signal === undefined ? {} : { signal: ctx.signal });

  /**
   * D199: a write on `@schema` of the Resource of a Collection with its own schema is kept for the end of the
   * transaction, the validator's `$comment`, in the `applySchema` of the same transaction (`TxState.pendingSchema`);
   * outside one, or with other Resources, it fails UNSUPPORTED (SCHEMA_SOURCE_APPLY). Removing it fails UNSUPPORTED
   * (SCHEMA_SOURCE_DELETE): the provider never drops a validator. `undefined` for any other write, which runs as usual.
   */
  async function keepSchemaWrite(p: MongoPrepared, request: WriteRequest, codec: Codec, ctx: ExecCtx, scope: TxScope | undefined): Promise<PrimitiveResult | undefined> {
    if (request.kind === "remove") {
      for (const id of p.ids as readonly ResourceId[]) {
        if (await schemaSource.ownSchema(id, ctx)) {
          throw new CrudError("UNSUPPORTED", `the Data source of ${id} enforces its own schema, so its schema cannot be deleted`, { rule: "SCHEMA_SOURCE_DELETE" });
        }
      }
      return undefined;
    }
    const rows: readonly Row[] = request.kind === "insert" ? (p.rows as readonly Row[]) : [{ id: (p.ids as readonly ResourceId[])[0], document: p.document as Document }];
    const own: Row[] = [];
    for (const row of rows) if (row.id !== undefined && (await schemaSource.ownSchema(row.id, ctx))) own.push(row);
    if (own.length === 0) return undefined;
    const refuse = (reason: string): CrudError => new CrudError("UNSUPPORTED", `the schema of a Collection with its own schema ${reason} (D199)`, { rule: "SCHEMA_SOURCE_APPLY" });
    if (scope === undefined) throw refuse("changes only inside a transaction");
    if (rows.length > 1) throw refuse("is written alone");
    const { id, document } = own[0] as Row & { id: ResourceId };
    const pending = scope.state.pendingSchema.get(id);
    if (pending === undefined) throw refuse("changes only with its Data source (applySchema in the same transaction)");
    // The union reads see: kept in a validator, pending, or in the `@schema` collection (stored before the Collection
    // had its own schema; the command moves it into the validator).
    const stored =
      (await schemaSource.resources(codec, ctx, scope, [id])).has(id) ||
      (await db.collection(SCHEMA_COLLECTION).countDocuments({ _id: document._id }, { session: scope.session, limit: 1, ...signalOf(ctx) })) > 0;
    if (request.kind === "insert" && stored) throw conflict(id); // RES_CONFLICT
    if (request.kind === "replace" && !stored) throw notFound(request.id); // RES_MATCHING_REQUIRED
    const resource = toResource(document, request.key, codec);
    fail(request, resource);
    pending.resource = document;
    scope.deferred = true;
    return request.kind === "insert" ? { kind: "insert", resources: [resource] } : { kind: "replace", resource };
  }

  /** Executes `prepared`; inside a transaction, every driver call passes its session (D197). */
  async function executeOn(prepared: Prepared, ctx: ExecCtx, scope?: TxScope): Promise<PrimitiveResult> {
    if (!(prepared as Partial<MongoPrepared>)[BRAND]) throw new TypeError("execute: the prepared request does not come from this provider");
    ctx.signal?.throwIfAborted();
    const p = prepared as MongoPrepared;
    const request = p.request;
    const codec = codecOf(ctx);
    if (ctx.codec !== undefined) serverCodec = ctx.codec;
    const session = scope?.session;
    const collection: Collection<Document> = db.collection(request.collection);
    const write = session === undefined ? {} : { session };
    const read = { ...READ_OPTIONS, collation: SIMPLE, ...signalOf(ctx), ...write };

    /** The stored documents among `targets` (exact `_id`s), by the Resource ID they hold, once each. */
    const stored = async (targets: readonly unknown[], wanted: ReadonlySet<ResourceId>, projection?: Document): Promise<Map<ResourceId, Document>> => {
      const found = new Map<ResourceId, Document>();
      const documents = await collection.find(exactIdFilter(targets, request.key), { ...read, ...(projection === undefined ? {} : { projection }) }).toArray();
      for (const document of documents) {
        const id = readId(document, request.key, codec);
        if (id !== undefined && wanted.has(id) && !found.has(id)) found.set(id, document);
      }
      return found;
    };

    if (request.collection === SCHEMA_COLLECTION && (request.kind === "insert" || request.kind === "replace" || request.kind === "remove")) {
      const kept = await keepSchemaWrite(p, request, codec, ctx, scope);
      if (kept !== undefined) return kept;
    }

    switch (request.kind) {
      case "applySchema":
        await schemaSource.apply(request, p.jsonSchema as Document, codec, ctx, scope);
        return { kind: "applySchema" };
      case "find": {
        if (request.collection !== SCHEMA_COLLECTION) return executeFind(p.find as FindPlan, db, session, ctx, snapshots); // D210: snapshot reads by topology
        // D199: the union of the `@schema` collection and the Resources kept in validators, these over those.
        const all = new Map<ResourceId, Resource>();
        for (const document of await collection.find({}, read).toArray()) {
          const resource = toResource(document, request.key, codec);
          all.set(idOf(resource, request.key, { codec }) as ResourceId, resource);
        }
        for (const [id, resource] of await schemaSource.resources(codec, ctx, scope)) all.set(id, resource);
        return findAmong(p.find as FindPlan, [...all.values()], ctx);
      }
      case "findByIds": {
        const ids = p.ids as readonly ResourceId[];
        if (ids.length === 0) return { kind: "findByIds", resources: [] };
        const wanted = new Set(ids);
        const found = new Map<ResourceId, Resource>();
        for (const document of await collection.find(p.filter as Document, read).toArray()) {
          // The dotted equalities of a key inside `_id` match more than the IDs (arrays, other numeric types): only
          // documents holding one of the IDs count, and each of those must follow the key (D194).
          const id = readId(document, request.key, codec);
          if (id === undefined || !wanted.has(id)) continue;
          const resource = toResource(document, request.key, codec);
          if (!found.has(id)) found.set(id, resource);
        }
        // D199: the `@schema` Resources kept in validators.
        if (request.collection === SCHEMA_COLLECTION) for (const [id, resource] of await schemaSource.resources(codec, ctx, scope, ids)) found.set(id, resource);
        const resources = ids.flatMap((id) => {
          const resource = found.get(id);
          return resource === undefined ? [] : [project(resource, request)];
        });
        return { kind: "findByIds", resources };
      }
      case "insert": {
        if (request.collection === OPERATIONS_COLLECTION) await ensureIndex();
        const prepared = p.rows as readonly Row[];
        const given = prepared.flatMap((row) => (row.id === undefined ? [] : [row]));
        // Generated IDs never take an ID a Resource of the same request brings, nor one generated before.
        const reserved = new Set(given.map((row) => row.id as ResourceId));
        // All-or-nothing within the primitive, as far as MongoDB allows without a transaction: conflicts and simulated
        // failures checked before writing any (one document cannot conflict with an earlier one of the same write).
        const existing =
          given.length > 0 && (prepared.length > 1 || failWrites !== undefined)
            ? await stored(given.map((row) => row.document._id), reserved, { _id: 1 })
            : new Map<ResourceId, Document>();
        const taken = new Set<ResourceId>();
        const rows: { id: ResourceId; document: Document; resource: Resource }[] = [];
        for (const row of prepared) {
          let { id, document } = row;
          if (id === undefined) {
            do id = new ObjectId().toHexString();
            while (reserved.has(id));
            reserved.add(id);
            document = { _id: id, ...document };
          }
          // RES_CONFLICT: an ID already stored, or twice in the request.
          if (existing.has(id) || taken.has(id)) throw conflict(id);
          taken.add(id);
          rows.push({ id, document, resource: toResource(document, request.key, codec) });
        }
        for (const { resource } of rows) fail(request, resource);
        if (ctx.progress !== undefined) {
          for (const [i, { id, document }] of rows.entries()) {
            try {
              await collection.insertOne(document, write);
            } catch (error) {
              throw writeError(error, [id]);
            }
            // ASYNC_PROGRESS (D167): after each Resource of a write on several, when the operation runs asynchronously.
            if (rows.length > 1) ctx.progress(i + 1, rows.length);
          }
        } else if (rows.length > 0) {
          try {
            await collection.insertMany(rows.map((row) => row.document), { ordered: true, ...write });
          } catch (error) {
            throw writeError(error, rows.map((row) => row.id));
          }
        }
        return { kind: "insert", resources: rows.map((row) => row.resource) };
      }
      case "replace": {
        const id = (p.ids as readonly ResourceId[])[0] as ResourceId;
        const document = p.document as Document;
        const filter = exactIdFilter([document._id], request.key);
        const resource = toResource(document, request.key, codec);
        if (failWrites !== undefined) {
          // RES_MATCHING_REQUIRED before the simulated failure, as `@crud-api/memory`.
          if ((await collection.countDocuments(filter, { ...read, limit: 1 })) === 0) throw notFound(request.id);
          fail(request, resource);
        }
        let matched: number;
        try {
          matched = (await collection.replaceOne(filter, document, { collation: SIMPLE, ...write })).matchedCount;
        } catch (error) {
          throw writeError(error, [id]);
        }
        if (matched === 0) throw notFound(request.id);
        return { kind: "replace", resource };
      }
      case "remove": {
        const ids = p.ids as readonly ResourceId[];
        const targets = p.targets as readonly unknown[];
        if (ids.length === 0) return { kind: "remove", removed: 0 };
        if (failWrites === undefined && ctx.progress === undefined) {
          return { kind: "remove", removed: (await collection.deleteMany(p.filter as Document, { collation: SIMPLE, ...write })).deletedCount };
        }
        // The Resources that exist, in request order: each checked (failWrites) before removing any, and counted (progress).
        const found = await stored(targets, new Set(ids), failWrites === undefined ? { _id: 1 } : undefined);
        const existing = ids.flatMap((id, i) => (found.has(id) ? [{ id, target: targets[i] }] : []));
        if (failWrites !== undefined) for (const { id } of existing) fail(request, toResource(found.get(id) as Document, request.key, codec));
        if (ctx.progress === undefined) {
          const result = await collection.deleteMany(exactIdFilter(existing.map((entry) => entry.target), request.key), { collation: SIMPLE, ...write });
          return { kind: "remove", removed: result.deletedCount };
        }
        let removed = 0;
        for (const [i, { target }] of existing.entries()) {
          removed += (await collection.deleteOne(exactIdFilter([target], request.key), { collation: SIMPLE, ...write })).deletedCount;
          if (existing.length > 1) ctx.progress(i + 1, existing.length); // ASYNC_PROGRESS (D167)
        }
        return { kind: "remove", removed };
      }
      default:
        throw new TypeError(`execute: the primitive ${String((request as { kind?: unknown }).kind)} is not supported`);
    }
  }

  const provider: MongoProvider = {
    name: settings.name,
    capabilities: () => capabilities,

    // A declared Collection, a system Collection when `systemCollections` (D198: it exists before its first write,
    // empty), or an existing MongoDB collection (key `_id`).
    async collection(slug: string, ctx: Ctx): Promise<CollectionInfo | null> {
      const declared = registry.get(slug);
      if (declared !== undefined) return declared;
      // D198: a system name is a system Collection or none, also when a MongoDB collection has it.
      if (isSystemCollection(slug)) return systemCollections ? collectionInfo(slug) : null;
      if (isMongoSystemName(slug)) return null;
      return (await exists(slug, ctx)) ? infoOf(slug) : null;
    },

    // D198: the data Collections, existing or declared; never system Collections nor MongoDB's `system.*`.
    async listCollections(ctx: Ctx): Promise<string[]> {
      const names = (await db.listCollections({ type: "collection" }, { nameOnly: true, ...signalOf(ctx) }).toArray()).map((entry) => entry.name);
      return [...new Set([...names, ...registry.keys()])].filter(isDataCollectionName).sort();
    },

    // Decision: always available and idempotent, as `@crud-api/memory`. No `dropEmptyCollection` (D197).
    async createCollection(slug: string, ctx: Ctx): Promise<CollectionInfo> {
      ctx.signal?.throwIfAborted();
      try {
        await db.createCollection(slug);
      } catch (error) {
        if (serverCode(error) !== NAMESPACE_EXISTS) throw error;
      }
      return infoOf(slug);
    },

    prepare,

    // VIEW_QUERY_READ_ONLY (S110): a writing stage is refused when the View is written; `prepare` checks it again.
    checkViewQuery(format: string, query: RenderedQuery): void {
      if (format === MONGO_PIPELINE_FORMAT) checkPipelineReadOnly(query);
    },

    execute: (prepared: Prepared, ctx: ExecCtx): Promise<PrimitiveResult> => executeOn(prepared, ctx),

    schema: schemaSource.hooks, // D199
    // D270 (SCHEMA_COLLATION_SOURCE): exact and the native `mongodb:<locale>[/<strength>]` collations; no named one
    // (no MongoDB collation strength is Unicode case folding, UnQuery D63).
    acceptsCollation,
  };
  // WRITE_ATOMIC_TRANSACTIONAL, only where MongoDB runs transactions (D197).
  if (options.testing === true) {
    (provider as { testing?: MongoTestHarness }).testing = createTestHarness({
      db,
      transactions,
      generator,
      nativeTypes,
      systemCollections,
      registry,
      codec: () => serverCodec ?? SEED_CODEC,
      documentOf: (resource, key, codec) => storedRow(resource, key, codec, undefined, []).document,
      exists: (slug) => exists(slug, {}),
      filterOf: (id, key, codec) => idFilter([id], key, codec),
      schema: { resources: (codec) => schemaSource.resources(codec, {}, undefined), keep: (document) => schemaSource.keep(document, {}) },
    });
  }
  if (transactions) {
    provider.transaction = transactionOf({ client: options.client, db, prepare, execute: executeOn, exists, info: infoOf, commitSchema: (state, ctx) => schemaSource.commit(state, ctx) });
  }
  return provider;
}
