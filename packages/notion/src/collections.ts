// D281: Collections are the databases under the provider's parent page (one data source each, named by the database
// title), or the ones the `collections` option maps. `collection` loads a data source's catalog into the cache
// `prepare` reads; `createCollection` (explicit, and implicit creation) creates a database with the title `_id`
// (reserved, left empty: D298), the `ID` column (D284) and, with `metadataColumns`, the Metadata columns (D288, D296:
// a database the provider creates gets what its features need); `dropEmptyCollection` trashes a database the provider
// created when it holds no page.

import type { CollectionInfo } from "@crud-api/core";
import { catalogOf, loadCatalog, titleOf, type Catalog, type DataSourceObject } from "./catalog.ts";
import { NotionClient } from "./client.ts";
import { ID_KEY } from "./ids.ts";
import { checkCollectionName, isDataSourceName } from "./names.ts";
import { columnsOf, propertyConfig, resolveDataSource, type Feature } from "./setup.ts";
import { SYSTEM_PROPERTIES } from "./system.ts";
import { textObject } from "./text.ts";

/** D298: the title property of a database the provider creates: reserved (never a Field), left empty. */
export const TITLE_COLUMN = "_id";

/** The features a database the provider creates gets its columns for (D281). */
export function createdFeatures(metadataColumns: boolean): Feature[] {
  return metadataColumns ? ["id", "metadata", "metadataStatus", "metadataProvenance"] : ["id"];
}

/** The `initial_data_source.properties` of a database the provider creates. */
export function createdProperties(metadataColumns: boolean): Record<string, unknown> {
  const properties: Record<string, unknown> = { [TITLE_COLUMN]: { type: "title", title: {} } };
  for (const column of columnsOf(createdFeatures(metadataColumns))) properties[column.name] = propertyConfig(column);
  return properties;
}

/** Where a Collection lives in Notion. */
export interface Location {
  readonly databaseId: string;
  readonly dataSourceId: string;
}

export interface CollectionsDeps {
  readonly client: NotionClient;
  /** The parent page of the Collections (option `parent`), if any. */
  readonly parent: string | undefined;
  /** The `collections` option: Slug to database or data source ID. */
  readonly mapped: ReadonlyMap<string, string>;
  /** D281: the catalog snapshot of each Collection, read by `prepare`. */
  readonly catalogs: Map<string, Catalog>;
  /** The locations found so far (by Slug), refreshed when a Slug misses. */
  readonly locations: Map<string, Location>;
  readonly metadataColumns: boolean;
}

/** A child database block of a page, the members discovery reads. */
interface ChildBlock {
  readonly id: string;
  readonly type: string;
  readonly child_database?: { readonly title?: string };
  readonly in_trash?: boolean;
}

/** D281: the databases under `parent`, by title (the first title wins; a second database of one title makes `collection` fail as ambiguous). */
async function discover(deps: CollectionsDeps, signal?: AbortSignal): Promise<Map<string, { databaseId: string; count: number }>> {
  const found = new Map<string, { databaseId: string; count: number }>();
  if (deps.parent === undefined) return found;
  for await (const block of deps.client.listing<ChildBlock>("GET", `/blocks/${deps.parent}/children?page_size=100`, undefined, undefined, signal)) {
    if (block.type !== "child_database" || block.in_trash === true) continue;
    const title = block.child_database?.title ?? "";
    const entry = found.get(title);
    if (entry === undefined) found.set(title, { databaseId: block.id, count: 1 });
    else entry.count++;
  }
  return found;
}

/** The location of the Collection `slug`: mapped by the host, or the database of that title under `parent`; null when there is none. */
export async function locate(deps: CollectionsDeps, slug: string, signal?: AbortSignal): Promise<Location | null> {
  const mapped = deps.mapped.get(slug);
  if (mapped !== undefined) {
    const cached = deps.locations.get(slug);
    if (cached !== undefined) return cached;
    try {
      const { databaseId, object } = await resolveDataSource(deps.client, mapped, signal);
      const location = { databaseId, dataSourceId: object.id };
      deps.locations.set(slug, location);
      return location;
    } catch (error) {
      if ((error as { status?: unknown }).status === 404) return null;
      throw error;
    }
  }
  const cached = deps.locations.get(slug);
  if (cached !== undefined) return cached;
  const found = await discover(deps, signal);
  const entry = found.get(slug);
  if (entry === undefined) return null;
  if (entry.count > 1) throw new Error(`notion provider: ${entry.count} databases titled ${JSON.stringify(slug)} exist under the parent page; a Collection name must be unique (D281)`);
  const database = await deps.client.request<{ data_sources?: { id: string }[] }>("GET", `/databases/${entry.databaseId}`, undefined, signal);
  const dataSourceId = database.data_sources?.[0]?.id;
  if (dataSourceId === undefined) throw new Error(`notion provider: the database ${entry.databaseId} (${slug}) has no data source`);
  const location = { databaseId: entry.databaseId, dataSourceId };
  deps.locations.set(slug, location);
  return location;
}

/** The CollectionInfo of a Collection: keyed by Notion's ID (D284), writes on several Resources never atomic (D286). */
export function infoOf(slug: string): CollectionInfo {
  return Object.freeze({ slug, key: ID_KEY, atomic: false });
}

/** The Collection `slug`, its catalog loaded into the cache, or null when there is no such database (COLLECTION_NOT_FOUND). */
export async function collectionOf(deps: CollectionsDeps, slug: string, signal?: AbortSignal): Promise<CollectionInfo | null> {
  const location = await locate(deps, slug, signal);
  const catalog = location === null ? null : await loadCatalog(deps.client, slug, location.dataSourceId, false, signal);
  if (catalog === null) {
    deps.catalogs.delete(slug);
    deps.locations.delete(slug);
    return null;
  }
  deps.catalogs.set(slug, catalog);
  return infoOf(slug);
}

/** D281: the data Collections under the parent page (titles without `@`), sorted by code point, plus the mapped ones. */
export async function listCollections(deps: CollectionsDeps, signal?: AbortSignal): Promise<string[]> {
  const names = new Set<string>(deps.mapped.keys());
  for (const title of (await discover(deps, signal)).keys()) names.add(title);
  return [...names].filter(isDataSourceName).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * D281: creates the database of `slug` under the parent page (title `_id`, the ID column and the Metadata columns),
 * and loads its catalog. Idempotent: an existing database of that title is returned as it is. `system` marks a
 * system Collection's database (D289), which gets the same columns.
 */
export async function createCollection(deps: CollectionsDeps, slug: string, system = false, signal?: AbortSignal): Promise<CollectionInfo> {
  checkCollectionName(slug);
  const existing = await locate(deps, slug, signal);
  if (existing !== null) {
    const catalog = await loadCatalog(deps.client, slug, existing.dataSourceId, system, signal);
    if (catalog !== null) {
      deps.catalogs.set(slug, catalog);
      return infoOf(slug);
    }
  }
  if (deps.parent === undefined) throw new Error(`notion provider: cannot create the Collection ${JSON.stringify(slug)}: no parent page is configured (the parent option)`);
  const database = await deps.client.request<{ id: string; data_sources?: { id: string }[] }>(
    "POST",
    "/databases",
    { parent: { type: "page_id", page_id: deps.parent }, title: [textObject(slug)], initial_data_source: { properties: system ? SYSTEM_PROPERTIES : createdProperties(deps.metadataColumns) } },
    signal,
  );
  const dataSourceId = database.data_sources?.[0]?.id;
  if (dataSourceId === undefined) throw new Error(`notion provider: the database created for ${slug} has no data source`);
  deps.locations.set(slug, { databaseId: database.id, dataSourceId });
  const object = await deps.client.request<DataSourceObject>("GET", `/data_sources/${dataSourceId}`, undefined, signal);
  deps.catalogs.set(slug, catalogOf(slug, object, system));
  return infoOf(slug);
}

/** Whether a catalog has exactly the shape `createCollection` makes (D281, D298): only such a database is ever trashed. */
export function hasCreatedShape(catalog: Catalog, metadataColumns: boolean): boolean {
  const expected = new Map(Object.entries(createdProperties(metadataColumns)).map(([name, config]) => [name, (config as { type: string }).type]));
  return catalog.properties.length === expected.size && catalog.properties.every((property) => expected.get(property.name) === property.type);
}

/**
 * D281, D51: trashes the database of `slug` when it holds no page and has the shape the provider creates (a
 * database with other columns is the user's). A page created between the check and the trash goes to the trash with
 * it: documented as a limit of a source without locks.
 */
export async function dropEmptyCollection(deps: CollectionsDeps, slug: string, signal?: AbortSignal): Promise<boolean> {
  const location = await locate(deps, slug, signal);
  if (location === null) return false;
  const catalog = await loadCatalog(deps.client, slug, location.dataSourceId, false, signal);
  if (catalog === null || !hasCreatedShape(catalog, deps.metadataColumns)) return false;
  const first = await deps.client.request<{ results: unknown[] }>("POST", `/data_sources/${location.dataSourceId}/query`, { page_size: 1 }, signal);
  if (first.results.length > 0) return false;
  await deps.client.request("DELETE", `/blocks/${location.databaseId}`, undefined, signal);
  deps.catalogs.delete(slug);
  deps.locations.delete(slug);
  return true;
}

/** The title of a data source object, for messages. */
export { titleOf };
