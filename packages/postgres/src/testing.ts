// The `testing` harness (options.testing: true): seeding, state snapshots and native storage inspection for the
// conformance kit (design 10.4, D244), as `@crud-api/memory`'s and `@crud-api/mongodb`'s but over typed tables, so
// every member is asynchronous. `provision` is test-only DDL: the kit's factory (D244) gives each Collection of a case
// a table with the key and the column types the case's Resources need, playing the role of the user's DDL or the
// Schema extension; it returns a content reason instead when no table can hold the case's Resources exactly.

import { compareResources, CrudError, isPlainObject, tagOf, type CollectionInfo, type KeySpec, type Resource, type ResourceId, type TestHarness, downgrade } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import type { Pool } from "pg";
import { loadCatalog, lockAndCheck, readFormOf, type Catalog } from "./catalog.ts";
import type { CollectionsDeps } from "./collections.ts";
import { decodeRow } from "./decode.ts";
import { escapeName, fieldText } from "./json.ts";
import { assertKey, keyCondition, keyTexts } from "./keys.ts";
import { META_FIELD } from "./meta.ts";
import { checkTableName, isSystemCollection } from "./names.ts";
import { inTransaction, Params, qualified, quoteIdentifier, run } from "./sql.ts";
import { createSystemTable, systemCatalog, systemKind, tableExists } from "./system.ts";
import { arrayLiteral, checkIdentifier } from "./values.ts";
import { parseDbType } from "./types.ts";
import { batchRows, encodeRow, insertStatement } from "./write.ts";

/**
 * D244: why `provision` cannot give a Collection a table holding the case's Resources exactly (a closed list; the kit's
 * SKIP_REASONS name the same keys):
 * - `mixedTypes`: a Field whose values need two different column types (a number and a string, a scalar and an array,
 *   arrays of two element types, or a typed value beside one only `jsonb` holds); `null` fits any column (it stores
 *   NULL, D231).
 * - `nestedKey`: a key member inside an object (`_id.store`): PostgreSQL keys are columns (D236).
 * - `keyType`: a composite key member whose values no key column compares exactly (a fractional or `-0` number, a
 *   decimal, a structured value), or Collection ID kinds no key column restricts IDs to (D236). Values the core refuses
 *   before any write (a missing or `null` key member, an `_id` that is not a string: ID_STRING, ID_COMP_KEY) need no
 *   column and are left out.
 * - `nestedNonJson`: a value with an ECSON tag stored natively elsewhere (a date, a `bigint`, bytes, a decimal, a
 *   Temporal value, `NaN`...) inside an object or a mixed array, which a `jsonb` column holds only downgraded or not
 *   at all (D233), where the case expects it native.
 * - `inexactJson`: a value bound for `jsonb` (an object, a mixed array, a downgraded value) whose plain JSON form
 *   `jsonb` does not hold exactly: a number no double holds exactly (a downgraded `bigint` beyond 2^53), `-0`, `NaN`,
 *   `±Infinity` (D233).
 * - `fieldName`: a Field name no column can have (empty, over 63 bytes, U+0000, a lone surrogate).
 */
export type ProvisionReason = "mixedTypes" | "nestedKey" | "keyType" | "nestedNonJson" | "inexactJson" | "fieldName";

export const PROVISION_REASONS: Readonly<Record<ProvisionReason, string>> = Object.freeze({
  mixedTypes: "a Field holds values that need two different column types (D230, D244)",
  nestedKey: "a key member lies inside an object; PostgreSQL keys are columns (D236)",
  keyType: "a key member has values no key column compares exactly (D236)",
  nestedNonJson: "a typed value lies inside an object or a mixed array, which jsonb holds only in plain JSON form (D233)",
  inexactJson: "a value bound for jsonb has a plain JSON form jsonb does not hold exactly (D233)",
  fieldName: "a Field name has no PostgreSQL column name (D230)",
});

/** What `provision` returns when it cannot create the table. */
export interface ProvisionSkip {
  readonly reason: ProvisionReason;
  readonly message: string;
}

/** The harness of the PostgreSQL provider: every member returns a promise. */
export interface PostgresTestHarness extends TestHarness {
  seed(collection: string, resources: readonly Resource[], info?: Partial<Omit<CollectionInfo, "slug">>): Promise<void>;
  snapshot(collection: string): Promise<Resource[] | undefined>;
  inspectNative(collection: string, id: ResourceId, path: readonly string[]): Promise<{ readonly ecsonTag: string | null; readonly nativeType: string }>;
  /**
   * D244, test-only DDL: creates the table of a data Collection with the key of `info` (default `_id`) and one column
   * per top-level Field of `resources`, typed as D230 stores every value it holds (after the `nativeTypes` downgrade),
   * plus `_meta` (D235); `null` when done (nothing to do for a system Collection), else why not. `info.idKinds`
   * `["uuid-hex"]` makes `_id` a `uuid` column (the kinds the catalog reads back from it). `columns` gives the type of
   * some Fields outright (a `dbType` of D242, such as one `inferDbType` gives for a registered schema), whatever their
   * values.
   */
  provision(
    collection: string,
    resources: readonly Resource[],
    info?: Partial<Omit<CollectionInfo, "slug">>,
    columns?: Readonly<Record<string, string>>,
  ): Promise<ProvisionSkip | null>;
}

/** What the harness needs from the provider. */
export interface TestingDeps {
  readonly pool: Pool;
  readonly collections: CollectionsDeps;
  readonly native: ReadonlySet<string>;
  readonly systemCollections: boolean;
  /** The Server's codec, from the context of the last executed primitive (as memory's). */
  readonly codec: () => Codec;
}

const skip = (reason: ProvisionReason, message: string): ProvisionSkip => Object.freeze({ reason, message: `${message}: ${PROVISION_REASONS[reason]}` });

// ---------------------------------------------------------------------------------------------------------------
// Column types for provision (D230)

/** The column type of a typed scalar value, by its ECSON tag (or JavaScript type), or `undefined` for other values. */
function scalarType(value: unknown, codec: Codec): string | undefined {
  switch (typeof value) {
    case "string":
      return "text";
    case "number":
      return "float8"; // every JavaScript number, -0 and NaN included (int8 would read back as bigint)
    case "bigint":
      return "int8";
    case "boolean":
      return "boolean";
  }
  switch (tagOf(value, codec)) {
    case "$date":
      return "timestamptz(3)";
    case "$bytes":
      return "bytea";
    case "$numberDecimal":
      return "numeric";
    case "$plaindate":
      return "date";
    case "$plaindatetime":
      return "timestamp";
    case "$plaintime":
      return "time";
    default:
      return undefined;
  }
}

/** Whether `value` is stored by a `jsonb` column exactly as it is (D233, D234): plain JSON trees and references. */
function plainJson(value: unknown, codec: Codec): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
  if (Array.isArray(value)) return value.every((element) => plainJson(element, codec));
  if (isPlainObject(value)) return Object.values(value).every((member) => plainJson(member, codec));
  return tagOf(value, codec) === "$rel";
}

/**
 * Whether `jsonb` holds `value` exactly (D233), as `plainJson`, plus the plain JSON form of a downgraded `bigint` within
 * ±2^53 (written as the number it equals).
 */
function exactJson(value: unknown, codec: Codec): boolean {
  if (typeof value === "bigint") return value >= -(2n ** 53n) && value <= 2n ** 53n;
  if (Array.isArray(value)) return value.every((element) => exactJson(element, codec));
  if (isPlainObject(value)) return Object.values(value).every((member) => exactJson(member, codec));
  return plainJson(value, codec);
}

/** What one stored value of a Field needs: a typed scalar, an array of one (`elements` undefined: empty), or `jsonb`. */
type Need = { readonly kind: "scalar"; readonly type: string } | { readonly kind: "array"; readonly element: string | undefined } | { readonly kind: "jsonb" };

function needOf(value: unknown, downgraded: boolean, codec: Codec): Need {
  // S107: a typed column never receives the plain form of another type; a downgraded value goes to `jsonb`.
  if (downgraded) return { kind: "jsonb" };
  const scalar = scalarType(value, codec);
  if (scalar !== undefined) return { kind: "scalar", type: scalar };
  if (Array.isArray(value)) {
    const types = new Set<string | undefined>(value.filter((element) => element !== null).map((element) => scalarType(element, codec)));
    if (types.size === 0) return { kind: "array", element: undefined };
    const [only] = types;
    // D230: one-dimensional arrays of one typed scalar; anything else (objects, arrays, mixed types) is jsonb.
    if (types.size === 1 && only !== undefined && !value.includes(undefined)) return { kind: "array", element: only };
  }
  return { kind: "jsonb" };
}

/** The `nestedNonJson` check of a value bound for `jsonb`: a tagged value other than a reference below the top level. */
function nestedTyped(value: unknown, codec: Codec, top = true): boolean {
  if (Array.isArray(value)) return value.some((element) => nestedTyped(element, codec, false));
  if (isPlainObject(value)) return Object.values(value).some((member) => nestedTyped(member, codec, false));
  if (top || value === null || value === undefined) return false;
  const tag = tagOf(value, codec);
  return tag !== undefined && tag !== "$rel";
}

/** The column type of a Field from what its values need (D230, D244), or why there is none. */
function fieldType(name: string, needs: readonly { need: Need; value: unknown }[], codec: Codec): string | ProvisionSkip {
  const field = fieldText([name]);
  if (needs.length === 0) return "jsonb"; // only null or absent: any column holds NULL
  if (needs.some(({ need }) => need.kind === "jsonb")) {
    if (needs.some(({ value }) => nestedTyped(value, codec))) return skip("nestedNonJson", field);
    if (!needs.every(({ need, value }) => need.kind === "jsonb" || plainJson(value, codec))) return skip("mixedTypes", `${field} holds a typed value and a value only jsonb holds`);
    if (!needs.every(({ value }) => exactJson(value, codec))) return skip("inexactJson", field);
    return "jsonb";
  }
  const scalars = new Set(needs.flatMap(({ need }) => (need.kind === "scalar" ? [need.type] : [])));
  const elements = new Set(needs.flatMap(({ need }) => (need.kind === "array" && need.element !== undefined ? [need.element] : [])));
  const arrays = needs.some(({ need }) => need.kind === "array");
  if (scalars.size > 0 && arrays) return skip("mixedTypes", `${field} holds scalars and arrays`);
  if (scalars.size > 1) return skip("mixedTypes", `${field} holds ${[...scalars].join(" and ")} values`);
  if (scalars.size === 1) return [...scalars][0] as string;
  if (elements.size > 1) return skip("mixedTypes", `${field} holds arrays of ${[...elements].join(" and ")}`);
  return elements.size === 1 ? `${[...elements][0] as string}[]` : "jsonb"; // only empty arrays: jsonb holds them
}

/** The column type of a key member from its values (D236: types whose equality is the model's), or why there is none. */
function keyType(name: string, values: readonly unknown[], codec: Codec): string | ProvisionSkip {
  const field = fieldText([name]);
  const types = new Set<string>();
  for (const value of values) {
    if (value === null || value === undefined) continue; // the core refuses such a Resource before writing (ID_COMP_KEY)
    if (typeof value === "number") {
      // -0 equals 0 and fractions round in a float8 key; int4 holds the integers of 32 bits exactly.
      if (!Number.isInteger(value) || Object.is(value, -0) || value < -(2 ** 31) || value >= 2 ** 31) return skip("keyType", `${field} holds the number ${String(value)}`);
      types.add("int4");
      continue;
    }
    const type = scalarType(value, codec);
    if (type === undefined || type === "numeric" || type === "bytea" || type === "float8") return skip("keyType", `${field} holds a value no key column compares exactly`);
    types.add(type === "text" ? 'text COLLATE "C"' : type);
  }
  if (types.size > 1) return skip("mixedTypes", `${field} holds key values of ${[...types].join(" and ")}`);
  return [...types][0] ?? 'text COLLATE "C"';
}

// ---------------------------------------------------------------------------------------------------------------
// The harness

/** The value at `path` of a Resource read: members of plain objects, indexes of arrays; throws when there is none (as memory's). */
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

/** D235: the PostgreSQL types of the members of `crud_meta` and `crud_meta_event`, for `inspectNative` below `_meta`. */
const META_TYPES: Readonly<Record<string, string>> = { version: "double precision", hash: "text", status: "text", events: "crud_meta_event[]", ancestor: "jsonb", origin: "jsonb" };
const EVENT_TYPES: Readonly<Record<string, string>> = { timestamp: "timestamp with time zone", author: "text", reason: "text", comments: "text" };

export function createTestHarness(deps: TestingDeps): PostgresTestHarness {
  const { pool, collections } = deps;
  const schema = collections.schema;
  const isSystem = (slug: string): boolean => deps.systemCollections && isSystemCollection(slug);
  const systemOf = (slug: string): Catalog => systemCatalog(schema, slug, collections.meta, collections.metaColumn);

  /** The catalog of an existing table (a system table's fixed shape), or `undefined` when there is no table. */
  async function existing(slug: string): Promise<Catalog | undefined> {
    if (isSystem(slug)) {
      if (systemKind(slug) === undefined) return undefined;
      const catalog = systemOf(slug);
      const exists = await inTransaction(pool, undefined, "read", (client) => tableExists(client, catalog));
      return exists ? catalog : undefined;
    }
    return (await loadCatalog(pool, schema, slug, collections.meta)) ?? undefined;
  }

  return {
    async seed(collection, resources, info) {
      const codec = deps.codec();
      const catalog = isSystem(collection) ? systemOf(collection) : await loadCatalog(pool, schema, collection, collections.meta);
      if (catalog === null) throw new TypeError(`seed: ${qualified(schema, collection)} does not exist (provision it first)`);
      if ("problem" in catalog.key) throw new TypeError(`seed: ${catalog.qualified}: ${catalog.key.problem}`);
      let key: KeySpec;
      try {
        key = assertKey(info?.key ?? catalog.key.key, catalog);
      } catch (error) {
        throw new TypeError(`seed: the key of ${collection} is not the table's primary key (D236)`, { cause: error });
      }
      // Decision: seeding an existing ID replaces it (as memory's); a later Resource of the same ID wins.
      const rows = new Map(resources.map((resource) => {
        const row = encodeRow(resource, catalog, key, deps.native, codec, []);
        return [row.id, row] as const;
      }));
      await inTransaction(pool, undefined, "write", async (client) => {
        if (catalog.system) await createSystemTable(client, catalog);
        await lockAndCheck(client, catalog, "ROW EXCLUSIVE");
        for (const batch of batchRows([...rows.values()])) await run(client, insertStatement(catalog, batch, true));
      });
      if (!catalog.system) collections.catalogs.set(collection, catalog);
    },

    async snapshot(collection) {
      const catalog = await existing(collection);
      if (catalog === undefined) return isSystem(collection) ? [] : undefined;
      const codec = deps.codec();
      const result = await inTransaction(pool, undefined, "read", (client) => run(client, { text: `SELECT * FROM ${catalog.qualified}`, values: [] }));
      const resources = result.rows.map((row) => decodeRow(result.fields, row, codec, readFormOf(catalog)) as Resource);
      // Key order (memory keeps insertion order; the kit compares states by Resource ID).
      const paths = "key" in catalog.key ? (catalog.key.key.kind === "id" ? [["_id"]] : catalog.key.key.paths) : [["_id"]];
      return resources.sort(compareResources(paths.map((path) => ({ path: [...path], direction: "asc" as const })), { codec }));
    },

    // REPR_NATIVE_STORAGE: `nativeType` is PostgreSQL's type of the stored value (`pg_typeof` of the column, of an array
    // element or of a `_meta` member, `jsonb_typeof` inside `jsonb`); `ecsonTag` the tag of the value read back, null
    // for plain JSON (a downgraded value, REPR_DOWNGRADE). D91: `$bigint` counts only when native, as memory's.
    async inspectNative(collection, id, path) {
      const catalog = await existing(collection);
      if (catalog === undefined) throw new Error(`inspectNative: no Collection ${collection}`);
      if ("problem" in catalog.key) throw new Error(`inspectNative: ${catalog.key.problem}`);
      const codec = deps.codec();
      const texts = keyTexts(id, catalog, catalog.key.key, codec);
      if (texts === undefined) throw new Error(`inspectNative: no Resource ${id} in ${collection}`);
      const column = catalog.byName.get(path[0] as string);
      if (column === undefined || path.length === 0) throw new Error(`inspectNative: no value at ${path.join(".")}`);
      const params = new Params();
      const name = quoteIdentifier(column.name);
      let expression: string | undefined;
      const kind = column.kind;
      const model = "model" in kind ? kind.model : undefined;
      if (path.length === 1) expression = `pg_typeof(${name})::text`;
      else if (model === "json") expression = `jsonb_typeof(${name} #> ${params.add(arrayLiteral(path.slice(1).map(escapeName)), "text[]")})`;
      else if ("array" in kind && kind.array && path.length === 2 && /^(0|[1-9][0-9]*)$/.test(path[1] as string)) expression = `pg_typeof(${name}[${params.add(String(Number(path[1]) + 1), "int4")}])::text`;
      const where = keyCondition(catalog, [texts], params);
      const result = await inTransaction(pool, undefined, "read", (client) => run(client, { text: `SELECT *, ${expression ?? "NULL::text"} FROM ${catalog.qualified} WHERE ${where}`, values: params.values }));
      const row = result.rows[0];
      if (row === undefined) throw new Error(`inspectNative: no Resource ${id} in ${collection}`);
      const resource = decodeRow(result.fields.slice(0, -1), row.slice(0, -1), codec, readFormOf(catalog)) as Resource;
      const value = valueAt(resource, path);
      let nativeType = row[row.length - 1] ?? undefined;
      if (model === "meta") nativeType = path.length === 2 ? META_TYPES[path[1] as string] : path[1] === "events" && path.length === 3 ? "crud_meta_event" : path[1] === "events" ? EVENT_TYPES[path[3] as string] : undefined;
      if (nativeType === undefined) throw new Error(`inspectNative: no native type at ${path.join(".")}`);
      const tag = tagOf(value, codec);
      const downgradedBigint = tag === "$bigint" && !deps.native.has(tag);
      return { ecsonTag: tag === undefined || downgradedBigint ? null : tag, nativeType };
    },

    async provision(collection, resources, info, columns = {}) {
      if (isSystem(collection)) return null; // D241: fixed shape, created on the first write
      checkTableName(collection);
      const codec = deps.codec();
      const key: KeySpec = info?.key ?? { kind: "id" };
      const keyNames = key.kind === "id" ? ["_id"] : key.paths.map((path) => path.join("."));
      if (key.kind === "composite" && key.paths.some((path) => path.length !== 1)) return skip("nestedKey", `the key of ${collection}`);
      // The values as stored: after the core's downgrade of the tags outside `nativeTypes` (REPR_DOWNGRADE).
      const stored = resources.map((resource) => downgrade(resource, deps.native, codec));
      const definitions: string[] = [];
      for (const name of keyNames) {
        const values = stored.map(({ resource }) => resource[name]);
        let type: string | ProvisionSkip;
        // ID_STRING: the core passes string IDs only (it refuses any other `_id` before writing, and generates the missing ones).
        if (key.kind === "composite") type = keyType(name, values, codec);
        else if (info?.idKinds === undefined) type = 'text COLLATE "C"';
        else if (info.idKinds.length === 1 && info.idKinds[0] === "uuid-hex") type = "uuid";
        else type = skip("keyType", `the ID kinds ${info.idKinds.join(", ")} of ${collection}`);
        if (typeof type !== "string") return type;
        definitions.push(`${quoteIdentifier(name)} ${type} NOT NULL`);
      }
      const names: string[] = [];
      // `_meta` gets its own column below; with a top-level composite key `_id` is reserved (FIELDS_RESERVED), no column.
      const reserved = new Set([...keyNames, META_FIELD, ...(key.kind === "composite" ? ["_id"] : [])]);
      for (const { resource } of stored) for (const name of Object.keys(resource)) if (!names.includes(name) && !reserved.has(name)) names.push(name);
      for (const name of Object.keys(columns)) if (!names.includes(name) && !reserved.has(name)) names.push(name);
      for (const name of names) {
        try {
          if (name === "") throw new CrudError("UNSUPPORTED", "an empty column name");
          checkIdentifier(name, [name]);
        } catch (error) {
          if (error instanceof CrudError) return skip("fieldName", fieldText([name]));
          throw error;
        }
        const declared = Object.hasOwn(columns, name) ? columns[name] : undefined;
        if (declared !== undefined) {
          if (parseDbType(declared) === undefined) throw new TypeError(`provision: ${declared} is not a dbType of D242`);
          definitions.push(`${quoteIdentifier(name)} ${declared}`);
          continue;
        }
        const needs = stored.flatMap(({ resource, fields }) => {
          const value = resource[name];
          if (value === null || value === undefined) return [];
          return [{ need: needOf(value, fields.includes(fieldText([name])), codec), value }];
        });
        const type = fieldType(name, needs, codec);
        if (typeof type !== "string") return type;
        definitions.push(`${quoteIdentifier(name)} ${type}`);
      }
      // D235: as the tables the provider creates.
      if (collections.meta !== undefined && collections.metaColumn) definitions.push(`${quoteIdentifier(META_FIELD)} ${collections.meta.cast}`);
      definitions.push(`PRIMARY KEY (${keyNames.map(quoteIdentifier).join(", ")})`);
      await pool.query(`CREATE TABLE ${qualified(schema, collection)} (${definitions.join(", ")})`);
      collections.catalogs.delete(collection);
      return null;
    },
  };
}
