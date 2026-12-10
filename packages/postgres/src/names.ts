// D237, D241: Collection names and table names. A Collection is the table of the configured schema named as its
// Slug; system Collections (`@schema`, `<slug>/@views`, `@operations`) are tables of the same name (D241), so every
// name is checked against PostgreSQL's 63-byte identifiers, which it would otherwise truncate silently.

import { checkIdentifier } from "./values.ts";

/** Design 6.10: system Collections are `@name` or `<slug>/@name` (Slugs never contain `@`, COLLECTION_SLUG); as `@crud-api/memory`. */
export const isSystemCollection = (slug: string): boolean => slug.startsWith("@") || slug.includes("/@");

/** D237: a table `listCollections` lists: any table of the schema whose name is not a system Collection's. */
export const isDataTableName = (name: string): boolean => !name.includes("@");

/** D237: a table name PostgreSQL keeps as it is (UNSUPPORTED above 63 bytes, rule REPR_NATIVE_STORAGE). */
export function checkTableName(slug: string): void {
  checkIdentifier(slug, [], `the Collection name ${JSON.stringify(slug)}`);
}
