// Driver errors to CrudErrors: what MongoDB reports for a request the provider could not check before writing.

import { CrudError, type ResourceId } from "@crud-api/core";
import { MongoBulkWriteError, MongoError, MongoServerError } from "mongodb";

/** Server error codes the provider handles. */
export const NAMESPACE_EXISTS = 48;
export const IMMUTABLE_FIELD = 66;
export const DUPLICATE_KEY = 11000;
export const DOCUMENT_VALIDATION_FAILURE = 121;
export const WRITE_CONFLICT = 112;
export const MAX_TIME_MS_EXPIRED = 50;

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
 * that does not follow the key is D194's UNSUPPORTED; a document the collection's validator refuses, or a duplicate on
 * a unique index other than `_id`'s (one another tool created), is INVALID_INPUT, rule REPR_NATIVE_STORAGE, for the
 * document that hit it: a constraint of the Data source, naming the Resource (S106, D261; the validator is the Data
 * source enforcing its own schema, D199). Any other error is returned as it is (INTERNAL for the core).
 */
export function writeError(error: unknown, ids: readonly ResourceId[]): unknown {
  const first = error instanceof MongoBulkWriteError ? [error.writeErrors].flat()[0] : undefined;
  const code = first?.code ?? serverCode(error);
  const id = ids[first?.index ?? 0];
  if (code === DUPLICATE_KEY) {
    const duplicateOnId = error instanceof MongoBulkWriteError ? onId(undefined, first?.errmsg ?? error.message) : onId((error as { keyPattern?: unknown }).keyPattern, (error as Error).message);
    if (duplicateOnId && id !== undefined) return conflict(id, error);
    if (id !== undefined) {
      const index = /index: (\S+) dup key/.exec((first?.errmsg ?? (error as Error).message) ?? "")?.[1];
      return new CrudError("INVALID_INPUT", `the Resource ${id} does not satisfy a unique index of its collection${index === undefined ? "" : ` (the index ${index})`}`, {
        rule: "REPR_NATIVE_STORAGE",
        data: { id },
        cause: error,
      });
    }
  }
  if (code === DOCUMENT_VALIDATION_FAILURE && id !== undefined) {
    return new CrudError("INVALID_INPUT", `the Resource ${id} does not fit the schema its Data source enforces (the $jsonSchema validator of its collection)`, { rule: "REPR_NATIVE_STORAGE", data: { id }, cause: error });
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
 * D333: a read MongoDB ended at `maxTimeMS` is UNSUPPORTED with `data.maxTimeMS`, as the provider's other volume limits
 * (`sortInMemoryLimit`, D195, D238): the request is valid and the Server declines its cost, and the Client narrows the
 * Search Query and repeats. Any other error passes as it is.
 */
export function timeLimitError(error: unknown, maxTimeMS: number): unknown {
  if (serverCode(error) !== MAX_TIME_MS_EXPIRED) return error;
  return new CrudError("UNSUPPORTED", `the Search Query took more than the ${maxTimeMS} ms a read may run (maxTimeMS)`, { data: { maxTimeMS }, cause: error });
}

/**
 * D212: an error MongoDB raised while parsing a View's stages (their `explain`, which executes nothing) is the View's
 * malformed query, INVALID_INPUT, rule VIEW_QUERY, with the server's message; any other error is returned as it is.
 */
export function viewPipelineError(error: unknown): unknown {
  if (!(error instanceof MongoServerError)) return error;
  return new CrudError("INVALID_INPUT", `the View's pipeline is not valid: ${error.message}`, { rule: "VIEW_QUERY", cause: error });
}
