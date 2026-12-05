// Shared setup of the Views extension tests: an engine with memory (pipeline format on), `[schema(), views(), metadata()]`.
import { createCrudServer, type OperationRequest, type OperationResult, type Provider, type Resource, type ResultMeta } from "@crud-api/core";
import { createMemoryProvider, type MemoryOptions, type MemoryProvider } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";
import { assert } from "../../../test-support/harness.ts";
import { views, type ViewsOptions } from "../src/index.ts";

export const NOW = Date.UTC(2026, 11, 4, 12);

export const ORDERS: readonly Resource[] = Object.freeze([
  { _id: "o1", month: "jan", total: 10, status: "paid", year: 2026 },
  { _id: "o2", month: "jan", total: 20, status: "paid", year: 2026 },
  { _id: "o3", month: "feb", total: 5, status: "open", year: 2026 },
  { _id: "o4", month: "feb", total: 15, status: "paid", year: 2025 },
  { _id: "o5", month: "mar", total: 30, status: "open", year: 2026 },
]);

export interface SetupOptions {
  /** Options of the data provider; the Collection `orders` exists, and the pipeline format is on, by default. */
  readonly memory?: MemoryOptions;
  /** Resources seeded in `orders` (default `ORDERS`) and other Collections. */
  readonly seed?: Readonly<Record<string, readonly Resource[]>>;
  /** A separate system storage, a memory provider with these options. */
  readonly system?: MemoryOptions;
  readonly options?: ViewsOptions;
  readonly onError?: (error: unknown) => void;
}

export interface Setup {
  readonly provider: MemoryProvider;
  /** The system storage: the data provider unless `system` was given. */
  readonly system: MemoryProvider;
  exec(request: OperationRequest): Promise<OperationResult>;
  /** The Views stored for a Collection, in the system storage. */
  stored(collection?: string): Resource[];
  /** The Resources of a data Collection. */
  data(collection?: string): Resource[];
}

export function setup(options: SetupOptions = {}): Setup {
  const provider = createMemoryProvider({ collections: { orders: {} }, pipeline: true, ...options.memory });
  for (const [collection, resources] of Object.entries({ orders: ORDERS, ...options.seed })) provider.testing.seed(collection, resources);
  const separate = options.system === undefined ? undefined : createMemoryProvider(options.system);
  const system = separate ?? provider;
  const server = createCrudServer({
    provider,
    ...(separate !== undefined ? { system: separate as Provider } : {}),
    extensions: [schema(), views(options.options), metadata()],
    clock: () => NOW,
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
  });
  return {
    provider,
    system,
    exec: (request) => server.execute(request),
    stored: (collection = "orders") => system.testing.snapshot(`${collection}/@views`) ?? [],
    data: (collection = "orders") => provider.testing.snapshot(collection) ?? [],
  };
}

export function ok(result: OperationResult): { resources: Resource[] | Resource | null; meta: ResultMeta } {
  if (!result.ok) throw new assert.AssertionError({ message: `expected success, got ${result.error.code} (${result.error.rule}): ${result.error.message}` });
  return result;
}

export function one(result: OperationResult): { resource: Resource; meta: ResultMeta } {
  const r = ok(result);
  return { resource: (Array.isArray(r.resources) ? r.resources[0] : r.resources) as Resource, meta: r.meta };
}

export function many(result: OperationResult): { resources: Resource[]; meta: ResultMeta } {
  const r = ok(result);
  return { resources: r.resources as Resource[], meta: r.meta };
}

export function failed(result: OperationResult, code: string, rule?: string) {
  if (result.ok) throw new assert.AssertionError({ message: `expected ${code}${rule !== undefined ? ` (${rule})` : ""}, got success` });
  assert.equal(result.error.code, code, `${result.error.rule}: ${result.error.message}`);
  if (rule !== undefined) assert.equal(result.error.rule, rule, result.error.message);
  return result.error;
}

export const merge = (doc: unknown) => ({ type: "merge-patch" as const, doc });

/** Creates View Resources on `<collection>/@views`. */
export const createView = (s: Setup, resources: Resource | Resource[], collection = "orders") =>
  s.exec({ operation: "create", collection: `${collection}/@views`, resources });

/** Runs `listByView` on a Collection. */
export const byView = (s: Setup, view: unknown, extra: Partial<OperationRequest> = {}, collection = "orders") =>
  s.exec({ operation: "listByView", collection, view: view as string, ...extra });

/** The Resource IDs of a list Result. */
export const ids = (result: OperationResult): unknown[] => many(result).resources.map((r) => r._id);
