// Shared setup of the engine tests: a server over the in-memory provider with a fixed clock and random source.
import { assert } from "../../../../test-support/harness.ts";
import { createMemoryProvider, type MemoryOptions, type MemoryProvider } from "../../../memory/src/index.ts";
import type { CrudError } from "../../src/errors.ts";
import type { OperationRequest, OperationResult, ResultMeta } from "../../src/operation.ts";
import { createCrudServer, type CrudServer, type CrudServerOptions } from "../../src/server.ts";
import type { Resource } from "../../src/types.ts";
import type { Warning } from "../../src/warnings.ts";

export const NOW = 1_764_547_200_000; // 2025-12-01T00:00:00Z

/** A deterministic random source: bytes 1, 2, 3, ... across calls. */
export function counterRandom(): (bytes: Uint8Array) => Uint8Array {
  let n = 0;
  return (bytes) => {
    for (let i = 0; i < bytes.length; i++) bytes[i] = ++n & 0xff;
    return bytes;
  };
}

export interface Setup {
  provider: MemoryProvider;
  server: CrudServer;
  exec(request: OperationRequest): Promise<OperationResult>;
  snapshot(collection?: string): Resource[];
  errors: unknown[];
}

export function setup(
  options: { memory?: MemoryOptions; seed?: Record<string, Resource[]>; server?: Partial<CrudServerOptions> } = {},
): Setup {
  const provider = createMemoryProvider(options.memory ?? {});
  for (const [collection, resources] of Object.entries(options.seed ?? { items: [] })) provider.testing.seed(collection, resources);
  const errors: unknown[] = [];
  const server = createCrudServer({
    provider,
    clock: () => NOW,
    random: counterRandom(),
    onError: (e) => errors.push(e),
    ...options.server,
  });
  return {
    provider,
    server,
    errors,
    exec: (request) => server.execute(request),
    snapshot: (collection = "items") => provider.testing.snapshot(collection) ?? [],
  };
}

export const items = (n: number, extra: (i: number) => Resource = () => ({})): Resource[] =>
  Array.from({ length: n }, (_, i) => ({ _id: `r${i + 1}`, n: i + 1, ...extra(i + 1) }));

export function ok(result: OperationResult): { resources: Resource[] | Resource | null; meta: ResultMeta } {
  if (!result.ok) {
    throw new assert.AssertionError({ message: `expected success, got ${result.error.code} (${result.error.rule}): ${result.error.message}` });
  }
  return result;
}

export function okList(result: OperationResult): { resources: Resource[]; meta: ResultMeta } {
  const r = ok(result);
  assert.ok(Array.isArray(r.resources), "expected a list of Resources");
  return r as { resources: Resource[]; meta: ResultMeta };
}

export function failed(result: OperationResult, code: string, rule?: string): { error: CrudError; meta: ResultMeta } {
  if (result.ok) throw new assert.AssertionError({ message: `expected ${code}, got success` });
  assert.equal(result.error.code, code, `expected ${code}, got ${result.error.code}: ${result.error.message}`);
  if (rule !== undefined) assert.equal(result.error.rule, rule);
  return result;
}

/** Warning codes with their main member, for compact assertions. */
export const codes = (warnings: readonly Warning[]): string[] =>
  warnings.map((w) => [w.code, w.parameter ?? w.field ?? w.id ?? w.error].filter((x) => x !== undefined).join(":"));

export const ids = (resources: readonly Resource[]): unknown[] => resources.map((r) => r._id);

export const UQ_JSON = "application/vnd.unquery+json";
export const UQ_SQL = "text/vnd.unquery.sql";
export const sql = (text: string) => ({ format: UQ_SQL, text });
export const json = (text: string) => ({ format: UQ_JSON, text });
