// The provider contract (design section 6): primitives the core composes into the Base operations.
// Every primitive call has two phases: `prepare` (pure, synchronous, no I/O) and `execute` (I/O), so that the core
// can collect every input-dependent failure and Warning, apply the strict policy and only then write
// (WRITE_ATOMIC_STRICT, PARAM_EXPECT_MATCH, META_WARN_PREFERENCE).

import type { Codec } from "@ecson/core";
import type { Filter, Operator } from "@unquery/core";
import type { IdKind, KeySpec, Page, Path, Projection, Resource, ResourceId, SortKey } from "./types.ts";
import type { Warning } from "./warnings.ts";

/** The native formats a View query may use (VIEW_QUERY_FORMAT): `queryFormats`, then the `viewFormats` not among them. */
export function viewQueryFormats(capabilities: Pick<ProviderCapabilities, "queryFormats" | "viewFormats">): readonly string[] {
  const extra = (capabilities.viewFormats ?? []).filter((format) => !capabilities.queryFormats.includes(format));
  return extra.length === 0 ? capabilities.queryFormats : [...capabilities.queryFormats, ...extra];
}

/** What a provider can do; the core rejects anything outside the declaration before calling `prepare`. */
export interface ProviderCapabilities {
  /** UnQuery operators the provider evaluates exactly (UnQuery PROVIDER_EXACT_OR_FAIL). */
  readonly operators: ReadonlySet<Operator>;
  /** Native Search Query formats, as media types (SEARCH_QUERY_FORMATS), listed by Accept-Query; usually empty. They serve Views too. */
  readonly queryFormats: readonly string[];
  /**
   * Native formats for View queries only (VIEW_QUERY_FORMAT), as media types: a View may be written and run in them, a
   * Search Query may not (they are not negotiated for one, nor listed by Accept-Query). Absent: none beyond `queryFormats`.
   */
  readonly viewFormats?: readonly string[];
  /**
   * What the provider applies to the items a native view query returns (`find` with `view`, D155): the Client's filter
   * (VIEW_COMBO_QUERY) and sort keys (VIEW_COMBO_SORT). Absent: neither, and the core fails such a combination with
   * UNSUPPORTED (VIEW_COMBO_UNSUPPORTED, VIEW_SORT_FIELDS).
   */
  readonly nativeCombination?: { readonly filter: boolean; readonly sort: boolean };
  readonly pagination: { readonly offset: boolean; readonly cursor: boolean; readonly maxLimit?: number; readonly defaultLimit?: number };
  /** `nullsLowest` must be true to sort at all (SORTING_NULLS). */
  readonly sort: { readonly fields: boolean; readonly nullsLowest: boolean };
  /** Projection push-down; the core always applies the projection again on returned Resources. */
  readonly projection: boolean;
  /** Matched Count of `find` (META_MATCHED_COUNT). */
  readonly count: boolean;
  /** Atomic writes on several Resources through `transaction` (WRITE_ATOMIC_TRANSACTIONAL). */
  readonly transactions: boolean;
  /** Compare-and-set on `replace` with `ifVersion`. */
  readonly conditionalWrite: boolean;
  /** Client IDs (SUB_WITH_IDS, RES_NO_IDS) and who generates new IDs (ID_UUID). */
  readonly ids: { readonly clientIds: boolean; readonly generator: "core" | "provider"; readonly kinds: readonly IdKind[] };
  /** ECSON tags stored natively, or `all`; other values are stored in plain JSON form (REPR_DOWNGRADE). */
  readonly nativeTypes: ReadonlySet<string> | "all";
  /** Collections created on the first `create` (COLLECTION_CREATE_IMPLICIT). */
  readonly implicitCollections: boolean;
  /** Accepts the system Collections `@schema`, `@operations` and `<slug>/@views` (design 6.10). */
  readonly systemCollections: boolean;
  /**
   * `execute` may report Warnings known only after writing (WRITE_STRICT_LATE_WARNINGS). Default false: the provider
   * reports every input-dependent Warning in `prepare` (D50).
   */
  readonly lateWarnings?: boolean;
}

/** What varies per Collection (design 6.2). */
export interface CollectionInfo {
  readonly slug: string;
  readonly key: KeySpec;
  /** Writes on several Resources of this Collection are atomic even without `capabilities.transactions`. */
  readonly atomic?: boolean;
  /** Client ID kinds accepted for this Collection, overriding `capabilities.ids.kinds` (SUB_WITH_IDS). */
  readonly idKinds?: readonly IdKind[];
  /**
   * A Resource the Collection shows but does not store (D138): `create`'s RES_CONFLICT pre-check and `clone`'s conflict
   * check ignore it, and the write goes to the provider, which stores the new Resource in its place. A write by ID or
   * by query over it is its creation: `beforeWrite` receives `previous: null` (`precondition` still the placeholder).
   */
  readonly isPlaceholder?: (resource: Resource) => boolean;
}

export interface Ctx {
  readonly signal?: AbortSignal;
}

export interface PrepareCtx extends Ctx {
  /** Warnings that depend only on the input, such as TYPE_DOWNGRADED (REPR_DOWNGRADE). */
  warn(warning: Warning): void;
  /**
   * The ECSON codec of the Server (design 6.4): the types of the enabled extensions, for sorting (`compareResources`),
   * composite keys (`idOf`, `setKey`) and ECSON tags. The core always passes it; absent, the default codec of `@ecson/core` applies.
   */
  readonly codec?: Codec;
}

export interface ExecCtx extends Ctx {
  warn(warning: Warning): void;
  /** As `PrepareCtx.codec`. */
  readonly codec?: Codec;
  /**
   * Set only while the operation runs asynchronously (D167): the provider may report the items done and, when known,
   * the total (ASYNC_PROGRESS). Non-negative integers, `total >= done` when given; other values are ignored, never
   * thrown.
   */
  progress?(done: number, total?: number): void;
}

/**
 * A native query rendered from a template (D155): text whose value segments the provider binds as parameters of the
 * Data source, never inserted as raw text (VIEW_TEMPLATE_ENCODING), or a JSON value whose exact interpolation tags were
 * replaced by host values with their types (VIEW_TEMPLATE_OBJECT, S74).
 */
export type RenderedQuery =
  | { readonly kind: "text"; readonly segments: readonly (string | { readonly value: unknown })[] }
  | { readonly kind: "json"; readonly value: unknown };

export type PrimitiveRequest =
  | {
      readonly kind: "find";
      readonly collection: string;
      readonly key: KeySpec;
      readonly filter: Filter | null;
      /** A Search Query in a native format the provider declared (SEARCH_QUERY_FORMATS); `filter` is then null. */
      readonly native?: { readonly format: string; readonly text: string };
      /**
       * A rendered native view query in a format the provider declared (D155): the provider runs it, then applies
       * `filter`, `sort`, `projection` and `page` to the items it returns (VIEW_COMBO_QUERY, HAVING-like for aggregated
       * rows). `filter` is then the Client's, null unless `nativeCombination.filter`; `sort` is empty (the native
       * order) unless `nativeCombination.sort`.
       */
      readonly view?: { readonly format: string; readonly query: RenderedQuery };
      /**
       * The sort keys, whose paths may have indexes. SORTING_ARRAY_PATH (D112): `getPath` and `compareResources`
       * read them as the rule says; the provider reports `SORT_ARRAY_PATH` in `execute` for each key path that crosses
       * an array in a matched Resource (`sortArrayPathWarnings` over every matched Resource, not only the page), or
       * fails in `prepare` (UNSUPPORTED) when it cannot sort so.
       */
      readonly sort: readonly SortKey[];
      readonly projection: Projection | null;
      readonly page: Page;
      readonly count: boolean;
      /**
       * The declared collation of the Field at `path` (Schema `SCHEMA_COLLATION_RESOLVE`, D270), for the conditions of
       * `filter` that name none; `undefined` means `exact`. Given to the UnQuery translator or evaluator (its
       * `collation` option). Absent: no extension declares collations, every Field is `exact`. The sort keys carry
       * theirs in `SortKey.collation`.
       */
      readonly collation?: CollationResolver;
    }
  | { readonly kind: "findByIds"; readonly collection: string; readonly key: KeySpec; readonly ids: readonly ResourceId[]; readonly projection: Projection | null }
  | { readonly kind: "insert"; readonly collection: string; readonly key: KeySpec; readonly resources: readonly Resource[] }
  | { readonly kind: "replace"; readonly collection: string; readonly key: KeySpec; readonly id: ResourceId; readonly resource: Resource; readonly ifVersion?: unknown }
  | { readonly kind: "remove"; readonly collection: string; readonly key: KeySpec; readonly ids: readonly ResourceId[] }
  /**
   * Changes the Data source's schema of a Collection (design 7.4, D138): `prepare` is the dry run (every `dbType`
   * accepted, else SCHEMA_INCOMPATIBLE); `execute` checks the stored data and changes the schema, or throws
   * SCHEMA_INCOMPATIBLE changing nothing (SCHEMA_SOURCE_APPLY, SCHEMA_SOURCE_INCOMPATIBLE). Modified Count: 0.
   */
  | { readonly kind: "applySchema"; readonly collection: string; readonly key: KeySpec; readonly schema: Record<string, unknown> };

export type PrimitiveResult =
  | { readonly kind: "find"; readonly resources: Resource[]; readonly matchedCount?: number; readonly nextCursor?: string | null }
  | { readonly kind: "findByIds"; readonly resources: Resource[] }
  /** The Resources as stored, in the order of the request, with provider-generated IDs when the provider generates them. */
  | { readonly kind: "insert"; readonly resources: Resource[] }
  | { readonly kind: "replace"; readonly resource: Resource }
  | { readonly kind: "remove"; readonly removed: number }
  | { readonly kind: "applySchema" };

/** The declared collation of a Field, by path (D270): a UnQuery named collation or a provider's native name; `undefined` is `exact`. */
export type CollationResolver = (path: readonly (string | number)[]) => string | undefined;

/** The native form of a primitive, produced by `prepare`; opaque to the core except for `request`. */
export interface Prepared {
  readonly request: PrimitiveRequest;
  readonly [member: string]: unknown;
}

/** The primitives available inside a transaction. */
export interface ProviderTx {
  prepare(request: PrimitiveRequest, ctx: PrepareCtx): Prepared;
  execute(prepared: Prepared, ctx: ExecCtx): Promise<PrimitiveResult>;
  /**
   * COLLECTION_CREATE_IMPLICIT inside the transaction: the Collection is created with the writes of `fn` and rolled
   * back with them, so a `create` that fails creates nothing (D51). Optional: without it, the core creates the
   * Collection with `Provider.createCollection` and undoes it with `dropEmptyCollection`.
   */
  createCollection?(slug: string, ctx: Ctx): Promise<CollectionInfo>;
}

/**
 * Seeding and inspection used only by tests and the conformance kit (design 10.4). `seed` and `snapshot` may return a
 * Promise: a Data source that does I/O seeds and reads through it, and the kit awaits both.
 */
export interface TestHarness {
  seed(collection: string, resources: readonly Resource[], info?: Partial<Omit<CollectionInfo, "slug">>): void | Promise<void>;
  snapshot(collection: string): Resource[] | undefined | Promise<Resource[] | undefined>;
  /**
   * How the value at `path` of a stored Resource is kept by the Data source (REPR_NATIVE_STORAGE): `ecsonTag` is the
   * ECSON tag the stored value reads back as without decoding (`null` when stored in plain JSON form, REPR_DOWNGRADE),
   * `nativeType` the Data source type name, free text. Optional: the conformance kit skips the cases that need it.
   */
  inspectNative?(
    collection: string,
    id: ResourceId,
    path: Path,
  ): { readonly ecsonTag: string | null; readonly nativeType: string } | Promise<{ readonly ecsonTag: string | null; readonly nativeType: string }>;
}

/**
 * What a Data source with a schema of its own offers to the Schema extension (design 7.4, D138). A provider without
 * these hooks has no own schema, accepts no `dbType` and cannot derive a schema (D148).
 */
export interface ProviderSchemaHooks {
  /** Schema section 1.5: the Data source enforces its own schema for this Collection. */
  ownSchema(collection: string, ctx: Ctx): boolean | Promise<boolean>;
  /** SCHEMA_DB_TYPE_CLIENT: the Data source accepts `dbType` for a Field described by `field` (pure). */
  acceptsDbType(dbType: string, field: Readonly<Record<string, unknown>>): boolean;
  /** SCHEMA_DB_TYPE_INFER: the dbType of a top-level Field of a Collection with its own schema (pure). */
  inferDbType(field: Readonly<Record<string, unknown>>): string | undefined;
  /** SCHEMA_VALUE_NO_ESTYPE: converts a value to `dbType`; throws a CrudError INVALID_INPUT when it cannot (pure). */
  convertValue(dbType: string, value: unknown): unknown;
  /** SCHEMA_DERIVE: the schema built from the Data source, or null when it cannot derive one. */
  deriveSchema?(collection: string, ctx: Ctx): Promise<Record<string, unknown> | null>;
  /**
   * SCHEMA_SOURCE_APPLY without a shared transaction (D305): whether the Data source's own schema already is what
   * `schema` (its `dbType`s inferred) describes, so that writing it changes nothing in the Data source and the schema
   * write alone meets the rule; `applySchema` then checks it again and changes nothing. Optional: without it, a schema
   * write that cannot share a transaction with the Data source fails with `UNSUPPORTED`.
   */
  sourceUnchanged?(collection: string, schema: Readonly<Record<string, unknown>> | boolean, ctx: Ctx): Promise<boolean>;
}

export interface Provider {
  readonly name: string;
  capabilities(): ProviderCapabilities;
  /** The Collection, or null when it does not exist (COLLECTION_NOT_FOUND). */
  collection(slug: string, ctx: Ctx): Promise<CollectionInfo | null>;
  listCollections?(ctx: Ctx): Promise<string[]>;
  /** COLLECTION_CREATE_IMPLICIT, when `capabilities.implicitCollections`. */
  createCollection?(slug: string, ctx: Ctx): Promise<CollectionInfo>;
  /**
   * Removes the Collection only when it holds no Resource, and tells whether it did. The core calls it to undo an
   * implicit creation made outside a transaction when the `create` then wrote nothing (COLLECTION_CREATE_IMPLICIT,
   * D51). Optional: without it, such a Collection stays, empty.
   */
  dropEmptyCollection?(slug: string, ctx: Ctx): Promise<boolean>;
  /** Pure, synchronous, no I/O: translates the request or throws a CrudError (UNSUPPORTED) when it cannot be exact. */
  prepare(request: PrimitiveRequest, ctx: PrepareCtx): Prepared;
  /**
   * VIEW_QUERY_READ_ONLY (S110): a View query in a native format must not change data, and the Server refuses, when the
   * View is written, a query it cannot guarantee to be read-only. Called by the Views extension when a View whose
   * `queryFormat` is one of the native formats this provider declares (`queryFormats` and `viewFormats`, never the
   * UnQuery formats) is written, and for the configuration Views it checks while the Server is built (D156): pure,
   * synchronous, no I/O. `query` is a rendering of the View's template in which every value segment is a placeholder
   * (`{ value: null }` in a text query; every exact interpolation tag replaced by `null` in an object query); a template
   * with sections is checked in several renderings (no section taken; every section taken once).
   *
   * Throws a CrudError `UNSUPPORTED`, rule `VIEW_QUERY_READ_ONLY`, when the query is not guaranteed to be read-only: a
   * writing stage or statement, a locking clause, a function that may change data or that the provider does not know to
   * be read-only. It must not throw for anything else, in particular for problems that depend on the parameter values,
   * for a rendering it cannot parse (a placeholder may stand where a value of another shape is needed), or for refusals
   * the execution reports anyway (malformed queries, misplaced values, constructs refused for other reasons): those stay
   * with `prepare` of `find` with `view`, which keeps every check it has. Optional: without it, a native query is
   * checked only when it runs.
   */
  checkViewQuery?(format: string, query: RenderedQuery): void;
  execute(prepared: Prepared, ctx: ExecCtx): Promise<PrimitiveResult>;
  /** Runs `fn` atomically: every write of `fn` happens, or none when `fn` throws (WRITE_ATOMIC_TRANSACTIONAL). */
  transaction?<T>(fn: (tx: ProviderTx) => Promise<T>, ctx: Ctx): Promise<T>;
  /** The Data source's own schema, for the Schema extension (design 7.4, D138); absent: none (D148). */
  readonly schema?: ProviderSchemaHooks;
  /**
   * Schema `SCHEMA_COLLATION_SOURCE` (D270): whether this provider honours the collation `name` exactly on every text
   * comparison and sort of a Field declared with it (a UnQuery named collation, or a native name of its own). Pure.
   * Absent: `exact` only. The Schema extension asks before storing a schema with the `collation` keyword, and fails
   * the write with UNSUPPORTED when the answer is false.
   */
  acceptsCollation?(name: string): boolean;
  readonly testing?: TestHarness;
}
