// Shared setup of the Schema extension tests: an engine with memory, `[schema(), metadata()]`.
import { createCrudServer, type OperationRequest, type OperationResult, type Provider, type Resource, type ResultMeta } from "@crud-api/core";
import { createMemoryProvider, type MemoryOptions, type MemoryProvider } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";
import { assert } from "../../../test-support/harness.ts";
import { schema, type SchemaOptions } from "../src/index.ts";

/** The smallest schema a Client can write (SCHEMA_ID_FIELD). */
export const ID_ONLY = Object.freeze({ type: "object", properties: Object.freeze({ _id: Object.freeze({ type: "string" }) }) });

export const NOW = Date.UTC(2026, 11, 4, 12);

export interface SetupOptions {
  /** Options of the data provider; Collections `orders` and `users` exist by default. */
  readonly memory?: MemoryOptions;
  readonly seed?: Readonly<Record<string, readonly Resource[]>>;
  /** A separate system storage, a memory provider with these options. */
  readonly system?: MemoryOptions;
  readonly options?: SchemaOptions;
}

export interface Setup {
  readonly provider: MemoryProvider;
  /** The system storage: the data provider unless `system` was given. */
  readonly system: MemoryProvider;
  exec(request: OperationRequest): Promise<OperationResult>;
  /** The stored schema of a Collection, or undefined. */
  stored(id: string): Resource | undefined;
}

export function setup(options: SetupOptions = {}): Setup {
  const provider = createMemoryProvider({ collections: { orders: {}, users: {} }, ...options.memory });
  for (const [collection, resources] of Object.entries(options.seed ?? {})) provider.testing.seed(collection, resources);
  const separate = options.system === undefined ? undefined : createMemoryProvider(options.system);
  const system = separate ?? provider;
  const server = createCrudServer({
    provider,
    ...(separate !== undefined ? { system: separate as Provider } : {}),
    extensions: [schema(options.options), metadata()],
    clock: () => NOW,
  });
  return {
    provider,
    system,
    exec: (request) => server.execute(request),
    stored: (id) => (system.testing.snapshot("@schema") ?? []).find((r) => r._id === id),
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

export const warnings = (meta: ResultMeta) => meta.warnings.map(({ message: _, ...rest }) => rest);
export const merge = (doc: unknown) => ({ type: "merge-patch" as const, doc });

/** Creates a schema Resource on `@schema`. */
export const create = (s: Setup, resource: Resource, params?: OperationRequest["params"]) =>
  s.exec({ operation: "create", collection: "@schema", resources: resource, ...(params !== undefined ? { params } : {}) });
