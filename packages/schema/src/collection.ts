// D140: the `@schema` virtual provider (SCHEMA_COLLECTION, SCHEMA_LIST_ALL, SCHEMA_NULL). It serves the reserved
// Collection `@schema` over the data provider (which Collections exist) and the system storage (the registered
// schemas, stored in its Collection `@schema`), so that every Base operation applies to schemas (D138).
import {
  compareResources,
  CrudError,
  ID_KEY,
  isSlug,
  mapUnQueryError,
  sortArrayPathWarnings,
  sortKeys,
  type CollectionInfo,
  type Ctx,
  type ExecCtx,
  type Prepared,
  type PrepareCtx,
  type PrimitiveRequest,
  type PrimitiveResult,
  type Provider,
  type ProviderCapabilities,
  type ProviderTx,
  type Resource,
  type ResourceId,
} from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { createMatcher, evaluatorOperators, UnQueryError, type Operator } from "@unquery/core";

/** SCHEMA_COLLECTION: the reserved Collection of schemas. */
export const SCHEMA_COLLECTION = "@schema";

/** What the virtual provider and the hooks work with: the providers `attach` received (D139). */
export interface SchemaEnv {
  /** The data provider: which Collections exist, their own schema (design 7.4). */
  readonly provider: Provider;
  /** The system storage of design 6.10, whose Collection `@schema` keeps the registered schemas. */
  readonly system: Provider;
  readonly codec: Codec;
  /** SCHEMA_FORCED_STRICT for every Collection (`SchemaOptions.forceStrict`, D148). */
  readonly forceStrict: boolean;
}

/** SCHEMA_NULL: the schema Resource of a Collection without a registered schema; never stored. */
export const placeholder = (id: string): Resource => ({ _id: id, schema: null });

/** SCHEMA_NULL: a placeholder has `schema: null` and no `_meta` (a stored schema always has both a schema and `_meta`). */
export const isPlaceholder = (resource: Resource): boolean => resource.schema === null && !Object.hasOwn(resource, "_meta");

/** D140: the Collection `@schema` as the core sees it; placeholders are not conflicts for `create` and `clone` (D138). */
const INFO: CollectionInfo = Object.freeze({ slug: SCHEMA_COLLECTION, key: ID_KEY, idKinds: Object.freeze(["slug", "string"] as const), isPlaceholder });

/** The primitives the virtual provider reads and writes with: the providers themselves, or a transaction's. */
interface Io {
  prepare(request: PrimitiveRequest, ctx: PrepareCtx): Prepared;
  execute(prepared: Prepared, ctx: ExecCtx): Promise<PrimitiveResult>;
  createCollection?(slug: string, ctx: Ctx): Promise<CollectionInfo>;
}

/** The I/O of one primitive: the system storage's, and the data provider's (the same transaction when it is the same provider). */
interface Scope {
  readonly system: Io;
  readonly data: Io;
}

const BRAND = Symbol("@crud-api/schema prepared");

interface SchemaPrepared extends Prepared {
  readonly [BRAND]: true;
  /** `find`: the compiled filter, or null for none. */
  readonly matcher?: ((resource: unknown) => boolean) | null;
}

/** Warnings of a primitive prepared again (inside a transaction, or as an `insert`) were already reported. */
const silent = (ctx: PrepareCtx): PrepareCtx => ({ warn: () => {}, ...(ctx.codec !== undefined ? { codec: ctx.codec } : {}) });

function expectKind<K extends PrimitiveResult["kind"]>(result: PrimitiveResult, kind: K): Extract<PrimitiveResult, { kind: K }> {
  if (result.kind !== kind) throw new Error(`the system storage answered a ${kind} primitive with a ${result.kind} result`);
  return result as Extract<PrimitiveResult, { kind: K }>;
}

/**
 * The evaluator's operators without `regex` (D324): a JavaScript `RegExp` backtracks and would run a Client's
 * pattern in the Server's process, so a Search Query with `regex` here fails with `UNSUPPORTED` (OPS_UNSUPPORTED_FAIL).
 */
const OPERATORS: ReadonlySet<Operator> = Object.freeze(new Set([...evaluatorOperators].filter((op) => op !== "regex")));

/** Creates the virtual provider of `@schema` (D140). */
export function schemaProvider(env: SchemaEnv): Provider {
  const { provider, system } = env;
  const systemCaps = system.capabilities();
  const capabilities: ProviderCapabilities = Object.freeze({
    operators: OPERATORS,
    queryFormats: Object.freeze([]),
    pagination: Object.freeze({ offset: true, cursor: false }),
    sort: Object.freeze({ fields: true, nullsLowest: true }),
    projection: false,
    count: true,
    transactions: systemCaps.transactions && system.transaction !== undefined,
    conditionalWrite: false,
    // SCHEMA_CREATE_ID: the core never generates the ID of a schema (generator `provider`), and this provider never does either.
    ids: Object.freeze({ clientIds: true, generator: "provider" as const, kinds: Object.freeze(["slug", "string"] as const) }),
    nativeTypes: systemCaps.nativeTypes,
    implicitCollections: false,
    systemCollections: false,
  });
  const codecOf = (ctx: PrepareCtx | ExecCtx): Codec => ctx.codec ?? env.codec;

  function prepareWith(io: Io, request: PrimitiveRequest, ctx: PrepareCtx): Prepared {
    if (request.collection !== SCHEMA_COLLECTION) throw new TypeError(`the schema provider serves only ${SCHEMA_COLLECTION}, not ${request.collection}`);
    switch (request.kind) {
      case "find": {
        if (request.native !== undefined) throw new CrudError("UNSUPPORTED", `the Search Query format ${request.native.format} is not supported`, { rule: "SEARCH_QUERY_FORMATS" });
        if (request.page.kind !== "offset") throw new CrudError("UNSUPPORTED", "cursor pages are not supported", { rule: "PAGINATION_CURSOR" });
        const filter = request.filter;
        let matcher: SchemaPrepared["matcher"] = null;
        if (filter !== null) {
          try {
            matcher = createMatcher(filter, { ecson: codecOf(ctx) });
          } catch (error) {
            throw error instanceof UnQueryError ? mapUnQueryError(error) : error;
          }
        }
        return Object.freeze({ [BRAND]: true as const, request, matcher });
      }
      case "findByIds":
        return Object.freeze({ [BRAND]: true as const, request });
      case "insert":
      case "replace":
      case "remove":
        // D140: the system storage prepares the write, so that its downgrade Warnings are the ones reported.
        return Object.freeze({ [BRAND]: true as const, request, inner: io.prepare(request, ctx) });
      default:
        throw new TypeError(`the schema provider does not run ${request.kind} primitives`);
    }
  }

  /** The stored schemas with the given IDs, by ID. */
  async function storedByIds(scope: Scope, ids: readonly ResourceId[], ctx: ExecCtx): Promise<Map<ResourceId, Resource>> {
    const found = new Map<ResourceId, Resource>();
    if (ids.length === 0) return found;
    const request: PrimitiveRequest = { kind: "findByIds", collection: SCHEMA_COLLECTION, key: ID_KEY, ids, projection: null };
    const result = expectKind(await scope.system.execute(scope.system.prepare(request, silent(ctx)), ctx), "findByIds");
    for (const resource of result.resources) found.set(resource._id as ResourceId, resource);
    return found;
  }

  /** Every stored schema, page after page as the system storage serves them, sorted by Resource ID. */
  async function storedAll(scope: Scope, ctx: ExecCtx): Promise<Resource[]> {
    const { offset: canOffset, cursor: canCursor, maxLimit } = systemCaps.pagination;
    const limit = maxLimit ?? null;
    const base = { kind: "find" as const, collection: SCHEMA_COLLECTION, key: ID_KEY, filter: null, sort: sortKeys(null, ID_KEY), projection: null, count: false };
    const all: Resource[] = [];
    if (canOffset || !canCursor) {
      for (let offset = 0; ; ) {
        const request: PrimitiveRequest = { ...base, page: { kind: "offset", offset, limit } };
        const result = expectKind(await scope.system.execute(scope.system.prepare(request, silent(ctx)), ctx), "find");
        all.push(...result.resources);
        if (limit === null || result.resources.length < limit) return all;
        offset += result.resources.length;
      }
    }
    const seen = new Set<string>();
    for (let cursor: string | null = null; ; ) {
      const request: PrimitiveRequest = { ...base, page: { kind: "cursor", cursor, limit } };
      const result: Extract<PrimitiveResult, { kind: "find" }> = expectKind(await scope.system.execute(scope.system.prepare(request, silent(ctx)), ctx), "find");
      all.push(...result.resources);
      const next: string | null = result.nextCursor ?? null;
      if (next === null || seen.has(next) || result.resources.length === 0) return all;
      seen.add(next);
      cursor = next;
    }
  }

  /** A Collection of the API: a Slug the data provider has (system Collections are not Slugs, D150). */
  async function exists(id: unknown): Promise<boolean> {
    return typeof id === "string" && isSlug(id) && (await provider.collection(id, {})) !== null;
  }

  /**
   * SCHEMA_LIST_ALL, SCHEMA_NULL: every Collection of the data provider (its Slugs only: `@schema` and the other system
   * Collections are not Collections of the API, D150) united with the stored schemas (S62: also those of Collections
   * that no longer exist); a Collection without a stored schema is its placeholder.
   */
  async function everySchema(scope: Scope, ctx: ExecCtx): Promise<Resource[]> {
    const stored = new Map<ResourceId, Resource>();
    for (const resource of await storedAll(scope, ctx)) stored.set(resource._id as ResourceId, resource);
    const names = (await (provider.listCollections as NonNullable<Provider["listCollections"]>)({})).filter(isSlug);
    const all = [...stored.values()];
    for (const name of new Set(names)) if (!stored.has(name)) all.push(placeholder(name));
    return all;
  }

  /**
   * Before the system write of a schema (D140): the described Collection is created when it does not exist
   * (SCHEMA_COLLECTION_CREATE; `beforeWrite` already checked that it can be, D145), and a Collection whose Data source
   * has its own schema gets it applied, with the data provider's I/O of the same transaction (SCHEMA_SOURCE_APPLY, D148).
   */
  async function prepareCollection(scope: Scope, resource: Resource, ctx: ExecCtx): Promise<void> {
    const id = resource._id as string;
    let info = await provider.collection(id, {});
    if (info === null) {
      // Inside the transaction when its primitives can create Collections, else with the data provider itself.
      const creator: Io = scope.data.createCollection !== undefined ? scope.data : provider;
      if (creator.createCollection === undefined) throw new Error(`the data provider cannot create the Collection ${id}`);
      info = await creator.createCollection(id, {});
    }
    if (provider.schema !== undefined && (await provider.schema.ownSchema(id, {}))) {
      const request: PrimitiveRequest = { kind: "applySchema", collection: id, key: info.key, schema: resource.schema as Record<string, unknown> };
      expectKind(await scope.data.execute(scope.data.prepare(request, ctx), ctx), "applySchema");
    }
  }

  async function executeWith(scope: Scope, prepared: Prepared, ctx: ExecCtx): Promise<PrimitiveResult> {
    if ((prepared as Partial<SchemaPrepared>)[BRAND] !== true) throw new TypeError("execute: the prepared request does not come from the schema provider");
    ctx.signal?.throwIfAborted();
    const request = prepared.request;
    switch (request.kind) {
      case "find": {
        const matcher = (prepared as SchemaPrepared).matcher ?? null;
        let resources = await everySchema(scope, ctx);
        if (matcher !== null) resources = resources.filter(matcher);
        resources.sort(compareResources(request.sort, { codec: codecOf(ctx) }));
        for (const warning of sortArrayPathWarnings(resources, request.sort)) ctx.warn(warning); // SORTING_ARRAY_PATH
        const total = resources.length;
        const page = request.page as Extract<typeof request.page, { kind: "offset" }>;
        const end = page.limit === null ? total : Math.min(total, page.offset + page.limit);
        const result: { kind: "find"; resources: Resource[]; matchedCount?: number } = { kind: "find", resources: resources.slice(page.offset, end) };
        if (request.count) result.matchedCount = total; // META_MATCHED_COUNT
        return result;
      }
      case "findByIds": {
        const ids = [...new Set(request.ids)];
        const stored = await storedByIds(scope, ids, ctx);
        const resources: Resource[] = [];
        for (const id of ids) {
          const found = stored.get(id) ?? ((await exists(id)) ? placeholder(id) : undefined);
          if (found !== undefined) resources.push(found);
        }
        return { kind: "findByIds", resources };
      }
      case "insert": {
        for (const resource of request.resources) await prepareCollection(scope, resource, ctx);
        return scope.system.execute(prepared.inner as Prepared, ctx); // over a placeholder: an insert into the system storage
      }
      case "replace": {
        await prepareCollection(scope, request.resource, ctx);
        if ((await storedByIds(scope, [request.id], ctx)).size > 0) return scope.system.execute(prepared.inner as Prepared, ctx);
        // D140: a replace whose target is not stored (a placeholder) is the first version, an insert.
        const insert: PrimitiveRequest = { kind: "insert", collection: SCHEMA_COLLECTION, key: ID_KEY, resources: [request.resource] };
        const written = expectKind(await scope.system.execute(scope.system.prepare(insert, silent(ctx)), ctx), "insert");
        return { kind: "replace", resource: written.resources[0] as Resource };
      }
      case "remove": {
        // SCHEMA_DELETE, D145: stored schemas are removed; a placeholder counts as removed with nothing stored. The
        // Collection and its Resources are never touched.
        const ids = [...new Set(request.ids)];
        const stored = await storedByIds(scope, ids, ctx);
        let removed = 0;
        if (stored.size > 0) removed += expectKind(await scope.system.execute(prepared.inner as Prepared, ctx), "remove").removed;
        for (const id of ids) if (!stored.has(id) && (await exists(id))) removed++;
        return { kind: "remove", removed };
      }
      default:
        throw new TypeError(`the schema provider does not run ${request.kind} primitives`);
    }
  }

  const outside: Scope = { system, data: provider };
  const virtual: Provider = {
    name: "schema",
    capabilities: () => capabilities,
    collection: async (slug) => (slug === SCHEMA_COLLECTION ? INFO : null),
    prepare: (request, ctx) => prepareWith(system, request, ctx),
    execute: (prepared, ctx) => executeWith(outside, prepared, ctx),
  };
  const transactional = system as Provider & Required<Pick<Provider, "transaction">>;
  if (capabilities.transactions) {
    virtual.transaction = <T>(fn: (tx: ProviderTx) => Promise<T>, ctx: Ctx): Promise<T> =>
      transactional.transaction((stx) => {
        // D140: the data provider writes through the same transaction when it is the system storage.
        const scope: Scope = { system: stx, data: provider === system ? stx : provider };
        return fn({ prepare: (request, prepareCtx) => prepareWith(stx, request, prepareCtx), execute: (prepared, execCtx) => executeWith(scope, prepared, execCtx) });
      }, ctx);
  }
  return virtual;
}
