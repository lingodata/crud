// D199: Collections whose Data source has its own schema, a MongoDB `$jsonSchema` validator (Schema extension, section
// 1.5). The provider's schema hooks (`ownSchema`, `acceptsDbType`, `inferDbType`, `convertValue`, `deriveSchema`), the
// `applySchema` primitive, and the storage of the `@schema` Resource of such a Collection: the validator's `$comment`,
// so that the Resource and the Data source change in one command (SCHEMA_SOURCE_APPLY).

import {
  CrudError,
  ID_KEY,
  isPlainObject,
  isSlug,
  type Ctx,
  type KeySpec,
  type PrimitiveRequest,
  type ProviderSchemaHooks,
  type Resource,
  type ResourceId,
} from "@crud-api/core";
import {
  Binary as EcsonBinary,
  Decimal128 as EcsonDecimal128,
  MaxKey as EcsonMaxKey,
  MinKey as EcsonMinKey,
  ObjectId as EcsonObjectId,
  Timestamp as EcsonTimestamp,
} from "@ecson/bson";
import { UnknownTag, type Codec } from "@ecson/core";
import type { Db, Document } from "mongodb";
import { keyShape, readId, toResource } from "./keys.ts";
import type { PendingSchema, TxScope, TxState } from "./transaction.ts";
import { READ_OPTIONS } from "./values.ts";

/** SCHEMA_COLLECTION: the system Collection of schemas (D198). */
export const SCHEMA_COLLECTION = "@schema";

/** The `dbType` vocabulary (D199): the `bsonType` aliases of `$jsonSchema`; `number` is any numeric type. */
export const DB_TYPES: ReadonlySet<string> = Object.freeze(
  new Set(["double", "string", "object", "array", "binData", "objectId", "bool", "date", "null", "regex", "int", "timestamp", "long", "decimal", "minKey", "maxKey", "number"]),
);

/**
 * SCHEMA_DERIVE: the JSON Schema keywords of each `dbType` in a derived schema. Decision: the types with no JSON Schema
 * or ESType counterpart (binary data other than bytes, ObjectId, Decimal128, Timestamp, MinKey, MaxKey) get none, so
 * that validation takes any value and `convertValue` checks it; a date is a date-time text, as `@crud-api/memory`'s
 * timestamp, so that a plain JSON body converts it (SCHEMA_VALUE_NO_ESTYPE).
 */
const DERIVED: Readonly<Record<string, Readonly<Record<string, unknown>>>> = Object.freeze({
  double: { type: "number" },
  string: { type: "string" },
  object: { type: "object" },
  array: { type: "array" },
  binData: {},
  objectId: {},
  bool: { type: "boolean" },
  date: { type: "string", format: "date-time" },
  null: { type: "null" },
  regex: { estype: "regexp" },
  int: { type: "integer" },
  timestamp: {},
  long: { estype: "bigint" },
  decimal: {},
  minKey: {},
  maxKey: {},
  number: { type: "number" },
});

/** The Field that holds the Resource ID of a Collection with an `_id` key: never in the validator. */
const ID_FIELD = "_id";

const INT32_MIN = -(2 ** 31);
const INT32_MAX = 2 ** 31 - 1;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

// ---------------------------------------------------------------------------------------------------------------
// Pure hooks: the dbType vocabulary, inference and conversion.

/** SCHEMA_DB_TYPE_INFER: the dbType of a top-level Field, or none (the Field is then not in the validator). */
export function inferDbType(field: Readonly<Record<string, unknown>>): string | undefined {
  if (field.estype === "date") return "date";
  if (field.estype === "bigint") return "long";
  // Decision: a Temporal instant has no BSON type, so it is stored as its plain JSON form, a date-time text (D192); any
  // other `estype` (references, bytes, regular expressions, ...) is stored in a form no `type` names, so neither has a
  // dbType inferred: the validator would refuse the values the provider stores.
  if (field.estype === "instant") return "string";
  if (field.estype !== undefined) return undefined;
  if (field.type === "string" && field.format === "date-time") return "date";
  switch (field.type) {
    case "string":
      return "string";
    case "integer":
    case "number":
      return "number";
    case "boolean":
      return "bool";
    case "object":
      return "object";
    case "array":
      return "array";
    default:
      return undefined;
  }
}

const ISO_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/** An ISO 8601 date-time with an offset, whose date exists (`Date.parse` would roll 2026-02-31 over to March); as `@crud-api/memory`. */
function parseDateTime(text: string): Date | undefined {
  const match = ISO_DATE_TIME.exec(text);
  if (match === null) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const last = new Date(0);
  last.setUTCFullYear(year, month, 0);
  if (month < 1 || month > 12 || day < 1 || day > last.getUTCDate()) return undefined;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** A BSON-only value, as the `@ecson/bson` class or as the `UnknownTag` a codec without the BSON set reads. */
const isBson = (value: unknown, type: abstract new (...args: never[]) => unknown, tag: string): boolean =>
  value instanceof type || (value instanceof UnknownTag && value.tag === tag);

/** Stored as an int32 (D192: integers within int32 are Int32, other numbers Double). */
const isInt32 = (value: unknown): boolean => Number.isInteger(value) && (value as number) >= INT32_MIN && (value as number) <= INT32_MAX && !Object.is(value, -0);

const isInt64 = (value: unknown): value is bigint => typeof value === "bigint" && value >= INT64_MIN && value <= INT64_MAX;

/** Whether the provider stores `value` with the BSON type `dbType` (D192), which is what the validator checks. */
function isOfDbType(dbType: string, value: unknown): boolean {
  switch (dbType) {
    case "double":
      return typeof value === "number" && !isInt32(value);
    case "int":
      return isInt32(value);
    case "long":
      return isInt64(value);
    case "decimal":
      return isBson(value, EcsonDecimal128, "$numberDecimal");
    case "number":
      return typeof value === "number" || isInt64(value) || isBson(value, EcsonDecimal128, "$numberDecimal");
    case "string":
      return typeof value === "string";
    case "bool":
      return typeof value === "boolean";
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "date":
      return value instanceof Date && !Number.isNaN(value.getTime());
    case "regex":
      return value instanceof RegExp;
    case "binData":
      return (value instanceof Uint8Array && Object.getPrototypeOf(value) === Uint8Array.prototype) || isBson(value, EcsonBinary, "$binary");
    case "objectId":
      return isBson(value, EcsonObjectId, "$oid");
    case "timestamp":
      return isBson(value, EcsonTimestamp, "$timestamp");
    case "minKey":
      return isBson(value, EcsonMinKey, "$minKey");
    case "maxKey":
      return isBson(value, EcsonMaxKey, "$maxKey");
    default:
      return false; // `null` is handled before
  }
}

/**
 * SCHEMA_VALUE_NO_ESTYPE: the value as the dbType stores it. A date from an ISO date-time text or epoch milliseconds, a
 * long from an integer text or a safe integer, a decimal from its text, an ObjectId from 24 hexadecimal digits (the
 * BSON values as `UnknownTag`, which any codec's provider stores); every other value only checked. INVALID_INPUT when
 * it cannot be converted; `null` stays (the validator admits it for every Field).
 */
export function convertValue(dbType: string, value: unknown): unknown {
  if (value === null) return null;
  let converted: unknown = value;
  if (dbType === "date") {
    if (typeof value === "string") converted = parseDateTime(value);
    else if (Number.isSafeInteger(value)) converted = new Date(value as number);
  } else if (dbType === "long") {
    if (typeof value === "string" && /^-?[0-9]+$/.test(value)) converted = BigInt(value);
    else if (Number.isSafeInteger(value)) converted = BigInt(value as number);
  } else if (dbType === "decimal" && typeof value === "string") {
    try {
      converted = new UnknownTag("$numberDecimal", new EcsonDecimal128(value).value);
    } catch {
      converted = undefined; // not a decimal, or one Decimal128 cannot hold exactly
    }
  } else if (dbType === "objectId" && typeof value === "string" && /^[0-9a-fA-F]{24}$/.test(value)) {
    converted = new UnknownTag("$oid", value.toLowerCase());
  }
  if (!isOfDbType(dbType, converted)) {
    throw new CrudError("INVALID_INPUT", `the value cannot be converted to ${dbType}`, { rule: "SCHEMA_VALUE_NO_ESTYPE" });
  }
  return converted;
}

/**
 * D199: the `$jsonSchema` of a written CRUD schema. Each top-level property with a `dbType`, `_id` excepted, becomes
 * `properties.<Field>.bsonType: [dbType, "null"]`, under `bsonType: "object"`; nothing else (no `required`, no
 * `additionalProperties`, no nested property): the Schema extension validates the CRUD schema itself, and the Data
 * source enforces the stored types only, so a missing Field or null always passes. `_id` is the Resource ID, whose
 * form the provider keeps (D194). Throws SCHEMA_INCOMPATIBLE (SCHEMA_DB_TYPE_CLIENT) for a dbType outside the
 * vocabulary (the dry run of `applySchema`).
 */
export function validatorSchema(schema: Readonly<Record<string, unknown>>): Document {
  const properties: Document = {};
  const described = isPlainObject(schema.properties) ? schema.properties : {};
  for (const [field, property] of Object.entries(described)) {
    if (field === ID_FIELD || !isPlainObject(property) || typeof property.dbType !== "string") continue;
    const dbType = property.dbType;
    if (!DB_TYPES.has(dbType)) {
      throw new CrudError("SCHEMA_INCOMPATIBLE", `the Data source does not accept the dbType ${dbType} (${field})`, { rule: "SCHEMA_DB_TYPE_CLIENT", data: { field, dbType } });
    }
    // An own member, also for a Field named `__proto__`.
    Object.defineProperty(properties, field, { value: { bsonType: dbType === "null" ? ["null"] : [dbType, "null"] }, writable: true, enumerable: true, configurable: true });
  }
  return { bsonType: "object", properties };
}

/** The dbType of one property of a validator: its one `bsonType` other than `null`, or none. */
function dbTypeOf(property: unknown): string | undefined {
  if (!isPlainObject(property)) return undefined;
  const types = (Array.isArray(property.bsonType) ? property.bsonType : [property.bsonType]).filter((type): type is string => typeof type === "string");
  const other = types.filter((type) => type !== "null");
  if (other.length === 0) return types.length > 0 ? "null" : undefined;
  return other.length === 1 && DB_TYPES.has(other[0] as string) ? other[0] : undefined;
}

/** SCHEMA_DERIVE: the schema a `$jsonSchema` describes, `_id` first (as the key keeps it); properties without one dbType are left out. */
function derivedSchema(jsonSchema: Document, key: KeySpec): Record<string, unknown> {
  const id = keyShape(key) === "inside" ? "object" : "string";
  const properties: Record<string, unknown> = { [ID_FIELD]: { ...DERIVED[id], dbType: id } };
  const described = isPlainObject(jsonSchema.properties) ? jsonSchema.properties : {};
  for (const [field, property] of Object.entries(described)) {
    const dbType = dbTypeOf(property);
    if (field === ID_FIELD || dbType === undefined) continue;
    Object.defineProperty(properties, field, { value: { ...DERIVED[dbType], dbType }, writable: true, enumerable: true, configurable: true });
  }
  return { type: "object", properties };
}

// ---------------------------------------------------------------------------------------------------------------
// The Data source: validators, `applySchema`, and the `@schema` Resources kept in them.

export interface SchemaSourceDeps {
  readonly db: Db;
  /** The `ownSchema` option (D199). */
  readonly ownSchema: ReadonlySet<string>;
  /** Whether a regular collection of that name exists, read outside any transaction. */
  readonly exists: (slug: string, ctx: Ctx) => Promise<boolean>;
  /** The key of a Collection. */
  readonly keyOf: (slug: string) => KeySpec;
}

/** A collection's validator, as `listCollections` reports it. */
type Validators = Map<string, Document>;

export interface SchemaSource {
  readonly hooks: ProviderSchemaHooks;
  /** Whether the Collection has its own schema: a `$jsonSchema` validator, or the `ownSchema` option. */
  ownSchema(slug: string, ctx: Ctx): Promise<boolean>;
  /**
   * `applySchema` (SCHEMA_SOURCE_APPLY, SCHEMA_SOURCE_INCOMPATIBLE): inside a transaction only, checks the stored data
   * against `jsonSchema` and records it in `pendingSchema`, applied once the transaction's `fn` ended.
   */
  apply(request: Extract<PrimitiveRequest, { kind: "applySchema" }>, jsonSchema: Document, codec: Codec, ctx: Ctx, scope: TxScope | undefined): Promise<void>;
  /** The `@schema` Resources kept in validators (those of `ids` only, when given), a transaction's pending ones over them. */
  resources(codec: Codec, ctx: Ctx, scope: TxScope | undefined, ids?: readonly ResourceId[]): Promise<Map<ResourceId, Resource>>;
  /** Runs the one command of each pending schema write (`TransactionDeps.commitSchema`). */
  commit(state: TxState, ctx: Ctx): Promise<void>;
}

const signalOf = (ctx: Ctx): { signal?: AbortSignal } => (ctx.signal === undefined ? {} : { signal: ctx.signal });

/** The `@schema` Resource a validator keeps (its `$comment`, a document whose `_id` is the Collection), if any. */
function keptResource(name: string, validator: Document | undefined): Document | undefined {
  const comment: unknown = validator?.$comment;
  return validator !== undefined && isPlainObject(validator.$jsonSchema) && isPlainObject(comment) && comment._id === name ? comment : undefined;
}

/** Creates the schema side of the provider over `deps.db`. */
export function createSchemaSource(deps: SchemaSourceDeps): SchemaSource {
  const { db } = deps;

  /** The validators of the regular collections (of `name` only, when given). */
  async function validators(ctx: Ctx, name?: string): Promise<Validators> {
    const filter = name === undefined ? { type: "collection" } : { name, type: "collection" };
    const found: Validators = new Map();
    for (const info of await db.listCollections(filter, { ...READ_OPTIONS, ...signalOf(ctx) }).toArray()) {
      const validator: unknown = (info as { options?: { validator?: unknown } }).options?.validator;
      if (isPlainObject(validator)) found.set(info.name, validator);
    }
    return found;
  }

  async function ownSchema(slug: string, ctx: Ctx): Promise<boolean> {
    if (!isSlug(slug)) return false;
    if (deps.ownSchema.has(slug)) return true;
    return isPlainObject((await validators(ctx, slug)).get(slug)?.$jsonSchema);
  }

  const hooks: ProviderSchemaHooks = Object.freeze({
    ownSchema,
    acceptsDbType: (dbType: string) => DB_TYPES.has(dbType),
    inferDbType,
    convertValue,
    async deriveSchema(slug: string, ctx: Ctx): Promise<Record<string, unknown> | null> {
      const jsonSchema: unknown = (await validators(ctx, slug)).get(slug)?.$jsonSchema;
      return isSlug(slug) && isPlainObject(jsonSchema) ? derivedSchema(jsonSchema, deps.keyOf(slug)) : null;
    },
  });

  return {
    hooks,
    ownSchema,

    async apply(request, jsonSchema, codec, ctx, scope) {
      const slug = request.collection;
      // D199: the change of the validator and of the `@schema` Resource is one command after the transaction.
      if (scope === undefined) throw new CrudError("UNSUPPORTED", `the schema of ${slug} changes only inside a transaction`, { rule: "SCHEMA_SOURCE_APPLY" });
      if (!(await ownSchema(slug, ctx))) throw new CrudError("UNSUPPORTED", `the Collection ${slug} has no schema of its own`, { rule: "SCHEMA_SOURCE_APPLY" });
      // Read outside the transaction (`listCollections` cannot run in one): a collection the transaction created does not exist yet.
      const existed = await deps.exists(slug, ctx);
      // SCHEMA_SOURCE_INCOMPATIBLE: a stored document the new validator would refuse, in the transaction's snapshot.
      const collection = db.collection(slug);
      const options = { session: scope.session, ...signalOf(ctx) };
      const offending = await collection.findOne({ $nor: [{ $jsonSchema: jsonSchema }] }, { ...READ_OPTIONS, ...options, projection: { _id: 1 } });
      if (offending !== null) {
        const data: Record<string, unknown> = {};
        // The Field that does not fit: one query per property, on that document only.
        for (const [field, property] of Object.entries(jsonSchema.properties as Document)) {
          const one = { _id: offending._id, $nor: [{ $jsonSchema: { properties: { [field]: property } } }] };
          if ((await collection.findOne(one, { ...options, projection: { _id: 1 } })) !== null) {
            Object.assign(data, { field, dbType: dbTypeOf(property) });
            break;
          }
        }
        const id = readId(offending, request.key, codec);
        if (id !== undefined) data.id = id;
        const at = data.field === undefined ? "" : ` of ${String(data.field)}`;
        throw new CrudError("SCHEMA_INCOMPATIBLE", `the stored value${at} in ${String(id ?? "a document")} does not fit the new schema of ${slug}`, {
          rule: "SCHEMA_SOURCE_INCOMPATIBLE",
          data,
        });
      }
      const pending: PendingSchema = { existed, jsonSchema };
      const before = scope.state.pendingSchema.get(slug)?.resource;
      if (before !== undefined) pending.resource = before;
      scope.state.pendingSchema.set(slug, pending);
    },

    async resources(codec, ctx, scope, ids) {
      const wanted = ids === undefined ? undefined : new Set(ids);
      const found = new Map<ResourceId, Resource>();
      const kept = new Map<string, Document>();
      // Only Collection names can be kept: a lookup of other IDs reads nothing.
      if (wanted === undefined || [...wanted].some((id) => typeof id === "string" && isSlug(id))) {
        const all = await validators(ctx, wanted !== undefined && wanted.size === 1 ? ([...wanted][0] as string) : undefined);
        for (const [name, validator] of all) {
          const comment = keptResource(name, validator);
          if (comment !== undefined) kept.set(name, comment);
        }
      }
      for (const [name, pending] of scope?.state.pendingSchema ?? []) if (pending.resource !== undefined) kept.set(name, pending.resource);
      for (const [name, comment] of kept) {
        if (wanted === undefined || wanted.has(name)) found.set(name, toResource(comment, ID_KEY, codec));
      }
      return found;
    },

    async commit(state, ctx) {
      for (const [slug, pending] of state.pendingSchema) {
        const options = { validator: { $jsonSchema: pending.jsonSchema, $comment: pending.resource }, validationLevel: "strict", validationAction: "error" } as const;
        if (pending.existed) await db.command({ collMod: slug, ...options }, signalOf(ctx));
        else await db.createCollection(slug, { ...options, ...signalOf(ctx) });
      }
    },
  };
}
