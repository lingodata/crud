// The options of the Notion provider, their defaults and validation, and the capabilities they declare (D279).

import type { CrudError, PrimitiveRequest, ProviderCapabilities, Resource } from "@crud-api/core";
import { CORE_OPERATORS, type Operator } from "@unquery/core";
import { DEFAULT_MAX_RETRIES, DEFAULT_REQUESTS_PER_SECOND, type Fetch } from "./client.ts";
import { NOTION_NATIVE_TAGS } from "./values.ts";

/** A write primitive request, passed to `failWrites`. */
export type WriteRequest = Extract<PrimitiveRequest, { kind: "insert" | "replace" | "remove" }>;

export interface NotionProviderOptions {
  /** The integration's secret (never logged; read it from the environment). */
  readonly token: string;
  /**
   * The page under which the provider finds its Collections (every child database, by title) and creates new ones
   * (explicit creation, implicit creation, the system Collections). Optional when `collections` maps every Collection
   * and nothing is ever created.
   */
  readonly parent?: string;
  /** Collections mapped by hand: Slug to database ID or data source ID; these win over the databases under `parent`. */
  readonly collections?: Readonly<Record<string, string>>;
  /** The `fetch` to use; default the global one. */
  readonly fetch?: Fetch;
  readonly baseUrl?: string;
  /** D280: requests per second, evenly paced; default 3 (Notion's limit for plans below Business). */
  readonly requestsPerSecond?: number;
  /** D280: retries of a throttled or failed request; default 5. */
  readonly maxRetries?: number;
  /** Provider name, used in messages; default `notion`. */
  readonly name?: string;
  /** Matched Count (META_MATCHED_COUNT), by paging through every match; default true. */
  readonly count?: boolean;
  /** Offset pages (PAGINATION_OFFSET); default true. */
  readonly offset?: boolean;
  /** Cursor pages (PAGINATION_CURSOR); default true. */
  readonly cursor?: boolean;
  /** Largest page served (PAGINATION_LIMIT_MAX); default none. */
  readonly maxLimit?: number;
  /** Page size suggested when the Client sends none; default none. */
  readonly defaultLimit?: number;
  /** Collections created on the first `create` (COLLECTION_CREATE_IMPLICIT, D281); default false. */
  readonly implicitCollections?: boolean;
  /** System Collections (`@schema`, `@operations`, `<slug>/@views`) as databases under `parent` (D289); default true. */
  readonly systemCollections?: boolean;
  /** Sorting by Fields (PARAM_SORTING); default true. Only sorts Notion orders as the spec does are served (D287). */
  readonly sortFields?: boolean;
  /**
   * UnQuery operators declared; default the core set (OPS_CORE). Each condition runs in Notion exactly or fails
   * (D302); the Array set (`all`, `size`, `elemMatch`) translates on multi_select values in part.
   */
  readonly operators?: Iterable<Operator>;
  /** D288, D296: databases the provider creates get the Metadata columns; default true. */
  readonly metadataColumns?: boolean;
  /** D296: add the columns a feature needs to an existing database on first use (one data source update); default false. */
  readonly autoSetup?: boolean;
  /** The testing harness (`provider.testing`), for the conformance kit only; default false. */
  readonly testing?: boolean;
  /** Simulates the failure of one Resource's write (WRITE_PARTIAL), as `@crud-api/memory`: the returned error is thrown for it. */
  readonly failWrites?: (request: WriteRequest, resource: Resource) => CrudError | undefined;
}

/** The validated options, defaults applied. */
export interface Settings {
  readonly name: string;
  readonly parent: string | undefined;
  readonly collections: ReadonlyMap<string, string>;
  readonly requestsPerSecond: number;
  readonly maxRetries: number;
  readonly implicitCollections: boolean;
  readonly systemCollections: boolean;
  readonly metadataColumns: boolean;
  readonly autoSetup: boolean;
  readonly operators: ReadonlySet<Operator>;
  readonly failWrites: NotionProviderOptions["failWrites"];
}

function positiveInteger(value: number | undefined, name: string): number | undefined {
  if (value !== undefined && !(Number.isSafeInteger(value) && value > 0)) throw new RangeError(`${name} must be a positive integer`);
  return value;
}

/** Validates the options (RangeError, TypeError) and applies the defaults. */
export function resolveOptions(options: NotionProviderOptions): Settings {
  if (typeof options.token !== "string" || options.token === "") throw new TypeError("token must be a non-empty string");
  if (options.parent !== undefined && (typeof options.parent !== "string" || options.parent === "")) throw new TypeError("parent must be a page ID");
  const collections = new Map<string, string>();
  for (const [slug, id] of Object.entries(options.collections ?? {})) {
    if (typeof id !== "string" || id === "") throw new TypeError(`collections.${slug} must be a database or data source ID`);
    collections.set(slug, id);
  }
  positiveInteger(options.maxLimit, "maxLimit");
  positiveInteger(options.defaultLimit, "defaultLimit");
  // D264 (PAGINATION_LIMIT_MAX): the suggested page size is one the provider serves.
  if (options.maxLimit !== undefined && options.defaultLimit !== undefined && options.defaultLimit > options.maxLimit) {
    throw new RangeError(`defaultLimit (${options.defaultLimit}) must be at most maxLimit (${options.maxLimit})`);
  }
  const rate = options.requestsPerSecond ?? DEFAULT_REQUESTS_PER_SECOND;
  if (!(Number.isFinite(rate) && rate > 0)) throw new RangeError("requestsPerSecond must be a positive number");
  const retries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  if (!(Number.isSafeInteger(retries) && retries >= 0)) throw new RangeError("maxRetries must be a non-negative integer");
  return Object.freeze({
    name: options.name ?? "notion",
    parent: options.parent,
    collections,
    requestsPerSecond: rate,
    maxRetries: retries,
    implicitCollections: options.implicitCollections ?? false,
    systemCollections: options.systemCollections ?? true,
    metadataColumns: options.metadataColumns ?? true,
    autoSetup: options.autoSetup ?? false,
    operators: Object.freeze(new Set(options.operators ?? CORE_OPERATORS)),
    failWrites: options.failWrites,
  });
}

/** The capabilities the options declare. */
export function capabilitiesOf(options: NotionProviderOptions, settings: Settings): ProviderCapabilities {
  const pagination: { offset: boolean; cursor: boolean; maxLimit?: number; defaultLimit?: number } = {
    offset: options.offset ?? true,
    cursor: options.cursor ?? true,
  };
  if (options.maxLimit !== undefined) pagination.maxLimit = options.maxLimit;
  if (options.defaultLimit !== undefined) pagination.defaultLimit = options.defaultLimit;
  return Object.freeze({
    // D287, D302: filters run in Notion exactly or fail.
    operators: settings.operators,
    queryFormats: Object.freeze([]),
    pagination: Object.freeze(pagination),
    // D287: `nullsLowest` holds where a sort is served at all (a number descending puts empties last, as the spec).
    sort: Object.freeze({ fields: options.sortFields ?? true, nullsLowest: true }),
    projection: false, // the core applies the Projection; every property is read (D285)
    count: options.count ?? true,
    // D286: Notion has no transactions; writes on several Resources are partial (WRITE_PARTIAL).
    transactions: false,
    conditionalWrite: false,
    // D284: the Resource ID is always Notion's: a Client ID on create is NEGOTIATION (RES_NO_IDS).
    ids: Object.freeze({ clientIds: false, generator: "provider" as const, kinds: Object.freeze(["string" as const]) }),
    nativeTypes: NOTION_NATIVE_TAGS,
    implicitCollections: settings.implicitCollections,
    systemCollections: settings.systemCollections,
    lateWarnings: false, // every input-dependent Warning is reported in `prepare`
  });
}
