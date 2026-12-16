// The Expand Parameter (Relationships section 1.5, D132): the referenced Resources of the listed relationship Fields
// go in the `data` member of their collection objects, level by level, one read per Collection and level.
import { applyProjection, cloneValue, CrudError, isPlainObject, parseFieldList, type HookCtx, type Projection, type Resource } from "@crud-api/core";
import { Rel } from "@ecson/core";
import { collectionObjects, define, fieldText, hasExternal, idsOf, isCollectionObject, type CollectionObject, type FieldPath } from "./references.ts";
import { withoutData } from "./write.ts";

/** A node of the tree of Expand paths: the segments that continue from here. */
interface PathNode {
  readonly children: Map<string, PathNode>;
}

/** The Expand Parameter as a field list (FIELD_LIST_PATHS, FIELD_LIST_NO_INDEX); `-` has no meaning there (S54). */
export function parseExpand(value: unknown): FieldPath[] {
  const items = parseFieldList(value as string | string[], { target: "expand" });
  for (const item of items) {
    if (item.modifier) throw new CrudError("INVALID_INPUT", "an item of the Expand Parameter cannot have the - modifier", { rule: "REL_EXPAND", target: "expand" });
  }
  return items.map((item) => item.path);
}

function pathTree(paths: readonly FieldPath[]): PathNode {
  const root: PathNode = { children: new Map() };
  for (const path of paths) {
    let node = root;
    for (const segment of path) {
      let child = node.children.get(segment);
      if (child === undefined) node.children.set(segment, (child = { children: new Map() }));
      node = child;
    }
  }
  return root;
}

/** A relationship found on the way of an Expand path: where it is, and what continues through it. */
interface Site {
  readonly holder: Record<string, unknown> | unknown[];
  readonly key: string | number;
  readonly rel: Rel;
  readonly node: PathNode;
  readonly path: FieldPath;
  /** Relationships crossed from the outer Resource, this one included. */
  readonly depth: number;
  /** How many occurrences of the reference this site stands for: its root's weight (D275). */
  readonly weight: number;
  /** The `data` of each collection object of the reference, in order, once read. */
  data?: unknown[];
}

/** A plain object to walk, with the node of the Expand tree that applies to it. */
interface Root {
  readonly object: Record<string, unknown>;
  readonly node: PathNode;
  readonly path: FieldPath;
  readonly depth: number;
  /**
   * How many occurrences of the same expanded Resource this object stands for: 1 for an outer Resource; for an expanded
   * one, the occurrences of its (Collection, ID) on the same node of the Expand tree in its level, which share it (D275).
   */
  weight: number;
  /** For an outer Resource with a Projection: the places of the references the Projection keeps (D132). */
  readonly kept?: Map<object, Set<string | number>>;
}

/** The copy of an expanded Resource shared by its occurrences in a level, and the root that walks it, if any (D275). */
interface Shared {
  readonly copy: Record<string, unknown>;
  readonly root?: Root;
}

/** Where a reference sits, standing for it while the Projection is applied: not a plain object, so it is a leaf. */
class Slot {
  readonly holder: object;
  readonly key: string | number;
  constructor(holder: object, key: string | number) {
    this.holder = holder;
    this.key = key;
  }
}

function toSlots(value: unknown, holder: object, key: string | number): unknown {
  if (value instanceof Rel) return new Slot(holder, key);
  if (Array.isArray(value)) return value.map((item, i) => toSlots(item, value, i));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value)) define(out, k, toSlots(value[k], value, k));
    return out;
  }
  return value;
}

/**
 * D132, S56: the places of the references of a Resource that the Client's Projection keeps, found by applying it to a
 * copy whose references are replaced by their places. So a relationship the Projection drops is neither expanded nor
 * reported, whether or not the provider pushed the Projection down.
 */
function keptBy(resource: Record<string, unknown>, projection: Projection): Map<object, Set<string | number>> {
  const slotted: Record<string, unknown> = {};
  for (const k of Object.keys(resource)) define(slotted, k, toSlots(resource[k], resource, k));
  const kept = new Map<object, Set<string | number>>();
  const walk = (value: unknown): void => {
    if (value instanceof Slot) {
      const keys = kept.get(value.holder) ?? new Set();
      keys.add(value.key);
      kept.set(value.holder, keys);
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (isPlainObject(value)) Object.values(value).forEach(walk);
  };
  walk(applyProjection(slotted, projection));
  return kept;
}

function collect(root: Root, sites: Site[]): void {
  const visit = (holder: Site["holder"], key: string | number, node: PathNode, path: FieldPath): void => {
    const value = Array.isArray(holder) ? holder[key as number] : Object.hasOwn(holder, key) ? holder[key as string] : undefined;
    if (value instanceof Rel) {
      if (root.kept === undefined || root.kept.get(holder)?.has(key) === true) sites.push({ holder, key, rel: value, node, path, depth: root.depth + 1, weight: root.weight });
    }
    else if (Array.isArray(value)) for (let i = 0; i < value.length; i++) visit(value, i, node, path);
    else if (isPlainObject(value)) for (const [segment, child] of node.children) visit(value, segment, child, [...path, segment]);
    // Anything else is not a relationship: nothing to expand, nothing to report (S52).
  };
  for (const [segment, child] of root.node.children) visit(root.object, segment, child, [...root.path, segment]);
}

/**
 * The `id` member of REFERENCE_NOT_FOUND (a string, as every Warning `id`): the Resource ID of the reference, or the
 * ECSON text of an ID that is not a string (a number or a typed value never names a Resource, Base ID_STRING).
 */
function idMember(id: unknown, ctx: HookCtx): string {
  return typeof id === "string" ? id : ctx.codec.stringify(id);
}

/** The UTF-8 length of a string, without encoding it. */
function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/** A collection object with its `data` (null or a list for `ids`), as a new plain object. */
function withData(item: CollectionObject, data: unknown): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(item)) if (key !== "data") define(copy, key, item[key as keyof CollectionObject]);
  define(copy, "data", data);
  return copy;
}

/** The reference with the `data` read for each of its collection objects (REL_EXPAND). */
function expanded(site: Site): Rel {
  const data = site.data ?? [];
  if (site.rel.kind === "collection") return new Rel(withData(site.rel.value as CollectionObject, data[0]));
  let next = 0;
  return new Rel((site.rel.value as readonly unknown[]).map((item) => (isCollectionObject(item) ? withData(item, data[next++]) : item)));
}

/**
 * REL_EXPAND, REL_EXPAND_MISSING, REL_EXPAND_EXTERNAL, REL_EXPAND_NESTED (D132). Returns copies of the Resources with
 * the listed relationships expanded; Warnings go through `warnOnce`, so each one is reported once per operation. With
 * the Client's Projection, relationships it drops are left alone (they are not in the Result).
 */
export async function expand(
  resources: readonly Resource[],
  paths: readonly FieldPath[],
  ctx: HookCtx,
  maxDepth: number,
  projection: Projection | null = null,
  maxExpanded = Number.POSITIVE_INFINITY,
  maxExpandedBytes = Number.POSITIVE_INFINITY,
): Promise<Resource[]> {
  if (paths.length === 0) return [...resources];
  const tree = pathTree(paths);
  const out = resources.map((resource) => cloneValue(resource));
  const all: Site[] = [];
  let roots: Root[] = out.map((object) => ({ object, node: tree, path: [], depth: 0, weight: 1, ...(projection !== null ? { kept: keptBy(object, projection) } : {}) }));
  let placed = 0; // Resources placed by expansion so far, every level (D137, D325)
  let bytes = 0; // their size, UTF-8 bytes of their ECSON text (D325)
  const sizes = new Map<Resource, number>();
  const sizeOf = (resource: Resource): number => {
    let size = sizes.get(resource);
    if (size === undefined) sizes.set(resource, (size = utf8Length(ctx.codec.stringify(withoutData(resource)))));
    return size;
  };
  while (roots.length > 0) {
    const sites: Site[] = [];
    for (const root of roots) collect(root, sites);
    // D137, D325 (REL_EXPAND_LIMIT): a level, the first one included, that would take the Resources placed by expansion
    // beyond `maxExpanded` is not expanded, as a level beyond `maxDepth` is not. A shared expanded Resource counts once
    // per occurrence it stands for (its weight), as when each occurrence had its own (D275).
    const size = sites.reduce((n, site) => site.depth > maxDepth ? n : n + site.weight * collectionObjects(site.rel).reduce((m, item) => m + idsOf(item).length, 0), 0);
    let capped: string | undefined = placed + size > maxExpanded ? `expansion stops at ${maxExpanded} Resources` : undefined;
    if (capped === undefined) placed += size;
    const wanted = new Map<string, Set<string>>();
    let level: Site[] = [];
    for (const site of sites) {
      const field = fieldText(site.path);
      if (site.depth > maxDepth || capped !== undefined) {
        const why = capped ?? `nested expansion stops at depth ${maxDepth}`;
        ctx.warnOnce({ code: "EXPAND_DEPTH_LIMITED", message: `${field} was not expanded: ${why}`, field });
        continue;
      }
      if (hasExternal(site.rel)) ctx.warnOnce({ code: "EXPAND_IGNORED", message: `${field} holds external references, which are never expanded`, field });
      const items = collectionObjects(site.rel);
      if (items.length === 0) continue;
      for (const item of items) {
        const ids = wanted.get(item.collection) ?? new Set<string>();
        for (const id of idsOf(item)) if (typeof id === "string") ids.add(id);
        wanted.set(item.collection, ids);
      }
      level.push(site);
    }
    const read = new Map<string, Map<string, Resource | null>>();
    for (const [collection, set] of wanted) {
      const ids = [...set];
      const resources = ids.length === 0 ? [] : await ctx.read(collection, ids);
      read.set(collection, new Map(ids.map((id, i) => [id, resources?.[i] ?? null])));
    }
    // D325 (REL_EXPAND_LIMIT): the same for the size of what the level places, each occurrence counted (the Result
    // repeats a Resource referenced many times). Measured after the reads, before any copy; a level past the limit is
    // not expanded, its references keep no `data`.
    let levelBytes = 0;
    if (Number.isFinite(maxExpandedBytes)) for (const site of level) {
      for (const item of collectionObjects(site.rel)) {
        for (const id of idsOf(item)) {
          const found = typeof id === "string" ? read.get(item.collection)?.get(id) : undefined;
          if (found !== undefined && found !== null) levelBytes += site.weight * sizeOf(found);
        }
      }
    }
    if (bytes + levelBytes > maxExpandedBytes) {
      capped = `expansion stops at ${maxExpandedBytes} bytes`;
      for (const site of level) {
        const field = fieldText(site.path);
        ctx.warnOnce({ code: "EXPAND_DEPTH_LIMITED", message: `${field} was not expanded: ${capped}`, field });
      }
      level = [];
    } else bytes += levelBytes;
    const next: Root[] = [];
    // D275: one copy per (node of the Expand tree, Collection, ID) in a level, shared by every occurrence. The copies
    // only feed `Rel` values, which deep-copy and freeze their `data`, so sharing one changes nothing in the Result; it
    // stops a Resource referenced many times from being copied, and its own references walked, once per occurrence.
    const copies = new Map<PathNode, Map<string, Map<string, Shared>>>();
    for (const site of level) {
      const field = fieldText(site.path);
      const lookup = (collection: string, id: unknown): Resource | null => {
        const found = typeof id === "string" ? (read.get(collection)?.get(id) ?? null) : null;
        if (found === null) {
          ctx.warnOnce({ code: "REFERENCE_NOT_FOUND", message: `${field} refers to ${collection} ${String(id)}, which does not exist`, field, id: idMember(id, ctx) });
          return null;
        }
        // One copy per (node, Collection, ID), expanded once on its path; references stored with `data` lose it (D137).
        const byCollection = copies.get(site.node) ?? new Map<string, Map<string, Shared>>();
        copies.set(site.node, byCollection);
        const byId = byCollection.get(collection) ?? new Map<string, Shared>();
        byCollection.set(collection, byId);
        const shared = byId.get(id as string);
        if (shared !== undefined) {
          if (shared.root !== undefined) shared.root.weight += site.weight;
          return shared.copy;
        }
        const copy = cloneValue(withoutData(found));
        const root: Root | undefined = site.node.children.size > 0 ? { object: copy, node: site.node, path: site.path, depth: site.depth, weight: site.weight } : undefined;
        if (root !== undefined) next.push(root);
        byId.set(id as string, root === undefined ? { copy } : { copy, root });
        return copy;
      };
      site.data = collectionObjects(site.rel).map((item) =>
        Object.hasOwn(item, "ids") ? idsOf(item).map((id) => lookup(item.collection, id)) : lookup(item.collection, item.id),
      );
      all.push(site);
    }
    roots = next;
  }
  // Rels are immutable and freeze their `data`: the deepest ones are built first, so their parents' data holds them.
  for (let i = all.length - 1; i >= 0; i--) {
    const site = all[i] as Site;
    const rel = expanded(site);
    if (Array.isArray(site.holder)) site.holder[site.key as number] = rel;
    else define(site.holder, site.key as string, rel);
  }
  return out;
}
