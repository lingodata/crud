// Writes (D160): the checks and the stored form of a View Resource, the configuration Views that refuse writes
// (VIEW_WRITE_UNSUPPORTED) and the data side of VIEW_ID_CONFLICT.
import {
  CrudError,
  isPlainObject,
  isSlug,
  jsonTree,
  parseFieldList,
  parseSearchQuery,
  UNQUERY_JSON,
  UNQUERY_SQL,
  viewQueryFormats,
  type BeforeWriteInput,
  type FieldListItem,
  type HookCtx,
  type OwnedValues,
  type PreconditionInput,
  type Provider,
  type RenderedQuery,
  type Resource,
  type SortPath,
} from "@crud-api/core";
import { checkSchemaDefinition, type SchemaValidator } from "@crud-api/schema";
import type { Codec, JsonValue } from "@ecson/core";
import { assertNameFree, slugOf, viewNames, type ViewsEnv } from "./collection.ts";
import { exactTag } from "./encode.ts";
import { parseTemplate, placeholderSegments, renderText, TemplateError, type Template } from "./template.ts";

/** VIEW_RESOURCE_FIELDS: the Fields of a View Resource (`_meta` is Metadata's). */
const FIELDS: ReadonlySet<string> = new Set(["_id", "description", "query", "queryFormat", "sort", "fields", "params", "schema", "_meta"]);

/** D160: on `<slug>/@views` the extension reads `params`, `schema` and `query` itself (`$schema`, `@gte` are not FIELDS_NO_PREFIXES). */
export const ownsViewValues: OwnedValues = (path) => path[0] === "params" || path[0] === "schema" || path[0] === "query";

/** What checking a View needs besides the Resource. */
export interface ViewCheck {
  readonly codec: Codec;
  readonly validator: SchemaValidator;
  /** The native query formats the data provider declares for Views (`queryFormats` and `viewFormats`). */
  readonly formats: readonly string[];
  /** VIEW_QUERY_READ_ONLY: the data provider's `checkViewQuery`, when it has one (`readOnlyCheck`). */
  readonly checkQuery?: (format: string, query: RenderedQuery) => void;
}

/** VIEW_QUERY_READ_ONLY (S110): the write-time check of native queries of `provider`, undefined when it has none. */
export function readOnlyCheck(provider: Provider): ViewCheck["checkQuery"] {
  const hook = provider.checkViewQuery;
  return hook === undefined ? undefined : (format, query) => hook.call(provider, format, query);
}

/** VIEW_QUERY_FORMAT: the formats a View may have, UnQuery first. */
export const supportedFormats = (formats: readonly string[]): string[] => [UNQUERY_JSON, UNQUERY_SQL, ...formats];

/** VIEW_QUERY_FORMAT: the format of a View's query, UnQuery JSON by default (an object `query`). */
export const formatOf = (view: Resource): string => (typeof view.queryFormat === "string" ? view.queryFormat : UNQUERY_JSON);

/** VIEW_TEMPLATE: the parsed template of a string query; a template Mustache refuses is INVALID_INPUT with `data.offset`. */
export function templateOf(query: string): Template {
  try {
    return parseTemplate(query);
  } catch (error) {
    if (!(error instanceof TemplateError)) throw error;
    throw new CrudError("INVALID_INPUT", `the query is not a valid Mustache template: ${error.message}`, { rule: "VIEW_TEMPLATE", data: { offset: error.offset }, cause: error });
  }
}

/** VIEW_SORT_FIELDS: `sort` (with indexes, SORTING_ARRAY_PATH) or `fields` of a View as a field list (Base 3.3.1). */
export function fieldListOf(value: unknown, name: "sort" | "fields"): FieldListItem<SortPath>[] {
  try {
    return parseFieldList(value as string | string[], { target: name, indexes: name === "sort" });
  } catch (error) {
    if (!(error instanceof CrudError)) throw error;
    throw new CrudError("INVALID_INPUT", `${name} of a View must be a field list: ${error.message}`, { rule: "VIEW_SORT_FIELDS", cause: error });
  }
}

/** True when some string value (not a key) of the JSON tree is exactly one interpolation tag (VIEW_TEMPLATE_OBJECT). */
function hasExactTag(value: unknown): boolean {
  if (typeof value === "string") return exactTag(value) !== null;
  if (Array.isArray(value)) return value.some(hasExactTag);
  return isPlainObject(value) && Object.values(value).some(hasExactTag);
}

/** VIEW_DEFINITION_VALIDATE, VIEW_PARAMS: a failure about `params` or `schema` names the Field in `data.field`. */
function withField<T>(field: "params" | "schema", fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (!(error instanceof CrudError)) throw error;
    throw new CrudError(error.code, error.message, {
      ...(error.rule !== undefined ? { rule: error.rule } : {}),
      ...(error.target !== undefined ? { target: error.target } : {}),
      data: { ...error.data, field },
      cause: error,
    });
  }
}

/** VIEW_PARAMS: `params` is a schema of type `object` whose parameter names are Slugs, `required` naming declared ones, each `default` valid ECSON. */
function checkParams(params: unknown, codec: Codec): void {
  const fail = (message: string): never => {
    throw new CrudError("INVALID_INPUT", message, { rule: "VIEW_PARAMS" });
  };
  if (!isPlainObject(params) || params.type !== "object") fail("params must be a JSON Schema of type object");
  const schema = params as Record<string, unknown>;
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  for (const name of Object.keys(properties)) if (!isSlug(name)) fail(`the parameter name ${JSON.stringify(name)} is not a Slug`);
  for (const name of Array.isArray(schema.required) ? schema.required : []) {
    if (typeof name !== "string" || !Object.hasOwn(properties, name)) fail(`required names the undeclared parameter ${JSON.stringify(name)}`);
  }
  // A `default` is decoded at execution (D161): one that is not a valid ECSON value is refused now, not INTERNAL then.
  for (const [name, property] of Object.entries(properties)) {
    if (!isPlainObject(property) || !Object.hasOwn(property, "default")) continue;
    try {
      codec.decode(property.default as JsonValue);
    } catch (error) {
      fail(`the default of the parameter ${name} is not a valid ECSON value: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** UnQuery without tags (VIEW_QUERY): the query is parsed now, since rendering cannot change it. */
function parseUntagged(format: string, text: string, codec: Codec): void {
  try {
    parseSearchQuery({ format, text }, { ecson: codec });
  } catch (error) {
    if (!(error instanceof CrudError)) throw error;
    throw new CrudError("INVALID_INPUT", `the query is not a valid Search Query: ${error.message}`, { rule: "VIEW_QUERY", cause: error });
  }
}

/** Sets an own enumerable member (as an assignment would, but never through a setter). */
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/** An object query with every string that is exactly one interpolation tag replaced by `null` (the placeholder value). */
function nullTags(value: unknown): unknown {
  if (typeof value === "string") return exactTag(value) === null ? value : null;
  if (Array.isArray(value)) return value.map(nullTags);
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) define(out, key, nullTags(value[key]));
  return out;
}

/**
 * VIEW_QUERY_READ_ONLY (S110): a native query the data provider cannot guarantee to be read-only is UNSUPPORTED when the
 * View is written. The provider's `checkViewQuery` sees renderings with a placeholder at every tag: for a text template,
 * the one without any section (inverted sections rendered, as with no data) and the one with every section rendered once
 * (inverted ones left out); for an object query, the query with its exact tags as `null`. Only its UNSUPPORTED refusal is
 * passed on: any other CrudError (a rendering it cannot parse, a value-dependent problem) is left to the execution,
 * which checks the rendered query again (D160: native queries are not parsed at write time).
 */
function checkReadOnly(check: ViewCheck, format: string, query: { readonly template: Template } | { readonly tree: unknown }): void {
  const hook = check.checkQuery;
  if (hook === undefined) return;
  const renderings: RenderedQuery[] = [];
  if ("template" in query) {
    const minimal = placeholderSegments(query.template, "minimal");
    const maximal = placeholderSegments(query.template, "maximal");
    renderings.push({ kind: "text", segments: minimal });
    if (JSON.stringify(maximal) !== JSON.stringify(minimal)) renderings.push({ kind: "text", segments: maximal });
  } else {
    renderings.push({ kind: "json", value: nullTags(query.tree) });
  }
  for (const rendering of renderings) {
    try {
      hook(format, rendering);
    } catch (error) {
      if (error instanceof CrudError && error.code !== "UNSUPPORTED") continue;
      throw error;
    }
  }
}

/**
 * D160, in this order: `_id` given (VIEW_RESOURCE_FIELDS) and a Slug (VIEW_SLUG), no other Field and a string
 * `description` (VIEW_RESOURCE_FIELDS), `query` (VIEW_QUERY), `queryFormat` and its support (VIEW_QUERY_FORMAT, S76),
 * the template (VIEW_TEMPLATE), an UnQuery query without tags (VIEW_QUERY), a native query the data provider cannot
 * guarantee to be read-only (VIEW_QUERY_READ_ONLY, S110, `checkReadOnly`), `sort` and `fields` (VIEW_SORT_FIELDS),
 * `params` (VIEW_DEFINITION_VALIDATE, VIEW_PARAMS) and `schema` (VIEW_DEFINITION_VALIDATE). Returns the View as stored:
 * `params`, `schema` and an object `query` as JSON trees. Synchronous, so that configuration Views are checked in
 * `attach` exactly as written ones (D156). Every invalid View is INVALID_INPUT, also one a patch produced (Views
 * section 1.6; Base PATCH_RESULT covers only Resource validity, which the core checks before this hook).
 */
export function normalizeView(next: Resource, check: ViewCheck): Resource {
  const { codec, validator } = check;
  // VIEW_RESOURCE_FIELDS: the name is always the Client's (the core never generates it), so a missing one is INVALID_INPUT.
  if (!Object.hasOwn(next, "_id") || next._id === undefined) throw new CrudError("INVALID_INPUT", "a View needs its _id, the View name", { rule: "VIEW_RESOURCE_FIELDS" });
  const id = next._id;
  if (typeof id !== "string" || !isSlug(id)) throw new CrudError("INVALID_INPUT", `the name of a View must be a Slug, not ${JSON.stringify(id)}`, { rule: "VIEW_SLUG" });
  for (const field of Object.keys(next)) {
    if (!FIELDS.has(field)) {
      throw new CrudError("INVALID_INPUT", `a View has no Field ${field} (only _id, description, query, queryFormat, sort, fields, params, schema and _meta)`, { rule: "VIEW_RESOURCE_FIELDS" });
    }
  }
  if (Object.hasOwn(next, "description") && typeof next.description !== "string") throw new CrudError("INVALID_INPUT", "description must be a string", { rule: "VIEW_RESOURCE_FIELDS" });

  const hasQuery = Object.hasOwn(next, "query");
  const query = next.query;
  if (hasQuery && typeof query !== "string" && !isPlainObject(query)) throw new CrudError("INVALID_INPUT", "query must be a string template or an object", { rule: "VIEW_QUERY" });
  if (Object.hasOwn(next, "queryFormat")) {
    if (typeof next.queryFormat !== "string") throw new CrudError("INVALID_INPUT", "queryFormat must be a media type", { rule: "VIEW_QUERY_FORMAT" });
    if (!hasQuery) throw new CrudError("INVALID_INPUT", "queryFormat needs a query", { rule: "VIEW_QUERY_FORMAT" }); // S76
  } else if (typeof query === "string") {
    throw new CrudError("INVALID_INPUT", "a string query needs its queryFormat", { rule: "VIEW_QUERY_FORMAT" });
  }

  const out: Record<string, unknown> = { ...next };
  if (hasQuery) {
    const format = formatOf(next);
    const supported = supportedFormats(check.formats);
    if (!supported.includes(format)) throw new CrudError("NEGOTIATION", `the query format ${format} is not supported`, { rule: "VIEW_QUERY_FORMAT", data: { supported } });
    if (format === UNQUERY_SQL && typeof query !== "string") throw new CrudError("INVALID_INPUT", "an UnQuery SQL query must be a string", { rule: "VIEW_QUERY_FORMAT" });
    const native = format !== UNQUERY_JSON && format !== UNQUERY_SQL;
    if (typeof query === "string") {
      const template = templateOf(query);
      const untagged = template.nodes.every((node) => node.type === "text");
      if (untagged && !native) parseUntagged(format, renderText(template, {}, () => ""), codec);
      if (native) checkReadOnly(check, format, { template }); // VIEW_QUERY_READ_ONLY, once the template parses
    } else {
      const tree = jsonTree(query, codec);
      if (format === UNQUERY_JSON && !hasExactTag(tree)) parseUntagged(format, JSON.stringify(tree), codec);
      if (native) checkReadOnly(check, format, { tree }); // VIEW_QUERY_READ_ONLY
      define(out, "query", tree);
    }
  }

  if (Object.hasOwn(next, "sort")) fieldListOf(next.sort, "sort");
  if (Object.hasOwn(next, "fields")) fieldListOf(next.fields, "fields");

  if (Object.hasOwn(next, "params")) {
    const params = jsonTree(next.params, codec);
    withField("params", () => checkSchemaDefinition(params, validator, "VIEW_DEFINITION_VALIDATE"));
    withField("params", () => checkParams(params, codec));
    define(out, "params", params);
  }
  if (Object.hasOwn(next, "schema")) {
    const schema = jsonTree(next.schema, codec);
    withField("schema", () => checkSchemaDefinition(schema, validator, "VIEW_DEFINITION_VALIDATE"));
    define(out, "schema", schema);
  }
  return out;
}

/**
 * `beforeWrite` on `<slug>/@views` (D160): the View as stored, with the native formats the data provider declares now.
 * A View that does not exist yet (create, clone, upserting replace) whose name is a Resource ID is CONFLICT, rule
 * VIEW_ID_CONFLICT, here: the core runs every `beforeWrite` before the first write, so a batch writes nothing in every
 * write mode. The check at execution stays, as the guard inside the write scope.
 */
export async function writeView(env: ViewsEnv, input: BeforeWriteInput, ctx: HookCtx): Promise<Resource> {
  const checkQuery = readOnlyCheck(env.provider);
  const check: ViewCheck = { codec: ctx.codec, validator: env.validator, formats: viewQueryFormats(env.provider.capabilities()), ...(checkQuery === undefined ? {} : { checkQuery }) };
  const view = normalizeView(input.next, check); // every invalid View is INVALID_INPUT, also after a patch (section 1.6)
  const slug = slugOf(input.collection);
  if (input.previous === null && slug !== undefined) await assertNameFree(env, slug, view._id, ctx.codec);
  return view;
}

/** The key of `HookCtx.local` that caches the View names of the data Collections the operation writes (D160). */
const NAMES = "@crud-api/views names";

/**
 * D160, data side of VIEW_ID_CONFLICT: a Resource created (create, clone, upsert, a write over a placeholder) with a
 * Slug `_id` that names a View of its Collection, stored or configuration, is CONFLICT. The names are read once per
 * operation, with the bare system storage, outside any write transaction, in every configuration: for `create` this
 * hook runs before the core opens the write scope, and even where it runs inside it (clone, replace) the hook has no
 * access to the scope's transaction. So a View created concurrently, between this read and the Resource insert, can
 * slip through, also when the system storage is the transactional data provider (a deviation from design 6.10, which
 * expects one transaction; the follow-up is a core change that runs these hooks inside the write transaction with its
 * I/O). Limitations (D160, VIEW_ID_CONFLICT): a Resource ID the data provider generates is absent here, so it is not
 * checked; a configuration View named like a Resource that already exists when the Server starts is not detected,
 * since configuration Views are checked without I/O (D156); this check still refuses every new Resource with that name.
 */
export async function checkResourceId(env: ViewsEnv, input: BeforeWriteInput, ctx: HookCtx): Promise<Resource> {
  const { next, collection } = input;
  const id = next._id;
  if (input.previous !== null || typeof id !== "string" || !isSlug(id)) return next;
  let cache = ctx.local.get(NAMES) as Map<string, Set<string>> | undefined;
  if (cache === undefined) {
    cache = new Map();
    ctx.local.set(NAMES, cache);
  }
  let names = cache.get(collection);
  if (names === undefined) {
    names = await viewNames(env, collection);
    cache.set(collection, names);
  }
  if (names.has(id)) throw new CrudError("CONFLICT", `the Collection ${collection} has a View named ${id}, so no Resource can have that ID`, { rule: "VIEW_ID_CONFLICT" });
  return next;
}

/** VIEW_WRITE_UNSUPPORTED (D160): any write by ID or by query on a configuration View, before anything is written. */
export function refuseConfigWrite(env: ViewsEnv, input: PreconditionInput): void {
  const slug = slugOf(input.collection);
  if (slug === undefined || input.current === null) return;
  const name = input.current._id;
  if (typeof name === "string" && env.config.get(slug)?.has(name) === true) {
    throw new CrudError("UNSUPPORTED", `the View ${name} of ${slug} is defined in the configuration of the Server and cannot be written`, { rule: "VIEW_WRITE_UNSUPPORTED" });
  }
}
