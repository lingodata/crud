// `options.provider` of a vector case (conformance README, section 6) as the options of `createMemoryProvider`: the
// memory-specific half of the engine cases, kept in the repository runner so that `@crud-api/conformance` does not
// depend on `@crud-api/memory` (D88).
import { createMemoryProvider } from "@crud-api/memory";
import type { MemoryCollectionOptions, MemoryOptions, MemoryProvider } from "@crud-api/memory";
import { failWritesOf, keySpecOf, providerConfigOf, separateSystem } from "@crud-api/conformance";
import type { EngineCaseOptions, ProviderConfig, VectorCase } from "@crud-api/conformance";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * `options.provider`: the options of `createMemoryProvider`, as JSON. `failWrites` is declarative (`failWritesOf`), and the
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
