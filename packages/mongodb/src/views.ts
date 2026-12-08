// The native View format (D200, VIEW_QUERY, VIEW_AGGREGATED): a MongoDB aggregation pipeline, run by `find` before the
// Client's filter and sort (VIEW_COMBO_QUERY, VIEW_COMBO_SORT). The View's values are BSON values in the pipeline,
// never text (VIEW_TEMPLATE_ENCODING, VIEW_TEMPLATE_OBJECT). Only stages that read are allowed, and server-side
// JavaScript is refused at any depth, so a View can neither write nor run code (PROVIDER_EXACT_OR_FAIL: refused in
// `prepare`, before any I/O).

import { CrudError, isPlainObject, type RenderedQuery } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { DBRef, type Document } from "mongodb";
import { toBson } from "./values.ts";

/** The media type of the format (D200): a JSON array of aggregation stages. */
export const MONGO_PIPELINE_FORMAT = "application/vnd.mongodb.pipeline+json";

/** D200: the stages a View may use by default (option `viewStages` replaces the list). */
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
    "$sample",
  ]),
);

/** Stages that write: a `find` never runs them, whatever `viewStages` lists (checked when the provider is created). */
export const WRITING_STAGES: ReadonlySet<string> = Object.freeze(new Set(["$out", "$merge"]));

/** D200: server-side JavaScript (`$where` in queries, `$function` and `$accumulator` in expressions), refused at any depth. */
const FORBIDDEN_OPERATORS: ReadonlySet<string> = new Set(["$where", "$function", "$accumulator"]);

/** The members of a stage that hold a pipeline (`$facet`: every member). */
const SUB_PIPELINES: Readonly<Record<string, readonly string[] | "all">> = { $facet: "all", $lookup: ["pipeline"], $unionWith: ["pipeline"] };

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

/**
 * Where a value sits: in the query language of `$match` (a string is a value), inside `$literal` (anything is a value),
 * or anywhere else, where MongoDB reads expressions and stage arguments (a string starting with `$` is a field path
 * or a variable, a document an expression).
 */
type Context = "query" | "literal" | "expression";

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

/**
 * VIEW_TEMPLATE_OBJECT: an object query arrives with the values in place of the exact tags and the rest as JSON. A
 * leaf that is not JSON (a date, a `bigint`, a reference) can only be a value; a string or a number is taken as
 * written (a value bound there cannot be told from the query's own text).
 */
function markValues(node: unknown): unknown {
  if (node === null || typeof node === "string" || typeof node === "boolean" || (typeof node === "number" && Number.isFinite(node))) return node;
  if (Array.isArray(node)) return node.map(markValues);
  if (isPlainObject(node)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(node)) define(out, key, markValues(node[key]));
    return out;
  }
  return new Bound(node);
}

/** Whether MongoDB would read a driver value as more than a value in an expression: a `$` string or a document. */
function readAsExpression(value: unknown): boolean {
  if (typeof value === "string") return value.startsWith("$");
  if (Array.isArray(value)) return value.some(readAsExpression);
  return isPlainObject(value) || value instanceof DBRef;
}

interface Walk {
  readonly codec: Codec;
  readonly allowed: ReadonlySet<string>;
}

/**
 * A bound value as BSON. In `$match`, a document (a reference) as a Field's whole condition is written `{ $eq: v }`, so
 * MongoDB does not read its `$rel` member as an operator. In expressions and stage arguments, a value MongoDB would
 * read as a field path, a variable or an expression has no encoding there: bound inside `$literal` it is a value.
 */
function bindValue(bound: Bound, context: Context, condition: boolean, walk: Walk): unknown {
  const value = toBson(bound.value, walk.codec);
  if (context === "literal") return value;
  if (context === "query") return condition && (isPlainObject(value) || value instanceof DBRef) ? { $eq: value } : value;
  if (readAsExpression(value)) {
    throw encodingError('a bound value starting with "$" or holding a reference would be read as a field path, a variable or an expression here: bind it inside { "$literal": ... }');
  }
  return value;
}

/** A member name of the pipeline as MongoDB would read it: well formed and without U+0000 (BSON names are C strings). */
function checkName(name: string): void {
  if (!name.isWellFormed() || name.includes("\u0000")) throw invalid("a member name that is not well formed or holds U+0000 has no BSON form");
}

/** A node of a stage's argument as BSON; `condition`: the node is the whole condition of a Field in `$match`. */
function convert(node: unknown, context: Context, condition: boolean, walk: Walk): unknown {
  if (node instanceof Bound) return bindValue(node, context, condition, walk);
  if (Array.isArray(node)) return node.map((element) => convert(element, context, false, walk));
  if (!isPlainObject(node)) return toBson(node, walk.codec);
  const out: Document = {};
  for (const key of Object.keys(node)) {
    checkName(key);
    if (FORBIDDEN_OPERATORS.has(key)) throw unsupported(`the operator ${key} runs JavaScript on the server and is not allowed in a View (D200)`);
    let inner: Context = context;
    if (key === "$literal") inner = "literal";
    else if (context === "query" && key === "$expr") inner = "expression";
    define(out, key, convert(node[key], inner, inner === "query" && !key.startsWith("$"), walk));
  }
  return out;
}

/** A pipeline's stages: an array of one-member objects named by an allowed stage. */
function stagesOf(node: unknown, walk: Walk, where: string): Document[] {
  if (!Array.isArray(node)) throw invalid(`${where} must be a JSON array of stages`);
  return node.map((stage, i) => {
    if (!isPlainObject(stage) || Object.keys(stage).length !== 1) throw invalid(`${where}[${i}] must be an object with exactly one member, the stage`);
    const name = Object.keys(stage)[0] as string;
    checkName(name);
    if (!name.startsWith("$")) throw invalid(`${where}[${i}]: ${JSON.stringify(name)} is not a stage name`);
    if (!walk.allowed.has(name)) throw unsupported(`the stage ${name} is not allowed in a View (D200)`);
    const argument = stage[name];
    const nested = SUB_PIPELINES[name];
    if (nested === undefined || !isPlainObject(argument)) return { [name]: convert(argument, name === "$match" ? "query" : "expression", false, walk) };
    const out: Document = {};
    for (const key of Object.keys(argument)) {
      checkName(key);
      if (FORBIDDEN_OPERATORS.has(key)) throw unsupported(`the operator ${key} runs JavaScript on the server and is not allowed in a View (D200)`);
      const pipeline = nested === "all" || nested.includes(key);
      define(out, key, pipeline ? stagesOf(argument[key], walk, `${where}[${i}].${name}.${key}`) : convert(argument[key], "expression", false, walk));
    }
    return { [name]: out };
  });
}

/**
 * The stages of a rendered View query (D200), in `prepare` (pure). `json` (an object query, VIEW_TEMPLATE_OBJECT): an
 * array of one-member objects whose member is an allowed stage; `text`: the same once parsed, each value bound as BSON
 * where its tag was (VIEW_TEMPLATE_ENCODING). Values become BSON with `toBson`; operator names are kept as written.
 * INVALID_INPUT, rule VIEW_QUERY, for a malformed pipeline; UNSUPPORTED, rule VIEW_QUERY, for a stage outside
 * `allowed` (sub-pipelines of `$facet`, `$lookup` and `$unionWith` included) or `$where`, `$function`, `$accumulator`
 * at any depth; INVALID_INPUT, rule VIEW_TEMPLATE_ENCODING, for a value that would change the query.
 */
export function parsePipeline(query: RenderedQuery, codec: Codec, allowed: ReadonlySet<string>): Document[] {
  const tree = query.kind === "text" ? parseText(query.segments) : markValues(query.value);
  return stagesOf(tree, { codec, allowed }, "the pipeline");
}
