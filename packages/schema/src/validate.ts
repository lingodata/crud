// D147: validation and conversion of the Resources written to a data Collection with a registered schema
// (SCHEMA_VALIDATE_WRITES, SCHEMA_ESTYPE_VALIDATE, SCHEMA_VALUE_CONVERSION, SCHEMA_VALUE_NO_ESTYPE, SCHEMA_STRICT,
// SCHEMA_LENIENT, SCHEMA_REF_COLLECTION, SCHEMA_VIOLATION_DETAILS; S64 to S67).
import { checkFieldNames, CrudError, isPlainObject, isSlug, type BeforeWriteInput, type HookCtx, type OwnedValues, type Resource } from "@crud-api/core";
import { EcsonError } from "@ecson/core";
import { compile, EstypeError, toPointer, type Path, type Schema } from "@estype/core";
import { createConverter, type Converter } from "@estype/core/convert";
import { SCHEMA_COLLECTION, type SchemaEnv } from "./collection.ts";
import { jsonTree } from "./json-tree.ts";
import { matches, ownedValues } from "./owned.ts";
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
 * subschema with `estype` reached by following `properties`, `patternProperties` (the first matching pattern),
 * `additionalProperties`, `prefixItems` and `items` from the instance path, plus `/estype`; where the path leaves those
 * keywords (a `$ref`, an `anyOf`), the last subschema reached, without `/estype`.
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
      const pattern = isPlainObject(node.patternProperties) ? Object.keys(node.patternProperties).find((p) => matches(p, segment)) : undefined;
      if (pattern !== undefined) {
        segments.push("patternProperties", pattern);
        node = (node.patternProperties as Record<string, unknown>)[pattern];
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

/** The value at `path` (Field names and array indexes) inside `root`, or undefined. */
function valueAt(root: unknown, path: Path): unknown {
  let node = root;
  for (const segment of path) {
    if (Array.isArray(node) && typeof segment === "number") node = node[segment];
    else if (isPlainObject(node) && typeof segment === "string" && Object.hasOwn(node, segment)) node = node[segment];
    else return undefined;
  }
  return node;
}

/** A copy of `root` with `value` at `path`, new objects and arrays along the path only; `root` is never changed. */
function withValueAt(root: unknown, path: Path, value: unknown): unknown {
  if (path.length === 0) return value;
  const [head, ...rest] = path;
  if (Array.isArray(root) && typeof head === "number" && head < root.length) {
    const copy = [...root];
    copy[head] = withValueAt(root[head], rest, value);
    return copy;
  }
  if (isPlainObject(root) && typeof head === "string" && Object.hasOwn(root, head)) {
    const copy = { ...root };
    define(copy, head, withValueAt(root[head], rest, value));
    return copy;
  }
  return root;
}

/**
 * D147.3 (SCHEMA_VALUE_CONVERSION, S64, S66): the ESType conversion of `body`, one unit per value that cannot be
 * converted. The converter stops at the first failure, so that value is set aside (replaced with `null`, which converts
 * to itself) and the conversion runs again until it succeeds; the values that failed are then put back as received, so
 * every other value is stored converted.
 */
function convertEach(target: Registered, body: Record<string, unknown>, units: OutputUnit[]): unknown {
  let working: unknown = body;
  const failed: Path[] = [];
  const seen = new Set<string>();
  for (;;) {
    let converted: unknown;
    try {
      converted = target.convert(working);
    } catch (error) {
      if (!(error instanceof EstypeError) && !(error instanceof EcsonError)) throw error;
      const path: Path = [...error.path];
      const key = JSON.stringify(path);
      if (!seen.has(key)) units.push({ instanceLocation: toPointer(path), keywordLocation: estypeLocation(target.compiled, path), error: error.message });
      // The Resource itself, or a value that fails again once set aside: nothing more can be converted.
      if (path.length === 0 || seen.has(key)) return body;
      seen.add(key);
      failed.push(path);
      working = withValueAt(working, path, null);
      continue;
    }
    return failed.reduce((result, path) => withValueAt(result, path, valueAt(body, path)), converted);
  }
}

/**
 * D147: `beforeWrite` on a data Collection with a registered schema. The Resource, without `_meta`
 * (SCHEMA_VALIDATE_WRITES), is validated as received (SCHEMA_ESTYPE_VALIDATE) against the schema compiled by ESType,
 * then converted (SCHEMA_VALUE_CONVERSION, SCHEMA_VALUE_NO_ESTYPE). `strict`: any unit fails the write with
 * INVALID_INPUT (SCHEMA_STRICT); `lenient`: one SCHEMA_VIOLATION Warning per unit (SCHEMA_LENIENT, S67), and every
 * value is written converted, except those that cannot be, which are written as received (S64). Without a registered
 * schema: unchanged.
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

  // D147.3: conversion of the values with `estype`, then of those with `dbType` only (each failing one left as received).
  const conversion: OutputUnit[] = [];
  let result = convertEach(target, body, conversion);
  const hooks = env.provider.schema;
  if (hooks !== undefined) result = convertDbTypes(target.schema, result, (dbType, value) => hooks.convertValue(dbType, value), [], conversion);

  if (target.refCollection) {
    // SCHEMA_REF_COLLECTION, S65: `refCollection` sits in the plain branch of the compiled schema, so every reference is
    // checked through the plain form of the converted value, whatever form it arrived in (a `{ "$rel": ... }` of a plain
    // JSON body is a `Rel` once converted); a value that could not be converted is checked as received.
    const seen = new Set(units.map(unitKey));
    for (const unit of target.validate(codec.toPlain(result))) {
      if (unit.keywordLocation.endsWith("/refCollection") && !seen.has(unitKey(unit))) {
        seen.add(unitKey(unit));
        units.push(unit);
      }
    }
  }
  units.push(...conversion);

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

  const written = result as Resource;
  // D147.6: an owned value that was not converted is checked as any other value (FIELDS_NAMES, FIELDS_NO_PREFIXES).
  if (target.owned !== null) checkFieldNames(written, input.patch === undefined ? "INVALID_INPUT" : "INVALID_PATCH");
  if (!hasMeta) return written;
  const withMeta = { ...written };
  define(withMeta, "_meta", meta);
  return withMeta;
}
