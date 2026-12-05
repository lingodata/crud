// Projection Parameter (Base section 3.3.2).
import { typeOf } from "@unquery/core";
import type { FieldListItem } from "./field-list.ts";
import type { KeySpec, Path, Projection, Resource, SortPath } from "./types.ts";

const ID_PATH: Path = Object.freeze(["_id"]);

/** The field paths that hold the Resource ID: `_id` (ID_KEY) or the composite key paths in key order (ID_COMP_KEY_FIELDS). */
export function keyPaths(key: KeySpec): readonly Path[] {
  return key.kind === "id" ? [ID_PATH] : key.paths;
}

/** Two field paths are the same when every segment (or index, in a `SortPath`) is the same. */
export function samePath(a: SortPath, b: SortPath): boolean {
  return a.length === b.length && a.every((segment, i) => segment === b[i]);
}

const has = (paths: readonly Path[], path: Path): boolean => paths.some((p) => samePath(p, path));

/**
 * Normalizes a Projection Parameter (PROJECTION_FIELD_LIST: the `-` modifier omits): `include` is the listed
 * paths, or null when none is listed (PROJECTION_EXCLUDE); `exclude` is the omitted paths, removed after the
 * selection (PROJECTION_HYPHEN_OMITS). With listed paths, the Resource ID paths are added unless omitted
 * explicitly (PROJECTION_ID, ID_COMP_KEY_FIELDS). An empty list returns every Field.
 */
export function normalizeProjection(items: readonly FieldListItem[], key: KeySpec): Projection {
  const include: Path[] = [];
  const exclude: Path[] = [];
  for (const item of items) (item.modifier ? exclude : include).push(item.path);
  if (include.length === 0) return { include: null, exclude };
  // PROJECTION_ID, ID_COMP_KEY_FIELDS: every key path is returned unless the parameter omits that path.
  for (const path of keyPaths(key)) {
    if (!has(exclude, path) && !has(include, path)) include.push(path);
  }
  return { include, exclude };
}

// A trie of field paths: `true` marks a whole Field (a path ends there), which wins over longer paths.
type Trie = Map<string, Trie | true>;

function trieOf(paths: readonly Path[]): Trie {
  const root: Trie = new Map();
  for (const path of paths) {
    let node = root;
    for (let i = 0; i < path.length; i++) {
      const segment = path[i] as string;
      const next = node.get(segment);
      if (next === true) break; // a shorter path already selects the whole Field
      if (i === path.length - 1) {
        node.set(segment, true);
        break;
      }
      if (next === undefined) {
        const child: Trie = new Map();
        node.set(segment, child);
        node = child;
      } else node = next;
    }
  }
  return root;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeOf(value) === "object";

// An own property even for `__proto__`, which plain assignment would treat as the prototype.
function setOwn(target: Record<string, unknown>, name: string, value: unknown): void {
  if (name === "__proto__") Object.defineProperty(target, name, { value, enumerable: true, writable: true, configurable: true });
  else target[name] = value;
}

// Copies plain objects and arrays, so that the result never shares a container with the source. Other host
// values (Date, bytes, Temporal...) are kept by reference: projection never changes them.
function copy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copy);
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(value)) setOwn(out, name, copy(value[name]));
  return out;
}

// PROJECTION_INCLUDE_DEFAULT: keeps only the selected paths, in the order of the Resource. A path that does not
// exist is ignored. Decision (as MongoDB): selecting `a.b` keeps `a` as an object with only `b` (possibly empty)
// when `a` is a plain object; when `a` is an array, `b` is selected in each plain-object element and the other
// elements (scalars, nested arrays) are dropped; when `a` is anything else, `a` is not returned.
function select(value: Record<string, unknown>, trie: Trie): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(value)) {
    const node = trie.get(name);
    if (node === undefined) continue;
    const child = value[name];
    if (node === true) setOwn(out, name, copy(child));
    else if (isPlainObject(child)) setOwn(out, name, select(child, node));
    else if (Array.isArray(child)) setOwn(out, name, child.filter(isPlainObject).map((element) => select(element, node)));
  }
  return out;
}

// PROJECTION_EXCLUDE: removes the omitted paths. Decision (as MongoDB): omitting `a.b` when `a` is an array
// removes `b` from each plain-object element and keeps the other elements unchanged.
function remove(value: Record<string, unknown>, trie: Trie): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(value)) {
    const node = trie.get(name);
    const child = value[name];
    if (node === true) continue;
    if (node === undefined) setOwn(out, name, copy(child));
    else if (isPlainObject(child)) setOwn(out, name, remove(child, node));
    else if (Array.isArray(child)) setOwn(out, name, child.map((element) => (isPlainObject(element) ? remove(element, node) : copy(element))));
    else setOwn(out, name, copy(child));
  }
  return out;
}

/**
 * Applies a normalized Projection to a Resource: selects `include` (when not null), then removes `exclude`
 * (PROJECTION_HYPHEN_OMITS). Returns a new object in the Field order of the Resource; never mutates the
 * Resource, and applying the same Projection again gives the same result.
 */
export function applyProjection(resource: Resource, projection: Projection): Resource {
  const selected = projection.include === null ? resource : select(resource, trieOf(projection.include));
  if (projection.exclude.length === 0) return selected === resource ? (copy(resource) as Resource) : selected;
  return remove(selected, trieOf(projection.exclude));
}

// The include paths of the intersection of two include tries (D155), appended to `include`. A path selected whole on
// one side keeps what the other side selects under it (the longer path); where both select parts of the same
// container and no part is common, a witness path keeps the container as `select` leaves it (an empty object, or
// empty objects in an array): it is included and excluded at once, so the sequential application is matched.
function intersectInto(a: Trie, b: Trie, prefix: Path, include: Path[], witnesses: Path[]): void {
  for (const [name, x] of a) {
    const y = b.get(name);
    if (y === undefined) continue;
    const path = [...prefix, name];
    if (x === true && y === true) include.push(path);
    else if (x === true) leaves(y as Trie, path, include);
    else if (y === true) leaves(x, path, include);
    else {
      const before = include.length;
      intersectInto(x, y, path, include, witnesses);
      if (include.length === before) {
        const witness = [...path, x.keys().next().value as string];
        include.push(witness);
        witnesses.push(witness);
      }
    }
  }
}

function leaves(trie: Trie, prefix: Path, out: Path[]): void {
  for (const [name, node] of trie) {
    if (node === true) out.push([...prefix, name]);
    else leaves(node, [...prefix, name], out);
  }
}

/**
 * The Projection that applies two normalized Projections in sequence (D155, VIEW_COMBO_FIELDS: the Client's narrows
 * the View's): for every Resource, `applyProjection(r, intersectProjections(a, b))` deep-equals
 * `applyProjection(applyProjection(r, a), b)`. Include lists are intersected by path prefix, the longer path kept;
 * exclude lists are united (selection and removal commute); null is the identity.
 */
export function intersectProjections(a: Projection | null, b: Projection | null): Projection | null {
  if (a === null) return b;
  if (b === null) return a;
  const exclude: Path[] = [];
  for (const path of [...a.exclude, ...b.exclude]) if (!has(exclude, path)) exclude.push(path);
  if (a.include === null || b.include === null) return { include: a.include ?? b.include, exclude };
  const include: Path[] = [];
  const witnesses: Path[] = [];
  intersectInto(trieOf(a.include), trieOf(b.include), [], include, witnesses);
  return { include, exclude: [...exclude, ...witnesses] };
}
