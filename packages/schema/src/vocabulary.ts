// The CRUD Schema vocabulary (SCHEMA_VOCABULARY, section 1.4) and the meta-schemas built from it (SCHEMA_META_SCHEMA, D142).
import { DIALECT_URI, META_SCHEMA_URI as ESTYPE_META_SCHEMA_URI } from "@estype/core";

/** SCHEMA_VOCABULARY: URI of the vocabulary of the keywords `refCollection` and `dbType` (provisional). */
export const VOCABULARY_URI = "https://lingodata.dev/crud/schema/vocab/0.1";

/** SCHEMA_VOCABULARY: URI of the meta-schema of the vocabulary (provisional). */
export const META_SCHEMA_URI = "https://lingodata.dev/crud/schema/meta/0.1";

/** The 2020-12 meta-schema, the dialect of a `schema` without `$schema` (SCHEMA_DIALECT). */
export const JSON_SCHEMA_2020_12 = "https://json-schema.org/draft/2020-12/schema";

/** SCHEMA_DIALECT: the dialects a Server accepts in `$schema`, JSON Schema 2020-12 and the ESType dialect (D142). */
export const SUPPORTED_DIALECTS: readonly string[] = Object.freeze([JSON_SCHEMA_2020_12, DIALECT_URI]);

/** `$id` of the internal meta-schema that `checkSchema` validates against (not a published URI). */
export const CHECK_SCHEMA_URI = "urn:crud-api:schema:check";

/** A Slug of Base section 2.6 (COLLECTION_SLUG), as the pattern of a meta-schema. */
const SLUG_PATTERN = "^[a-zA-Z0-9_-]+$";

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const member of Object.values(value)) deepFreeze(member);
  }
  return value;
}

/**
 * SCHEMA_VOCABULARY, SCHEMA_META_SCHEMA, SCHEMA_REF_COLLECTION, SCHEMA_COLLATION: the meta-schema of the vocabulary.
 * `refCollection` is a Slug, `dbType` and `collation` non-empty strings. Like the ESType vocabulary meta-schema it is meant to be combined with the
 * dialect through `$dynamicAnchor: "meta"` (see `CHECK_META_SCHEMA`), and declares the vocabulary with `false` so that a
 * validator that does not know it still processes the schemas that use it (JSON Schema Core 8.1.2).
 */
export const vocabularyMetaSchema: Readonly<Record<string, unknown>> = deepFreeze({
  $schema: JSON_SCHEMA_2020_12,
  $id: META_SCHEMA_URI,
  $vocabulary: { [VOCABULARY_URI]: false },
  $dynamicAnchor: "meta",
  title: "CRUD Schema vocabulary meta-schema",
  type: ["object", "boolean"],
  properties: {
    refCollection: { type: "string", pattern: SLUG_PATTERN },
    dbType: { type: "string", minLength: 1 },
    // SCHEMA_COLLATION (Schema 0.3.0, D270): a UnQuery named collation or a native name, at the root or on a Field.
    collation: { type: "string", minLength: 1 },
  },
});

/**
 * D143, SCHEMA_META_SCHEMA: the meta-schema `checkSchema` validates a written `schema` against. Every subschema is
 * checked against 2020-12 and both vocabularies, because the three schemas it combines reach their subschemas with
 * `$dynamicRef: "#meta"`, which resolves to this one (the dynamic anchor of the outermost schema).
 */
export const CHECK_META_SCHEMA: Readonly<Record<string, unknown>> = deepFreeze({
  $schema: JSON_SCHEMA_2020_12,
  $id: CHECK_SCHEMA_URI,
  $dynamicAnchor: "meta",
  title: "JSON Schema 2020-12 with the ESType and CRUD Schema vocabularies",
  allOf: [{ $ref: JSON_SCHEMA_2020_12 }, { $ref: ESTYPE_META_SCHEMA_URI }, { $ref: META_SCHEMA_URI }],
});
