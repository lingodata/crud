// What every operation shares: the state of the server, the context of one operation and the I/O helpers that
// compose provider primitives (design 6.7) under the write policy (design 6.8).
import type { Codec } from "@ecson/core";
import type { Filter, Limits, ParseOptions } from "@unquery/core";
import { assertWritableDepth } from "../depth.ts";
import { downgrade } from "../downgrade.ts";
import { CrudError } from "../errors.ts";
import type { ExtensionRegistry, HookCtx, ListPlan, OwnedValues } from "../extensions.ts";
import type { FieldListItem } from "../field-list.ts";
import { assertValidId, idOf, isSlug } from "../ids.ts";
import { applyJsonPatch, applyMergePatch, DEFAULT_MAX_PATCHED_SIZE } from "../patch.ts";
import type { OperationRequest } from "../operation.ts";
import type { CollationResolver, CollectionInfo, Ctx, ExecCtx, Prepared, PrepareCtx, PrimitiveRequest, PrimitiveResult, Provider, ProviderCapabilities } from "../provider.ts";
import { collatedKeys, sortKeys } from "../sorting.ts";
import { canonicalId } from "../subject.ts";
import type { OperationName, Page, Projection, Representation, Resource, ResourceId, SortKey, SortPath } from "../types.ts";
import { strictPolicy, type CodeRegistry, type StrictPreference, type Warning, type WarningSink } from "../warnings.ts";
import type { Atomicity, WriteMode } from "../write-policy.ts";

/** What a server keeps after construction. */
export interface ServerState {
  readonly provider: Provider;
  readonly extensions: ExtensionRegistry;
  readonly codes: CodeRegistry;
  readonly specs: Readonly<Record<string, readonly string[]>>;
  readonly representations: readonly Representation[];
  readonly limits: {
    readonly maxLimit?: number | null;
    readonly defaultLimit?: number | null;
    readonly maxPatchedSize?: number;
    readonly maxMatched?: number;
    readonly query?: Limits;
  };
  readonly customParams: ReadonlySet<string>;
  /** UUIDv7 in `uuid-hex` from the injected clock and random source (ID_UUID, META_CORRELATION_ID). */
  readonly newUuid: () => string;
  /** New Resource IDs: `generateId` or `newUuid`. */
  readonly newId: () => ResourceId;
  readonly authorize: ((request: OperationRequest) => boolean | Promise<boolean>) | undefined;
  readonly onError: ((error: unknown) => void) | undefined;
  /** The ECSON codec of the Server (design 6.4, D75): sorting, composite keys, Search Queries, provider contexts. */
  readonly codec: Codec;
  /** The injected clock, Unix time in milliseconds (extension hooks, D116). */
  readonly clock: () => number;
}

/** The primitives the engine calls: the provider itself, or the `ProviderTx` of a transaction. */
export interface Io {
  prepare(request: PrimitiveRequest, ctx: PrepareCtx): Prepared;
  execute(prepared: Prepared, ctx: ExecCtx): Promise<PrimitiveResult>;
  createCollection?(slug: string, ctx: Ctx): Promise<CollectionInfo>;
}

/** Parameters after step 6 of design 6.3. */
export interface ParsedParams {
  /** Normalized Projection Parameter, or null when none was sent. */
  readonly projection: Projection | null;
  /** Sort keys of `list` (SORTING_DEFAULT always applied). */
  readonly sort: readonly SortKey[];
  /** The Client's Sorting Parameter as parsed, empty when none: a list operation's plan sorts before it (D155). */
  readonly sortItems: readonly FieldListItem<SortPath>[];
  /** The page of `list`. */
  readonly page: Page | null;
  readonly expectMatch: number | undefined;
  readonly denyUpsert: boolean;
  /** Parameters of enabled extensions the operation recognizes, by name (D116). */
  readonly extension: Readonly<Record<string, unknown>>;
}

/** The Search Query after step 8: an UnQuery model, or the text of a native format the provider declared. */
export interface ParsedQuery {
  readonly filter: Filter | null;
  readonly native?: { readonly format: string; readonly text: string };
}

/** Counts and flags of the Result metadata, filled while the operation runs. */
export interface Counters {
  matchedCount?: number;
  modifiedCount?: number;
  upserted?: boolean;
  nextCursor?: string | null;
  hasNext?: boolean;
  limit?: number | null;
  /** The reserved Fields handled by extensions of the one Resource of a single-Resource operation (D116). */
  reserved?: Record<string, unknown>;
  /** `HookCtx.annotate`: kept on success only (D138). */
  annotations?: Record<string, unknown>;
}

export interface OpContext {
  readonly server: ServerState;
  readonly request: OperationRequest;
  readonly operation: OperationName;
  /**
   * The provider of the Collection: the data provider, or the reserved provider of a claimed reserved Collection
   * (D138). `caps`, the write policy, transactions and implicit creation are its own.
   */
  readonly provider: Provider;
  info: CollectionInfo;
  readonly caps: ProviderCapabilities;
  /** COLLECTION_CREATE_IMPLICIT: the Collection is created right before the first write (D51). */
  pendingCreate: boolean;
  /** The implicit Collection was created outside a transaction: undone when the `create` writes nothing. */
  createdOutsideScope?: boolean;
  readonly strict: StrictPreference;
  readonly sink: WarningSink;
  readonly params: ParsedParams;
  query: ParsedQuery | null;
  readonly counters: Counters;
  io: Io;
  /** What the hook context keeps for the whole operation (D129, D137). */
  hooks?: HookState;
  /** The Field values the enabled extensions read themselves, OR-ed, or null (D138). */
  owned?: OwnedValues | null;
  /** The plan of an extension list operation, from step 7 (D155); `list` combines it with the Client's. */
  plan?: ListPlan;
  /** The declared collations of the Collection's Fields, from the one extension that declares them (D270); null: none. */
  collation?: CollationResolver | null;
  /** `ExecCtx.progress`, set only while the operation runs asynchronously (D167, ASYNC_PROGRESS). */
  progress?: (done: number, total?: number) => void;
}

/** The state the hook contexts of one operation share (D137). */
interface HookState {
  /** `collection` and Resource ID, as asked, of the Resources `HookCtx.read` already authorized. */
  readonly authorized: Set<string>;
  /** `collection` and canonical ID of the Resources `HookCtx.read` already read (null: none). */
  readonly reads: Map<string, Resource | null>;
  /** The keys of the Warnings in the sink, for `warnOnce`, and how many of them were keyed. */
  readonly warned: Set<string>;
  keyed: number;
  /** `HookCtx.local` (D138). */
  readonly local: Map<string, unknown>;
}

const hookState = (ctx: OpContext): HookState => (ctx.hooks ??= { authorized: new Set(), reads: new Map(), warned: new Set(), keyed: 0, local: new Map() });

/** A Warning's code and members without its message, the identity `warnOnce` compares (D116). */
function warningKey(warning: Warning): string {
  const { message: _, ...members } = warning;
  return JSON.stringify(Object.entries(members).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export const warnOf = (ctx: OpContext) => (warning: Warning): void => ctx.sink.warn(warning);

/** The context of extension hooks (D116). */
export const hookCtx = (ctx: OpContext): HookCtx => ({
  warn: warnOf(ctx),
  warnOnce: (warning) => {
    // The sink's Warnings are keyed once each, so a hook that reports thousands of Warnings stays linear (D137).
    const state = hookState(ctx);
    const list = ctx.sink.list;
    for (; state.keyed < list.length; state.keyed++) state.warned.add(warningKey(list[state.keyed] as Warning));
    if (state.warned.has(warningKey(warning))) return;
    ctx.sink.warn(warning);
  },
  clock: ctx.server.clock,
  principal: ctx.request.meta?.principal,
  codec: ctx.server.codec,
  stored: (resource) => downgrade(resource, ctx.caps.nativeTypes, ctx.server.codec).resource, // D128
  read: (collection, ids) => hookRead(ctx, collection, ids),
  // D138: an own data member, also for the name `__proto__` (an assignment would set the prototype instead).
  annotate: (name, value) => void Object.defineProperty((ctx.counters.annotations ??= {}), name, { value, writable: true, enumerable: true, configurable: true }),
  local: hookState(ctx).local, // D138
  input: ctx.request.meta?.input ?? "ecson", // D138
});

/**
 * `HookCtx.read` (D129, D137): the Resources of another Collection by ID, with the operation's I/O. Each distinct ID
 * is first authorized as a `get` with the request's metadata, before anything about the Collection or the ID is looked
 * at, as a `get` would (so a refusal never depends on whether they exist). Resources already read in the operation are
 * not read again.
 */
async function hookRead(ctx: OpContext, collection: string, ids: readonly ResourceId[]): Promise<(Resource | null)[] | null> {
  const server = ctx.server;
  if (typeof collection !== "string") return null;
  const state = hookState(ctx);
  if (server.authorize !== undefined) {
    for (const id of new Set(ids)) {
      const entry = JSON.stringify([collection, id]);
      if (state.authorized.has(entry)) continue;
      if (!(await server.authorize({ operation: "get", collection, id, ...(ctx.request.meta !== undefined ? { meta: ctx.request.meta } : {}) }))) {
        throw new CrudError("ACCESS_DENIED", `the Client is not allowed to read the Resource ${String(id)} of ${collection}`);
      }
      state.authorized.add(entry);
    }
  }
  if (!isSlug(collection) || server.extensions.claimant(collection) !== undefined) return null;
  const info = await server.provider.collection(collection, {});
  if (info === null) return null;
  // D138: an operation on a reserved Collection runs with another provider; data Collections are read from the data
  // provider itself, outside that provider's transaction.
  const io: Io = ctx.provider === server.provider ? ctx.io : server.provider;
  const options = withCodec(ctx);
  const canonical = ids.map((id) => {
    try {
      assertValidId(id, info.key, options);
      return canonicalId(id, info.key, options);
    } catch (error) {
      if (error instanceof CrudError) return undefined; // the key rejects it: no such Resource
      throw error;
    }
  });
  const entry = (id: ResourceId) => JSON.stringify([collection, id]);
  const wanted = [...new Set(canonical.filter((id): id is ResourceId => id !== undefined && !state.reads.has(entry(id))))];
  if (wanted.length > 0) {
    const request: PrimitiveRequest = { kind: "findByIds", collection, key: info.key, ids: wanted, projection: null };
    const result = expectKind(await io.execute(io.prepare(request, execCtx(ctx)), execCtx(ctx)), "findByIds");
    for (const id of wanted) state.reads.set(entry(id), null);
    for (const resource of result.resources) {
      const id = idOf(resource, info.key, options);
      if (id !== undefined) state.reads.set(entry(canonicalId(id, info.key, options)), resource);
    }
  }
  return canonical.map((id) => (id === undefined ? null : (state.reads.get(entry(id)) ?? null)));
}

/** Runs the `precondition` hooks on the current state of a Resource the write targets (D116). */
export async function precondition(ctx: OpContext, current: Resource | null): Promise<void> {
  await ctx.server.extensions.precondition({ operation: ctx.operation, collection: ctx.info.slug, current, params: ctx.params.extension }, hookCtx(ctx));
}

/**
 * The previous state `beforeWrite` receives for a Resource a write by ID or by query targets (D138): null for a
 * placeholder the Collection shows but does not store (`CollectionInfo.isPlaceholder`), so that the write is its
 * creation (Metadata records `created`); `precondition` still receives the placeholder.
 */
export function previousOf(ctx: OpContext, current: Resource): Resource | null {
  return ctx.info.isPlaceholder?.(current) === true ? null : current;
}

/** META_PROTOCOL_MIRROR: keeps the handled reserved Fields of the Resource a single-Resource operation read or wrote (D116). */
export function keepReserved(ctx: OpContext, resource: Resource | undefined): void {
  if (resource === undefined) return;
  const reserved: Record<string, unknown> = {};
  for (const field of ctx.server.extensions.handledFields) if (Object.hasOwn(resource, field)) reserved[field] = resource[field];
  if (Object.keys(reserved).length > 0) ctx.counters.reserved = reserved;
}

/** The options of `parseSearchQuery`: the Server's limits and its codec for ECSON values (design 6.4, D75). */
export const searchQueryOptions = (ctx: OpContext): ParseOptions => {
  const limits = ctx.server.limits.query;
  return { ...(limits !== undefined ? { limits } : {}), ecson: ctx.server.codec };
};

/** The codec option of the ID and sorting functions (D75). */
export const withCodec = (ctx: OpContext): { readonly codec: Codec } => ({ codec: ctx.server.codec });

/** The context of a provider primitive: the operation's Warning sink, the Server's codec and, asynchronously, `progress` (D167). */
export const execCtx = (ctx: OpContext): ExecCtx & PrepareCtx => {
  const progress = ctx.progress;
  return progress === undefined ? { warn: warnOf(ctx), codec: ctx.server.codec } : { warn: warnOf(ctx), codec: ctx.server.codec, progress };
};
const silent = (ctx: OpContext): PrepareCtx => ({ warn: () => {}, codec: ctx.server.codec });

/** Prepares one primitive with the current I/O, collecting its Warnings. */
export function prepare(ctx: OpContext, request: PrimitiveRequest): Prepared {
  return ctx.io.prepare(request, execCtx(ctx));
}

/** Prepares and executes a read (reads write nothing, so they may run before the strict policy of the writes). */
export async function read(ctx: OpContext, request: PrimitiveRequest): Promise<PrimitiveResult> {
  const prepared = prepare(ctx, request);
  return ctx.io.execute(prepared, execCtx(ctx));
}

function expectKind<K extends PrimitiveResult["kind"]>(result: PrimitiveResult, kind: K): Extract<PrimitiveResult, { kind: K }> {
  if (result.kind !== kind) throw new Error(`the provider answered a ${kind} primitive with a ${result.kind} result`);
  return result as Extract<PrimitiveResult, { kind: K }>;
}

/** The Resources with the given IDs, by canonical ID (no projection: the caller needs whole Resources). */
export async function readByIds(ctx: OpContext, ids: readonly ResourceId[]): Promise<Map<ResourceId, Resource>> {
  const found = new Map<ResourceId, Resource>();
  if (ids.length === 0) return found;
  const key = ctx.info.key;
  const result = expectKind(await read(ctx, { kind: "findByIds", collection: ctx.info.slug, key, ids, projection: null }), "findByIds");
  for (const resource of result.resources) {
    const id = idOf(resource, key, withCodec(ctx));
    if (id !== undefined) found.set(canonicalId(id, key, withCodec(ctx)), resource);
  }
  return found;
}

/** One Resource by ID, or null (RES_MATCHING_REQUIRED is the caller's). */
export async function readOne(ctx: OpContext, id: ResourceId): Promise<Resource | null> {
  return (await readByIds(ctx, [id])).get(canonicalId(id, ctx.info.key, withCodec(ctx))) ?? null;
}

export function notFound(id: ResourceId): CrudError {
  return new CrudError("NOT_FOUND", `Resource ${id} not found`, { rule: "RES_MATCHING_REQUIRED", target: "resource" });
}

/** WRITE_QUERY_LIMIT: the default number of Resources a ByQuery operation may match (`limits.maxMatched`, D329). */
export const DEFAULT_MAX_MATCHED = 10_000;

/**
 * Design 6.7, ByQuery operations: one logical `find` over every page (offset or cursor, whichever the provider
 * supports), sorted by the Resource ID so that pages are stable (SORTING_DEFAULT), with the provider's maximum
 * page size or no limit. Returns the exact matched set, deduplicated by Resource ID; the writes act on it and never
 * re-run the filter (principle 5).
 */
export async function findAll(ctx: OpContext, query: ParsedQuery): Promise<Resource[]> {
  const key = ctx.info.key;
  const { offset: canOffset, cursor: canCursor, maxLimit } = ctx.caps.pagination;
  const limit = maxLimit ?? null;
  const collation = ctx.collation ?? null;
  const base = {
    kind: "find" as const,
    collection: ctx.info.slug,
    key,
    filter: query.filter,
    sort: collatedKeys(sortKeys(null, key), collation),
    projection: null,
    count: false,
    ...(collation === null ? {} : { collation }),
  };
  const native = query.native !== undefined ? { native: query.native } : {};
  const seen = new Set<ResourceId>();
  const matched: Resource[] = [];
  // WRITE_QUERY_LIMIT (D329): paging stops as soon as the matched set passes `limits.maxMatched`, so the set held in
  // memory never grows past it; the exact count is not known then, and reading on to learn it is the cost avoided.
  const max = ctx.server.limits.maxMatched ?? DEFAULT_MAX_MATCHED;
  const collect = (resources: readonly Resource[]): number => {
    let added = 0;
    for (const resource of resources) {
      const id = idOf(resource, key, withCodec(ctx));
      const canonical = id === undefined ? undefined : canonicalId(id, key, withCodec(ctx));
      if (canonical !== undefined && seen.has(canonical)) continue;
      if (canonical !== undefined) seen.add(canonical);
      matched.push(resource);
      added++;
      if (matched.length > max) {
        throw new CrudError("UNSUPPORTED", `the Search Query matched more than ${max} Resources, the most this Server writes in one operation`, {
          rule: "WRITE_QUERY_LIMIT",
          data: { maxMatched: max },
        });
      }
    }
    return added;
  };
  if (canOffset || !canCursor) {
    let offset = 0;
    for (;;) {
      const page: Page = { kind: "offset", offset, limit };
      const result = expectKind(await read(ctx, { ...base, ...native, page }), "find");
      collect(result.resources);
      if (limit === null || result.resources.length < limit || result.resources.length === 0) break;
      offset += result.resources.length;
    }
  } else {
    let cursor: string | null = null;
    const cursors = new Set<string>();
    for (;;) {
      const page: Page = { kind: "cursor", cursor, limit };
      const result: Extract<PrimitiveResult, { kind: "find" }> = expectKind(await read(ctx, { ...base, ...native, page }), "find");
      collect(result.resources);
      const next: string | null = result.nextCursor ?? null;
      if (next === null || cursors.has(next) || result.resources.length === 0) break;
      cursors.add(next);
      cursor = next;
    }
  }
  return matched;
}

/** META_WARN_PREFERENCE: fails with STRICT_WARNINGS, the failing Warnings in `data.warnings` (design S6). */
export function checkStrict(ctx: OpContext): void {
  assertStrict(ctx.sink, ctx.strict);
}

/** The strict policy on the Warnings of a sink, before the operation context exists (D85). */
export function assertStrict(sink: WarningSink, preference: StrictPreference): void {
  const { fail, failing } = strictPolicy(sink.list, preference);
  if (fail) {
    throw new CrudError("STRICT_WARNINGS", `the operation produced ${failing.length} Warning(s) and the Client declared the strict preference`, {
      rule: "META_WARN_PREFERENCE",
      data: { warnings: failing.map((w) => ({ ...w })) },
    });
  }
}

/**
 * Hands the original of an INTERNAL error to `onError` (design 6.9). `execute` never throws, so a throwing `onError`,
 * or one returning a rejected promise, is ignored.
 */
export function reportError(server: ServerState, error: unknown): void {
  const onError = server.onError;
  if (onError === undefined) return;
  try {
    const returned: unknown = onError(error);
    if (returned instanceof Promise) returned.catch(() => {});
  } catch {
    // ignored: the Client already gets INTERNAL, and execute never throws (design 6.9)
  }
}

/** A provider failure as a CrudError: its own code, or INTERNAL with a generic detail (design 6.9). */
export function toCrudError(server: ServerState, error: unknown): CrudError {
  if (error instanceof CrudError && server.codes.isKnownError(error.code)) return error;
  reportError(server, error);
  return new CrudError("INTERNAL", "the Server or the Data source failed", { cause: error });
}

/** One write primitive and the Resources it writes. */
export interface WriteUnit {
  readonly request: PrimitiveRequest;
  /** Resource IDs written by the unit, for WRITE_FAILED (`undefined` when the provider generates it). */
  readonly ids: readonly (ResourceId | undefined)[];
  readonly prepared: Prepared;
  readonly preparedBy: Io;
}

/**
 * One write primitive, prepared. Every write unit is built before the first write, so the depth check of D108 on the
 * Resources it writes (REPR_DEPTH_LIMIT) fails the operation with nothing written.
 */
export function unit(ctx: OpContext, request: PrimitiveRequest, ids: readonly (ResourceId | undefined)[]): WriteUnit {
  if (request.kind === "insert") for (const resource of request.resources) assertWritableDepth(resource, ctx.server.codec);
  else if (request.kind === "replace") assertWritableDepth(request.resource, ctx.server.codec);
  return { request, ids, prepared: prepare(ctx, request), preparedBy: ctx.io };
}

export interface WriteOutcome {
  readonly unit: WriteUnit;
  readonly result?: PrimitiveResult;
  readonly error?: CrudError;
}

function modifiedBy(result: PrimitiveResult): number {
  switch (result.kind) {
    case "insert":
      return result.resources.length;
    case "replace":
      return 1;
    case "remove":
      return result.removed;
    default:
      return 0;
  }
}

/**
 * Executes the prepared writes in order. `atomic` and `single`: the first failure is thrown (inside a transaction it
 * rolls everything back, WRITE_ATOMIC_TRANSACTIONAL). `partial` (WRITE_PARTIAL): each failure becomes a
 * `WRITE_FAILED` Warning with the error code and the Resource ID when known, and the other units still run.
 * `counters.modifiedCount` follows every successful unit (WRITE_MODIFIED_COUNT).
 */
export async function executeWrites(ctx: OpContext, units: readonly WriteUnit[], mode: WriteMode): Promise<WriteOutcome[]> {
  const outcomes: WriteOutcome[] = [];
  const io = ctx.io;
  for (const u of units) {
    // `prepare` is pure, so preparing again with the transaction's primitives gives the same result; its Warnings
    // were already collected (D52).
    const prepared = u.preparedBy === io ? u.prepared : io.prepare(u.request, silent(ctx));
    try {
      const result = await io.execute(prepared, execCtx(ctx));
      ctx.counters.modifiedCount = (ctx.counters.modifiedCount ?? 0) + modifiedBy(result);
      outcomes.push({ unit: u, result });
    } catch (error) {
      if (mode !== "partial") throw error;
      const failure = toCrudError(ctx.server, error);
      for (const id of u.ids) {
        ctx.sink.warn({
          code: "WRITE_FAILED",
          message: `${id === undefined ? "a Resource" : `the Resource ${id}`} was not written: ${failure.message}`,
          error: failure.code,
          ...(id !== undefined ? { id } : {}),
        });
      }
      outcomes.push({ unit: u, error: failure });
    }
  }
  return outcomes;
}

/**
 * Runs `body` inside `provider.transaction()` when the write is transactional (design 6.8), with `ctx.io` switched
 * to the transaction's primitives; a failure rolls back and sets the Modified Count to 0. Otherwise runs `body`
 * with the provider itself.
 */
export async function inWriteScope<T>(ctx: OpContext, atomicity: Atomicity, body: () => Promise<T>): Promise<T> {
  const provider = ctx.provider; // D138
  if (!atomicity.transaction || provider.transaction === undefined) return body();
  const outer = ctx.io;
  try {
    return await provider.transaction(async (tx) => {
      ctx.io = tx;
      try {
        return await body();
      } finally {
        ctx.io = outer;
      }
    }, {});
  } catch (error) {
    ctx.counters.modifiedCount = 0; // rolled back: nothing was written
    throw error;
  }
}

/**
 * COLLECTION_CREATE_IMPLICIT: creates the Collection right before the first write, after every check passed (D51).
 * Inside a transaction whose primitives can create Collections, the creation is part of it and rolls back with it;
 * otherwise the provider creates it and `undoImplicitCollection` removes it again when the `create` writes nothing.
 */
export async function ensureCollection(ctx: OpContext): Promise<void> {
  if (!ctx.pendingCreate) return;
  const provider = ctx.provider; // D138
  const io = ctx.io;
  let info: CollectionInfo;
  if (io !== provider && io.createCollection !== undefined) {
    info = await io.createCollection(ctx.info.slug, {});
  } else {
    if (provider.createCollection === undefined) throw new Error("implicit creation needs provider.createCollection");
    info = await provider.createCollection(ctx.info.slug, {});
    ctx.createdOutsideScope = true;
  }
  if (info.key.kind !== ctx.info.key.kind) throw new Error(`createCollection returned a ${info.key.kind} key; implicit Collections use _id`);
  ctx.info = info;
  ctx.pendingCreate = false;
}

/**
 * D51: "a create that fails creates nothing". Removes a Collection created outside a transaction by
 * `ensureCollection` when nothing was written in it, through `dropEmptyCollection` (which keeps a Collection that
 * holds Resources). A failure here goes to `onError` and never hides the failure of the operation.
 */
export async function undoImplicitCollection(ctx: OpContext): Promise<void> {
  if (ctx.createdOutsideScope !== true || (ctx.counters.modifiedCount ?? 0) > 0) return;
  ctx.createdOutsideScope = false;
  const provider = ctx.provider; // D138
  if (provider.dropEmptyCollection === undefined) return;
  try {
    await provider.dropEmptyCollection(ctx.info.slug, {});
  } catch (error) {
    reportError(ctx.server, error);
  }
}

/** The patch of an operation (SUB_JSON_PATCH, SUB_MERGE_PATCH). */
export type PatchInput = NonNullable<OperationRequest["patch"]>;

/**
 * Applies a patch in memory to a copy of the Resource; failures are INVALID_PATCH. The result holds at most
 * `limits.maxPatchedSize` values (PATCH_SIZE_LIMIT, D323).
 */
export function applyPatch(ctx: OpContext, resource: Resource, patch: PatchInput): Resource {
  const max = ctx.server.limits.maxPatchedSize ?? DEFAULT_MAX_PATCHED_SIZE;
  return patch.type === "json-patch" ? applyJsonPatch(resource, patch.ops, max) : applyMergePatch(resource, patch.doc, max);
}
