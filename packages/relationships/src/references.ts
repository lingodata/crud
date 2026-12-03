// What the hooks share about `$rel` values (ECSON section 4.2, Relationships section 1): the collection objects of a
// reference, the walk over the Fields of a Resource, and the text of a field path.
import { formatFieldPath, isPlainObject } from "@crud-api/core";
import { Rel } from "@ecson/core";

/** A collection object of a reference (REL_INTERNAL): `collection` with `id` or `ids`, maybe `data`. */
export interface CollectionObject {
  readonly collection: string;
  readonly id?: unknown;
  readonly ids?: readonly unknown[];
  readonly data?: unknown;
}

/** A Field path walked so far: names only, since arrays apply the rest of a path to each element (D132). */
export type FieldPath = readonly string[];

/** A collection object: a plain object with `collection` (the `Rel` constructor already checked the rest). */
export const isCollectionObject = (value: unknown): value is CollectionObject => isPlainObject(value) && Object.hasOwn(value, "collection");

/** The collection objects of a reference: its value (collection form) or the collection items of its array form. */
export function collectionObjects(rel: Rel): CollectionObject[] {
  if (rel.kind === "collection") return [rel.value as CollectionObject];
  if (rel.kind === "array") return (rel.value as readonly unknown[]).filter(isCollectionObject);
  return [];
}

/** An external reference (REL_EXTERNAL): a URI, a Link header, a link object, or an array with any of them. */
export function hasExternal(rel: Rel): boolean {
  if (rel.kind === "uri" || rel.kind === "linkHeader" || rel.kind === "link") return true;
  return rel.kind === "array" && (rel.value as readonly unknown[]).some((item) => !isCollectionObject(item));
}

/** Whether any collection object of the reference carries `data` (REF_COLLECTION_DATA). */
export const hasData = (rel: Rel): boolean => collectionObjects(rel).some((item) => Object.hasOwn(item, "data"));

/** The Resource IDs a collection object refers to, in order: `[id]` or `ids`. */
export const idsOf = (item: CollectionObject): readonly unknown[] => (Object.hasOwn(item, "ids") ? (item.ids ?? []) : [item.id]);

/** The text of a field path for Warnings and errors (FIELD_LIST_TEXT); `""` for the Resource itself. */
export const fieldText = (path: FieldPath): string => (path.length === 0 ? "" : formatFieldPath(path));

/**
 * Calls `visit` for every `Rel` in a value, with the field path that reaches it: plain objects go one segment down,
 * arrays keep the path. A `Rel` is not walked into (its `data` is not part of the Resource's own Fields).
 */
export function forEachRel(value: unknown, visit: (rel: Rel, path: FieldPath) => void, path: FieldPath = []): void {
  if (value instanceof Rel) visit(value, path);
  else if (Array.isArray(value)) for (const item of value) forEachRel(item, visit, path);
  else if (isPlainObject(value)) for (const key of Object.keys(value)) forEachRel(value[key], visit, [...path, key]);
}

/** Sets an own enumerable member, also one named `__proto__`. */
export function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * A copy of a value with `f` applied to every `Rel` (plain objects and arrays copied only where something changed), so
 * the Resource given is never changed.
 */
export function mapRels<T>(value: T, f: (rel: Rel) => Rel): T {
  if (value instanceof Rel) return f(value) as T;
  if (Array.isArray(value)) {
    const items = value.map((item) => mapRels(item, f));
    return (items.some((item, i) => item !== value[i]) ? items : value) as T;
  }
  if (isPlainObject(value)) {
    let copy: Record<string, unknown> | undefined;
    for (const key of Object.keys(value)) {
      const next = mapRels(value[key], f);
      if (next === value[key]) continue;
      if (copy === undefined) {
        copy = {};
        for (const k of Object.keys(value)) define(copy, k, value[k]);
      }
      define(copy, key, next);
    }
    return (copy ?? value) as T;
  }
  return value;
}

