// MCP_TOOLS_USER_TEXT (D327): what `tools/list` keeps of a schema a Client wrote (a View's `params`, the compiled schema
// of a Collection). The tool list goes into the context of every model that uses the Server, so annotations written by
// whoever can write a View or a schema (`title`, `description`, `examples`, `default`, `$comment`, and any keyword of
// another vocabulary) would reach those models as instructions. By default only the keywords of JSON Schema 2020-12 that
// identify, apply or constrain are kept: the tool still declares every argument and the values it accepts.
import { isPlainObject } from "@crud-api/core";

/** Keywords whose value is one schema. */
const SCHEMA_KEYWORDS = new Set(["not", "if", "then", "else", "items", "contains", "additionalProperties", "propertyNames", "unevaluatedItems", "unevaluatedProperties", "contentSchema"]);
/** Keywords whose value is an array of schemas. */
const SCHEMA_ARRAYS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
/** Keywords whose value maps names (written by the Client, kept: they are the arguments) to schemas. */
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "dependentSchemas", "$defs"]);
/** Keywords kept with their value as is: identifiers, references and assertions. */
const VALUE_KEYWORDS = new Set([
  "$schema", "$id", "$ref", "$dynamicRef", "$anchor", "$dynamicAnchor", "$vocabulary",
  "type", "enum", "const", "multipleOf", "maximum", "exclusiveMaximum", "minimum", "exclusiveMinimum",
  "maxLength", "minLength", "pattern", "maxItems", "minItems", "uniqueItems", "maxContains", "minContains",
  "maxProperties", "minProperties", "required", "dependentRequired", "format", "contentEncoding", "contentMediaType",
  "readOnly", "writeOnly", "deprecated",
]);

/** A copy of `schema` without annotations or keywords of other vocabularies; a boolean schema stays as is. */
export function withoutUserText(schema: unknown): unknown {
  if (!isPlainObject(schema)) return schema;
  const kept: Record<string, unknown> = {};
  for (const [keyword, value] of Object.entries(schema)) {
    if (SCHEMA_KEYWORDS.has(keyword)) kept[keyword] = withoutUserText(value);
    else if (SCHEMA_ARRAYS.has(keyword)) kept[keyword] = Array.isArray(value) ? value.map(withoutUserText) : value;
    else if (SCHEMA_MAPS.has(keyword)) kept[keyword] = isPlainObject(value) ? Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, withoutUserText(sub)])) : value;
    else if (VALUE_KEYWORDS.has(keyword)) kept[keyword] = value;
  }
  return kept;
}
