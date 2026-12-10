// findByIds (D236, D231): the rows of the requested keys, read with every column (subject to projection push-down,
// which also leaves out the columns of types outside D230, readable only when projected out), in request order.

import { applyProjection, idOf, type KeySpec, type Projection, type Resource, type ResourceId } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import type { ClientBase } from "pg";
import type { Catalog } from "./catalog.ts";
import { decodeRow } from "./decode.ts";
import { keyCondition } from "./keys.ts";
import { Params, quoteIdentifier, run, type Statement } from "./sql.ts";

/**
 * The columns a read selects: every column, or with projection push-down the top-level Fields the Projection keeps,
 * plus the key columns (the Resource ID of each row; `applyProjection` removes them again when projected out).
 */
export function selectedColumns(catalog: Catalog, projection: Projection | null): readonly string[] {
  if (projection === null) return catalog.columns.map((column) => column.name);
  const included = projection.include === null ? null : new Set(projection.include.map((path) => path[0] as string));
  const excluded = new Set(projection.exclude.filter((path) => path.length === 1).map((path) => path[0] as string));
  const key = new Set(catalog.primaryKey);
  return catalog.columns
    .map((column) => column.name)
    .filter((name) => key.has(name) || ((included === null || included.has(name)) && !excluded.has(name)));
}

/** `SELECT <columns> FROM <table> WHERE <key condition>`. */
export function findByIdsStatement(catalog: Catalog, columns: readonly string[], texts: readonly (readonly string[])[]): Statement {
  const params = new Params();
  const where = keyCondition(catalog, texts, params);
  return { text: `SELECT ${columns.map(quoteIdentifier).join(", ")} FROM ${catalog.qualified} WHERE ${where}`, values: params.values };
}

/** Runs a findByIds statement: the Resources of `ids` that exist, in the order of `ids`, projected when `projection` is given. */
export async function executeFindByIds(client: ClientBase, statement: Statement, ids: readonly ResourceId[], key: KeySpec, projection: Projection | null, codec: Codec): Promise<Resource[]> {
  if (ids.length === 0) return [];
  const result = await run(client, statement);
  const found = new Map<ResourceId, Resource>();
  for (const row of result.rows) {
    const resource = decodeRow(result.fields, row, codec) as Resource;
    found.set(idOf(resource, key, { codec }) as ResourceId, projection === null ? resource : applyProjection(resource, projection));
  }
  return ids.flatMap((id) => {
    const resource = found.get(id);
    return resource === undefined ? [] : [resource];
  });
}
