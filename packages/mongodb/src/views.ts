// The native View format (D200, VIEW_QUERY, VIEW_AGGREGATED): a MongoDB aggregation pipeline, run by `find` before the
// Client's filter and sort (VIEW_COMBO_QUERY, VIEW_COMBO_SORT). The View's values are BSON values in the pipeline,
// never text, and only where MongoDB reads them as values (VIEW_TEMPLATE_ENCODING, D209). Only stages that read are
// allowed, and server-side JavaScript and random operators are refused at any depth, so a View can neither write nor
// run code, and reads the same items each time (PROVIDER_EXACT_OR_FAIL: refused in `prepare`, before any I/O).

import { CrudError, isPlainObject, type RenderedQuery } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { BSONRegExp, DBRef, type Document } from "mongodb";
import { toBson } from "./values.ts";

/** The media type of the format (D200): a JSON array of aggregation stages. */
export const MONGO_PIPELINE_FORMAT = "application/vnd.mongodb.pipeline+json";

/**
 * D200: the stages a View may use by default (option `viewStages` replaces the list). Decision (D209): without `$sample`,
 * which D200 lists: `find` reads a View several times (statistics, page), and a random sample differs each time.
 */
export const VIEW_STAGES: ReadonlySet<string> = Object.freeze(
  new Set([
    "$match",
    "$project",
    "$addFields",
    "$set",
    "$unset",
    "$group",
    "$sort",
    "$limit",
    "$skip",
    "$count",
    "$unwind",
    "$bucket",
    "$bucketAuto",
    "$sortByCount",
    "$replaceRoot",
    "$replaceWith",
    "$facet",
    "$setWindowFields",
    "$densify",
    "$fill",
  ]),
);

/** Stages that write: a `find` never runs them, whatever `viewStages` lists (checked when the provider is created). */
export const WRITING_STAGES: ReadonlySet<string> = Object.freeze(new Set(["$out", "$merge"]));

/**
 * Operators refused at any depth, with the reason: server-side JavaScript (D200), and random results (D209), since
 * `find` reads a View several times and each read must see the same items.
 */
const FORBIDDEN_OPERATORS: ReadonlyMap<string, string> = new Map([
  ["$where", "runs JavaScript on the server"],
  ["$function", "runs JavaScript on the server"],
  ["$accumulator", "runs JavaScript on the server"],
  ["$rand", "gives random values, which differ between the reads of one list"],
  ["$sampleRate", "matches at random, which differs between the reads of one list"],
]);

/** Query operators whose direct operand is one value (D209): a bound value is that value. */
const VALUE_OPERATORS: ReadonlySet<string> = new Set(["$eq", "$gt", "$gte", "$lt", "$lte", "$ne"]);

const invalid = (message: string): CrudError => new CrudError("INVALID_INPUT", `invalid pipeline: ${message}`, { rule: "VIEW_QUERY" });
const unsupported = (message: string): CrudError => new CrudError("UNSUPPORTED", message, { rule: "VIEW_QUERY" });
const encodingError = (message: string): CrudError => new CrudError("INVALID_INPUT", message, { rule: "VIEW_TEMPLATE_ENCODING" });

/** A value of the View's parameters at its place in the pipeline. */
class Bound {
  readonly value: unknown;
  constructor(value: unknown) {
    this.value = value;
  }
}

/** Own data property, so that a `__proto__` member never reaches the prototype setter. */
function define(target: Record<string, unknown>, name: string, value: unknown): void {
  Object.defineProperty(target, name, { value, writable: true, enumerable: true, configurable: true });
}

/** S82: a plain object, also inside a list, would be read as part of the pipeline. */
function assertNoObject(value: unknown): void {
  if (Array.isArray(value)) for (const element of value) assertNoObject(element);
  else if (isPlainObject(value)) throw encodingError("an object cannot be bound in a pipeline: it would change the query");
}

/**
 * VIEW_TEMPLATE_ENCODING, as `@crud-api/memory`'s text pipelines: each value segment becomes a unique placeholder JSON
 * string (one that no text segment contains), the text is parsed as JSON, and each placeholder is replaced by its
 * value (`Bound`). A value inside a string literal would be pasted into it, a value as a key would name a member:
 * both refused.
 */
function parseText(segments: readonly (string | { readonly value: unknown })[]): unknown {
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
    throw invalid("the text is not valid JSON");
  }
  const bind = (node: unknown): unknown => {
    if (typeof node === "string") {
      if (bound.has(node)) return new Bound(bound.get(node));
      if (node.includes(prefix)) throw encodingError("a bound value cannot be part of a longer string of a native query");
      return node;
    }
    if (Array.isArray(node)) return node.map(bind);
    if (isPlainObject(node)) {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(node)) {
        if (key.includes(prefix)) throw encodingError("a bound value cannot be a member name of a native query");
        define(out, key, bind(node[key]));
      }
      return out;
    }
    return node;
  };
  return bind(tree);
}

interface Walk {
  readonly codec: Codec;
  readonly allowed: ReadonlySet<string>;
  /** Inside a `$match` query document (outside `$expr`): a string such as `"$$NOW"` is a value there. */
  readonly query?: boolean;
}

const PLACE = "a bound value is accepted only as a value (a Field's condition, the operand of $eq, $gt, $gte, $lt, $lte, $ne, an element of $in or $nin, an expression, $limit or $skip)";

/** A member name of the pipeline: well formed and without U+0000 (BSON names are C strings), and not a refused operator. */
function checkName(name: string): void {
  if (!name.isWellFormed() || name.includes("\u0000")) throw invalid("a member name that is not well formed or holds U+0000 has no BSON form");
  const reason = FORBIDDEN_OPERATORS.get(name);
  if (reason !== undefined) throw unsupported(`the operator ${name} ${reason} and is not allowed in a View`);
}

/** A leaf of the pipeline's own text as BSON: one with no BSON form is a malformed pipeline, not a bad value. */
function leaf(node: unknown, walk: Walk): unknown {
  try {
    return toBson(node, walk.codec);
  } catch (error) {
    if (error instanceof CrudError) throw invalid(error.message);
    throw error;
  }
}

/** A bound value as BSON (`toBson`). */
const bson = (bound: Bound, walk: Walk): unknown => toBson(bound.value, walk.codec);

/** Plain object members, names checked, rebuilt by `member(name, value)`. */
function members(node: Record<string, unknown>, member: (name: string, value: unknown) => unknown): Document {
  const out: Document = {};
  for (const name of Object.keys(node)) {
    checkName(name);
    define(out, name, member(name, node[name]));
  }
  return out;
}

/** An object whose members are all operators (`{ $gt: 1 }`), as MongoDB tells an operator object from a document. */
const isOperatorObject = (node: unknown): node is Record<string, unknown> =>
  isPlainObject(node) && Object.keys(node).length > 0 && Object.keys(node).every((name) => name.startsWith("$"));

/** Text of the author with no place for a bound value (D209): stage options, embedded document literals, `$sort`, ... */
function fixed(node: unknown, walk: Walk): unknown {
  if (node instanceof Bound) throw encodingError(`${PLACE}, not here`);
  if (Array.isArray(node)) return node.map((element) => fixed(element, walk));
  if (isPlainObject(node)) return members(node, (_, value) => fixed(value, walk));
  // D211: outside `$match` values, a stage option may still be read as an expression by MongoDB (an operator's own
  // argument the walk does not know): the time variables are refused there rather than evaluated once per read.
  if (!walk.query && typeof node === "string" && (variable(node, "$$NOW") || variable(node, "$$CLUSTER_TIME"))) {
    throw unsupported(`${node} is allowed in a View only in an expression, where it is one instant per list`);
  }
  return leaf(node, walk);
}

/** Inside `$literal`: everything is a value. */
function literal(node: unknown, walk: Walk): unknown {
  if (node instanceof Bound) return bson(node, walk);
  if (Array.isArray(node)) return node.map((element) => literal(element, walk));
  if (isPlainObject(node)) return members(node, (_, value) => literal(value, walk));
  return leaf(node, walk);
}

/**
 * D211: where `$$NOW` stands in a View's expressions. `prepare` has no clock, so `execute` replaces it with one instant
 * (`withNow`) for every read of the find; MongoDB's own `$$NOW` would be one instant per aggregation.
 */
class Now {}
const NOW = new Now();

/** Whether a string of an expression names the system variable `name` (alone or with a path after it). */
const variable = (text: string, name: string): boolean => text === name || text.startsWith(`${name}.`);

/** An aggregation expression: a bound value is `{ $literal: v }`, so MongoDB never reads it as a path or an operator. */
function expression(node: unknown, walk: Walk): unknown {
  if (node instanceof Bound) return { $literal: bson(node, walk) };
  if (Array.isArray(node)) return node.map((element) => expression(element, walk));
  if (isPlainObject(node)) return members(node, (name, value) => (name === "$literal" ? literal(value, walk) : expression(value, walk)));
  if (typeof node === "string") {
    // D211: one instant per find; the cluster time has no such stand-in, and differs between the reads of one list.
    if (variable(node, "$$CLUSTER_TIME")) throw unsupported("the variable $$CLUSTER_TIME differs between the reads of one list and is not allowed in a View");
    if (node === "$$NOW") return NOW;
    if (variable(node, "$$NOW")) throw unsupported("only $$NOW itself, without a path, is allowed in a View");
  }
  return leaf(node, walk);
}

/** Whether View stages use `$$NOW` (D211), so that `execute` must bind it (`withNow`). */
export function usesNow(node: unknown): boolean {
  if (node === NOW) return true;
  if (Array.isArray(node)) return node.some(usesNow);
  return isPlainObject(node) && Object.values(node).some(usesNow);
}

/** View stages with `$$NOW` bound to `now` (D211): `{ $literal: now }`, the same instant in every read of one find. */
export function withNow(node: unknown, now: Date): unknown {
  if (node === NOW) return { $literal: now };
  if (Array.isArray(node)) return node.map((element) => withNow(element, now));
  if (!isPlainObject(node)) return node;
  const out: Document = {};
  for (const name of Object.keys(node)) define(out, name, withNow(node[name], now));
  return out;
}

/** A value MongoDB's query language reads as a pattern or as operators where a value is expected: a regex or a document. */
function holdsPatternOrDocument(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsPatternOrDocument);
  return value instanceof BSONRegExp || value instanceof DBRef || isPlainObject(value);
}

/** An element of `$in` or `$nin`: a value, never a regex (a pattern there) nor a document. */
function inElement(node: unknown, walk: Walk): unknown {
  if (!(node instanceof Bound)) return fixed(node, walk);
  const value = bson(node, walk);
  if (holdsPatternOrDocument(value)) throw encodingError("a bound regular expression or reference cannot be an element of $in or $nin: MongoDB would read it as a pattern");
  return value;
}

/** The operators of a Field's condition (`{ $gt: v, $lt: w }`). */
function operators(node: Record<string, unknown>, walk: Walk): Document {
  return members(node, (name, value) => {
    if (VALUE_OPERATORS.has(name) && value instanceof Bound) {
      const bound = bson(value, walk);
      // `$ne` reads a regex as a pattern (`$not` of a match); `$eq` compares it as a value.
      if (name === "$ne" && bound instanceof BSONRegExp) throw encodingError("a bound regular expression cannot be the operand of $ne: MongoDB would read it as a pattern");
      return bound;
    }
    if (name === "$in" || name === "$nin") {
      if (value instanceof Bound) {
        const list = bson(value, walk);
        if (!Array.isArray(list)) throw encodingError(`the operand of ${name} must be a list`);
        if (holdsPatternOrDocument(list)) throw encodingError(`a bound regular expression or reference cannot be an element of ${name}: MongoDB would read it as a pattern`);
        return list;
      }
      return Array.isArray(value) ? value.map((element) => inElement(element, walk)) : fixed(value, walk);
    }
    if (name === "$not" && isOperatorObject(value)) return operators(value, walk);
    if (name === "$elemMatch" && isPlainObject(value)) return isOperatorObject(value) ? operators(value, walk) : query(value, walk);
    return fixed(value, walk);
  });
}

/** A Field's whole condition: a bound value is `{ $eq: v }` (a regex or a reference stays a value); an embedded document is literal. */
function condition(node: unknown, walk: Walk): unknown {
  if (node instanceof Bound) return { $eq: bson(node, walk) };
  if (isOperatorObject(node)) return operators(node, walk);
  return fixed(node, walk);
}

/** A query document (`$match`, members of `$and`, `$or`, `$nor`, `$elemMatch`): Fields and top-level operators. */
function query(node: unknown, outer: Walk): unknown {
  const walk: Walk = { ...outer, query: true };
  if (!isPlainObject(node)) return fixed(node, walk);
  return members(node, (name, value) => {
    if (name === "$and" || name === "$or" || name === "$nor") return Array.isArray(value) ? value.map((element) => query(element, walk)) : fixed(value, walk);
    if (name === "$expr") return expression(value, walk);
    if (name.startsWith("$")) return fixed(value, walk);
    return condition(value, walk);
  });
}

/** `$project`: a bound value sets the Field (`$literal`), so it never turns an inclusion into an exclusion. */
function projection(node: unknown, walk: Walk): unknown {
  if (!isPlainObject(node)) return fixed(node, walk);
  return members(node, (_, value) => {
    if (value instanceof Bound) return { $literal: bson(value, walk) };
    if (isPlainObject(value) && !isOperatorObject(value)) return projection(value, walk); // a nested projection
    return expression(value, walk);
  });
}

/** An object stage argument whose listed members are read by `read`, the others fixed. */
function options(node: unknown, walk: Walk, read: Readonly<Record<string, (value: unknown) => unknown>>): unknown {
  if (!isPlainObject(node)) return fixed(node, walk);
  return members(node, (name, value) => (Object.hasOwn(read, name) ? (read[name] as (value: unknown) => unknown)(value) : fixed(value, walk)));
}

/** Members that are each an expression (`$addFields` Fields, `$group` members, `output` accumulators). */
const expressions = (node: unknown, walk: Walk): unknown => (isPlainObject(node) ? members(node, (_, value) => expression(value, walk)) : fixed(node, walk));

/** `$limit` and `$skip`: a bound non-negative integer. */
function count(node: unknown, walk: Walk): unknown {
  if (!(node instanceof Bound)) return fixed(node, walk);
  const value = node.value;
  const integer = (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) || (typeof value === "bigint" && value >= 0n);
  if (!integer) throw encodingError("a bound value of $limit or $skip must be a non-negative integer");
  return bson(node, walk);
}

/** One stage's argument, by the position grammar of D209. */
function stageArgument(name: string, argument: unknown, walk: Walk, where: string): unknown {
  const pipeline = (value: unknown, member: string): unknown => stagesOf(value, walk, `${where}.${name}.${member}`);
  switch (name) {
    case "$match":
      return query(argument, walk);
    case "$project":
      return projection(argument, walk);
    case "$addFields":
    case "$set":
    case "$group":
      return expressions(argument, walk);
    case "$replaceWith":
    case "$sortByCount":
      return expression(argument, walk);
    case "$replaceRoot":
      return options(argument, walk, { newRoot: (value) => expression(value, walk) });
    case "$fill":
      // `partitionBy` and each output's `value` are expressions; `sortBy`, `partitionByFields` and `method` are fixed.
      return options(argument, walk, {
        partitionBy: (value) => expression(value, walk),
        output: (value) =>
          isPlainObject(value)
            ? members(value, (_, field) => options(field, walk, { value: (inner) => expression(inner, walk) }))
            : fixed(value, walk),
      });
    case "$bucket":
    case "$bucketAuto":
      return options(argument, walk, { groupBy: (value) => expression(value, walk), output: (value) => expressions(value, walk) });
    case "$setWindowFields":
      return options(argument, walk, {
        partitionBy: (value) => expression(value, walk),
        // Each output Field: its window operator's argument is an expression, its `window` bounds are fixed.
        output: (value) =>
          isPlainObject(value)
            ? members(value, (_, field) => (isPlainObject(field) ? members(field, (key, inner) => (key === "window" ? fixed(inner, walk) : expression(inner, walk))) : fixed(field, walk)))
            : fixed(value, walk),
      });
    case "$limit":
    case "$skip":
      return count(argument, walk);
    case "$facet":
      if (!isPlainObject(argument)) throw invalid(`${where}: $facet takes an object of pipelines`);
      return members(argument, (member, value) => pipeline(value, member));
    case "$lookup":
      if (!isPlainObject(argument)) throw invalid(`${where}: $lookup takes an object`);
      return options(argument, walk, { pipeline: (value) => pipeline(value, "pipeline"), let: (value) => expressions(value, walk) });
    case "$unionWith":
      return options(argument, walk, { pipeline: (value) => pipeline(value, "pipeline") });
    default:
      return fixed(argument, walk);
  }
}

/** A pipeline's stages: an array of one-member objects named by an allowed stage. */
function stagesOf(node: unknown, walk: Walk, where: string): Document[] {
  if (!Array.isArray(node)) throw invalid(`${where} must be a JSON array of stages`);
  return node.map((stage, i) => {
    if (!isPlainObject(stage) || Object.keys(stage).length !== 1) throw invalid(`${where}[${i}] must be an object with exactly one member, the stage`);
    const name = Object.keys(stage)[0] as string;
    checkName(name);
    if (!name.startsWith("$")) throw invalid(`${where}[${i}]: ${JSON.stringify(name)} is not a stage name`);
    // D260: a writing stage cites VIEW_QUERY_READ_ONLY when the View runs, as when it is written.
    if (WRITING_STAGES.has(name)) throw writingStage(`${where}[${i}]`, name);
    if (!walk.allowed.has(name)) throw unsupported(`the stage ${name} is not allowed in a View (D200)`);
    const out: Document = {};
    define(out, name, stageArgument(name, stage[name], walk, `${where}[${i}]`));
    return out;
  });
}

/**
 * The stages of a rendered View query (D200), in `prepare` (pure). The query is a text template of a JSON array of
 * one-member stage objects; each value is bound as BSON where its tag was (VIEW_TEMPLATE_ENCODING), by position (D209):
 * a Field's whole condition in a query document (`{ $eq: v }`), the operand of `$eq`, `$gt`, `$gte`, `$lt`, `$lte` and
 * `$ne` (not a regex), an element of `$in` or `$nin` (not a regex nor a document), an expression (`{ $literal: v }`:
 * `$addFields`, `$set` and `$project` Fields, `$group`, `$replaceWith`, `$replaceRoot.newRoot`, `$sortByCount`,
 * `$bucket` and `$bucketAuto` `groupBy` and `output`, `$setWindowFields` `partitionBy` and `output`, `$expr`, any
 * operator's argument), inside `$literal`, and a non-negative integer for `$limit` and `$skip`; anywhere else
 * INVALID_INPUT, rule VIEW_TEMPLATE_ENCODING. Operator names are kept as written. INVALID_INPUT, rule VIEW_QUERY, for a
 * malformed pipeline; UNSUPPORTED, rule VIEW_QUERY_READ_ONLY, for a writing stage (`$out`, `$merge`, D260);
 * UNSUPPORTED, rule VIEW_QUERY, for another stage outside `allowed` (sub-pipelines of `$facet`, `$lookup` and
 * `$unionWith` included) or a refused operator at any depth (`FORBIDDEN_OPERATORS`).
 *
 * Decision (D200): an object query (`json`) is refused, UNSUPPORTED, rule VIEW_TEMPLATE_ENCODING: its values arrive in
 * place of the tags, so a bound string cannot be told from the pipeline's own `"$field"` paths (VIEW_TEMPLATE_OBJECT).
 */
export function parsePipeline(query: RenderedQuery, codec: Codec, allowed: ReadonlySet<string>): Document[] {
  if (query.kind !== "text") {
    throw new CrudError("UNSUPPORTED", `an object query in ${MONGO_PIPELINE_FORMAT} cannot bind its values exactly: write the pipeline as a string template`, {
      rule: "VIEW_TEMPLATE_ENCODING",
    });
  }
  return stagesOf(parseText(query.segments), { codec, allowed }, "the pipeline");
}

/** The pipelines of a stage that hold stages (`$facet` members, `$lookup` and `$unionWith` `pipeline`). */
function subPipelines(name: string, argument: unknown): unknown[] {
  if (!isPlainObject(argument)) return [];
  if (name === "$facet") return Object.values(argument);
  if (name === "$lookup" || name === "$unionWith") return [argument.pipeline];
  return [];
}

const writingStage = (where: string, name: string): CrudError =>
  new CrudError("UNSUPPORTED", `${where}: the stage ${name} writes, and a View only reads (D200)`, { rule: "VIEW_QUERY_READ_ONLY" });

/** VIEW_QUERY_READ_ONLY: a writing stage (`WRITING_STAGES`) wherever a stage stands, sub-pipelines included. */
function assertNoWritingStage(node: unknown, where: string): void {
  if (!Array.isArray(node)) return;
  node.forEach((stage, i) => {
    if (!isPlainObject(stage)) return;
    for (const name of Object.keys(stage)) {
      if (WRITING_STAGES.has(name)) throw writingStage(`${where}[${i}]`, name);
      for (const pipeline of subPipelines(name, stage[name])) assertNoWritingStage(pipeline, `${where}[${i}].${name}`);
    }
  });
}

/**
 * VIEW_QUERY_READ_ONLY (S110), `Provider.checkViewQuery` for this format, when a View is written: UNSUPPORTED, rule
 * VIEW_QUERY_READ_ONLY, for a writing stage (`$out`, `$merge`) at the top or in a sub-pipeline. Pure. The query's value
 * segments are placeholders, so nothing else is checked here: a text that is not JSON, a misplaced value, a stage
 * outside the allow-list or a refused operator are left to `parsePipeline` when the View runs (it refuses the writing
 * stages too, with the same rule, D260). An object query is walked as it is (it never runs:
 * VIEW_TEMPLATE_ENCODING).
 */
export function checkPipelineReadOnly(query: RenderedQuery): void {
  let tree: unknown;
  if (query.kind === "text") {
    try {
      tree = parseText(query.segments);
    } catch (error) {
      if (error instanceof CrudError) return; // reported when the View runs
      throw error;
    }
  } else tree = query.value;
  assertNoWritingStage(tree, "the pipeline");
}
