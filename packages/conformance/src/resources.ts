// The Resources a case stores (D244): a best-effort union, per Collection, of every Resource the case seeds, writes or
// expects, so that a provider factory over a typed Data source (PostgreSQL tables with one column per Field) can
// provision the Collections before the case runs. It reads the case the way the engine does (`prepareEngineCase`,
// `requestOf`, `compareState`) without running it: completeness over precision, so it may list Resources that never
// exist (a patch applied to every candidate target), but it should miss no top-level Field name and no stored value.
import { applyMergePatch, cloneValue, ID_KEY, idOf, isPlainObject } from "@crud-api/core";
import type { KeySpec, Resource } from "@crud-api/core";
import { createCodec } from "@ecson/core";
import type { Codec } from "@ecson/core";
import { fromDescription } from "./describe.ts";
import type { DescriptionOptions } from "./describe.ts";
import { keySpecOf, namedCodec, providerConfigOf } from "./engine.ts";
import type { VectorCase } from "./vectors.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Own data property, so a `__proto__` key never reaches the prototype setter (as `define` of the core's patch.ts). */
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * A description of an expected value (`expect.state`) without its matchers, so that `fromDescription` builds it: the
 * kind `any` becomes `{ "type": "undefined" }` (the member stays, its value is unknown), every other kind (`string`,
 * `uuidv7`, `uuid-base64url`, `crc32-base64url`) the empty string (a string is all the matcher says).
 */
function withoutMatchers(d: unknown): unknown {
  if (Array.isArray(d)) return d.map(withoutMatchers);
  if (!isRecord(d)) return d;
  switch (d.type) {
    case "match":
      return d.kind === "any" ? { type: "undefined" } : "";
    case "object": {
      if (Array.isArray(d.entries)) return { ...d, entries: d.entries.map((e) => (Array.isArray(e) && e.length === 2 ? [e[0], withoutMatchers(e[1])] : e)) };
      if (!isRecord(d.value)) return d;
      const value: Record<string, unknown> = {};
      for (const key of Object.keys(d.value)) define(value, key, withoutMatchers(d.value[key]));
      return { ...d, value };
    }
    case "array":
    case "set":
      return Array.isArray(d.values) ? { ...d, values: d.values.map(withoutMatchers) } : d;
    case "map":
      return Array.isArray(d.entries) ? { ...d, entries: d.entries.map((e) => (Array.isArray(e) ? e.map(withoutMatchers) : e)) } : d;
    case "toJSON":
      return { ...d, value: withoutMatchers(d.value) };
    default:
      return d; // `unknown` holds raw ECSON: never rewritten
  }
}

/** A JSON Pointer (RFC 6901) as tokens; undefined when it is not one. */
function pointerTokens(pointer: unknown): string[] | undefined {
  if (pointer === "") return [];
  if (typeof pointer !== "string" || !pointer.startsWith("/")) return undefined;
  return pointer
    .slice(1)
    .split("/")
    .map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
}

const MISSING = Symbol("missing");

function valueAt(doc: unknown, tokens: readonly string[]): unknown {
  let current = doc;
  for (const token of tokens) {
    if (Array.isArray(current) && /^(0|[1-9]\d*)$/.test(token) && Number(token) < current.length) current = current[Number(token)];
    else if (isPlainObject(current) && Object.hasOwn(current, token)) current = current[token];
    else return MISSING;
  }
  return current;
}

/**
 * Places `value` at `tokens` in `root` (a plain object), leniently: a missing intermediate member becomes `{}`, so a
 * value whose parent the target lacks still names its top-level Field. Arrays take `-` (append) and indexes (insert
 * for `add`, assign otherwise). Returns the new root (a root pointer replaces it with an object value).
 */
function placeAt(root: Record<string, unknown>, tokens: readonly string[], value: unknown, insert: boolean): Record<string, unknown> {
  if (tokens.length === 0) return isPlainObject(value) ? (value as Record<string, unknown>) : root;
  let current: unknown = root;
  for (const [i, token] of tokens.entries()) {
    const last = i === tokens.length - 1;
    if (Array.isArray(current)) {
      const index = token === "-" ? current.length : /^(0|[1-9]\d*)$/.test(token) ? Math.min(Number(token), current.length) : undefined;
      if (index === undefined) return root;
      if (last) {
        if (insert) current.splice(index, 0, value);
        else current[index] = value;
        return root;
      }
      if (current[index] === undefined || current[index] === null || typeof current[index] !== "object") current[index] = {};
      current = current[index];
    } else if (isPlainObject(current)) {
      if (last) {
        define(current, token, value);
        return root;
      }
      if (!Object.hasOwn(current, token) || typeof current[token] !== "object" || current[token] === null) define(current, token, {});
      current = current[token];
    } else return root;
  }
  return root;
}

function removeAt(root: Record<string, unknown>, tokens: readonly string[]): void {
  if (tokens.length === 0) return;
  const parent = valueAt(root, tokens.slice(0, -1));
  const token = tokens[tokens.length - 1] as string;
  if (Array.isArray(parent) && /^(0|[1-9]\d*)$/.test(token)) parent.splice(Number(token), 1);
  else if (isPlainObject(parent)) delete parent[token];
}

/**
 * A JSON Patch (RFC 6902) applied leniently to a copy of `target`: `add` and `replace` place their value (plain JSON, as
 * the engine passes patches), `copy` and `move` the value at `from`, `remove` deletes, `test` and malformed operations
 * are ignored. Unlike SUB_JSON_PATCH nothing fails: the point is where the values land.
 */
function applyJsonPatchLeniently(target: Resource, ops: unknown): Resource {
  let doc = cloneValue(target) as Record<string, unknown>;
  if (!Array.isArray(ops)) return doc;
  for (const op of ops) {
    if (!isRecord(op)) continue;
    const tokens = pointerTokens(op.path);
    if (tokens === undefined) continue;
    if ((op.op === "add" || op.op === "replace") && Object.hasOwn(op, "value")) {
      doc = placeAt(doc, tokens, cloneValue(op.value), op.op === "add");
    } else if (op.op === "copy" || op.op === "move") {
      const from = pointerTokens(op.from);
      const value = from === undefined ? MISSING : valueAt(doc, from);
      if (value === MISSING) continue;
      if (op.op === "move" && from !== undefined) removeAt(doc, from);
      doc = placeAt(doc, tokens, cloneValue(value), true);
    } else if (op.op === "remove") {
      removeAt(doc, tokens);
    }
  }
  return doc;
}

/** A Resource description decoded as the engine does; undefined when it is not one (the case fails on it anyway). */
function decoded(d: unknown, options: DescriptionOptions): Resource | undefined {
  try {
    const value = fromDescription(d, options);
    return isPlainObject(value) ? (value as Resource) : undefined;
  } catch {
    return undefined;
  }
}

/** The union under construction: Resources per Collection, in the order the case meets them. */
class Union {
  readonly #byCollection = new Map<string, Resource[]>();
  readonly #keys: (slug: string) => KeySpec;

  constructor(keys: (slug: string) => KeySpec) {
    this.#keys = keys;
  }

  touch(slug: unknown): Resource[] | undefined {
    if (typeof slug !== "string") return undefined;
    let list = this.#byCollection.get(slug);
    if (list === undefined) this.#byCollection.set(slug, (list = []));
    return list;
  }

  add(slug: unknown, resource: Resource | undefined): void {
    if (resource !== undefined) this.touch(slug)?.push(resource);
  }

  /**
   * The Resources of `slug` met so far whose ID is `id` (any of them when `id` is undefined); when there is none, `{}`
   * (with `_id: id` when the key is `_id`), so that the values a patch writes are listed anyway.
   */
  targets(slug: unknown, id: unknown): Resource[] {
    const list = typeof slug === "string" ? (this.#byCollection.get(slug) ?? []) : [];
    const key = this.#keys(slug as string);
    const found = id === undefined ? list : list.filter((r) => typeof id === "string" && safeIdOf(r, key) === id);
    if (found.length > 0) return [...found];
    return [key.kind === "id" && typeof id === "string" ? { _id: id } : {}];
  }

  result(): ReadonlyMap<string, readonly Resource[]> {
    return new Map([...this.#byCollection].map(([slug, list]) => [slug, Object.freeze(list)] as const));
  }
}

function safeIdOf(resource: Resource, key: KeySpec): string | undefined {
  try {
    return idOf(resource, key);
  } catch {
    return undefined;
  }
}

/** The Resources an `execute` request writes (`input`, as JSON): bodies of create and replace, patched targets. */
function addRequest(union: Union, input: unknown, options: DescriptionOptions, keyOf: (slug: string) => KeySpec): void {
  if (!isRecord(input) || typeof input.collection !== "string") return;
  const slug = input.collection;
  if (input.resources !== undefined) {
    const list = Array.isArray(input.resources) ? input.resources : [input.resources];
    for (const d of list) union.add(slug, decoded(d, options));
  }
  if (input.resource !== undefined) union.add(slug, decoded(input.resource, options));
  const patch = input.patch;
  if (isRecord(patch)) {
    // patchById and clone patch the Resource of `id`; the ByQuery operations any Resource of the Collection.
    const byId = input.operation === "patchById" || input.operation === "clone";
    for (const target of union.targets(slug, byId ? input.id : undefined)) {
      let patched: Resource | undefined;
      if (patch.type === "json-patch") patched = applyJsonPatchLeniently(target, patch.ops);
      else if (patch.type === "merge-patch") {
        try {
          patched = applyMergePatch(target, patch.doc);
        } catch {
          patched = undefined; // a Merge Patch that is not an object: INVALID_PATCH, nothing stored
        }
      }
      if (patched !== undefined && input.operation === "clone" && keyOf(slug).kind === "id" && typeof input.newId === "string") define(patched, "_id", input.newId);
      union.add(slug, patched);
    }
  } else if (input.operation === "clone") {
    for (const target of union.targets(slug, input.id)) {
      const copy = cloneValue(target) as Record<string, unknown>;
      if (keyOf(slug).kind === "id" && typeof input.newId === "string") define(copy, "_id", input.newId);
      union.add(slug, copy);
    }
  }
}

/** `expect.state` / `error.state`: the Resources each listed Collection holds (a `null` Collection does not exist). */
function addState(union: Union, state: unknown, options: DescriptionOptions): void {
  if (!isRecord(state)) return;
  for (const [slug, want] of Object.entries(state)) {
    if (!Array.isArray(want)) continue;
    union.touch(slug);
    for (const d of want) union.add(slug, decoded(withoutMatchers(d), options));
  }
}

/** The states an `expect` or `error` object lists. */
function addOutcome(union: Union, holder: { expect?: unknown; error?: unknown }, options: DescriptionOptions): void {
  if (isRecord(holder.expect)) addState(union, holder.expect.state, options);
  if (isRecord(holder.error)) addState(union, holder.error.state, options);
}

/**
 * Every Resource a case seeds, writes or expects, per Collection (D244): its `fixtures` and the Collections of
 * `options.provider.collections` (seeded, possibly empty); the bodies of `create`, `replaceById` and `replaceByQuery`;
 * Merge Patch and JSON Patch documents applied to their targets (the Resources of the Collection met so far whose ID is
 * `id` for `patchById` and `clone`, every one for `patchByQuery`; `{}` or `{ _id: id }` when there is none), JSON Patch `add`, `replace`,
 * `copy` and `move` values placed at their paths leniently; the copy of `clone`; the `inspectNative` Resource; every
 * `expect.state` and `error.state`; for a sequence, the same per `execute` step, in order (so a step patches what an
 * earlier one created); for a harness check case (`op: "check"`), `input.resources` in `input.collection`. Descriptions are
 * decoded with the case's Server codec (`options.server.codec`), patches stay plain JSON (as the engine passes them),
 * and an expected value's matcher becomes `undefined` (kind `any`: the member stays, its type is unknown) or `""` (the
 * string kinds).
 *
 * Best effort, for provisioning typed storage before a case runs: it never throws (a malformed part is left out), may
 * list Resources that never exist (patched candidates, the `{}` fallback, Resources removed later), and lists a
 * Collection only when the case seeds, configures, writes or expects Resources for it. It says nothing about whether a
 * Collection exists before the case: `fixtures` and `options.provider.collections` do. Blind spots: values only an
 * extension, the core or the provider writes (`_meta`, generated Resource IDs, `@operations` documents, defaults of
 * `@schema` Resources) appear only when a state lists them; `patchByQuery` targets are not filtered by the query.
 */
export function caseResources(testCase: VectorCase): ReadonlyMap<string, readonly Resource[]> {
  let codec: Codec;
  try {
    const server = testCase.options?.server;
    codec = namedCodec(isRecord(server) ? server.codec : undefined);
  } catch {
    codec = createCodec();
  }
  const options: DescriptionOptions = { codec };
  let collections: Record<string, unknown> = {};
  try {
    const config = providerConfigOf(testCase).collections;
    if (isRecord(config)) collections = config;
  } catch {
    // options.provider is not an object: a bug of the case, which fails on it
  }
  const keyOf = (slug: string): KeySpec => {
    const entry = Object.hasOwn(collections, slug) ? collections[slug] : undefined;
    try {
      return keySpecOf(isRecord(entry) ? entry.key : undefined);
    } catch {
      return ID_KEY;
    }
  };
  const union = new Union(keyOf);

  for (const slug of Object.keys(collections)) union.touch(slug);
  if (isRecord(testCase.fixtures)) {
    for (const [slug, list] of Object.entries(testCase.fixtures)) {
      union.touch(slug);
      if (Array.isArray(list)) for (const d of list) union.add(slug, decoded(d, options));
    }
  }

  const input = testCase.input;
  switch (testCase.op) {
    case "execute":
      addRequest(union, input, options, keyOf);
      break;
    case "inspectNative":
      if (isRecord(input)) union.add(input.collection, decoded(input.resource, options));
      break;
    case "check":
      if (isRecord(input) && Array.isArray(input.resources)) for (const d of input.resources) union.add(input.collection, decoded(d, options));
      break;
    case "sequence":
      if (Array.isArray(input)) {
        for (const step of input) {
          if (!isRecord(step) || step.op !== "execute") continue;
          addRequest(union, step.input, options, keyOf);
          addOutcome(union, step, options);
        }
      }
      break;
  }
  addOutcome(union, testCase, options);
  return union.result();
}
