// D147.3 amended: the ESType conversion of a written Resource in one pass, every value that cannot be converted collected
// (SCHEMA_VALUE_CONVERSION, S64, S66). The walk is the one of `createConverter` of `@estype/core/convert` 0.2 (ESType
// section 4: CONVERT_NESTED, CONVERT_FORM_PER_FIELD), with two changes: a value that fails is reported and kept as
// received instead of stopping the conversion, and `patternProperties` use the regular expression engine of the
// validator (D143 amended).
import {
  checkSchema,
  createIndex,
  DEFINITIONS_ID,
  definitions,
  EstypeError,
  indexDocument,
  isCompiledEstype,
  isObject,
  jsonEqual,
  resolveRef,
  tagOf,
  toPointer,
  type Path,
  type Schema,
  type SchemaIndex,
} from "@estype/core";
import { convertValue, EcsonError, isEcsonForm, isJsonValue, type EcsonCodec } from "@estype/core/convert";
import type { PatternTest } from "./owned.ts";

/** A value that cannot be converted: its path and the error of the converter. */
export interface ConversionFailure {
  readonly path: Path;
  readonly error: EstypeError | EcsonError;
}

/** The converted copy of a value (the input is never changed) and the failures, in the order of the walk. */
export type CollectingConverter = (value: unknown) => { readonly value: unknown; readonly failures: readonly ConversionFailure[] };

type Node = Record<string, unknown>;

interface Ctx {
  readonly index: SchemaIndex;
  readonly codec: EcsonCodec | undefined;
  readonly matches: PatternTest;
  /** The subschemas being walked at each instance location, with the depth of their walk (the guard against cycles). */
  readonly active: Map<string, Map<unknown, number>>;
  /** The value given to the converter: a value that fails is put back as it is here. */
  readonly root: unknown;
  readonly failures: ConversionFailure[];
  /** The result of each walk already done, by subschema, base and instance location, then by the value walked (D276). */
  readonly done: Map<unknown, Map<string, Map<unknown, unknown>>>;
  /** How many walks are under way. */
  depth: number;
  /** The smallest depth of a walk cut by the cycle guard since the innermost walk started (Infinity: none). */
  cut: number;
}

/**
 * Builds a converter for a schema, like `createConverter`: the schema is checked first (`checkSchema`), so an invalid
 * `estype` throws here, before any value. Each value that cannot be converted (`CONVERT_FAIL`, `CONVERT_UNSUPPORTED`,
 * `REF_UNRESOLVED`, a malformed ECSON form) is one failure; the walk goes on, so the work is linear in the size of the
 * value whatever the number of failures.
 */
export function createCollectingConverter(schema: Schema, options: { readonly codec?: EcsonCodec; readonly matches: PatternTest }): CollectingConverter {
  checkSchema(schema, { schemas: [] });
  const index = createIndex();
  indexDocument(index, definitions, DEFINITIONS_ID);
  const base = indexDocument(index, schema);
  return (value) => {
    const ctx: Ctx = { index, codec: options.codec, matches: options.matches, active: new Map(), root: value, failures: [], done: new Map(), depth: 0, cut: Number.POSITIVE_INFINITY };
    return { value: walk(ctx, schema, base, value, []), failures: ctx.failures };
  };
}

// --- copy on write ----------------------------------------------------------------------------------------------

const define = (target: object, key: string | number, value: unknown): void => {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
};

/** A copy of an array or a plain object, keeping `__proto__` keys as own properties. */
function shallowCopy(value: object): object {
  if (Array.isArray(value)) return [...value];
  const copy = Object.create(Object.getPrototypeOf(value) as object | null) as object;
  for (const key of Object.keys(value)) define(copy, key, (value as Node)[key]);
  return copy;
}

/** Replaces members of a container, copying it on the first change. */
class Writer {
  private copied = false;
  value: object;
  constructor(value: object) {
    this.value = value;
  }
  get(key: string | number): unknown {
    return (this.value as Record<string | number, unknown>)[key];
  }
  set(key: string | number, next: unknown): void {
    if (Object.is(this.get(key), next)) return;
    if (!this.copied) {
      this.value = shallowCopy(this.value);
      this.copied = true;
    }
    define(this.value, key, next);
  }
}

// --- walk -------------------------------------------------------------------------------------------------------

const isPlainObject = (value: unknown): value is Node => isObject(value) && isJsonValue(value);

/** The value at `path` inside `root` (own members and array indexes), or undefined. */
function valueAt(root: unknown, path: Path): unknown {
  let node = root;
  for (const segment of path) {
    if (Array.isArray(node) && typeof segment === "number") node = node[segment];
    else if (isObject(node) && typeof segment === "string" && Object.hasOwn(node, segment)) node = (node as Node)[segment];
    else return undefined;
  }
  return node;
}

function resolve(ctx: Ctx, ref: string, base: string, path: Path): { schema: Schema; base: string } {
  const target = resolveRef(ctx.index, ref, base);
  if (target === undefined) {
    throw new EstypeError("REF_UNRESOLVED", `cannot resolve $ref ${JSON.stringify(ref)} (base ${base}); pass the document in options.schemas`, { path });
  }
  return target;
}

/**
 * D276: a walk is a function of the subschema, its base, the instance location and the value, except where the guard
 * against cycles cuts it, so its result is kept and given back when the same walk comes again (a schema whose `$ref`s
 * apply the same subschema to the same value more than once, through `allOf` for example, is walked once per value
 * instead of once per way of reaching it, which grows exponentially with the depth of the value). A walk cut at an
 * outer walk depends on where it was reached from and is not kept. The failures of a repeated walk are the ones its
 * first run reported, at the same instance locations, which `convertEach` reports once per location: the units are
 * the same as when every walk ran.
 */
function walk(ctx: Ctx, node: unknown, base: string, value: unknown, path: Path): unknown {
  if (typeof node === "boolean" || !isObject(node)) return value;
  const key = toPointer(path);
  let active = ctx.active.get(key);
  const cutAt = active?.get(node);
  if (cutAt !== undefined) {
    ctx.cut = Math.min(ctx.cut, cutAt);
    return value;
  }
  const at = `${base}\u0000${key}`;
  const done = ctx.done.get(node)?.get(at);
  if (done?.has(value)) return done.get(value);
  if (active === undefined) ctx.active.set(key, (active = new Map()));
  const depth = ++ctx.depth;
  active.set(node, depth);
  const outerCut = ctx.cut;
  ctx.cut = Number.POSITIVE_INFINITY;
  let result: unknown;
  try {
    result = apply(ctx, node as Node, ctx.index.baseOf.get(node) ?? base, value, path);
  } catch (error) {
    if (!(error instanceof EstypeError) && !(error instanceof EcsonError)) throw error;
    // The value is left as received (S64) and the walk goes on with the next one.
    ctx.failures.push({ path: [...error.path], error });
    const received = valueAt(ctx.root, path);
    result = received === undefined ? value : received;
  } finally {
    active.delete(node);
    ctx.depth--;
  }
  // Kept unless the guard cut this walk at an outer one (a cut at this walk or an inner one is part of its result).
  if (ctx.cut >= depth) {
    let byLocation = ctx.done.get(node);
    if (byLocation === undefined) ctx.done.set(node, (byLocation = new Map()));
    let byValue = byLocation.get(at);
    if (byValue === undefined) byLocation.set(at, (byValue = new Map()));
    byValue.set(value, result);
  }
  ctx.cut = Math.min(outerCut, ctx.cut);
  return result;
}

function apply(ctx: Ctx, node: Node, base: string, value: unknown, path: Path): unknown {
  const type = typeof node.estype === "string" ? node.estype : undefined;
  if (type !== undefined) {
    // ECSON form: decoded as a whole, then the nested schemas apply to the members (CONVERT_NESTED).
    if (isEcsonForm(value, type)) return applyMembers(ctx, node, base, convertValue(type, value, { codec: ctx.codec, path }), [...path, tagOf(type)]);
    if (value === null) return value;
    // Already native (for example read by an ECSON decoder): checked against the type.
    if (!isJsonValue(value)) return applyMembers(ctx, node, base, convertValue(type, value, { codec: ctx.codec, path }), path);
  }
  return type === undefined ? applyDeclared(ctx, node, base, value, path) : convertValue(type, applyDeclared(ctx, node, base, value, path), { codec: ctx.codec, path });
}

/** CONVERT_NESTED for a native value: the declared schema applies to the members of a `Set` and the pairs of a `Map`. */
function applyMembers(ctx: Ctx, node: Node, base: string, native: unknown, path: Path): unknown {
  if (!(native instanceof Set) && !(native instanceof Map)) return native;
  const members = [...native] as unknown[];
  const out = applyDeclared(ctx, node, base, members, path);
  if (out === members) return native;
  return native instanceof Set ? new Set(out as unknown[]) : new Map(out as [unknown, unknown][]);
}

/** Applies the keywords of `node` other than `estype` to `value`. */
function applyDeclared(ctx: Ctx, node: Node, base: string, value: unknown, path: Path): unknown {
  const type = typeof node.estype === "string" ? node.estype : undefined;
  let v = value;
  for (const keyword of ["$ref", "$dynamicRef"]) {
    const ref = node[keyword];
    // $dynamicRef is resolved statically, like $ref.
    if (typeof ref === "string") {
      const target = resolve(ctx, ref, base, path);
      v = walk(ctx, target.schema, target.base, v, path);
    }
  }
  if (type !== undefined && isCompiledEstype(node)) {
    // The oneOf of compilation: the plain branch (its first allOf member is the plain schema).
    const plain = (node.oneOf as Node[])[1] as Node;
    v = walk(ctx, (plain.allOf as unknown[])[0], base, v, path);
  } else {
    if (Array.isArray(node.allOf)) for (const s of node.allOf) v = walk(ctx, s, base, v, path);
    if (Array.isArray(node.anyOf)) for (const s of node.anyOf) if (applies(ctx, s, base, value)) v = walk(ctx, s, base, v, path);
    if (Array.isArray(node.oneOf)) {
      const branch = (node.oneOf as unknown[]).find((s) => applies(ctx, s, base, value));
      if (branch !== undefined) v = walk(ctx, branch, base, v, path);
    }
    if (node.if !== undefined) {
      if (applies(ctx, node.if, base, value)) {
        v = walk(ctx, node.if, base, v, path);
        if (node.then !== undefined) v = walk(ctx, node.then, base, v, path);
      } else if (node.else !== undefined) v = walk(ctx, node.else, base, v, path);
    }
  }
  if (isPlainObject(v)) {
    if (isObject(node.dependentSchemas)) {
      for (const [name, s] of Object.entries(node.dependentSchemas)) if (isPlainObject(v) && Object.hasOwn(v, name)) v = walk(ctx, s, base, v, path);
    }
    if (isPlainObject(v)) v = applyObject(ctx, node, base, v, path);
  } else if (Array.isArray(v)) v = applyArray(ctx, node, base, value, v, path);
  return v;
}

function applyObject(ctx: Ctx, node: Node, base: string, obj: Node, path: Path): unknown {
  const out = new Writer(obj);
  const properties = isObject(node.properties) ? (node.properties as Node) : {};
  const patterns = isObject(node.patternProperties) ? Object.entries(node.patternProperties) : [];
  for (const name of Object.keys(obj)) {
    let covered = false;
    if (Object.hasOwn(properties, name)) {
      out.set(name, walk(ctx, properties[name], base, out.get(name), [...path, name]));
      covered = true;
    }
    for (const [pattern, s] of patterns) {
      if (ctx.matches(pattern, name)) {
        out.set(name, walk(ctx, s, base, out.get(name), [...path, name]));
        covered = true;
      }
    }
    if (!covered && node.additionalProperties !== undefined) {
      out.set(name, walk(ctx, node.additionalProperties, base, out.get(name), [...path, name]));
      covered = true;
    }
    // unevaluatedProperties: approximated by the properties this subschema does not cover.
    if (!covered && node.unevaluatedProperties !== undefined) out.set(name, walk(ctx, node.unevaluatedProperties, base, out.get(name), [...path, name]));
  }
  return out.value;
}

function applyArray(ctx: Ctx, node: Node, base: string, original: unknown, arr: unknown[], path: Path): unknown {
  const out = new Writer(arr);
  const items = node.items;
  const prefix: unknown[] = Array.isArray(node.prefixItems) ? node.prefixItems : Array.isArray(items) ? items : [];
  const rest = Array.isArray(items) ? node.additionalItems : items;
  const originals = Array.isArray(original) ? original : arr;
  arr.forEach((_, i) => {
    let covered = false;
    if (i < prefix.length) {
      out.set(i, walk(ctx, prefix[i], base, out.get(i), [...path, i]));
      covered = true;
    } else if (rest !== undefined) {
      out.set(i, walk(ctx, rest, base, out.get(i), [...path, i]));
      covered = true;
    }
    if (node.contains !== undefined && applies(ctx, node.contains, base, originals[i])) out.set(i, walk(ctx, node.contains, base, out.get(i), [...path, i]));
    if (!covered && node.unevaluatedItems !== undefined) out.set(i, walk(ctx, node.unevaluatedItems, base, out.get(i), [...path, i]));
  });
  return out.value;
}

// --- conditional applicators --------------------------------------------------------------------------------------

function applies(ctx: Ctx, schema: unknown, base: string, value: unknown): boolean {
  if (typeof schema === "boolean") return schema;
  if (!isObject(schema)) return true;
  return quickMatch(ctx, schema as Node, ctx.index.baseOf.get(schema) ?? base, value, new Set());
}

const TYPE_CHECKS: Readonly<Record<string, (value: unknown) => boolean>> = {
  null: (v) => v === null,
  boolean: (v) => typeof v === "boolean",
  number: (v) => typeof v === "number",
  integer: (v) => typeof v === "number" && Number.isInteger(v),
  string: (v) => typeof v === "string",
  array: (v) => Array.isArray(v),
  object: (v) => isObject(v),
};

/**
 * The approximate validation of `createConverter` without a `validate` hook: `type`, `const`, `enum`, `required`,
 * `properties`, `additionalProperties: false`, `items`, `prefixItems`, `allOf`, `anyOf`, `oneOf` (as "some"), `$ref` and
 * the ECSON form of `estype`; other keywords are taken as satisfied.
 */
function quickMatch(ctx: Ctx, node: unknown, base: string, value: unknown, seen: Set<unknown>): boolean {
  if (typeof node === "boolean") return node;
  if (!isObject(node) || seen.has(node)) return true;
  seen.add(node);
  const n = node as Node;
  const nodeBase = ctx.index.baseOf.get(node) ?? base;
  const sub = (s: unknown, v: unknown): boolean => quickMatch(ctx, s, nodeBase, v, seen);
  if (typeof n.estype === "string" && isEcsonForm(value, n.estype)) return true;
  if (typeof n.$ref === "string") {
    const target = resolveRef(ctx.index, n.$ref, nodeBase);
    if (target !== undefined && !quickMatch(ctx, target.schema, target.base, value, seen)) return false;
  }
  if (n.type !== undefined) {
    const types: unknown[] = Array.isArray(n.type) ? n.type : [n.type];
    if (!types.some((t) => (typeof t === "string" ? (TYPE_CHECKS[t]?.(value) ?? true) : true))) return false;
  }
  if (Object.hasOwn(n, "const") && !jsonEqual(n.const, value)) return false;
  if (Array.isArray(n.enum) && !n.enum.some((e) => jsonEqual(e, value))) return false;
  if (Array.isArray(n.allOf) && !n.allOf.every((s) => sub(s, value))) return false;
  if (Array.isArray(n.anyOf) && !n.anyOf.some((s) => sub(s, value))) return false;
  if (Array.isArray(n.oneOf) && !n.oneOf.some((s) => sub(s, value))) return false;
  if (isObject(value)) {
    const object = value as Node;
    if (Array.isArray(n.required) && !n.required.every((k) => typeof k === "string" && Object.hasOwn(object, k))) return false;
    const properties = isObject(n.properties) ? (n.properties as Node) : {};
    for (const [name, s] of Object.entries(properties)) if (Object.hasOwn(object, name) && !sub(s, object[name])) return false;
    if (n.additionalProperties === false) {
      const patterns = isObject(n.patternProperties) ? Object.keys(n.patternProperties) : [];
      if (Object.keys(object).some((k) => !Object.hasOwn(properties, k) && !patterns.some((p) => ctx.matches(p, k)))) return false;
    }
  } else if (Array.isArray(value)) {
    const prefix: unknown[] = Array.isArray(n.prefixItems) ? n.prefixItems : Array.isArray(n.items) ? n.items : [];
    const rest = Array.isArray(n.items) ? n.additionalItems : n.items;
    if (!value.every((item, i) => (i < prefix.length ? sub(prefix[i], item) : rest === undefined || sub(rest, item)))) return false;
  }
  return true;
}
