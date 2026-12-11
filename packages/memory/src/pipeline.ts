// D162: the native "pipeline" format of the memory provider, a stand-in for the native query language of a real Data
// source (SQL, an aggregation pipeline) so that Views over native and aggregated queries can be tested (D155). A
// pipeline is a JSON object `{ filter?, group? }`; the items it yields are the Collection's Resources (filtered) or, with
// `group`, aggregated rows without `_id` (VIEW_AGGREGATED). The member `out` (`{ "out": "<collection>" }`) stands for a
// writing stage, as MongoDB's `$out`: the format knows it so that it can refuse it, and the provider never runs it
// (VIEW_QUERY_READ_ONLY: when the View is written, `checkPipelineReadOnly`, and again in `prepare`).
import { CrudError, compareSortValues, isPlainObject, jsonTree, type RenderedQuery, type Resource } from "@crud-api/core";
import { createCodec, type Codec } from "@ecson/core";
import { parseJsonFilter, UnQueryError, type Filter } from "@unquery/core";

/** Media type of the pipeline format (D162). */
export const MEMORY_PIPELINE_FORMAT = "application/vnd.crud-api.memory-pipeline+json";

/** The codec when the Server sends none (design 6.4). */
export const DEFAULT_CODEC: Codec = createCodec();

type Aggregate = "sum" | "min" | "max" | "avg";
/** The aggregate members of `group`, in the order rows list them. */
const AGGREGATES: readonly Aggregate[] = ["sum", "min", "max", "avg"];
const GROUP_MEMBERS: ReadonlySet<string> = new Set(["by", "count", ...AGGREGATES]);

interface Output {
  /** The name of the column of the row. */
  readonly name: string;
  /** The field path read in dot notation, split. */
  readonly path: readonly string[];
}

export interface Group {
  readonly by: readonly Output[];
  /** The name of the `count` column. */
  readonly count: string | null;
  readonly aggregates: readonly (Output & { readonly kind: Aggregate })[];
}

export interface Pipeline {
  readonly filter: Filter | null;
  readonly group: Group | null;
}

/** Where a pipeline comes from, which fixes the rule of its INVALID_INPUT errors (D162). */
export type PipelineSource = { readonly kind: "native"; readonly text: string } | { readonly kind: "view"; readonly query: RenderedQuery };

const encodingError = (message: string): CrudError => new CrudError("INVALID_INPUT", message, { rule: "VIEW_TEMPLATE_ENCODING" });

/** The members of a pipeline that would change data (S110): known to the format, never run. */
export const WRITING_MEMBERS: ReadonlySet<string> = Object.freeze(new Set(["out"]));

/** The first writing member of a parsed pipeline, if any. */
const writingMember = (value: unknown): string | undefined => (isPlainObject(value) ? Object.keys(value).find((member) => WRITING_MEMBERS.has(member)) : undefined);

/**
 * S82: a bound value is data, but a plain object (also inside a list) put back in the pipeline would be read as filter
 * structure (UnQuery operators). Checked on the host value, so ECSON typed values (a `Date`) stay values.
 */
function assertNoObject(value: unknown): void {
  if (Array.isArray(value)) for (const element of value) assertNoObject(element);
  else if (isPlainObject(value)) throw encodingError("an object cannot be bound in a pipeline: it would change the query");
}

/**
 * VIEW_TEMPLATE_ENCODING: the text of a rendered view query, whose value segments are bound, never pasted. Each value
 * becomes a unique placeholder JSON string (one that no text segment contains), so the text parses as JSON and the
 * placeholders are then replaced by their values, with their types. A value inside a string literal would be pasted
 * into it, and a value as a key would name a member: both are refused.
 */
function parseText(segments: readonly (string | { readonly value: unknown })[], invalid: (message: string) => CrudError): unknown {
  let prefix = "\u0001value-";
  while (segments.some((segment) => typeof segment === "string" && segment.includes(prefix))) prefix += "x";
  const bound = new Map<string, unknown>();
  let text = "";
  let inString = false;
  let escaped = false;
  for (const segment of segments) {
    if (typeof segment === "string") {
      for (const char of segment) {
        if (!inString) inString = char === '"';
        else if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
      }
      text += segment;
      continue;
    }
    if (inString) throw encodingError("a bound value cannot be inside a string literal of a native query");
    assertNoObject(segment.value);
    const placeholder = `${prefix}${bound.size}`;
    bound.set(placeholder, segment.value);
    text += JSON.stringify(placeholder);
  }
  let tree: unknown;
  try {
    tree = JSON.parse(text);
  } catch {
    throw invalid("the pipeline is not valid JSON");
  }
  const bind = (node: unknown): unknown => {
    if (typeof node === "string") {
      if (bound.has(node)) return bound.get(node);
      if (node.includes(prefix)) throw encodingError("a bound value cannot be part of a longer string of a native query");
      return node;
    }
    if (Array.isArray(node)) return node.map(bind);
    if (isPlainObject(node)) {
      return Object.fromEntries(
        Object.entries(node).map(([key, member]) => {
          if (key.includes(prefix)) throw encodingError("a bound value cannot be a member name of a native query");
          return [key, bind(member)];
        }),
      );
    }
    return node;
  };
  return bind(tree);
}

function outputs(value: unknown, member: string, invalid: (message: string) => CrudError): Output[] {
  if (!isPlainObject(value)) throw invalid(`group.${member} must be an object of output name to field path`);
  return Object.entries(value).map(([name, path]) => {
    if (typeof path !== "string" || path === "" || path.split(".").includes("")) throw invalid(`group.${member}.${name} must be a field path in dot notation`);
    return { name, path: path.split(".") };
  });
}

function parseGroup(value: unknown, invalid: (message: string) => CrudError): Group {
  if (!isPlainObject(value)) throw invalid("group must be an object");
  for (const member of Object.keys(value)) if (!GROUP_MEMBERS.has(member)) throw invalid(`group.${member} is not a group member`);
  const by = value.by === undefined ? [] : outputs(value.by, "by", invalid);
  let count: string | null = null;
  if (value.count !== undefined) {
    if (typeof value.count !== "string" || value.count === "") throw invalid("group.count must be an output name");
    count = value.count;
  }
  const aggregates = AGGREGATES.flatMap((kind) => (value[kind] === undefined ? [] : outputs(value[kind], kind, invalid).map((output) => ({ ...output, kind }))));
  const names = [...by.map((o) => o.name), ...(count === null ? [] : [count]), ...aggregates.map((o) => o.name)];
  if (new Set(names).size !== names.length) throw invalid("the output names of group must be distinct");
  return { by, count, aggregates };
}

/**
 * Parses a pipeline, in `prepare` (pure). INVALID_INPUT for a malformed one: rule VIEW_QUERY for a view, rule
 * SEARCH_QUERY_FORMATS for the `native` text of a `list`; VIEW_TEMPLATE_ENCODING for a misplaced bound value.
 * UNSUPPORTED for a writing member (`out`): rule VIEW_QUERY_READ_ONLY for a view, SEARCH_QUERY_FORMATS for a `list`.
 */
export function parsePipeline(source: PipelineSource, codec: Codec = DEFAULT_CODEC): Pipeline {
  const rule = source.kind === "view" ? "VIEW_QUERY" : "SEARCH_QUERY_FORMATS";
  const invalid = (message: string): CrudError => new CrudError("INVALID_INPUT", `invalid pipeline: ${message}`, { rule });
  let value: unknown;
  if (source.kind === "native") {
    try {
      value = JSON.parse(source.text);
    } catch {
      throw invalid("the text is not valid JSON");
    }
  } else value = source.query.kind === "text" ? parseText(source.query.segments, invalid) : source.query.value;
  if (!isPlainObject(value)) throw invalid("a pipeline is a JSON object");
  const writing = writingMember(value);
  if (writing !== undefined) {
    // VIEW_QUERY_READ_ONLY (S110): refused when the View is written; a View stored before is refused here as well.
    throw new CrudError("UNSUPPORTED", `the pipeline member ${writing} writes, and a ${source.kind === "view" ? "View" : "Search Query"} only reads`, {
      rule: source.kind === "view" ? "VIEW_QUERY_READ_ONLY" : "SEARCH_QUERY_FORMATS",
    });
  }
  for (const member of Object.keys(value)) if (member !== "filter" && member !== "group") throw invalid(`${member} is not a pipeline member`);
  let filter: Filter | null = null;
  if (value.filter !== undefined) {
    if (!isPlainObject(value.filter)) throw invalid("filter must be an UnQuery JSON filter object");
    const tree = jsonTree(value.filter, codec) as Record<string, never>;
    try {
      filter = parseJsonFilter(tree, { ecson: codec });
    } catch (error) {
      // A filter UnQuery cannot parse is malformed, an unknown operator included; the operators this provider
      // declares are checked apart (`assertOperators`, UNSUPPORTED).
      if (error instanceof UnQueryError) throw invalid(`filter: ${error.message}`);
      throw error;
    }
  }
  return { filter, group: value.group === undefined ? null : parseGroup(value.group, invalid) };
}

/**
 * VIEW_QUERY_READ_ONLY (S110), `Provider.checkViewQuery` for this format, when a View is written (pure): UNSUPPORTED,
 * rule VIEW_QUERY_READ_ONLY, for a writing member (`out`). The value segments are placeholders, so a text that is not
 * JSON or a misplaced value is left to `parsePipeline` when the View runs.
 */
export function checkPipelineReadOnly(query: RenderedQuery): void {
  let value: unknown;
  if (query.kind === "text") {
    try {
      value = parseText(query.segments, (message) => new CrudError("INVALID_INPUT", message, { rule: "VIEW_QUERY" }));
    } catch (error) {
      if (error instanceof CrudError) return; // reported when the View runs
      throw error;
    }
  } else value = query.value;
  const writing = writingMember(value);
  if (writing !== undefined) throw new CrudError("UNSUPPORTED", `the pipeline member ${writing} writes, and a View only reads`, { rule: "VIEW_QUERY_READ_ONLY" });
}

/** The value at a field path in dot notation: own members of objects, indexes of arrays; `undefined` when missing. */
function read(resource: Resource, path: readonly string[]): unknown {
  let value: unknown = resource;
  for (const segment of path) {
    if (Array.isArray(value) && /^(0|[1-9][0-9]*)$/.test(segment)) value = value[Number(segment)];
    else if (isPlainObject(value) && Object.hasOwn(value, segment)) value = value[segment];
    else return undefined;
  }
  return value;
}

/**
 * `group`: one row per distinct tuple of `by` values, in first-appearance order (a missing value is `null`). `count`
 * is the rows of the group; `sum` and `avg` go over the finite numbers (others ignored; `sum` is 0 and `avg` `null`
 * without any); `min` and `max` compare with `compareSortValues` and ignore missing and `null` (`null` without any).
 */
export function groupRows(group: Group, resources: readonly Resource[], codec: Codec = DEFAULT_CODEC): Resource[] {
  const groups = new Map<string, { by: unknown[]; members: Resource[] }>();
  for (const resource of resources) {
    const by = group.by.map((output) => read(resource, output.path) ?? null);
    const key = JSON.stringify(jsonTree(by, codec)); // the ECSON form tells 1 from "1" and equal Dates apart
    const entry = groups.get(key);
    if (entry === undefined) groups.set(key, { by, members: [resource] });
    else entry.members.push(resource);
  }
  const extreme = (values: readonly unknown[], sign: 1 | -1): unknown => {
    let best: unknown = null;
    for (const value of values) {
      if (value === undefined || value === null) continue;
      if (best === null || compareSortValues(value, best, { codec }) * sign < 0) best = value;
    }
    return best;
  };
  return [...groups.values()].map(({ by, members }) => {
    const row: [string, unknown][] = group.by.map((output, i) => [output.name, by[i]]);
    if (group.count !== null) row.push([group.count, members.length]);
    for (const { kind, name, path } of group.aggregates) {
      const values = members.map((member) => read(member, path));
      const numbers = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
      const sum = numbers.reduce((total, n) => total + n, 0);
      row.push([name, kind === "sum" ? sum : kind === "avg" ? (numbers.length === 0 ? null : sum / numbers.length) : extreme(values, kind === "min" ? 1 : -1)]);
    }
    return Object.fromEntries(row);
  });
}
