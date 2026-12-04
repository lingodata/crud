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

/** A compiled regular expression: only `test` is used. */
export interface RegExpLike {
  test(text: string): boolean;
}

/**
 * D143 amended: a regular expression engine, `(pattern, flags) => RegExpLike`, the shape of Ajv's `code.regExp`. It
 * throws for a pattern it cannot compile. The patterns come from the schemas Clients write (`pattern`,
 * `patternProperties`), so a linear engine (for example `re2`) keeps a backtracking pattern from blocking the Server.
 */
export type RegExpEngine = (pattern: string, flags: string) => RegExpLike;

/** The engine of ECMAScript, `new RegExp(pattern, flags)`: backtracking. */
export const defaultRegExp: RegExpEngine = (pattern, flags) => new RegExp(pattern, flags);

/**
 * D143: the validator behind the Schema extension (D5): the Server never imports a JSON Schema library for anything
 * else, so a Server can bring its own. `ajvValidator()` is the default.
 */
export interface SchemaValidator {
  /** SCHEMA_META_SCHEMA: the units of a written schema against the dialect and both vocabularies; `[]` when valid. */
  checkSchema(schema: unknown): OutputUnit[];
  /**
   * A validation function for a schema already compiled by ESType; units of the `basic` output format, `[]` when valid.
   * Throws for a schema it cannot compile: a written schema is then refused (SCHEMA_META_SCHEMA, D143 amended).
   */
  compile(compiled: unknown): (instance: unknown) => OutputUnit[];
  /**
   * D143 amended: the regular expression engine of the validator; the extension matches `patternProperties` with it
   * too (owned values, conversion). Default `defaultRegExp`.
   */
  readonly regExp?: RegExpEngine;
}

/** Options of `ajvValidator` (D143 amended). */
export interface AjvValidatorOptions {
  /** The regular expression engine for `pattern` and `patternProperties`, given to Ajv as `code.regExp`; default `defaultRegExp`. */
  readonly regExp?: RegExpEngine;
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

/** The shape of Ajv's `code.regExp` (not exported by Ajv): an engine with the `code` of standalone output. */
type AjvRegExpEngine = RegExpEngine & { code: string };

/** Ajv's `code.regExp`: the engine, with a `toString` per source (Ajv shares compiled expressions by it) and `code`. */
function ajvRegExp(engine: RegExpEngine): AjvRegExpEngine {
  const wrapped = (pattern: string, flags: string): RegExpLike => {
    const re = engine(pattern, flags);
    const like: RegExpLike & { toString(): string } = { test: (text) => re.test(text), toString: () => `/${pattern}/${flags}` };
    return like;
  };
  return Object.assign(wrapped, { code: "regExp" });
}

/**
 * D143: the Ajv default of `SchemaValidator`. One `Ajv2020` (`allErrors`, not strict, schemas not registered by their
 * `$id`, no logging, own properties only so that `required: ["__proto__"]` holds) with the ESType plugin, the vocabulary
 * meta-schema and the internal meta-schema of `checkSchema`; the keywords `dbType` (an annotation) and `refCollection`.
 * Validation functions are cached by the canonical JSON of the compiled schema, 64 at most, the oldest removed first.
 * D143 amended: `options.regExp` is the engine of `pattern` and `patternProperties`.
 */
export function ajvValidator(options: AjvValidatorOptions = {}): SchemaValidator {
  const regExp = options.regExp ?? defaultRegExp;
  if (typeof regExp !== "function") throw new TypeError("ajvValidator(): regExp must be a function (pattern, flags) => RegExpLike");
  const code = options.regExp === undefined ? {} : { code: { regExp: ajvRegExp(regExp) } };
  const ajv = estype(new Ajv2020({ allErrors: true, strict: false, addUsedSchema: false, logger: false, ownProperties: true, ...code }));
  ajv.addKeyword({ keyword: "dbType", schemaType: "string" });
  ajv.addKeyword({ keyword: "refCollection", schemaType: "string", validate: refCollection, errors: true });
  ajv.addMetaSchema(structuredClone(vocabularyMetaSchema));
  ajv.addMetaSchema(structuredClone(CHECK_META_SCHEMA));
  const check = ajv.getSchema(CHECK_SCHEMA_URI);
  if (check === undefined) throw new Error("the meta-schema of the Schema extension is not registered");

  const cache = new Map<string, { schema: unknown; validate: (instance: unknown) => OutputUnit[] }>();
  // Removes a schema from Ajv's cache. `removeSchema` also removes what is registered under the root `$id` of the
  // removed schema (through the ESType plugin, of its compiled form); the schemas of this validator are never
  // registered by `$id`, so what is there (a meta-schema, the definitions document) is put back. A boolean schema has
  // nothing to remove.
  const forget = (schema: unknown): void => {
    if (typeof schema !== "object" || schema === null) return;
    const id = (schema as { $id?: unknown }).$id;
    const keys = typeof id === "string" ? [id, id.replace(/#$/, "")] : [];
    const saved = keys.map((key) => [key, ajv.schemas[key], ajv.refs[key]] as const);
    ajv.removeSchema(schema);
    for (const [key, registered, ref] of saved) {
      if (registered !== undefined) ajv.schemas[key] = registered;
      if (ref !== undefined) ajv.refs[key] = ref;
    }
  };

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
      const schema = JSON.parse(key) as unknown;
      let fn: ReturnType<typeof ajv.compile>;
      try {
        fn = ajv.compile(schema as object | boolean);
      } catch (error) {
        forget(schema); // Ajv keeps the schema of a failed compilation
        throw error;
      }
      const validate = (instance: unknown): OutputUnit[] => (fn(instance) ? [] : units(fn.errors));
      cache.set(key, { schema, validate });
      if (cache.size > CACHE_LIMIT) {
        const [oldest] = cache.keys();
        if (oldest !== undefined) {
          const evicted = cache.get(oldest)?.schema;
          if (evicted !== undefined) forget(evicted);
          cache.delete(oldest);
        }
      }
      return validate;
    },
    regExp,
  };
}
