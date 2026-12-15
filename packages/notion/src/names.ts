// D281, D289: Collection names. A Collection is the data source named as its Slug; system Collections (`@schema`,
// `<slug>/@views`, `@operations`) are databases of the same name under the provider's parent page (P10: Notion accepts
// such titles). Notion keeps any non-empty title of at most 2000 characters.

/** Design 6.10: system Collections are `@name` or `<slug>/@name` (Slugs never contain `@`, COLLECTION_SLUG); as `@crud-api/memory`. */
export const isSystemCollection = (slug: string): boolean => slug.startsWith("@") || slug.includes("/@");

/** D281: a data source `listCollections` lists: any data source under the parent page whose name is not a system Collection's. */
export const isDataSourceName = (name: string): boolean => !name.includes("@");

/** The members of `_meta` live in properties named `_meta.<member>` (D288). */
export const META_PREFIX = "_meta.";

/** D284, D288: a property name a Field can never have: the Resource ID and the Metadata member are never properties of their own. */
export const isReservedPropertyName = (name: string): boolean => name === "_id" || name === "_meta";

/** A Collection name Notion keeps as a database title (one text object of at most 2000 characters). */
export function checkCollectionName(slug: string): void {
  if (slug === "" || slug.length > 2000) throw new RangeError(`the Collection name ${JSON.stringify(slug.slice(0, 40))} must be 1 to 2000 characters`);
}
