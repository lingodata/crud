// D305 (Schema 1.5; SCHEMA_SOURCE_APPLY, SCHEMA_DERIVE, SCHEMA_COLLATION_DERIVE): the own schema of a Notion data
// source. Every data source types its properties, so every data Collection has its own schema, whose `dbType`s are
// the property types D282 maps. Notion has no transactions and the `@schema` Resource lives in a system database
// (D289), so a schema write and a change of the data source's properties can never happen together: a schema write
// is accepted only when the data source already is what it describes (`sourceUnchanged`), which a derived schema
// always is. Adding, removing or retyping a property, and adding an option, are made in Notion (or with `setup`), and
// the schema is derived again. `applySchema` checks the snapshot in `prepare` and the live catalog in `execute`, and
// changes nothing.

import { CrudError, isPlainObject, type Ctx, type ProviderSchemaHooks } from "@crud-api/core";
import { createCodec, type Codec } from "@ecson/core";
import { FIELD_TYPES, fieldProperties, type Catalog, type Property } from "./catalog.ts";
import { collectionOf, type CollectionsDeps } from "./collections.ts";
import { NOTION_COLLATION } from "./filter.ts";

type Field = Readonly<Record<string, unknown>>;

const DEFAULT_CODEC: Codec = createCodec();

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** The option types: their values are option names, compared exactly (D303). */
const OPTION_TYPES: ReadonlySet<string> = new Set(["select", "status", "multi_select"]);

/** The JSON types of a Field (`type` as a string or a list), without `null`; empty when it has none. */
function jsonTypes(field: Field): string[] {
  const type = field.type;
  const list = typeof type === "string" ? [type] : Array.isArray(type) ? type.filter((t): t is string => typeof t === "string") : [];
  return list.filter((t) => t !== "null");
}

const only = (field: Field, allowed: readonly string[]): boolean => jsonTypes(field).every((type) => allowed.includes(type));

/** ProviderSchemaHooks.acceptsDbType (SCHEMA_DB_TYPE_CLIENT): a property type of D282 or D306 that holds what `field` describes (pure). */
export function acceptsDbType(dbType: string, field: Field): boolean {
  const estype = field.estype;
  if (dbType === "relation") return estype === "rel" && only(field, ["object"]); // D306: its references
  if (!FIELD_TYPES.has(dbType)) return false;
  if (dbType === "date") return estype === undefined ? only(field, ["string"]) : estype === "date" || estype === "plaindate";
  if (estype !== undefined) return false;
  switch (dbType) {
    case "number":
      return only(field, ["number", "integer"]);
    case "checkbox":
      return only(field, ["boolean"]);
    case "multi_select":
      return only(field, ["array"]) && (!isPlainObject(field.items) || only(field.items, ["string"]));
    default:
      return only(field, ["string"]); // title, rich_text, select, status, url, email, phone_number
  }
}

/**
 * ProviderSchemaHooks.inferDbType (SCHEMA_DB_TYPE_INFER): `estype` date or plaindate and `format` date or date-time
 * give `date`, `estype` rel `relation` (D306); a string with `enum` `select`, with `format` email or uri `email` or `url`, else `rich_text`; numbers
 * `number`; `boolean` `checkbox`; an array of strings `multi_select`. title and status are never inferred (a data
 * source has one title, and status options come from Notion): a schema names them with `dbType`.
 */
export function inferDbType(field: Field): string | undefined {
  if (field.estype === "date" || field.estype === "plaindate") return "date";
  if (field.estype === "rel") return "relation";
  if (field.estype !== undefined) return undefined;
  const types = jsonTypes(field);
  if (types.length === 0) return undefined;
  if (types.every((type) => type === "number" || type === "integer")) return "number";
  if (types.length > 1) return undefined;
  switch (types[0]) {
    case "string":
      if (field.format === "date" || field.format === "date-time") return "date";
      if (field.format === "email") return "email";
      if (field.format === "uri") return "url";
      return Array.isArray(field.enum) ? "select" : "rich_text";
    case "boolean":
      return "checkbox";
    case "array":
      return isPlainObject(field.items) && only(field.items, ["string"]) && jsonTypes(field.items).length > 0 ? "multi_select" : undefined;
    default:
      return undefined;
  }
}

/**
 * ProviderSchemaHooks.convertValue (SCHEMA_VALUE_NO_ESTYPE): a date property takes the ISO text of a date
 * (`$plaindate`) or of a date-time with an offset (`$date`), as it reads them back (D282); every other value is left
 * as it is, for `prepare` to accept or refuse (D282).
 */
export function convertValue(dbType: string, value: unknown, codec: Codec = DEFAULT_CODEC): unknown {
  if (dbType !== "date" || typeof value !== "string") return value;
  if (DATE_ONLY.test(value)) {
    try {
      return codec.decode({ $plaindate: value });
    } catch {
      // not a calendar date: refused below
    }
  } else if (DATE_TIME.test(value)) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  }
  throw new CrudError("INVALID_INPUT", `${JSON.stringify(value)} is neither an ISO date nor an ISO date-time with an offset`, { rule: "SCHEMA_VALUE_NO_ESTYPE" });
}

/** The schema of one Field property (D282, D285): its type as it reads back, its options, its collation (D303). */
function fieldSchema(property: Property): Record<string, unknown> {
  const base = { dbType: property.type };
  switch (property.type) {
    case "title":
    case "rich_text":
      return { ...base, type: "string" };
    case "url":
    case "email":
    case "phone_number":
      return { ...base, type: ["string", "null"] };
    case "number":
      return { ...base, type: ["number", "null"] };
    case "checkbox":
      return { ...base, type: "boolean" };
    case "select":
      return { ...base, type: ["string", "null"], enum: [...property.options, null], collation: "exact" };
    case "status":
      return { ...base, type: "string", enum: [...property.options], collation: "exact" };
    case "multi_select":
      return { ...base, type: "array", items: { type: "string", enum: [...property.options] }, uniqueItems: true, maxItems: 100, collation: "exact" };
    case "relation": {
      // D306: references to the target's Resources, one (or null) when Notion limits the relation to one page
      const single = property.relation?.single === true;
      return { ...base, type: single ? ["object", "null"] : "object", estype: "rel", refCollection: property.relation?.target?.collection };
    }
    default:
      return base; // date: a $plaindate, a $date or null (D282)
  }
}

/**
 * SCHEMA_DERIVE, SCHEMA_COLLATION_DERIVE: the schema of a data source. Text compares under `notion` (D303), the root
 * default; the ID and the option types compare exactly. Only the Field properties are described (the ID, the natives
 * and `_meta.*` are not Fields), and no other Field can be stored (`additionalProperties: false`).
 */
export function derivedSchema(catalog: Catalog): Record<string, unknown> {
  const properties: Record<string, unknown> = { _id: { type: "string", collation: "exact" } };
  for (const property of fieldProperties(catalog)) properties[property.name] = fieldSchema(property);
  return { type: "object", collation: NOTION_COLLATION, properties, additionalProperties: false };
}

/** The option names a Field's `enum` (or its items' `enum`) allows, without `null`; undefined without one. */
function enumOf(field: Field, dbType: string): unknown[] | undefined {
  const source = dbType === "multi_select" ? (isPlainObject(field.items) ? field.items : {}) : field;
  return Array.isArray(source.enum) ? source.enum.filter((value) => value !== null) : undefined;
}

/**
 * D305: why writing `schema` would change the data source of `catalog`, or undefined when it would not: every Field
 * property described with its type, nothing described that is not a Field property, and no option Notion lacks.
 */
export function sourceDifference(catalog: Catalog, schema: Readonly<Record<string, unknown>> | boolean): string | undefined {
  const described = isPlainObject(schema) && isPlainObject(schema.properties) ? schema.properties : {};
  for (const [name, field] of Object.entries(described)) {
    if (name === "_id") continue;
    const property = catalog.byName.get(name);
    if (property === undefined || property.role !== "field") return `the Field ${name} has no property in the data source (add it in Notion first)`;
    const dbType = isPlainObject(field) ? field.dbType : undefined;
    if (dbType !== property.type) return `the Field ${name} is a ${property.type} property, not ${typeof dbType === "string" ? dbType : "a property of an unknown type"} (change it in Notion first)`;
    const target = property.relation?.target?.collection;
    if (target !== undefined && isPlainObject(field) && field.refCollection !== target) return `the relation property ${name} refers to ${target}, not ${JSON.stringify(field.refCollection ?? null)} (change it in Notion first)`;
    if (OPTION_TYPES.has(property.type)) {
      const missing = (enumOf(field as Field, property.type) ?? []).filter((value) => typeof value !== "string" || !property.options.includes(value));
      if (missing.length > 0) return `the ${property.type} property ${name} has no option ${JSON.stringify(missing[0])} (add it in Notion first)`;
    }
  }
  for (const property of fieldProperties(catalog)) {
    if (!Object.hasOwn(described, property.name)) return `the schema leaves out the property ${property.name}, which would remove it (remove it in Notion first)`;
  }
  return undefined;
}

/** The error of a schema write that would change the data source (SCHEMA_SOURCE_APPLY, D305). */
export function sourceChangeError(slug: string, reason: string): CrudError {
  return new CrudError("UNSUPPORTED", `${slug}: a schema write cannot change a Notion data source, which has no transactions (D305): ${reason}`, { rule: "SCHEMA_SOURCE_APPLY" });
}

/** ProviderSchemaHooks over `deps` (D305); `isData` tells data Collections from system ones. */
export function schemaHooks(deps: CollectionsDeps, isData: (slug: string) => boolean): ProviderSchemaHooks {
  /** The live catalog of a data Collection, or null when it has none (a schema write would create the data source). */
  async function liveCatalog(slug: string, ctx: Ctx): Promise<Catalog | null> {
    if (!isData(slug)) return null;
    return (await collectionOf(deps, slug, ctx.signal)) === null ? null : (deps.catalogs.get(slug) ?? null);
  }
  return Object.freeze({
    ownSchema: (slug: string, _ctx: Ctx) => isData(slug),
    acceptsDbType,
    inferDbType,
    convertValue: (dbType: string, value: unknown) => convertValue(dbType, value),
    async deriveSchema(slug: string, ctx: Ctx): Promise<Record<string, unknown> | null> {
      ctx.signal?.throwIfAborted();
      const catalog = await liveCatalog(slug, ctx);
      return catalog === null ? null : derivedSchema(catalog);
    },
    async sourceUnchanged(slug: string, schema: Readonly<Record<string, unknown>> | boolean, ctx: Ctx): Promise<boolean> {
      ctx.signal?.throwIfAborted();
      const catalog = await liveCatalog(slug, ctx);
      return catalog !== null && sourceDifference(catalog, schema) === undefined;
    },
  });
}
