// D147: validation and conversion of the Resources written to a data Collection with a registered schema
// (SCHEMA_VALIDATE_WRITES, SCHEMA_ESTYPE_VALIDATE, SCHEMA_VALUE_CONVERSION, SCHEMA_VALUE_NO_ESTYPE, SCHEMA_STRICT,
// SCHEMA_LENIENT, SCHEMA_REF_COLLECTION, SCHEMA_VIOLATION_DETAILS; S64 to S67).
import { checkFieldNames, CrudError, isPlainObject, isSlug, type BeforeWriteInput, type HookCtx, type OwnedValues, type Resource } from "@crud-api/core";
import { EcsonError } from "@ecson/core";
import { compile, EstypeError, toPointer, type Path, type Schema } from "@estype/core";
import { createConverter, type Converter } from "@estype/core/convert";
import { SCHEMA_COLLECTION, type SchemaEnv } from "./collection.ts";
import { jsonTree } from "./json-tree.ts";
import { ownedValues } from "./owned.ts";
import { registeredSchema } from "./reads.ts";
import type { OutputUnit, SchemaValidator } from "./validator.ts";

/** The key of `HookCtx.local` that caches what validating against a registered schema needs, by Collection (D138). */
const CACHE = "@crud-api/schema validation";

/** What the writes of one operation on a data Collection need from its registered schema, built once per operation. */
interface Registered {
  readonly validation: "strict" | "lenient";
  readonly schema: Schema;
  /** The schema compiled by ESType (SCHEMA_ESTYPE_VALIDATE): `keywordLocation` refers to it (SCHEMA_VIOLATION_DETAILS). */
  readonly compiled: Schema;
  readonly validate: (instance: unknown) => OutputUnit[];
  readonly convert: Converter;
  readonly owned: OwnedValues | null;
  /** The schema has `refCollection` somewhere: the second pass of D147.2 (S65). */
  readonly refCollection: boolean;
}

/** True when some object inside `value` has the member `name`. */
function hasMember(value: unknown, name: string): boolean {
  if (Array.isArray(value)) return value.some((element) => hasMember(element, name));
  if (!isPlainObject(value)) return false;
  return Object.hasOwn(value, name) || Object.values(value).some((member) => hasMember(member, name));
}

/** The registered schema of a data Collection, prepared for validation, or null without one (SCHEMA_NULL). */
async function registered(env: SchemaEnv, validator: SchemaValidator, collection: string, ctx: HookCtx): Promise<Registered | null> {
  if (collection === SCHEMA_COLLECTION || !isSlug(collection)) return null; // other reserved Collections are not described
  let cache = ctx.local.get(CACHE) as Map<string, Registered | null> | undefined;
  if (cache === undefined) {
    cache = new Map();
    ctx.local.set(CACHE, cache);
  }
  const cached = cache.get(collection);
  if (cached !== undefined) return cached;
  const resource = await registeredSchema(env, collection, ctx);
  let prepared: Registered | null = null;
  if (resource !== null && (typeof resource.schema === "boolean" || isPlainObject(resource.schema))) {
    const schema = resource.schema as Schema;
    const compiled = compile(schema);
    prepared = {
      validation: resource.validation === "strict" ? "strict" : "lenient",
      schema,
      compiled,
      validate: validator.compile(compiled),
      convert: createConverter(schema, { codec: env.codec }),
      owned: ownedValues(schema),
      refCollection: hasMember(schema, "refCollection"),
    };
  }
  cache.set(collection, prepared);
  return prepared;
}

/** D147.1: `ownedValues` on a data Collection: the values under a subschema with `estype` of its registered schema. */
export async function ownedByRegistered(env: SchemaEnv, validator: SchemaValidator, collection: string, ctx: HookCtx): Promise<OwnedValues | null> {
  return (await registered(env, validator, collection, ctx))?.owned ?? null;
}

/**
 * S66: the `keywordLocation` of a conversion failure, since no keyword of the compiled schema fails: the location of the
 * subschema with `estype` reached by following `properties`, `additionalProperties`, `prefixItems` and `items` from the
 * instance path, plus `/estype`; where the path leaves those keywords, the last subschema reached.
 */
function estypeLocation(compiled: Schema, path: Path): string {
  let node: unknown = compiled;
  const segments: (string | number)[] = [];
  for (const segment of path) {
    if (!isPlainObject(node)) break;
    if (typeof segment === "string") {
      if (isPlainObject(node.properties) && Object.hasOwn(node.properties, segment)) {
        segments.push("properties", segment);
        node = node.properties[segment];
        continue;
      }
      if (isPlainObject(node.additionalProperties)) {
        segments.push("additionalProperties");
        node = node.additionalProperties;
        continue;
      }
    } else {
      if (Array.isArray(node.prefixItems) && segment < node.prefixItems.length) {
        segments.push("prefixItems", segment);
        node = node.prefixItems[segment];
        continue;
      }
      if (isPlainObject(node.items)) {
        segments.push("items");
        node = node.items;
        continue;
      }
    }
    break;
  }
  if (isPlainObject(node) && Object.hasOwn(node, "estype")) segments.push("estype");
  return toPointer(segments);
}

/** Sets an own enumerable member, also one named `__proto__`. */
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * SCHEMA_VALUE_NO_ESTYPE (D147.3): the values of `properties` chains (no arrays) whose subschema has `dbType` and no
 * `estype`, converted by the data provider; a failure adds a unit at `.../dbType` and leaves the value as it is. A new
 * object along the changed paths; `value` is never changed.
 */
function convertDbTypes(
  node: unknown,
  value: unknown,
  convert: (dbType: string, value: unknown) => unknown,
  at: string[],
  units: OutputUnit[],
): unknown {
  if (!isPlainObject(node) || !isPlainObject(node.properties) || !isPlainObject(value)) return value;
  let out: Record<string, unknown> | undefined;
  for (const name of Object.keys(node.properties)) {
    const sub = node.properties[name];
    if (!Object.hasOwn(value, name) || !isPlainObject(sub) || Object.hasOwn(sub, "estype")) continue;
    const before = value[name];
    let after = before;
    if (typeof sub.dbType === "string") {
      try {
        after = convert(sub.dbType, before);
      } catch (error) {
        if (!(error instanceof CrudError)) throw error;
        units.push({ instanceLocation: toPointer([...at, name]), keywordLocation: toPointer(["properties", ...at.flatMap((n) => [n, "properties"]), name, "dbType"]), error: error.message });
      }
    } else {
      after = convertDbTypes(sub, before, convert, [...at, name], units);
    }
    if (after !== before) {
      out ??= { ...value };
      define(out, name, after);
    }
  }
  return out ?? value;
}

const unitKey = (unit: OutputUnit): string => JSON.stringify([unit.instanceLocation, unit.keywordLocation, unit.error]);

/**
 * D147: `beforeWrite` on a data Collection with a registered schema. The Resource, without `_meta`
 * (SCHEMA_VALIDATE_WRITES), is validated as received (SCHEMA_ESTYPE_VALIDATE) against the schema compiled by ESType,
 * then converted (SCHEMA_VALUE_CONVERSION, SCHEMA_VALUE_NO_ESTYPE). `strict`: any unit fails the write with
 * INVALID_INPUT (SCHEMA_STRICT); `lenient`: one SCHEMA_VIOLATION Warning per unit (SCHEMA_LENIENT, S67), and the
 * Resource is written converted, or as received when a conversion failed (S64). Without a registered schema: unchanged.
 */
export async function validateWrite(env: SchemaEnv, validator: SchemaValidator, input: BeforeWriteInput, ctx: HookCtx): Promise<Resource> {
  const { next } = input;
  const target = await registered(env, validator, input.collection, ctx);
  if (target === null) return next;
  const { codec } = ctx;
  const hasMeta = Object.hasOwn(next, "_meta");
  const { _meta: meta, ...body } = next;
  const id = typeof next._id === "string" ? next._id : undefined;

  // D147.2: the validation tree is the value as received: a JSON tree for a plain JSON Subject, else its ECSON tree.
  const units = target.validate(ctx.input === "json" ? jsonTree(body, codec) : codec.encode(body));
  if (target.refCollection) {
    // S65: `refCollection` sits in the plain branch of the compiled schema, so a reference in its ECSON form is checked
    // through its plain form.
    const seen = new Set(units.map(unitKey));
    for (const unit of target.validate(codec.toPlain(body))) {
      if (unit.keywordLocation.endsWith("/refCollection") && !seen.has(unitKey(unit))) units.push(unit);
    }
  }

  // D147.3: conversion of the values with `estype` (S66), then of those with `dbType` only.
  let failed = false;
  let converted: unknown = body;
  try {
    converted = target.convert(body);
  } catch (error) {
    if (!(error instanceof EstypeError) && !(error instanceof EcsonError)) throw error;
    failed = true;
    units.push({ instanceLocation: toPointer(error.path), keywordLocation: estypeLocation(target.compiled, error.path), error: error.message });
  }
  const hooks = env.provider.schema;
  if (hooks !== undefined) {
    const before = units.length;
    converted = convertDbTypes(target.schema, converted, (dbType, value) => hooks.convertValue(dbType, value), [], units);
    failed ||= units.length > before;
  }

  if (units.length > 0) {
    if (target.validation === "strict") {
      throw new CrudError("INVALID_INPUT", `the Resource${id === undefined ? "" : ` ${id}`} does not conform to the schema of ${input.collection}: ${units[0]?.error ?? ""}`, {
        rule: "SCHEMA_STRICT",
        data: { errors: units, ...(id === undefined ? {} : { id }) },
      });
    }
    for (const unit of units) {
      ctx.warn({ code: "SCHEMA_VIOLATION", message: unit.error, instance: unit.instanceLocation, keyword: unit.keywordLocation, ...(id === undefined ? {} : { id }) });
    }
  }

  const result = (failed ? body : converted) as Resource;
  // D147.6: an owned value that was not converted is checked as any other value (FIELDS_NAMES, FIELDS_NO_PREFIXES).
  if (target.owned !== null) checkFieldNames(result, input.patch === undefined ? "INVALID_INPUT" : "INVALID_PATCH");
  if (!hasMeta) return result;
  const withMeta = { ...result };
  define(withMeta, "_meta", meta);
  return withMeta;
}
