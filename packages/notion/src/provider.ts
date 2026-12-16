// The Notion provider: the provider contract of @crud-api/core over the databases under one Notion page, one data
// source per Collection and one typed property per Field (D281). Each primitive follows the semantics of
// `@crud-api/memory` where Notion allows them, with IDs as D284 says, values as D282 says (`values.ts`), writes as
// D286 (one page per request, never atomic across Resources) and reads as D287 (native or UNSUPPORTED). `prepare`
// translates without I/O, on the catalog snapshot the preceding `collection()` loaded; `execute` sends the requests,
// and Notion refusing a property's type since means the data source changed (INTERNAL, D281).

import {
  canonicalId,
  CrudError,
  idOf,
  setKey,
  type CollectionInfo,
  type Ctx,
  type ExecCtx,
  type Prepared,
  type PrepareCtx,
  type PrimitiveRequest,
  type PrimitiveResult,
  type Provider,
  type ProviderCapabilities,
  type Resource,
  type ResourceId,
} from "@crud-api/core";
import { createCodec, type Codec } from "@ecson/core";
import { catalogOf, loadCatalog, type Catalog } from "./catalog.ts";
import { NotionClient } from "./client.ts";
import { collectionOf, createCollection, createdProperties, dropEmptyCollection, listCollections, loadDataCatalog, locate, type CollectionsDeps } from "./collections.ts";
import { notFound } from "./errors.ts";
import { NOTION_COLLATION } from "./filter.ts";
import { emptyFindResult, executeFind, executeFindByIds, lookupIds, prepareFind, type FindPlan } from "./find.ts";
import { assertKey } from "./ids.ts";
import { capabilitiesOf, resolveOptions, type NotionProviderOptions, type WriteRequest } from "./options.ts";
import { isSystemCollection } from "./names.ts";
import { relationCache } from "./relations.ts";
import { schemaHooks, sourceChangeError, sourceDifference } from "./schema.ts";
import { missingColumns, setupNotionCollection, type Feature } from "./setup.ts";
import { isSystemDatabase, systemCatalog, systemInfo } from "./system.ts";
import { createTestHarness, type NotionTestHarness } from "./testing.ts";
import { encodePayload, executeInsert, executeRemove, executeReplace, type Payload, type WriteDeps } from "./write.ts";

export interface NotionProvider extends Provider {
  /** The testing harness, with `testing: true` (D294). */
  readonly testing?: NotionTestHarness;
  capabilities(): ProviderCapabilities;
  listCollections(ctx: Ctx): Promise<string[]>;
  createCollection(slug: string, ctx: Ctx): Promise<CollectionInfo>;
  dropEmptyCollection(slug: string, ctx: Ctx): Promise<boolean>;
  /** The client, for tests and tools (the token stays inside it). */
  readonly client: NotionClient;
}

const BRAND = Symbol("@crud-api/notion prepared");

/** The default codec of `@ecson/core`, when the primitive's context has none (design 6.4). */
const DEFAULT_CODEC: Codec = createCodec();

interface NotionPrepared extends Prepared {
  readonly [BRAND]: true;
  /** D281: the catalog snapshot `prepare` used. */
  readonly catalog: Catalog;
  /** findByIds, remove: the Resource IDs looked up, without repetitions, in request order. */
  readonly ids?: readonly ResourceId[];
  /** insert: the payloads in request order; replace: the one payload. */
  readonly payloads?: readonly Payload[];
  /** replace: the Resource as written (its key set), for the unchanged check (P15). */
  readonly resource?: Resource;
  /** replace: the canonical target ID. */
  readonly target?: ResourceId;
  /** find: the plan (D287). */
  readonly find?: FindPlan;
}

const codecOf = (ctx: PrepareCtx | ExecCtx): Codec => ctx.codec ?? DEFAULT_CODEC;

/** D296: the features `autoSetup` gives a data Collection on first use. */
const AUTO_SETUP_FEATURES: readonly Feature[] = Object.freeze(["id", "metadata", "metadataStatus", "metadataProvenance"]);

/**
 * Creates a provider over the databases under `options.parent` and the ones `options.collections` maps. Nothing is
 * requested at creation: the first `collection()` call reaches Notion.
 */
export async function createNotionProvider(options: NotionProviderOptions): Promise<NotionProvider> {
  const settings = resolveOptions(options);
  const client = new NotionClient({ token: options.token, requestsPerSecond: settings.requestsPerSecond, maxRetries: settings.maxRetries, ...(options.fetch === undefined ? {} : { fetch: options.fetch }), ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }) });
  const capabilities = capabilitiesOf(options, settings);
  const { failWrites } = settings;
  /** The Server's codec, from the context of the last executed primitive (design 6.4), for the testing harness. */
  let serverCodec: Codec = DEFAULT_CODEC;
  const deps: CollectionsDeps = { client, parent: settings.parent, mapped: settings.collections, catalogs: new Map<string, Catalog>(), locations: new Map(), metadataColumns: settings.metadataColumns };

  // ---- prepare: pure, synchronous, no I/O; reads the request, the options and the catalog snapshot only ----

  /**
   * D281: the snapshot of the request's data source. A system Collection without a database yet works on its fixed
   * shape (D289); an `insert` with implicit creation on prepares against the shape implicit creation will make (the
   * core prepares before creating, D51); any other request without a snapshot is a caller error, since the core
   * always calls `collection()` first.
   */
  function snapshotOf(request: PrimitiveRequest): Catalog {
    const cached = deps.catalogs.get(request.collection);
    if (cached !== undefined) return cached;
    if (isSystemDatabase(request.collection, settings.systemCollections)) return systemCatalog(request.collection);
    if (request.kind === "insert" && settings.implicitCollections) {
      const properties = Object.fromEntries(Object.entries(createdProperties(settings.metadataColumns)).map(([name, config]) => [name, { id: name, ...(config as object) }]));
      return catalogOf(request.collection, { id: "", properties: properties as never });
    }
    throw new TypeError(`prepare: the Collection ${request.collection} was not loaded (call collection() first)`);
  }

  function prepare(request: PrimitiveRequest, ctx: PrepareCtx): Prepared {
    const codec = codecOf(ctx);
    const catalog = snapshotOf(request);
    const key = assertKey(request.key, catalog);
    const base = { [BRAND]: true as const, request, catalog };
    switch (request.kind) {
      case "applySchema": {
        // D305: the schema write is accepted only when the data source already is what it describes.
        const reason = catalog.system ? "a system Collection has no schema of its own" : sourceDifference(catalog, request.schema);
        if (reason !== undefined) throw sourceChangeError(request.collection, reason);
        return Object.freeze(base);
      }
      case "find":
        return Object.freeze({ ...base, find: prepareFind(request, catalog, capabilities, codec, settings.name) });
      case "findByIds":
      case "remove":
        return Object.freeze({ ...base, ids: Object.freeze(lookupIds(request.ids, catalog)) });
      case "insert": {
        for (const resource of request.resources) {
          const own = idOf(resource, key, { codec });
          // D284: the core never sends a Client ID (clientIds false); a system document carries its own `_id`.
          if (own !== undefined && !catalog.system) throw new TypeError(`insert: the Resource carries the ID ${own}, and Notion assigns every ID (D284)`);
          if (own === undefined && catalog.system) throw new TypeError("insert: a system document has no _id");
        }
        return Object.freeze({ ...base, payloads: Object.freeze(request.resources.map((resource) => encodePayload(resource, catalog, codec))) });
      }
      case "replace": {
        if (request.ifVersion !== undefined) throw new CrudError("UNSUPPORTED", "conditional writes are not supported (capabilities.conditionalWrite)");
        const target = canonicalId(request.id, key, { codec });
        const own = idOf(request.resource, key, { codec });
        if (own !== undefined && own !== target) throw new TypeError(`replace: the Resource ID ${own} differs from the target ${request.id}`);
        const resource = own === undefined ? setKey(request.resource, key, target, { codec }) : request.resource;
        return Object.freeze({ ...base, payloads: Object.freeze([encodePayload(resource, catalog, codec, target)]), resource, target });
      }
      default:
        throw new TypeError(`unknown primitive ${String((request as { kind?: unknown }).kind)}`);
    }
  }

  // ---- execute: I/O ----

  /** D289: what a primitive other than insert gives on a system database not created yet. */
  function absentResult(p: NotionPrepared): PrimitiveResult {
    switch (p.request.kind) {
      case "find":
        return emptyFindResult(p.find as FindPlan);
      case "findByIds":
        return { kind: "findByIds", resources: [] };
      case "remove":
        return { kind: "remove", removed: 0 };
      case "replace":
        throw notFound(p.target as ResourceId);
      default:
        throw new TypeError(`execute: the primitive ${p.request.kind} on an absent system database`);
    }
  }

  /** The catalog `execute` works on: the snapshot, or for a system Collection its database (created on insert, else absent). */
  async function catalogFor(p: NotionPrepared, ctx: ExecCtx): Promise<Catalog | undefined> {
    const slug = p.request.collection;
    if (!p.catalog.system && p.catalog.dataSourceId !== "") return p.catalog;
    if (p.request.kind === "insert") {
      await createCollection(deps, slug, p.catalog.system, ctx.signal);
      return deps.catalogs.get(slug);
    }
    const location = await locate(deps, slug, ctx.signal);
    if (location === null) return undefined;
    const catalog = await loadCatalog(client, slug, location.dataSourceId, p.catalog.system, ctx.signal);
    if (catalog !== null) deps.catalogs.set(slug, catalog);
    return catalog ?? undefined;
  }

  async function execute(prepared: Prepared, ctx: ExecCtx): Promise<PrimitiveResult> {
    if (!(prepared as Partial<NotionPrepared>)[BRAND]) throw new TypeError("execute: the prepared request does not come from this provider");
    ctx.signal?.throwIfAborted();
    const codec = codecOf(ctx);
    serverCodec = codec; // the testing harness reads and writes with the Server's codec, as memory's
    const p = prepared as NotionPrepared;
    const request = p.request;
    const catalog = await catalogFor(p, ctx);
    if (catalog === undefined) return absentResult(p);
    const relations = relationCache(); // D306: once per operation
    const findDeps = { client, codec, relations, ...(ctx.signal === undefined ? {} : { signal: ctx.signal }) };
    const writeDeps = (req: WriteRequest): WriteDeps => ({
      client,
      codec,
      relations,
      fail: (resource: Resource) => {
        const error = failWrites?.(req, resource);
        if (error !== undefined) throw error;
      },
      ...(ctx.progress === undefined ? {} : { progress: (done: number, total: number) => ctx.progress?.(done, total) }),
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
    });
    switch (request.kind) {
      case "applySchema": {
        // D305: Notion may have changed since the snapshot (no locks): then nothing is written.
        const live = await loadDataCatalog(deps, catalog.slug, catalog.dataSourceId, ctx.signal);
        if (live === null) throw new CrudError("NOT_FOUND", `Collection ${request.collection} not found`, { target: "collection", rule: "SCHEMA_COLLECTION_MISSING" });
        if (live.fingerprint !== catalog.fingerprint) throw sourceChangeError(request.collection, "the data source changed since its schema was read; derive the schema again");
        deps.catalogs.set(request.collection, live);
        return { kind: "applySchema" };
      }
      case "find":
        return executeFind(catalog, p.find as FindPlan, ctx, findDeps);
      case "findByIds":
        return { kind: "findByIds", resources: await executeFindByIds(catalog, p.ids ?? [], findDeps) };
      case "insert":
        return { kind: "insert", resources: await executeInsert(catalog, p.payloads ?? [], writeDeps(request)) };
      case "replace":
        return { kind: "replace", resource: await executeReplace(catalog, (p.payloads as readonly Payload[])[0] as Payload, p.resource as Resource, writeDeps(request)) };
      case "remove":
        return { kind: "remove", removed: await executeRemove(catalog, p.ids ?? [], { ...writeDeps(request), checks: failWrites !== undefined }) };
      default:
        throw new TypeError(`execute: the primitive ${String((request as { kind?: unknown }).kind)} is not supported`);
    }
  }

  const provider: NotionProvider = {
    name: settings.name,
    client,
    capabilities: () => capabilities,

    async collection(slug: string, ctx: Ctx): Promise<CollectionInfo | null> {
      ctx.signal?.throwIfAborted();
      if (isSystemDatabase(slug, settings.systemCollections)) {
        systemCatalog(slug); // UNSUPPORTED for a system name without a shape (D289)
        return systemInfo(slug);
      }
      const info = await collectionOf(deps, slug, ctx.signal);
      // D296: `autoSetup` adds the columns the features need on first use, then the catalog is read again.
      if (info !== null && settings.autoSetup) {
        const catalog = deps.catalogs.get(slug) as Catalog;
        if (missingColumns(catalog, AUTO_SETUP_FEATURES).length > 0) {
          await setupNotionCollection(client, catalog.dataSourceId, { features: AUTO_SETUP_FEATURES, ...(ctx.signal === undefined ? {} : { signal: ctx.signal }) });
          return collectionOf(deps, slug, ctx.signal);
        }
      }
      return info;
    },

    async listCollections(ctx: Ctx): Promise<string[]> {
      ctx.signal?.throwIfAborted();
      return listCollections(deps, ctx.signal);
    },

    // Decision: always available and idempotent, as `@crud-api/memory` (explicit creation, used by the Schema
    // extension); the core calls it for COLLECTION_CREATE_IMPLICIT only when `implicitCollections`.
    async createCollection(slug: string, ctx: Ctx): Promise<CollectionInfo> {
      ctx.signal?.throwIfAborted();
      return createCollection(deps, slug, false, ctx.signal);
    },

    async dropEmptyCollection(slug: string, ctx: Ctx): Promise<boolean> {
      ctx.signal?.throwIfAborted();
      return dropEmptyCollection(deps, slug, ctx.signal);
    },

    prepare,
    execute,

    // D303: Notion compares text one way only, ignoring case and trailing spaces (P2): the native collation
    // `notion`. Text conditions under any other collation are UNSUPPORTED, and Notion never sorts text as the spec
    // does, so `exact` (the default) is the only other collation a Field can be declared with.
    acceptsCollation: (name: string): boolean => name === NOTION_COLLATION,

    // D305: every data source types its properties; a schema write never changes them.
    schema: schemaHooks(deps, (slug) => !isSystemCollection(slug)),
  };
  if (options.testing === true) {
    (provider as { testing?: NotionTestHarness }).testing = createTestHarness({ collections: deps, capabilities, systemCollections: settings.systemCollections, codec: () => serverCodec });
  }
  return provider;
}
