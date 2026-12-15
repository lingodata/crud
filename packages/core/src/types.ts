// Data model shared by the core, the providers and the adapters (Base sections 2.4, 2.5, 3.1).

/** A Resource as host values of the ECSON model (`Date`, `bigint`, ...), never ECSON text (REPR_NATIVE_STORAGE). */
export type Resource = Record<string, unknown>;

/** A field path: segments without quotes, in the UnQuery syntax (PATH_DOT_NOTATION), never with indexes (FIELD_LIST_NO_INDEX). */
export type Path = readonly string[];

/**
 * A field path of the Sorting Parameter: names, and numbers for the array indexes that only this field list may have
 * (UnQuery PATH_INDEX, FIELD_LIST_NO_INDEX, SORTING_ARRAY_PATH): `items[0].price` is `["items", 0, "price"]`. Every
 * `Path` is a `SortPath`.
 */
export type SortPath = readonly (string | number)[];

/** A Resource ID in its text form: a non-empty string (ID_STRING, preferably a Slug) or a composite key in its urlencoded form (ID_COMP_KEY_URLENCODED). */
export type ResourceId = string;

/** Where a Collection keeps its Resource ID: the `_id` Field (ID_KEY) or an ordered list of field paths (ID_COMP_KEY). */
export type KeySpec = { readonly kind: "id" } | { readonly kind: "composite"; readonly paths: readonly Path[] };

/** Resource ID types a Collection accepts from Clients (SUB_WITH_IDS, ID_UUID, ID_UUID_BASE64URL, ID_SLUG); `string` is any valid ID (ID_STRING, D113). */
export type IdKind = "uuid-hex" | "uuid-base64url" | "slug" | "string";

/** Resource Representations of the Output (REPR_ECSON, REPR_PLAIN_JSON). */
export type Representation = "ecson" | "json";

/**
 * The Base operations (section 2.4), and `listByView`, an operation of the `list` verb the Views extension declares
 * (`Extension.operations`, D155); `OPERATIONS` lists only the Base ones.
 */
export type OperationName =
  | "get"
  | "list"
  | "create"
  | "clone"
  | "patchById"
  | "patchByQuery"
  | "replaceById"
  | "replaceByQuery"
  | "deleteById"
  | "deleteByQuery"
  | "listByView";

export const OPERATIONS: readonly OperationName[] = Object.freeze([
  "get",
  "list",
  "create",
  "clone",
  "patchById",
  "patchByQuery",
  "replaceById",
  "replaceByQuery",
  "deleteById",
  "deleteByQuery",
]);

/** The default key: the `_id` Field. */
export const ID_KEY: KeySpec = Object.freeze({ kind: "id" });

/** One key of a Sorting Parameter (SORTING_FIELD_LIST), possibly with indexes (SORTING_ARRAY_PATH). */
export interface SortKey {
  readonly path: SortPath;
  readonly direction: "asc" | "desc";
  /**
   * The resolved collation of the key's Field (Schema `SCHEMA_COLLATION_RESOLVE`, UnQuery section 1.3.2), when it is
   * not `exact`: the strings of this key are ordered as it defines (D270). Absent: `exact`, code point order.
   */
  readonly collation?: string;
}

/**
 * A normalized Projection Parameter (section 3.3.2): `include` null means every Field; the Resource ID rule
 * (PROJECTION_ID, ID_COMP_KEY_FIELDS) is already applied, so providers and `applyProjection` need no key.
 */
export interface Projection {
  readonly include: readonly Path[] | null;
  readonly exclude: readonly Path[];
}

/** The page a provider is asked for: offset (PAGINATION_OFFSET, `page` converted, PAGINATION_PAGE) or cursor (PAGINATION_CURSOR). */
export type Page =
  | { readonly kind: "offset"; readonly offset: number; readonly limit: number | null }
  | { readonly kind: "cursor"; readonly cursor: string | null; readonly limit: number | null };
