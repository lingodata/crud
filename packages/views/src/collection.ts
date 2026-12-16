// D160: the `<slug>/@views` virtual provider (VIEW_COLLECTION, VIEW_SLUG, VIEW_READ, VIEW_ID_CONFLICT). It serves the
// reserved Collection `<slug>/@views` of every Collection of the data provider over the system storage (the stored
// Views, in its Collection `<slug>/@views`) and the configuration Views of `slug`, so that every Base operation
// applies to Views (D6, D138), as the `@schema` provider of the Schema extension does (D140).
import {
  assertValidId,
  cloneValue,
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
import type { SchemaValidator } from "@crud-api/schema";
import type { Codec } from "@ecson/core";
import { createMatcher, evaluatorOperators, UnQueryError, type Operator } from "@unquery/core";

/** The suffix of the reserved Collection of the Views of a Collection (VIEW_COLLECTION). */
const SUFFIX = "/@views";

/** The Slug of the Collection whose Views `collection` holds, or undefined when it is not `<slug>/@views`. */
export function slugOf(collection: string): string | undefined {
  if (typeof collection !== "string" || !collection.endsWith(SUFFIX)) return undefined;
  const slug = collection.slice(0, -SUFFIX.length);
  return isSlug(slug) ? slug : undefined;
}

/** The reserved Collection of the Views of `slug`, also the system Collection that stores them (design 6.10). */
export const viewsOf = (slug: string): string => `${slug}${SUFFIX}`;

/** What the virtual provider and the hooks work with: the providers `attach` received and the configuration (D156). */
export interface ViewsEnv {
  /** The data provider: which Collections exist, their Resource IDs (VIEW_ID_CONFLICT) and native formats. */
  readonly provider: Provider;
  /** The system storage of design 6.10, whose Collections `<slug>/@views` keep the stored Views. */
  readonly system: Provider;
  readonly codec: Codec;
  /** The validator of the Schema extension, for `params` and `schema` (D157). */
  readonly validator: SchemaValidator;
  /** The configuration Views, normalized as a write would store them, by Collection Slug and name (read-only). */
  readonly config: ReadonlyMap<string, ReadonlyMap<string, Resource>>;
}

/** The primitives the virtual provider reads and writes with: the providers themselves, or a transaction's. */
interface Io {
  prepare(request: PrimitiveRequest, ctx: PrepareCtx): Prepared;
  execute(prepared: Prepared, ctx: ExecCtx): Promise<PrimitiveResult>;
}

/** The I/O of one primitive: the system storage's, and the data provider's (the same transaction when it is the same provider). */
interface Scope {
  readonly system: Io;
  readonly data: Io;
}

const BRAND = Symbol("@crud-api/views prepared");

interface ViewsPrepared extends Prepared {
  readonly [BRAND]: true;
  /** `find`: the compiled filter, or null for none. */
  readonly matcher?: ((resource: unknown) => boolean) | null;
}

/** Reads the extension makes for itself report no Warning: they are not what the Client asked (D140). */
export const silent = (codec: Codec | undefined): PrepareCtx & ExecCtx => ({ warn: () => {}, ...(codec !== undefined ? { codec } : {}) });

function expectKind<K extends PrimitiveResult["kind"]>(result: PrimitiveResult, kind: K): Extract<PrimitiveResult, { kind: K }> {
  if (result.kind !== kind) throw new Error(`the system storage answered a ${kind} primitive with a ${result.kind} result`);
  return result as Extract<PrimitiveResult, { kind: K }>;
}

/** The stored Views of a Collection with the given names, by name. */
export async function storedByIds(io: Io, collection: string, ids: readonly ResourceId[], codec: Codec | undefined): Promise<Map<ResourceId, Resource>> {
  const found = new Map<ResourceId, Resource>();
  if (ids.length === 0) return found;
  const request: PrimitiveRequest = { kind: "findByIds", collection, key: ID_KEY, ids, projection: null };
  const result = expectKind(await io.execute(io.prepare(request, silent(codec)), silent(codec)), "findByIds");
  for (const resource of result.resources) found.set(resource._id as ResourceId, resource);
  return found;
}

/** Every stored View of a Collection, page after page as the system storage serves them. */
export async function storedAll(io: Io, systemCaps: ProviderCapabilities, collection: string, codec: Codec | undefined): Promise<Resource[]> {
  const { offset: canOffset, cursor: canCursor, maxLimit } = systemCaps.pagination;
  const limit = maxLimit ?? null;
  const base = { kind: "find" as const, collection, key: ID_KEY, filter: null, sort: sortKeys(null, ID_KEY), projection: null, count: false };
  const ctx = silent(codec);
  const all: Resource[] = [];
  if (canOffset || !canCursor) {
    for (let offset = 0; ; ) {
      const request: PrimitiveRequest = { ...base, page: { kind: "offset", offset, limit } };
      const result = expectKind(await io.execute(io.prepare(request, ctx), ctx), "find");
      all.push(...result.resources);
      if (limit === null || result.resources.length < limit) return all;
      offset += result.resources.length;
    }
  }
  const seen = new Set<string>();
  for (let cursor: string | null = null; ; ) {
    const request: PrimitiveRequest = { ...base, page: { kind: "cursor", cursor, limit } };
    const result: Extract<PrimitiveResult, { kind: "find" }> = expectKind(await io.execute(io.prepare(request, ctx), ctx), "find");
    all.push(...result.resources);
    const next: string | null = result.nextCursor ?? null;
    if (next === null || seen.has(next) || result.resources.length === 0) return all;
    seen.add(next);
    cursor = next;
  }
}

/** The View of a Collection with that name, configuration first (a stored View never shadows it), or null (D161). */
export async function findView(env: ViewsEnv, slug: string, name: string): Promise<Resource | null> {
  if (!isSlug(name)) return null; // VIEW_SLUG: no View has another name
  const configured = env.config.get(slug)?.get(name);
  if (configured !== undefined) return cloneValue(configured);
  return (await storedByIds(env.system, viewsOf(slug), [name], env.codec)).get(name) ?? null;
}

/** The names of every View of a Collection, stored or configuration (VIEW_ID_CONFLICT on the data side). */
export async function viewNames(env: ViewsEnv, slug: string): Promise<Set<string>> {
  const stored = await storedAll(env.system, env.system.capabilities(), viewsOf(slug), env.codec);
  return new Set([...stored.map((view) => view._id as string), ...(env.config.get(slug)?.keys() ?? [])]);
}

/**
 * VIEW_ID_CONFLICT on the View side, before anything is written: CONFLICT when `name` is the Resource ID of a Resource
 * of the Collection `slug`, read with the data provider (the `beforeWrite` of a View write, D160).
 */
export async function assertNameFree(env: ViewsEnv, slug: string, name: unknown, codec: Codec | undefined): Promise<void> {
  const taken = await resourceNamed(env.provider, env.provider, slug, [name], codec);
  if (taken !== undefined) throw new CrudError("CONFLICT", `the Collection ${slug} has a Resource with the ID ${taken}, so no View can have that name`, { rule: "VIEW_ID_CONFLICT" });
}

/**
 * VIEW_ID_CONFLICT: the first of `names` that is the Resource ID of a Resource of the Collection `slug`, read with `io`
 * (the data provider, or its transaction); undefined when none is, or when the Collection does not exist.
 */
async function resourceNamed(io: Io, provider: Provider, slug: string, names: readonly unknown[], codec: Codec | undefined): Promise<string | undefined> {
  const info = await provider.collection(slug, {});
  if (info === null) return undefined;
  const ids = names.filter((name): name is string => {
    try {
      assertValidId(name, info.key, codec !== undefined ? { codec } : {});
      return true;
    } catch (error) {
      if (error instanceof CrudError) return false; // no Resource can have that ID
      throw error;
    }
  });
  if (ids.length === 0) return undefined;
  const request: PrimitiveRequest = { kind: "findByIds", collection: slug, key: info.key, ids, projection: null };
  const result = expectKind(await io.execute(io.prepare(request, silent(codec)), silent(codec)), "findByIds");
  if (result.resources.length === 0) return undefined;
  return info.key.kind === "id" ? (ids.find((id) => result.resources.some((r) => r._id === id)) ?? ids[0]) : ids[0];
}

/**
 * The evaluator's operators without `regex` (D324): a JavaScript `RegExp` backtracks and would run a Client's
 * pattern in the Server's process, so a Search Query with `regex` here fails with `UNSUPPORTED` (OPS_UNSUPPORTED_FAIL).
 */
const OPERATORS: ReadonlySet<Operator> = Object.freeze(new Set([...evaluatorOperators].filter((op) => op !== "regex")));

/** Creates the virtual provider of every `<slug>/@views` (D160). */
export function viewsProvider(env: ViewsEnv): Provider {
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
    // VIEW_SLUG: a View is named by the Client; the core never generates the name (generator `provider`), nor does this provider.
    ids: Object.freeze({ clientIds: true, generator: "provider" as const, kinds: Object.freeze(["slug", "string"] as const) }),
    nativeTypes: systemCaps.nativeTypes,
    implicitCollections: false,
    systemCollections: false,
  });
  const infos = new Map<string, CollectionInfo>();
  const infoOf = (name: string): CollectionInfo => {
    let info = infos.get(name);
    if (info === undefined) {
      info = Object.freeze({ slug: name, key: ID_KEY, idKinds: Object.freeze(["slug", "string"] as const) });
      infos.set(name, info);
    }
    return info;
  };
  const codecOf = (ctx: PrepareCtx | ExecCtx): Codec => ctx.codec ?? env.codec;

  function slugOfRequest(request: PrimitiveRequest): string {
    const slug = slugOf(request.collection);
    if (slug === undefined) throw new TypeError(`the views provider serves only <slug>${SUFFIX} Collections, not ${request.collection}`);
    return slug;
  }

  function prepareWith(io: Io, request: PrimitiveRequest, ctx: PrepareCtx): Prepared {
    slugOfRequest(request);
    switch (request.kind) {
      case "find": {
        const format = request.native?.format ?? request.view?.format;
        if (format !== undefined) throw new CrudError("UNSUPPORTED", `the Search Query format ${format} is not supported`, { rule: "SEARCH_QUERY_FORMATS" });
        if (request.page.kind !== "offset") throw new CrudError("UNSUPPORTED", "cursor pages are not supported", { rule: "PAGINATION_CURSOR" });
        let matcher: ViewsPrepared["matcher"] = null;
        if (request.filter !== null) {
          try {
            matcher = createMatcher(request.filter, { ecson: codecOf(ctx) });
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
        // D160: the system storage prepares the write, so that its downgrade Warnings are the ones reported.
        return Object.freeze({ [BRAND]: true as const, request, inner: io.prepare(request, ctx) });
      default:
        throw new TypeError(`the views provider does not run ${request.kind} primitives`);
    }
  }

  /** VIEW_SLUG, VIEW_READ: the stored Views of `slug` united with its configuration Views, which win on equal names. */
  async function everyView(scope: Scope, slug: string, ctx: ExecCtx): Promise<Resource[]> {
    const config = env.config.get(slug) ?? new Map<string, Resource>();
    const stored = (await storedAll(scope.system, systemCaps, viewsOf(slug), codecOf(ctx))).filter((view) => !config.has(view._id as string));
    return [...stored, ...[...config.values()].map((view) => cloneValue(view))];
  }

  /**
   * VIEW_ID_CONFLICT: a View cannot take the name of a Resource of its Collection. Read with the data provider's I/O of
   * the same transaction when it is the system storage, so that a Resource created meanwhile is seen (D160).
   */
  async function assertNoResource(scope: Scope, slug: string, names: readonly unknown[], ctx: ExecCtx): Promise<void> {
    const taken = await resourceNamed(scope.data, provider, slug, names, codecOf(ctx));
    if (taken !== undefined) {
      throw new CrudError("CONFLICT", `the Collection ${slug} has a Resource with the ID ${taken}, so no View can have that name`, { rule: "VIEW_ID_CONFLICT" });
    }
  }

  async function executeWith(scope: Scope, prepared: Prepared, ctx: ExecCtx): Promise<PrimitiveResult> {
    if ((prepared as Partial<ViewsPrepared>)[BRAND] !== true) throw new TypeError("execute: the prepared request does not come from the views provider");
    ctx.signal?.throwIfAborted();
    const request = prepared.request;
    const slug = slugOfRequest(request);
    switch (request.kind) {
      case "find": {
        const matcher = (prepared as ViewsPrepared).matcher ?? null;
        let resources = await everyView(scope, slug, ctx);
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
        const config = env.config.get(slug);
        const stored = await storedByIds(scope.system, request.collection, ids.filter((id) => config?.has(id) !== true), codecOf(ctx));
        const resources: Resource[] = [];
        for (const id of ids) {
          const configured = config?.get(id);
          const found = configured !== undefined ? cloneValue(configured) : stored.get(id);
          if (found !== undefined) resources.push(found);
        }
        return { kind: "findByIds", resources };
      }
      case "insert": {
        await assertNoResource(scope, slug, request.resources.map((r) => r._id), ctx);
        return scope.system.execute(prepared.inner as Prepared, ctx);
      }
      case "replace": {
        if ((await storedByIds(scope.system, request.collection, [request.id], codecOf(ctx))).size > 0) return scope.system.execute(prepared.inner as Prepared, ctx);
        // A replace whose target is not stored (removed meanwhile) creates it: an insert, checked as one.
        await assertNoResource(scope, slug, [request.resource._id], ctx);
        const insert: PrimitiveRequest = { kind: "insert", collection: request.collection, key: ID_KEY, resources: [request.resource] };
        const written = expectKind(await scope.system.execute(scope.system.prepare(insert, silent(codecOf(ctx))), ctx), "insert");
        return { kind: "replace", resource: written.resources[0] as Resource };
      }
      case "remove":
        // Only stored Views are removed: `precondition` refuses every write on a configuration View (VIEW_WRITE_UNSUPPORTED).
        return scope.system.execute(prepared.inner as Prepared, ctx);
      default:
        throw new TypeError(`the views provider does not run ${request.kind} primitives`);
    }
  }

  const outside: Scope = { system, data: provider };
  const virtual: Provider = {
    name: "views",
    capabilities: () => capabilities,
    // VIEW_COLLECTION: `<slug>/@views` exists when the Collection `slug` does.
    collection: async (name) => {
      const slug = slugOf(name);
      return slug !== undefined && (await provider.collection(slug, {})) !== null ? infoOf(name) : null;
    },
    prepare: (request, ctx) => prepareWith(system, request, ctx),
    execute: (prepared, ctx) => executeWith(outside, prepared, ctx),
  };
  const transactional = system as Provider & Required<Pick<Provider, "transaction">>;
  if (capabilities.transactions) {
    virtual.transaction = <T>(fn: (tx: ProviderTx) => Promise<T>, ctx: Ctx): Promise<T> =>
      transactional.transaction((stx) => {
        // D160: the data provider reads through the same transaction when it is the system storage.
        const scope: Scope = { system: stx, data: provider === system ? stx : provider };
        return fn({ prepare: (request, prepareCtx) => prepareWith(stx, request, prepareCtx), execute: (prepared, execCtx) => executeWith(scope, prepared, execCtx) });
      }, ctx);
  }
  return virtual;
}
