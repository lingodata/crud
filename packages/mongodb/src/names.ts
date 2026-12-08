// System Collections and the MongoDB collections that are Collections (D198).

/** Design 6.10: system Collections are `@name` or `<slug>/@name` (Slugs never contain `@`, COLLECTION_SLUG); as `@crud-api/memory`. */
export const isSystemCollection = (slug: string): boolean => slug.startsWith("@") || slug.includes("/@");

/** MongoDB's own collections (`system.views`, `system.js`, `system.buckets.*`, ...), never Collections. */
export const isMongoSystemName = (name: string): boolean => name.startsWith("system.");

/** D198: a MongoDB collection `listCollections` lists: neither a system Collection nor one of MongoDB's own. */
export const isDataCollectionName = (name: string): boolean => !isSystemCollection(name) && !isMongoSystemName(name);
