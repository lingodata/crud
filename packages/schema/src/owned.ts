// D147.1: the Field values of a data Collection that the Schema extension reads itself (D138 `ownedValues`).
import { isPlainObject, type OwnedValues } from "@crud-api/core";
import { DEFINITIONS_ID } from "@estype/core";

type Node = Record<string, unknown>;

/** Applicators whose subschemas apply to the same value (D147.1). */
const IN_PLACE_ARRAYS = ["allOf", "anyOf", "oneOf"] as const;
const IN_PLACE_SINGLE = ["then", "else"] as const;

/** RFC 6901: one reference token of a JSON Pointer, unescaped. */
const unescape = (token: string): string => token.replaceAll("~1", "/").replaceAll("~0", "~");

/** The target of a local `$ref` (`#` or `#/...`) in `root`, or undefined. */
function resolveLocal(root: unknown, ref: string): unknown {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let tokens: string[];
  try {
    tokens = ref.slice(2).split("/").map((t) => unescape(decodeURIComponent(t)));
  } catch {
    return undefined; // a malformed percent-encoding: unresolved, never an error of the write
  }
  let node: unknown = root;
  for (const token of tokens) {
    if (Array.isArray(node)) node = /^(0|[1-9][0-9]*)$/.test(token) ? node[Number(token)] : undefined;
    else if (isPlainObject(node) && Object.hasOwn(node, token)) node = node[token];
    else return undefined;
  }
  return node;
}

/**
 * ESType: a subschema that states an ES type, with `estype` or with a `$ref` to the definitions document, which counts
 * as the `estype` of the entry (ESType DEFS_EQUIVALENT): the converter converts the values under both.
 */
const statesType = (node: Node): boolean =>
  Object.hasOwn(node, "estype") || (typeof node.$ref === "string" && node.$ref.startsWith(DEFINITIONS_ID));

/** `node` and the subschemas that apply to the same value through `allOf`, `anyOf`, `oneOf`, `then`, `else` and a local `$ref`. */
function inPlace(node: unknown, root: unknown, into: Set<Node>): void {
  if (!isPlainObject(node) || into.has(node)) return; // a `$ref` cycle ends here
  into.add(node);
  for (const keyword of IN_PLACE_ARRAYS) {
    const list = node[keyword];
    if (Array.isArray(list)) for (const sub of list) inPlace(sub, root, into);
  }
  for (const keyword of IN_PLACE_SINGLE) inPlace(node[keyword], root, into);
  if (typeof node.$ref === "string") inPlace(resolveLocal(root, node.$ref), root, into);
}

/** True for a valid ECMAScript regular expression of `patternProperties` that matches `name`. */
export function matches(pattern: string, name: string): boolean {
  try {
    return new RegExp(pattern, "u").test(name);
  } catch {
    return false;
  }
}

/** The subschemas that apply to the member `segment` of a value that `node` applies to. */
function step(node: Node, segment: string | number, out: unknown[]): void {
  const before = out.length;
  if (typeof segment === "string") {
    if (isPlainObject(node.properties) && Object.hasOwn(node.properties, segment)) out.push(node.properties[segment]);
    if (isPlainObject(node.patternProperties)) {
      for (const [pattern, sub] of Object.entries(node.patternProperties)) if (matches(pattern, segment)) out.push(sub);
    }
    if (out.length === before) out.push(node.additionalProperties); // only for the members the two above leave out
    return;
  }
  if (Array.isArray(node.prefixItems) && segment < node.prefixItems.length) out.push(node.prefixItems[segment]);
  else out.push(node.items); // only for the elements after `prefixItems`
}

/**
 * D147.1: the values under every subschema with `estype` of a registered schema, at the paths of Field names and array
 * indexes that `checkFieldNames` gives (D138), through `properties`, `patternProperties`, `additionalProperties`,
 * `items`, `prefixItems`, the in-place applicators and local `$ref`. A union of every branch, so it may own more than
 * the value needs: what the extension does not convert is checked again after conversion (D147.6). Null when the
 * schema has no `estype`.
 */
export function ownedValues(schema: unknown): OwnedValues | null {
  // A quick test over every object of the schema: a member named `estype` elsewhere (a Field of `properties`, a `const`
  // object) only makes the predicate non-null, which costs the D147.6 re-check and nothing else.
  const all = new Set<Node>();
  collect(schema, all);
  if (![...all].some(statesType)) return null;
  const roots = new Set<Node>();
  inPlace(schema, schema, roots);
  return (path) => {
    if (path[0] === "_meta") return false; // Metadata's Field, never validated nor converted (SCHEMA_VALIDATE_WRITES)
    let nodes = roots;
    for (const segment of path) {
      const reached: unknown[] = [];
      for (const node of nodes) step(node, segment, reached);
      const next = new Set<Node>();
      for (const sub of reached) inPlace(sub, schema, next);
      if (next.size === 0) return false;
      nodes = next;
    }
    return [...nodes].some(statesType);
  };
}

/** Every schema object inside `value`, for the quick test of `ownedValues`. */
function collect(value: unknown, into: Set<Node>): void {
  if (Array.isArray(value)) {
    for (const element of value) collect(element, into);
    return;
  }
  if (!isPlainObject(value)) return;
  into.add(value);
  for (const member of Object.values(value)) collect(member, into);
}
