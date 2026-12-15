// Harness checks (design 10.4, D91): properties of a provider that vectors cannot express, run once per provider
// after the vector cases. Each builds its requests through the engine's own types on a scratch Collection with the
// `_id` key, through the testing harness, and throws `ConformanceMismatch` when the provider breaks the property.
import { ID_KEY, idOf } from "@crud-api/core";
import type { Prepared, PrepareCtx, PrimitiveRequest, Provider, Resource, TestHarness, Warning } from "@crud-api/core";
import { createCodec, isTypedValue } from "@ecson/core";
import type { Codec } from "@ecson/core";
import { check, ConformanceMismatch, show } from "./compare.ts";
import { hostEquals } from "./describe.ts";
import { seedAssigned } from "./assigned.ts";
import type { ProviderConfig } from "./engine.ts";

/** One harness check: the configuration of its provider (as a case's `options.provider`) and what it runs. */
export interface HarnessCheck {
  /** Reported as `check: <name>`. */
  readonly name: string;
  readonly rules: readonly string[];
  /** Passed to `createProvider`; its members are requirements, as for a case (D90). */
  readonly config: ProviderConfig;
  /**
   * D244: every Resource the check seeds or writes in its scratch Collection, in the host value description language.
   * The kit puts them in the input of the check's case (`{ collection, resources }`), so that a factory provisioning
   * typed storage (`caseResources`) sees them; the check seeds its Collection itself.
   */
  readonly resources?: readonly unknown[];
  /**
   * Resolves when the provider has the property; throws `ConformanceMismatch` when it does not. With `assignedIds`
   * (D299) the check seeds without IDs and uses the ones the provider assigned.
   */
  run(provider: Provider, options?: CheckOptions): Promise<void>;
}

/** What the kit passes a check: `assignedIds` as in `ProviderConformanceOptions` (D299). */
export interface CheckOptions {
  readonly assignedIds?: boolean;
}

/** The Collection the checks seed and inspect. */
export const SCRATCH = "scratch";

/** The Server's codec as the core passes it (design 6.4): the default codec of `@ecson/core`. */
const DEFAULT_CODEC: Codec = createCodec();

function harnessOf(provider: Provider, check: string): TestHarness {
  const testing = provider.testing;
  if (testing === undefined || typeof testing.seed !== "function" || typeof testing.snapshot !== "function") {
    throw new ConformanceMismatch(`${check} needs testing.seed and testing.snapshot: the provider ${provider.name} has ${testing === undefined ? "no testing harness" : "an incomplete one"}`);
  }
  return testing;
}

const isPlain = (v: object): boolean => {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/**
 * A Prepared form, comparable with `hostEquals` (D91): functions become a marker (a closure is rebuilt on every call,
 * so its identity says nothing), values the ECSON core type set writes (dates, sets, bytes, ...) stay as they are, and
 * other class instances become their constructor name plus their own enumerable members. Cycles become a marker.
 */
function comparable(value: unknown, seen = new Set<object>()): unknown {
  if (typeof value === "function") return "[function]";
  if (typeof value !== "object" || value === null) return value;
  if (seen.has(value)) return "[cycle]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => comparable(v, seen));
    if (!isPlain(value)) {
      try {
        if (isTypedValue(DEFAULT_CODEC.encode(value))) return value;
      } catch {
        // not an ECSON value: compared by its members below
      }
    }
    const out: Record<string, unknown> = isPlain(value) ? {} : { "[class]": (value as { constructor?: { name?: string } }).constructor?.name ?? "?" };
    for (const key of Object.keys(value)) {
      Object.defineProperty(out, key, { value: comparable((value as Record<string, unknown>)[key], seen), enumerable: true, writable: true, configurable: true });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

type PrepareOutcome = { threw: false; prepared: unknown; warnings: Warning[] } | { threw: true; error: string; warnings: Warning[] };

function prepareOnce(provider: Provider, request: PrimitiveRequest): PrepareOutcome {
  const warnings: Warning[] = [];
  const ctx: PrepareCtx = { warn: (w) => void warnings.push(w), codec: DEFAULT_CODEC };
  try {
    const prepared: unknown = provider.prepare(request, ctx);
    if (typeof (prepared as { then?: unknown } | null)?.then === "function") {
      (prepared as Promise<unknown>).then(undefined, () => {}); // never left unhandled
      throw new ConformanceMismatch(`prepare of ${request.kind} returned a Promise: it must be synchronous (design 6.1)`);
    }
    return { threw: false, prepared: comparable(prepared as Prepared), warnings };
  } catch (error) {
    if (error instanceof ConformanceMismatch) throw error;
    const code = (error as { code?: unknown } | null)?.code;
    return { threw: true, error: `${typeof code === "string" ? `${code}: ` : ""}${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`, warnings };
  }
}

/**
 * `prepare` purity (design 6.1, 10.4): for each primitive kind (find, findByIds, insert, replace, remove), preparing the
 * same request twice on a seeded scratch Collection gives equal results (`hostEquals` after `comparable`; a throw must
 * be the same throw), the same Warnings, a value rather than a Promise, and no change seen through `testing.snapshot`.
 * The core relies on it to collect every failure and Warning before writing (WRITE_ATOMIC_STRICT, META_WARN_PREFERENCE).
 */
export async function checkPreparePurity(provider: Provider, options: CheckOptions = {}): Promise<void> {
  const testing = harnessOf(provider, "prepare purity");
  const seeded: Resource[] = [{ _id: "a", n: 1 }, { _id: "b", n: 2 }];
  let id = (vector: string): string => vector;
  if (options.assignedIds === true) {
    // D299: the provider assigns every ID; the inserted Resource goes without one.
    const map = await seedAssigned(testing, SCRATCH, seeded, { key: ID_KEY }, seeded);
    id = (vector) => map.to.get(vector) as string;
  } else await testing.seed(SCRATCH, seeded, { key: ID_KEY });
  const base = { collection: SCRATCH, key: ID_KEY } as const;
  const inserted: Resource = { n: 3, at: new Date(0) };
  const requests: PrimitiveRequest[] = [
    { kind: "find", ...base, filter: null, sort: [{ path: ["_id"], direction: "asc" }], projection: null, page: { kind: "offset", offset: 0, limit: null }, count: false },
    { kind: "findByIds", ...base, ids: [id("a")], projection: null },
    { kind: "insert", ...base, resources: [options.assignedIds === true ? inserted : { _id: "c", ...inserted }] },
    { kind: "replace", ...base, id: id("a"), resource: { _id: id("a"), n: 10 } },
    { kind: "remove", ...base, ids: [id("b")] },
  ];
  for (const request of requests) {
    const before = await testing.snapshot(SCRATCH);
    const first = prepareOnce(provider, request);
    const second = prepareOnce(provider, request);
    const after = await testing.snapshot(SCRATCH);
    check(hostEquals(before, after), `prepare of ${request.kind} changed the Collection ${SCRATCH}: before ${show(before)}\n   after ${show(after)}`);
    const same = first.threw ? second.threw && first.error === second.error : !second.threw && hostEquals(first.prepared, second.prepared);
    check(same, `prepare of ${request.kind} gave different results on two calls: ${show(first.threw ? first.error : first.prepared)}\n   then ${show(second.threw ? second.error : second.prepared)}`);
    check(hostEquals(first.warnings, second.warnings), `prepare of ${request.kind} reported different Warnings on two calls: ${show(first.warnings)}\n   then ${show(second.warnings)}`);
  }
}

/**
 * Insert order (D74 a, D91): with provider-generated IDs (`ids.generator: "provider"`), one `insert` of three
 * Resources returns them in the order of the request, each with its ID, as `PrimitiveResult` states. Without the
 * order the core can only report ORDER_NOT_PRESERVED after writing (RES_DETERMINISTIC_WRITES), too late for a strict
 * create on an atomic Collection without transactions.
 */
export async function checkInsertOrder(provider: Provider): Promise<void> {
  const testing = harnessOf(provider, "insert order");
  await testing.seed(SCRATCH, [], { key: ID_KEY });
  const resources: Resource[] = [{ n: 1 }, { n: 2 }, { n: 3 }];
  const ctx = { warn: () => {}, codec: DEFAULT_CODEC };
  const result = await provider.execute(provider.prepare({ kind: "insert", collection: SCRATCH, key: ID_KEY, resources }, ctx), ctx);
  check(result.kind === "insert", `insert returned a result of kind ${String(result.kind)}`);
  const order = result.resources.map((r) => r.n);
  check(
    hostEquals(order, [1, 2, 3]),
    `insert returned the Resources in another order than the request: n ${JSON.stringify(order)}, expected [1,2,3]. ` +
      "PrimitiveResult requires the request order: otherwise a strict create on an atomic Collection without transactions is written and then fails with ORDER_NOT_PRESERVED (D74 a)",
  );
  const ids = result.resources.map((r) => idOf(r, ID_KEY, { codec: DEFAULT_CODEC }));
  check(ids.every((id) => id !== undefined) && new Set(ids).size === ids.length, `insert must return the Resources with the IDs the provider generated, distinct: got ${show(result.resources)}`);
}

/** The checks the kit runs, in order (D91). */
export const harnessChecks: readonly HarnessCheck[] = Object.freeze([
  Object.freeze({
    name: "prepare purity",
    rules: Object.freeze(["WRITE_ATOMIC_STRICT", "META_WARN_PREFERENCE"]),
    config: Object.freeze({}),
    // The seeded `a` and `b`, the inserted `c` (with a date) and the replacement of `a`.
    resources: Object.freeze([
      { type: "object", value: { _id: "a", n: 1 } },
      { type: "object", value: { _id: "b", n: 2 } },
      { type: "object", value: { _id: "c", n: 3, at: { type: "date", value: "1970-01-01T00:00:00.000Z" } } },
      { type: "object", value: { _id: "a", n: 10 } },
    ]),
    run: checkPreparePurity,
  }),
  Object.freeze({
    name: "insert order",
    rules: Object.freeze(["RES_DETERMINISTIC_WRITES"]),
    config: Object.freeze({ generator: "provider" }),
    // Inserted without IDs: the provider generates them.
    resources: Object.freeze([{ type: "object", value: { n: 1 } }, { type: "object", value: { n: 2 } }, { type: "object", value: { n: 3 } }]),
    run: checkInsertOrder,
  }),
]);
