// D147: validation and conversion of the Resources written to a data Collection with a registered schema
// (SCHEMA_VALIDATE_WRITES, SCHEMA_ESTYPE_VALIDATE, SCHEMA_VALUE_CONVERSION, SCHEMA_VALUE_NO_ESTYPE, SCHEMA_STRICT,
// SCHEMA_LENIENT, SCHEMA_REF_COLLECTION, SCHEMA_VIOLATION_DETAILS; S64 to S67).
import { checkFieldNames, CrudError, isPlainObject, isSlug, jsonTree, type BeforeWriteInput, type HookCtx, type OwnedValues, type Representation, type Resource } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { compile, toPointer, type Path, type Schema } from "@estype/core";
import { SCHEMA_COLLECTION, type SchemaEnv } from "./collection.ts";
import { createCollectingConverter, type CollectingConverter } from "./convert.ts";
import { ownedValues, patternTest, type PatternTest } from "./owned.ts";
import { registeredSchema } from "./reads.ts";
import { branchingRecursion } from "./recursion.ts";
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
  readonly convert: CollectingConverter;
  /** `patternProperties` matching with the engine of the validator (D143 amended). */
  readonly matches: PatternTest;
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

/** A schema prepared for `check`: compiled by ESType and by the validator, with its converter (throws for a schema they refuse). */
function prepare(schema: Schema, validator: SchemaValidator, codec: Codec, validation: "strict" | "lenient"): Registered {
  const matches = patternTest(validator.regExp);
  const compiled = compile(schema);
  // D326: a schema stored before the write-time check, seeded, or a View's `params` (checked again at each execution).
  const problem = branchingRecursion(schema) ?? branchingRecursion(compiled);
  if (problem !== null) throw new Error(`the schema's recursion branches at ${problem.location || "the root"} (SCHEMA_RECURSION_BRANCHING)`);
  return {
    validation,
    schema,
    compiled,
    validate: validator.compile(compiled),
    convert: createCollectingConverter(schema, { codec, matches }),
    matches,
    owned: ownedValues(schema, matches),
    refCollection: hasMember(schema, "refCollection"),
  };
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
    try {
      prepared = prepare(schema, validator, env.codec, resource.validation === "strict" ? "strict" : "lenient");
    } catch (error) {
      // D147 amended: a schema stored before D143 compiled it at write time, seeded, or that a custom validator refuses.
      // The Server is at fault, not the Client's Resource; nothing is written.
      throw new CrudError("INTERNAL", `the registered schema of ${collection} cannot be compiled, so no Resource of it can be validated`, {
        rule: "SCHEMA_VALIDATE_WRITES",
        cause: error,
      });
    }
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
function estypeLocation(compiled: Schema, path: Path, matches: PatternTest): string {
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

/**
 * D147.3 (SCHEMA_VALUE_CONVERSION, S64, S66): the ESType conversion of `body`, one unit per value that cannot be
 * converted, each such value kept as received and every other value converted. D147 amended: one pass of the collecting
 * converter, linear in the size of the body whatever the number of failures; a path is reported once.
 */
function convertEach(target: Registered, body: Record<string, unknown>, units: OutputUnit[]): unknown {
  const { value, failures } = target.convert(body);
  const seen = new Set<string>();
  for (const { path, error } of failures) {
    const key = JSON.stringify(path);
    if (seen.has(key)) continue;
    seen.add(key);
    units.push({ instanceLocation: toPointer(path), keywordLocation: estypeLocation(target.compiled, path, target.matches), error: error.message });
  }
  return value;
}

/** What `check` reads besides the Resource: the codec, the Representation of the Subject and the `dbType` conversion. */
interface CheckOptions {
  readonly codec: Codec;
  readonly input: Representation;
  readonly convertDbType?: (dbType: string, value: unknown) => unknown;
}

/**
 * D147.2 and D147.3 without the policy: the units of `body` against a prepared schema (validation as received, the
 * second pass of `refCollection`, then the conversion failures), and `body` converted, every value that cannot be
 * converted kept as received (S64).
 */
function check(target: Registered, body: Record<string, unknown>, options: CheckOptions): { readonly units: OutputUnit[]; readonly converted: unknown } {
  const { codec } = options;
  // D147.2: the validation tree is the value as received: a JSON tree for a plain JSON Subject, else its ECSON tree.
  const units = target.validate(options.input === "json" ? jsonTree(body, codec) : codec.encode(body));

  // D147.3: conversion of the values with `estype`, then of those with `dbType` only (each failing one left as received).
  const conversion: OutputUnit[] = [];
  let result = convertEach(target, body, conversion);
  const { convertDbType } = options;
  if (convertDbType !== undefined) result = convertDbTypes(target.schema, result, convertDbType, [], conversion);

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
  return { units, converted: result };
}

/**
 * D157.2: the validation and the conversion of D147 (items 2 and 3) of `value` against any schema, without the strict or
 * lenient policy: the validation tree (a JSON tree for `input: "json"`, the ECSON tree for `"ecson"`), the `refCollection`
 * second pass, the ESType conversion and, with `convertDbType`, the `dbType` conversion of the values without `estype`.
 * `units` is every violation; `value` is the converted copy when there is no unit, else `value` as received. Throws what
 * ESType or the validator throw for a schema they refuse: check it first with `checkSchemaDefinition`. `validateWrite`
 * runs the same steps on the registered schema, which it prepares once per operation.
 */
export function checkValue(schema: unknown, value: Resource, options: { validator: SchemaValidator; codec: Codec; input: Representation; convertDbType?: (dbType: string, value: unknown) => unknown }): { units: OutputUnit[]; value: Resource } {
  let prepared: Registered;
  try {
    prepared = prepare(schema as Schema, options.validator, options.codec, "strict");
  } catch (error) {
    // D326, as D147 amended for a registered schema: a stored schema the Server cannot use is its fault, not the value's.
    throw new CrudError("INTERNAL", "the schema of the value cannot be used to check it", { cause: error });
  }
  const { units, converted } = check(prepared, value, options);
  return { units, value: units.length === 0 ? (converted as Resource) : value };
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
  const hasMeta = Object.hasOwn(next, "_meta");
  const { _meta: meta, ...body } = next;
  const id = typeof next._id === "string" ? next._id : undefined;

  const hooks = env.provider.schema;
  const { units, converted: result } = check(target, body, {
    codec: ctx.codec,
    input: ctx.input,
    ...(hooks !== undefined ? { convertDbType: (dbType: string, value: unknown) => hooks.convertValue(dbType, value) } : {}),
  });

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
