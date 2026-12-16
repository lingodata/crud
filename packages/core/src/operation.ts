// The protocol-neutral operation: request, result and the pipeline of design 6.3.
import { and, type Filter } from "@unquery/core";
import { DEPTH_LIMIT, exceedsDepth, RESOURCE_MAX_DEPTH } from "./depth.ts";
import { CrudError } from "./errors.ts";
import type { OperationState } from "./extensions.ts";
import { parseFieldList } from "./field-list.ts";
import { assertValidId, isSlug, idOf, setKey, stripKey } from "./ids.ts";
import { negotiateExecution, negotiateQueryFormat, negotiateRepresentation, negotiateSpecs, type Accepted, type AsyncDeclaration, type ExecutionSupport } from "./negotiation.ts";
import { DEFAULT_LIMIT, DEFAULT_MAX_LIMIT, normalizePagination } from "./pagination.ts";
import { isPlainObject, validateJsonPatch, validateMergePatch } from "./patch.ts";
import { applyProjection, normalizeProjection } from "./projection.ts";
import type { Provider } from "./provider.ts";
import { assertOperators, parseSearchQuery, UNQUERY_JSON, UNQUERY_SQL } from "./query.ts";
import { sortKeys } from "./sorting.ts";
import { assertClientId, assertNoStrayId, assertResource, assertSubjectId, canonicalId, checkFieldNames, dropReservedFields } from "./subject.ts";
import { ID_KEY, OPERATIONS, type OperationName, type Projection, type Representation, type Resource, type ResourceId } from "./types.ts";
import { LENIENT, WarningSink, type StrictPreference, type Warning } from "./warnings.ts";
import {
  assertStrict,
  hookCtx,
  keepReserved,
  reportError,
  searchQueryOptions,
  toCrudError,
  warnOf,
  type Counters,
  type OpContext,
  type ParsedParams,
  type ParsedQuery,
  type PatchInput,
  type ServerState,
} from "./operations/context.ts";
import { get, list } from "./operations/read.ts";
import { clone, create } from "./operations/create.ts";
import { deleteById, patchById, replaceById } from "./operations/by-id.ts";
import { deleteByQuery, patchByQuery, replaceByQuery } from "./operations/by-query.ts";

/** One operation of a Client, as a Protocol adapter builds it (protocol-neutral). */
export interface OperationRequest {
  operation: OperationName;
  collection: string;
  /** Resource ID of the Subject: get, clone (the source), the ById operations (SUB_ID). */
  id?: ResourceId;
  /** Subject of `create`: one Resource or a list (SUB_RESOURCES_CREATE). */
  resources?: Resource | Resource[];
  /** Replacement of replaceById and replaceByQuery (SUB_RESOURCE_REPLACE). */
  resource?: Resource;
  /** Patch of the patch operations and of `clone` (SUB_JSON_PATCH, SUB_MERGE_PATCH, SUB_CLONE). */
  patch?: { type: "json-patch"; ops: unknown } | { type: "merge-patch"; doc: unknown };
  /** Resource ID of the copy made by `clone`, "as the Protocol defines" (SUB_CLONE). */
  newId?: ResourceId;
  /** Name of the View of `listByView` (SUB_VIEW); read by the extension that declares the operation (D155). */
  view?: string;
  /** Values of the View parameters of `listByView`, as the Protocol read them (SUB_SEARCH_QUERY_COMBO, D155). */
  viewParams?: Readonly<Record<string, unknown>>;
  /**
   * Search Query of `list` and the ByQuery operations; absent or null means none (SUB_EMPTY). Text in a negotiated
   * format, optionally combined with `and` with conditions the Protocol read elsewhere (HTTP_QUERY_METHOD: the query
   * string of a `QUERY` request), or an UnQuery model already built by the adapter (D26, D87).
   */
  query?: { format?: string; text: string; and?: Filter } | { filter: Filter } | null;
  params?: {
    fields?: string | string[];
    sort?: string | string[];
    page?: number;
    offset?: number;
    cursor?: string;
    limit?: number;
    expectMatch?: number;
    denyUpsert?: boolean;
    custom?: Record<string, unknown>;
    /** Parameters of enabled extensions (design 7, D116), such as `ifMatch` of Metadata; unknown names are PARAM_IGNORED. */
    [parameter: string]: unknown;
  };
  meta?: {
    accept?: Accepted[];
    returnPreference?: "minimal" | "representation";
    strict?: StrictPreference;
    require?: Record<string, string>;
    correlationId?: string;
    principal?: unknown;
    /**
     * The Representation the Subject was read in: `ecson` (default) or `json` for plain JSON bodies (REPR_PLAIN_JSON,
     * HTTP_PLAIN_JSON); extensions read it in `HookCtx.input` (D138).
     */
    input?: Representation;
    /**
     * Asynchronous processing the Client declared (ASYNC_CLIENT_PREFER, ASYNC_CLIENT_REQUIRE; nothing: synchronous
     * only, ASYNC_CLIENT_DEFAULT). Read only when an extension declares the execution hook; any other value is then
     * INVALID_INPUT, rule ASYNC_SERVER_MATRIX (D167).
     */
    async?: AsyncDeclaration;
    /** JSON a Protocol stores with the state of an asynchronous run to render it again (`OperationState.context`, D167). */
    asyncContext?: unknown;
    /** The host's `waitUntil`, which keeps the process alive for the asynchronous run (design 7.3, D167). */
    waitUntil?: (promise: Promise<unknown>) => void;
    /** Called once the final state of an asynchronous run is stored, inside the same task (D167). */
    onSettled?: (state: OperationState) => void | Promise<void>;
  };
  /**
   * Warnings the Protocol adapter found while reading the request (HTTP_UNKNOWN_CONTROL, HTTP_CONDITIONS_BY_ID,
   * MCP_ARGS_CUSTOM). They come first in `meta.warnings` and under the strict preference fail before any provider
   * call (D85). Codes must be Base, registered (`registerProtocol`) or namespaced, else the result is INTERNAL (D19).
   */
  warnings?: readonly Warning[];
}

/** Operation Metadata of the Output (section 3.4). */
export interface ResultMeta {
  representation: Representation;
  specs: Record<string, string>;
  correlationId: string;
  warnings: Warning[];
  matchedCount?: number;
  modifiedCount?: number;
  upserted?: boolean;
  nextCursor?: string | null;
  hasNext?: boolean;
  returnApplied?: "minimal" | "representation";
  /**
   * The page size a `list` used: the requested `limit`, reduced to the maximum (PAGINATION_LIMIT_MAX), or the default
   * limit; null when the page had no limit. Protocols build pagination links with it (HTTP_PAGINATION_LINKS, D97).
   */
  limit?: number | null;
  /**
   * Canonical IDs of the Resources written by `create`, `clone`, `patchById`, `replaceById` and `deleteById`, in
   * Subject order, also when no Resource is returned (HTTP_LOCATION, HTTP_CLONE with `return=minimal`; D86).
   */
  ids?: ResourceId[];
  /**
   * The reserved Fields handled by enabled extensions (such as `_meta`) of the one Resource of `get`, `clone`,
   * `patchById`, `replaceById` and a `create` whose Subject is one object, as stored, before the Projection and
   * `return=minimal`, so that Protocols can mirror them (Metadata META_PROTOCOL_MIRROR, D116). Absent otherwise.
   */
  reserved?: Record<string, unknown>;
  /**
   * What extensions set with `HookCtx.annotate`, so that Protocols can describe the Result (HTTP_SCHEMA_DESCRIBEDBY,
   * HTTP_SCHEMA_RAW, MCP_SCHEMA_META; D138). Success only; absent when none.
   */
  annotations?: Record<string, unknown>;
}

/**
 * The Output: the Resources (get: one Resource; list and writes: a list; null when none is returned) or an error; or,
 * for an operation accepted to run asynchronously, its pending state (D167): `meta` then holds `specs`,
 * `representation`, `correlationId` and the Warnings found before acceptance.
 */
export type OperationResult =
  | { ok: true; resources: Resource[] | Resource | null; meta: ResultMeta; accepted?: undefined }
  | { ok: true; resources: null; accepted: OperationState; meta: ResultMeta }
  | { ok: false; error: CrudError; meta: ResultMeta };

const WRITES: ReadonlySet<OperationName> = new Set(["create", "clone", "patchById", "patchByQuery", "replaceById", "replaceByQuery", "deleteById", "deleteByQuery"]);
const BY_QUERY: ReadonlySet<OperationName> = new Set(["patchByQuery", "replaceByQuery", "deleteByQuery"]);
const DELETES: ReadonlySet<OperationName> = new Set(["deleteById", "deleteByQuery"]);
/** Writes on one Resource whose stored reserved Fields go to `meta.reserved` (D116); `create` of one object too. */
const SINGLE_WRITES: ReadonlySet<OperationName> = new Set(["clone", "patchById", "replaceById"]);
/** Writes that take Resources or a patch: the extensions' owned values are asked before step 7 (D138). */
const OWNING_WRITES: ReadonlySet<OperationName> = new Set(["create", "clone", "patchById", "patchByQuery", "replaceById", "replaceByQuery"]);
/** Writes whose written Resource IDs go to `meta.ids` (D86). */
const WRITES_BY_ID: ReadonlySet<OperationName> = new Set(["create", "clone", "patchById", "replaceById", "deleteById"]);

/** The Search Query is an UnQuery model built by the adapter (D87). */
function isModel(query: NonNullable<OperationRequest["query"]>): query is { filter: Filter } {
  return Object.hasOwn(query, "filter");
}

/**
 * Parameters each operation recognizes (step 6): Projection (PARAM_PROJECTION, PARAM_PROJECTION_WRITE), Sorting
 * and Pagination for `list` (PARAM_SORTING, PARAM_PAGINATION), Expect Match (PARAM_EXPECT_MATCH), Deny Upsert
 * (PARAM_DENY_UPSERT). The Base defines no Projection for deletes, so `fields` is ignored there (D59). `listByView`, of
 * the `list` verb, recognizes those of `list` (D155).
 */
const RECOGNIZED: Readonly<Record<OperationName, readonly string[]>> = {
  get: ["fields"],
  list: ["fields", "sort", "page", "offset", "cursor", "limit"],
  create: ["fields"],
  clone: ["fields"],
  patchById: ["fields"],
  patchByQuery: ["fields", "expectMatch"],
  replaceById: ["fields", "denyUpsert"],
  replaceByQuery: ["fields", "expectMatch"],
  deleteById: [],
  deleteByQuery: ["expectMatch"],
  listByView: ["fields", "sort", "page", "offset", "cursor", "limit"],
};

const ignored = (parameter: string): Warning => ({ code: "PARAM_IGNORED", message: `the Parameter ${parameter} is not recognized and was ignored`, parameter });

/** Step 6: Parameters (PARAM_CUSTOM_UNKNOWN, field lists, sorting, pagination). */
function parseParams(
  server: ServerState,
  ctx: { operation: OperationName; collection: string; key: OpContext["info"]["key"]; caps: OpContext["caps"]; warn: (w: Warning) => void; listVerb: boolean },
  params: OperationRequest["params"],
): ParsedParams {
  const input = params ?? {};
  // D116: the Parameters of enabled extensions are recognized by the operations they list, on the Collections they
  // apply to (D138).
  const own = server.extensions.parametersFor(ctx.operation, ctx.collection);
  const recognized = [...RECOGNIZED[ctx.operation], ...own.map((p) => p.name)];
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (name === "custom") {
      // PARAM_CUSTOM: Custom Parameters listed in `customParams` are recognized; the others are ignored (D60).
      for (const [custom, v] of Object.entries((value ?? {}) as Record<string, unknown>)) {
        if (v !== undefined && !server.customParams.has(custom)) ctx.warn(ignored(custom));
      }
    } else if (!recognized.includes(name)) ctx.warn(ignored(name)); // PARAM_CUSTOM_UNKNOWN
  }
  const has = (name: string): boolean => recognized.includes(name) && (input as Record<string, unknown>)[name] !== undefined;

  let projection: Projection | null = null;
  if (has("fields")) projection = normalizeProjection(parseFieldList(input.fields as string | string[], { target: "fields" }), ctx.key);

  let sort = sortKeys(null, ctx.key);
  let sortItems: ParsedParams["sortItems"] = [];
  let page: ParsedParams["page"] = null;
  if (ctx.listVerb) {
    // FIELD_LIST_NO_INDEX: the Sorting Parameter is the field list that may have indexes (SORTING_ARRAY_PATH).
    const items = has("sort") ? parseFieldList(input.sort as string | string[], { target: "sort", indexes: true }) : null;
    // SORTING_NULLS (design 6.5): a provider that cannot order null and missing lowest cannot sort at all.
    if (items !== null && items.length > 0 && (!ctx.caps.sort.fields || !ctx.caps.sort.nullsLowest)) {
      throw new CrudError("UNSUPPORTED", "this Collection cannot be sorted by Fields", { rule: "SORTING_NULLS" });
    }
    sort = sortKeys(items, ctx.key); // SORTING_DEFAULT
    sortItems = items ?? [];
    const p = ctx.caps.pagination;
    // PAGINATION_LIMIT_MAX (D334): finite Server defaults unless `limits` sets `null`; the provider's cap still applies.
    const serverMax = server.limits.maxLimit === undefined ? DEFAULT_MAX_LIMIT : server.limits.maxLimit;
    const maxes = [serverMax, p.maxLimit].filter((n): n is number => n !== undefined && n !== null);
    const maxLimit = maxes.length > 0 ? Math.min(...maxes) : undefined;
    // The Server's `defaultLimit` first, then the provider's, then DEFAULT_LIMIT unless the Server set `null`.
    const defaultLimit = server.limits.defaultLimit === undefined ? (p.defaultLimit ?? DEFAULT_LIMIT) : (server.limits.defaultLimit ?? p.defaultLimit);
    page = normalizePagination(
      { page: input.page, offset: input.offset, cursor: input.cursor, limit: input.limit },
      { offset: p.offset, cursor: p.cursor, ...(maxLimit !== undefined ? { maxLimit } : {}), ...(defaultLimit !== undefined ? { defaultLimit } : {}) },
      ctx.warn,
    );
  }

  let expectMatch: number | undefined;
  if (has("expectMatch")) {
    const value = input.expectMatch;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new CrudError("INVALID_INPUT", "`expectMatch` must be an integer >= 0", { rule: "PARAM_EXPECT_MATCH" });
    }
    expectMatch = value;
  }
  let denyUpsert = false;
  if (has("denyUpsert")) {
    if (typeof input.denyUpsert !== "boolean") throw new CrudError("INVALID_INPUT", "`denyUpsert` must be a boolean", { rule: "PARAM_DENY_UPSERT" });
    denyUpsert = input.denyUpsert;
  }
  const extension: Record<string, unknown> = {};
  for (const parameter of own) {
    const value = input[parameter.name];
    if (value === undefined) continue;
    parameter.check?.(value, ctx.collection);
    extension[parameter.name] = value;
  }
  return { projection, sort, sortItems, page, expectMatch, denyUpsert, extension };
}

/** SUB_JSON_PATCH, SUB_MERGE_PATCH: the patch is well formed, checked before anything is read. */
function checkPatch(patch: unknown, required: boolean): PatchInput | undefined {
  if (patch === undefined || patch === null) {
    if (!required) return undefined;
    throw new CrudError("INVALID_PATCH", "the operation needs a patch", { rule: "SUB_JSON_PATCH" });
  }
  const p = patch as { type?: unknown; ops?: unknown; doc?: unknown };
  // D108: a patch deeper than a codec reads is refused before it is validated or applied (both recurse). A JSON Patch
  // may hold values DEPTH_LIMIT deep inside its list of operations (two more levels).
  const merge = p.type === "merge-patch";
  const max = merge ? DEPTH_LIMIT : DEPTH_LIMIT + 2;
  if (exceedsDepth(merge ? p.doc : p.ops, max)) {
    throw new CrudError("INVALID_PATCH", `the patch nests deeper than ${max} levels`, { rule: merge ? "SUB_MERGE_PATCH" : "SUB_JSON_PATCH", data: { ecsonCode: "DEPTH_LIMIT" } });
  }
  if (p.type === "json-patch") validateJsonPatch(p.ops);
  else if (p.type === "merge-patch") validateMergePatch(p.doc);
  else throw new CrudError("INVALID_PATCH", "the patch must be a JSON Patch or a JSON Merge Patch", { rule: "SUB_JSON_PATCH" });
  return p as PatchInput;
}

/** Step 7 for a Resource of the Subject: Field names, reserved Fields, `_id` meaning. */
function checkResource(ctx: OpContext, value: unknown, rule: string): Resource {
  assertResource(value, rule);
  // D108: refused here, before the recursive checks below, as well as before the write (`unit`).
  if (exceedsDepth(value, RESOURCE_MAX_DEPTH)) {
    throw new CrudError("INVALID_INPUT", `the Resource nests deeper than the Server can represent in a list (${RESOURCE_MAX_DEPTH} levels)`, {
      rule: "REPR_DEPTH_LIMIT",
      data: { ecsonCode: "DEPTH_LIMIT" },
    });
  }
  checkFieldNames(value, "INVALID_INPUT", [], ctx.owned); // FIELDS_NAMES, FIELDS_NO_PREFIXES; owned values skipped (D138)
  const resource = dropReservedFields(value, ctx.server.extensions.handledFields, warnOf(ctx)); // FIELDS_RESERVED_UNSUPPORTED
  assertNoStrayId(resource, ctx.info.key); // FIELDS_RESERVED
  return resource;
}

function keyPresent(resource: Resource, key: OpContext["info"]["key"]): boolean {
  if (key.kind === "id") return Object.hasOwn(resource, "_id") && resource._id !== undefined;
  return key.paths.some((path) => {
    let node: unknown = resource;
    for (const segment of path) {
      if (!isPlainObject(node) || !Object.hasOwn(node, segment)) return false;
      node = node[segment];
    }
    return node !== undefined;
  });
}

type Subject =
  | { kind: "id"; id: ResourceId }
  | { kind: "create"; resources: Resource[] }
  | { kind: "clone"; id: ResourceId; patch: PatchInput | undefined; newId: ResourceId | undefined }
  | { kind: "patch"; id?: ResourceId; patch: PatchInput }
  | { kind: "replace"; id?: ResourceId; resource: Resource }
  | { kind: "none" };

/** Step 7: the Subject (design 6.3). */
function checkSubject(ctx: OpContext): Subject {
  const { request, info } = ctx;
  const key = info.key;
  const opts = { codec: ctx.server.codec }; // design 6.4: composite keys may hold extension types (D75)
  switch (ctx.operation) {
    case "get":
    case "deleteById":
      assertSubjectId(request.id, key, opts);
      return { kind: "id", id: canonicalId(request.id, key, opts) };
    case "create": {
      const input = request.resources;
      // SUB_RESOURCES_CREATE: one Resource or a list.
      const list = Array.isArray(input) ? input : [input];
      const resources = list.map((value) => checkResource(ctx, value, "SUB_RESOURCES_CREATE"));
      for (const resource of resources) {
        if (key.kind === "id") {
          if (keyPresent(resource, key)) assertClientId(resource._id, info, ctx.caps); // ID_INVALID, SUB_WITH_IDS, RES_NO_IDS
        } else if (idOf(resource, key, opts) === undefined) {
          throw new CrudError("INVALID_INPUT", "every Field of the composite key must have a value", { rule: "ID_COMP_KEY" });
        }
      }
      return { kind: "create", resources };
    }
    case "clone": {
      assertSubjectId(request.id, key, opts);
      const patch = checkPatch(request.patch, false);
      if (request.newId !== undefined) assertSubjectId(request.newId, key, opts);
      const newId = request.newId === undefined ? undefined : canonicalId(request.newId, key, opts);
      return { kind: "clone", id: canonicalId(request.id, key, opts), patch, newId };
    }
    case "patchById":
      assertSubjectId(request.id, key, opts);
      return { kind: "patch", id: canonicalId(request.id, key, opts), patch: checkPatch(request.patch, true) as PatchInput };
    case "patchByQuery":
      return { kind: "patch", patch: checkPatch(request.patch, true) as PatchInput };
    case "replaceById": {
      let resource = checkResource(ctx, request.resource, "SUB_RESOURCE_REPLACE");
      // SUB_ID_REPLACE: the Resource ID inside the replacement or separately; both present and different fail.
      if (key.kind === "id" && keyPresent(resource, key)) assertValidId(resource._id, key); // ID_INVALID
      const inside = idOf(resource, key, opts);
      if (inside === undefined && keyPresent(resource, key)) {
        throw new CrudError("INVALID_INPUT", "the replacement has only part of the composite key", { rule: "SUB_ID_REPLACE" });
      }
      if (inside !== undefined) assertSubjectId(inside, key, opts);
      if (request.id !== undefined) assertSubjectId(request.id, key, opts);
      if (inside !== undefined && request.id !== undefined && canonicalId(inside, key, opts) !== canonicalId(request.id, key, opts)) {
        throw new CrudError("INVALID_INPUT", `the replacement has the Resource ID ${inside}, the Subject ${request.id}`, { rule: "SUB_ID_REPLACE" });
      }
      const given = request.id ?? inside;
      if (given === undefined) throw new CrudError("INVALID_INPUT", "the Subject needs the Resource ID of the Resource to replace", { rule: "SUB_ID_REPLACE" });
      const id = canonicalId(given, key, opts);
      if (inside === undefined) resource = setKey(resource, key, id, opts);
      return { kind: "replace", id, resource };
    }
    case "replaceByQuery": {
      let resource = checkResource(ctx, request.resource, "SUB_RESOURCE_REPLACE");
      if (keyPresent(resource, key)) {
        // ID_INVALID: even an ignored Resource ID must be valid, as any Resource ID an operation receives (D113).
        if (key.kind === "id") assertValidId(resource._id, key);
        // SUB_NO_ID: the Resource ID of the replacement is ignored, with ID_IGNORED (reported once, D61).
        const id = idOf(resource, key, opts) ?? "";
        resource = stripKey(resource, key);
        ctx.sink.warn({ code: "ID_IGNORED", message: "the Resource ID of the replacement was ignored: each matched Resource keeps its own", id });
      }
      return { kind: "replace", resource };
    }
    default:
      return { kind: "none" };
  }
}

/** Step 8: the Search Query (SUB_SEARCH_QUERY, SUB_SEARCH_QUERY_WRITE, SEARCH_QUERY_FORMATS). */
function parseQuery(ctx: OpContext, format: string | undefined): ParsedQuery | null {
  const query = ctx.request.query;
  if (query === undefined || query === null) {
    if (BY_QUERY.has(ctx.operation)) {
      throw new CrudError("INVALID_INPUT", `${ctx.operation} needs a Search Query`, { rule: "SUB_SEARCH_QUERY_WRITE" });
    }
    return null; // SUB_EMPTY
  }
  const options = searchQueryOptions(ctx); // design 6.4: ECSON values are read with the Server's codec (D75)
  let filter: Filter;
  if (isModel(query)) {
    filter = parseSearchQuery({ filter: query.filter }, options); // D26: limits still apply to a built model
  } else {
    const chosen = format as string;
    if (chosen !== UNQUERY_JSON && chosen !== UNQUERY_SQL) {
      if (typeof query.text !== "string") throw new CrudError("INVALID_INPUT", "the Search Query text must be a string", { rule: "SUB_SEARCH_QUERY" });
      if (query.and !== undefined) {
        // D87: a native Search Query cannot be combined exactly with UnQuery conditions (principle 5).
        throw new CrudError("UNSUPPORTED", `a Search Query in ${chosen} cannot be combined with other conditions`, { rule: "SEARCH_QUERY_FORMATS" });
      }
      return { filter: null, native: { format: chosen, text: query.text } }; // SEARCH_QUERY_FORMATS
    }
    filter = parseSearchQuery({ format: chosen, text: query.text }, options);
    if (query.and !== undefined) {
      // HTTP_QUERY_METHOD: combined with `and`, flattening top-level conjunctions (same meaning, no extra depth), and
      // the combined Search Query checked as a whole (D87).
      const parts = [filter, query.and].flatMap((f) => (f.type === "and" ? f.filters : [f]));
      filter = parseSearchQuery({ filter: and(parts) }, options);
    }
  }
  assertOperators(filter, ctx.caps.operators); // UnQuery OPS_UNSUPPORTED_FAIL
  return { filter };
}

/** D86: canonical IDs of the written Resources, in the order of the operation's result (the Subject order). */
function writtenIds(ctx: OpContext, resources: readonly Resource[]): ResourceId[] {
  const key = ctx.info.key;
  const opts = { codec: ctx.server.codec };
  const ids: ResourceId[] = [];
  for (const resource of resources) {
    const id = idOf(resource, key, opts);
    if (id !== undefined) ids.push(canonicalId(id, key, opts));
  }
  return ids;
}

/** Defaults of the Output metadata when negotiation itself fails. */
export interface MetaDefaults {
  readonly specs: Record<string, string>;
  readonly representation: Representation;
}

/** What steps 1 to 8 leave to the execution (D167). */
interface Validated {
  readonly ctx: OpContext;
  readonly subject: Subject;
  readonly listVerb: boolean;
  readonly collection: string;
}

/**
 * D167, ASYNC_PROGRESS: the `progress` providers receive while an operation runs asynchronously. Values that are not
 * non-negative integers with `total >= done` are ignored; a throwing listener never fails the operation.
 */
function guardProgress(listener: (done: number, total?: number) => void): (done: number, total?: number) => void {
  return (done, total) => {
    if (!Number.isSafeInteger(done) || done < 0) return;
    if (total !== undefined && (!Number.isSafeInteger(total) || total < done)) return;
    try {
      if (total === undefined) listener(done);
      else listener(done, total);
    } catch {
      // ignored: progress is informative (ASYNC_PROGRESS is a MAY), the operation goes on
    }
  };
}

/**
 * Runs one operation through the pipeline of design 6.3, then its composition (6.7) and the write policy (6.8). With
 * an execution hook (D167) the mode is negotiated at step 1 (ASYNC_SERVER_MATRIX); steps 2 to 8 always run here, so
 * their failures are synchronous (S87); an asynchronous run hands steps 9 to 11 to the hook as `run`.
 */
export async function executeOperation(server: ServerState, defaults: MetaDefaults, request: OperationRequest): Promise<OperationResult> {
  const sink = new WarningSink(server.codes);
  const meta: ResultMeta = {
    representation: defaults.representation,
    specs: { ...defaults.specs },
    // META_CORRELATION_ID: echoed, or a new UUIDv7.
    correlationId: typeof request.meta?.correlationId === "string" ? request.meta.correlationId : server.newUuid(),
    warnings: [],
  };
  const counters: Counters = {};
  const operation = request.operation;
  const isWrite = WRITES.has(operation);

  /** The failure of the operation, with its counters and Warnings (the same for both modes, D167). */
  const failure = (error: unknown): OperationResult => {
    const crud = toCrudError(server, error);
    Object.assign(meta, counters);
    delete meta.reserved; // D116: mirrors describe a Resource the operation returned
    delete meta.annotations; // D138: annotations describe a successful Result
    if (isWrite) meta.modifiedCount = counters.modifiedCount ?? 0; // META_MODIFIED_COUNT, WRITE_MODIFIED_COUNT
    delete meta.upserted; // META_UPSERTED describes a Resource that was written
    // The failing Warnings of STRICT_WARNINGS travel in `data.warnings`; the others stay in `meta.warnings`.
    const failing = crud.code === "STRICT_WARNINGS" ? new Set((crud.data.warnings as Warning[] | undefined ?? []).map((w) => JSON.stringify(w))) : new Set<string>();
    meta.warnings = sink.list.filter((w) => !failing.has(JSON.stringify(w)));
    return { ok: false, error: crud, meta };
  };

  /** Steps 9 to 11, the execution, the Projection and the Output metadata (D167: the closure of an asynchronous run). */
  const complete = async ({ ctx, subject, listVerb }: Validated): Promise<OperationResult> => {
    // 9 to 11 and the execution: each composition runs the hooks, the write policy, `prepare` and the strict policy.
    let resources: Resource[] | Resource;
    switch (subject.kind) {
      case "id":
        resources = operation === "get" ? await get(ctx, subject.id) : await deleteById(ctx, subject.id);
        break;
      case "create":
        resources = await create(ctx, subject.resources);
        break;
      case "clone":
        resources = await clone(ctx, subject.id, subject.patch, subject.newId);
        break;
      case "patch":
        resources = subject.id !== undefined ? await patchById(ctx, subject.id, subject.patch) : await patchByQuery(ctx, subject.patch);
        break;
      case "replace":
        resources = subject.id !== undefined ? await replaceById(ctx, subject.id, subject.resource) : await replaceByQuery(ctx, subject.resource);
        break;
      default:
        resources = listVerb ? await list(ctx) : await deleteByQuery(ctx);
    }
    // META_PROTOCOL_MIRROR (D116): the stored Resource of a single-Resource write, before Projection and `return=minimal`.
    if (SINGLE_WRITES.has(operation) || (operation === "create" && !Array.isArray(request.resources))) keepReserved(ctx, (resources as Resource[])[0]);
    Object.assign(meta, counters);
    meta.warnings = [...sink.list];
    if (WRITES_BY_ID.has(operation)) meta.ids = writtenIds(ctx, resources as Resource[]); // HTTP_LOCATION, HTTP_CLONE (D86)
    if (!isWrite) return { ok: true, resources, meta };
    // META_RES_DEFAULT, RES_EMPTY, META_PREFER_STATUS: deletes default to minimal, other writes to representation.
    const preference = request.meta?.returnPreference ?? (DELETES.has(operation) ? "minimal" : "representation");
    meta.returnApplied = preference;
    if (preference === "minimal") return { ok: true, resources: null, meta };
    const projection = ctx.params.projection;
    const written = resources as Resource[];
    // PARAM_PROJECTION_WRITE: the Projection applies to the returned Resources only (none for deletes, D59).
    return { ok: true, resources: projection === null || DELETES.has(operation) ? written : written.map((r) => applyProjection(r, projection)), meta };
  };

  const hook = server.extensions.execution;
  let mode: "sync" | "async" = "sync";
  let support: ExecutionSupport = "sync";
  let validated: Validated;
  try {
    // D85: the Protocol adapter's Warnings come first; a malformed one is a programming error (INTERNAL, D19).
    for (const warning of request.warnings ?? []) sink.warn(warning);
    // 1. Specification versions (META_CRUD_RANGE_MATCH, META_CRUD_SPECS).
    meta.specs = negotiateSpecs(server.specs, request.meta?.require);
    // 2. Output representation and Search Query format (META_RES_PREFERENCE, META_RES_FALLBACK, META_RES_TIE).
    meta.representation = negotiateRepresentation(request.meta?.accept, server.representations);
    // D167: the execution mode (ASYNC_SERVER_MATRIX, ASYNC_CLIENT_DEFAULT). Without an execution hook `meta.async` is
    // ignored: a Server without the extension follows no Async rule. The hook is asked only about a Base operation or
    // one an enabled extension declares (D155); any other operation, or a non-string Collection, is synchronous: the
    // steps below report it (step 5 UNSUPPORTED, step 4 COLLECTION_SLUG).
    const known = typeof operation === "string" && (OPERATIONS.includes(operation) || server.extensions.isListOperation(operation));
    if (hook !== undefined && known && typeof request.collection === "string") {
      support = hook.support(operation, request.collection);
      mode = negotiateExecution(support, request.meta?.async);
    }
    let provider: Provider = server.provider;
    let caps = provider.capabilities();
    // D155: an operation an enabled extension adds (`listByView`) is of the `list` verb.
    const extra = server.extensions.isListOperation(operation);
    const listVerb = operation === "list" || extra;
    const takesQuery = listVerb || BY_QUERY.has(operation);
    const query = request.query;
    // A built model has no format to negotiate (D87).
    const text = takesQuery && query !== undefined && query !== null && !isModel(query) ? query : undefined;
    let format = text !== undefined ? negotiateQueryFormat(text.format, [UNQUERY_JSON, UNQUERY_SQL, ...caps.queryFormats]) : undefined;
    // D85: nothing later can change the Protocol's Warnings, so the strict policy runs on them before any I/O.
    assertStrict(sink, request.meta?.strict ?? LENIENT);
    // 3. Authorization.
    if (server.authorize !== undefined && !(await server.authorize(request))) {
      throw new CrudError("ACCESS_DENIED", "the Client is not allowed to perform this operation");
    }
    // 4. Collection (COLLECTION_SLUG, COLLECTION_NOT_FOUND, COLLECTION_CREATE_IMPLICIT).
    const slug = request.collection;
    let reserved = false;
    if (extra && (typeof slug !== "string" || !isSlug(slug) || server.extensions.claimant(slug) !== undefined)) {
      // D155, S79: an operation an extension adds runs on a data Collection, never on a reserved or claimed name.
      throw new CrudError("NOT_FOUND", `Collection ${String(slug)} not found`, { rule: "VIEW_COLLECTION", target: "collection" });
    }
    if (typeof slug !== "string" || !isSlug(slug)) {
      const claimant = typeof slug === "string" ? server.extensions.claimant(slug) : undefined;
      if (claimant === undefined) throw new CrudError("NOT_FOUND", `Collection ${String(slug)} not found`, { rule: "COLLECTION_SLUG", target: "collection" });
      const own = claimant.reservedProvider?.(slug);
      if (own === undefined) {
        // D62: a reserved Collection without a provider of its own cannot be used.
        throw new CrudError("UNSUPPORTED", `the Collection ${slug} of the ${claimant.name} extension cannot be used through this operation`, { rule: "COLLECTION_SLUG" });
      }
      // D138: the whole operation runs with the reserved provider, its capabilities and its transactions.
      reserved = true;
      provider = own;
      caps = own.capabilities();
      if (text !== undefined) format = negotiateQueryFormat(text.format, [UNQUERY_JSON, UNQUERY_SQL, ...caps.queryFormats]);
    }
    let info = await provider.collection(slug, {});
    let pendingCreate = false;
    if (info === null) {
      // D138: a reserved Collection the reserved provider does not know is NOT_FOUND, never created implicitly.
      if (!reserved && operation === "create" && caps.implicitCollections && provider.createCollection !== undefined) {
        info = { slug, key: ID_KEY }; // COLLECTION_CREATE_IMPLICIT, created right before the first write (D51)
        pendingCreate = true;
      } else {
        throw new CrudError("NOT_FOUND", `Collection ${slug} not found`, { rule: "COLLECTION_NOT_FOUND", target: "collection" });
      }
    }
    // 5. Operation: a Base operation, or one an enabled extension declares (D155).
    if (!extra && !OPERATIONS.includes(operation)) throw new CrudError("UNSUPPORTED", `the operation ${String(operation)} is not supported`);
    // 6. Parameters.
    const warn = (w: Warning): void => sink.warn(w);
    const params = parseParams(server, { operation, collection: slug, key: info.key, caps, warn, listVerb }, request.params);
    const ctx: OpContext = {
      server,
      request,
      operation,
      provider,
      info,
      caps,
      pendingCreate,
      strict: request.meta?.strict ?? LENIENT,
      sink,
      params,
      query: null,
      counters,
      io: provider,
    };
    // D138: the Field values the extensions read themselves, between steps 6 and 7.
    if (OWNING_WRITES.has(operation)) ctx.owned = await server.extensions.ownedValues({ operation, collection: slug }, hookCtx(ctx));
    // 7. Subject; for an extension list operation, its plan (D155).
    const subject = checkSubject(ctx);
    if (extra) ctx.plan = await server.extensions.resolveList({ operation, collection: slug, info, request, params: params.extension, caps }, hookCtx(ctx));
    // 8. Search Query.
    ctx.query = takesQuery ? parseQuery(ctx, format) : null;
    // D270: the declared collations of the Collection's Fields, for the operations that filter or sort a data Collection.
    if ((takesQuery || listVerb) && isSlug(slug)) ctx.collation = await server.extensions.collation({ operation, collection: slug }, hookCtx(ctx));
    validated = { ctx, subject, listVerb, collection: slug };
  } catch (error) {
    return failure(error);
  }
  if (hook === undefined || mode === "sync") {
    try {
      return await complete(validated);
    } catch (error) {
      return failure(error);
    }
  }

  // D167: an asynchronous run. The accepted result has the Warnings found so far; `run` resolves, once, exactly the
  // result the synchronous path would (same sink, counters and meta), and never rejects.
  const acceptedMeta: ResultMeta = { representation: meta.representation, specs: { ...meta.specs }, correlationId: meta.correlationId, warnings: [...sink.list] };
  const copyAccepted = (): ResultMeta => ({ ...acceptedMeta, specs: { ...acceptedMeta.specs }, warnings: [...acceptedMeta.warnings] });
  const internal = (message: string, error: unknown): OperationResult => {
    reportError(server, error); // design 6.9: the original never reaches the Client (D19)
    const failed = copyAccepted();
    if (isWrite) failed.modifiedCount = counters.modifiedCount ?? 0;
    return { ok: false, error: new CrudError("INTERNAL", message, { cause: error }), meta: failed };
  };
  let settled: Promise<OperationResult> | undefined;
  const run = (progress: (done: number, total?: number) => void): Promise<OperationResult> =>
    (settled ??= (async () => {
      validated.ctx.progress = guardProgress(progress); // ASYNC_PROGRESS: only while running asynchronously
      try {
        return await complete(validated);
      } catch (error) {
        return failure(error);
      }
    })().catch((error: unknown) => internal("the Server or the Data source failed", error)));
  try {
    // D186: the hook gets the accepted Metadata, so a failure it writes itself (ASYNC_STALLED) carries it exactly.
    const accepted = await hook.accept({ request, operation, collection: validated.collection, meta: copyAccepted(), run });
    if ("declined" in accepted) {
      // ASYNC_RUNNING_LIMIT: past the limit, an operation that supports both modes is answered as by a sync-only
      // Server (ASYNC_SERVER_MATRIX: a preference runs synchronously, a requirement fails with NEGOTIATION); an
      // async-only one fails with the hook's error. Nothing was created.
      if (support !== "both") return failure(accepted.declined);
      if (request.meta?.async === "prefer") return await run(() => {});
      return failure(new CrudError("NEGOTIATION", "the Server is running too many asynchronous operations; this operation can only run synchronously now", { rule: "ASYNC_RUNNING_LIMIT", data: { supported: ["sync"] } }));
    }
    return { ok: true, resources: null, accepted, meta: acceptedMeta };
  } catch (error) {
    // ASYNC_SERVER_MATRIX: "a preference MUST NOT make an operation fail". When the Server supports both modes and the
    // Client only prefers async, the failure goes to `onError` and the operation runs synchronously, through the
    // memoized `run`, so a run the hook already started is shared, never repeated (D167 item 4, amended).
    if (support === "both" && request.meta?.async === "prefer") {
      reportError(server, error);
      return await run(() => {});
    }
    return internal("the Server could not accept the asynchronous operation", error);
  }
}
