// Shared setup of the Async extension tests: an engine over a memory provider, the extension with a manual runner and
// a clock the test advances; the system storage is the data provider unless a separate one is asked for.
import { createCrudServer, CrudError, type CrudServer, type CrudServerOptions, type Extension, type OperationRequest, type OperationResult, type OperationState, type Provider, type Resource, type ResultMeta } from "@crud-api/core";
import { createMemoryProvider, type MemoryOptions, type MemoryProvider } from "@crud-api/memory";
import { assert } from "../../../test-support/harness.ts";
import { asyncOperations, manualRunner, OPERATIONS_COLLECTION, type AsyncOptions } from "../src/index.ts";

export const NOW = Date.UTC(2026, 11, 5, 12);
export const DAY = 86_400_000;

export const ITEMS: readonly Resource[] = Object.freeze([
  { _id: "r1", n: 1 },
  { _id: "r2", n: 2 },
  { _id: "r3", n: 3 },
]);

export interface SetupOptions {
  /** Options of the data provider. */
  readonly memory?: MemoryOptions;
  /** Resources seeded in `items` (default `ITEMS`) and other Collections. */
  readonly seed?: Readonly<Record<string, readonly Resource[]>>;
  /** A separate system storage, a memory provider with these options. */
  readonly system?: MemoryOptions;
  /** Options of the extension; `runner` defaults to a manual runner. */
  readonly options?: AsyncOptions;
  /** Extensions enabled before Async. */
  readonly extensions?: readonly Extension[];
  readonly server?: Partial<CrudServerOptions>;
}

export interface Setup {
  readonly server: CrudServer;
  readonly provider: MemoryProvider;
  /** The system storage: the data provider unless `system` was given. */
  readonly system: MemoryProvider;
  readonly runner: ReturnType<typeof manualRunner>;
  /** Moves the injected clock. */
  advance(ms: number): void;
  now(): number;
  exec(request: OperationRequest): Promise<OperationResult>;
  /** Runs `request` asking for asynchronous processing (`require`); returns the accepted state. */
  accept(request: OperationRequest): Promise<OperationState>;
  /** `server.operations.get`, which must succeed. */
  state(id: string, meta?: { principal?: unknown }): Promise<OperationState>;
  /** `server.operations.get`, which must fail with NOT_FOUND target `operation`; returns the rule. */
  missing(id: string, meta?: { principal?: unknown }): Promise<string | undefined>;
  /** The documents of `@operations` in the system storage. */
  docs(): Resource[];
  /** The Resources of a data Collection. */
  data(collection?: string): Resource[];
}

export function setup(options: SetupOptions = {}): Setup {
  const provider = createMemoryProvider(options.memory);
  for (const [collection, resources] of Object.entries({ items: ITEMS, ...options.seed })) provider.testing.seed(collection, resources);
  const separate = options.system === undefined ? undefined : createMemoryProvider(options.system);
  const system = separate ?? provider;
  const runner = manualRunner();
  let now = NOW;
  const server = createCrudServer({
    provider,
    ...(separate !== undefined ? { system: separate as Provider } : {}),
    extensions: [...(options.extensions ?? []), asyncOperations({ runner, ...options.options })],
    clock: () => now,
    ...options.server,
  });
  const operations = server.operations;
  if (operations === null) throw new Error("the Server has no execution hook");
  return {
    server,
    provider,
    system,
    runner,
    advance: (ms) => {
      now += ms;
    },
    now: () => now,
    exec: (request) => server.execute(request),
    async accept(request) {
      const result = await server.execute({ ...request, meta: { ...request.meta, async: "require" } });
      if (!result.ok) throw new assert.AssertionError({ message: `expected an accepted result, got ${result.error.code} (${result.error.rule}): ${result.error.message}` });
      if (result.accepted === undefined) throw new assert.AssertionError({ message: "expected an accepted result, got a synchronous one" });
      return result.accepted;
    },
    async state(id, meta) {
      const found = await operations.get(id, meta);
      if (!found.ok) throw new assert.AssertionError({ message: `expected a state, got ${found.error.code} (${found.error.rule}): ${found.error.message}` });
      return found.state;
    },
    async missing(id, meta) {
      const found = await operations.get(id, meta);
      if (found.ok) throw new assert.AssertionError({ message: `expected NOT_FOUND, got the state ${found.state.status}` });
      assert.equal(found.error.code, "NOT_FOUND", found.error.message);
      assert.equal(found.error.target, "operation");
      assert.equal(found.error.message, `operation ${id} not found`);
      return found.error.rule;
    },
    docs: () => system.testing.snapshot(OPERATIONS_COLLECTION) ?? [],
    data: (collection = "items") => provider.testing.snapshot(collection) ?? [],
  };
}

export function ok(result: OperationResult | undefined): { resources: Resource[] | Resource | null; meta: ResultMeta } {
  assert.ok(result !== undefined, "expected a result");
  if (!result.ok) throw new assert.AssertionError({ message: `expected success, got ${result.error.code} (${result.error.rule}): ${result.error.message}` });
  return result;
}

export function failed(result: OperationResult | undefined, code: string, rule?: string): { error: CrudError; meta: ResultMeta } {
  assert.ok(result !== undefined, "expected a result");
  if (result.ok) throw new assert.AssertionError({ message: `expected ${code}${rule !== undefined ? ` (${rule})` : ""}, got success` });
  assert.ok(result.error instanceof CrudError, "a CrudError");
  assert.equal(result.error.code, code, `${result.error.rule}: ${result.error.message}`);
  if (rule !== undefined) assert.equal(result.error.rule, rule, result.error.message);
  return result;
}

/** A result without class instances, so results compare structurally on every runtime. */
export function plain(result: OperationResult | undefined): unknown {
  assert.ok(result !== undefined, "expected a result");
  if (result.ok) return { ok: true, resources: result.resources, meta: result.meta, accepted: result.accepted };
  const e = result.error;
  return { ok: false, error: { code: e.code, message: e.message, rule: e.rule, target: e.target, data: e.data }, meta: result.meta };
}

/** UUIDv7 in `uuid-hex` (ASYNC_OPERATION_ID). */
export const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
