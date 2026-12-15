// Search Query filters (SEARCH_QUERY_UNQUERY): the UnQuery model as a PostgreSQL boolean expression, translated by
// `@unquery/postgres`, exactly or not at all (UnQuery PROVIDER_EXACT_OR_FAIL). Each column holds one model type
// (D230), so the translator is exact by construction (unquery D56): an operand of another type matches nothing and its
// complement everything, never a cast. This file adds what only the provider knows: the columns of the table (the
// catalog snapshot, D229), how SQL NULL and Fields without a column read (D231, `nulls.ts`), and the storage invariant
// of `jsonb` columns (D233, D234: `nativeValue`, `escapeName`).

import { assertOperators, mapUnQueryError } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { checkCondition, forEachCondition, UnQueryError, type Filter, type Operator } from "@unquery/core";
import { toPostgresWhere, type FieldMapping } from "@unquery/postgres";
import type { Column } from "./catalog.ts";
import { escapeName, fieldText, nativeValue } from "./json.ts";
import { NULL_AS, UNMAPPED } from "./nulls.ts";
import { META_FIELD, META_MEMBERS, META_SCALARS, metaMappings } from "./meta.ts";
import { isSupported, type ColumnKind } from "./types.ts";

/** What a filter is translated against: the columns of a table (its catalog snapshot) or, for a View, of its result. */
export interface FilterTarget {
  readonly columns: readonly Pick<Column, "name" | "typeName" | "kind">[];
  /** D241: a system table, where SQL NULL reads absent, so the mappings read it as missing. */
  readonly system?: boolean;
}

/** Options of `translateFilter`. */
export interface FilterOptions {
  /** Who refuses an operator outside `operators` (the provider's name). */
  readonly implementation?: string;
  /** Qualifies the columns as `"alias"."column"` (a View's subquery, D243). */
  readonly tableAlias?: string;
  /**
   * D270 (Schema SCHEMA_COLLATION_RESOLVE): the declared collation of a Field, for the conditions that name none.
   * Given to `@unquery/postgres`, which compares each condition under it (UnQuery D62).
   */
  readonly collation?: (path: readonly (string | number)[]) => string | undefined;
}

/** A translated filter: the boolean expression (no `WHERE`) and its parameter texts, `$firstParam` onwards. */
export interface TranslatedFilter {
  readonly text: string;
  readonly values: readonly (string | null)[];
}

/** The translator's field mapping of a supported column kind (unquery D55), as D231 reads SQL NULL. */
export function fieldMapping(name: string, kind: ColumnKind & { readonly model: Exclude<ColumnKind["model"], "meta"> }, nullAs: FieldMapping["nullAs"] = NULL_AS): FieldMapping {
  return {
    column: name,
    type: kind.model,
    nullAs,
    ...(kind.array ? { array: true } : {}),
    // A uuid has no collation: the translator compares its text, the lowercase canonical form D230 stores.
    ...(kind.scalar === "uuid" ? { sqlType: "uuid" as const } : {}),
  };
}

/** D235: whether `target` has the `_meta` column of the provider's `crud_meta` type. */
const hasMetaColumn = (target: FilterTarget): boolean => target.columns.some((column) => column.name === META_FIELD && isSupported(column.kind) && column.kind.model === "meta");

/**
 * The translator's `fields` for the columns of `target`: one mapping per supported column, named by the Field (a
 * Field is the column of the same name, D229). Columns of a type outside D230 have no mapping; `refuseUnreadable`
 * fails a filter that reaches one before translation. The `_meta` column (D235) maps its members `_meta.version`,
 * `_meta.hash` and `_meta.status` as composite field expressions (`metaMappings`); `refuseUnreadable` refuses the
 * others.
 */
export function fieldMappings(target: FilterTarget): Record<string, FieldMapping> {
  const fields: Record<string, FieldMapping> = {};
  for (const column of target.columns) {
    if (!isSupported(column.kind)) continue;
    if (column.kind.model === "meta") Object.assign(fields, metaMappings());
    else fields[column.name] = fieldMapping(column.name, column.kind as ColumnKind & { readonly model: Exclude<ColumnKind["model"], "meta"> }, target.system === true ? "missing" : NULL_AS);
  }
  return fields;
}

/**
 * PROVIDER_EXACT_OR_FAIL: a condition on a column whose type D230 does not support (it has a value, but no model type
 * the translator could compare it as). Checked on the top-level Field of each condition; the paths inside an
 * `elemMatch` operand are relative to the elements, which come from mapped columns only.
 */
function refuseUnreadable(filter: Filter, target: FilterTarget): void {
  const meta = hasMetaColumn(target);
  forEachCondition(filter, (c) => {
    // D235: below `_meta`, only the scalar members compare; `events` (an object read from an array of composites),
    // `ancestor` and `origin` (references) have no exact translation, and `_meta` itself lies above the mappings.
    if (meta && c.path[0] === META_FIELD && typeof c.path[1] === "string" && !Object.hasOwn(META_SCALARS, c.path[1]) && (META_MEMBERS as readonly string[]).includes(c.path[1])) {
      throw new UnQueryError("PROVIDER_EXACT_OR_FAIL", "translation", `${fieldText(c.path.filter((step): step is string => typeof step === "string"))}: filters below _meta.${c.path[1]} are not supported (D235)`, c.path);
    }
    const column = target.columns.find((candidate) => candidate.name === c.path[0]);
    if (column !== undefined && !isSupported(column.kind)) {
      throw new UnQueryError("PROVIDER_EXACT_OR_FAIL", "translation", `${fieldText([column.name])}: the column has the type ${column.typeName}, which this provider cannot compare exactly: ${column.kind.unsupported}`, c.path);
    }
  });
}

/**
 * A filter as a PostgreSQL boolean expression over the columns of `target`, in the order of D207: operators outside
 * `operators` (UNSUPPORTED, OPS_UNSUPPORTED_FAIL), the operands' own rules (INVALID_INPUT), the provider's exactness
 * checks (a column of an unsupported type), then `@unquery/postgres` with the Server's codec, D231's NULL convention
 * (`nullAs`; a Field without a column is missing in every row, `unmapped`) and D233/D234's `jsonb` forms. An
 * `UnQueryError` becomes a `CrudError` as in the core (`mapUnQueryError`: UNSUPPORTED with `data.unqueryCode` for what
 * PostgreSQL cannot do exactly, INVALID_INPUT for an invalid operand). Placeholders start at `firstParam`. Pure.
 */
export function translateFilter(filter: Filter, target: FilterTarget, codec: Codec, operators: ReadonlySet<Operator>, firstParam = 1, options: FilterOptions = {}): TranslatedFilter {
  assertOperators(filter, operators, options.implementation);
  try {
    forEachCondition(filter, (c) => checkCondition(c, codec)); // invalid operands are INVALID_INPUT before anything else
    refuseUnreadable(filter, target);
    const { text, params } = toPostgresWhere(filter, {
      fields: fieldMappings(target),
      unmapped: UNMAPPED,
      firstParam,
      ecson: codec,
      nativeValue,
      escapeName,
      ...(options.tableAlias === undefined ? {} : { tableAlias: options.tableAlias }),
      ...(options.collation === undefined ? {} : { collation: options.collation }),
    });
    // The translator binds strings, booleans and integers, each with its cast: as text, as `run` sends every value.
    return Object.freeze({ text, values: Object.freeze(params.map((value) => (value === null || value === undefined ? null : String(value)))) });
  } catch (error) {
    if (error instanceof UnQueryError) throw mapUnQueryError(error);
    throw error;
  }
}
