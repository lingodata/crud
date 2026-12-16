// Engine cases (op `execute`, conformance README sections 3, 4, 6 and 7), against any provider with a testing
// harness: the case's `fixtures` are seeded with the Collection info of `options.provider.collections`, the server is
// built from `options.server`, `options.clock` and `options.ids`, and the result, meta and `state` are compared.
// Moved from the repository runner; the translation of `options.provider` into a provider stays with whoever creates
// the provider (the repository runner for `@crud-api/memory`, D88).
import { asyncOperations, manualRunner, type AsyncOptions, type AsyncRunner } from "@crud-api/async";
import { createCrudServer, CrudError, idOf } from "@crud-api/core";
import type { CollectionInfo, CrudServer, CrudServerOptions, Extension, KeySpec, OperationRequest, OperationResult, OperationState, Path, PrimitiveRequest, Provider, Resource, TestHarness } from "@crud-api/core";
import { metadata } from "@crud-api/metadata";
import { relationships, type RelationshipsOptions } from "@crud-api/relationships";
import { schema, type SchemaOptions } from "@crud-api/schema";
import { views, type ViewsOptions } from "@crud-api/views";
import { createCodec } from "@ecson/core";
import type { Codec, JsonValue } from "@ecson/core";
import { parsePath } from "@unquery/core";
import { assignedIdsBlocker, CaseSkipped, isSystemSlug, mergedMap, restoreResource, restoreResult, seedAssigned, swapInput, type AssignedIds, type IdMap } from "./assigned.ts";
import { check, compareError, compareMeta, ConformanceMismatch, show, warningsMatch } from "./compare.ts";
import { fromDescription, matches } from "./describe.ts";
import type { DescriptionOptions } from "./describe.ts";
import type { VectorCase, VectorFile } from "./vectors.ts";

/** A case's `options.provider`, as JSON (conformance README, section 6). */
export type ProviderConfig = Readonly<Record<string, unknown>>;

/** Options of `prepareEngineCase` and `runEngineCase`. */
export interface EngineCaseOptions {
  /** Extensions enabled in the server of every case. */
  readonly extensions?: readonly Extension[];
  /**
   * The system storage (design 6.10) of a case with `options.server.system: "separate"` (D140): a provider other than the
   * one under test, created for the case from the same `options.provider` (`createProvider` in the kit, another memory
   * provider in the repository runner). Required by such a case, ignored by any other.
   */
  readonly system?: Provider;
  /**
   * D248: the provider reads every column of a table, a missing value as `null` (as `@crud-api/postgres`, D231), so a
   * top-level member that is `null` in an actual Resource and absent from the expected one is taken as absent when
   * comparing `result` and `state`. Test tooling only, never a capability: the factory's caller sets it for such a
   * provider. Members inside a Field, and a `null` the case expects, are compared as always.
   */
  readonly absentReadsAsNull?: boolean;
  /**
   * D299: every Resource ID of the provider's Data Collections is its own (`clientIds: false` with the generator
   * `"provider"`, as Notion's, D284). The fixtures of a Data Collection are seeded one at a time without their `_id`, in
   * the order of the vectors' IDs, and each ID the provider assigns stands for the vector's: swapped into the request,
   * swapped back in the result and the state. A case whose outcome depends on an ID's value, or that writes an ID of its
   * own, throws `CaseSkipped` (the kit reports it skipped). Test tooling only, never a capability.
   */
  readonly assignedIds?: boolean;
  /** With `assignedIds`: called once the fixtures are seeded, with the IDs the provider assigned (the kit points `failWrites` at them). */
  readonly onAssigned?: (ids: AssignedIds) => void;
}

/** A provider seeded with a case's `fixtures` and the server built for the case, ready to run its request. */
export interface PreparedEngineCase {
  readonly server: CrudServer;
  readonly provider: Provider;
  /** The separate system storage of the case (`options.server.system: "separate"`), when it has one. */
  readonly system?: Provider;
  /**
   * The manual runner of the case (D170, D176): the `async` extension the kit builds runs accepted operations only when
   * a `settle` step (or the caller) settles it. One per case, whether or not the case enables `async`.
   */
  readonly runner: { readonly size: number; settle(): Promise<void> };
  /** The clock the Server reads (`options.clock`), mutable through `setClock` (the `clock` step of a sequence, D176). */
  readonly clock: () => number;
  /** Sets the case clock to an ISO 8601 instant or epoch milliseconds; later reads of `clock` give it. */
  setClock(value: string | number): void;
  /** How the case's descriptions are read and compared: the Server codec of the case (`options.server.codec`, D88, D111). */
  readonly descriptionOptions: DescriptionOptions;
  /** The originals of the INTERNAL errors the server reported through `onError` (design 6.9), for failure messages. */
  readonly internalErrors: readonly unknown[];
  /** `EngineCaseOptions.absentReadsAsNull` (D248): how `result` and `state` Resources are compared. */
  readonly absentReadsAsNull: boolean;
  /** `EngineCaseOptions.assignedIds` (D299): the IDs the provider assigned to the fixtures, by Collection; undefined without the option. */
  readonly assignedIds?: AssignedIds;
  /**
   * `expect.state` / `error.state`: each listed Collection must hold exactly the described Resources (any order unless
   * `ordered`); `null` means the Collection does not exist. Read through `provider.testing.snapshot`; `where` names
   * the member in failure messages (default `"expect.state"`). Throws `ConformanceMismatch`.
   */
  compareState(expectedState: unknown, ordered: boolean, where?: string): Promise<void>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * `key` of an operation input or of `options.provider.collections`: `"_id"` (or missing) is the `_id` key, a list of
 * field path texts (UnQuery PATH_DOT_NOTATION, such as `"store"` or `"_id.store"`) is a composite key, in key order.
 */
export function keySpecOf(key: unknown): KeySpec {
  if (key === undefined || key === "_id") return { kind: "id" };
  if (!Array.isArray(key) || key.length === 0 || !key.every((p) => typeof p === "string")) {
    throw new Error('key must be "_id" or a non-empty list of field path texts');
  }
  return { kind: "composite", paths: key.map((text: string): Path => parsePath(text).map(String)) };
}

/** A write primitive request, as a provider's `failWrites` option receives it. */
export type FailedWriteRequest = Extract<PrimitiveRequest, { kind: "insert" | "replace" | "remove" }>;

/** The function form of `options.provider.failWrites`: the error a write of `resource` fails with, if any (WRITE_PARTIAL). */
export type FailWrites = (request: FailedWriteRequest, resource: Resource) => CrudError | undefined;

/**
 * `options.provider.failWrites`, declarative (conformance README, section 6): a list of `{ id, code, rule?, data?, on? }`.
 * A write of the Resource whose ID text is `id` (in a primitive of kind `on`, any kind when omitted) fails with
 * `CrudError(code, { rule, data })` (`data` such as `{ "retryAfter": 30 }`, a Data source unavailable for a known time:
 * HTTP_ERROR_STATUS, D96). Undefined when `value` is; throws an `Error` when it is malformed (a bug of the case).
 */
export function failWritesOf(value: unknown): FailWrites | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error("options.provider.failWrites must be a list of { id, code, rule?, data?, on? }");
  const entries = value.map((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.code !== "string" || (entry.data !== undefined && !isRecord(entry.data))) {
      throw new Error("options.provider.failWrites entries are { id, code, rule?, data?, on? }");
    }
    return entry as { id: string; code: string; rule?: string; data?: Record<string, unknown>; on?: FailedWriteRequest["kind"] };
  });
  // Each entry's `id` is read at every write, not copied: with `assignedIds` the kit points it at the ID the provider
  // assigned once the fixtures are seeded (D299).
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

/** `options.provider` of a case (`{}` when omitted); throws when it is not an object (a bug of the case). */
export function providerConfigOf(testCase: Pick<VectorCase, "options">): ProviderConfig {
  const value = testCase.options?.provider;
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error("options.provider must be an object");
  return value;
}

/**
 * `options.provider.collections`: `{ "<slug>": { key?, atomic?, idKinds? } }`, as the Collection info passed to
 * `testing.seed` (`key` written like the `key` of the pure operations).
 */
function collectionInfos(config: ProviderConfig): Map<string, Partial<Omit<CollectionInfo, "slug">>> {
  const collections = config.collections;
  const infos = new Map<string, Partial<Omit<CollectionInfo, "slug">>>();
  if (collections === undefined) return infos;
  if (!isRecord(collections)) throw new Error("options.provider.collections must be an object");
  for (const [slug, c] of Object.entries(collections)) {
    const entry = isRecord(c) ? c : {};
    const info: { key: KeySpec; atomic?: boolean; idKinds?: CollectionInfo["idKinds"] } = { key: keySpecOf(entry.key) };
    if (entry.atomic !== undefined) info.atomic = entry.atomic as boolean;
    if (entry.idKinds !== undefined) info.idKinds = entry.idKinds as CollectionInfo["idKinds"];
    infos.set(slug, info);
  }
  return infos;
}

/**
 * `options.server.codec` (D82, D111): `"references"` or `"core"`. Since `@ecson/core` 0.2.0 the References and Error
 * type sets are in the default codec, so `"references"` is the default codec (the name stays, so that a vector still
 * says it needs `$rel`), and `"core"` leaves both sets out, so `$rel` and `$error` are unknown tags. Without a name,
 * the default codec. Exported for `caseResources` (D244), not by the package.
 */
export function namedCodec(name: unknown): Codec {
  if (name === undefined || name === "references") return createCodec();
  if (name === "core") return createCodec({ typeSets: { references: false, error: false } });
  throw new Error(`options.server.codec must be "references" or "core", got ${JSON.stringify(name)}`);
}

/**
 * `options.server.extensions` (D124, D133): the extensions a case enables, by name, built by the kit with the case's
 * options, if any. Only the extensions of the specifications the vectors cover are known; an unknown name is a bug of
 * the case.
 */
const EXTENSION_FACTORIES: Readonly<Record<string, (options: Record<string, unknown> | undefined, context: FactoryContext) => Extension>> = Object.freeze({
  async: asyncExtension,
  metadata: () => metadata(),
  relationships: (options?: Record<string, unknown>) => relationships(options as RelationshipsOptions | undefined),
  schema: (options?: Record<string, unknown>) => schema(options as SchemaOptions | undefined),
  views: (options?: Record<string, unknown>) => views(options as ViewsOptions | undefined),
});

/** What a factory gets from the case besides its options: the case's manual runner (D176). */
interface FactoryContext {
  readonly runner: AsyncRunner;
}

/** The options of `{ "extension": "async", "options": {...} }` (D176), as JSON. */
const ASYNC_OPTION_NAMES: ReadonlySet<string> = new Set(["operations", "only", "retention", "pollInterval", "operationIds", "owner", "maxRunning", "maxRunningPerOwner"]);

/**
 * D176: `async` with the case's manual runner. `operationIds` (UUIDs handed out in order; running out is a bug of the
 * case) becomes `generateId`; `owner: true` becomes the principal when it is a string (D169); the other options pass as
 * they are, so `asyncOperations` validates them (a `TypeError` is a bug of the case).
 */
function asyncExtension(options: Record<string, unknown> | undefined, context: FactoryContext): Extension {
  const { operationIds, owner, ...rest } = options ?? {};
  for (const name of Object.keys(options ?? {})) {
    if (!ASYNC_OPTION_NAMES.has(name)) throw new Error(`options.server.extensions: async has no option ${JSON.stringify(name)} (one of ${[...ASYNC_OPTION_NAMES].join(", ")})`);
  }
  const asyncOptions: { -readonly [K in keyof AsyncOptions]: AsyncOptions[K] } = { ...(rest as AsyncOptions), runner: context.runner };
  if (operationIds !== undefined) {
    if (!Array.isArray(operationIds) || !operationIds.every((id) => typeof id === "string")) throw new Error("options.server.extensions: async operationIds must be a list of UUIDs");
    const queue = [...(operationIds as string[])];
    asyncOptions.generateId = () => {
      const next = queue.shift();
      if (next === undefined) throw new Error("async operationIds: the case accepts more operations than it lists IDs");
      return next;
    };
  }
  if (owner !== undefined && owner !== true) throw new Error("options.server.extensions: async owner must be true");
  if (owner === true) asyncOptions.owner = (principal) => (typeof principal === "string" ? principal : undefined);
  return asyncOperations(asyncOptions);
}

/** An extension a case asks the kit to build with options (D133): `{ "extension": "relationships", "options": {...} }`. */
export interface ExtensionUse {
  readonly extension: string;
  readonly options?: Record<string, unknown>;
}

const isUse = (item: unknown): item is ExtensionUse => isRecord(item) && Object.hasOwn(item, "extension");

/**
 * The extensions a case enables (D124, D133): a name is built by the kit (an unknown name is a bug of the case); an
 * object with `extension` is built by the kit with its `options`; any other object is a declaration without hooks
 * (`{ name, spec, versions }`), passed to the server as it is, so that a case can declare a specification the Server
 * implements without running its behaviour.
 */
export function caseExtensionList(testCase: Pick<VectorCase, "options">): (string | ExtensionUse | Extension)[] {
  const server = testCase.options?.server;
  const items = isRecord(server) ? server.extensions : undefined;
  if (items === undefined) return [];
  if (!Array.isArray(items) || !items.every((n) => typeof n === "string" || isRecord(n))) {
    throw new Error("options.server.extensions must be a list of extension names or declarations");
  }
  for (const item of items) {
    const name = typeof item === "string" ? item : isUse(item) ? item.extension : undefined;
    if (name !== undefined && (typeof name !== "string" || !Object.hasOwn(EXTENSION_FACTORIES, name))) {
      throw new Error(`options.server.extensions: unknown extension ${JSON.stringify(name)}`);
    }
    if (isUse(item) && item.options !== undefined && !isRecord(item.options)) throw new Error("options.server.extensions: options must be an object");
  }
  return items as (string | ExtensionUse | Extension)[];
}

/** The name of an extension item of a case. */
export const extensionItemName = (item: string | ExtensionUse | Extension): string => (typeof item === "string" ? item : isUse(item) ? item.extension : item.name);

/**
 * The extensions of the case's server (D124, D137): the kit's own that the case does not name, then the case's, in the
 * case's order. A name the kit was given uses the kit's instance; `{ extension, options }` is always built with the
 * case's options. Then an extension that must come before another (`Extension.before`) is moved ahead of it.
 */
function caseExtensions(testCase: VectorCase, given: readonly Extension[] | undefined, context: FactoryContext): Extension[] | undefined {
  const items = caseExtensionList(testCase);
  if (items.length === 0) return given === undefined ? undefined : [...given];
  const named = new Set(items.map(extensionItemName));
  const list = (given ?? []).filter((e) => !named.has(e.name));
  type Factory = (o: Record<string, unknown> | undefined, c: FactoryContext) => Extension;
  for (const item of items) {
    // D176: `async` is always built by the kit, with the case's manual runner (an instance attaches to one Server only).
    const own = typeof item === "string" && item !== "async" ? given?.find((e) => e.name === item) : undefined;
    if (own !== undefined) list.push(own);
    else if (typeof item === "string") list.push((EXTENSION_FACTORIES[item] as Factory)(undefined, context));
    else if (isUse(item)) list.push((EXTENSION_FACTORIES[item.extension] as Factory)(item.options, context));
    else list.push(item as Extension);
  }
  for (let i = 0; i < list.length; i++) {
    const extension = list[i] as Extension;
    const first = list.findIndex((e) => (extension.before ?? []).includes(e.name));
    if (first !== -1 && first < i) {
      list.splice(i, 1);
      list.splice(first, 0, extension);
    }
  }
  return list;
}

/**
 * `options.server.system` (D140): `"separate"` runs the case with a system storage that is not the provider under test;
 * absent, the Server picks its default (the provider itself when it accepts system Collections). Any other value is a bug
 * of the case.
 */
export function separateSystem(testCase: Pick<VectorCase, "options">): boolean {
  const server = testCase.options?.server;
  const value = isRecord(server) ? server.system : undefined;
  if (value === undefined) return false;
  if (value !== "separate") throw new Error(`options.server.system must be "separate", got ${JSON.stringify(value)}`);
  return true;
}

/**
 * A Collection whose name starts with `@` (`@schema`) or has a segment starting with `@` (`orders/@views`, D165) is a
 * system Collection (design 6.10): with a separate system, it lives there.
 */

/** The instant used when a case gives no `options.clock`: 2025-12-01T00:00:00Z (D84). */
const DEFAULT_CLOCK = 1_764_547_200_000;

/** `options.clock` (or a `clock` step, D176): an ISO 8601 instant or epoch milliseconds. */
function instantOf(value: unknown, where = "options.clock"): number {
  const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) throw new Error(`${where} must be an ISO 8601 instant or epoch milliseconds`);
  return ms;
}

/** A deterministic random source (bytes 1, 2, 3, ... across calls), so that generated UUIDv7 values are reproducible (D84). */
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

/** The request of the case: Resources in the description language, everything else plain JSON (patches included). */
function requestOf(input: unknown, options: DescriptionOptions): OperationRequest {
  if (!isRecord(input)) throw new Error("execute: input must be an object");
  const i = structuredClone(input);
  const request: Record<string, unknown> = { ...i };
  if (i.resources !== undefined) request.resources = fromDescription(i.resources, options);
  if (i.resource !== undefined) request.resource = fromDescription(i.resource, options);
  // `viewParams` takes the ECSON form (README, section 7): a `{ "$date": ... }` reaches the engine as the Date, as an MCP call's does.
  if (isRecord(i.viewParams)) request.viewParams = (options.codec ?? createCodec()).decode(i.viewParams as JsonValue);
  return request as unknown as OperationRequest;
}

/** The top-level members an object description lists (`{ "type": "object", ... }`), or undefined for any other description. */
function describedMembers(d: unknown): Set<string> | undefined {
  if (!isRecord(d) || d.type !== "object") return undefined;
  if (Array.isArray(d.entries)) return new Set(d.entries.flatMap((entry) => (Array.isArray(entry) && typeof entry[0] === "string" ? [entry[0]] : [])));
  return isRecord(d.value) ? new Set(Object.keys(d.value)) : undefined;
}

/**
 * Whether an actual Resource matches a described one (`matches`); with `absentReadsAsNull` (D248), also when it does
 * once its top-level `null` members the description does not list are left out.
 */
function resourceMatches(actual: unknown, d: unknown, options: DescriptionOptions, absentReadsAsNull: boolean): boolean {
  if (matches(actual, d, options)) return true;
  if (!absentReadsAsNull || !isRecord(actual)) return false;
  const members = describedMembers(d);
  if (members === undefined) return false;
  const kept: Record<string, unknown> = {};
  for (const name of Object.keys(actual)) {
    if (actual[name] !== null || members.has(name)) Object.defineProperty(kept, name, { value: actual[name], enumerable: true, writable: true, configurable: true });
  }
  return matches(kept, d, options);
}

/** `expect.result` (a list of described Resources, one described Resource, or `null`), as `resourceMatches` per Resource. */
function resultMatches(actual: unknown, want: unknown, options: DescriptionOptions, absentReadsAsNull: boolean): boolean {
  if (!absentReadsAsNull) return matches(actual, want, options);
  if (Array.isArray(actual) && Array.isArray(want)) return actual.length === want.length && want.every((d, i) => resourceMatches(actual[i], d, options, true));
  return resourceMatches(actual, want, options, true);
}

/** Whether the actual Resources match the described ones, in order or as a multiset (`resourceMatches` per Resource). */
function resourcesMatch(actual: readonly unknown[], expected: readonly unknown[], ordered: boolean, options: DescriptionOptions, absentReadsAsNull: boolean): boolean {
  const matches = (a: unknown, d: unknown, o: DescriptionOptions): boolean => resourceMatches(a, d, o, absentReadsAsNull);
  if (actual.length !== expected.length) return false;
  if (ordered) return expected.every((d, i) => matches(actual[i], d, options));
  const used = new Array<boolean>(actual.length).fill(false);
  const assign = (i: number): boolean => {
    if (i === expected.length) return true;
    for (let j = 0; j < actual.length; j++) {
      if (used[j] || !matches(actual[j], expected[i], options)) continue;
      used[j] = true;
      if (assign(i + 1)) return true;
      used[j] = false;
    }
    return false;
  };
  return assign(0);
}

function harnessOf(provider: Provider): TestHarness {
  if (provider.testing === undefined) throw new Error(`provider ${provider.name} has no testing harness (seed and snapshot)`);
  return provider.testing;
}

/**
 * Prepares an engine-like case (`execute`, and the Protocol vector ops that drive a server through an adapter):
 * seeds `fixtures` into `provider` through `testing.seed`, with the Collection info of `options.provider.collections`
 * (a Collection listed there without fixtures is seeded empty, so it exists as with `createMemoryProvider`), decoded
 * with the case's Server codec (`options.server.codec`, D88, D111); then builds the server from `options.server` (codec by
 * name, extensions by name: D124), `options.clock`, `options.ids`, a deterministic random source and `options.extensions`. `provider` must be
 * fresh: created for this case from `options.provider`. With `options.server.system: "separate"` the system storage is
 * `options.system` (also fresh): the fixtures of the Collections named `@...` or `<slug>/@...` are seeded into it and `state` reads them
 * from it (D140).
 */
export async function prepareEngineCase(testCase: VectorCase, file: VectorFile, provider: Provider, options: EngineCaseOptions = {}): Promise<PreparedEngineCase> {
  const opts = testCase.options ?? {};
  const testing = harnessOf(provider);
  const { codec: codecName, extensions: _names, system: _system, ...serverRest } = isRecord(opts.server) ? opts.server : ({} as Record<string, unknown>);
  const system = separateSystem(testCase) ? options.system : undefined;
  if (separateSystem(testCase) && system === undefined) throw new Error('options.server.system is "separate": the caller must give the system storage (options.system)');
  const systemTesting = system === undefined ? undefined : harnessOf(system);
  // With a separate system storage, the Collections whose name starts with `@` are held by it (SCHEMA_COLLECTION).
  const harnessFor = (slug: string): TestHarness => (systemTesting !== undefined && isSystemSlug(slug) ? systemTesting : testing);
  const runner = manualRunner();
  const extensions = caseExtensions(testCase, options.extensions, { runner });
  const codec = namedCodec(codecName);
  const descriptionOptions: DescriptionOptions = { codec };
  const absentReadsAsNull = options.absentReadsAsNull === true;

  const infos = collectionInfos(providerConfigOf(testCase));
  const fixtures = testCase.fixtures ?? {};
  const assignedIds = new Map<string, IdMap>();
  if (options.assignedIds === true) {
    const blocker = assignedIdsBlocker(testCase as Parameters<typeof assignedIdsBlocker>[0]);
    if (blocker !== undefined) throw new CaseSkipped(blocker);
  }
  for (const slug of new Set([...infos.keys(), ...Object.keys(fixtures)])) {
    const resources = (fixtures[slug] ?? []).map((r) => fromDescription(r, descriptionOptions) as Resource);
    const info = infos.get(slug);
    if (options.assignedIds === true && !isSystemSlug(slug)) {
      assignedIds.set(slug, await seedAssigned(harnessFor(slug), slug, resources, info, fixtures[slug] ?? []));
      continue;
    }
    if (info === undefined) await harnessFor(slug).seed(slug, resources);
    else await harnessFor(slug).seed(slug, resources, info);
  }
  if (options.assignedIds === true) options.onAssigned?.(assignedIds);
  const merged = mergedMap(assignedIds);
  // The IDs of `slug` back to the vectors', and those of the other Collections where they do not clash (a result can
  // hold Resources of another Collection: an expansion, a Warning naming one).
  const mapFor = (slug: string | undefined): IdMap => {
    const own = slug === undefined ? undefined : assignedIds.get(slug);
    return own === undefined ? merged : { to: own.to, from: new Map([...merged.from, ...own.from]) };
  };

  // D176: one mutable instant per case; the Server and its extensions read it at every call.
  let now = opts.clock === undefined ? DEFAULT_CLOCK : instantOf(opts.clock);
  const clock = (): number => now;
  const setClock = (value: string | number): void => {
    now = instantOf(value, "clock");
  };

  const internalErrors: unknown[] = [];
  const serverOptions: CrudServerOptions = {
    ...(serverRest as Partial<CrudServerOptions>),
    codec,
    ...(extensions === undefined ? {} : { extensions }),
    provider,
    ...(system === undefined ? {} : { system }),
    clock,
    random: counterRandom(),
    onError: (error) => internalErrors.push(error),
  };
  const generateId = idSource(opts.ids);
  if (generateId !== undefined) serverOptions.generateId = generateId;
  const server = createCrudServer(serverOptions);

  const compareState = async (expected: unknown, ordered: boolean, where = "expect.state"): Promise<void> => {
    if (expected === undefined) return;
    if (!isRecord(expected)) throw new Error(`${where} must be an object of Collections`);
    for (const [slug, want] of Object.entries(expected)) {
      const read = await harnessFor(slug).snapshot(slug);
      const got = read === undefined || assignedIds.size === 0 ? read : read.map((r) => restoreResource(r, mapFor(slug)));
      if (want === null) {
        check(got === undefined, `${where}.${slug}: expected no Collection, got ${show(got, descriptionOptions)}`);
        continue;
      }
      check(Array.isArray(want), `${where}.${slug} must be a list of Resources or null`);
      check(got !== undefined, `${where}.${slug}: the Collection does not exist`);
      check(resourcesMatch(got, want, ordered, descriptionOptions, absentReadsAsNull), `${where}.${slug}: expected ${JSON.stringify(want)}${ordered ? " (ordered)" : ""}\n   got ${show(got, descriptionOptions)}`);
    }
  };

  return { server, provider, ...(system === undefined ? {} : { system }), runner, clock, setClock, descriptionOptions, internalErrors, absentReadsAsNull, ...(options.assignedIds === true ? { assignedIds } : {}), compareState };
}

/**
 * Runs an engine case (`execute`): input an `OperationRequest` as JSON (`resources` and `resource` in the description
 * language; `viewParams` in ECSON form; `patch`, `query`, `params` and `meta` plain JSON); expect `{ result, meta, state?, ordered? }` or `error`
 * (`{ rule, code, target?, data?, state?, meta?, ordered? }`). Resolves when the case passes; throws
 * `ConformanceMismatch` when it does not (a thrown exception, rather than a result, is a failure whatever the case
 * expects), or an `Error` when the case itself is invalid.
 */
export async function runEngineCase(testCase: VectorCase, file: VectorFile, provider: Provider, options: EngineCaseOptions = {}): Promise<void> {
  const prepared = await prepareEngineCase(testCase, file, provider, options);
  const result = await executeRequest(prepared, testCase.input);
  await compareExecution(result, testCase, prepared);
}

/** Runs the request of an `execute` case or step (`input`, as JSON) on the prepared server; a throw is a mismatch. */
export async function executeRequest(prepared: PreparedEngineCase, input: unknown): Promise<OperationResult> {
  const assigned = prepared.assignedIds;
  const request = requestOf(assigned === undefined ? input : swapInput(input, assigned), prepared.descriptionOptions);
  try {
    const result = await prepared.server.execute(request);
    if (assigned === undefined || assigned.size === 0) return result;
    const slug = isRecord(input) && typeof input.collection === "string" ? input.collection : undefined;
    const own = slug === undefined ? undefined : assigned.get(slug);
    const merged = mergedMap(assigned);
    return restoreResult(result, own === undefined ? merged : { to: own.to, from: new Map([...merged.from, ...own.from]) });
  } catch (error) {
    // `execute` reports failures as results; a throw is an engine bug.
    throw new ConformanceMismatch(`execute threw instead of returning a result: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  }
}

/** ASYNC_OPERATION_ID: a UUIDv7 (version 7, variant 10) in `uuid-hex`, lowercase; repeated here so the kit checks what it does not implement. */
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A Unix ms instant as ISO text, for comparing with a vector's ISO instant; anything else as JSON. */
const isoOf = (value: unknown): unknown => (typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : value);

/**
 * `expect.accepted` of an `execute` case or step (D176): the operation was accepted to run asynchronously; its pending
 * state has `status` (`"pending"`), `expiresAt` (ISO) and, when the case fixes it, `id` (exact). The Operation ID is a
 * UUIDv7 in `uuid-hex` whatever the case lists (ASYNC_OPERATION_ID).
 */
function compareAccepted(state: OperationState, expected: unknown): void {
  if (!isRecord(expected)) throw new Error("expect.accepted must be an object { status, expiresAt?, id? }");
  check(OPERATION_ID.test(state.id), `accepted: the Operation ID ${JSON.stringify(state.id)} is not a UUIDv7 in uuid-hex (ASYNC_OPERATION_ID)`);
  for (const key of Object.keys(expected)) {
    if (!["status", "expiresAt", "id"].includes(key)) throw new Error(`expect.accepted.${key}: only status, expiresAt and id are compared`);
  }
  check(state.status === expected.status, `accepted.status: expected ${JSON.stringify(expected.status)}, got ${JSON.stringify(state.status)}`);
  if (expected.expiresAt !== undefined) check(isoOf(state.expiresAt) === expected.expiresAt, `accepted.expiresAt: expected ${JSON.stringify(expected.expiresAt)}, got ${JSON.stringify(isoOf(state.expiresAt))}`);
  if (expected.id !== undefined) check(state.id === expected.id, `accepted.id: expected ${JSON.stringify(expected.id)}, got ${JSON.stringify(state.id)}`);
}

/**
 * Compares the result of an `execute` case or step with its `expect` (`{ result, meta, state?, ordered? }`, or
 * `{ accepted, meta, state? }` for an operation accepted to run asynchronously, D176) or `error` (`{ rule, code,
 * target?, data?, state?, meta?, ordered? }`). Throws `ConformanceMismatch` when it does not match.
 */
export async function compareExecution(result: OperationResult, expectation: Pick<VectorCase, "expect" | "error">, prepared: PreparedEngineCase): Promise<void> {
  const { internalErrors, descriptionOptions } = prepared;
  if (!result.ok) {
    const failure = result.error;
    const cause = internalErrors.length > 0 ? `; original: ${internalErrors.map((e) => (e instanceof Error ? e.message : String(e))).join(" | ")}` : "";
    const expected = expectation.error as (VectorCase["error"] & { meta?: unknown; ordered?: boolean }) | undefined;
    if (expected === undefined) {
      throw new ConformanceMismatch(`expected success, got ${failure.code} (rule ${String(failure.rule)}): ${failure.message}${cause}; meta ${JSON.stringify(result.meta)}`);
    }
    try {
      await prepared.compareState(expected.state, expected.ordered === true, "error.state");
      if (expected.meta !== undefined) compareMeta(result.meta, expected.meta);
    } catch (mismatch) {
      throw new ConformanceMismatch(`${failure.code} (rule ${String(failure.rule)}) as expected, but ${mismatch instanceof Error ? mismatch.message : String(mismatch)}`);
    }
    compareError(failure, expected); // code, rule, target and data
    return;
  }
  const actual = result.accepted === undefined ? { resources: result.resources, meta: result.meta } : { accepted: result.accepted, meta: result.meta };
  check(expectation.error === undefined, `expected error ${expectation.error?.code}, got ${show(actual, descriptionOptions)}`);
  const want = isRecord(expectation.expect) ? expectation.expect : {};
  await prepared.compareState(want.state, want.ordered === true, "expect.state");
  if (result.accepted !== undefined) {
    check("accepted" in want, `expected a synchronous result, got an operation accepted to run asynchronously: ${show(actual, descriptionOptions)}`);
    compareAccepted(result.accepted, want.accepted);
  } else {
    // A preference falls back to a synchronous run when the accept fails (D167 item 4, amended): the reported original
    // (such as `operationIds` running out) tells why.
    const why = internalErrors.length > 0 ? `; reported: ${internalErrors.map((e) => (e instanceof Error ? e.message : String(e))).join(" | ")}` : "";
    check(!("accepted" in want), `expected the operation to be accepted to run asynchronously, got a synchronous result: ${show(actual, descriptionOptions)}${why}`);
    check("result" in want, "an execute case needs expect.result (null when no Resources are returned)");
    check(resultMatches(result.resources, want.result, descriptionOptions, prepared.absentReadsAsNull), `result: expected ${JSON.stringify(want.result)}\n   got ${show(result.resources, descriptionOptions)}`);
  }
  compareMeta(result.meta, want.meta);
}

/**
 * Runs a native storage case (`inspectNative`, REPR_NATIVE_STORAGE): input `{ collection, resource, path }`
 * (`resource` in the description language, `path` a list of segments); the case is prepared as an engine case
 * (`fixtures`, `options.provider`, `options.server`), the Resource is created through the server, then
 * `testing.inspectNative(collection, id, path)` is asked how the value at `path` is stored. Expect
 * `{ ecsonTag, warnings? }`: `ecsonTag` the tag (a string) or `null` for the plain JSON form (REPR_DOWNGRADE);
 * `warnings` the Warnings of the create, compared like `meta.warnings` (omitted means none). `nativeType` is free
 * text, never compared. Resolves when the case passes; throws `ConformanceMismatch` when it does not, or an `Error`
 * when the case is invalid or the provider has no `testing.inspectNative` (the kit skips such providers, D91).
 */
export async function runInspectNativeCase(testCase: VectorCase, file: VectorFile, provider: Provider, options: EngineCaseOptions = {}): Promise<void> {
  const inspect = provider.testing?.inspectNative;
  if (typeof inspect !== "function") throw new Error("testing.inspectNative missing");
  const input = testCase.input;
  if (!isRecord(input) || typeof input.collection !== "string" || input.resource === undefined) {
    throw new Error("inspectNative: input must be { collection, resource, path }");
  }
  const path = input.path;
  if (!Array.isArray(path) || !path.every((segment) => typeof segment === "string")) throw new Error("inspectNative: path must be a list of strings");
  const want = isRecord(testCase.expect) ? testCase.expect : {};
  if (!(typeof want.ecsonTag === "string" || want.ecsonTag === null)) throw new Error("inspectNative: expect.ecsonTag must be a string or null");
  if (want.warnings !== undefined && !Array.isArray(want.warnings)) throw new Error("inspectNative: expect.warnings must be a list");

  const prepared = await prepareEngineCase(testCase, file, provider, options);
  let resource = fromDescription(input.resource, prepared.descriptionOptions) as Resource;
  // D299: the Data source assigns the ID; how a value is stored does not depend on it.
  if (prepared.assignedIds !== undefined) {
    const { _id: _omit, ...rest } = resource as Resource & { _id?: unknown };
    resource = rest as Resource;
  }
  const result = await prepared.server.execute({ operation: "create", collection: input.collection, resources: [resource] } as OperationRequest);
  if (!result.ok) {
    const cause = prepared.internalErrors.length > 0 ? `; original: ${prepared.internalErrors.map((e) => (e instanceof Error ? e.message : String(e))).join(" | ")}` : "";
    throw new ConformanceMismatch(`create failed: ${result.error.code} (rule ${String(result.error.rule)}): ${result.error.message}${cause}`);
  }
  const id = result.meta.ids?.[0];
  check(id !== undefined, "create returned no Resource ID (meta.ids)");
  const native = await inspect.call(provider.testing, input.collection, id, path as string[]);
  check(
    native.ecsonTag === want.ecsonTag,
    `ecsonTag: expected ${JSON.stringify(want.ecsonTag)}, got ${JSON.stringify(native.ecsonTag)} (nativeType ${native.nativeType})`,
  );
  const reported = result.meta.warnings ?? [];
  const listed = (want.warnings as unknown[] | undefined) ?? [];
  check(warningsMatch(reported, listed), `warnings: expected ${JSON.stringify(listed)}, got ${show(reported)}`);
}
