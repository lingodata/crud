// The in-memory provider: the whole provider contract of @crud-api/core over JavaScript maps, without persistence.
// Filtering uses the UnQuery evaluator over the whole Collection (it is the oracle the design allows here), sorting
// uses the core comparator (SORTING_NULLS, SORTING_TYPES, SORTING_SAME_TYPE, SORTING_ARRAY_PATH).

import {
  applyProjection,
  assertOperators,
  cloneValue,
  compareResources,
  CrudError,
  downgrade,
  ID_KEY,
  idOf,
  isPlainObject,
  mapUnQueryError,
  setKey,
  sortArrayPathWarnings,
  sortKeys,
  tagOf,
  type CollectionInfo,
  type Ctx,
  type ExecCtx,
  type IdKind,
  type KeySpec,
  type Prepared,
  type PrepareCtx,
  type PrimitiveRequest,
  type PrimitiveResult,
  type Provider,
  type ProviderCapabilities,
  type ProviderSchemaHooks,
  type ProviderTx,
  type RenderedQuery,
  type Resource,
  type ResourceId,
  type TestHarness,
  type Warning,
} from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { collationKey, createMatcher, DEFAULT_COLLATION, evaluatorOperators, formatPath, isNamedCollation, parseJsonFilter, UnQueryError, valuesEqual, type Filter, type Operator } from "@unquery/core";
import { checkPipelineReadOnly, DEFAULT_CODEC, groupRows, MEMORY_PIPELINE_FORMAT, parsePipeline, type Group } from "./pipeline.ts";


/** A write primitive request, as passed to `failWrites`. */
export type WriteRequest = Extract<PrimitiveRequest, { kind: "insert" | "replace" | "remove" }>;

/** A Collection declared at construction (empty). */
export interface MemoryCollectionOptions {
  /** Where the Resource ID is kept; default `_id` (ID_KEY). */
  readonly key?: KeySpec;
  /** Writes on several Resources of this Collection are declared atomic (CollectionInfo.atomic). */
  readonly atomic?: boolean;
  /** Client ID kinds of this Collection, overriding `idKinds` (SUB_WITH_IDS). */
  readonly idKinds?: readonly IdKind[];
}

/**
 * The schema simulation (D149): Collections with a schema of their own, with their initial columns (Field to dbType).
 * The `dbType` vocabulary is `text`, `integer`, `number`, `boolean`, `timestamp`, `bigint` and `json` (`DB_TYPES`).
 */
export interface MemorySchemaOptions {
  /** The Collections that enforce a schema of their own, each with its initial columns; they exist from the start. */
  readonly ownSchema?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /**
   * The Collections of `ownSchema` have a fixed set of Fields, their columns, as a table (S105, S106); default false.
   * A write naming a top-level Field without a column (but `_id`, the key Fields and `_meta`), or a value its column
   * cannot hold, fails with UNSUPPORTED in `prepare` (REPR_NATIVE_STORAGE); a column without a value is stored, and
   * read, as `null` (FIELDS_MISSING_AS_NULL), also in the Resources already stored when `applySchema` adds a column.
   * A column `applySchema` removes is dropped with its values, as a table drops it (SCHEMA_SOURCE_APPLY, S108).
   */
  readonly fixedFields?: boolean;
  /**
   * Constraints of the Data source on the Collections of `ownSchema` (S106, D261), checked by `execute` on each
   * Resource an `insert` or `replace` writes, before writing any: a refusal is INVALID_INPUT naming the Resource
   * (`data.id`, rule REPR_NATIVE_STORAGE), as a database constraint; an ID already stored stays CONFLICT (RES_CONFLICT).
   */
  readonly constraints?: Readonly<Record<string, readonly MemoryConstraint[]>>;
  /**
   * The default text collation of the Collections of `ownSchema`, as a Data source whose containers carry one (D270;
   * Schema SCHEMA_COLLATION_SOURCE, SCHEMA_COLLATION_DERIVE): `{ "<slug>": "<collation>" }`, one of the UnQuery named
   * collations. `deriveSchema` states it at the root of the derived schema, and `applySchema` accepts a root
   * `collation` only when it equals the Collection's (UNSUPPORTED otherwise, naming no Field: the root names none).
   */
  readonly collation?: Readonly<Record<string, string>>;
}

/**
 * A constraint of the simulated Data source (D261), named as a database names its constraints, JSON so that vectors
 * can declare it: `notNull`, a column that must hold a value other than `null`; `unique`, columns whose values no two
 * Resources share (a Resource with `null` or no value in one of them shares nothing, as SQL's `UNIQUE`; equality is
 * UnQuery's `eq`); `check`, an UnQuery filter in its JSON syntax every Resource written must match (unlike SQL's
 * `CHECK`, a `null` it does not match fails it: write `{ "@or": [{ "f": null }, ...] }` for a nullable column).
 */
export type MemoryConstraint =
  | { readonly name: string; readonly notNull: string }
  | { readonly name: string; readonly unique: readonly string[] }
  | { readonly name: string; readonly check: Readonly<Record<string, unknown>> };

/** Every capability can be toggled, so that tests reach each branch of the core. */
export interface MemoryOptions {
  /** Provider name; default `memory`. */
  readonly name?: string;
  /** `transaction` available (WRITE_ATOMIC_TRANSACTIONAL); default true. When false the method is absent. */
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
  /** Who generates new IDs (ID_UUID); default `core`. With `provider`, IDs are `"1"`, `"2"`, ... per Collection. */
  readonly generator?: "core" | "provider";
  /**
   * Client ID kinds; default `["uuid-hex", "uuid-base64url", "slug", "string"]`: any valid Resource ID (ID_STRING).
   * `["uuid-hex"]` makes a Collection that takes only UUIDs, so other valid IDs fail with NEGOTIATION (RES_NO_IDS, D113).
   */
  readonly idKinds?: readonly IdKind[];
  /** ECSON tags stored natively (such as `$date`), or `all` (default); other values are downgraded (REPR_DOWNGRADE). */
  readonly nativeTypes?: "all" | Iterable<string>;
  /**
   * Integers the simulated Data source holds exactly; default `unbounded`. With `int64` (D218), a `bigint` outside int64 has
   * no native type and its plain JSON form, a JSON number, no exact one either, so its write fails with UNSUPPORTED
   * before anything is written (REPR_DOWNGRADE, REPR_NATIVE_STORAGE), as in MongoDB.
   */
  readonly integers?: "unbounded" | "int64";
  /** Collections created on the first `create` (COLLECTION_CREATE_IMPLICIT); default false. */
  readonly implicitCollections?: boolean;
  /** System Collections (`@schema`, `@operations`, `<slug>/@views`) accepted; default true. */
  readonly systemCollections?: boolean;
  /** Sorting by Fields (PARAM_SORTING); default true. */
  readonly sortFields?: boolean;
  /** `null` and missing lowest (SORTING_NULLS); default true. */
  readonly sortNullsLowest?: boolean;
  /** Projection push-down: `find` and `findByIds` apply the Projection themselves; default false (full copies). */
  readonly projection?: boolean;
  /** TYPE_DOWNGRADED reported by `execute` after writing instead of `prepare` (WRITE_STRICT_LATE_WARNINGS); default false. */
  readonly lateWarnings?: boolean;
  /** UnQuery operators declared; default every operator of the evaluator (`evaluatorOperators`). */
  readonly operators?: Iterable<Operator>;
  /** Native Search Query formats declared (SEARCH_QUERY_FORMATS); default none. Needs `nativeQuery`. */
  readonly queryFormats?: readonly string[];
  /**
   * The native `pipeline` format (D162): declared in `queryFormats` and run by the provider itself, for `list` with a
   * native Search Query and for the native queries of Views. `filter` and `sort` say whether the provider combines the
   * Client's filter and sort with the items of a view query (`nativeCombination`); each default true.
   */
  readonly pipeline?: boolean | { readonly filter?: boolean; readonly sort?: boolean };
  /** Translates a native Search Query into a filter, inside `prepare` (pure). */
  readonly nativeQuery?: (format: string, text: string) => Filter | null;
  /** Collections that exist from the start, empty. */
  readonly collections?: Readonly<Record<string, MemoryCollectionOptions>>;
  /** Simulates a failure of one Resource's write (WRITE_PARTIAL): the returned error is thrown for that Resource. */
  readonly failWrites?: (request: WriteRequest, resource: Resource) => CrudError | undefined;
  /** Simulates a Data source with a schema of its own (D149, design 7.4); without it the provider has no `schema` hooks (D148). */
  readonly schema?: MemorySchemaOptions;
}

/** The capabilities, with the addition `lateWarnings` (WRITE_STRICT_LATE_WARNINGS). */
export type MemoryCapabilities = ProviderCapabilities & { readonly lateWarnings: boolean };

/** The testing harness of the memory provider: `seed` and `snapshot` are synchronous, `inspectNative` is present (REPR_NATIVE_STORAGE). */
export interface MemoryTestHarness extends TestHarness {
  seed(collection: string, resources: readonly Resource[], info?: Partial<Omit<CollectionInfo, "slug">>): void;
  snapshot(collection: string): Resource[] | undefined;
  inspectNative: NonNullable<TestHarness["inspectNative"]>;
}

export interface MemoryProvider extends Provider {
  capabilities(): MemoryCapabilities;
  readonly testing: MemoryTestHarness;
}

// ---------------------------------------------------------------------------------------------------------------
// State

interface Store {
  info: CollectionInfo;
  docs: Map<ResourceId, Resource>;
  /**
   * The columns (Field to dbType) of a Collection with a schema of its own, `null` for any other (D149). Never mutated
   * in place (`applySchema` swaps in a new map), so the copy-on-write snapshot of a transaction rolls them back.
   */
  columns: ReadonlyMap<string, string> | null;
  /** Next candidate of the provider-generated IDs (`generator: "provider"`). */
  nextId: number;
  /** The constraints of the Collection (D261); swapped, never mutated in place, as `columns`. */
  constraints: readonly Constraint[];
}

/** A `MemoryConstraint` checked (D261): `check` compiled once. */
type Constraint =
  | { readonly name: string; readonly kind: "notNull"; readonly fields: readonly [string] }
  | { readonly name: string; readonly kind: "unique"; readonly fields: readonly string[] }
  | { readonly name: string; readonly kind: "check"; readonly fields: null; readonly matcher: (resource: Resource) => boolean };

type State = Map<string, Store>;

/** Design 6.10: system Collections are `@name` or `<slug>/@name` (Slugs never contain `@`, COLLECTION_SLUG). */
export const isSystemCollection = (slug: string): boolean => slug.startsWith("@") || slug.includes("/@");

function freezeInfo(slug: string, options: MemoryCollectionOptions = {}): CollectionInfo {
  const info: { slug: string; key: KeySpec; atomic?: boolean; idKinds?: readonly IdKind[] } = { slug, key: options.key ?? ID_KEY };
  if (options.atomic !== undefined) info.atomic = options.atomic;
  if (options.idKinds !== undefined) info.idKinds = Object.freeze([...options.idKinds]);
  return Object.freeze(info);
}

const newStore = (info: CollectionInfo, columns: ReadonlyMap<string, string> | null = null, constraints: readonly Constraint[] = []): Store => ({
  info,
  docs: new Map(),
  columns,
  nextId: 1,
  constraints,
});

/** Copy-on-write snapshot: Resources are never mutated in place (writes replace them), so the maps are enough. */
const copyState = (state: State): State => new Map([...state].map(([slug, store]) => [slug, { ...store, docs: new Map(store.docs) }]));

/** The JavaScript type of a stored value, as `testing.inspectNative` reports it (`nativeType`, free text). */
function typeName(value: unknown): string {
  if (value === null) return "null";
  if (typeof value !== "object") return typeof value;
  if (Array.isArray(value)) return "Array";
  const proto = Object.getPrototypeOf(value) as { constructor?: { name?: unknown } } | null;
  return typeof proto?.constructor?.name === "string" && proto.constructor.name !== "" ? proto.constructor.name : "Object";
}

/** The value at `path` of a stored Resource: members of plain objects, indexes of arrays; throws when there is none. */
function valueAt(resource: Resource, path: readonly string[]): unknown {
  let value: unknown = resource;
  for (let i = 0; i < path.length; i++) {
    const segment = path[i] as string;
    if (Array.isArray(value) && /^(0|[1-9][0-9]*)$/.test(segment) && Number(segment) < value.length) value = value[Number(segment)];
    else if (isPlainObject(value) && Object.hasOwn(value, segment)) value = value[segment];
    else throw new Error(`inspectNative: no value at ${path.slice(0, i + 1).join(".")}`);
  }
  return value;
}

// ---------------------------------------------------------------------------------------------------------------
// Schema simulation (D149): the dbType vocabulary, and what each one stores and converts.

/** The `dbType` vocabulary of the simulated Data source (D149). */
const DB_TYPES: ReadonlySet<string> = Object.freeze(new Set(["text", "integer", "number", "boolean", "timestamp", "bigint", "json"]));

/** The JSON Schema keywords that describe a dbType in a derived schema (SCHEMA_DERIVE); `inferDbType` maps each back to it. */
const DERIVED: Readonly<Record<string, Readonly<Record<string, unknown>>>> = Object.freeze({
  text: { type: "string" },
  integer: { type: "integer" },
  number: { type: "number" },
  boolean: { type: "boolean" },
  timestamp: { type: "string", format: "date-time" },
  bigint: { estype: "bigint" },
  json: {},
});

/** Whether a stored value is of the dbType (D149); `json` takes any value. */
function isOfDbType(dbType: string, value: unknown): boolean {
  switch (dbType) {
    case "text":
      return typeof value === "string";
    case "integer":
      return Number.isSafeInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "timestamp":
      return value instanceof Date && !Number.isNaN(value.getTime());
    case "bigint":
      return typeof value === "bigint";
    default:
      return DB_TYPES.has(dbType);
  }
}

const ISO_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/** An ISO 8601 date-time with an offset, whose date exists (`Date.parse` would roll 2026-02-31 over to March). */
function parseDateTime(text: string): Date | undefined {
  const match = ISO_DATE_TIME.exec(text);
  if (match === null) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  // The last day of the month; `setUTCFullYear` keeps the years 0000 to 0099, which `Date.UTC` maps to 1900 to 1999.
  const last = new Date(0);
  last.setUTCFullYear(year, month, 0);
  if (month < 1 || month > 12 || day < 1 || day > last.getUTCDate()) return undefined;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** SCHEMA_VALUE_NO_ESTYPE: the value as the dbType stores it, or INVALID_INPUT when it cannot be converted (D149). */
function convertValue(dbType: string, value: unknown): unknown {
  if (value === null) return null;
  let converted: unknown;
  if (dbType === "timestamp") {
    if (typeof value === "string") converted = parseDateTime(value);
    else if (Number.isSafeInteger(value)) converted = new Date(value as number); // epoch milliseconds
    else converted = value;
  } else if (dbType === "bigint") {
    if (typeof value === "string" && /^-?[0-9]+$/.test(value)) converted = BigInt(value);
    else if (Number.isSafeInteger(value)) converted = BigInt(value as number);
    else converted = value;
  } else converted = value;
  if (!isOfDbType(dbType, converted)) {
    throw new CrudError("INVALID_INPUT", `the value cannot be converted to ${dbType}`, { rule: "SCHEMA_VALUE_NO_ESTYPE" });
  }
  return converted;
}

/** SCHEMA_DB_TYPE_INFER: the dbType of a top-level Field (D149). */
function inferDbType(field: Readonly<Record<string, unknown>>): string {
  if (field.estype === "date" || field.estype === "instant" || (field.type === "string" && field.format === "date-time")) return "timestamp";
  if (field.estype === "bigint") return "bigint";
  switch (field.type) {
    case "string":
      return "text";
    case "integer":
      return "integer";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    default:
      return "json";
  }
}

/** The Field that holds the Resource ID of a Collection with an `id` key; the column of the ID is always `text`. */
const ID_KEY_FIELD = "_id";
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** The `_meta` member (Metadata META_FIELD), which the provider keeps outside the columns (S109). */
const META_FIELD = "_meta";

/** `fixedFields`: the top-level members a Resource holds without a column, `_id`, the key Fields and `_meta`. */
function columnFree(key: KeySpec): ReadonlySet<string> {
  const free = new Set([ID_KEY_FIELD, META_FIELD]);
  if (key.kind === "composite") for (const path of key.paths) if (path[0] !== undefined) free.add(path[0]);
  return free;
}

/**
 * `fixedFields` (S106, REPR_NATIVE_STORAGE): every other top-level member of the Resource needs a column that holds its
 * value (`null` always fits); otherwise UNSUPPORTED, naming the Field. Checked on the values as received, before the
 * downgrade: a typed column has no place for the plain JSON form of another type either (S107).
 */
function assertColumns(resource: Resource, columns: ReadonlyMap<string, string>, free: ReadonlySet<string>, slug: string): void {
  for (const name of Object.keys(resource)) {
    if (free.has(name)) continue;
    const dbType = columns.get(name);
    const value = resource[name];
    if (dbType !== undefined && (value === null || isOfDbType(dbType, value))) continue;
    const field = formatPath([name]);
    const message = dbType === undefined ? `the Collection ${slug} has no column for ${field}` : `${field}: the ${dbType} column cannot hold the value`;
    throw new CrudError("UNSUPPORTED", message, { rule: "REPR_NATIVE_STORAGE", data: { field } });
  }
}

/** `fixedFields` (S105, FIELDS_MISSING_AS_NULL): the Resource with `null` in each column it has no value for; itself when none. */
function fillColumns(resource: Resource, columns: ReadonlyMap<string, string>): Resource {
  let filled: Resource | undefined;
  for (const field of columns.keys()) {
    if (Object.hasOwn(resource, field)) continue;
    filled ??= { ...resource };
    // An own data member, also for a column named `__proto__` (an assignment would set the prototype instead).
    Object.defineProperty(filled, field, { value: null, writable: true, enumerable: true, configurable: true });
  }
  return filled ?? resource;
}

/** The columns of a schema being applied: the top-level properties with a `dbType`, but the Resource ID (D149). */
function columnsOf(schema: Record<string, unknown>): Map<string, string> {
  const columns = new Map<string, string>();
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  for (const [field, property] of Object.entries(properties)) {
    if (field !== ID_KEY_FIELD && isPlainObject(property) && typeof property.dbType === "string") columns.set(field, property.dbType);
  }
  return columns;
}

/** D261: the constraints of `constraints.<slug>`, checked when the provider is created (a RangeError for a bad one). */
function parseConstraints(slug: string, list: unknown, columns: ReadonlyMap<string, string>): Constraint[] {
  if (!Array.isArray(list)) throw new RangeError(`schema.constraints.${slug} must be a list of constraints`);
  const names = new Set<string>();
  return list.map((entry: unknown) => {
    const where = `schema.constraints.${slug}`;
    if (!isPlainObject(entry) || typeof entry.name !== "string" || entry.name === "") throw new RangeError(`${where}: each constraint is an object with a non-empty name`);
    const { name } = entry;
    if (names.has(name)) throw new RangeError(`${where}: two constraints are named ${name}`);
    names.add(name);
    const kinds = ["notNull", "unique", "check"].filter((kind) => Object.hasOwn(entry, kind));
    if (kinds.length !== 1 || Object.keys(entry).length !== 2) throw new RangeError(`${where}.${name}: exactly one of notNull, unique and check, beside name`);
    const column = (field: unknown): string => {
      if (typeof field !== "string" || !columns.has(field)) throw new RangeError(`${where}.${name}: ${JSON.stringify(field)} is not a column of ${slug}`);
      return field;
    };
    if (kinds[0] === "notNull") return { name, kind: "notNull", fields: [column(entry.notNull)] as const };
    if (kinds[0] === "unique") {
      if (!Array.isArray(entry.unique) || entry.unique.length === 0) throw new RangeError(`${where}.${name}: unique is a non-empty list of columns`);
      return { name, kind: "unique", fields: Object.freeze(entry.unique.map(column)) };
    }
    let matcher: (resource: Resource) => boolean;
    try {
      if (!isPlainObject(entry.check)) throw new TypeError("not an object");
      matcher = createMatcher(parseJsonFilter(entry.check as Parameters<typeof parseJsonFilter>[0], { ecson: DEFAULT_CODEC }), { ecson: DEFAULT_CODEC });
    } catch (error) {
      throw new RangeError(`${where}.${name}: check is not a valid UnQuery filter: ${(error as Error).message}`);
    }
    return { name, kind: "check", fields: null, matcher };
  });
}

const CONSTRAINT_KINDS = { notNull: "a NOT NULL", unique: "a unique", check: "a CHECK" } as const;

/** D261: the refusal of a constraint, INVALID_INPUT naming the Resource, worded as `@crud-api/postgres` words it (D232). */
function constraintError(constraint: Constraint, id: ResourceId): CrudError {
  const message = `the Resource ${id} does not satisfy ${CONSTRAINT_KINDS[constraint.kind]} constraint of its table (the constraint ${constraint.name})`;
  return new CrudError("INVALID_INPUT", message, { rule: "REPR_NATIVE_STORAGE", data: { id } });
}

/** The value of a top-level Field for a constraint: missing reads as `null`, as a column without a value. */
const columnValue = (resource: Resource, field: string): unknown => (Object.hasOwn(resource, field) ? resource[field] : null);

/**
 * D261: the first constraint of `store` the Resource `id` breaks, against the Resources `others` (the Collection
 * without the Resource being replaced, and the rows of the same request before it), or undefined.
 */
function brokenConstraint(store: Store, id: ResourceId, resource: Resource, others: () => Iterable<[ResourceId, Resource]>): Constraint | undefined {
  for (const constraint of store.constraints) {
    switch (constraint.kind) {
      case "notNull":
        if (columnValue(resource, constraint.fields[0]) === null) return constraint;
        break;
      case "check":
        if (!constraint.matcher(resource)) return constraint;
        break;
      case "unique": {
        const values = constraint.fields.map((field) => columnValue(resource, field));
        if (values.some((value) => value === null)) break;
        for (const [other, doc] of others()) {
          if (other !== id && constraint.fields.every((field, i) => valuesEqual(columnValue(doc, field), values[i]))) return constraint;
        }
      }
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Cursors (PAGINATION_CURSOR: opaque to the Client): base64url of the next offset.

function encodeCursor(offset: number): string {
  return btoa(`o${offset}`).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): number {
  const invalid = (): never => {
    throw new CrudError("INVALID_INPUT", "the cursor is not valid", { rule: "PAGINATION_CURSOR" });
  };
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return invalid();
  let text: string;
  try {
    text = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    return invalid();
  }
  const match = /^o(0|[1-9][0-9]*)$/.exec(text);
  const offset = match === null ? Number.NaN : Number(match[1]);
  return Number.isSafeInteger(offset) ? offset : invalid();
}

// ---------------------------------------------------------------------------------------------------------------
// Prepared forms

const BRAND = Symbol("@crud-api/memory prepared");

interface FindPlan {
  /** D162: the pipeline of a native query or view query; its items are the ones filtered, sorted and paged. */
  readonly pipeline: { readonly matcher: ((doc: unknown) => boolean) | null; readonly group: Group | null } | null;
  readonly matcher: ((doc: unknown) => boolean) | null;
  readonly offset: number;
  readonly limit: number | null;
}

interface MemoryPrepared extends Prepared {
  readonly [BRAND]: true;
  readonly find?: FindPlan;
  /** insert / replace: the Resources as they will be stored (downgraded copies). */
  readonly resources?: readonly Resource[];
  /** TYPE_DOWNGRADED Warnings, reported in `prepare` unless `lateWarnings`. */
  readonly warnings: readonly Warning[];
}

function mapped<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof UnQueryError) throw mapUnQueryError(error);
    throw error;
  }
}

/** The Server's ECSON codec from the primitive's context (design 6.4); absent, the default codec of `@ecson/core` applies. */
const codecOf = (ctx: PrepareCtx | ExecCtx): { codec?: Codec } => (ctx.codec !== undefined ? { codec: ctx.codec } : {});

const DEFAULT_KINDS: readonly IdKind[] = Object.freeze(["uuid-hex", "uuid-base64url", "slug", "string"] as IdKind[]);

function positiveInteger(value: number | undefined, name: string): number | undefined {
  if (value !== undefined && !(Number.isSafeInteger(value) && value > 0)) throw new RangeError(`${name} must be a positive integer`);
  return value;
}

/** Creates an in-memory provider. Only for tests, examples and prototypes: nothing is kept after the process ends. */
export function createMemoryProvider(options: MemoryOptions = {}): MemoryProvider {
  const name = options.name ?? "memory";
  const maxLimit = positiveInteger(options.maxLimit, "maxLimit");
  const defaultLimit = positiveInteger(options.defaultLimit, "defaultLimit");
  const nativeTypes: ReadonlySet<string> | "all" =
    options.nativeTypes === undefined || options.nativeTypes === "all" ? "all" : Object.freeze(new Set(options.nativeTypes));
  const generator = options.generator ?? "core";
  if (options.integers !== undefined && options.integers !== "unbounded" && options.integers !== "int64") throw new RangeError(`integers must be "unbounded" or "int64"`);
  const int64 = options.integers === "int64";
  if (options.schema?.fixedFields !== undefined && typeof options.schema.fixedFields !== "boolean") throw new RangeError("schema.fixedFields must be a boolean");
  const fixedFields = options.schema?.fixedFields === true;
  /** `fixedFields`: the columns of a Collection with a schema of its own in `target`, which its Resources must fit; else null. */
  const fixedColumns = (target: State, slug: string): ReadonlyMap<string, string> | null => (fixedFields ? (target.get(slug)?.columns ?? null) : null);
  const lateWarnings = options.lateWarnings ?? false;
  const systemCollections = options.systemCollections ?? true;
  const pushProjection = options.projection ?? false;
  const nativeQuery = options.nativeQuery;
  const pipeline = options.pipeline === undefined || options.pipeline === false ? null : { filter: true, sort: true, ...(options.pipeline === true ? {} : options.pipeline) };
  const failWrites = options.failWrites;

  const pagination: { offset: boolean; cursor: boolean; maxLimit?: number; defaultLimit?: number } = {
    offset: options.offset ?? true,
    cursor: options.cursor ?? true,
  };
  if (maxLimit !== undefined) pagination.maxLimit = maxLimit;
  if (defaultLimit !== undefined) pagination.defaultLimit = defaultLimit;

  const capabilities: MemoryCapabilities = Object.freeze({
    operators: Object.freeze(new Set(options.operators ?? evaluatorOperators)),
    queryFormats: Object.freeze([...(options.queryFormats ?? []), ...(pipeline === null ? [] : [MEMORY_PIPELINE_FORMAT])]),
    ...(pipeline === null ? {} : { nativeCombination: Object.freeze({ filter: pipeline.filter, sort: pipeline.sort }) }),
    pagination: Object.freeze(pagination),
    sort: Object.freeze({ fields: options.sortFields ?? true, nullsLowest: options.sortNullsLowest ?? true }),
    projection: pushProjection,
    count: options.count ?? true,
    transactions: options.transactions ?? true,
    conditionalWrite: false,
    ids: Object.freeze({ clientIds: options.clientIds ?? true, generator, kinds: Object.freeze([...(options.idKinds ?? DEFAULT_KINDS)]) }),
    nativeTypes,
    implicitCollections: options.implicitCollections ?? false,
    systemCollections,
    lateWarnings,
  });

  const state: State = new Map();
  /**
   * The Server's codec, from the context of the last executed primitive (design 6.4): `testing.inspectNative` reads
   * tags with it, so that extension types (`$rel`) have theirs. Absent until then: the default codec of `@ecson/core`.
   */
  let serverCodec: Codec | undefined;
  /**
   * The committed writes of each Collection, so that a transaction detects writes made outside it on the Collections it
   * uses (D179, amends D44): a write on another Collection, such as the state of an asynchronous operation stored
   * outside its data transaction (D169), does not fail it, as on a Data source with row or table locks.
   */
  const versions = new Map<string, number>();
  const bump = (slug: string): void => void versions.set(slug, (versions.get(slug) ?? 0) + 1);
  for (const [slug, collection] of Object.entries(options.collections ?? {})) state.set(slug, newStore(freezeInfo(slug, collection)));
  // D149: the Collections with a schema of their own exist from the start, with their initial columns.
  const ownSchema = new Map<string, ReadonlyMap<string, string>>();
  const constraintOptions = options.schema?.constraints ?? {};
  for (const slug of Object.keys(constraintOptions)) {
    if (!Object.hasOwn(options.schema?.ownSchema ?? {}, slug)) throw new RangeError(`schema.constraints: ${slug} is not a Collection of schema.ownSchema`);
  }
  const containerCollation = new Map<string, string>();
  for (const [slug, name] of Object.entries(options.schema?.collation ?? {})) {
    if (!Object.hasOwn(options.schema?.ownSchema ?? {}, slug)) throw new RangeError(`schema.collation: ${slug} is not a Collection of schema.ownSchema`);
    if (!isNamedCollation(name)) throw new RangeError(`schema.collation: ${slug} names ${JSON.stringify(name)}, not a UnQuery named collation`);
    containerCollation.set(slug, name);
  }
  for (const [slug, columns] of Object.entries(options.schema?.ownSchema ?? {})) {
    for (const [field, dbType] of Object.entries(columns)) {
      if (!DB_TYPES.has(dbType)) throw new RangeError(`schema.ownSchema: ${slug}.${field} has an unknown dbType ${dbType}`);
    }
    const initial = new Map(Object.entries(columns));
    ownSchema.set(slug, initial);
    const constraints = Object.hasOwn(constraintOptions, slug) ? parseConstraints(slug, constraintOptions[slug], initial) : [];
    state.set(slug, newStore(state.get(slug)?.info ?? freezeInfo(slug), initial, Object.freeze(constraints)));
  }

  const systemInfo = (slug: string): CollectionInfo | null => (systemCollections && isSystemCollection(slug) ? freezeInfo(slug) : null);

  /**
   * The Store of a Collection. A system Collection (when `systemCollections`) always exists: it is created on its
   * first write (`create`), and reads before that see an empty one. Any other missing Collection is COLLECTION_NOT_FOUND.
   */
  function storeOf(target: State, slug: string, key: KeySpec, create: boolean): Store {
    const existing = target.get(slug);
    if (existing !== undefined) return existing;
    const info = systemCollections && isSystemCollection(slug) ? freezeInfo(slug, { key }) : null;
    if (info === null) throw new CrudError("NOT_FOUND", `the Collection ${slug} does not exist`, { target: "collection", rule: "COLLECTION_NOT_FOUND" });
    const store = newStore(info);
    if (create) target.set(slug, store);
    return store;
  }

  /** `generator: "provider"`: the next sequential numeric-string ID not used in the Collection nor in `taken`. */
  function generateId(store: Store, taken: ReadonlySet<ResourceId>): ResourceId {
    for (;;) {
      const id = String(store.nextId++);
      if (!store.docs.has(id) && !taken.has(id)) return id;
    }
  }

  /** Copies out; with projection push-down, the Projection applied (the core applies it again either way). */
  const project = (resource: Resource, request: Extract<PrimitiveRequest, { kind: "find" | "findByIds" }>): Resource =>
    pushProjection && request.projection !== null ? applyProjection(resource, request.projection) : cloneValue(resource);

  const fail = (request: WriteRequest, resource: Resource): void => {
    const error = failWrites?.(request, cloneValue(resource));
    if (error !== undefined) throw error;
  };

  // ---- prepare: pure, synchronous, no state access ----

  function prepareFind(request: PrimitiveRequest & { kind: "find" }, ctx: PrepareCtx): FindPlan {
    let filter = request.filter;
    let piped: FindPlan["pipeline"] = null;
    const codec = ctx.codec ?? DEFAULT_CODEC;
    const pipelineOf = (parsed: ReturnType<typeof parsePipeline>): NonNullable<FindPlan["pipeline"]> => {
      if (parsed.filter === null) return { matcher: null, group: parsed.group };
      const f = parsed.filter;
      assertOperators(f, capabilities.operators, name); // PROVIDER_EXACT_OR_FAIL, as for the Client's filter
      return { matcher: mapped(() => createMatcher(f, { ecson: codec })), group: parsed.group };
    };
    if (request.view !== undefined) {
      // D155: a rendered native view query, only in a format declared (the core refuses the others before).
      if (pipeline === null || request.view.format !== MEMORY_PIPELINE_FORMAT) {
        throw new CrudError("UNSUPPORTED", `the view query format ${request.view.format} is not supported`, { rule: "VIEW_QUERY_FORMAT" });
      }
      piped = pipelineOf(parsePipeline({ kind: "view", query: request.view.query }, codec));
    } else if (request.native !== undefined && pipeline !== null && request.native.format === MEMORY_PIPELINE_FORMAT) {
      piped = pipelineOf(parsePipeline({ kind: "native", text: request.native.text }, codec));
    } else if (request.native !== undefined) {
      const { format, text } = request.native;
      // SEARCH_QUERY_FORMATS: only the declared native formats, translated by the configured function.
      if (!capabilities.queryFormats.includes(format) || nativeQuery === undefined) {
        throw new CrudError("UNSUPPORTED", `the Search Query format ${format} is not supported`, { rule: "SEARCH_QUERY_FORMATS" });
      }
      filter = mapped(() => nativeQuery(format, text));
    }
    let matcher: FindPlan["matcher"] = null;
    if (filter !== null) {
      const f = filter;
      // UnQuery PROVIDER_EXACT_OR_FAIL: operators outside the declaration fail (UNSUPPORTED), never approximated.
      assertOperators(f, capabilities.operators, name);
      // D82: the Server's codec (absent: the default codec of `@ecson/core`) lets the evaluator compare extension types (a Rel) exactly.
      // D270, COLLATION_RESOLVE: the declared collations of the Fields, for the conditions that name none.
      matcher = mapped(() => createMatcher(f, { ...(ctx.codec !== undefined ? { ecson: ctx.codec } : {}), ...(request.collation === undefined ? {} : { collation: request.collation }) }));
    }
    // D270: a sort under a native collation fails here, before any read (compareResources throws the same).
    for (const key of request.sort) if (key.collation !== undefined && collationKey(key.collation) === undefined) {
      throw new CrudError("UNSUPPORTED", `the Field ${key.path.join(".")} cannot be sorted under the collation "${key.collation}": this provider knows the three named collations only`, { rule: "SCHEMA_COLLATION_RESOLVE", data: { collation: key.collation } });
    }
    const page = request.page;
    if (page.limit !== null && !(Number.isSafeInteger(page.limit) && page.limit >= 0)) throw new RangeError("page.limit must be null or a non-negative integer");
    // Decision: the provider never truncates silently; a page above its maxLimit (or unbounded with one) is a
    // programming error of the caller, which must honour the declared capability (PAGINATION_LIMIT_MAX).
    if (maxLimit !== undefined && (page.limit === null || page.limit > maxLimit)) {
      throw new RangeError(`page.limit must be at most ${maxLimit} (capabilities.pagination.maxLimit)`);
    }
    if (page.kind === "offset") {
      if (!(Number.isSafeInteger(page.offset) && page.offset >= 0)) throw new RangeError("page.offset must be a non-negative integer");
      if (page.offset > 0 && !capabilities.pagination.offset) throw new CrudError("UNSUPPORTED", "offset pages are not supported", { rule: "PAGINATION_OFFSET" });
      return { pipeline: piped, matcher, offset: page.offset, limit: page.limit };
    }
    if (!capabilities.pagination.cursor) throw new CrudError("UNSUPPORTED", "cursor pages are not supported", { rule: "PAGINATION_CURSOR" });
    return { pipeline: piped, matcher, offset: page.cursor === null ? 0 : decodeCursor(page.cursor), limit: page.limit };
  }

  // D218: a `bigint` outside int64, native or downgraded, anywhere in the Resource (in lists, sets and maps too).
  function assertInt64(value: unknown, path: readonly string[]): void {
    if (typeof value === "bigint") {
      if (value >= INT64_MIN && value <= INT64_MAX) return;
      const field = formatPath(path);
      throw new CrudError("UNSUPPORTED", `${field}: an integer outside int64 has no exact form here`, { rule: "REPR_NATIVE_STORAGE", data: { field } });
    }
    if (isPlainObject(value)) for (const name of Object.keys(value)) assertInt64(value[name], [...path, name]);
    else if (Array.isArray(value) || value instanceof Set) for (const element of value) assertInt64(element, path);
    else if (value instanceof Map) {
      for (const [k, v] of value) {
        assertInt64(k, path);
        assertInt64(v, path);
      }
    }
  }

  function downgraded(resources: readonly Resource[], request: WriteRequest, ctx: PrepareCtx, target: State): { resources: Resource[]; warnings: Warning[] } {
    const { key } = request;
    const warnings: Warning[] = [];
    const columns = fixedColumns(target, request.collection);
    const free = columnFree(key);
    const out = resources.map((resource) => {
      if (columns !== null) assertColumns(resource, columns, free, request.collection);
      if (int64) assertInt64(resource, []);
      const result = downgrade(resource, nativeTypes, ctx.codec);
      const id = idOf(result.resource, key, codecOf(ctx));
      for (const field of result.fields) {
        const warning: Warning = { code: "TYPE_DOWNGRADED", message: `${field} has no native type here: stored in its plain JSON form`, field };
        if (id !== undefined) warning.id = id;
        warnings.push(warning);
      }
      return result.resource;
    });
    // REPR_DOWNGRADE: reported in `prepare`, so that the strict policy runs before any write (design 6.1).
    if (!lateWarnings) for (const warning of warnings) ctx.warn(warning);
    return { resources: out, warnings };
  }

  /**
   * `target` is the State the primitive will run on (the committed one, or a transaction's copy): `fixedFields` reads
   * the columns there, as a provider reads its catalog snapshot, without writing anything.
   */
  function prepare(request: PrimitiveRequest, ctx: PrepareCtx, target: State = state): Prepared {
    const base = { [BRAND]: true as const, request, warnings: [] as readonly Warning[] };
    switch (request.kind) {
      case "find":
        return Object.freeze({ ...base, find: prepareFind(request, ctx) });
      case "findByIds":
      case "remove":
        return Object.freeze(base);
      case "insert": {
        for (const resource of request.resources) {
          if (idOf(resource, request.key, codecOf(ctx)) !== undefined) continue;
          // ID_UUID: with `generator: "core"` the core sends every ID; the provider only generates `_id` keys.
          if (generator === "core") throw new TypeError("insert: a Resource has no Resource ID and the core generates IDs (generator: core)");
          if (request.key.kind !== "id") throw new TypeError("insert: the provider cannot generate a composite key");
        }
        return Object.freeze({ ...base, ...downgraded(request.resources, request, ctx, target) });
      }
      case "replace": {
        if (request.ifVersion !== undefined) throw new CrudError("UNSUPPORTED", "conditional writes are not supported (capabilities.conditionalWrite)");
        const own = idOf(request.resource, request.key, codecOf(ctx));
        if (own !== undefined && own !== request.id) throw new TypeError(`replace: the Resource ID ${own} differs from the target ${request.id}`);
        return Object.freeze({ ...base, ...downgraded([request.resource], request, ctx, target) });
      }
      case "applySchema": {
        // D149, SCHEMA_SOURCE_APPLY: the dry run. Every dbType must be one the Data source accepts (SCHEMA_DB_TYPE_CLIENT).
        if (!ownSchema.has(request.collection)) throw new CrudError("UNSUPPORTED", `the Collection ${request.collection} has no schema of its own`, { rule: "SCHEMA_SOURCE_APPLY" });
        // D270, SCHEMA_COLLATION_SOURCE: the container's collation is fixed; a root collation must be it (exact when none).
        const wanted = typeof request.schema.collation === "string" ? request.schema.collation : DEFAULT_COLLATION;
        const actual = containerCollation.get(request.collection) ?? DEFAULT_COLLATION;
        if (wanted !== actual) {
          throw new CrudError("UNSUPPORTED", `the Collection ${request.collection} compares text under "${actual}", not "${wanted}"`, { rule: "SCHEMA_COLLATION_SOURCE", data: { collation: wanted } });
        }
        for (const [field, dbType] of columnsOf(request.schema)) {
          if (!DB_TYPES.has(dbType)) {
            throw new CrudError("SCHEMA_INCOMPATIBLE", `the Data source does not accept the dbType ${dbType} (${field})`, { rule: "SCHEMA_DB_TYPE_CLIENT", data: { field, dbType } });
          }
        }
        return Object.freeze(base);
      }
      default:
        throw new TypeError(`unknown primitive ${String((request as { kind?: unknown }).kind)}`);
    }
  }

  // ---- execute: reads and writes `target` ----

  async function executeOn(target: State, prepared: Prepared, ctx: ExecCtx): Promise<{ result: PrimitiveResult; wrote: boolean }> {
    if (!(prepared as Partial<MemoryPrepared>)[BRAND]) throw new TypeError("execute: the prepared request does not come from this provider");
    ctx.signal?.throwIfAborted();
    const p = prepared as MemoryPrepared;
    const request = p.request;
    if (ctx.codec !== undefined) serverCodec = ctx.codec;
    switch (request.kind) {
      case "find": {
        const plan = p.find as FindPlan;
        let docs = [...storeOf(target, request.collection, request.key, false).docs.values()];
        if (plan.pipeline !== null) {
          // D162: the native query runs over the Resources in `_id` order, then the Client's filter, sort and page apply to its items.
          docs.sort(compareResources(sortKeys(null, request.key), codecOf(ctx)));
          if (plan.pipeline.matcher !== null) docs = docs.filter(plan.pipeline.matcher);
          if (plan.pipeline.group !== null) docs = groupRows(plan.pipeline.group, docs, ctx.codec ?? DEFAULT_CODEC);
        }
        if (plan.matcher !== null) docs = docs.filter(plan.matcher);
        if (request.sort.length > 0) {
          docs.sort(compareResources(request.sort, codecOf(ctx))); // stable: insertion order on ties
          // SORTING_ARRAY_PATH: over every matched Resource, once for each path (D112).
          for (const warning of sortArrayPathWarnings(docs, request.sort)) ctx.warn(warning);
        }
        const total = docs.length;
        const end = plan.limit === null ? total : Math.min(total, plan.offset + plan.limit);
        const resources = docs.slice(plan.offset, end).map((doc) => project(doc, request));
        const result: { kind: "find"; resources: Resource[]; matchedCount?: number; nextCursor?: string | null } = { kind: "find", resources };
        if (request.count && capabilities.count) result.matchedCount = total; // META_MATCHED_COUNT
        if (request.page.kind === "cursor") result.nextCursor = end < total ? encodeCursor(end) : null; // PAGINATION_CURSOR
        return { result, wrote: false };
      }
      case "findByIds": {
        const store = storeOf(target, request.collection, request.key, false);
        const resources: Resource[] = [];
        for (const id of new Set(request.ids)) {
          const doc = store.docs.get(id);
          if (doc !== undefined) resources.push(project(doc, request));
        }
        return { result: { kind: "findByIds", resources }, wrote: false };
      }
      case "insert": {
        const store = storeOf(target, request.collection, request.key, true);
        const columns = fixedColumns(target, request.collection);
        const taken = new Set<ResourceId>();
        const rows: [ResourceId, Resource][] = [];
        // Generated IDs never take an ID a Resource of the same request brings, nor one generated before.
        const reserved = new Set((p.resources ?? []).map((r) => idOf(r, request.key, codecOf(ctx))).filter((id) => id !== undefined));
        // All-or-nothing within the primitive: IDs, conflicts and simulated failures checked before writing any.
        for (const prepared of p.resources ?? []) {
          let id = idOf(prepared, request.key, codecOf(ctx));
          let resource = prepared;
          if (id === undefined) {
            id = generateId(store, reserved);
            reserved.add(id);
            resource = setKey(prepared, request.key, id, codecOf(ctx));
          }
          // RES_CONFLICT: an ID already stored, or twice in the request.
          if (store.docs.has(id) || taken.has(id)) throw new CrudError("CONFLICT", `a Resource with the ID ${id} already exists`, { rule: "RES_CONFLICT", data: { id } });
          taken.add(id);
          const row = columns === null ? resource : fillColumns(resource, columns);
          // D261: the Data source's constraints, Resource by Resource in the request's order, before writing any.
          const broken = brokenConstraint(store, id, row, () => [...store.docs, ...rows]);
          if (broken !== undefined) throw constraintError(broken, id);
          rows.push([id, row]);
        }
        for (const [, resource] of rows) fail(request, resource);
        rows.forEach(([id, resource], i) => {
          store.docs.set(id, cloneValue(resource));
          // ASYNC_PROGRESS (D167): after each Resource of a write on several, when the operation runs asynchronously.
          if (rows.length > 1) ctx.progress?.(i + 1, rows.length);
        });
        if (lateWarnings) for (const warning of p.warnings) ctx.warn(warning);
        return { result: { kind: "insert", resources: rows.map(([, resource]) => cloneValue(resource)) }, wrote: rows.length > 0 };
      }
      case "replace": {
        const store = storeOf(target, request.collection, request.key, false);
        if (!store.docs.has(request.id)) {
          throw new CrudError("NOT_FOUND", `the Resource ${request.id} does not exist`, { target: "resource", rule: "RES_MATCHING_REQUIRED" });
        }
        const prepared = (p.resources as readonly Resource[])[0] as Resource;
        const keyed = idOf(prepared, request.key, codecOf(ctx)) === undefined ? setKey(prepared, request.key, request.id, codecOf(ctx)) : prepared;
        const columns = fixedColumns(target, request.collection);
        const resource = columns === null ? keyed : fillColumns(keyed, columns); // D231: a column the Resource leaves out is null
        const broken = brokenConstraint(store, request.id, resource, () => store.docs); // D261
        if (broken !== undefined) throw constraintError(broken, request.id);
        fail(request, resource);
        store.docs.set(request.id, cloneValue(resource)); // keeps the Resource's position in the Collection
        if (lateWarnings) for (const warning of p.warnings) ctx.warn(warning);
        return { result: { kind: "replace", resource: cloneValue(resource) }, wrote: true };
      }
      case "remove": {
        const store = storeOf(target, request.collection, request.key, false);
        const ids = [...new Set(request.ids)].filter((id) => store.docs.has(id));
        for (const id of ids) fail(request, store.docs.get(id) as Resource);
        ids.forEach((id, i) => {
          store.docs.delete(id);
          if (ids.length > 1) ctx.progress?.(i + 1, ids.length); // ASYNC_PROGRESS (D167)
        });
        return { result: { kind: "remove", removed: ids.length }, wrote: ids.length > 0 };
      }
      case "applySchema": {
        // D149, SCHEMA_SOURCE_INCOMPATIBLE: a stored value of a changed or new column must be missing, null or of the new type.
        const store = storeOf(target, request.collection, request.key, false);
        const columns = columnsOf(request.schema);
        for (const [field, dbType] of columns) {
          if (store.columns?.get(field) === dbType) continue;
          for (const [id, doc] of store.docs) {
            const value = Object.hasOwn(doc, field) ? doc[field] : undefined;
            if (value === undefined || value === null || isOfDbType(dbType, value)) continue;
            throw new CrudError("SCHEMA_INCOMPATIBLE", `the stored value of ${field} in ${id} does not fit the dbType ${dbType}`, {
              rule: "SCHEMA_SOURCE_INCOMPATIBLE",
              data: { field, dbType, id },
            });
          }
        }
        const removed = [...(store.columns?.keys() ?? [])].filter((field) => !columns.has(field));
        store.columns = columns; // the whole check passed: the columns change, in this State only (a transaction's copy)
        // D261: a constraint on a removed column goes with it, as `DROP COLUMN` drops it; a check constraint stays.
        if (removed.length > 0) store.constraints = Object.freeze(store.constraints.filter((c) => c.fields === null || c.fields.every((field) => columns.has(field))));
        // `fixedFields`: a new column has no value in the Resources already stored, so it reads `null` there (S105); a
        // removed column is dropped with its values, as a table drops it (SCHEMA_SOURCE_APPLY, S108, D261).
        if (fixedFields) {
          for (const [id, doc] of store.docs) {
            let changed = fillColumns(doc, columns);
            if (removed.some((field) => Object.hasOwn(changed, field))) {
              changed = { ...changed };
              for (const field of removed) delete changed[field];
            }
            if (changed !== doc) store.docs.set(id, changed);
          }
        }
        return { result: { kind: "applySchema" }, wrote: true };
      }
    }
  }

  const provider: MemoryProvider = {
    name,
    capabilities: () => capabilities,

    async collection(slug: string, _ctx: Ctx): Promise<CollectionInfo | null> {
      return state.get(slug)?.info ?? systemInfo(slug);
    },

    async listCollections(_ctx: Ctx): Promise<string[]> {
      return [...state.keys()].sort();
    },

    // D270, SCHEMA_COLLATION_SOURCE: the evaluator honours the three named collations exactly; no native one.
    acceptsCollation: (name: string) => isNamedCollation(name),

    // Decision: always available (explicit creation, later used by Schema); the core calls it for
    // COLLECTION_CREATE_IMPLICIT only when `capabilities.implicitCollections`. Idempotent.
    async createCollection(slug: string, _ctx: Ctx): Promise<CollectionInfo> {
      const existing = state.get(slug);
      if (existing !== undefined) return existing.info;
      const store = newStore(freezeInfo(slug));
      state.set(slug, store);
      bump(slug);
      return store.info;
    },

    // Undoes an implicit creation made outside a transaction (D51): only an empty Collection is removed.
    async dropEmptyCollection(slug: string, _ctx: Ctx): Promise<boolean> {
      const existing = state.get(slug);
      if (existing === undefined || existing.docs.size > 0 || existing.columns !== null) return false; // D149: a schema of its own stays
      state.delete(slug);
      bump(slug);
      return true;
    },

    prepare: (request, ctx) => prepare(request, ctx),

    // VIEW_QUERY_READ_ONLY (S110): the writing member `out` of the pipeline format is refused when the View is written.
    checkViewQuery(format: string, query: RenderedQuery): void {
      if (pipeline !== null && format === MEMORY_PIPELINE_FORMAT) checkPipelineReadOnly(query);
    },

    async execute(prepared: Prepared, ctx: ExecCtx): Promise<PrimitiveResult> {
      const { result, wrote } = await executeOn(state, prepared, ctx);
      if (wrote) bump(prepared.request.collection);
      return result;
    },

    testing: {
      seed(collection, resources, info) {
        let store = state.get(collection);
        if (store === undefined) {
          store = newStore(freezeInfo(collection, info));
          state.set(collection, store);
        } else if (info !== undefined) {
          const merged = freezeInfo(collection, { ...store.info, ...info });
          if (merged.key !== store.info.key) {
            // A new key re-indexes the Resources already there.
            store.docs = new Map(
              [...store.docs.values()].map((doc) => {
                const id = idOf(doc, merged.key);
                if (id === undefined) throw new TypeError(`seed: a Resource of ${collection} has no Resource ID under the new key`);
                return [id, doc];
              }),
            );
          }
          store.info = merged;
        }
        const key = store.info.key;
        for (const resource of resources) {
          let id = idOf(resource, key);
          let stored = resource;
          if (id === undefined) {
            if (generator !== "provider" || key.kind !== "id") throw new TypeError(`seed: a Resource of ${collection} has no Resource ID`);
            id = generateId(store, new Set());
            stored = setKey(resource, key, id);
          }
          // `fixedFields`: seeding plays the Data source itself, so nothing is refused, but a column without a value is null.
          const columns = fixedColumns(state, collection);
          if (columns !== null) stored = fillColumns(stored, columns);
          store.docs.set(id, cloneValue(stored)); // Decision: seeding an existing ID replaces it
        }
        bump(collection);
      },
      snapshot(collection) {
        const store = state.get(collection);
        if (store !== undefined) return [...store.docs.values()].map((doc) => cloneValue(doc));
        return systemInfo(collection) === null ? undefined : [];
      },
      // REPR_NATIVE_STORAGE: values are kept as host values, so the tag a stored value reads back as is the ECSON tag
      // of the stored value itself (the Server's codec), and `null` for JSON values: a downgraded value was stored in
      // its plain JSON form (REPR_DOWNGRADE), which has no tag. D91: the one exception is `$bigint`, whose plain JSON
      // form is a JSON number of any size that JavaScript holds as a `bigint` too (ECSON 5.3), so the stored value
      // cannot tell; only for it `nativeTypes` decides.
      inspectNative(collection, id, path) {
        const store = state.get(collection);
        if (store === undefined) throw new Error(`inspectNative: no Collection ${collection}`);
        const resource = store.docs.get(id);
        if (resource === undefined) throw new Error(`inspectNative: no Resource ${id} in ${collection}`);
        const value = valueAt(resource, path);
        const tag = tagOf(value, serverCodec);
        const downgradedBigint = tag === "$bigint" && nativeTypes !== "all" && !nativeTypes.has(tag);
        return { ecsonTag: tag === undefined || downgradedBigint ? null : tag, nativeType: typeName(value) };
      },
    },
  };

  if (options.schema !== undefined) {
    const hooks: ProviderSchemaHooks = {
      ownSchema: (collection) => ownSchema.has(collection),
      acceptsDbType: (dbType) => DB_TYPES.has(dbType),
      inferDbType,
      convertValue,
      // SCHEMA_DERIVE: from the columns of the committed state, `_id` first.
      deriveSchema: async (collection) => {
        const columns = state.get(collection)?.columns;
        if (columns === undefined || columns === null) return null;
        const properties: Record<string, unknown> = { [ID_KEY_FIELD]: { ...DERIVED.text, dbType: "text" } };
        // An own data member, also for a column named `__proto__` (an assignment would set the prototype instead).
        for (const [field, dbType] of columns) Object.defineProperty(properties, field, { value: { ...DERIVED[dbType], dbType }, writable: true, enumerable: true, configurable: true });
        // SCHEMA_COLLATION_DERIVE (D270): the container's collation, when not exact.
        const declared = containerCollation.get(collection);
        return declared === undefined ? { type: "object", properties } : { type: "object", collation: declared, properties };
      },
    };
    (provider as { schema?: ProviderSchemaHooks }).schema = Object.freeze(hooks);
  }

  if (capabilities.transactions) {
    provider.transaction = async <T>(fn: (tx: ProviderTx) => Promise<T>, ctx: Ctx): Promise<T> => {
      ctx.signal?.throwIfAborted();
      const start = new Map(versions);
      const working = copyState(state);
      /** The Collections `fn` read or wrote, and those it wrote, which alone are committed. */
      const used = new Set<string>();
      const written = new Set<string>();
      let open = true;
      const guard = (): void => {
        if (!open) throw new TypeError("the transaction is over");
      };
      const tx: ProviderTx = {
        prepare: (request, prepareCtx) => {
          guard();
          return prepare(request, prepareCtx, working);
        },
        execute: async (prepared, execCtx) => {
          guard();
          const collection = prepared.request.collection;
          used.add(collection);
          const { result, wrote } = await executeOn(working, prepared, execCtx);
          if (wrote) written.add(collection);
          return result;
        },
        // COLLECTION_CREATE_IMPLICIT inside the transaction: created in the working copy, so it rolls back (D51).
        createCollection: async (slug) => {
          guard();
          used.add(slug);
          const existing = working.get(slug);
          if (existing !== undefined) return existing.info;
          const store = newStore(freezeInfo(slug));
          working.set(slug, store);
          written.add(slug);
          return store.info;
        },
      };
      try {
        const value = await fn(tx);
        // Decision: optimistic concurrency; a write committed outside the transaction while it ran, on a Collection
        // the transaction used, fails it (rolled back) instead of being lost (D179, amends D44).
        for (const slug of used) {
          if ((versions.get(slug) ?? 0) !== (start.get(slug) ?? 0)) throw new Error("memory provider: the data changed outside the transaction while it ran; rolled back");
        }
        // WRITE_ATOMIC_TRANSACTIONAL: every Collection `fn` wrote, at once; the others keep what was committed meanwhile.
        for (const slug of written) {
          const store = working.get(slug);
          if (store === undefined) state.delete(slug);
          else state.set(slug, store);
          bump(slug);
        }
        return value;
      } finally {
        open = false; // on throw, `working` is discarded: none of the writes happened
      }
    };
  }

  return provider;
}
