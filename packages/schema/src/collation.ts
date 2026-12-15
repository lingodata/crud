// SCHEMA_COLLATION, SCHEMA_COLLATION_RESOLVE, SCHEMA_COLLATION_SOURCE (Schema 0.3.0, D270): the `collation` keyword of a
// registered schema, resolved per Field path for the Search Query and the Sorting Parameter, and checked against the
// data provider when a schema is written.
import { CrudError, isPlainObject, type CollationResolver, type HookCtx, type Provider } from "@crud-api/core";
import { DEFAULT_COLLATION } from "@unquery/core";
import { registeredSchema } from "./reads.ts";
import type { SchemaEnv } from "./collection.ts";

type Node = Readonly<Record<string, unknown>>;

const collationOf = (node: unknown): string | undefined => (isPlainObject(node) && typeof node.collation === "string" && node.collation !== "" ? node.collation : undefined);

/**
 * SCHEMA_COLLATION_RESOLVE: the collation of the Field at `path` in `schema`: the deepest property on the path (its
 * string segments; an index selects the `items` of an array) that declares one, else the root's, else `undefined`
 * (`exact`). `exact` declared is returned as `undefined` too: it is the default.
 */
export function resolveCollation(schema: unknown, path: readonly (string | number)[]): string | undefined {
  if (!isPlainObject(schema)) return undefined;
  let found = collationOf(schema);
  let node: unknown = schema;
  for (const segment of path) {
    if (!isPlainObject(node)) break;
    if (typeof segment === "number") node = node.items;
    else node = isPlainObject(node.properties) && Object.hasOwn(node.properties, segment) ? (node.properties as Node)[segment] : undefined;
    const declared = collationOf(node);
    if (declared !== undefined) found = declared;
  }
  return found === undefined || found === DEFAULT_COLLATION ? undefined : found;
}

/** Whether `schema` declares a collation anywhere (root or a property, at any depth). */
export function declaresCollation(schema: unknown): boolean {
  if (Array.isArray(schema)) return schema.some(declaresCollation);
  if (!isPlainObject(schema)) return false;
  if (collationOf(schema) !== undefined) return true;
  return Object.values(schema).some(declaresCollation);
}

/** The `collation` hook of the extension (D270): the resolver over the registered schema of a data Collection, or null. */
export async function collationResolver(env: SchemaEnv, collection: string, ctx: HookCtx): Promise<CollationResolver | null> {
  const resource = await registeredSchema(env, collection, ctx);
  const schema = resource?.schema;
  if (!isPlainObject(schema) || !declaresCollation(schema)) return null;
  return (path) => resolveCollation(schema, path);
}

/** Every `collation` a written schema declares, with the Field it is on (`undefined` for the root). */
function* declared(schema: unknown, field: string | undefined = undefined, root = true): Generator<{ readonly field: string | undefined; readonly collation: string }> {
  if (Array.isArray(schema)) {
    for (const item of schema) yield* declared(item, field, false);
    return;
  }
  if (!isPlainObject(schema)) return;
  const own = collationOf(schema);
  if (own !== undefined) yield { field, collation: own };
  for (const [key, value] of Object.entries(schema)) {
    if (key === "properties" && isPlainObject(value)) {
      for (const [name, property] of Object.entries(value)) yield* declared(property, root ? name : field, false);
    } else if (key !== "const" && key !== "enum" && key !== "default" && key !== "examples") yield* declared(value, field, false);
  }
}

/**
 * SCHEMA_COLLATION_SOURCE: every collation the written schema declares must be one the data provider honours exactly
 * (`Provider.acceptsCollation`; without it, `exact` only), else UNSUPPORTED naming the Field (`data.field`; the root
 * names none) and the collation (`data.collation`), before anything is stored or changed.
 */
export function checkCollations(schema: unknown, provider: Provider, collection: string): void {
  for (const { field, collation } of declared(schema)) {
    if (collation === DEFAULT_COLLATION) continue;
    const accepted = provider.acceptsCollation === undefined ? false : provider.acceptsCollation(collation);
    if (accepted) continue;
    const where = field === undefined ? `the Collection ${collection}` : `the Field ${field} of ${collection}`;
    throw new CrudError("UNSUPPORTED", `the Data source cannot compare the text of ${where} under the collation "${collation}"`, {
      rule: "SCHEMA_COLLATION_SOURCE",
      data: field === undefined ? { collation } : { field, collation },
    });
  }
}
