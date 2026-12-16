// D282, D283, D285 (REPR_NATIVE_STORAGE, REPR_DOWNGRADE; P4 to P8, P12): the value mapping. Each property type reads
// back as one model type and receives only values of that type; anything else is UNSUPPORTED in `prepare`, naming the
// Field. No downgrade: no Notion property holds any plain JSON value (S107), so objects, nested arrays and ECSON tags
// outside `NOTION_NATIVE_TAGS` have no stored form. Reads are exact: a stored value this provider cannot give back as
// written (formatted text, a date range, a people value) fails naming the Resource, never coerced.

import { CrudError, isPlainObject, tagOf, type Resource } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { fieldProperties, type Catalog, type Property } from "./catalog.ts";
import { decodeDate, encodeDate, type DateValue } from "./dates.ts";
import { fieldText, unreadable, unsupported } from "./errors.ts";
import { idOfPage, type PageIdentity } from "./ids.ts";
import { decodeMeta, encodeMeta, META_FIELD } from "./meta.ts";
import { checkText, fromRichText, toRichText, type RichTextObject } from "./text.ts";
import { clearedPayload, emptyReadsAs, storesNull } from "./nulls.ts";
import { encodeRelation, relationValue } from "./relations.ts";

/** ECSON tags Notion stores natively: `$date` and `$plaindate` in a date property (D282), `$rel` in a relation (D306). */
export const NOTION_NATIVE_TAGS: ReadonlySet<string> = Object.freeze(new Set(["$date", "$plaindate", "$rel"]));

/** Notion's limits on url, email and phone_number values (characters). */
const TEXT_LIMITS: Readonly<Record<string, number>> = { url: 2000, email: 200, phone_number: 200 };

/** A property value as sent to Notion (`{ "rich_text": [...] }`). */
export type PropertyPayload = Record<string, unknown>;

const describe = (value: unknown, codec: Codec): string => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (isPlainObject(value)) return "an object";
  const tag = tagOf(value, codec);
  return tag === undefined ? `a ${typeof value}` : `a ${tag}`;
};

/** An option name of a select, multi_select or status property, spelled exactly as the snapshot has it (P7: Notion matches loosely, so only an exact name reads back as written). */
function optionName(value: unknown, property: Property, path: readonly string[], codec: Codec): string {
  if (typeof value !== "string") throw unsupported(path, `${describe(value, codec)} value cannot be stored in a ${property.type} property`);
  if (!property.options.includes(value)) {
    const how = "add it in Notion"; // D305: a schema write never changes the data source
    throw unsupported(path, `${JSON.stringify(value)} is not an option of the ${property.type} property ${JSON.stringify(property.name)}: ${how} first (D282)`);
  }
  return value;
}

/** D282: the payload of a Field's value for `property`, or UNSUPPORTED (REPR_NATIVE_STORAGE, `data.field`). Pure. */
export function encodeField(value: unknown, property: Property, path: readonly string[], codec: Codec): PropertyPayload {
  const type = property.type;
  if (value === undefined) throw unsupported(path, "undefined has no stored form (leave the Field out instead)");
  if (type === "relation") return encodeRelation(value, property, path); // D306: its IDs translated in execute
  if (value === null) {
    if (storesNull(property)) return { [type]: null };
    throw unsupported(path, `null cannot be stored in a ${type} property: it would read back as ${JSON.stringify(emptyReadsAs(property))} (D285)`);
  }
  switch (type) {
    case "title":
    case "rich_text":
      if (typeof value !== "string") throw unsupported(path, `${describe(value, codec)} value cannot be stored in a ${type} property (strings only)`);
      return { [type]: toRichText(value, path) };
    case "number": {
      if (typeof value !== "number") throw unsupported(path, `${describe(value, codec)} value cannot be stored in a number property (JSON numbers only)`);
      if (!Number.isFinite(value) || Object.is(value, -0)) throw unsupported(path, `the number ${Object.is(value, -0) ? "-0" : String(value)} has no exact form in a number property (Notion holds finite doubles; -0 reads back as 0)`);
      return { number: value };
    }
    case "checkbox":
      if (typeof value !== "boolean") throw unsupported(path, `${describe(value, codec)} value cannot be stored in a checkbox property`);
      return { checkbox: value };
    case "select":
    case "status":
      return { [type]: { name: optionName(value, property, path, codec) } };
    case "multi_select": {
      if (!Array.isArray(value)) throw unsupported(path, `${describe(value, codec)} value cannot be stored in a multi_select property (an array of option names)`);
      const names = value.map((element, i) => optionName(element, property, [...path, String(i)], codec));
      if (new Set(names).size !== names.length) throw unsupported(path, "a multi_select value cannot repeat an option: Notion drops the repetition (P7)");
      if (names.length > 100) throw unsupported(path, `a multi_select value holds at most 100 options (${names.length} given)`);
      return { multi_select: names.map((name) => ({ name })) };
    }
    case "date":
      return { date: encodeDate(value, path, codec) };
    case "url":
    case "email":
    case "phone_number": {
      if (typeof value !== "string") throw unsupported(path, `${describe(value, codec)} value cannot be stored in a ${type} property (strings only)`);
      if (value === "") throw unsupported(path, `"" cannot be stored in a ${type} property (Notion refuses it; use null for no value)`);
      checkText(value, path);
      const limit = TEXT_LIMITS[type] as number;
      if (value.length > limit) throw unsupported(path, `a ${type} value holds at most ${limit} characters (${value.length} given)`);
      return { [type]: value };
    }
    default:
      throw unsupported(path, `the property ${JSON.stringify(property.name)} has the type ${type}, which this provider does not write`);
  }
}

/** The message of a Field that is no Field property of the catalog (D282, D284, D288). */
function noProperty(name: string, catalog: Catalog): CrudError {
  const path = [name];
  const property = catalog.byName.get(name);
  if (property === undefined) throw unsupported(path, `the data source of ${catalog.slug} has no property for this Field (D282)`);
  switch (property.role) {
    case "id":
      return unsupported(path, "the ID column is Notion's own and reads as _id; it cannot be written (D284)");
    case "created_time":
    case "created_by":
    case "last_edited_time":
    case "last_edited_by":
    case "computed":
      return unsupported(path, `the property ${JSON.stringify(name)} is computed by Notion (${property.type}) and cannot be written`);
    case "meta":
    case "reserved":
      return unsupported(path, `the property ${JSON.stringify(name)} is reserved for the provider (D288) and cannot be a Field`);
    case "unsupported":
      return unsupported(path, `the property ${JSON.stringify(name)} has the type ${property.type}, which this provider does not write`);
    default:
      return unsupported(path, "cannot be written");
  }
}

/** A Resource as the `properties` of a page write (every Field property set, by ID), plus its `_meta` properties (D288). Pure. */
export function encodeResource(resource: Resource, catalog: Catalog, codec: Codec): Record<string, PropertyPayload> {
  const properties: Record<string, PropertyPayload> = {};
  const seen = new Set<string>();
  for (const name of Object.keys(resource)) {
    if (name === "_id") continue; // D284: never a property; the core set it to the target (replace) or left it out (insert)
    const value = resource[name];
    if (value === undefined) continue; // not a member
    if (name === META_FIELD) {
      Object.assign(properties, encodeMeta(value, catalog, codec));
      continue;
    }
    const property = catalog.byName.get(name);
    if (property === undefined || property.role !== "field") throw noProperty(name, catalog);
    properties[property.id] = encodeField(value, property, [name], codec);
    seen.add(property.id);
  }
  // D285: a Field left out clears its property (it reads back as the empty value of its type).
  for (const property of fieldProperties(catalog)) if (!seen.has(property.id)) properties[property.id] = clearedPayload(property);
  // D298: a reserved title property (named `_id`) is never a Field; the provider leaves it empty.
  if (catalog.title.role === "reserved") properties[catalog.title.id] = { title: [] };
  return properties;
}

/** A page's property value as Notion returns it. */
export interface PropertyValue {
  readonly id?: string;
  readonly type?: string;
  readonly [member: string]: unknown;
}

/** What Notion returns for a page, the members a read uses. */
export interface PageObject extends PageIdentity {
  readonly properties?: Readonly<Record<string, PropertyValue>>;
  readonly created_time?: string;
  readonly last_edited_time?: string;
  readonly created_by?: { readonly id?: string };
  readonly last_edited_by?: { readonly id?: string };
  readonly in_trash?: boolean;
  readonly parent?: { readonly data_source_id?: string };
}

/** D282: the model value of a stored property value, or UNSUPPORTED naming the Resource. */
export function decodeField(value: PropertyValue, property: Property, path: readonly string[], codec: Codec, id: string): unknown {
  const inner = value[property.type];
  switch (property.type) {
    case "title":
    case "rich_text":
      return fromRichText(Array.isArray(inner) ? (inner as RichTextObject[]) : [], path, id);
    case "number":
      if (inner === null || inner === undefined) return null;
      if (typeof inner !== "number" || !Number.isFinite(inner)) throw unreadable(id, path, "holds a number this provider cannot read");
      return inner;
    case "checkbox":
      return inner === true;
    case "select":
    case "status": {
      const name = typeof inner === "object" && inner !== null ? (inner as { name?: unknown }).name : undefined;
      return typeof name === "string" ? name : null;
    }
    case "multi_select":
      return Array.isArray(inner) ? inner.map((option) => String((option as { name?: unknown }).name ?? "")) : [];
    case "date":
      return inner === null || inner === undefined ? null : decodeDate(inner as DateValue, path, codec, id);
    case "url":
    case "email":
    case "phone_number":
      return typeof inner === "string" ? inner : null;
    case "relation": {
      // D306: page IDs; `readRelations` completes a list Notion cut off and gives the IDs of a target keyed by unique_id.
      const pages = Array.isArray(inner) ? inner.map((item) => String((item as { id?: unknown }).id ?? "").toLowerCase()) : [];
      return relationValue(property, property.relation?.target?.uniqueId === null && value.has_more !== true ? pages : [], id);
    }
    default:
      throw unreadable(id, path, `holds a ${property.type} value, which this provider does not read`);
  }
}

/** Whether a value of an unsupported property type is empty (nothing stored): then the page reads without it. */
function emptyUnsupported(value: PropertyValue, property: Property): boolean {
  const inner = value[property.type];
  if (inner === null || inner === undefined) return true;
  if (Array.isArray(inner)) return inner.length === 0;
  if (property.type === "verification") return (inner as { state?: unknown }).state === "unverified";
  return false;
}

/** Own data property, so that a `__proto__` name never reaches the prototype setter. */
function define(target: Record<string, unknown>, name: string, value: unknown): void {
  Object.defineProperty(target, name, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * D282, D284, D288: a page as a Resource: `_id` (Notion's), one Field per Field property (every one, D285), `_meta`
 * when the Collection keeps it and the page has one. A value of a property this provider does not read fails naming
 * the Resource; an empty one is simply not a Field. Pure: a relation Field (D306) is complete only after
 * `readRelations`, which every read goes through (`pageToResource`).
 */
export function decodePage(page: PageObject, catalog: Catalog, codec: Codec): Resource {
  const id = idOfPage(page, catalog);
  const resource: Record<string, unknown> = { _id: id };
  const values = new Map<string, PropertyValue>();
  for (const value of Object.values(page.properties ?? {})) if (typeof value.id === "string") values.set(value.id, value);
  for (const property of catalog.properties) {
    const value = values.get(property.id);
    if (property.role === "field") {
      define(resource, property.name, value === undefined ? emptyReadsAs(property) : decodeField(value, property, [property.name], codec, id));
    } else if (property.role === "unsupported" && value !== undefined && !emptyUnsupported(value, property)) {
      throw unreadable(id, [property.name], `holds a ${property.type} value, which this provider does not read (D282)`);
    }
  }
  const meta = decodeMeta(page, catalog, values, codec, id);
  if (meta !== undefined) define(resource, META_FIELD, meta);
  return resource as Resource;
}

export { fieldText };
