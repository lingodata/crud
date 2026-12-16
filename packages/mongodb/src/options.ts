// The options of the MongoDB provider, their defaults and validation, and the capabilities they declare.

import { ID_KEY, isSlug, type CollectionInfo, type CrudError, type IdKind, type KeySpec, type PrimitiveRequest, type ProviderCapabilities, type Resource } from "@crud-api/core";
import type { Operator } from "@unquery/core";
import { supportedOperators } from "@unquery/mongodb";
import type { MongoClient } from "mongodb";
import { keyProblem } from "./keys.ts";
import { MONGO_NATIVE_TAGS } from "./values.ts";
import { MONGO_PIPELINE_FORMAT, VIEW_STAGES, WRITING_STAGES } from "./views.ts";

/** A write primitive request, as passed to `failWrites`. */
export type WriteRequest = Extract<PrimitiveRequest, { kind: "insert" | "replace" | "remove" }>;

/** A Collection declared at construction: it exists before its MongoDB collection does (reads see it empty). */
export interface MongoCollectionOptions {
  /** Where the Resource ID is kept (D194); default `_id` (ID_KEY). */
  readonly key?: KeySpec;
  /** Client ID kinds of this Collection, overriding `idKinds` (SUB_WITH_IDS). */
  readonly idKinds?: readonly IdKind[];
}

export interface MongoProviderOptions {
  /** The connected client; owned by the caller, never closed by the provider. */
  readonly client: MongoClient;
  /** The database whose collections are the Collections. */
  readonly database: string;
  /** Provider name; default `mongodb`. */
  readonly name?: string;
  /** `transaction` available (WRITE_ATOMIC_TRANSACTIONAL); default detected with `hello` (D197). `true` on a deployment without them fails at creation. */
  readonly transactions?: boolean;
  /** Matched Count on `find` (META_MATCHED_COUNT); default true. */
  readonly count?: boolean;
  /** Offset pages (PAGINATION_OFFSET); default true. */
  readonly offset?: boolean;
  /** Cursor pages (PAGINATION_CURSOR); default true. */
  readonly cursor?: boolean;
  /** Largest page the provider serves (PAGINATION_LIMIT_MAX); default none. */
  readonly maxLimit?: number;
  /** Page size the provider suggests when the Client sends none; default none. */
  readonly defaultLimit?: number;
  /** Client IDs accepted (SUB_WITH_IDS); default true. */
  readonly clientIds?: boolean;
  /** Who generates new IDs (ID_UUID); default `core`. With `provider`, IDs are ObjectId hex strings (`_id` keys only). */
  readonly generator?: "core" | "provider";
  /** Client ID kinds; default `["uuid-hex", "uuid-base64url", "slug", "string"]`, as `@crud-api/memory`. */
  readonly idKinds?: readonly IdKind[];
  /** ECSON tags stored natively, a subset of `MONGO_NATIVE_TAGS` (D192); default all of them. */
  readonly nativeTypes?: Iterable<string>;
  /** Collections created on the first `create` (COLLECTION_CREATE_IMPLICIT); default true. */
  readonly implicitCollections?: boolean;
  /** System Collections (`@schema`, `@operations`, `<slug>/@views`) accepted (D198); default true. */
  readonly systemCollections?: boolean;
  /** Projection push-down on `find` and `findByIds`; default true. */
  readonly projection?: boolean;
  /** Sorting by Fields (PARAM_SORTING); default true. */
  readonly sortFields?: boolean;
  /** `null` and missing lowest (SORTING_NULLS); default true. */
  readonly sortNullsLowest?: boolean;
  /** UnQuery operators declared, a subset of the translator's (`@unquery/mongodb`); default all of them. */
  readonly operators?: Iterable<Operator>;
  /** Most matched Resources sorted in memory when MongoDB's order is not exact (D195); default 10 000; 0 never sorts in memory. */
  readonly sortInMemoryLimit?: number;
  /**
   * The time MongoDB may spend on each read of a `list` (and of the reads by Search Query), in ms, sent as `maxTimeMS`
   * (D333); default 30 000; 0 sets none. Past it the operation fails with UNSUPPORTED, `data.maxTimeMS`.
   */
  readonly maxTimeMS?: number;
  /** Collections that exist from the start, empty. */
  readonly collections?: Readonly<Record<string, MongoCollectionOptions>>;
  /** Collections with a schema of their own even without a `$jsonSchema` validator yet (D199). */
  readonly ownSchema?: readonly string[];
  /**
   * The aggregation stages a native View query may use, instead of D200's list (`VIEW_STAGES`). Any stage but `$out`
   * and `$merge` (a `find` never writes); what another stage reads (`$lookup`: other collections) is the operator's
   * responsibility. `$where`, `$function`, `$accumulator`, `$rand` and `$sampleRate` stay refused. A stage outside D200's
   * list takes no bound value except in a `pipeline` member (`$lookup`, `$unionWith`) and `$lookup.let` (D209).
   */
  readonly viewStages?: readonly string[];
  /** Adds the `testing` harness of the conformance kit; default false. */
  readonly testing?: boolean;
  /** Simulates a failure of one Resource's write (WRITE_PARTIAL), as `@crud-api/memory`: the returned error is thrown for that Resource. */
  readonly failWrites?: (request: WriteRequest, resource: Resource) => CrudError | undefined;
}

/** The options as the provider uses them, validated, with their defaults. */
export interface Settings {
  readonly name: string;
  readonly database: string;
  readonly generator: "core" | "provider";
  readonly nativeTypes: ReadonlySet<string>;
  readonly systemCollections: boolean;
  readonly projection: boolean;
  readonly sortInMemoryLimit: number;
  readonly maxTimeMS: number;
  /** The UnQuery operators declared: `options.operators`, a subset of the translator's, or all of them. */
  readonly operators: ReadonlySet<Operator>;
  /** The declared Collections, each with its frozen info. */
  readonly collections: ReadonlyMap<string, CollectionInfo>;
  /** D200: the stages a View may use. */
  readonly viewStages: ReadonlySet<string>;
  readonly failWrites: MongoProviderOptions["failWrites"];
  /** D199: the Collections with a schema of their own even without a `$jsonSchema` validator yet. */
  readonly ownSchema: ReadonlySet<string>;
}

const DEFAULT_KINDS: readonly IdKind[] = Object.freeze(["uuid-hex", "uuid-base64url", "slug", "string"] as IdKind[]);

/** D195: the default of `sortInMemoryLimit`. */
export const DEFAULT_SORT_IN_MEMORY_LIMIT = 10_000;

/** D333: the default of `maxTimeMS`. */
export const DEFAULT_MAX_TIME_MS = 30_000;

function nonNegativeInteger(value: number | undefined, name: string): number | undefined {
  if (value !== undefined && !(Number.isSafeInteger(value) && value >= 0)) throw new RangeError(`${name} must be a non-negative integer`);
  return value;
}

function positiveInteger(value: number | undefined, name: string): number | undefined {
  if (value !== undefined && !(Number.isSafeInteger(value) && value > 0)) throw new RangeError(`${name} must be a positive integer`);
  return value;
}

/** The info of a Collection: its key (default `_id`) and ID kinds. */
export function collectionInfo(slug: string, options: MongoCollectionOptions = {}): CollectionInfo {
  const info: { slug: string; key: KeySpec; idKinds?: readonly IdKind[] } = { slug, key: options.key ?? ID_KEY };
  if (options.idKinds !== undefined) info.idKinds = Object.freeze([...options.idKinds]);
  return Object.freeze(info);
}

/** Validates the options (RangeError, TypeError) and applies the defaults. */
export function resolveOptions(options: MongoProviderOptions): Settings {
  if (typeof options.database !== "string" || options.database === "") throw new RangeError("database must be a non-empty string");
  positiveInteger(options.maxLimit, "maxLimit");
  positiveInteger(options.defaultLimit, "defaultLimit");
  const nativeTypes = new Set(options.nativeTypes ?? MONGO_NATIVE_TAGS);
  for (const tag of nativeTypes) {
    if (!MONGO_NATIVE_TAGS.has(tag)) throw new RangeError(`nativeTypes: MongoDB has no native type for ${tag} (D192)`);
  }
  const operators = new Set<Operator>(options.operators ?? supportedOperators);
  for (const operator of operators) {
    // UnQuery PROVIDER_EXACT_OR_FAIL: an operator the translator cannot express is never declared.
    if (!supportedOperators.has(operator)) throw new RangeError(`operators: @unquery/mongodb does not translate ${operator}`);
  }
  const viewStages = new Set(options.viewStages ?? VIEW_STAGES);
  for (const stage of viewStages) {
    if (typeof stage !== "string" || !/^\$[A-Za-z]+$/.test(stage)) throw new RangeError(`viewStages: ${JSON.stringify(stage)} is not a stage name`);
    if (WRITING_STAGES.has(stage)) throw new RangeError(`viewStages: ${stage} writes, and a View only reads (D200)`);
  }
  const ownSchema = new Set(options.ownSchema ?? []);
  for (const slug of ownSchema) {
    if (typeof slug !== "string" || !isSlug(slug)) throw new RangeError(`ownSchema: ${JSON.stringify(slug)} is not the Slug of a Collection (D199)`);
  }
  const collections = new Map<string, CollectionInfo>();
  for (const [slug, collection] of Object.entries(options.collections ?? {})) {
    const info = collectionInfo(slug, collection);
    const problem = keyProblem(info.key);
    if (problem !== undefined) throw new RangeError(`collections.${slug}.key: ${problem} (D194)`);
    collections.set(slug, info);
  }
  return Object.freeze({
    name: options.name ?? "mongodb",
    database: options.database,
    generator: options.generator ?? "core",
    nativeTypes: Object.freeze(nativeTypes),
    systemCollections: options.systemCollections ?? true,
    projection: options.projection ?? true,
    sortInMemoryLimit: nonNegativeInteger(options.sortInMemoryLimit, "sortInMemoryLimit") ?? DEFAULT_SORT_IN_MEMORY_LIMIT,
    maxTimeMS: nonNegativeInteger(options.maxTimeMS, "maxTimeMS") ?? DEFAULT_MAX_TIME_MS,
    operators: Object.freeze(operators),
    collections,
    viewStages: Object.freeze(viewStages),
    failWrites: options.failWrites,
    ownSchema: Object.freeze(ownSchema),
  });
}

/** The capabilities the options declare, with `transactions` as resolved at creation (D197). */
export function capabilitiesOf(options: MongoProviderOptions, settings: Settings, transactions: boolean): ProviderCapabilities {
  const pagination: { offset: boolean; cursor: boolean; maxLimit?: number; defaultLimit?: number } = {
    offset: options.offset ?? true,
    cursor: options.cursor ?? true,
  };
  if (options.maxLimit !== undefined) pagination.maxLimit = options.maxLimit;
  if (options.defaultLimit !== undefined) pagination.defaultLimit = options.defaultLimit;
  return Object.freeze({
    operators: settings.operators,
    // D200, D203: the pipeline format serves Views only, so no Search Query format is declared (nor listed by Accept-Query).
    queryFormats: Object.freeze([]),
    viewFormats: Object.freeze([MONGO_PIPELINE_FORMAT]),
    nativeCombination: Object.freeze({ filter: true, sort: true }), // VIEW_COMBO_QUERY, VIEW_COMBO_SORT
    pagination: Object.freeze(pagination),
    sort: Object.freeze({ fields: options.sortFields ?? true, nullsLowest: options.sortNullsLowest ?? true }),
    projection: settings.projection,
    count: options.count ?? true,
    transactions,
    conditionalWrite: false,
    ids: Object.freeze({ clientIds: options.clientIds ?? true, generator: settings.generator, kinds: Object.freeze([...(options.idKinds ?? DEFAULT_KINDS)]) }),
    nativeTypes: settings.nativeTypes,
    implicitCollections: options.implicitCollections ?? true,
    systemCollections: settings.systemCollections,
  });
}
