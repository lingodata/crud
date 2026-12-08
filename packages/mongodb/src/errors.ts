// Driver errors to CrudErrors: what MongoDB reports for a request the provider could not check before writing.

import { CrudError, type ResourceId } from "@crud-api/core";
import { MongoBulkWriteError, MongoError, MongoServerError } from "mongodb";

/** Server error codes the provider handles. */
export const NAMESPACE_EXISTS = 48;
export const IMMUTABLE_FIELD = 66;
export const DUPLICATE_KEY = 11000;
export const WRITE_CONFLICT = 112;

/** The driver's labels on transaction errors (D197). */
export const TRANSIENT_TRANSACTION_ERROR = "TransientTransactionError";
export const UNKNOWN_COMMIT_RESULT = "UnknownTransactionCommitResult";

/** Whether a driver error carries `label`. */
export function hasLabel(error: unknown, label: string): boolean {
  return error instanceof MongoError && error.hasErrorLabel(label);
}

/** The server error code of a driver error, if it has one. */
export function serverCode(error: unknown): number | undefined {
  return error instanceof MongoServerError && typeof error.code === "number" ? error.code : undefined;
}

/** RES_CONFLICT, with the Resource ID that already exists (as `@crud-api/memory`). */
export function conflict(id: ResourceId, cause?: unknown): CrudError {
  return new CrudError("CONFLICT", `a Resource with the ID ${id} already exists`, { rule: "RES_CONFLICT", data: { id }, cause });
}

/** D194: a stored document whose `_id` does not follow its Collection's key (written by another tool). */
export function foreignId(message: string, cause?: unknown): CrudError {
  return new CrudError("UNSUPPORTED", `the stored document does not follow the key of its Collection: ${message}`, { rule: "ID_KEY", cause });
}

/**
 * Whether a duplicate key error is on `_id`, the Resource ID: the error's `keyPattern` when it has one (single
 * writes), else the index the message names (bulk write errors carry only `errmsg`; `_id`'s index is always `_id_`).
 */
function onId(keyPattern: unknown, message: string | undefined): boolean {
  if (typeof keyPattern === "object" && keyPattern !== null) return Object.hasOwn(keyPattern, "_id");
  return / index: _id_ dup key/.test(message ?? "");
}

/**
 * The error of a write of `ids` (one per document, in write order): a duplicate `_id` is RES_CONFLICT for the
 * document that hit it (the index of a bulk write error, else the only one); a replacement changing a stored `_id`
 * that does not follow the key is D194's UNSUPPORTED. Any other error, such as a duplicate on a unique index another
 * tool created, is returned as it is (INTERNAL for the core): the Resource ID does not exist yet.
 */
export function writeError(error: unknown, ids: readonly ResourceId[]): unknown {
  const code = serverCode(error);
  if (code === DUPLICATE_KEY) {
    let index = 0;
    let duplicateOnId: boolean;
    if (error instanceof MongoBulkWriteError) {
      const first = [error.writeErrors].flat()[0];
      if (first !== undefined) index = first.index;
      duplicateOnId = onId(undefined, first?.errmsg ?? error.message);
    } else duplicateOnId = onId((error as { keyPattern?: unknown }).keyPattern, (error as Error).message);
    const id = ids[index];
    if (duplicateOnId && id !== undefined) return conflict(id, error);
  }
  if (code === IMMUTABLE_FIELD) return foreignId("its `_id` differs from the one of the key", error);
  return error;
}

/**
 * The error of a transaction (D197): a write conflict (a `TransientTransactionError` with code 112, a document or
 * collection the transaction wrote was changed outside it after its snapshot) becomes a plain Error, so INTERNAL, as
 * `@crud-api/memory` reports a change made outside its transaction (D179); any other error is returned as it is.
 * Decision: only code 112 says the data changed; the other transient errors (a network error, a transaction past
 * `transactionLifetimeLimitSeconds`, a lock wait timeout) keep the driver's own message.
 */
export function transactionError(error: unknown): unknown {
  if (hasLabel(error, TRANSIENT_TRANSACTION_ERROR) && (error as MongoError).code === WRITE_CONFLICT) {
    return new Error("mongodb provider: the data changed outside the transaction while it ran; rolled back", { cause: error });
  }
  return error;
}

/**
 * R13: the server codes of a pipeline MongoDB refuses while parsing it, tried against mongod 8: BadValue (2, unknown
 * query operators, operand shapes), FailedToParse (9), InvalidPipelineOperator (168, unknown expressions in `$expr`),
 * IDLFailedToParse (40414, `$densify`, `$fill`), and the location codes of the stage parsers: `$limit`/`$skip`
 * (15958, 5107200, 5107201), `$match` (15959), `$group` (15955, 40234), `$project` (31254, 31325, 51272, 16872),
 * `$addFields` (16410), `$unwind` (28818), `$sort` (15975, 15976), `$count` (40158), `$facet` (40169), `$bucket`
 * (40194), `$unset` (31002), `$setWindowFields` (5339900), unknown stages (40324), regular expressions (51091).
 */
export const PIPELINE_PARSE_CODES: ReadonlySet<number> = new Set([
  2, 9, 168, 15955, 15958, 15959, 15975, 15976, 16410, 16872, 28818, 31002, 31254, 31325, 40158, 40169, 40194, 40234, 40324, 40414, 51091, 51272,
  5107200, 5107201, 5339900,
]);

/**
 * The error of an aggregation of a View's pipeline (R13): one of `PIPELINE_PARSE_CODES` raised while parsing (not by
 * the executor, whose errors say so, such as a `$toInt` of a string) is the View's malformed query, INVALID_INPUT,
 * rule VIEW_QUERY; any other error is returned as it is (INTERNAL for the core).
 */
export function viewPipelineError(error: unknown): unknown {
  const code = serverCode(error);
  if (code === undefined || !PIPELINE_PARSE_CODES.has(code) || /Executor error/.test((error as Error).message)) return error;
  return new CrudError("INVALID_INPUT", `the View's pipeline is not valid: ${(error as Error).message}`, { rule: "VIEW_QUERY", cause: error });
}
