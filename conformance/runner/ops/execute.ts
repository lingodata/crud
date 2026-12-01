// Engine operation: `execute` (conformance README, sections 3, 4, 6 and 7), run against a fresh `@crud-api/memory`
// provider seeded with the case's `fixtures`.
import { createCrudServer, CrudError, idOf } from "@crud-api/core";
import type { CrudServerOptions, OperationRequest, OperationResult, Resource, ResultMeta } from "@crud-api/core";
import { createCodec } from "@ecson/core";
import type { Codec } from "@ecson/core";
import { references } from "@ecson/references";
import { createMemoryProvider } from "@crud-api/memory";
import type { MemoryCollectionOptions, MemoryOptions, MemoryProvider, WriteRequest } from "@crud-api/memory";
import { assert } from "../../../test-support/harness.ts";
import { fromDescription, matches, toDescription } from "../describe.ts";
import { compareMeta } from "../registry.ts";
import type { OperationHandler } from "../registry.ts";
import type { VectorCase } from "../vectors.ts";
import { inputOf, isRecord, keySpecOf } from "./util.ts";

/** `options.server.codec`: the only named codec is `"references"` (the core types plus `@ecson/references`, D82). */
function namedCodec(name: unknown): Codec {
  if (name === "references") return createCodec({ types: [references] });
  throw new Error(`options.server.codec must be "references", got ${JSON.stringify(name)}`);
}

/** The instant used when a case gives no `options.clock`: 2025-12-01T00:00:00Z. */
const DEFAULT_CLOCK = 1_764_547_200_000;

const show = (value: unknown): string => JSON.stringify(toDescription(value));

/** `options.clock`: an ISO 8601 instant or epoch milliseconds. */
function clockOf(value: unknown): () => number {
  if (value === undefined) return () => DEFAULT_CLOCK;
  const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) throw new Error("options.clock must be an ISO 8601 instant or epoch milliseconds");
  return () => ms;
}

/** A deterministic random source (bytes 1, 2, 3, ... across calls), so that generated UUIDv7 values are reproducible. */
function counterRandom(): (bytes: Uint8Array) => Uint8Array {
  let n = 0;
  return (bytes) => {
    for (let i = 0; i < bytes.length; i++) bytes[i] = ++n & 0xff;
    return bytes;
  };
}

/** `options.ids`: the IDs handed out in order; running out is a bug of the case. */
function idSource(value: unknown): (() => string) | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string")) throw new Error("options.ids must be a list of strings");
  const queue = [...value];
  return () => {
    const next = queue.shift();
    if (next === undefined) throw new Error("options.ids: the case needs more IDs than it lists");
    return next;
  };
}

/**
 * `options.provider.failWrites`, declarative: a list of `{ id, code, rule?, on? }`. A write of the Resource whose ID
 * text is `id` (in a primitive of kind `on`, any kind when omitted) fails with `CrudError(code, { rule })`.
 */
function failWritesOf(value: unknown): MemoryOptions["failWrites"] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error("options.provider.failWrites must be a list of { id, code, rule?, on? }");
  const entries = value.map((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.code !== "string") {
      throw new Error("options.provider.failWrites entries are { id, code, rule?, on? }");
    }
    return entry as { id: string; code: string; rule?: string; on?: WriteRequest["kind"] };
  });
  return (request, resource) => {
    const id = idOf(resource, request.key);
    const entry = entries.find((e) => e.id === id && (e.on === undefined || e.on === request.kind));
    if (entry === undefined) return undefined;
    return new CrudError(entry.code, `simulated failure writing ${entry.id}`, entry.rule !== undefined ? { rule: entry.rule } : {});
  };
}

/**
 * `options.provider`: the options of `createMemoryProvider`, as JSON. `failWrites` is declarative (above), and the
 * `key` of each entry of `collections` is written like the `key` of the pure operations (`"_id"` or a list of field
 * path texts). Function options (`nativeQuery`) cannot be written in JSON.
 */
function providerOptions(value: unknown): MemoryOptions {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error("options.provider must be an object");
  const { failWrites, collections, ...rest } = value;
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

/** The request of the case: Resources in the description language, everything else plain JSON (patches included). */
function requestOf(input: unknown): OperationRequest {
  const i = structuredClone(inputOf(input, "execute"));
  const request: Record<string, unknown> = { ...i };
  if (i.resources !== undefined) request.resources = fromDescription(i.resources);
  if (i.resource !== undefined) request.resource = fromDescription(i.resource);
  return request as unknown as OperationRequest;
}

/** Whether the actual Resources match the described ones, in order or as a multiset. */
function resourcesMatch(actual: readonly unknown[], expected: readonly unknown[], ordered: boolean): boolean {
  if (actual.length !== expected.length) return false;
  if (ordered) return expected.every((d, i) => matches(actual[i], d));
  const used = new Array<boolean>(actual.length).fill(false);
  const assign = (i: number): boolean => {
    if (i === expected.length) return true;
    for (let j = 0; j < actual.length; j++) {
      if (used[j] || !matches(actual[j], expected[i])) continue;
      used[j] = true;
      if (assign(i + 1)) return true;
      used[j] = false;
    }
    return false;
  };
  return assign(0);
}

/**
 * `expect.state` / `error.state`: each listed Collection must hold exactly the described Resources (any order unless
 * `ordered`); `null` means the Collection does not exist.
 */
function compareState(provider: MemoryProvider, expected: unknown, ordered: boolean, where: string): void {
  if (expected === undefined) return;
  if (!isRecord(expected)) throw new Error(`${where} must be an object of Collections`);
  for (const [slug, want] of Object.entries(expected)) {
    const got = provider.testing.snapshot(slug);
    if (want === null) {
      assert.ok(got === undefined, `${where}.${slug}: expected no Collection, got ${show(got)}`);
      continue;
    }
    assert.ok(Array.isArray(want), `${where}.${slug} must be a list of Resources or null`);
    assert.ok(got !== undefined, `${where}.${slug}: the Collection does not exist`);
    assert.ok(resourcesMatch(got, want, ordered), `${where}.${slug}: expected ${JSON.stringify(want)}${ordered ? " (ordered)" : ""}\n   got ${show(got)}`);
  }
}

interface Executed {
  readonly resources: Resource[] | Resource | null;
  readonly meta: ResultMeta;
}

/**
 * `execute`: input an `OperationRequest` as JSON (`resources` and `resource` in the description language; `patch`,
 * `query`, `params` and `meta` plain JSON); `fixtures` seed the provider; expect `{ result, meta, state?, ordered? }`
 * or `error` (`{ rule, code, target?, data?, state?, meta?, ordered? }`). A thrown exception, rather than a result,
 * is a failure of the case whatever it expects.
 */
const executeOp: OperationHandler = {
  async run(input, options, testCase: VectorCase): Promise<Executed> {
    const opts = options ?? {};
    const provider = createMemoryProvider(providerOptions(opts.provider));
    for (const [slug, resources] of Object.entries(testCase.fixtures ?? {})) {
      provider.testing.seed(slug, resources.map((r) => fromDescription(r) as Resource));
    }
    const internal: unknown[] = [];
    const { codec: codecName, ...serverRest } = isRecord(opts.server) ? opts.server : ({} as Record<string, unknown>);
    const serverOptions: CrudServerOptions = {
      ...(serverRest as Partial<CrudServerOptions>),
      ...(codecName === undefined ? {} : { codec: namedCodec(codecName) }),
      provider,
      clock: clockOf(opts.clock),
      random: counterRandom(),
      onError: (error) => internal.push(error),
    };
    const generateId = idSource(opts.ids);
    if (generateId !== undefined) serverOptions.generateId = generateId;
    const server = createCrudServer(serverOptions);

    let result: OperationResult;
    try {
      result = await server.execute(requestOf(input));
    } catch (error) {
      // `execute` reports failures as results; a throw is an engine bug (no `code`, so never taken for a CrudError).
      throw new Error(`execute threw instead of returning a result: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    }
    if (!result.ok) {
      const failure = result.error;
      const cause = internal.length > 0 ? `; original: ${internal.map((e) => (e instanceof Error ? e.message : String(e))).join(" | ")}` : "";
      const expected = testCase.error as (VectorCase["error"] & { meta?: unknown; ordered?: boolean }) | undefined;
      if (expected === undefined) {
        throw new Error(`expected success, got ${failure.code} (rule ${String(failure.rule)}): ${failure.message}${cause}; meta ${JSON.stringify(result.meta)}`);
      }
      try {
        compareState(provider, expected.state, expected.ordered === true, "error.state");
        if (expected.meta !== undefined) compareMeta(result.meta, expected.meta);
      } catch (mismatch) {
        // Rethrown without `code`, so that the runner shows this message instead of comparing it as the CrudError.
        throw new Error(`${failure.code} (rule ${String(failure.rule)}) as expected, but ${mismatch instanceof Error ? mismatch.message : String(mismatch)}`);
      }
      throw failure; // code, rule, target and data are compared by the runner (compareError)
    }
    const want = isRecord(testCase.expect) ? testCase.expect : {};
    compareState(provider, want.state, want.ordered === true, "expect.state");
    return { resources: result.resources, meta: result.meta };
  },
  compare(actual, expected) {
    const got = actual as Executed;
    const want = isRecord(expected) ? expected : {};
    assert.ok("result" in want, "an execute case needs expect.result (null when no Resources are returned)");
    assert.ok(matches(got.resources, want.result), `result: expected ${JSON.stringify(want.result)}\n   got ${show(got.resources)}`);
    compareMeta(got.meta, want.meta);
  },
};

export const executeOps: Record<string, OperationHandler> = { execute: executeOp };
