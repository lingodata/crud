// The errors of the provider contract as this provider raises them, and how Notion's answers map onto them: a value
// Notion cannot hold exactly is UNSUPPORTED (rule REPR_NATIVE_STORAGE, D282), a Resource Notion refuses for what it
// holds is INVALID_INPUT (S106), a write Notion rejects because a property changed since `prepare` is a plain Error
// (INTERNAL, as D229), a page the integration cannot see is NOT_FOUND. Messages never quote Notion's own message, which
// may hold request values; it stays in `cause`.

import { CrudError, type ResourceId } from "@crud-api/core";
import { formatPath } from "@unquery/core";
import { NotionError } from "./client.ts";

/** The field path text of the core warnings (`formatPath`), or quoted segments when a name has no path text. */
export function fieldText(path: readonly string[]): string {
  try {
    return formatPath(path);
  } catch {
    return path.map((name) => JSON.stringify(name)).join(".");
  }
}

/** REPR_NATIVE_STORAGE: a value Notion cannot hold exactly (D282), naming the Field holding it. */
export function unsupported(path: readonly string[], message: string, cause?: unknown): CrudError {
  if (path.length === 0) return new CrudError("UNSUPPORTED", message, { rule: "REPR_NATIVE_STORAGE", cause });
  const field = fieldText(path);
  return new CrudError("UNSUPPORTED", `${field}: ${message}`, { rule: "REPR_NATIVE_STORAGE", data: { field }, cause });
}

/** S106 (D285): a Resource Notion refuses for what it holds (a required property missing), INVALID_INPUT naming the Field. */
export function invalidInput(path: readonly string[], message: string, id?: ResourceId): CrudError {
  const field = fieldText(path);
  return new CrudError("INVALID_INPUT", `${field}: ${message}`, { rule: "REPR_NATIVE_STORAGE", data: { field, ...(id === undefined ? {} : { id }) } });
}

/** RES_CONFLICT, the Resource ID already exists (as `@crud-api/memory`). */
export function conflict(id: ResourceId, cause?: unknown): CrudError {
  return new CrudError("CONFLICT", `a Resource with the ID ${id} already exists`, { rule: "RES_CONFLICT", data: { id }, cause });
}

/** RES_MATCHING_REQUIRED (as `@crud-api/memory`). */
export function notFound(id: ResourceId): CrudError {
  return new CrudError("NOT_FOUND", `the Resource ${id} does not exist`, { target: "resource", rule: "RES_MATCHING_REQUIRED" });
}

/** D281: the data source changed (a property retyped, renamed or removed) since `prepare` read its catalog: nothing was written. */
export function catalogChanged(slug: string, cause?: unknown): Error {
  return new Error(`notion provider: the data source of ${slug} changed since the request was prepared (D281); nothing was written`, { cause });
}

/** A stored value this provider cannot read exactly (formatted text, a range, an unsupported property type), naming the Resource. */
export function unreadable(id: ResourceId | undefined, path: readonly string[], message: string): CrudError {
  const field = fieldText(path);
  const who = id === undefined ? "a page" : `the Resource ${id}`;
  return new CrudError("UNSUPPORTED", `${who}: ${field}: ${message}`, { rule: "REPR_NATIVE_STORAGE", data: { field, ...(id === undefined ? {} : { id }) } });
}

/**
 * D281: an error of a write of `id` (a page create or update) as the contract's: a `validation_error` about a
 * property's type or existence means the catalog changed since `prepare` (every value was checked against it, so
 * Notion refusing a type is a change of the data source), a plain Error (INTERNAL); `object_not_found` is NOT_FOUND;
 * anything else is returned as it is (INTERNAL).
 */
export function writeError(error: unknown, slug: string, id: ResourceId | undefined): unknown {
  if (!(error instanceof NotionError)) return error;
  if (error.status === 404) return id === undefined ? error : notFound(id);
  if (error.status === 400 && error.code === "validation_error") return catalogChanged(slug, error);
  return error;
}
