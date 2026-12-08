// Driver errors to CrudErrors: what MongoDB reports for a request the provider could not check before writing.

import { CrudError, type ResourceId } from "@crud-api/core";
import { MongoBulkWriteError, MongoServerError } from "mongodb";

/** Server error codes the provider handles. */
export const NAMESPACE_EXISTS = 48;
export const IMMUTABLE_FIELD = 66;
export const DUPLICATE_KEY = 11000;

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
 * The error of a write of `ids` (one per document, in write order): a duplicate key is RES_CONFLICT for the document
 * that hit it (the index of a bulk write error, else the only one); a replacement changing a stored `_id` that does not
 * follow the key is D194's UNSUPPORTED. Any other error is returned as it is.
 */
export function writeError(error: unknown, ids: readonly ResourceId[]): unknown {
  const code = serverCode(error);
  if (code === DUPLICATE_KEY) {
    let index = 0;
    if (error instanceof MongoBulkWriteError) {
      const first = [error.writeErrors].flat()[0];
      if (first !== undefined) index = first.index;
    }
    const id = ids[index];
    if (id !== undefined) return conflict(id, error);
  }
  if (code === IMMUTABLE_FIELD) return foreignId("its `_id` differs from the one of the key", error);
  return error;
}
