// Assigned IDs (D299): a Data source whose every Resource ID is its own (RES_NO_IDS: a Client's `_id` is refused with
// NEGOTIATION, as Notion's, D284) still runs the cases whose fixtures carry `_id`. The fixtures are seeded without their
// IDs, one at a time in the order of the vectors' IDs, and each ID the Data source assigns stands for the vector's: in
// the request (swapped in before it runs) and in the result and the state (swapped back before they are compared). A
// case whose outcome depends on the value of an ID, not only on which Resource it names, is skipped with the reason.
import type { CollectionInfo, OperationResult, Resource, TestHarness } from "@crud-api/core";

/** Thrown while preparing or running a case that cannot run with assigned IDs: the kit reports the case as skipped. */
export class CaseSkipped extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = "CaseSkipped";
    this.reason = reason;
  }
}

/** The IDs of one Collection: vector ID to assigned ID (`to`) and back (`from`). */
export interface IdMap {
  readonly to: Map<string, string>;
  readonly from: Map<string, string>;
}

/** The ID maps of a case, by Collection (the vectors' name). */
export type AssignedIds = ReadonlyMap<string, IdMap>;

/** The operators on `_id` whose outcome depends on the ID's value (order, patterns), not on which Resource it is. */
const VALUE_OPERATORS: ReadonlySet<string> = new Set(["$gt", "$gte", "$lt", "$lte", "$regex", "$regexp", "$like", "$startsWith", "$endsWith", "$contains"]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Why a case cannot run with assigned IDs before anything is seeded: it fixes the IDs the core generates
 * (`options.ids`), or expects a generated ID in a format (a matcher other than `string`, as `uuidv7`); the Data source
 * assigns its own. Undefined when it can.
 */
export function assignedIdsBlocker(testCase: { options?: Record<string, unknown> | undefined; expect?: unknown; error?: unknown; input?: unknown }): string | undefined {
  if (testCase.options?.ids !== undefined) return "assignedIds: the case fixes the IDs the core generates (options.ids); the Data source assigns its own";
  const text = JSON.stringify([testCase.expect, testCase.error, testCase.input]);
  const matcher = /"_id":\{"type":"match","kind":"([^"]+)"/g;
  for (const [, kind] of text.matchAll(matcher)) {
    if (kind !== "string" && kind !== "any") return `assignedIds: the case expects a generated ID of the kind ${kind}; the Data source assigns its own`;
  }
  return undefined;
}

/** One map holding every Collection's IDs back to the vectors', less the IDs two Collections were both assigned. */
export function mergedMap(assigned: AssignedIds): IdMap {
  const from = new Map<string, string>();
  const clash = new Set<string>();
  for (const map of assigned.values()) {
    for (const [id, vector] of map.from) {
      if (from.has(id) && from.get(id) !== vector) clash.add(id);
      else from.set(id, vector);
    }
  }
  for (const id of clash) from.delete(id);
  return { to: new Map(), from };
}

function swapTo(map: IdMap, id: string, reasons: string[]): string {
  const assigned = map.to.get(id);
  if (assigned !== undefined) return assigned;
  if (map.from.has(id)) reasons.push(`the case names the ID ${id}, which the Data source assigned to the fixture ${map.from.get(id)}`);
  return id;
}

function swapValue(value: unknown, map: IdMap, reasons: string[]): unknown {
  if (typeof value === "string") return swapTo(map, value, reasons);
  if (Array.isArray(value)) return value.map((v) => swapValue(v, map, reasons));
  if (!isRecord(value)) return value;
  // A description of a string (`{ type: "string", value }`) or an operator object on `_id`.
  if (value.type === "string" && typeof value.value === "string") return { ...value, value: swapTo(map, value.value, reasons) };
  const out: Record<string, unknown> = {};
  for (const [op, operand] of Object.entries(value)) {
    if (VALUE_OPERATORS.has(op)) reasons.push(`the request compares _id with ${op}, whose outcome depends on the ID's value`);
    out[op] = swapValue(operand, map, reasons);
  }
  return out;
}

/** Whether `slug` names a system Collection (`@views`, `orders/@views`): its IDs are the Client's, never assigned. */
export const isSystemSlug = (slug: string): boolean => slug.startsWith("@") || slug.includes("/@");

/** The vectors' IDs of every Data Collection to the assigned ones, less those two Collections hold (ambiguous). */
export function mergedTo(assigned: AssignedIds): Map<string, string> {
  const to = new Map<string, string>();
  const clash = new Set<string>();
  for (const map of assigned.values()) {
    for (const [vector, id] of map.to) {
      if (to.has(vector) && to.get(vector) !== id) clash.add(vector);
      else to.set(vector, id);
    }
  }
  for (const vector of clash) to.delete(vector);
  return to;
}

/** The text of an `_id` as a request carries it: a string, or a string described (`{ type: "string", value }`). */
const idText = (id: unknown): string | undefined => (typeof id === "string" ? id : isRecord(id) && id.type === "string" && typeof id.value === "string" ? id.value : undefined);

/** The Resources a request writes (`resources`, `resource`), plain or described. */
function writtenResources(input: Record<string, unknown>): unknown[] {
  const out: unknown[] = [];
  for (const member of ["resources", "resource"]) {
    const value = input[member];
    if (Array.isArray(value)) out.push(...value);
    else if (isRecord(value) && value.type === "array" && Array.isArray(value.value)) out.push(...value.value);
    else if (value !== undefined) out.push(value);
  }
  return out.map((r) => (isRecord(r) && r.type === "object" && isRecord(r.value) ? r.value : r));
}

/**
 * The input of an `execute` case or step (JSON, Resources in the description language) with the vectors' IDs of the
 * fixtures replaced by the assigned ones: `id`, `ids`, every `_id` member, a JSON Patch value at `/_id` and a quoted
 * literal of a text query that names `_id`. Throws `CaseSkipped` for a request that chooses an ID in a Data Collection
 * (a create that carries one, a clone given the copy's ID, a replace of an ID no fixture has: an upsert), that names a
 * system Resource (a View) like a fixture, or whose outcome depends on an ID's value.
 */
export function swapInput(input: unknown, assigned: AssignedIds): unknown {
  if (!isRecord(input) || typeof input.collection !== "string") return input;
  const slug = input.collection;
  const reasons: string[] = [];
  const operation = input.operation;
  const written = writtenResources(input).map((r) => (isRecord(r) ? idText(r._id) : undefined));
  const patch = isRecord(input.patch) && isRecord(input.patch.doc) ? input.patch.doc : undefined;
  if (isSystemSlug(slug)) {
    // A system Resource (a View) may share its name with a Data Resource only by the vectors' IDs (VIEW_ID_CONFLICT).
    const vectors = mergedTo(assigned);
    const named = [...written, typeof input.id === "string" ? input.id : undefined, idText(input.newId), idText(patch?._id)];
    const clash = named.find((id) => id !== undefined && vectors.has(id));
    if (clash !== undefined) throw new CaseSkipped(`assignedIds: the request names the system Resource ${clash} like a fixture, whose ID the Data source assigns`);
    return input;
  }
  const map = assigned.get(slug) ?? { to: new Map<string, string>(), from: new Map<string, string>() };
  for (const id of written) {
    if (id !== undefined && (operation === "create" || !map.to.has(id))) reasons.push(`the request writes the Resource ID ${id} of its own, which the Data source refuses (it assigns every ID)`);
  }
  if (operation === "clone" && (input.newId !== undefined || patch?._id !== undefined)) reasons.push("the request gives the copy's Resource ID (newId or the patch), which the Data source refuses (it assigns every ID)");
  if (operation === "replaceById" && typeof input.id === "string" && !map.to.has(input.id)) reasons.push(`the request replaces the Resource ID ${input.id}, which no fixture has (an upsert with an ID of its own)`);
  const visit = (v: unknown, depth: number): unknown => {
    if (depth > 200) return v;
    if (Array.isArray(v)) return v.map((item) => visit(item, depth + 1));
    if (!isRecord(v)) return v;
    // A JSON Patch operation on `/_id` (`test`, `replace`) compares or writes the ID.
    if (v.path === "/_id" && typeof v.value === "string") return { ...v, value: swapTo(map, v.value, reasons) };
    const out: Record<string, unknown> = {};
    for (const [k, item] of Object.entries(v)) out[k] = k === "_id" || k === "ids" || (k === "id" && depth === 0) ? swapValue(item, map, reasons) : visit(item, depth + 1);
    return out;
  };
  const swapped = visit(input, 0) as Record<string, unknown>;
  // A text query naming `_id` compares it with quoted literals (`_id = 'b'`).
  const query = swapped.query;
  if (isRecord(query) && typeof query.text === "string" && query.text.includes("_id")) {
    swapped.query = { ...query, text: query.text.replace(/(['"])((?:(?!\1).)*)\1/g, (whole, quote: string, text: string) => (map.to.has(text) ? `${quote}${map.to.get(text) as string}${quote}` : whole)) };
  }
  if (reasons.length > 0) throw new CaseSkipped(`assignedIds: ${reasons[0]}`);
  return swapped;
}

/** A Resource with its assigned `_id` put back to the vector's. */
export function restoreResource<T>(resource: T, map: IdMap): T {
  if (!isRecord(resource) || typeof resource._id !== "string") return resource;
  const vector = map.from.get(resource._id);
  return vector === undefined ? resource : ({ ...resource, _id: vector } as T);
}

/** `id`, `ids` and `_id` members anywhere in `value` (meta, Warnings, error data) put back to the vectors'. */
function restoreMembers(value: unknown, map: IdMap, depth = 0): unknown {
  if (depth > 50) return value;
  if (Array.isArray(value)) return value.map((v) => restoreMembers(v, map, depth + 1));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if ((k === "id" || k === "_id") && typeof v === "string") out[k] = map.from.get(v) ?? v;
    else if (k === "ids" && Array.isArray(v)) out[k] = v.map((id) => (typeof id === "string" ? (map.from.get(id) ?? id) : id));
    else out[k] = restoreMembers(v, map, depth + 1);
  }
  return out;
}

/** An operation result with the assigned IDs put back: its Resources' `_id`, `meta` (ids, Warnings) and the error's data. */
export function restoreResult(result: OperationResult, map: IdMap): OperationResult {
  if (map.from.size === 0) return result;
  if (!result.ok) {
    const error = result.error as { data?: unknown };
    if (error.data === undefined) return { ...result, meta: restoreMembers(result.meta, map) as typeof result.meta };
    // The CrudError keeps its prototype (`compareError` reads code, rule, target and data).
    const copy = Object.assign(Object.create(Object.getPrototypeOf(result.error) as object) as object, result.error, { data: restoreMembers(error.data, map) });
    return { ...result, error: copy as typeof result.error, meta: restoreMembers(result.meta, map) as typeof result.meta };
  }
  const found = result.resources;
  const resources = found === null || found === undefined ? found : Array.isArray(found) ? found.map((r: Resource) => restoreResource(r, map)) : restoreResource(found, map);
  return { ...result, resources, meta: restoreMembers(result.meta, map) as typeof result.meta } as OperationResult;
}

/**
 * D299: seeds the fixtures of a Data Collection without their `_id`, one at a time in the order of the vectors' IDs, and
 * learns the ID the provider assigned to each from the snapshots before and after it. A fixture whose `_id` is not a
 * string, or that holds a reference (`$rel`, whose target ID the provider assigns too), cannot run: `CaseSkipped`.
 */
export async function seedAssigned(harness: TestHarness, slug: string, resources: readonly Resource[], info: Partial<Omit<CollectionInfo, "slug">> | undefined, described: readonly unknown[]): Promise<IdMap> {
  const map: IdMap = { to: new Map(), from: new Map() };
  if (JSON.stringify(described).includes('"$rel"')) throw new CaseSkipped(`assignedIds: a fixture of ${slug} holds a reference ($rel) to an ID the Data source assigns`);
  if (info?.key !== undefined && info.key.kind !== "id") throw new CaseSkipped(`assignedIds: ${slug} has a composite key; the Data source keys every Resource by the ID it assigns`);
  for (const resource of resources) {
    if (resource._id !== undefined && typeof resource._id !== "string") throw new CaseSkipped(`assignedIds: a fixture of ${slug} has a Resource ID that is not a string`);
  }
  if (info === undefined) await harness.seed(slug, []);
  else await harness.seed(slug, [], info);
  const ordered = [...resources].sort((a, b) => {
    const [x, y] = [a._id as string | undefined, b._id as string | undefined];
    return x === y ? 0 : x === undefined ? 1 : y === undefined ? -1 : x < y ? -1 : 1;
  });
  const idsOf = async (): Promise<Set<string>> => new Set(((await harness.snapshot(slug)) ?? []).map((r) => String(r._id)));
  let before = await idsOf();
  for (const resource of ordered) {
    const vector = resource._id as string | undefined;
    const { _id: _omit, ...rest } = resource as Resource & { _id?: unknown };
    await harness.seed(slug, [rest as Resource]);
    const after = await idsOf();
    const added = [...after].filter((id) => !before.has(id));
    if (added.length !== 1) throw new Error(`assignedIds: seeding a fixture of ${slug} added ${added.length} Resources, not one`);
    if (vector !== undefined) {
      map.to.set(vector, added[0] as string);
      map.from.set(added[0] as string, vector);
    }
    before = after;
  }
  return map;
}
