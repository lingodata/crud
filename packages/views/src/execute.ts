// D161: `listByView`, an operation of the `list` verb (D155) whose Subject is a View name and the values of its
// parameters (SUB_VIEW, SUB_SEARCH_QUERY_COMBO, RES_VIEW_NOT_FOUND, VIEW_PARAMS_VALIDATE, VIEW_PARAMS_CONVERT). The
// core combines the plan with the Client's Search Query, Sorting and Projection (VIEW_COMBO_*) and passes items
// without `_id` through untouched (VIEW_AGGREGATED).
import { CrudError, isPlainObject, normalizeProjection, viewQueryFormats, type FieldListItem, type HookCtx, type ListOperationInput, type ListPlan } from "@crud-api/core";
import { checkValue } from "@crud-api/schema";
import type { JsonValue } from "@ecson/core";
import { findView, type ViewsEnv } from "./collection.ts";
import { renderQuery } from "./render.ts";
import { fieldListOf } from "./writes.ts";

/** Sets an own enumerable member, also one named `__proto__`. */
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * VIEW_PARAMS_VALIDATE, VIEW_PARAMS_CONVERT: the Client's values, each omitted parameter with a `default` taking it,
 * validated and converted against `params` as Schema does (D157.2); a key `params` does not declare, a missing required
 * parameter and an invalid value are INVALID_INPUT.
 */
function parameterValues(env: ViewsEnv, params: unknown, given: unknown, ctx: HookCtx): Record<string, unknown> {
  if (given !== undefined && !isPlainObject(given)) throw new CrudError("INVALID_INPUT", "the View parameters must be an object", { rule: "VIEW_PARAMS_VALIDATE" });
  const properties = isPlainObject(params) && isPlainObject(params.properties) ? params.properties : {};
  const values: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(given ?? {})) {
    if (!Object.hasOwn(properties, name)) {
      throw new CrudError("INVALID_INPUT", `the View has no parameter ${name}`, { rule: "VIEW_PARAMS_VALIDATE", data: { parameter: name } });
    }
    if (value !== undefined) define(values, name, value);
  }
  for (const [name, property] of Object.entries(properties)) {
    // VIEW_PARAMS: `default` gives the value of an omitted parameter; stored as a JSON tree, so decoded to host values.
    if (!Object.hasOwn(values, name) && isPlainObject(property) && Object.hasOwn(property, "default")) define(values, name, ctx.codec.decode(property.default as JsonValue));
  }
  if (params === undefined) return values;
  const hooks = env.provider.schema;
  const { units, value } = checkValue(params, values, {
    validator: env.validator,
    codec: ctx.codec,
    input: "ecson",
    ...(hooks !== undefined ? { convertDbType: (dbType: string, v: unknown) => hooks.convertValue(dbType, v) } : {}),
  });
  if (units.length > 0) {
    throw new CrudError("INVALID_INPUT", `the View parameters are invalid: ${units[0]?.error ?? ""}`, { rule: "VIEW_PARAMS_VALIDATE", data: { errors: units } });
  }
  return value;
}

/**
 * D161, in this order: the View name (SUB_VIEW), the View, configuration or stored (RES_VIEW_NOT_FOUND, target `view`),
 * the parameter values (VIEW_PARAMS_VALIDATE, VIEW_PARAMS_CONVERT), the rendered query (D159; a format the data
 * provider no longer declares is NEGOTIATION, VIEW_QUERY_FORMAT), the View's `sort` and `fields` (VIEW_SORT_FIELDS).
 * A View with `schema` annotates the Result with `view` (VIEW_SCHEMA; HTTP_VIEW_DESCRIBEDBY, MCP).
 */
export async function resolveView(env: ViewsEnv, input: ListOperationInput, ctx: HookCtx): Promise<ListPlan> {
  const { request, collection } = input;
  const name = request.view;
  if (typeof name !== "string") throw new CrudError("INVALID_INPUT", "listByView needs the name of a View", { rule: "SUB_VIEW" });
  const view = await findView(env, collection, name);
  if (view === null) throw new CrudError("NOT_FOUND", `the Collection ${collection} has no View ${name}`, { rule: "RES_VIEW_NOT_FOUND", target: "view" });
  const values = parameterValues(env, Object.hasOwn(view, "params") ? view.params : undefined, request.viewParams, ctx);
  const rendered = renderQuery(view, values, ctx.codec, viewQueryFormats(input.caps));
  const sort = Object.hasOwn(view, "sort") ? fieldListOf(view.sort, "sort") : [];
  const projection = Object.hasOwn(view, "fields") ? normalizeProjection(fieldListOf(view.fields, "fields") as FieldListItem[], input.info.key) : null;
  if (Object.hasOwn(view, "schema")) ctx.annotate("view", { collection, name });
  return { filter: "filter" in rendered ? rendered.filter : null, ...("native" in rendered ? { native: rendered.native } : {}), sort, projection };
}
