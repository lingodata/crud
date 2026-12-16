// D306 (Relationships, REL_INTERNAL): a relation property whose related data source is a Collection of the provider is
// a Field holding a `$rel` reference to that Collection: `{ "$rel": { "collection", "id" } }` (`null` when empty, as
// an empty select reads, D285) when Notion limits it to one page, `{ "$rel": { "collection", "ids" } }` otherwise. Notion stores page IDs, the
// Resource IDs are the provider's (D284), so the IDs are translated in `execute`, never in memory of the query: a
// write looks the referenced Resources up (a page ID fetched, `unique_id` numbers queried 100 at a time) and a read
// turns page IDs into Resource IDs (a target keyed by page IDs needs no request; one keyed by `unique_id` reads each
// referenced page once per operation). Notion keeps only references to existing pages, so a reference to a Resource
// that does not exist fails INVALID_INPUT, as REL_VALIDATE (a declared deviation: without `validate` the spec accepts
// it). `prepare` checks the shape, statically: another Collection, a URI or link, a list of references, the wrong
// cardinality, a repeated ID or an ID no Resource of the target can have fail there.

import { CrudError, type Resource, type ResourceId } from "@crud-api/core";
import { Rel, type Codec } from "@ecson/core";
import { fieldProperties, type Catalog, type Property, type RelationTarget } from "./catalog.ts";
import { filterPropertiesQuery, type NotionClient } from "./client.ts";
import { fieldText, unreadable, unsupported } from "./errors.ts";
import { canonicalPageId } from "./ids.ts";

/** Notion's limits: 100 related pages in one write, 25 in a page object before `has_more`. */
const WRITE_LIMIT = 100;

/** Per operation: the page of each referenced Resource and the Resource ID of each referenced page, by target Collection. */
export interface RelationCache {
  readonly pages: Map<string, string>;
  readonly ids: Map<string, string>;
}

export const relationCache = (): RelationCache => ({ pages: new Map(), ids: new Map() });

const cacheKey = (collection: string, id: string): string => `${collection}\u0000${id}`;

/** What the translation needs. */
export interface RelationDeps {
  readonly client: NotionClient;
  readonly codec: Codec;
  readonly signal?: AbortSignal;
  readonly relations?: RelationCache;
}

/** The relation Fields of a catalog (their targets resolved). */
export const relationFields = (catalog: Catalog): Property[] => fieldProperties(catalog).filter((property) => property.type === "relation");

const targetOf = (property: Property): RelationTarget => property.relation?.target as RelationTarget;

/** D284: whether `id` can be a Resource ID of `target` (a `unique_id` number with its prefix, or a page ID). */
function parseTargetId(id: string, target: RelationTarget): { readonly number: number } | { readonly pageId: string } | undefined {
  if (target.uniqueId === null) {
    const pageId = canonicalPageId(id);
    return pageId === undefined || pageId !== id ? undefined : { pageId };
  }
  const prefix = target.uniqueId.prefix;
  const text = prefix === null ? id : id.startsWith(`${prefix}-`) ? id.slice(prefix.length + 1) : undefined;
  if (text === undefined || !/^(0|[1-9][0-9]*)$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isSafeInteger(number) ? { number } : undefined;
}

/** REL_VALIDATE: a reference to a Resource the target does not hold (Notion keeps only references to existing pages). */
function missing(path: readonly string[], collection: string, id: string): CrudError {
  const field = fieldText(path);
  return new CrudError("INVALID_INPUT", `${field}: the reference names the Resource ${JSON.stringify(id)} of ${collection}, which does not exist; a Notion relation holds existing pages only (D306)`, {
    rule: "REL_VALIDATE",
    data: { field },
  });
}

/** D306: the payload of a `$rel` value for the relation `property`, its IDs still Resource IDs (`resolvePayload` translates them). Pure. */
export function encodeRelation(value: unknown, property: Property, path: readonly string[]): Record<string, unknown> {
  const target = targetOf(property);
  const single = property.relation?.single === true;
  const shape = single ? `{ "$rel": { "collection": ${JSON.stringify(target.collection)}, "id": ... } } or null` : `{ "$rel": { "collection": ${JSON.stringify(target.collection)}, "ids": [...] } }`;
  const refuse = (why: string): never => {
    throw unsupported(path, `${why}: the relation property ${JSON.stringify(property.name)} holds ${shape} (D306)`);
  };
  // An empty relation limited to one page reads as null, as an empty select does (D285); ESType keeps a plain null as it is (CONVERT_NULL).
  if (value === null) return single ? { relation: [] } : refuse("null reads back as an empty list of references");
  if (!(value instanceof Rel)) return refuse("a value other than a $rel reference");
  if (value.kind === "empty") return refuse(`an empty $rel reads back as ${single ? "null" : "an empty list of references"}`);
  if (value.kind !== "collection") return refuse(`a ${value.kind} reference has no stored form`);
  const reference = value.value as { collection: string; id?: unknown; ids?: unknown };
  if (reference.collection !== target.collection) return refuse(`a reference to ${JSON.stringify(reference.collection)}`);
  let ids: unknown[];
  if (Object.hasOwn(reference, "id")) {
    if (!single) return refuse("one reference by id reads back as a list (ids)");
    ids = [reference.id];
  } else {
    if (single) return refuse("a list of references (ids) in a relation limited to one page");
    ids = [...(reference.ids as unknown[])];
  }
  if (ids.length > WRITE_LIMIT) return refuse(`${ids.length} references (Notion takes at most ${WRITE_LIMIT})`);
  for (const id of ids) {
    if (typeof id !== "string") return refuse("a Resource ID that is not a string");
    if (parseTargetId(id, target) === undefined) throw missing(path, target.collection, id);
  }
  if (new Set(ids).size !== ids.length) return refuse("a repeated reference (Notion keeps each page once)");
  return { relation: ids.map((id) => ({ id })) };
}

/** D306: the value a relation reads as when empty: null for one page (D285), else an empty list of references. */
export function emptyRelation(property: Property): Rel | null {
  return property.relation?.single === true ? null : new Rel({ collection: targetOf(property).collection, ids: [] });
}

/** The pages of the Resources `ids` of `target`, by Resource ID: page IDs fetched and checked, `unique_id` numbers queried. */
async function pagesOf(target: RelationTarget, dataSourceId: string, ids: readonly string[], deps: RelationDeps, cache: RelationCache): Promise<void> {
  const wanted = ids.filter((id) => !cache.pages.has(cacheKey(target.collection, id)));
  if (wanted.length === 0) return;
  const remember = (id: string, page: string): void => {
    cache.pages.set(cacheKey(target.collection, id), page);
    cache.ids.set(cacheKey(target.collection, page), id);
  };
  if (target.uniqueId === null) {
    for (const id of wanted) {
      let page: { id: string; in_trash?: boolean; parent?: { data_source_id?: string } };
      try {
        page = await deps.client.request("GET", `/pages/${id}`, undefined, deps.signal);
      } catch (error) {
        if ((error as { status?: unknown }).status === 404) continue;
        throw error;
      }
      if (page.in_trash !== true && canonicalPageId(page.parent?.data_source_id ?? "") === canonicalPageId(dataSourceId)) remember(id, page.id.toLowerCase());
    }
    return;
  }
  const property = target.uniqueId.id;
  const numbers = new Map<number, string>();
  for (const id of wanted) numbers.set((parseTargetId(id, target) as { number: number }).number, id);
  const all = [...numbers.keys()];
  for (let at = 0; at < all.length; at += WRITE_LIMIT) {
    const conditions = all.slice(at, at + WRITE_LIMIT).map((number) => ({ property, unique_id: { equals: number } }));
    const filter = conditions.length === 1 ? conditions[0] : { or: conditions };
    const pages = deps.client.listing<{ id: string; properties?: Record<string, { id?: string; unique_id?: { number?: number } }> }>(
      "POST",
      `/data_sources/${dataSourceId}/query${filterPropertiesQuery([property])}`,
      { filter, page_size: 100 },
      undefined,
      deps.signal,
    );
    for await (const page of pages) {
      const number = Object.values(page.properties ?? {}).find((value) => value.id === property)?.unique_id?.number;
      const id = typeof number === "number" ? numbers.get(number) : undefined;
      if (id !== undefined) remember(id, page.id.toLowerCase());
    }
  }
}

/**
 * D306: `properties` (a page write's) with the Resource IDs of every relation translated into page IDs, or
 * INVALID_INPUT (REL_VALIDATE) naming the first reference to a Resource that does not exist. Read-only on Notion.
 */
export async function resolvePayload(properties: Record<string, unknown>, catalog: Catalog, deps: RelationDeps): Promise<Record<string, unknown>> {
  const fields = relationFields(catalog).filter((property) => Object.hasOwn(properties, property.id));
  if (fields.length === 0) return properties;
  const cache = deps.relations ?? relationCache();
  const resolved = { ...properties };
  for (const property of fields) {
    const target = targetOf(property);
    const ids = ((properties[property.id] as { relation: { id: string }[] }).relation ?? []).map((item) => item.id);
    await pagesOf(target, (property.relation as { dataSourceId: string }).dataSourceId, ids, deps, cache);
    resolved[property.id] = {
      relation: ids.map((id) => {
        const page = cache.pages.get(cacheKey(target.collection, id));
        if (page === undefined) throw missing([property.name], target.collection, id);
        return { id: page };
      }),
    };
  }
  return resolved;
}

/** A page's property value, the members a relation read uses. */
interface RelationValue {
  readonly relation?: readonly { readonly id?: string }[];
  readonly has_more?: boolean;
}

/** Every related page ID of a relation value, following `has_more` (`GET /pages/{id}/properties/{property}`). */
async function relatedPages(pageId: string, property: Property, value: RelationValue | undefined, deps: RelationDeps): Promise<string[]> {
  if (value?.has_more !== true) return (value?.relation ?? []).map((item) => String(item.id).toLowerCase());
  const pages: string[] = [];
  const items = deps.client.listing<{ relation?: { id?: string } }>("GET", `/pages/${pageId}/properties/${encodeURIComponent(property.id)}?page_size=100`, undefined, undefined, deps.signal);
  for await (const item of items) if (typeof item.relation?.id === "string") pages.push(item.relation.id.toLowerCase());
  return pages;
}

/** The Resource ID of each related page of `target`: the page ID, or its `unique_id` text (one fetch per page, once per operation). */
async function idsOfPages(target: RelationTarget, pages: readonly string[], resourceId: string, path: readonly string[], deps: RelationDeps, cache: RelationCache): Promise<string[]> {
  if (target.uniqueId === null) return [...pages];
  const property = target.uniqueId.id;
  const ids: string[] = [];
  for (const page of pages) {
    let id = cache.ids.get(cacheKey(target.collection, page));
    if (id === undefined) {
      let object: { properties?: Record<string, { id?: string; unique_id?: { prefix?: string | null; number?: number | null } }> };
      try {
        object = await deps.client.request("GET", `/pages/${page}${filterPropertiesQuery([property])}`, undefined, deps.signal);
      } catch (error) {
        if ((error as { status?: unknown }).status === 404) throw unreadable(resourceId, path, "refers to a page the integration cannot read (D306)");
        throw error;
      }
      const value = Object.values(object.properties ?? {}).find((candidate) => candidate.id === property)?.unique_id;
      if (typeof value?.number !== "number") throw unreadable(resourceId, path, "refers to a page that has no ID number yet (D306)");
      const prefix = value.prefix ?? target.uniqueId.prefix;
      id = prefix === null || prefix === "" ? String(value.number) : `${prefix}-${value.number}`;
      cache.ids.set(cacheKey(target.collection, page), id);
      cache.pages.set(cacheKey(target.collection, id), page);
    }
    ids.push(id);
  }
  return ids;
}

/**
 * D306: `resource` (decoded from `page`) with each relation Field holding Resource IDs: the related pages read in
 * full when Notion cut them off (`has_more`), translated when the target keys by `unique_id`. No request otherwise.
 */
export async function readRelations(resource: Resource, page: { readonly id: string; readonly properties?: Readonly<Record<string, unknown>> }, catalog: Catalog, deps: RelationDeps): Promise<Resource> {
  const fields = relationFields(catalog);
  if (fields.length === 0) return resource;
  const cache = deps.relations ?? relationCache();
  const values = new Map<string, RelationValue>();
  for (const value of Object.values(page.properties ?? {})) {
    const id = (value as { id?: unknown }).id;
    if (typeof id === "string") values.set(id, value as RelationValue);
  }
  const out: Record<string, unknown> = { ...resource };
  for (const property of fields) {
    const target = targetOf(property);
    const pages = await relatedPages(page.id, property, values.get(property.id), deps);
    const ids = await idsOfPages(target, pages, String(resource._id), [property.name], deps, cache);
    Object.defineProperty(out, property.name, { value: relationValue(property, ids, String(resource._id)), writable: true, enumerable: true, configurable: true });
  }
  return out as Resource;
}

/** D306: the `$rel` of the related Resource IDs `ids` (null for none in a relation limited to one page), or UNSUPPORTED naming the Resource when such a relation holds more. */
export function relationValue(property: Property, ids: readonly ResourceId[], resourceId: string): Rel | null {
  const target = targetOf(property);
  if (property.relation?.single !== true) return new Rel({ collection: target.collection, ids: [...ids] });
  if (ids.length > 1) throw unreadable(resourceId, [property.name], `relates to ${ids.length} pages in a relation limited to one (D306)`);
  return ids.length === 0 ? null : new Rel({ collection: target.collection, id: ids[0] });
}
