// D159: the rendering of a View's query with the parameter values, per query format (VIEW_TEMPLATE,
// VIEW_TEMPLATE_ENCODING, VIEW_TEMPLATE_OBJECT, S72, S73, S74). A value reaches the query only encoded for its format
// (a JSON value, an UnQuery SQL literal) or as a value the Data source binds, never as raw text.
import { CrudError, isPlainObject, jsonTree, parseSearchQuery, UNQUERY_JSON, UNQUERY_SQL, type RenderedQuery, type Resource } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import type { Filter } from "@unquery/core";
import { assertNoObject, encodeJson, encodeSqlLiteral, exactTag } from "./encode.ts";
import { MAX_RENDER_TEXT, RenderLimitError, renderSegments, renderText, valueSize, type Template } from "./template.ts";
import { formatOf, supportedFormats, templateOf } from "./writes.ts";

/** What a View's query renders to: an UnQuery filter (null without `query`), or a native query in a declared format. */
export type Rendered = { readonly filter: Filter | null } | { readonly native: { readonly format: string; readonly query: RenderedQuery } };

/** The value of a dotted tag name in the parameter values (own members only), undefined when missing. */
function lookup(values: Readonly<Record<string, unknown>>, name: string): unknown {
  if (name === ".") return values;
  let current: unknown = values;
  for (const part of name.split(".")) {
    if (current === null || typeof current !== "object" || Array.isArray(current) || !Object.hasOwn(current, part)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/**
 * VIEW_TEMPLATE_OBJECT: each string of the object that is exactly one interpolation tag becomes the value with its type;
 * other strings and every key stay as they are. A tag without a value is INVALID_INPUT (S72); `null` is a value. A
 * plain-object value, also inside a list, is VIEW_TEMPLATE_ENCODING (S82), in UnQuery JSON and native object queries.
 * The inserted values together count against the text budget of the templates by `valueSize` (S86).
 */
function replaceTags(value: unknown, values: Readonly<Record<string, unknown>>, budget: { left: number } = { left: MAX_RENDER_TEXT }): unknown {
  if (typeof value === "string") {
    const name = exactTag(value);
    if (name === null) return value;
    const found = lookup(values, name);
    if (found === undefined) throw new CrudError("INVALID_INPUT", `the parameter ${name} of the query has no value`, { rule: "VIEW_TEMPLATE_OBJECT", data: { parameter: name } });
    budget.left -= valueSize(found, budget.left); // S86: each inserted value counts by size, so many tags of a large value stop early
    if (budget.left < 0) throw new RenderLimitError(`the inserted values exceed ${MAX_RENDER_TEXT} characters`);
    assertNoObject(found); // S82: the provider cannot tell an inserted object from the query's own structure
    return found;
  }
  if (Array.isArray(value)) return value.map((element) => replaceTags(element, values, budget));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    Object.defineProperty(out, key, { value: replaceTags(value[key], values, budget), writable: true, enumerable: true, configurable: true });
  }
  return out;
}

/** A string query's template; a query of another type (a View stored without the checks of D160) is VIEW_QUERY. */
function stringTemplate(query: unknown, format: string): Template {
  if (typeof query !== "string") throw new CrudError("INVALID_INPUT", `a query in ${format} must be a string`, { rule: "VIEW_QUERY" });
  return templateOf(query);
}

/**
 * Parses the rendered query. An invalid one is the View's query, never the Client's Search Query: the core's
 * INVALID_INPUT (SUB_SEARCH_QUERY) becomes rule VIEW_QUERY with `data.view`, keeping `data.unqueryCode` (D159). Other
 * failures (UNSUPPORTED operators, SEARCH_QUERY_UNQUERY) keep the core's mapping.
 */
function parse(view: Resource, format: string, text: string, codec: Codec): Filter {
  try {
    return parseSearchQuery({ format, text }, { ecson: codec });
  } catch (error) {
    if (!(error instanceof CrudError) || error.code !== "INVALID_INPUT" || error.rule !== "SUB_SEARCH_QUERY") throw error;
    const detail = error.message.replace(/^invalid Search Query: /, "");
    throw new CrudError("INVALID_INPUT", `the rendered query of the View ${String(view._id)} is not valid: ${detail}`, { rule: "VIEW_QUERY", data: { ...error.data, view: view._id }, cause: error });
  }
}

/**
 * D159: renders the query of `view` with the converted parameter values. No `query`: no filter (VIEW_QUERY). UnQuery
 * JSON: an object by exact-tag replacement, a string with every value JSON-encoded; UnQuery SQL: every value as a
 * literal, a list only after IN or NOT IN (S84); both then parsed with the Server's codec. A native format the data
 * provider declares (`nativeFormats`): a string to text segments and bound values, an object by exact-tag replacement
 * with host values (S74); any other format, also one the provider no longer declares, is NEGOTIATION (VIEW_QUERY_FORMAT). A rendering past the template
 * budget is INVALID_INPUT, rule VIEW_TEMPLATE, with `data.view` (S86).
 */
export function renderQuery(view: Resource, values: Readonly<Record<string, unknown>>, codec: Codec, nativeFormats: readonly string[]): Rendered {
  try {
    return renderUnbounded(view, values, codec, nativeFormats);
  } catch (error) {
    if (!(error instanceof RenderLimitError)) throw error;
    // S86: a rendering past its budget (sections over lists multiply the output) fails fast instead of exhausting memory.
    throw new CrudError("INVALID_INPUT", `the query of the View ${String(view._id)} cannot be rendered with these values: ${error.message}`, { rule: "VIEW_TEMPLATE", data: { view: view._id }, cause: error });
  }
}

function renderUnbounded(view: Resource, values: Readonly<Record<string, unknown>>, codec: Codec, nativeFormats: readonly string[]): Rendered {
  if (!Object.hasOwn(view, "query") || view.query === undefined) return { filter: null };
  const query = view.query;
  const format = formatOf(view);
  if (format === UNQUERY_JSON) {
    if (isPlainObject(query)) return { filter: parse(view, format, JSON.stringify(jsonTree(replaceTags(query, values), codec)), codec) };
    return { filter: parse(view, format, renderText(stringTemplate(query, format), values, (value) => encodeJson(value, codec)), codec) };
  }
  if (format === UNQUERY_SQL) return { filter: parse(view, format, renderText(stringTemplate(query, format), values, (value, _tag, tail) => encodeSqlLiteral(value, tail)), codec) };
  if (!nativeFormats.includes(format)) {
    throw new CrudError("NEGOTIATION", `the query format ${format} is not supported`, { rule: "VIEW_QUERY_FORMAT", data: { supported: supportedFormats(nativeFormats) } });
  }
  const rendered: RenderedQuery =
    typeof query === "string" ? { kind: "text", segments: renderSegments(stringTemplate(query, format), values) } : { kind: "json", value: replaceTags(query, values) };
  return { native: { format, query: rendered } };
}
