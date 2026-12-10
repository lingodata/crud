// D236 (ID_KEY, ID_COMP_KEY): the Collection key is the table's primary key. One column `_id` of a string type gives
// `{ kind: "id" }`; one or more other columns give a top-level composite key in primary-key order. Key columns hold one
// model type each and compare exactly, so an ID lookup never reaches a "twin" (unlike MongoDB's D205); a table without
// a primary key, or with one PostgreSQL cannot compare exactly, is UNSUPPORTED on every operation, never silently keyed.

import { assertValidId, canonicalId, CrudError, parseCompositeId, type IdKind, type KeySpec, type ResourceId } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import type { Catalog, Column } from "./catalog.ts";
import { arrayLiteral, encodeValue } from "./values.ts";
import { quoteIdentifier, type Params } from "./sql.ts";
import { isSupported, sqlTypeOf, type ColumnKind } from "./types.ts";

/** The key of a table (with the ID kinds its `_id` column takes), or why it has none. */
export type KeyOf = { readonly key: KeySpec; readonly idKinds?: readonly IdKind[] } | { readonly problem: string };

const ID_KEY: KeySpec = Object.freeze({ kind: "id" });

/** Why a column cannot be a key member: its values would not name one Resource exactly. */
function keyColumnProblem(column: Column): string | undefined {
  const kind = column.kind;
  if (!isSupported(kind)) return `its key column ${column.name} has the type ${column.typeName}: ${kind.unsupported}`;
  if (!column.writable) return `its key column ${column.name} is computed by PostgreSQL, and the core generates the Resource IDs (generator: core)`;
  if (kind.array || kind.model === "json") return `its key column ${column.name} (${sqlTypeOf(kind)}) holds structured values`;
  // PostgreSQL's equality makes -0 equal 0 (float) and 1.0 equal 1.00 (numeric): two Resource IDs, one row.
  if (kind.model === "number" && kind.scalar !== "int2" && kind.scalar !== "int4") return `its key column ${column.name} (${sqlTypeOf(kind)}) compares -0 equal to 0`;
  if (kind.model === "decimal") return `its key column ${column.name} (${sqlTypeOf(kind)}) compares 1.0 equal to 1.00`;
  return undefined;
}

/** D236: the Collection key of a table's primary key (`primaryKey`, column names in key order), or why there is none. */
export function keyOf(columns: readonly Column[], primaryKey: readonly string[]): KeyOf {
  if (primaryKey.length === 0) return { problem: "the table has no primary key, and a Collection needs one to identify its Resources (ID_KEY, D236)" };
  const byName = new Map(columns.map((column) => [column.name, column]));
  const keyColumns = primaryKey.map((name) => byName.get(name) as Column);
  for (const column of keyColumns) {
    const problem = keyColumnProblem(column);
    if (problem !== undefined) return { problem: `the table cannot be a Collection: ${problem} (D236)` };
  }
  if (primaryKey.length === 1 && primaryKey[0] === "_id") {
    const kind = (keyColumns[0] as Column).kind as ColumnKind;
    if (kind.model !== "string") return { problem: `the table's _id column is ${sqlTypeOf(kind)}, and a Resource ID in _id is a string (ID_STRING, D236)` };
    // A uuid column takes only UUIDs, in the lowercase canonical form PostgreSQL returns (D230).
    return kind.scalar === "uuid" ? { key: ID_KEY, idKinds: Object.freeze(["uuid-hex"] as IdKind[]) } : { key: ID_KEY };
  }
  // FIELDS_RESERVED: with a composite key at the top level `_id` has no meaning, so it can be neither key member nor column.
  if (byName.has("_id")) return { problem: "the table has an _id column outside its primary key, which a composite key at the top level reserves (FIELDS_RESERVED, D236)" };
  return { key: Object.freeze({ kind: "composite", paths: Object.freeze(primaryKey.map((name) => Object.freeze([name]))) }) };
}

const sameKey = (a: KeySpec, b: KeySpec): boolean =>
  a.kind === b.kind && (a.kind === "id" || (b.kind === "composite" && a.paths.length === b.paths.length && a.paths.every((path, i) => path.length === b.paths[i]?.length && path.every((name, j) => name === b.paths[i]?.[j]))));

/**
 * D236: the key a request uses must be the table's: a table without a usable primary key fails (the message says
 * why), and so does a key PostgreSQL cannot keep (members inside an `_id` object: PostgreSQL keys are columns).
 */
export function assertKey(requested: KeySpec, catalog: Catalog): KeySpec {
  if (requested.kind === "composite" && requested.paths.some((path) => path.length !== 1)) {
    throw new CrudError("UNSUPPORTED", "PostgreSQL keys are columns: a key member inside an _id object (or any nested path) cannot be kept", { rule: "ID_COMP_KEY" });
  }
  if ("problem" in catalog.key) throw new CrudError("UNSUPPORTED", `${catalog.qualified}: ${catalog.key.problem}`, { rule: "ID_KEY" });
  if (!sameKey(requested, catalog.key.key)) throw new CrudError("UNSUPPORTED", `${catalog.qualified}: the request's key is not the table's primary key`, { rule: "ID_KEY" });
  return catalog.key.key;
}

/** The key columns of a table with a usable key, in key order. */
export function keyColumns(catalog: Catalog): readonly Column[] {
  return catalog.primaryKey.map((name) => catalog.byName.get(name) as Column);
}

/**
 * The parameter texts of the key columns for a Resource ID, or `undefined` when no stored Resource can have it: an ID
 * the key rejects (ID_INVALID), or a key value its column cannot hold (a text longer than a `varchar(n)`, a number for
 * a text column, an uppercase uuid).
 */
export function keyTexts(id: ResourceId, catalog: Catalog, key: KeySpec, codec: Codec): string[] | undefined {
  const columns = keyColumns(catalog);
  try {
    assertValidId(id, key, { codec });
    const values = key.kind === "id" ? [id] : parseCompositeId(id, key.paths, { codec });
    return columns.map((column, i) => {
      const { text } = encodeValue(values[i], column.kind as ColumnKind, [column.name], codec);
      if (text === null) throw new CrudError("INVALID_INPUT", "a key value is null"); // a primary key holds no NULL
      return text;
    });
  } catch (error) {
    if (error instanceof CrudError) return undefined;
    throw error;
  }
}

/** The canonical Resource IDs of a lookup, once each, with their key texts; IDs no stored Resource can have are left out. */
export function lookup(ids: readonly ResourceId[], catalog: Catalog, key: KeySpec, codec: Codec): { ids: ResourceId[]; texts: string[][] } {
  const seen = new Map<ResourceId, string[]>();
  for (const id of ids) {
    let canonical: ResourceId;
    try {
      canonical = canonicalId(id, key, { codec });
    } catch (error) {
      if (error instanceof CrudError) continue; // ID_INVALID: no such Resource
      throw error;
    }
    if (seen.has(canonical)) continue;
    const texts = keyTexts(canonical, catalog, key, codec);
    if (texts !== undefined) seen.set(canonical, texts);
  }
  return { ids: [...seen.keys()], texts: [...seen.values()] };
}

/**
 * The condition matching the rows whose key is one of `texts` (key column texts, in key order): `k = ANY($n::T[])`
 * for one column, `(k1, k2) IN (SELECT * FROM unnest($n::T1[], $m::T2[]))` for several, so a lookup binds one
 * parameter per key column whatever the number of IDs. Equality without `COLLATE "C"`: a deterministic collation's
 * equality is byte equality already, and the primary key's index stays usable.
 */
export function keyCondition(catalog: Catalog, texts: readonly (readonly string[])[], params: Params): string {
  if (texts.length === 0) return "FALSE";
  const columns = keyColumns(catalog);
  const arrays = columns.map((column, i) => params.add(arrayLiteral(texts.map((row) => row[i] as string)), `${(column.kind as ColumnKind).cast}[]`));
  if (columns.length === 1) return `${quoteIdentifier((columns[0] as Column).name)} = ANY(${arrays[0]})`;
  return `(${columns.map((column) => quoteIdentifier(column.name)).join(", ")}) IN (SELECT * FROM unnest(${arrays.join(", ")}))`;
}
