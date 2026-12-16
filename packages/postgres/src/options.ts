// The options of the PostgreSQL provider, their defaults and validation, and the capabilities they declare.

import type { CrudError, IdKind, PrimitiveRequest, ProviderCapabilities, Resource } from "@crud-api/core";
import type { Operator } from "@unquery/core";
import { supportedOperators } from "@unquery/postgres";
import type { Pool } from "pg";
import { POSTGRES_NATIVE_TAGS } from "./values.ts";
import { checkIdentifier } from "./values.ts";
import { DEFAULT_VIEW_TIMEOUT_MS, SQL_VIEW_FORMAT, viewFunctions } from "./views.ts";

/** A write primitive request, passed to `failWrites`. */
export type WriteRequest = Extract<PrimitiveRequest, { kind: "insert" | "replace" | "remove" }>;

/**
 * Native SQL Views (D243). A View reads what the role of `pool` may read (its GRANTs and row-level security policies
 * are the access control, joins included); it must not be a superuser nor bypass row-level security.
 */
export interface PostgresViewsOptions {
  /** A pool whose role has `SELECT` only on what the host exposes to Views; default the provider's pool. */
  readonly pool?: Pool;
  /** `statement_timeout` of each statement of a View, in milliseconds; default 5 000. */
  readonly timeoutMs?: number;
  /** `pg_catalog` functions allowed besides the built-in allow-list (`VIEW_FUNCTIONS`); never a refused one. */
  readonly functions?: readonly string[];
  /** Accept a superuser or `BYPASSRLS` role for Views (tests and notebooks only). */
  readonly allowSuperuser?: boolean;
}

/** The validated View options (D243). */
export interface ViewSettings {
  readonly timeoutMs: number;
  readonly functions: ReadonlySet<string>;
  readonly allowSuperuser: boolean;
}

export interface PostgresProviderOptions {
  /** The connection pool; owned by the caller, never ended by the provider (D228). */
  readonly pool: Pool;
  /** The PostgreSQL schema whose tables are the Collections (D229); default `public`. It must exist. */
  readonly schema?: string;
  /** Provider name, used in messages; default `postgres`. */
  readonly name?: string;
  /** Atomic writes on several Resources through `transaction` (D240); default true. */
  readonly transactions?: boolean;
  /** Matched Count (META_MATCHED_COUNT); default true. */
  readonly count?: boolean;
  /** Offset pages (PAGINATION_OFFSET); default true. */
  readonly offset?: boolean;
  /** Cursor pages (PAGINATION_CURSOR); default true. */
  readonly cursor?: boolean;
  /** Largest page served (PAGINATION_LIMIT_MAX); default none. */
  readonly maxLimit?: number;
  /** Page size suggested when the Client sends none; default none. */
  readonly defaultLimit?: number;
  /** Client IDs accepted (SUB_WITH_IDS); default true. The core generates new IDs (D236). */
  readonly clientIds?: boolean;
  /** Client ID kinds; default `["uuid-hex", "uuid-base64url", "slug", "string"]`, as `@crud-api/memory`. */
  readonly idKinds?: readonly IdKind[];
  /** ECSON tags stored natively, a subset of `POSTGRES_NATIVE_TAGS` (D230); default all of them. */
  readonly nativeTypes?: Iterable<string>;
  /** Collections created on the first `create` (COLLECTION_CREATE_IMPLICIT, D237); default false. */
  readonly implicitCollections?: boolean;
  /** System Collections (`@schema`, `@operations`, `<slug>/@views`) as tables (D241); default true. */
  readonly systemCollections?: boolean;
  /** Projection push-down on `find` and `findByIds`; default true. */
  readonly projection?: boolean;
  /** Sorting by Fields (PARAM_SORTING); default true. */
  readonly sortFields?: boolean;
  /** `null` and missing lowest (SORTING_NULLS); default true. */
  readonly sortNullsLowest?: boolean;
  /** UnQuery operators declared, a subset of the translator's (`@unquery/postgres`, D56); default all of them. */
  readonly operators?: Iterable<Operator>;
  /** Most matched Resources sorted in memory when PostgreSQL's order is not exact (D238); default 10 000. */
  readonly sortInMemoryLimit?: number;
  /** Create the `_meta` composite types at creation (D235); default true. */
  readonly setup?: boolean;
  /** Tables the provider creates get a `_meta` column (D235); default true. */
  readonly metaColumn?: boolean;
  /** Add the `_meta` column to an existing table without it on first use (D320); default false. */
  readonly autoSetup?: boolean;
  /**
   * Native SQL Views (D243): off by default (D328), since whoever writes a View runs its SQL with the role of `views.pool`;
   * an object turns them on (`{}` with the provider's pool), `false` or absent leaves them off.
   */
  readonly views?: PostgresViewsOptions | false;
  /** The testing harness (`provider.testing`), for the conformance kit only; default false. */
  readonly testing?: boolean;
  /** Simulates the failure of one Resource's write (WRITE_PARTIAL), as `@crud-api/memory`: the returned error is thrown for it. */
  readonly failWrites?: (request: WriteRequest, resource: Resource) => CrudError | undefined;
}

/** The validated options, defaults applied. */
export interface Settings {
  readonly name: string;
  readonly schema: string;
  readonly nativeTypes: ReadonlySet<string>;
  readonly projection: boolean;
  readonly implicitCollections: boolean;
  readonly systemCollections: boolean;
  /** D235: create the `_meta` types at creation; give the tables the provider creates a `_meta` column. */
  readonly setup: boolean;
  readonly metaColumn: boolean;
  /** D320: add the `_meta` column to a table without it on first use. */
  readonly autoSetup: boolean;
  /** D240: `transaction(fn)` offered and declared. */
  readonly transactions: boolean;
  readonly sortInMemoryLimit: number;
  /** UnQuery operators declared (`capabilities.operators`). */
  readonly operators: ReadonlySet<Operator>;
  readonly failWrites: PostgresProviderOptions["failWrites"];
  /** D243: native SQL Views, or null when `views: false`. */
  readonly views: ViewSettings | null;
}

const DEFAULT_KINDS: readonly IdKind[] = Object.freeze(["uuid-hex", "uuid-base64url", "slug", "string"] as IdKind[]);

/** D238: default `sortInMemoryLimit`. */
export const DEFAULT_SORT_IN_MEMORY_LIMIT = 10_000;

function nonNegativeInteger(value: number | undefined, name: string): number | undefined {
  if (value !== undefined && !(Number.isSafeInteger(value) && value >= 0)) throw new RangeError(`${name} must be a non-negative integer`);
  return value;
}

function positiveInteger(value: number | undefined, name: string): number | undefined {
  if (value !== undefined && !(Number.isSafeInteger(value) && value > 0)) throw new RangeError(`${name} must be a positive integer`);
  return value;
}

/** Validates the options (RangeError, TypeError) and applies the defaults. */
export function resolveOptions(options: PostgresProviderOptions): Settings {
  if (typeof options.pool?.connect !== "function") throw new TypeError("pool must be a pg Pool");
  const schema = options.schema ?? "public";
  if (typeof schema !== "string" || schema === "") throw new RangeError("schema must be a non-empty string");
  try {
    checkIdentifier(schema, [], "the schema name");
  } catch (error) {
    throw new RangeError(`schema: ${(error as Error).message}`);
  }
  positiveInteger(options.maxLimit, "maxLimit");
  positiveInteger(options.defaultLimit, "defaultLimit");
  // D264 (PAGINATION_LIMIT_MAX): the suggested page size is one the provider serves.
  if (options.maxLimit !== undefined && options.defaultLimit !== undefined && options.defaultLimit > options.maxLimit) {
    throw new RangeError(`defaultLimit (${options.defaultLimit}) must be at most maxLimit (${options.maxLimit})`);
  }
  const nativeTypes = new Set(options.nativeTypes ?? POSTGRES_NATIVE_TAGS);
  for (const tag of nativeTypes) if (!POSTGRES_NATIVE_TAGS.has(tag)) throw new RangeError(`nativeTypes: ${tag} has no native PostgreSQL form (D230)`);
  // D328: off unless configured, so writing a View never runs SQL the host did not choose to allow.
  const views = options.views === undefined || options.views === false ? null : viewSettings(options.views);
  const operators = new Set(options.operators ?? supportedOperators);
  for (const op of operators) if (!supportedOperators.has(op)) throw new RangeError(`operators: ${String(op)} is not translated by @unquery/postgres`);
  return Object.freeze({
    name: options.name ?? "postgres",
    schema,
    nativeTypes: Object.freeze(nativeTypes),
    projection: options.projection ?? true,
    implicitCollections: options.implicitCollections ?? false,
    systemCollections: options.systemCollections ?? true,
    transactions: options.transactions ?? true,
    setup: options.setup ?? true,
    metaColumn: options.metaColumn ?? true,
    autoSetup: options.autoSetup ?? false,
    sortInMemoryLimit: nonNegativeInteger(options.sortInMemoryLimit, "sortInMemoryLimit") ?? DEFAULT_SORT_IN_MEMORY_LIMIT,
    operators: Object.freeze(operators),
    failWrites: options.failWrites,
    views,
  });
}

function viewSettings(options: PostgresViewsOptions): ViewSettings {
  if (options.pool !== undefined && typeof options.pool?.connect !== "function") throw new TypeError("views.pool must be a pg Pool");
  return Object.freeze({
    timeoutMs: positiveInteger(options.timeoutMs, "views.timeoutMs") ?? DEFAULT_VIEW_TIMEOUT_MS,
    functions: viewFunctions(options.functions ?? []),
    allowSuperuser: options.allowSuperuser === true,
  });
}

/** The capabilities the options declare. */
export function capabilitiesOf(options: PostgresProviderOptions, settings: Settings): ProviderCapabilities {
  const pagination: { offset: boolean; cursor: boolean; maxLimit?: number; defaultLimit?: number } = {
    offset: options.offset ?? true,
    cursor: options.cursor ?? true,
  };
  if (options.maxLimit !== undefined) pagination.maxLimit = options.maxLimit;
  if (options.defaultLimit !== undefined) pagination.defaultLimit = options.defaultLimit;
  return Object.freeze({
    // Filters come through `@unquery/postgres` (D56): every operator it translates exactly, or the subset given.
    operators: settings.operators,
    queryFormats: Object.freeze([]),
    pagination: Object.freeze(pagination),
    sort: Object.freeze({ fields: options.sortFields ?? true, nullsLowest: options.sortNullsLowest ?? true }),
    projection: settings.projection,
    count: options.count ?? true,
    // D240: `transaction(fn)`, one REPEATABLE READ transaction, unless `transactions: false` (the kit's configurations);
    // without it every primitive is still atomic on its own (one PostgreSQL transaction each, `CollectionInfo.atomic`).
    transactions: settings.transactions,
    // D240: the core's read-compare-write inside a REPEATABLE READ transaction is exact; no native compare-and-set.
    conditionalWrite: false,
    ids: Object.freeze({ clientIds: options.clientIds ?? true, generator: "core" as const, kinds: Object.freeze([...(options.idKinds ?? DEFAULT_KINDS)]) }),
    nativeTypes: settings.nativeTypes,
    implicitCollections: settings.implicitCollections,
    systemCollections: settings.systemCollections,
    lateWarnings: false, // every input-dependent Warning is reported in `prepare` (D229)
    // D243: native SQL Views, a View-only format (D203); the Client's filter and sort apply to the View's rows.
    ...(settings.views === null ? {} : { viewFormats: Object.freeze([SQL_VIEW_FORMAT]), nativeCombination: Object.freeze({ filter: true, sort: true }) }),
  });
}
