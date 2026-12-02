// JSON Patch (RFC 6902 + RFC 6901) and JSON Merge Patch (RFC 7396) engines over ECSON host values
// (Base 4.4). Plain objects and arrays are traversed; every other object (Date, Map, Set, RegExp,
// bytes, UnknownTag, Temporal, ...) is a leaf value: a pointer cannot go inside it.
import { formatPath, valuesEqual } from "@unquery/core";
import { CrudError } from "./errors.ts";
import { assertValidId } from "./ids.ts";
import type { KeySpec, Path, Resource } from "./types.ts";

type Obj = Record<string, unknown>;

/** True for plain objects (prototype `Object.prototype` or `null`): the only objects a pointer can enter. */
export function isPlainObject(value: unknown): value is Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Own data property, so a `__proto__` key never reaches the prototype setter.
function define(target: Obj, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * Deep copy: plain objects and arrays recursively, `Date`, `Map`, `Set`, `RegExp`, typed arrays,
 * `ArrayBuffer` and `DataView` as new instances, so mutating the copy never reaches the source.
 * Other objects (UnknownTag, OpaqueTemporal, Temporal, class instances) are kept by reference:
 * they are immutable or opaque. Values are trees (no cycle detection).
 */
export function cloneValue<T>(value: T): T {
  return cloneAny(value) as T;
}

function cloneAny(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map(cloneAny);
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof Map) return new Map([...value].map(([k, v]) => [cloneAny(k), cloneAny(v)]));
  if (value instanceof Set) return new Set([...value].map(cloneAny));
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (ArrayBuffer.isView(value)) {
    const bytes = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
    if (value instanceof DataView) return new DataView(bytes as ArrayBuffer);
    // A Node `Buffer` (a Uint8Array subclass) through `Buffer.from`: `new Buffer(...)` is deprecated (DEP0005). Found
    // through `globalThis`, so the library never imports `node:buffer`.
    const host = (globalThis as { Buffer?: { isBuffer(v: unknown): boolean; from(v: ArrayBufferLike): unknown } }).Buffer;
    if (host !== undefined && host.isBuffer(value)) return host.from(bytes);
    const Ctor = value.constructor as new (buffer: ArrayBufferLike) => unknown;
    return new Ctor(bytes);
  }
  if (isPlainObject(value)) {
    const copy: Obj = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    for (const key of Object.keys(value)) define(copy, key, cloneAny(value[key]));
    return copy;
  }
  return value;
}

const fail = (message: string, rule = "SUB_JSON_PATCH"): never => {
  throw new CrudError("INVALID_PATCH", message, { rule });
};

// ---- JSON Pointer (RFC 6901) ----

function parsePointer(pointer: string, what: string): string[] {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) return fail(`${what} "${pointer}" is not a JSON Pointer`);
  return pointer
    .slice(1)
    .split("/")
    .map((token) => {
      if (/~(?![01])/.test(token)) return fail(`${what} "${pointer}" has an invalid escape`);
      return token.replace(/~1/g, "/").replace(/~0/g, "~");
    });
}

const INDEX = /^(0|[1-9][0-9]*)$/;

// Value at the tokens, or an INVALID_PATCH when a step is missing or enters a leaf value.
function resolve(root: unknown, tokens: readonly string[], pointer: string): unknown {
  let current = root;
  for (const token of tokens) {
    if (Array.isArray(current)) {
      if (!INDEX.test(token) || Number(token) >= current.length) return fail(`path "${pointer}" does not exist`);
      current = current[Number(token)];
    } else if (isPlainObject(current)) {
      if (!Object.hasOwn(current, token)) return fail(`path "${pointer}" does not exist`);
      current = current[token];
    } else {
      return fail(`path "${pointer}" goes inside a value that is neither an object nor an array`);
    }
  }
  return current;
}

// ---- JSON Patch (RFC 6902) ----

type Operation =
  | { op: "add" | "replace" | "test"; path: string; value: unknown }
  | { op: "remove"; path: string }
  | { op: "move" | "copy"; path: string; from: string };

const OPS = new Set(["add", "remove", "replace", "move", "copy", "test"]);

// SUB_JSON_PATCH: the whole document is validated before any operation runs (RFC 6902 section 4;
// members other than op, path, value and from are ignored).
function validate(ops: unknown): Operation[] {
  if (!Array.isArray(ops)) return fail("a JSON Patch document is an array of operations");
  return ops.map((raw, i): Operation => {
    if (!isPlainObject(raw)) return fail(`operation ${i} is not an object`);
    const op = raw["op"];
    if (typeof op !== "string" || !OPS.has(op)) return fail(`operation ${i} has an unknown "op"`);
    const path = raw["path"];
    if (typeof path !== "string") return fail(`operation ${i} needs a string "path"`);
    parsePointer(path, `operation ${i} "path"`);
    if (op === "add" || op === "replace" || op === "test") {
      if (!Object.hasOwn(raw, "value") || raw["value"] === undefined) return fail(`operation ${i} (${op}) needs a "value"`);
      return { op, path, value: raw["value"] };
    }
    if (op === "move" || op === "copy") {
      const from = raw["from"];
      if (typeof from !== "string") return fail(`operation ${i} (${op}) needs a string "from"`);
      parsePointer(from, `operation ${i} "from"`);
      // RFC 6902 4.4: "from" must not be a proper prefix of "path" (a location cannot move into its child).
      if (op === "move" && path.startsWith(from + "/")) return fail(`operation ${i}: cannot move "${from}" into its own child "${path}"`);
      return { op, path, from };
    }
    return { op: "remove", path };
  });
}

interface Root {
  doc: unknown;
}

function parentOf(root: Root, tokens: readonly string[], pointer: string): { container: unknown; key: string } {
  return { container: resolve(root.doc, tokens.slice(0, -1), pointer), key: tokens[tokens.length - 1] as string };
}

function setRoot(root: Root, value: unknown): void {
  // A Resource stays an object (conservative reading of SUB_JSON_PATCH: a whole-document result must be one).
  if (!isPlainObject(value)) fail("the patch would turn the Resource into a value that is not an object");
  root.doc = value;
}

function add(root: Root, pointer: string, value: unknown): void {
  const tokens = parsePointer(pointer, "path");
  if (tokens.length === 0) return setRoot(root, value);
  const { container, key } = parentOf(root, tokens, pointer);
  if (Array.isArray(container)) {
    if (key === "-") container.push(value);
    else if (INDEX.test(key) && Number(key) <= container.length) container.splice(Number(key), 0, value);
    else fail(`index "${key}" of "${pointer}" is out of range`);
  } else if (isPlainObject(container)) {
    define(container, key, value);
  } else {
    fail(`path "${pointer}" goes inside a value that is neither an object nor an array`);
  }
}

function remove(root: Root, pointer: string): unknown {
  const tokens = parsePointer(pointer, "path");
  if (tokens.length === 0) return fail("the whole Resource cannot be removed");
  const { container, key } = parentOf(root, tokens, pointer);
  if (Array.isArray(container)) {
    if (!INDEX.test(key) || Number(key) >= container.length) return fail(`path "${pointer}" does not exist`);
    return container.splice(Number(key), 1)[0];
  }
  if (isPlainObject(container) && Object.hasOwn(container, key)) {
    const old = container[key];
    delete container[key];
    return old;
  }
  return fail(`path "${pointer}" does not exist`);
}

function applyOp(root: Root, operation: Operation): void {
  switch (operation.op) {
    case "add":
      return add(root, operation.path, cloneValue(operation.value));
    case "remove":
      remove(root, operation.path);
      return;
    case "replace": {
      // RFC 6902 4.3: the target must exist; replace is remove then add.
      resolve(root.doc, parsePointer(operation.path, "path"), operation.path);
      if (operation.path === "") return setRoot(root, cloneValue(operation.value));
      remove(root, operation.path);
      return add(root, operation.path, cloneValue(operation.value));
    }
    case "move": {
      resolve(root.doc, parsePointer(operation.from, "from"), operation.from);
      if (operation.from === operation.path) return;
      const value = remove(root, operation.from);
      return add(root, operation.path, value);
    }
    case "copy": {
      const value = resolve(root.doc, parsePointer(operation.from, "from"), operation.from);
      return add(root, operation.path, cloneValue(value));
    }
    case "test": {
      const actual = resolve(root.doc, parsePointer(operation.path, "path"), operation.path);
      // RFC 6902 4.6: values of different types are not equal. `valuesEqual` (UnQuery D12) does no
      // coercion between types (`1` is not `1n`), compares objects by members in any order, arrays in order.
      if (!valuesEqual(actual, operation.value)) fail(`test failed: the value at "${operation.path}" differs`);
    }
  }
}

/**
 * SUB_JSON_PATCH: applies an RFC 6902 document to a copy of `doc`; atomic, `doc` is never touched
 * (RFC 6902 section 5). Failure: `INVALID_PATCH`.
 */
export function applyJsonPatch(doc: Resource, ops: unknown): Resource {
  const operations = validate(ops);
  const root: Root = { doc: cloneValue(doc) };
  for (const operation of operations) applyOp(root, operation);
  return root.doc as Resource;
}

/**
 * SUB_JSON_PATCH: checks that `ops` is a well-formed RFC 6902 document (operations, pointers, required members)
 * without applying it, so that the engine can fail with `INVALID_PATCH` before reading anything.
 */
export function validateJsonPatch(ops: unknown): void {
  validate(ops);
}

// ---- Patches read as ECSON ----

/**
 * A patch read as ECSON (MCP_ARGS_ECSON, HTTP_PATCH_ECSON): the whole Merge Patch document, and the `value` member of
 * each JSON Patch operation that has one, go through `decode` (the Server's codec, with the adapter's own errors);
 * other members stay as they are. The shape is left to SUB_JSON_PATCH and SUB_MERGE_PATCH, so a patch of the wrong
 * shape is returned as it is and fails there (D115).
 */
export function decodePatch<P extends { type: "json-patch"; ops: unknown } | { type: "merge-patch"; doc: unknown }>(
  patch: P,
  decode: (tree: unknown, what: string) => unknown,
): P {
  if (patch.type === "merge-patch") return { ...patch, doc: decode(patch.doc, "the patch") };
  if (!Array.isArray(patch.ops)) return patch;
  const ops = patch.ops.map((op: unknown) => {
    if (!isPlainObject(op) || !Object.hasOwn(op, "value")) return op;
    const copy: Obj = {};
    for (const [key, value] of Object.entries(op)) define(copy, key, value);
    copy.value = decode(op.value, "the value of a patch operation");
    return copy;
  });
  return { ...patch, ops };
}

// ---- JSON Merge Patch (RFC 7396) ----

/** SUB_MERGE_PATCH: a Merge Patch for a Resource must be an object (S03); `INVALID_PATCH` otherwise. */
export function validateMergePatch(patch: unknown): void {
  if (!isPlainObject(patch)) fail("a JSON Merge Patch for a Resource must be an object", "SUB_MERGE_PATCH");
}

function mergeInto(target: Obj, patch: Obj): void {
  for (const key of Object.keys(patch)) {
    const value = patch[key];
    if (value === undefined) continue; // an undefined member is a missing member (NULL_UNDEFINED in UnQuery)
    if (value === null) {
      delete target[key];
    } else if (isPlainObject(value)) {
      const existing = Object.hasOwn(target, key) ? target[key] : undefined;
      const next: Obj = isPlainObject(existing) ? existing : {};
      mergeInto(next, value);
      define(target, key, next);
    } else {
      define(target, key, cloneValue(value));
    }
  }
}

/**
 * SUB_MERGE_PATCH: RFC 7396 on host values. A plain object member merges recursively (the target
 * member is replaced by `{}` when it is not a plain object), `null` removes, any other value
 * (arrays, Date, ...) replaces. A top level patch that is not an object fails: a Resource stays an
 * object (RFC 7396 would let such a patch replace the whole document).
 */
export function applyMergePatch(doc: Resource, patch: unknown): Resource {
  if (!isPlainObject(patch)) return fail("a JSON Merge Patch for a Resource must be an object", "SUB_MERGE_PATCH");
  const result: Obj = isPlainObject(doc) ? (cloneValue(doc) as Obj) : {};
  mergeInto(result, patch);
  return result;
}

// ---- PATCH_NO_ID ----

const MISSING = Symbol("missing");

function valueAt(resource: unknown, path: Path): unknown {
  let current = resource;
  for (const segment of path) {
    if (!isPlainObject(current) || !Object.hasOwn(current, segment)) return MISSING;
    current = current[segment];
  }
  return current;
}

/**
 * PATCH_NO_ID, ID_COMP_KEY_FIELDS: a patch must not change the Resource ID: `_id`, or every Field
 * of a composite key (paths may go inside `_id`). Removing or changing one fails `INVALID_PATCH`;
 * setting `_id` to an invalid Resource ID fails `INVALID_INPUT` first (ID_INVALID covers a Resource ID
 * in a patch, D113). Not called by `clone` (SUB_CLONE: the patch may set the Resource ID).
 */
export function assertKeyUnchanged(before: Resource, after: Resource, key: KeySpec): void {
  const paths: readonly Path[] = key.kind === "id" ? [["_id"]] : key.paths;
  for (const path of paths) {
    const a = valueAt(before, path);
    const b = valueAt(after, path);
    // Both missing counts as unchanged (nothing to protect); present on one side only is a change.
    if (a === MISSING && b === MISSING) continue;
    if (key.kind === "id" && b !== MISSING && !valuesEqual(a, b)) assertValidId(b, key); // ID_INVALID
    if (a === MISSING || b === MISSING || !valuesEqual(a, b)) {
      throw new CrudError("INVALID_PATCH", `the patch changes the Resource ID (${formatPath(path)})`, { rule: "PATCH_NO_ID" });
    }
  }
}
