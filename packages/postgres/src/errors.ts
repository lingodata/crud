// D232, D240: PostgreSQL errors (SQLSTATE) as the errors of the provider contract. Constraint violations only
// PostgreSQL can check are INVALID_INPUT with the Resource ID, as MongoDB's validator refusals (D213); a duplicate
// primary key is CONFLICT; serialization failures and deadlocks are plain Errors (INTERNAL), as D197 and memory's
// D179; anything else is returned as it is (INTERNAL for the core). Messages name PostgreSQL's constraint, never
// quote PostgreSQL's own message, which may hold stored values.

import { CrudError, type ResourceId } from "@crud-api/core";

export const UNIQUE_VIOLATION = "23505";
export const NOT_NULL_VIOLATION = "23502";
export const CHECK_VIOLATION = "23514";
export const FOREIGN_KEY_VIOLATION = "23503";
export const SERIALIZATION_FAILURE = "40001";
export const DEADLOCK_DETECTED = "40P01";
export const UNDEFINED_TABLE = "42P01";

/** What `pg`'s DatabaseError carries that the provider reads. */
interface DatabaseErrorLike {
  readonly code?: unknown;
  readonly constraint?: unknown;
  readonly column?: unknown;
}

/** The SQLSTATE of a driver error, if it has one. */
export function sqlState(error: unknown): string | undefined {
  const code = (error as DatabaseErrorLike | null)?.code;
  return typeof error === "object" && error !== null && typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

/** Whether an error is a constraint violation (SQLSTATE class 23). */
export const isConstraintViolation = (error: unknown): boolean => sqlState(error)?.startsWith("23") === true;

/** RES_CONFLICT, the Resource ID already exists (as `@crud-api/memory`). */
export function conflict(id: ResourceId, cause?: unknown): CrudError {
  return new CrudError("CONFLICT", `a Resource with the ID ${id} already exists`, { rule: "RES_CONFLICT", data: { id }, cause });
}

/** RES_MATCHING_REQUIRED (as `@crud-api/memory`). */
export function notFound(id: ResourceId): CrudError {
  return new CrudError("NOT_FOUND", `the Resource ${id} does not exist`, { target: "resource", rule: "RES_MATCHING_REQUIRED" });
}

/** D229: the table changed (columns, types, key) since `prepare` read its catalog: nothing was written. */
export function catalogChanged(table: string, cause?: unknown): Error {
  return new Error(`postgres provider: the table ${table} changed since the request was prepared (D229); nothing was written`, { cause });
}

/**
 * D232: an error of a write of the Resource `id`, as the contract's: a duplicate primary key (`primaryKey`, the name
 * of the table's primary key constraint) is CONFLICT; another constraint violation (NOT NULL, CHECK, foreign key, a
 * unique index other than the key) is INVALID_INPUT with `data.id`, rule REPR_NATIVE_STORAGE (S106, D261); other errors
 * go through `transactionError`.
 */
export function writeError(error: unknown, id: ResourceId | undefined, primaryKey: string | null): unknown {
  const state = sqlState(error);
  if (state === undefined || !state.startsWith("23") || id === undefined) return transactionError(error);
  const { constraint, column } = error as DatabaseErrorLike;
  if (state === UNIQUE_VIOLATION && constraint === primaryKey) return conflict(id, error);
  const name = typeof constraint === "string" ? `the constraint ${constraint}` : typeof column === "string" ? `the column ${column}` : "a constraint";
  const what = state === NOT_NULL_VIOLATION ? "a NOT NULL" : state === CHECK_VIOLATION ? "a CHECK" : state === FOREIGN_KEY_VIOLATION ? "a foreign key" : state === UNIQUE_VIOLATION ? "a unique" : "an integrity";
  return new CrudError("INVALID_INPUT", `the Resource ${id} does not satisfy ${what} constraint of its table (${name})`, { rule: "REPR_NATIVE_STORAGE", data: { id }, cause: error });
}

/**
 * D240: a serialization failure or a deadlock (the data changed under the transaction) becomes a plain Error, so
 * INTERNAL, as `@crud-api/memory` reports a change made outside its transaction (D179); other errors are returned as
 * they are.
 */
export function transactionError(error: unknown): unknown {
  const state = sqlState(error);
  if (state === SERIALIZATION_FAILURE || state === DEADLOCK_DETECTED) {
    return new Error("postgres provider: the data changed outside the transaction while it ran; rolled back", { cause: error });
  }
  return error;
}
