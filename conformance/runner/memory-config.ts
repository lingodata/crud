// `options.provider` of a vector case (conformance README, section 6) as the options of `createMemoryProvider`: the
// memory-specific half of the engine cases, kept in the repository runner so that `@crud-api/conformance` does not
// depend on `@crud-api/memory` (D88).
import { CrudError, idOf } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import type { MemoryCollectionOptions, MemoryOptions, MemoryProvider, WriteRequest } from "@crud-api/memory";
import { keySpecOf, providerConfigOf, separateSystem } from "@crud-api/conformance";
import type { EngineCaseOptions, ProviderConfig, VectorCase } from "@crud-api/conformance";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * `options.provider.failWrites`, declarative: a list of `{ id, code, rule?, data?, on? }`. A write of the Resource
 * whose ID text is `id` (in a primitive of kind `on`, any kind when omitted) fails with `CrudError(code, { rule, data })`
 * (`data` such as `{ "retryAfter": 30 }`, a Data source unavailable for a known time: HTTP_ERROR_STATUS, D96).
 */
function failWritesOf(value: unknown): MemoryOptions["failWrites"] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error("options.provider.failWrites must be a list of { id, code, rule?, data?, on? }");
  const entries = value.map((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.code !== "string" || (entry.data !== undefined && !isRecord(entry.data))) {
      throw new Error("options.provider.failWrites entries are { id, code, rule?, data?, on? }");
    }
    return entry as { id: string; code: string; rule?: string; data?: Record<string, unknown>; on?: WriteRequest["kind"] };
  });
  return (request, resource) => {
    const id = idOf(resource, request.key);
    const entry = entries.find((e) => e.id === id && (e.on === undefined || e.on === request.kind));
    if (entry === undefined) return undefined;
    return new CrudError(entry.code, `simulated failure writing ${entry.id}`, {
      ...(entry.rule === undefined ? {} : { rule: entry.rule }),
      ...(entry.data === undefined ? {} : { data: { ...entry.data } }),
    });
  };
}

/**
 * `options.provider`: the options of `createMemoryProvider`, as JSON. `failWrites` is declarative (above), and the
 * `key` of each entry of `collections` is written like the `key` of the pure operations (`"_id"` or a list of field
 * path texts). Function options (`nativeQuery`) cannot be written in JSON.
 */
function providerOptions(config: ProviderConfig): MemoryOptions {
  // `nativeTypesIncluding` is a requirement only (D124): the memory default (`nativeTypes: "all"`) meets it.
  const { failWrites, collections, nativeTypesIncluding: _, ...rest } = config;
  const options: Record<string, unknown> = { ...rest };
  const fail = failWritesOf(failWrites);
  if (fail !== undefined) options.failWrites = fail;
  if (collections !== undefined) {
    if (!isRecord(collections)) throw new Error("options.provider.collections must be an object");
    options.collections = Object.fromEntries(
      Object.entries(collections).map(([slug, c]) => {
        const entry = (isRecord(c) ? c : {}) as Record<string, unknown>;
        const out: MemoryCollectionOptions = { ...entry, key: keySpecOf(entry.key) } as MemoryCollectionOptions;
        return [slug, out];
      }),
    );
  }
  return options as MemoryOptions;
}

/** A fresh `@crud-api/memory` provider honouring a case's `options.provider` (D84). */
export function memoryProviderFor(config: ProviderConfig): MemoryProvider {
  return createMemoryProvider(providerOptions(config));
}

/**
 * The options the engine kit needs besides the provider (D140): for `options.server.system: "separate"`, another memory
 * provider built from the same `options.provider` is the system storage.
 */
export function engineOptionsFor(testCase: Pick<VectorCase, "options">): EngineCaseOptions {
  return separateSystem(testCase) ? { system: memoryProviderFor(providerConfigOf(testCase)) } : {};
}
