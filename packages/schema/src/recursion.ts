// SCHEMA_RECURSION_BRANCHING (D326): a schema whose recursion branches makes JSON Schema validation take time exponential
// in the depth of the Resource. Ajv checks every applicator of a subschema (allOf, anyOf and oneOf without stopping at the
// first answer), so with `allOf: [{ $ref: "#" }, { $ref: "#" }]` around a descent each level doubles the work: measured
// with Ajv, a valid body of depth 22 takes 171 ms and one of depth 26 2.75 s (four times each two levels).
//
// The check is the test of exponential ambiguity of Weber and Seidl ("On the degree of ambiguity of finite automata",
// 1991), read on the schema as an automaton over the paths of a JSON value: a state is a subschema, an applicator
// (`allOf`, `anyOf`, `oneOf`, `not`, `if`, `then`, `else`, `dependentSchemas`, `$ref`, `$dynamicRef`) is a move that
// reads nothing (an ε edge), and a keyword that applies to a member or an item (`properties`, `patternProperties`,
// `additionalProperties`, `propertyNames`, `unevaluatedProperties`, `prefixItems`, `items`, `contains`,
// `unevaluatedItems`) is a move that reads one step of the path (a labelled edge). The cost of validating one place of
// a value is the number of ways the schema reaches it; it grows exponentially with the depth exactly when some state has
// two different cycles that read the same steps. The steps:
//
// 1. The graph of subschemas, with every local `$ref` resolved (JSON Pointers, `$anchor`, `$dynamicAnchor`, `$id`); a
//    reference that cannot be resolved here (the ESType definitions document) is a leaf.
// 2. ε edges for the applicators, labelled edges for the descents (the keyword and the schema it sits in).
// 3. ε edges removed: each subschema gets the labelled edges reachable through its ε paths, with the number of paths
//    counted up to 2 (two different paths to one edge are already two ways). An ε cycle is refused: it never ends.
// 4. Each edge counted twice becomes two parallel edges, each through a node of its own, so the two ways differ.
// 5. In the product of that graph with itself, restricted to each strongly connected component, a pair (q, q) and a
//    pair (p, r) with p ≠ r in one component mean two different cycles of q that read the same steps: refused.
//
// Two labels read "the same step" when some member name or item index can take both, decided from the keywords: a
// property against the patterns (tested) and `additionalProperties` of the same schema is exact, anything else that
// could overlap is taken as overlapping, so the check may refuse more than needed, never less.
import { isPlainObject } from "@crud-api/core";

type Node = Record<string, unknown> | boolean;

/** What a labelled edge reads: one member or item step, and the schema whose keyword it comes from. */
type Step =
  | { readonly kind: "prop"; readonly name: string; readonly origin: Node }
  | { readonly kind: "pattern"; readonly pattern: string; readonly origin: Node }
  | { readonly kind: "additional"; readonly origin: Node }
  | { readonly kind: "unevaluatedProps"; readonly origin: Node }
  | { readonly kind: "names"; readonly origin: Node }
  | { readonly kind: "prefix"; readonly index: number; readonly origin: Node }
  | { readonly kind: "items"; readonly from: number; readonly origin: Node }
  | { readonly kind: "anyItem"; readonly origin: Node };

interface Edge {
  readonly step: Step;
  readonly target: Node;
}

/** Why a schema was refused, and where: the JSON Pointer of a subschema on the branching cycle. */
export interface RecursionProblem {
  readonly reason: "branching" | "epsilon-cycle" | "too-complex";
  readonly location: string;
}

const APPLICATOR_LISTS = ["allOf", "anyOf", "oneOf"] as const;
const APPLICATORS = ["not", "if", "then", "else"] as const;
const MAPS = new Set(["properties", "patternProperties", "dependentSchemas", "$defs", "definitions"]);

function escape(token: string): string {
  return token.replaceAll("~", "~0").replaceAll("/", "~1");
}

function unescape(token: string): string {
  return token.replaceAll("~1", "/").replaceAll("~0", "~");
}

/** Every subschema with its JSON Pointer, and the targets of `$id`, `$anchor` and `$dynamicAnchor`. */
function index(root: unknown): { locations: Map<Node, string>; named: Map<string, Node> } {
  const locations = new Map<Node, string>();
  const named = new Map<string, Node>();
  // `names`: the value is a map of names to schemas (`properties`, `$defs`...), whose keys are not keywords.
  const visit = (value: unknown, pointer: string, names = false): void => {
    if (Array.isArray(value)) {
      value.forEach((item, i) => visit(item, `${pointer}/${i}`));
      return;
    }
    if (!isPlainObject(value)) return;
    if (!names) {
      if (!locations.has(value)) locations.set(value, pointer);
      if (typeof value.$id === "string") named.set(value.$id.replace(/#$/, ""), value);
      if (typeof value.$anchor === "string" && !named.has(`#${value.$anchor}`)) named.set(`#${value.$anchor}`, value);
      if (typeof value.$dynamicAnchor === "string" && !named.has(`#${value.$dynamicAnchor}`)) named.set(`#${value.$dynamicAnchor}`, value);
    }
    for (const key of Object.keys(value)) {
      // `const`, `enum`, `default` and `examples` hold values, not schemas.
      if (!names && (key === "const" || key === "enum" || key === "default" || key === "examples")) continue;
      visit(value[key], `${pointer}/${escape(key)}`, !names && MAPS.has(key));
    }
  };
  visit(root, "");
  return { locations, named };
}

/** The subschema a `$ref` or `$dynamicRef` names, when it is in this document; undefined otherwise (a leaf). */
function resolve(ref: string, root: unknown, named: Map<string, Node>): Node | undefined {
  if (ref === "#" || ref === "") return root as Node;
  if (ref.startsWith("#/")) {
    let node: unknown = root;
    for (const raw of ref.slice(2).split("/")) {
      let token: string;
      try {
        token = unescape(decodeURIComponent(raw));
      } catch {
        return undefined;
      }
      if (Array.isArray(node)) node = node[Number(token)];
      else if (isPlainObject(node) && Object.hasOwn(node, token)) node = node[token];
      else return undefined;
    }
    return typeof node === "boolean" || isPlainObject(node) ? node : undefined;
  }
  if (ref.startsWith("#")) return named.get(ref);
  const hash = ref.indexOf("#");
  const base = hash === -1 ? ref : ref.slice(0, hash);
  const target = named.get(base);
  if (target === undefined) return undefined;
  return hash === -1 || hash === ref.length - 1 ? target : resolve(ref.slice(hash), target, named);
}

/** The ε targets (applicators) and the labelled edges (descents) of one subschema. */
function moves(node: Node, root: unknown, named: Map<string, Node>): { epsilon: Node[]; edges: Edge[] } {
  const epsilon: Node[] = [];
  const edges: Edge[] = [];
  if (typeof node === "boolean") return { epsilon, edges };
  const schema = (value: unknown): value is Node => typeof value === "boolean" || isPlainObject(value);
  for (const key of APPLICATOR_LISTS) {
    const list = node[key];
    if (Array.isArray(list)) for (const item of list) if (schema(item)) epsilon.push(item);
  }
  for (const key of APPLICATORS) if (schema(node[key])) epsilon.push(node[key]);
  if (isPlainObject(node.dependentSchemas)) for (const value of Object.values(node.dependentSchemas)) if (schema(value)) epsilon.push(value);
  for (const key of ["$ref", "$dynamicRef"] as const) {
    if (typeof node[key] !== "string") continue;
    const target = resolve(node[key], root, named);
    if (target !== undefined) epsilon.push(target);
  }
  if (isPlainObject(node.properties)) {
    for (const [name, value] of Object.entries(node.properties)) if (schema(value)) edges.push({ step: { kind: "prop", name, origin: node }, target: value });
  }
  if (isPlainObject(node.patternProperties)) {
    for (const [pattern, value] of Object.entries(node.patternProperties)) if (schema(value)) edges.push({ step: { kind: "pattern", pattern, origin: node }, target: value });
  }
  if (schema(node.additionalProperties)) edges.push({ step: { kind: "additional", origin: node }, target: node.additionalProperties });
  if (schema(node.unevaluatedProperties)) edges.push({ step: { kind: "unevaluatedProps", origin: node }, target: node.unevaluatedProperties });
  if (schema(node.propertyNames)) edges.push({ step: { kind: "names", origin: node }, target: node.propertyNames });
  const prefix = Array.isArray(node.prefixItems) ? node.prefixItems : [];
  prefix.forEach((value, i) => {
    if (schema(value)) edges.push({ step: { kind: "prefix", index: i, origin: node }, target: value });
  });
  if (schema(node.items)) edges.push({ step: { kind: "items", from: prefix.length, origin: node }, target: node.items });
  if (schema(node.contains)) edges.push({ step: { kind: "anyItem", origin: node }, target: node.contains });
  if (schema(node.unevaluatedItems)) edges.push({ step: { kind: "anyItem", origin: node }, target: node.unevaluatedItems });
  return { epsilon, edges };
}

/** True when `pattern` (ECMAScript, `u`) may match `name`; a pattern that does not compile is taken as matching. */
const patterns = new Map<string, RegExp | null>();
function mayMatch(pattern: string, name: string): boolean {
  let re = patterns.get(pattern);
  if (re === undefined) {
    try {
      re = new RegExp(pattern, "u");
    } catch {
      re = null;
    }
    if (patterns.size >= 256) patterns.clear();
    patterns.set(pattern, re);
  }
  return re === null || re.test(name);
}

/** True when `additionalProperties` of `origin` applies to the member `name` (JSON Schema 2020-12, 10.3.2.3). */
function additionalTakes(origin: Node, name: string): boolean {
  if (typeof origin === "boolean") return true;
  if (isPlainObject(origin.properties) && Object.hasOwn(origin.properties, name)) return false;
  if (isPlainObject(origin.patternProperties)) for (const pattern of Object.keys(origin.patternProperties)) if (mayMatch(pattern, name)) return false;
  return true;
}

const OBJECT_STEPS = new Set(["prop", "pattern", "additional", "unevaluatedProps"]);
const ARRAY_STEPS = new Set(["prefix", "items", "anyItem"]);

/** True when some member name or item index may be read by both steps (symmetric; over-approximates). */
function overlap(a: Step, b: Step): boolean {
  if (a.kind === "names" || b.kind === "names") return a.kind === b.kind; // the name itself, not the member's value
  if (OBJECT_STEPS.has(a.kind) !== OBJECT_STEPS.has(b.kind) || ARRAY_STEPS.has(a.kind) !== ARRAY_STEPS.has(b.kind)) return false;
  if (b.kind === "prop" && a.kind !== "prop") return overlap(b, a);
  if (b.kind === "prefix" && a.kind !== "prefix") return overlap(b, a);
  switch (a.kind) {
    case "prop":
      if (b.kind === "prop") return a.name === b.name;
      if (b.kind === "pattern") return mayMatch(b.pattern, a.name);
      if (b.kind === "additional") return additionalTakes(b.origin, a.name);
      return true;
    case "pattern":
      if (b.kind === "additional") return a.origin !== b.origin;
      return true;
    case "prefix":
      if (b.kind === "prefix") return a.index === b.index;
      if (b.kind === "items") return a.origin !== b.origin && a.index >= b.from;
      return true;
    default:
      return true;
  }
}

/**
 * SCHEMA_RECURSION_BRANCHING (D326): the problem of a schema whose recursion branches, or null. `schema` is a JSON
 * Schema 2020-12 document; references outside it are leaves.
 */
export function branchingRecursion(schema: unknown): RecursionProblem | null {
  if (!(typeof schema === "boolean" || isPlainObject(schema))) return null;
  const { locations, named } = index(schema);
  const location = (node: Node): string => locations.get(node) ?? "";
  // Steps 1 and 2: the subschemas reachable from the root, with their moves. A subschema that is only a reference (one
  // ε move, no descent: `{ "$ref": ... }`) stands for its target, so every member typed by a reference to one
  // definition shares that definition's vertex instead of adding one with a copy of its edges.
  const own = new Map<Node, { epsilon: Node[]; edges: Edge[] }>();
  const movesOf = (node: Node) => {
    let m = own.get(node);
    if (m === undefined) own.set(node, (m = moves(node, schema, named)));
    return m;
  };
  const canonical = (node: Node): Node => {
    const seen = new Set<Node>();
    let current = node;
    for (;;) {
      const m = movesOf(current);
      if (m.edges.length !== 0 || m.epsilon.length !== 1 || seen.has(current)) return current;
      seen.add(current);
      current = m.epsilon[0] as Node;
    }
  };
  const graph = new Map<Node, { epsilon: Node[]; edges: Edge[] }>();
  const pending: Node[] = [canonical(schema as Node)];
  while (pending.length > 0) {
    const node = pending.pop() as Node;
    if (graph.has(node)) continue;
    const raw = movesOf(node);
    const m = { epsilon: raw.epsilon.map(canonical), edges: raw.edges.map((edge) => ({ step: edge.step, target: canonical(edge.target) })) };
    graph.set(node, m);
    for (const next of m.epsilon) if (!graph.has(next)) pending.push(next);
    for (const edge of m.edges) if (!graph.has(edge.target)) pending.push(edge.target);
  }
  // Step 3: ε removed, each labelled edge with the number of ε paths that reach it, up to 2.
  const closed = new Map<Node, Map<Edge, number>>();
  const onPath = new Set<Node>();
  let cycle: Node | undefined;
  const close = (node: Node): Map<Edge, number> => {
    const done = closed.get(node);
    if (done !== undefined) return done;
    if (onPath.has(node)) {
      cycle ??= node;
      return new Map();
    }
    onPath.add(node);
    const result = new Map<Edge, number>();
    const m = graph.get(node) as { epsilon: Node[]; edges: Edge[] };
    for (const edge of m.edges) result.set(edge, Math.min(2, (result.get(edge) ?? 0) + 1));
    for (const next of m.epsilon) for (const [edge, n] of close(next)) result.set(edge, Math.min(2, (result.get(edge) ?? 0) + n));
    onPath.delete(node);
    closed.set(node, result);
    return result;
  };
  for (const node of graph.keys()) close(node);
  if (cycle !== undefined) return { reason: "epsilon-cycle", location: location(cycle) };
  // Step 4: the graph to search, every edge through a node of its own (two for an edge reached twice).
  type Vertex = number;
  const ids = new Map<Node, Vertex>();
  for (const node of graph.keys()) ids.set(node, ids.size);
  const nodes = [...graph.keys()];
  const out: { step: Step | null; to: Vertex }[][] = nodes.map(() => []);
  for (const [node, edges] of closed) {
    const from = ids.get(node) as Vertex;
    for (const [edge, n] of edges) {
      for (let k = 0; k < n; k++) {
        const mid = out.length;
        out.push([{ step: null, to: ids.get(edge.target) as Vertex }]);
        (out[from] as { step: Step | null; to: Vertex }[]).push({ step: edge.step, to: mid });
      }
    }
  }
  // Step 5: strongly connected components of that graph, then the product inside each one.
  const component = sccs(out.length, (v) => (out[v] as { to: Vertex }[]).map((e) => e.to));
  const starts = new Map<number, number[]>();
  for (let q = 0; q < nodes.length; q++) {
    const c = component[q] as number;
    // A subschema with no edge back into its component has no cycle to repeat.
    if (!(out[q] as { to: Vertex }[]).some((e) => component[e.to] === c)) continue;
    starts.set(c, [...(starts.get(c) ?? []), q]);
  }
  const budget = { work: 0 };
  for (const [c, qs] of starts) {
    let q: number | undefined;
    try {
      q = productBranches(qs, c, out, component, budget);
    } catch (error) {
      if (!(error instanceof TooComplex)) throw error;
      return { reason: "too-complex", location: location(nodes[qs[0] as number] as Node) };
    }
    if (q !== undefined) return { reason: "branching", location: location(nodes[q] as Node) };
  }
  return null;
}

type Out = { step: Step | null; to: number }[][];

/**
 * The most pairs of edges the check compares for one schema, a bound on its own cost: a schema whose cycles need
 * more is refused as too complex to check (D326). Schemas with recursion met in practice stay far below.
 */
const MAX_WORK = 2_000_000;

class TooComplex extends Error {}

/**
 * A subschema q of component `c` from whose pair (q, q) the product reaches a pair (p, r), p ≠ r, that reaches (q, q)
 * back, staying inside `c`; undefined when there is none. `qs` are the subschemas of `c` on a cycle.
 */
function productBranches(qs: readonly number[], c: number, out: Out, component: number[], budget: { work: number }): number | undefined {
  const n = out.length;
  const key = (a: number, b: number) => a * n + b;
  // The edges of each vertex inside `c`, the `properties` ones also by name: most pairs of names never overlap.
  interface Buckets {
    readonly empty: Out[number];
    readonly named: Map<string, Out[number]>;
    readonly other: Out[number];
    readonly steps: Out[number];
  }
  const buckets = new Map<number, Buckets>();
  const bucketsOf = (v: number): Buckets => {
    let b = buckets.get(v);
    if (b === undefined) {
      b = { empty: [], named: new Map(), other: [], steps: [] };
      for (const e of out[v] as Out[number]) {
        if (component[e.to] !== c) continue;
        if (e.step === null) b.empty.push(e);
        else {
          b.steps.push(e);
          if (e.step.kind === "prop") b.named.set(e.step.name, [...(b.named.get(e.step.name) ?? []), e]);
          else b.other.push(e);
        }
      }
      buckets.set(v, b);
    }
    return b;
  };
  const successors = (a: number, b: number): [number, number][] => {
    const result: [number, number][] = [];
    const ba = bucketsOf(a);
    const bb = bucketsOf(b);
    for (const ea of ba.empty) for (const eb of bb.empty) result.push([ea.to, eb.to]);
    for (const ea of ba.steps) {
      const step = ea.step as Step;
      const candidates = step.kind === "prop" ? [...(bb.named.get(step.name) ?? []), ...bb.other] : bb.steps;
      budget.work += candidates.length;
      for (const eb of candidates) if (overlap(step, eb.step as Step)) result.push([ea.to, eb.to]);
    }
    budget.work += ba.empty.length * bb.empty.length + 1;
    if (budget.work > MAX_WORK) throw new TooComplex();
    return result;
  };
  const reached = new Map<number, [number, number]>();
  const stack: [number, number][] = [];
  for (const q of qs) {
    reached.set(key(q, q), [q, q]);
    stack.push([q, q]);
  }
  while (stack.length > 0) {
    const [a, b] = stack.pop() as [number, number];
    for (const [x, y] of successors(a, b)) {
      const k = key(x, y);
      if (!reached.has(k)) {
        reached.set(k, [x, y]);
        stack.push([x, y]);
      }
    }
  }
  const pairs = [...reached.values()];
  const position = new Map<number, number>(pairs.map(([a, b], i) => [key(a, b), i]));
  const product = sccs(pairs.length, (i) => successors(...(pairs[i] as [number, number])).map(([x, y]) => position.get(key(x, y)) as number));
  const branching = new Set<number>();
  pairs.forEach(([a, b], i) => {
    if (a !== b) branching.add(product[i] as number);
  });
  return qs.find((q) => branching.has(product[position.get(key(q, q)) as number] as number));
}

/** Tarjan's strongly connected components, iterative: the component number of each vertex. */
function sccs(size: number, next: (v: number) => number[]): number[] {
  const indexOf = new Array<number>(size).fill(-1);
  const low = new Array<number>(size).fill(0);
  const component = new Array<number>(size).fill(-1);
  const onStack = new Array<boolean>(size).fill(false);
  const stack: number[] = [];
  let counter = 0;
  let components = 0;
  for (let start = 0; start < size; start++) {
    if (indexOf[start] !== -1) continue;
    const work: { v: number; succ: number[]; i: number }[] = [{ v: start, succ: next(start), i: 0 }];
    indexOf[start] = low[start] = counter++;
    stack.push(start);
    onStack[start] = true;
    while (work.length > 0) {
      const frame = work[work.length - 1] as { v: number; succ: number[]; i: number };
      if (frame.i < frame.succ.length) {
        const w = frame.succ[frame.i++] as number;
        if (indexOf[w] === -1) {
          indexOf[w] = low[w] = counter++;
          stack.push(w);
          onStack[w] = true;
          work.push({ v: w, succ: next(w), i: 0 });
        } else if (onStack[w]) low[frame.v] = Math.min(low[frame.v] as number, indexOf[w] as number);
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent !== undefined) low[parent.v] = Math.min(low[parent.v] as number, low[frame.v] as number);
      if (low[frame.v] === indexOf[frame.v]) {
        let w: number;
        do {
          w = stack.pop() as number;
          onStack[w] = false;
          component[w] = components;
        } while (w !== frame.v);
        components++;
      }
    }
  }
  return component;
}
