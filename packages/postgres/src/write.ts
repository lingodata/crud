// insert, replace and remove (D229 to D232), with `@crud-api/memory`'s semantics: a duplicate key is CONFLICT, a
// replace of a missing Resource NOT_FOUND, a primitive on several Resources all or nothing (one transaction). A
// Resource becomes one row: each Field goes into the column of its name (UNSUPPORTED in `prepare` when there is none,
// D232), every writable column the Resource omits stores NULL (D231), and the row PostgreSQL stored is read back
// (`RETURNING *`) as the Resource the primitive returns.

import { assertNoStrayId, cloneValue, CrudError, downgrade, idOf, type KeySpec, type Resource, type ResourceId, type Warning } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import type { ClientBase } from "pg";
import type { Catalog, Column } from "./catalog.ts";
import { decodeRow, type ReadForm } from "./decode.ts";
import { conflict, isConstraintViolation, notFound, writeError } from "./errors.ts";
import { keyColumns } from "./keys.ts";
import { OMITTED_STORES_NULL } from "./nulls.ts";
import { MAX_PARAMETERS, Params, quoteIdentifier, run, type Statement } from "./sql.ts";
import { isSupported } from "./types.ts";
import { checkIdentifier, encodeValue, unsupported } from "./values.ts";
import { encodeMeta, META_FIELD } from "./meta.ts";
import { setupCommand } from "./setup.ts";

/** One column of a row: a bound parameter text with its cast, or a keyword. */
export type Cell = { readonly text: string; readonly cast: string } | "NULL" | "DEFAULT";

/** A Resource as the cells of the table's writable columns (`writableColumns` order). */
export interface Row {
  readonly id: ResourceId;
  readonly cells: readonly Cell[];
}

/** The columns a write lists: every column PostgreSQL does not compute. */
export const writableColumns = (catalog: Catalog): readonly Column[] => catalog.columns.filter((column) => column.writable);

const parameters = (cells: readonly Cell[]): number => cells.reduce((n, cell) => n + (typeof cell === "object" ? 1 : 0), 0);

const bind = (cell: Cell, params: Params): string => (typeof cell === "object" ? params.add(cell.text, cell.cast) : cell);

/**
 * D230 to D232: a Resource as a row of `catalog`. The core downgrade of the tags outside `native` first (REPR_DOWNGRADE,
 * as `@crud-api/memory`), then each Field into its column (UNSUPPORTED when there is none, when PostgreSQL computes it,
 * when its type is outside D230, or when the column cannot hold the value), every other writable column NULL (D231).
 * TYPE_DOWNGRADED Warnings go to `warnings`, with the Resource ID. Pure.
 */
export function encodeRow(resource: Resource, catalog: Catalog, key: KeySpec, native: ReadonlySet<string>, codec: Codec, warnings: Warning[]): Row {
  // ID_KEY: a top-level composite key leaves `_id` reserved (FIELDS_RESERVED, as the core checks it).
  assertNoStrayId(resource, key);
  const id = idOf(resource, key, { codec });
  if (id === undefined) throw new TypeError("insert: a Resource has no Resource ID and the core generates IDs (generator: core, D236)");
  const warn = (field: string, message: string): void => void warnings.push({ code: "TYPE_DOWNGRADED", message, field, id });
  const stored = downgrade(resource, native, codec);
  for (const field of stored.fields) warn(field, `${field} has no native type here: stored in its plain JSON form`);
  const values = new Map<string, unknown>();
  for (const name of Object.keys(stored.resource)) {
    const value = stored.resource[name];
    const column = catalog.byName.get(name);
    if (column === undefined) {
      checkIdentifier(name, [name]);
      // D235, D320: the Metadata member needs the `_meta` column the provider gives the tables it creates; the setup adds it.
      if (name === META_FIELD) throw unsupported([name], `the table ${catalog.qualified} has no _meta column (D235): run "${setupCommand(catalog.schema, [catalog.table], ["metadata"])}" (or the autoSetup option; see the README)`);
      throw unsupported([name], `the table ${catalog.qualified} has no column for this Field (D232)`);
    }
    if (!column.writable) throw unsupported([name], `the column is computed by PostgreSQL and cannot be written`);
    values.set(name, value);
  }
  const cells = writableColumns(catalog).map((column): Cell => {
    if (!values.has(column.name)) return OMITTED_STORES_NULL ? "NULL" : "DEFAULT"; // D231
    const value = values.get(column.name);
    if (!isSupported(column.kind)) {
      if (value === null) return "NULL"; // NULL needs no type (D231)
      throw unsupported([column.name], `the column has the type ${column.typeName}, which this provider cannot write exactly: ${column.kind.unsupported}`);
    }
    if (column.kind.model === "meta") {
      const text = encodeMeta(value, native, codec); // D235
      return text === null ? "NULL" : { text, cast: column.kind.cast };
    }
    const encoded = encodeValue(value, column.kind, [column.name], codec, native);
    for (const warning of encoded.warnings) warn(warning.field, warning.message);
    return encoded.text === null ? "NULL" : { text: encoded.text, cast: column.kind.cast };
  });
  // D266: a row binds one parameter per column at most, and a table has at most 1600 columns, so a row always fits one
  // statement's 65 535 parameters (`batchRows` splits only between rows); checked anyway, so that a later cell form
  // binding more never fails after a partial write.
  const count = parameters(cells);
  if (count > MAX_PARAMETERS) {
    throw new CrudError("UNSUPPORTED", `the Resource ${id} needs ${count} bound parameters, more than the ${MAX_PARAMETERS} PostgreSQL takes in one statement`, { rule: "REPR_NATIVE_STORAGE", data: { id } });
  }
  return { id, cells };
}

/** `INSERT ... ON CONFLICT (<key>) DO NOTHING RETURNING *` of `rows`: a duplicate key is skipped and detected by its missing row. */
export function insertStatement(catalog: Catalog, rows: readonly Row[], replace = false): Statement {
  const params = new Params();
  const writable = writableColumns(catalog);
  const columns = writable.map((column) => quoteIdentifier(column.name)).join(", ");
  const tuples = rows.map((row) => `(${row.cells.map((cell) => bind(cell, params)).join(", ")})`);
  const key = catalog.primaryKey.map(quoteIdentifier).join(", ");
  // `replace` (the testing harness's seed): an existing key takes the row's values instead.
  const keys = new Set(catalog.primaryKey);
  const sets = writable.filter((column) => !keys.has(column.name)).map((column) => `${quoteIdentifier(column.name)} = EXCLUDED.${quoteIdentifier(column.name)}`);
  const action = replace && sets.length > 0 ? `DO UPDATE SET ${sets.join(", ")}` : "DO NOTHING";
  return { text: `INSERT INTO ${catalog.qualified} (${columns}) VALUES ${tuples.join(", ")} ON CONFLICT (${key}) ${action} RETURNING *`, values: params.values };
}

/** D230: rows split into statements of at most 65 535 bound parameters each, run inside one transaction. */
export function batchRows(rows: readonly Row[]): Row[][] {
  const batches: Row[][] = [];
  let batch: Row[] = [];
  let count = 0;
  for (const row of rows) {
    const n = parameters(row.cells);
    if (batch.length > 0 && count + n > MAX_PARAMETERS) {
      batches.push(batch);
      batch = [];
      count = 0;
    }
    batch.push(row);
    count += n;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/** The `WHERE` condition of one row by its key cells (`k = $n::T AND ...`). */
function rowKeyCondition(catalog: Catalog, row: Row, params: Params): string {
  const writable = writableColumns(catalog);
  return keyColumns(catalog)
    .map((column) => {
      const cell = row.cells[writable.indexOf(column)] as Cell;
      if (typeof cell !== "object") throw new TypeError(`the key column ${column.name} has no value`);
      return `${quoteIdentifier(column.name)} = ${bind(cell, params)}`;
    })
    .join(" AND ");
}

/** `UPDATE ... SET <every writable non-key column> WHERE <key> RETURNING *`. */
export function replaceStatement(catalog: Catalog, row: Row): Statement {
  const params = new Params();
  const writable = writableColumns(catalog);
  const key = new Set(catalog.primaryKey);
  const sets = writable.flatMap((column, i) => (key.has(column.name) ? [] : [`${quoteIdentifier(column.name)} = ${bind(row.cells[i] as Cell, params)}`]));
  // A table of key columns only: the row is replaced by itself (its key is the request's).
  if (sets.length === 0) sets.push(`${quoteIdentifier(catalog.primaryKey[0] as string)} = ${quoteIdentifier(catalog.primaryKey[0] as string)}`);
  const where = rowKeyCondition(catalog, row, params);
  return { text: `UPDATE ${catalog.qualified} SET ${sets.join(", ")} WHERE ${where} RETURNING *`, values: params.values };
}

/** What the write executors need from the provider. */
export interface WriteDeps {
  readonly codec: Codec;
  readonly key: KeySpec;
  /** The `failWrites` hook (WRITE_PARTIAL simulation), applied to each Resource before the transaction commits. */
  readonly fail: (resource: Resource) => void;
  readonly progress?: (done: number, total: number) => void;
  /** How rows read back (D235 `_meta`, D241 system tables). */
  readonly read?: ReadForm;
}

/** The Resources of returned rows (`RETURNING *`), by Resource ID. */
function returned(fields: Parameters<typeof decodeRow>[0], rows: readonly (readonly (string | null)[])[], deps: WriteDeps): Map<ResourceId, Resource> {
  const resources = new Map<ResourceId, Resource>();
  for (const row of rows) {
    const resource = decodeRow(fields, row, deps.codec, deps.read) as Resource;
    resources.set(idOf(resource, deps.key, { codec: deps.codec }) as ResourceId, resource);
  }
  return resources;
}

/**
 * D232: runs a multi-row statement under a savepoint; on a constraint violation, finds the Resource that caused it by
 * running its rows one by one, so the error names its ID. Single-row statements name their Resource directly.
 */
async function runRows(client: ClientBase, catalog: Catalog, batch: readonly Row[], statementOf: (rows: readonly Row[]) => Statement): Promise<Awaited<ReturnType<typeof run>>> {
  if (batch.length === 1) {
    try {
      return await run(client, statementOf(batch));
    } catch (error) {
      throw writeError(error, (batch[0] as Row).id, catalog.primaryKeyName);
    }
  }
  await client.query("SAVEPOINT crud_rows");
  try {
    return await run(client, statementOf(batch));
  } catch (error) {
    if (!isConstraintViolation(error)) throw writeError(error, undefined, catalog.primaryKeyName);
    await client.query("ROLLBACK TO SAVEPOINT crud_rows");
    for (const row of batch) {
      try {
        await run(client, statementOf([row]));
      } catch (single) {
        throw writeError(single, row.id, catalog.primaryKeyName);
      }
    }
    throw writeError(error, (batch[0] as Row).id, catalog.primaryKeyName);
  }
}

/** insert: every batch inside the caller's transaction; a key already stored (or twice in the request) is CONFLICT. */
export async function executeInsert(client: ClientBase, catalog: Catalog, rows: readonly Row[], deps: WriteDeps): Promise<Resource[]> {
  // RES_CONFLICT: an ID twice in the request, before anything is sent (as `@crud-api/memory`).
  const taken = new Set<ResourceId>();
  for (const row of rows) {
    if (taken.has(row.id)) throw conflict(row.id);
    taken.add(row.id);
  }
  const stored = new Map<ResourceId, Resource>();
  let done = 0;
  for (const batch of batchRows(rows)) {
    const result = await runRows(client, catalog, batch, (some) => insertStatement(catalog, some));
    const inserted = returned(result.fields, result.rows, deps);
    // RES_CONFLICT: ON CONFLICT DO NOTHING skipped the rows whose key exists; the caller's transaction rolls back.
    const skipped = batch.find((row) => !inserted.has(row.id));
    if (skipped !== undefined) throw conflict(skipped.id);
    for (const [id, resource] of inserted) stored.set(id, resource);
    done += batch.length;
    // ASYNC_PROGRESS (D167): after each statement of a write on several Resources.
    if (rows.length > 1) deps.progress?.(done, rows.length);
  }
  const resources = rows.map((row) => stored.get(row.id) as Resource);
  for (const resource of resources) deps.fail(cloneValue(resource));
  return resources;
}

/** replace: the row of the key, or NOT_FOUND (RES_MATCHING_REQUIRED). */
export async function executeReplace(client: ClientBase, catalog: Catalog, row: Row, target: ResourceId, deps: WriteDeps): Promise<Resource> {
  const result = await runRows(client, catalog, [row], (some) => replaceStatement(catalog, some[0] as Row));
  const resource = returned(result.fields, result.rows, deps).get(row.id);
  if (resource === undefined) throw notFound(target);
  deps.fail(cloneValue(resource));
  return resource;
}

/** remove: the rows of `condition` (a key condition), counted; with `failWrites`, each removed Resource is checked first. */
export async function executeRemove(client: ClientBase, catalog: Catalog, statement: Statement, ids: readonly ResourceId[], deps: WriteDeps & { readonly checks: boolean }): Promise<number> {
  if (ids.length === 0) return 0;
  const result = await run(client, statement);
  if (deps.checks) {
    const removed = returned(result.fields, result.rows, deps);
    for (const id of ids) {
      const resource = removed.get(id);
      if (resource !== undefined) deps.fail(cloneValue(resource));
    }
  }
  if (result.rowCount > 1) deps.progress?.(result.rowCount, result.rowCount); // ASYNC_PROGRESS (D167)
  return result.rowCount;
}
