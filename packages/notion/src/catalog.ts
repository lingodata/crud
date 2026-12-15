// D281: the catalog snapshot. `collection(slug)` loads the data source's properties (IDs, names, types, options) into
// the provider's cache, and `prepare`, pure, works on that snapshot only. Notion has no locks: `execute` writes every
// property by its ID with a payload shaped for the type the snapshot gave it, so a property retyped or removed since
// makes Notion refuse the write (P11), which becomes a plain Error (INTERNAL, `errors.ts`), never a coercion. Select
// options change without notice too, so the snapshot is reloaded at the start of every operation (one request).

import { META_PREFIX, isReservedPropertyName } from "./names.ts";
import { NotionClient } from "./client.ts";

/** The property types a Field maps onto (D282), one model type each. */
export type FieldType = "title" | "rich_text" | "number" | "checkbox" | "select" | "multi_select" | "status" | "date" | "url" | "email" | "phone_number";

export const FIELD_TYPES: ReadonlySet<string> = new Set<FieldType>(["title", "rich_text", "number", "checkbox", "select", "multi_select", "status", "date", "url", "email", "phone_number"]);

/**
 * What a property is to the provider (D282, D284, D288):
 * - `field`: a Field of its name, of a type D282 maps.
 * - `unsupported`: a writable type D282 does not map (people, files, relation, place, verification): never a Field;
 *   a page holding a value there cannot be read.
 * - `computed`: a read-only type Notion computes (formula, rollup, button, created_by, last_edited_by): never a Field.
 * - `id`: the `unique_id` property, the Resource ID (D284).
 * - `created_time`, `last_edited_time`: the native times, the `_meta` events (D288).
 * - `meta`: a `_meta.<member>` property of the type D288 gives it.
 * - `reserved`: a property named `_id` or `_meta`, or a `_meta.<member>` of the wrong type: never used; a Field of
 *   that name is UNSUPPORTED.
 */
export type Role = "field" | "unsupported" | "computed" | "id" | "created_time" | "created_by" | "last_edited_time" | "last_edited_by" | "meta" | "reserved";

export interface Property {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly role: Role;
  /** select, multi_select, status: the option names, in Notion's order. */
  readonly options: readonly string[];
  /** status: the default option (the first of the first group Notion lists; P8: `Not started` on creation). */
  readonly defaultOption: string | null;
  /** unique_id: the prefix, or null. */
  readonly prefix: string | null;
  /** meta: the member (`version`, `hash`, ...). */
  readonly member: string | null;
}

/** D288: the `_meta` members and the property types that hold them. */
export const META_MEMBER_TYPES: Readonly<Record<string, string>> = Object.freeze({ version: "number", hash: "rich_text", events: "rich_text", status: "rich_text", ancestor: "rich_text", origin: "rich_text" });

/** The snapshot of a data source that `prepare` works on. */
export interface Catalog {
  readonly slug: string;
  readonly databaseId: string;
  readonly dataSourceId: string;
  readonly properties: readonly Property[];
  readonly byName: ReadonlyMap<string, Property>;
  readonly byId: ReadonlyMap<string, Property>;
  /** The title property (every data source has one). */
  readonly title: Property;
  /** D284: the `unique_id` property, when the data source has one. */
  readonly uniqueId: Property | undefined;
  /** D288: the native time and author properties, by role. */
  readonly native: Readonly<Partial<Record<"created_time" | "created_by" | "last_edited_time" | "last_edited_by", Property>>>;
  /** D288: the `_meta.<member>` properties, by member. */
  readonly meta: ReadonlyMap<string, Property>;
  /** The IDs, names, types and options of every property, in ID order: changed when the data source changed. */
  readonly fingerprint: string;
  /** D289: a system Collection's database. */
  readonly system: boolean;
}

/** What Notion returns for a data source (`GET /v1/data_sources/{id}`), the parts the catalog reads. */
export interface DataSourceObject {
  readonly id: string;
  readonly title?: readonly { readonly plain_text?: string; readonly text?: { readonly content?: string } }[];
  readonly parent?: { readonly database_id?: string };
  readonly properties: Readonly<Record<string, PropertyObject>>;
  readonly in_trash?: boolean;
}

export interface PropertyObject {
  readonly id: string;
  readonly name?: string;
  readonly type: string;
  readonly [member: string]: unknown;
}

const COMPUTED: ReadonlySet<string> = new Set(["formula", "rollup", "button", "created_by", "last_edited_by"]);

function optionsOf(object: PropertyObject): { options: string[]; defaultOption: string | null } {
  const settings = object[object.type];
  const list = typeof settings === "object" && settings !== null ? (settings as { options?: unknown; groups?: unknown }).options : undefined;
  const options = Array.isArray(list) ? list.map((option) => String((option as { name?: unknown }).name ?? "")) : [];
  let defaultOption: string | null = null;
  if (object.type === "status") {
    const groups = typeof settings === "object" && settings !== null ? (settings as { groups?: unknown }).groups : undefined;
    const first = Array.isArray(groups) ? (groups[0] as { option_ids?: unknown } | undefined) : undefined;
    const ids = Array.isArray(first?.option_ids) ? (first.option_ids as unknown[]) : [];
    const byId = Array.isArray(list) ? list.find((option) => ids.includes((option as { id?: unknown }).id)) : undefined;
    defaultOption = byId === undefined ? (options[0] ?? null) : String((byId as { name?: unknown }).name ?? "");
  }
  return { options, defaultOption };
}

/** The role of a property from its name and type (D282, D284, D288). */
export function roleOf(name: string, type: string): Role {
  if (isReservedPropertyName(name)) return "reserved";
  if (name.startsWith(META_PREFIX)) {
    const member = name.slice(META_PREFIX.length);
    return Object.hasOwn(META_MEMBER_TYPES, member) && META_MEMBER_TYPES[member] === type ? "meta" : "reserved";
  }
  if (type === "unique_id") return "id";
  if (type === "created_time" || type === "last_edited_time") return type;
  if (type === "created_by" || type === "last_edited_by") return type;
  if (FIELD_TYPES.has(type)) return "field";
  if (COMPUTED.has(type)) return "computed";
  return "unsupported";
}

/** A property as the catalog keeps it. */
export function propertyOf(name: string, object: PropertyObject): Property {
  const role = roleOf(name, object.type);
  const { options, defaultOption } = optionsOf(object);
  const unique = object.type === "unique_id" ? (object.unique_id as { prefix?: unknown } | undefined) : undefined;
  const prefix = typeof unique?.prefix === "string" && unique.prefix !== "" ? unique.prefix : null;
  return Object.freeze({
    id: object.id,
    name,
    type: object.type,
    role,
    options: Object.freeze(options),
    defaultOption,
    prefix,
    member: role === "meta" ? name.slice(META_PREFIX.length) : null,
  });
}

/** The data source's name: its title's text. */
export function titleOf(object: Pick<DataSourceObject, "title">): string {
  return (object.title ?? []).map((item) => item.plain_text ?? item.text?.content ?? "").join("");
}

/** The catalog of a data source object (D281). `slug` names the Collection (the data source's title, or the name the host mapped). */
export function catalogOf(slug: string, object: DataSourceObject, system = false): Catalog {
  const properties = Object.entries(object.properties)
    .map(([name, property]) => propertyOf(property.name ?? name, property))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const title = properties.find((property) => property.type === "title");
  if (title === undefined) throw new Error(`notion provider: the data source of ${slug} has no title property`);
  const native: Partial<Record<"created_time" | "created_by" | "last_edited_time" | "last_edited_by", Property>> = {};
  const meta = new Map<string, Property>();
  for (const property of properties) {
    if (property.role === "created_time" || property.role === "created_by" || property.role === "last_edited_time" || property.role === "last_edited_by") native[property.role] ??= property;
    if (property.role === "meta" && property.member !== null) meta.set(property.member, property);
  }
  const uniqueIds = properties.filter((property) => property.role === "id");
  return Object.freeze({
    slug,
    databaseId: object.parent?.database_id ?? "",
    dataSourceId: object.id,
    properties: Object.freeze(properties),
    byName: new Map(properties.map((property) => [property.name, property])),
    byId: new Map(properties.map((property) => [property.id, property])),
    title,
    uniqueId: uniqueIds[0],
    native: Object.freeze(native),
    meta,
    fingerprint: JSON.stringify(properties.map((property) => [property.id, property.name, property.type, property.options, property.prefix])),
    system,
  });
}

/** Loads the catalog of the data source `dataSourceId` as the Collection `slug`, or null when Notion has no such data source (or it is in the trash). */
export async function loadCatalog(client: NotionClient, slug: string, dataSourceId: string, system = false, signal?: AbortSignal): Promise<Catalog | null> {
  let object: DataSourceObject;
  try {
    object = await client.request<DataSourceObject>("GET", `/data_sources/${dataSourceId}`, undefined, signal);
  } catch (error) {
    if ((error as { status?: unknown }).status === 404) return null;
    throw error;
  }
  if (object.in_trash === true) return null;
  return catalogOf(slug, object, system);
}

/** The Field properties of a catalog (role `field`), in ID order. */
export const fieldProperties = (catalog: Catalog): readonly Property[] => catalog.properties.filter((property) => property.role === "field");

/** The properties a read asks for (`filter_properties`): Fields, unsupported writable types (their values fail the read), the ID, the natives and `_meta.*`. */
export function readProperties(catalog: Catalog): readonly Property[] {
  if (catalog.system) return catalog.properties; // D289: the title (the document ID) and the block ID
  return catalog.properties.filter((property) => property.role !== "computed" && property.role !== "reserved");
}
