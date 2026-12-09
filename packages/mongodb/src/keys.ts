// D194: Resource IDs and MongoDB's `_id`. An `_id` key keeps the string ID in `_id`; a composite key inside `_id` keeps
// an `_id` document with exactly the key members, in key order (MongoDB compares documents member by member, in
// order, so the same Resource ID must always be the same document); a composite key at the top level keeps the
// canonical ID text in `_id`, so that `_id`'s unique index makes the Resource ID unique, and never returns it.

import { canonicalId, CrudError, downgrade, idOf, isIdString, isPlainObject, parseCompositeId, type KeySpec, type Path, type Resource, type ResourceId } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { formatPath } from "@unquery/core";
import { DBRef, Decimal128, Double, Int32, Long, Timestamp, type Document } from "mongodb";
import { foreignId } from "./errors.ts";
import { fromBson, MONGO_NATIVE_TAGS, toBson } from "./values.ts";

/** Where a key keeps the Resource ID: `_id` itself, members of an `_id` document, or top-level Fields. */
export type KeyShape = "id" | "inside" | "top";

/** The members of an `_id` document a composite key inside `_id` describes, in key order; `null` marks a key value. */
type Tree = Map<string, Tree | null>;

/** Why MongoDB cannot keep a key exactly (D194), or `undefined` when it can. */
export function keyProblem(key: KeySpec): string | undefined {
  if (key.kind === "id") return undefined;
  if (key.paths.length === 0) return "a composite key needs at least one path";
  const inside = key.paths.filter((path) => path[0] === "_id");
  if (inside.length === 0) return undefined;
  // `_id` alone would hold only part of the Resource ID, so its unique index would not make the Resource ID unique.
  if (inside.length !== key.paths.length) return "a composite key is either inside `_id` or at the top level, not both";
  for (const path of inside) {
    if (path.length < 2) return "a composite key inside `_id` names members of `_id`, not `_id` itself";
    // Dotted paths address the members when reading (`_id.a.b`): a name with a dot or a leading `$` has no such path.
    for (const name of path.slice(1)) if (name.includes(".") || name.startsWith("$")) return `the key member ${JSON.stringify(name)} has no MongoDB dotted path`;
  }
  for (const [i, a] of inside.entries()) {
    for (const b of inside.slice(i + 1)) {
      const [short, long] = a.length <= b.length ? [a, b] : [b, a];
      if (short.every((name, at) => name === long[at])) return `the key paths ${formatPath(a)} and ${formatPath(b)} overlap`;
    }
  }
  return undefined;
}

/** D194: the shape of a key, or UNSUPPORTED (rule ID_COMP_KEY) when MongoDB cannot keep it exactly. */
export function keyShape(key: KeySpec): KeyShape {
  const problem = keyProblem(key);
  if (problem !== undefined) throw new CrudError("UNSUPPORTED", problem, { rule: "ID_COMP_KEY" });
  if (key.kind === "id") return "id";
  return key.paths[0]?.[0] === "_id" ? "inside" : "top";
}

function treeOf(paths: readonly Path[]): Tree {
  const tree: Tree = new Map();
  for (const path of paths) {
    let node = tree;
    path.slice(1).forEach((name, i, rest) => {
      if (i === rest.length - 1) node.set(name, null);
      else {
        let child = node.get(name);
        if (child === undefined || child === null) node.set(name, (child = new Map()));
        node = child;
      }
    });
  }
  return tree;
}

const MISSING = Symbol("missing");

/** The value at a key path, through plain objects (as the core's `idOf`). */
function valueAt(resource: Resource, path: Path): unknown {
  let node: unknown = resource;
  for (const name of path) {
    if (!isPlainObject(node) || !Object.hasOwn(node, name)) return MISSING;
    node = node[name];
  }
  return node === undefined ? MISSING : node;
}

/** Own data property, so that a `__proto__` member never reaches the prototype setter. */
function define(target: Record<string, unknown>, name: string, value: unknown): void {
  Object.defineProperty(target, name, { value, writable: true, enumerable: true, configurable: true });
}

/** The `_id` document of a key inside `_id`: the driver values at their members, in key order. */
function idDocument(tree: Tree, paths: readonly Path[], values: readonly unknown[]): Document {
  const at = new Map(paths.map((path, i) => [JSON.stringify(path.slice(1)), values[i]]));
  const build = (node: Tree, prefix: readonly string[]): Document => {
    const document: Document = {};
    for (const [name, child] of node) define(document, name, child === null ? at.get(JSON.stringify([...prefix, name])) : build(child, [...prefix, name]));
    return document;
  };
  return build(tree, []);
}

/** The first member of a Resource's `_id` that is not a key member, if any (D194: other members cannot be kept). */
function strayMember(value: unknown, tree: Tree, path: readonly string[]): readonly string[] | undefined {
  if (!isPlainObject(value)) return undefined;
  for (const name of Object.keys(value)) {
    const child = tree.get(name);
    if (child === undefined) return [...path, name];
    if (child !== null) {
      const stray = strayMember(value[name], child, [...path, name]);
      if (stray !== undefined) return stray;
    }
  }
  return undefined;
}

/** Whether a stored `_id` (host value) holds exactly the key members, in key order. */
function followsTree(value: unknown, tree: Tree): boolean {
  if (!isPlainObject(value)) return false;
  const names = Object.keys(value);
  if (names.length !== tree.size) return false;
  let i = 0;
  for (const [name, child] of tree) {
    if (names[i++] !== name) return false;
    if (child !== null && !followsTree(value[name], child)) return false;
  }
  return true;
}

/**
 * A key value as stored, exactly: a value the `nativeTypes` would downgrade, or that has no exact BSON form, is no
 * longer the same Resource ID once stored, so it fails (UNSUPPORTED, rule REPR_NATIVE_STORAGE).
 */
function exactValue(value: unknown, path: Path, native: ReadonlySet<string>, codec: Codec): unknown {
  const field = formatPath(path);
  if (downgrade({ v: value }, native, codec).fields.length > 0) {
    throw new CrudError("UNSUPPORTED", `${field}: a key value is stored as it is, and this one would be stored in its plain JSON form`, { rule: "REPR_NATIVE_STORAGE", data: { field } });
  }
  try {
    return toBson(value, codec);
  } catch (error) {
    if (error instanceof CrudError) throw new CrudError("UNSUPPORTED", `${field}: ${error.message}`, { rule: "REPR_NATIVE_STORAGE", data: { field }, cause: error });
    throw error;
  }
}

/**
 * D194: the MongoDB `_id` of a Resource that has its Resource ID: the string ID, the `_id` document in key order, or
 * the canonical ID text. Key values must be stored exactly (see `exactValue`), and an `_id` document must hold only
 * key members (UNSUPPORTED, rule ID_COMP_KEY). `native`: the tags stored natively (default all of MongoDB's).
 */
export function storedId(resource: Resource, key: KeySpec, codec: Codec, native: ReadonlySet<string> = MONGO_NATIVE_TAGS): unknown {
  const shape = keyShape(key);
  if (key.kind === "id") {
    if (typeof resource._id !== "string") throw new TypeError("the Resource has no Resource ID");
    return resource._id;
  }
  const values = key.paths.map((path) => {
    const value = valueAt(resource, path);
    if (value === MISSING) throw new TypeError(`the Resource has no value at the key path ${formatPath(path)}`);
    return exactValue(value, path, native, codec);
  });
  if (shape === "top") return idOf(resource, key, { codec });
  const tree = treeOf(key.paths);
  const stray = strayMember(resource._id, tree, ["_id"]);
  if (stray !== undefined) {
    const field = formatPath(stray);
    throw new CrudError("UNSUPPORTED", `${field}: the _id of this Collection holds only the members of its key`, { rule: "ID_COMP_KEY", data: { field } });
  }
  return idDocument(tree, key.paths, values);
}

/**
 * The MongoDB `_id` a Resource ID stands for (as `storedId` writes it). Throws INVALID_INPUT for an ID the key
 * rejects, and UNSUPPORTED for key values without a BSON form: in both cases no stored Resource has it.
 */
export function idValue(id: ResourceId, key: KeySpec, codec: Codec): unknown {
  const shape = keyShape(key);
  if (key.kind === "id") return id;
  if (shape === "top") return canonicalId(id, key, { codec });
  const values = parseCompositeId(id, key.paths, { codec }).map((value) => toBson(value, codec));
  return idDocument(treeOf(key.paths), key.paths, values);
}

/** The member `name` of the document `input` evaluates to, as an aggregation expression (`$` names too). */
const fieldOf = (input: unknown, name: string): Document => ({ $getField: { field: { $literal: name }, input } });

/**
 * D205: MongoDB's equality compares numbers across types (12, 12.0, `12n` and the decimal 12 are equal, also inside
 * documents and arrays), where the model tells `number`, `bigint` and decimals apart. One condition per numeric value
 * inside a key value pins the host type it reads as (`int` or `double` for a number, `long` for a bigint, `decimal`
 * for a decimal), on the value `at` evaluates to: paths go through `$getField` and `$arrayElemAt`, so no array is
 * traversed implicitly and no member name is read as a path.
 */
function numericTypes(value: unknown, at: unknown, checks: Document[]): void {
  if (value instanceof Timestamp) return; // a subclass of Long, compared apart from numbers
  if (typeof value === "number" || value instanceof Int32 || value instanceof Double) checks.push({ $in: [{ $type: at }, ["int", "double"]] });
  else if (typeof value === "bigint" || value instanceof Long) checks.push({ $eq: [{ $type: at }, "long"] });
  else if (value instanceof Decimal128) checks.push({ $eq: [{ $type: at }, "decimal"] });
  else if (value instanceof DBRef) numericTypes(value.oid, fieldOf(at, "$id"), checks);
  else if (Array.isArray(value)) value.forEach((element, i) => numericTypes(element, { $arrayElemAt: [at, i] }, checks));
  else if (isPlainObject(value)) for (const name of Object.keys(value)) numericTypes(value[name], fieldOf(at, name), checks);
}

/** `condition`, with the numeric type conditions of `checks` when there are any. */
const withTypes = (condition: Document, checks: readonly Document[]): Document => (checks.length === 0 ? condition : { ...condition, $expr: { $and: [...checks] } });

/**
 * D205: the stored documents whose `_id` is exactly one of `targets` (MongoDB `_id`s as `idValue` gives them):
 * `_id` equality, and for a key inside `_id` the numeric type conditions of `numericTypes`, so that a replace or a
 * remove never reaches a document whose `_id` differs only by numeric type (another Resource ID), even without a read
 * first.
 */
export function exactIdFilter(targets: readonly unknown[], key: KeySpec): Document {
  if (keyShape(key) !== "inside") return { _id: { $in: [...targets] } };
  const branches = targets.map((target) => {
    const checks: Document[] = [];
    numericTypes(target, "$_id", checks);
    return withTypes({ _id: target }, checks);
  });
  if (branches.every((branch) => branch.$expr === undefined)) return { _id: { $in: [...targets] } };
  return branches.length === 1 ? (branches[0] as Document) : { $or: branches };
}

/**
 * The filter of the stored documents that may hold the given Resource IDs (valid IDs of the key): `_id` equality for
 * `_id` keys and top-level composite keys (canonical text), and for keys inside `_id` equalities on the dotted member
 * paths, so that an `_id` written in another member order is found, and refused by `toResource`, rather than missed.
 * Dotted equalities also match inside arrays and across numeric types: the numeric type conditions of D205 leave out
 * the numeric twins, and callers keep the documents whose `readId` is one of the IDs. `$eq` keeps a regular
 * expression or a document a value, never a pattern or an operator.
 */
export function idFilter(ids: readonly ResourceId[], key: KeySpec, codec: Codec): Document {
  const shape = keyShape(key);
  if (key.kind === "id") return { _id: { $in: [...ids] } };
  if (shape === "top" || ids.length === 0) return { _id: { $in: ids.map((id) => canonicalId(id, key, { codec })) } };
  return {
    $or: ids.map((id) => {
      const values = parseCompositeId(id, key.paths, { codec });
      const condition: Document = {};
      const checks: Document[] = [];
      key.paths.forEach((path, i) => {
        const value = toBson(values[i], codec);
        define(condition, path.join("."), { $eq: value });
        numericTypes(value, path.slice(1).reduce<unknown>((at, name) => fieldOf(at, name), "$_id"), checks);
      });
      return withTypes(condition, checks);
    }),
  };
}

/**
 * The Resource ID a stored document claims, read from its `_id` alone (canonical), or `undefined` when its `_id`
 * cannot be one; an `_id` without a host value fails (UNSUPPORTED, rule ID_KEY). Whether the document follows the
 * key is `toResource`'s check.
 */
export function readId(document: Document, key: KeySpec, codec: Codec): ResourceId | undefined {
  const shape = keyShape(key);
  const id: unknown = document._id;
  if (shape !== "inside") return typeof id === "string" ? id : undefined;
  let host: unknown;
  try {
    host = fromBson(id, codec);
  } catch (error) {
    // Matched by the key's equalities, so it claims the requested values: reported, never skipped (D194).
    if (error instanceof CrudError) throw foreignId("its `_id` has no host value", error);
    throw error;
  }
  try {
    return idOf({ _id: host }, key, { codec });
  } catch (error) {
    if (error instanceof CrudError) return undefined; // a key value without an ID text is no requested Resource ID
    throw error;
  }
}

/**
 * A stored document as its Resource (`fromBson`), after D194's check that its `_id` follows the key: a valid string
 * ID, an `_id` document with exactly the key members in key order, or the canonical ID text of the key Fields (then
 * dropped). Anything else, such as an `ObjectId` written by another tool, is UNSUPPORTED (rule ID_KEY).
 */
export function toResource(document: Document, key: KeySpec, codec: Codec): Resource {
  const shape = keyShape(key);
  if (shape === "id") {
    if (!isIdString(document._id)) throw foreignId("its `_id` is not a string Resource ID");
    return fromBson(document, codec) as Resource;
  }
  if (shape === "inside" && key.kind === "composite") {
    const resource = fromBson(document, codec) as Resource;
    if (!followsTree(resource._id, treeOf(key.paths))) throw foreignId("its `_id` does not hold exactly the key members, in key order");
    return resource;
  }
  const { _id: stored, ...rest } = document;
  const resource = fromBson(rest, codec) as Resource;
  let id: ResourceId | undefined;
  try {
    id = idOf(resource, key, { codec });
  } catch (error) {
    if (!(error instanceof CrudError)) throw error;
    id = undefined; // key Fields without an ID text: the stored `_id` cannot be their ID
  }
  if (typeof stored !== "string" || id !== stored) throw foreignId("its `_id` is not the Resource ID of its key Fields");
  return resource;
}
