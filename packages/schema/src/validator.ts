// D143: the validator seam of the Schema extension and its Ajv default (D5, SCHEMA_META_SCHEMA, SCHEMA_VIOLATION_DETAILS).
import { estype } from "@estype/ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, SchemaValidateFunction } from "ajv";
import { CHECK_META_SCHEMA, CHECK_SCHEMA_URI, vocabularyMetaSchema } from "./vocabulary.ts";

/**
 * SCHEMA_VIOLATION_DETAILS: an output unit of the `basic` output format of JSON Schema (Core 12.4.2): where in the
 * instance, where in the schema and what failed. `keywordLocation` is a JSON Pointer into the schema that was used.
 */
export interface OutputUnit {
  readonly instanceLocation: string;
  readonly keywordLocation: string;
  readonly error: string;
}

/**
 * D143: the validator behind the Schema extension (D5): the Server never imports a JSON Schema library for anything
 * else, so a Server can bring its own. `ajvValidator()` is the default.
 */
export interface SchemaValidator {
  /** SCHEMA_META_SCHEMA: the units of a written schema against the dialect and both vocabularies; `[]` when valid. */
  checkSchema(schema: unknown): OutputUnit[];
  /** A validation function for a schema already compiled by ESType; units of the `basic` output format, `[]` when valid. */
  compile(compiled: unknown): (instance: unknown) => OutputUnit[];
}

/** How many validation functions `ajvValidator` keeps; the oldest is removed beyond it (D143). */
const CACHE_LIMIT = 64;

/** The JSON of a value with the members of every object in order, so equal schemas have the same text. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const members = Object.keys(value)
      .sort()
      .map((name) => `${JSON.stringify(name)}:${canonicalJson((value as Record<string, unknown>)[name])}`);
    return `{${members.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** SCHEMA_VIOLATION_DETAILS: the units of Ajv errors; `schemaPath` without its `#`, duplicates removed, order kept. */
function units(errors: readonly ErrorObject[] | null | undefined): OutputUnit[] {
  const seen = new Set<string>();
  const result: OutputUnit[] = [];
  for (const error of errors ?? []) {
    const unit: OutputUnit = {
      instanceLocation: error.instancePath,
      keywordLocation: error.schemaPath.replace(/^#/, ""),
      error: error.message ?? `must pass "${error.keyword}" keyword validation`,
    };
    const key = JSON.stringify(unit);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(unit);
  }
  return result;
}

const isCollectionObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, "collection");

/**
 * SCHEMA_REF_COLLECTION: validates the plain form of a reference. A collection object, or each one of an array, has
 * `collection` equal to the keyword. URIs, Link header strings and link objects are external references and pass
 * (the keyword names an internal Collection); whether the Resource exists is not checked here.
 */
const refCollection: SchemaValidateFunction = (expected: unknown, data: unknown): boolean => {
  const items = Array.isArray(data) ? data : [data];
  const wrong = items.find((item) => isCollectionObject(item) && item.collection !== expected);
  if (wrong === undefined) return true;
  refCollection.errors = [
    { keyword: "refCollection", message: `must refer to the collection ${JSON.stringify(expected)}`, params: { refCollection: expected } },
  ];
  return false;
};

/**
 * D143: the Ajv default of `SchemaValidator`. One `Ajv2020` (`allErrors`, not strict, schemas not registered by their
 * `$id`, no logging) with the ESType plugin, the vocabulary meta-schema and the internal meta-schema of `checkSchema`;
 * the keywords `dbType` (an annotation) and `refCollection`. Validation functions are cached by the canonical JSON of
 * the compiled schema, 64 at most, the oldest removed first.
 */
export function ajvValidator(): SchemaValidator {
  const ajv = estype(new Ajv2020({ allErrors: true, strict: false, addUsedSchema: false, logger: false }));
  ajv.addKeyword({ keyword: "dbType", schemaType: "string" });
  ajv.addKeyword({ keyword: "refCollection", schemaType: "string", validate: refCollection, errors: true });
  ajv.addMetaSchema(structuredClone(vocabularyMetaSchema));
  ajv.addMetaSchema(structuredClone(CHECK_META_SCHEMA));
  const check = ajv.getSchema(CHECK_SCHEMA_URI);
  if (check === undefined) throw new Error("the meta-schema of the Schema extension is not registered");

  const cache = new Map<string, { schema: object; validate: (instance: unknown) => OutputUnit[] }>();

  return {
    checkSchema(schema) {
      check(schema);
      return units(check.errors);
    },
    compile(compiled) {
      const key = canonicalJson(compiled);
      const cached = cache.get(key);
      if (cached !== undefined) return cached.validate;
      // A copy, so that a later change of the caller's schema never reaches the function (nor the Ajv cache key).
      const schema = JSON.parse(key) as object;
      const fn = ajv.compile(schema);
      const validate = (instance: unknown): OutputUnit[] => (fn(instance) ? [] : units(fn.errors));
      cache.set(key, { schema, validate });
      if (cache.size > CACHE_LIMIT) {
        const [oldest] = cache.keys();
        if (oldest !== undefined) {
          ajv.removeSchema(cache.get(oldest)?.schema);
          cache.delete(oldest);
        }
      }
      return validate;
    },
  };
}
