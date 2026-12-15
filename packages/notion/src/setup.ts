// D296 (ruling 3 of 2026-12-14; guide section 4.16): setting up an existing database for the features the provider
// offers, never silently. `missingColumns` (pure) says what a catalog lacks; `setupNotionCollection` adds exactly the
// missing columns with one `PATCH /v1/data_sources/{id}`, idempotently, and reports what it added and what it found
// with the right name and a wrong type (never changed); the CLI `crud-api-notion setup` and the provider's `autoSetup`
// option call it; databases the provider creates get the columns of their features at creation.

import type { NotionClient } from "./client.ts";
import { catalogOf, type Catalog, type DataSourceObject, META_MEMBER_TYPES } from "./catalog.ts";

/** The features a database may need columns for. */
export type Feature = "id" | "metadata" | "metadataStatus" | "metadataProvenance";

export const FEATURES: readonly Feature[] = Object.freeze(["id", "metadata", "metadataStatus", "metadataProvenance"]);

/** A column (property) a feature needs: its name, as the provider creates it, and its property type. */
export interface Column {
  readonly name: string;
  readonly type: string;
  readonly feature: Feature;
}

/** D284: the ID column the provider creates. */
export const ID_COLUMN: Column = Object.freeze({ name: "ID", type: "unique_id", feature: "id" });

/** D288: the columns Metadata needs (native times and users first, found by type whatever their name). */
export const METADATA_COLUMNS: readonly Column[] = Object.freeze([
  { name: "Created time", type: "created_time", feature: "metadata" },
  { name: "Created by", type: "created_by", feature: "metadata" },
  { name: "Last edited time", type: "last_edited_time", feature: "metadata" },
  { name: "Last edited by", type: "last_edited_by", feature: "metadata" },
  { name: "_meta.version", type: META_MEMBER_TYPES.version as string, feature: "metadata" },
  { name: "_meta.hash", type: META_MEMBER_TYPES.hash as string, feature: "metadata" },
  { name: "_meta.events", type: META_MEMBER_TYPES.events as string, feature: "metadata" },
  { name: "_meta.status", type: META_MEMBER_TYPES.status as string, feature: "metadataStatus" },
  { name: "_meta.ancestor", type: META_MEMBER_TYPES.ancestor as string, feature: "metadataProvenance" },
  { name: "_meta.origin", type: META_MEMBER_TYPES.origin as string, feature: "metadataProvenance" },
]);

/** The columns of the features asked. */
export function columnsOf(features: readonly Feature[]): Column[] {
  const columns: Column[] = [];
  if (features.includes("id")) columns.push(ID_COLUMN);
  for (const column of METADATA_COLUMNS) if (features.includes(column.feature)) columns.push(column);
  return columns;
}

/** Whether `catalog` has what `column` provides: a native type is matched by type, a `_meta.*` or ID column by its role. */
function has(catalog: Catalog, column: Column): boolean {
  if (column.feature === "id") return catalog.uniqueId !== undefined;
  if (column.name.startsWith("_meta.")) return catalog.meta.has(column.name.slice("_meta.".length));
  return catalog.properties.some((property) => property.type === column.type);
}

/** D296 (pure): the columns of `features` that `catalog` lacks. */
export function missingColumns(catalog: Catalog, features: readonly Feature[]): Column[] {
  return columnsOf(features).filter((column) => !has(catalog, column));
}

/** The columns a name is taken for by a property of another type (a conflict `setupNotionCollection` reports, never changes). */
export function conflictingColumns(catalog: Catalog, features: readonly Feature[]): { readonly column: Column; readonly type: string }[] {
  return missingColumns(catalog, features).flatMap((column) => {
    const taken = catalog.byName.get(column.name);
    return taken === undefined || taken.type === column.type ? [] : [{ column, type: taken.type }];
  });
}

/** The setup command of a Collection, quoted in the errors that name missing columns. */
export function setupHint(catalog: Pick<Catalog, "databaseId" | "dataSourceId">, features: readonly Feature[]): string {
  const flags = [...new Set(features.map((feature) => (feature === "id" ? "--id" : feature === "metadata" ? "--metadata" : feature === "metadataStatus" ? "--status" : "--provenance")))];
  return `run "crud-api-notion setup ${catalog.databaseId === "" ? catalog.dataSourceId : catalog.databaseId} ${flags.join(" ")}" (or the autoSetup option; see the README)`;
}

/** The property configuration of `column` for a data source update or creation. */
export function propertyConfig(column: Column): Record<string, unknown> {
  if (column.type === "unique_id") return { type: "unique_id", unique_id: {} };
  if (column.type === "number") return { type: "number", number: { format: "number" } };
  return { type: column.type, [column.type]: {} };
}

export interface SetupResult {
  readonly databaseId: string;
  readonly dataSourceId: string;
  /** The columns added (none when nothing was missing). */
  readonly added: readonly Column[];
  /** The columns found with the right name and another type: reported, never changed. */
  readonly conflicts: readonly { readonly column: Column; readonly type: string }[];
  /** Dry run: the columns that would be added. */
  readonly missing: readonly Column[];
}

/** The data source of a database ID or data source ID (the first data source of a database). */
export async function resolveDataSource(client: NotionClient, databaseOrDataSourceId: string, signal?: AbortSignal): Promise<{ databaseId: string; object: DataSourceObject }> {
  const id = databaseOrDataSourceId.trim().replace(/^https:\/\/www\.notion\.so\/(?:[^/]+\/)?(?:[^/]*-)?/, "").replace(/[?#].*$/, "");
  try {
    const object = await client.request<DataSourceObject>("GET", `/data_sources/${id}`, undefined, signal);
    return { databaseId: object.parent?.database_id ?? "", object };
  } catch (error) {
    if ((error as { status?: unknown }).status !== 404) throw error;
  }
  const database = await client.request<{ id: string; data_sources?: { id: string }[] }>("GET", `/databases/${id}`, undefined, signal);
  const first = database.data_sources?.[0];
  if (first === undefined) throw new Error(`notion provider: the database ${id} has no data source`);
  const object = await client.request<DataSourceObject>("GET", `/data_sources/${first.id}`, undefined, signal);
  return { databaseId: database.id, object };
}

/**
 * D296: adds to the database (or data source) the columns `features` need and it lacks, in one update; idempotent
 * (nothing missing, nothing sent). A column whose name is taken by a property of another type is reported in
 * `conflicts` and left alone (the setup never changes a user's property). With `dryRun`, reports without changing.
 */
export async function setupNotionCollection(client: NotionClient, databaseOrDataSourceId: string, options: { readonly features: readonly Feature[]; readonly dryRun?: boolean; readonly signal?: AbortSignal }): Promise<SetupResult> {
  const { databaseId, object } = await resolveDataSource(client, databaseOrDataSourceId, options.signal);
  const catalog = catalogOf(object.id, object);
  const conflicts = conflictingColumns(catalog, options.features);
  const missing = missingColumns(catalog, options.features).filter((column) => !conflicts.some((conflict) => conflict.column === column));
  if (options.dryRun === true || missing.length === 0) return { databaseId, dataSourceId: object.id, added: [], conflicts, missing };
  const properties: Record<string, unknown> = {};
  for (const column of missing) properties[column.name] = propertyConfig(column);
  await client.request("PATCH", `/data_sources/${object.id}`, { properties }, options.signal);
  return { databaseId, dataSourceId: object.id, added: missing, conflicts, missing };
}
