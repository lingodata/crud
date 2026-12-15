export { schema, SCHEMA_VERSION } from "./schema.ts";
export type { SchemaOptions } from "./schema.ts";
export { ajvValidator, defaultRegExp } from "./validator.ts";
export type { AjvValidatorOptions, OutputUnit, RegExpEngine, RegExpLike, SchemaValidator } from "./validator.ts";
export { META_SCHEMA_URI, SUPPORTED_DIALECTS, VOCABULARY_URI, vocabularyMetaSchema } from "./vocabulary.ts";
export { checkSchemaDefinition } from "./writes.ts";
export { checkValue } from "./validate.ts";
export { conformance } from "./conformance.ts";
export { checkCollations, declaresCollation, resolveCollation } from "./collation.ts";
