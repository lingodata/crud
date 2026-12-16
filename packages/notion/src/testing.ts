// The `testing` harness (options.testing: true): seeding, state snapshots and native storage inspection for the
// conformance kit (design 10.4, D244, D294), as `@crud-api/postgres`'s but over Notion databases, so every member is
// asynchronous. `provision` is test-only setup: the kit's factory gives each Collection of a case a database with the
// columns the case's Resources need (the test harness plays the role of the user's database design), and returns a
// content reason instead when no database can hold the case's Resources exactly.

import { compareResources, tagOf, type CollectionInfo, type Resource, type ResourceId, type TestHarness } from "@crud-api/core";
import { Rel, type Codec } from "@ecson/core";
import { loadCatalog, type Catalog } from "./catalog.ts";
import { createCollection, createdProperties, loadDataCatalog, locate, TITLE_COLUMN, type CollectionsDeps } from "./collections.ts";
import { fieldText } from "./errors.ts";
import { executeFind, executeFindByIds, prepareFind } from "./find.ts";
import { idOfPage } from "./ids.ts";
import { checkCollectionName, isReservedPropertyName, META_PREFIX } from "./names.ts";
import type { ProviderCapabilities } from "@crud-api/core";
import { isSystemDatabase, systemCatalog, systemKind } from "./system.ts";
import { DOCUMENT_LIMIT } from "./system.ts";
import { textObject, RICH_TEXT_LIMIT, TEXT_OBJECT_LIMIT } from "./text.ts";
import { encodePayload, executeInsert, executeReplace, locatePage, type WriteDeps } from "./write.ts";

/**
 * D294: why `provision` cannot give a Collection a database holding the case's Resources exactly (a closed list; the
 * kit's SKIP_REASONS name the same keys):
 * - `mixedTypes`: a Field whose values need two property types (a number and a string, a scalar and an array).
 * - `nestedValue`: an object, or an array holding arrays or objects: no property holds a tree (D282).
 * - `nonStringArray`: an array holding values other than strings (only multi_select holds arrays, of option names),
 *   or repeating a name (P7).
 * - `untypedValue`: a value no property type holds exactly: a `bigint`, a decimal, `NaN`, an infinity, `-0`, bytes,
 *   a `$date` with seconds, a Temporal value other than a plain date, a reference other than one to another Collection
 *   whose database exists (D306), any other ECSON tag (D282).
 * - `longText`: a string longer than the 200,000 characters a text property holds (D283).
 * - `fieldName`: a Field name no property can have here: empty, `_meta.<member>`, `_id` as a Field.
 * - `compositeKey`: a composite key; Notion keys are its own IDs (D284).
 * - `optionLimit`: more than 1000 distinct option names for one multi_select property.
 */
export type ProvisionReason = "mixedTypes" | "nestedValue" | "nonStringArray" | "untypedValue" | "longText" | "fieldName" | "compositeKey" | "optionLimit";

export const PROVISION_REASONS: Readonly<Record<ProvisionReason, string>> = Object.freeze({
  mixedTypes: "a Field holds values that need two different property types (D282, D294)",
  nestedValue: "a Field holds an object or a nested array; no Notion property holds a tree (D282)",
  nonStringArray: "a Field holds an array with values other than distinct strings; only multi_select holds arrays, of option names (D282, P7)",
  untypedValue: "a Field holds a value no Notion property holds exactly: bigint, decimal, NaN, -0, bytes, a $date with seconds, a reference or another tag (D282)",
  longText: "a Field holds a string longer than the 200,000 characters a text property holds (D283)",
  fieldName: "a Field name no Notion property can have here (empty, _meta.<member>, or _id) (D282, D288)",
  compositeKey: "the Collection has a composite key; the Resource ID of a Notion Collection is Notion's own (D284)",
  optionLimit: "a multi_select Field needs more than the 1000 options a property holds",
});

/** What `provision` returns when it cannot create the database. */
export interface ProvisionSkip {
  readonly reason: ProvisionReason;
  readonly message: string;
}

/** The harness of the Notion provider: every member returns a promise. */
export interface NotionTestHarness extends TestHarness {
  seed(collection: string, resources: readonly Resource[], info?: Partial<Omit<CollectionInfo, "slug">>): Promise<void>;
  snapshot(collection: string): Promise<Resource[] | undefined>;
  inspectNative(collection: string, id: ResourceId, path: readonly string[]): Promise<{ readonly ecsonTag: string | null; readonly nativeType: string }>;
  /**
   * D294, test-only setup: creates the database of a data Collection (title `_id`, the ID column, the Metadata
   * columns) with one property per top-level Field of `resources`, typed as D282 stores every value it holds; `null`
   * when done (nothing to do for a system Collection), else why not.
   */
  provision(collection: string, resources: readonly Resource[], info?: Partial<Omit<CollectionInfo, "slug">>): Promise<ProvisionSkip | null>;
}

/** What the harness needs from the provider. */
export interface TestingDeps {
  readonly collections: CollectionsDeps;
  readonly capabilities: ProviderCapabilities;
  readonly systemCollections: boolean;
  /** The Server's codec, from the context of the last executed primitive (as memory's). */
  readonly codec: () => Codec;
}

const skip = (reason: ProvisionReason, message: string): ProvisionSkip => Object.freeze({ reason, message: `${message}: ${PROVISION_REASONS[reason]}` });

// ---------------------------------------------------------------------------------------------------------------
// Property types for provision (D282)

/** What one stored value of a Field needs: a property type, or why none holds it. */
type Need = { readonly type: string; readonly option?: string[]; readonly target?: string } | ProvisionSkip;

function needOf(value: unknown, field: string, codec: Codec): Need | undefined {
  if (value === null || value === undefined) return undefined; // fits any property that stores null (decided with the others)
  switch (typeof value) {
    case "string":
      return value.length > RICH_TEXT_LIMIT * TEXT_OBJECT_LIMIT ? skip("longText", field) : { type: "rich_text" };
    case "number":
      return Number.isFinite(value) && !Object.is(value, -0) ? { type: "number" } : skip("untypedValue", `${field} holds ${Object.is(value, -0) ? "-0" : String(value)}`);
    case "boolean":
      return { type: "checkbox" };
    case "bigint":
      return skip("untypedValue", `${field} holds a bigint`);
  }
  if (Array.isArray(value)) {
    if (value.some((element) => Array.isArray(element) || (typeof element === "object" && element !== null && tagOf(element, codec) === undefined))) return skip("nestedValue", field);
    if (!value.every((element) => typeof element === "string") || new Set(value).size !== value.length) return skip("nonStringArray", field);
    if (value.some((element) => (element as string).includes(","))) return skip("nonStringArray", `${field} holds an option name with a comma`);
    return { type: "multi_select", option: value as string[] };
  }
  const tag = tagOf(value, codec);
  if (tag === undefined) return skip("nestedValue", field);
  if (tag === "$plaindate") return { type: "date" };
  if (tag === "$rel" && value instanceof Rel && value.kind === "collection") {
    // D306: one reference (`id`) needs a relation limited to one page, a list (`ids`) one without a limit
    const reference = value.value as { collection: string; id?: unknown };
    return { type: Object.hasOwn(reference, "id") ? "relation:one" : "relation:many", target: reference.collection };
  }
  if (tag === "$date") return value instanceof Date && !Number.isNaN(value.getTime()) && value.getTime() % 60_000 === 0 ? { type: "date" } : skip("untypedValue", `${field} holds a $date with seconds or milliseconds (P6)`);
  return skip("untypedValue", `${field} holds ${tag}`);
}

/** The property configuration of a Field from what its values need (D282, D294), or why there is none. */
function fieldConfig(name: string, values: readonly unknown[], codec: Codec): Record<string, unknown> | ProvisionSkip {
  const field = fieldText([name]);
  const needs = values.map((value) => needOf(value, field, codec)).filter((need): need is Need => need !== undefined);
  const failed = needs.find((need): need is ProvisionSkip => "reason" in need);
  if (failed !== undefined) return failed;
  const types = new Set(needs.map((need) => (need as { type: string }).type));
  if (types.size > 1) return skip("mixedTypes", `${field} holds ${[...types].join(" and ")} values`);
  const type = [...types][0] ?? "number"; // only null or absent: a number property stores and reads null
  if (type.startsWith("relation:")) {
    // D306: the target's data source is looked up by `provision`, which has the provider's Collections
    const targets = [...new Set(needs.map((need) => (need as { target?: string }).target))];
    if (targets.length > 1) return skip("mixedTypes", `${field} refers to ${targets.join(" and ")}`);
    return { type: "relation", relation: { collection: targets[0], ...(type === "relation:one" ? { limit: 1 } : {}) } };
  }
  if (type === "multi_select") {
    const options = [...new Set(needs.flatMap((need) => (need as { option?: string[] }).option ?? []))];
    if (options.length > 1000) return skip("optionLimit", field);
    return { type: "multi_select", multi_select: { options: options.map((option) => ({ name: option })) } };
  }
  return { type, [type]: {} };
}

// ---------------------------------------------------------------------------------------------------------------
// The harness

/** The value at `path` of a Resource read: members of plain objects, indexes of arrays; throws when there is none (as memory's). */
function valueAt(resource: Resource, path: readonly string[]): unknown {
  let value: unknown = resource;
  for (let i = 0; i < path.length; i++) {
    const segment = path[i] as string;
    if (Array.isArray(value) && /^(0|[1-9][0-9]*)$/.test(segment) && Number(segment) < value.length) value = value[Number(segment)];
    else if (typeof value === "object" && value !== null && Object.hasOwn(value, segment)) value = (value as Record<string, unknown>)[segment];
    else throw new Error(`inspectNative: no value at ${path.slice(0, i + 1).join(".")}`);
  }
  return value;
}

export function createTestHarness(deps: TestingDeps): NotionTestHarness {
  const { collections } = deps;
  const client = collections.client;
  const isSystem = (slug: string): boolean => isSystemDatabase(slug, deps.systemCollections);

  /** The catalog of an existing database (loaded now), or undefined when there is none. */
  async function existing(slug: string): Promise<Catalog | undefined> {
    if (isSystem(slug) && systemKind(slug) === undefined) return undefined;
    const location = await locate(collections, slug);
    if (location === null) return undefined;
    return (isSystem(slug) ? await loadCatalog(client, slug, location.dataSourceId, true) : await loadDataCatalog(collections, slug, location.dataSourceId)) ?? undefined;
  }

  const writeDeps = (codec: Codec): WriteDeps => ({ client, codec, fail: () => undefined });

  return {
    async seed(collection, resources, info) {
      const codec = deps.codec();
      if (info?.key !== undefined && info.key.kind !== "id") throw new TypeError(`seed: ${collection}: Notion Collections have no composite key (D284)`);
      let catalog: Catalog | undefined;
      if (isSystem(collection)) {
        await createCollection(collections, collection, true);
        catalog = collections.catalogs.get(collection);
      } else catalog = await existing(collection);
      if (catalog === undefined) throw new TypeError(`seed: the Collection ${collection} does not exist (provision it first)`);
      for (const resource of resources) {
        const id = typeof resource._id === "string" ? resource._id : undefined;
        if (id === undefined || catalog.system) {
          if (id !== undefined && catalog.system && (await locatePage(client, catalog, id)) !== undefined) {
            await executeReplace(catalog, encodePayload(resource, catalog, codec, id), resource, writeDeps(codec));
            continue;
          }
          await executeInsert(catalog, [encodePayload(resource, catalog, codec)], writeDeps(codec));
          continue;
        }
        // Decision: seeding an existing ID replaces it (as memory's); an ID of no page cannot be seeded (D284: Notion assigns IDs).
        if ((await locatePage(client, catalog, id)) === undefined) throw new TypeError(`seed: ${collection}: the Resource ID ${id} is not one Notion assigned; a Notion Collection cannot hold a chosen ID (D284)`);
        await executeReplace(catalog, encodePayload(resource, catalog, codec, id), resource, writeDeps(codec));
      }
      if (!catalog.system) collections.catalogs.set(collection, catalog);
    },

    async snapshot(collection) {
      const catalog = await existing(collection);
      if (catalog === undefined) return isSystem(collection) ? [] : undefined;
      const codec = deps.codec();
      const plan = prepareFind({ kind: "find", collection, key: { kind: "id" }, filter: null, sort: [], projection: null, page: { kind: "offset", offset: 0, limit: null }, count: false }, catalog, deps.capabilities, codec);
      const result = await executeFind(catalog, plan, { warn: () => undefined }, { client, codec });
      const resources = (result as { resources: Resource[] }).resources;
      return resources.sort(compareResources([{ path: ["_id"], direction: "asc" }], { codec }));
    },

    // REPR_NATIVE_STORAGE: `nativeType` is the Notion property type of the stored value (`_meta` members: their
    // property types, the native times `created_time` and `last_edited_time`); `ecsonTag` the tag of the value read.
    async inspectNative(collection, id, path) {
      const catalog = await existing(collection);
      if (catalog === undefined) throw new Error(`inspectNative: no Collection ${collection}`);
      const codec = deps.codec();
      const [resource] = await executeFindByIds(catalog, [id], { client, codec });
      if (resource === undefined) throw new Error(`inspectNative: no Resource ${id} in ${collection}`);
      if (path.length === 0) throw new Error("inspectNative: an empty path");
      const value = valueAt(resource, path);
      let nativeType: string | undefined;
      const first = path[0] as string;
      if (first === "_meta") {
        if (path.length === 2) nativeType = catalog.meta.get(path[1] as string)?.type;
        else if (path[1] === "events" && path.length === 4 && path[3] === "timestamp") nativeType = path[2] === "created" ? "created_time" : path[2] === "updated" ? "last_edited_time" : undefined;
        else if (path[1] === "events") nativeType = "rich_text";
      } else if (first === "_id") nativeType = catalog.uniqueId === undefined ? "page_id" : "unique_id";
      else if (path.length === 1 || (path.length === 2 && catalog.byName.get(first)?.type === "multi_select")) nativeType = catalog.byName.get(first)?.type;
      if (nativeType === undefined) throw new Error(`inspectNative: no native type at ${path.join(".")}`);
      const tag = tagOf(value, codec);
      return { ecsonTag: tag ?? null, nativeType };
    },

    async provision(collection, resources, info) {
      if (isSystem(collection)) return null; // D289: fixed shape, created on the first write
      checkCollectionName(collection);
      const codec = deps.codec();
      if (info?.key !== undefined && info.key.kind !== "id") return skip("compositeKey", `the key of ${collection}`);
      const names: string[] = [];
      for (const resource of resources) for (const name of Object.keys(resource)) if (!names.includes(name) && name !== "_id" && name !== "_meta") names.push(name);
      const properties: Record<string, unknown> = createdProperties(collections.metadataColumns);
      for (const name of names) {
        if (name === "" || name === TITLE_COLUMN || isReservedPropertyName(name) || name.startsWith(META_PREFIX) || Object.hasOwn(properties, name)) return skip("fieldName", fieldText([name]));
        const config = fieldConfig(name, resources.map((resource) => resource[name]), codec);
        if ("reason" in config) return config as ProvisionSkip;
        if (config.type === "relation") {
          // D306: a relation to the data source of another Collection of the provider, which must exist already
          const { collection: target, ...settings } = config.relation as { collection: string };
          const location = target === collection ? null : await locate(collections, target);
          if (location === null) return skip("untypedValue", `${fieldText([name])} refers to ${target}, which has no database yet`);
          properties[name] = { type: "relation", relation: { data_source_id: location.dataSourceId, single_property: {}, ...settings } };
          continue;
        }
        properties[name] = config;
      }
      if (collections.parent === undefined) throw new TypeError("provision: the provider has no parent page to create databases under");
      const database = await client.request<{ id: string; data_sources?: { id: string }[] }>("POST", "/databases", {
        parent: { type: "page_id", page_id: collections.parent },
        title: [textObject(collection)],
        initial_data_source: { properties },
      });
      const dataSourceId = database.data_sources?.[0]?.id as string;
      collections.locations.set(collection, { databaseId: database.id, dataSourceId });
      const catalog = await loadDataCatalog(collections, collection, dataSourceId); // relation targets resolved (D306)
      if (catalog !== null) collections.catalogs.set(collection, catalog);
      return null;
    },
  };
}

/** The Resource IDs of pages (for tests): Notion's own (D284). */
export { idOfPage };
/** The largest system document (D289). */
export { DOCUMENT_LIMIT };
/** The fixed catalog of a system Collection (D289). */
export { systemCatalog };
