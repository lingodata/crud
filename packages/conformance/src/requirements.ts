// What a vector case needs from a provider (D90): one requirement per member of the case's `options.provider`
// (conformance README, section 6), compared with the provider's `capabilities()` and its testing harness once the
// provider exists; and what it needs from the host (`requires`, common format section 5).
import type { Provider, ProviderCapabilities } from "@crud-api/core";
import type { ProviderConfig } from "./engine.ts";
import type { VectorCase } from "./vectors.ts";

/** The boolean members of `options.provider` and the capability each one must equal. */
const BOOLEAN_MEMBERS: Readonly<Record<string, (c: ProviderCapabilities) => boolean>> = {
  transactions: (c) => c.transactions,
  count: (c) => c.count,
  offset: (c) => c.pagination.offset,
  cursor: (c) => c.pagination.cursor,
  clientIds: (c) => c.ids.clientIds,
  implicitCollections: (c) => c.implicitCollections,
  systemCollections: (c) => c.systemCollections,
  projection: (c) => c.projection,
  lateWarnings: (c) => c.lateWarnings ?? false, // absent means false (D50)
  sortFields: (c) => c.sort.fields,
  sortNullsLowest: (c) => c.sort.nullsLowest,
};

/** The numeric members and the capability each one must equal (`undefined` when the provider declares none). */
const NUMBER_MEMBERS: Readonly<Record<string, (c: ProviderCapabilities) => number | undefined>> = {
  maxLimit: (c) => c.pagination.maxLimit,
  defaultLimit: (c) => c.pagination.defaultLimit,
};

/** The members compared as sets of strings. */
const SET_MEMBERS: Readonly<Record<string, (c: ProviderCapabilities) => readonly string[] | "all">> = {
  idKinds: (c) => c.ids.kinds,
  operators: (c) => [...c.operators],
  nativeTypes: (c) => (c.nativeTypes === "all" ? "all" : [...c.nativeTypes]),
};

/**
 * Members that only the factory can honour (a function in the JavaScript options, a declarative form the factory
 * translates, or a property of the Data source such as `integers`, D218, or `ownSchema`, S112): met when
 * `createProvider` returned a provider for the configuration (D90).
 */
const CONFIGURABLE_MEMBERS = new Set(["failWrites", "nativeQuery", "integers", "ownSchema"]);

/** The media type of the `pipeline` format of `@crud-api/memory` (D162); the kit does not depend on memory at runtime, so it is repeated. */
const PIPELINE_FORMAT = "application/vnd.crud-api.memory-pipeline+json";

/** One thing a case needs from the provider created for it. */
export type Requirement =
  /** A capability equal to `value`: the boolean members, `maxLimit`, `defaultLimit`, `generator`. */
  | { readonly kind: "equal"; readonly option: string; readonly value: boolean | number | string }
  /** The same set of strings: `idKinds`, `operators`, `nativeTypes` (`"all"` only equals `"all"`). */
  | { readonly kind: "set"; readonly option: string; readonly value: readonly string[] | "all" }
  /** At least these strings: `nativeTypesIncluding` (`"all"` declared meets any list, D124). */
  | { readonly kind: "subset"; readonly option: string; readonly value: readonly string[] }
  /** The same list, in order: `queryFormats`. */
  | { readonly kind: "list"; readonly option: string; readonly value: readonly string[] }
  /** A member of the testing harness: `seed` and `snapshot` always, `seed` for `collections`. */
  | { readonly kind: "harness"; readonly option: string; readonly member: "seed" | "snapshot" }
  /** Honoured by the factory: met when it returned a provider (`failWrites`, `nativeQuery`, `integers`, `ownSchema`). */
  | { readonly kind: "configurable"; readonly option: string }
  /** The provider has Data source schema hooks (`provider.schema`, `options.provider.schema`, D149): unmet without them. */
  | { readonly kind: "schemaHooks"; readonly option: string }
  /**
   * D270: the provider honours each of these text collations exactly (`provider.acceptsCollation`, Schema
   * SCHEMA_COLLATION_SOURCE): `collationsIncluding`, the collations a case's schemas and Search Queries name.
   */
  | { readonly kind: "collations"; readonly option: string; readonly value: readonly string[] }
  /** An enabled extension needs system storage (design 6.10): the system storage declares `systemCollections` (D153 amended). */
  | { readonly kind: "systemStorage"; readonly option: string }
  /** An enabled extension lists the Collections of the data provider: it has `listCollections` (D153 amended). */
  | { readonly kind: "listCollections"; readonly option: string }
  /**
   * The native `pipeline` format (`options.provider.pipeline`, D162, D165): the provider declares it in `queryFormats` and its
   * `nativeCombination` equals `filter` and `sort` (each true unless the member says `false`).
   */
  | { readonly kind: "pipeline"; readonly option: string; readonly filter: boolean; readonly sort: boolean }
  /** A member the kit does not know: always unmet. */
  | { readonly kind: "unknown"; readonly option: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/**
 * D153 amended, D165: what an extension a case enables needs from the providers, by extension name. `schema` keeps
 * `@schema` in the system storage (SCHEMA_COLLECTION) and lists every Collection of the data provider (SCHEMA_LIST_ALL);
 * `views` keeps `<slug>/@views` in the system storage (VIEW_COLLECTION); `async` keeps `@operations` there (design 6.10,
 * D169, D176).
 */
const EXTENSION_NEEDS: Readonly<Record<string, readonly ("systemStorage" | "listCollections")[]>> = Object.freeze({
  schema: Object.freeze(["systemStorage", "listCollections"] as const),
  views: Object.freeze(["systemStorage"] as const),
  async: Object.freeze(["systemStorage"] as const),
});

/**
 * What a case whose `options.provider` is `config` needs from a provider: the testing harness (`testing.seed`,
 * `testing.snapshot`) always, then one requirement per member, in member order, then what the enabled `extensions`
 * (their names) need (D153 amended). Members absent from `config` are not required: the provider runs the case with
 * its own defaults (D90). Throws an `Error` when a member has the wrong type (a bug of the case).
 */
export function requirementsOf(config: ProviderConfig, extensions: readonly string[] = []): Requirement[] {
  const requirements: Requirement[] = [
    { kind: "harness", option: "testing.seed", member: "seed" },
    { kind: "harness", option: "testing.snapshot", member: "snapshot" },
  ];
  const invalid = (option: string, expected: string): never => {
    throw new Error(`options.provider.${option} must be ${expected}`);
  };
  for (const [option, value] of Object.entries(config)) {
    if (value === undefined) continue;
    if (Object.hasOwn(BOOLEAN_MEMBERS, option)) {
      if (typeof value !== "boolean") invalid(option, "a boolean");
      requirements.push({ kind: "equal", option, value: value as boolean });
    } else if (Object.hasOwn(NUMBER_MEMBERS, option)) {
      if (typeof value !== "number") invalid(option, "a number");
      requirements.push({ kind: "equal", option, value: value as number });
    } else if (option === "generator") {
      if (value !== "core" && value !== "provider") invalid(option, '"core" or "provider"');
      requirements.push({ kind: "equal", option, value: value as string });
    } else if (option === "nativeTypesIncluding") {
      // D124: at least these ECSON tags stored natively (the types a case's values need).
      if (!isStringList(value)) invalid(option, "a list of strings");
      requirements.push({ kind: "subset", option, value: value as string[] });
    } else if (option === "nativeTypes") {
      if (value !== "all" && !isStringList(value)) invalid(option, '"all" or a list of strings');
      requirements.push({ kind: "set", option, value: value as string[] | "all" });
    } else if (Object.hasOwn(SET_MEMBERS, option)) {
      if (!isStringList(value)) invalid(option, "a list of strings");
      requirements.push({ kind: "set", option, value: value as string[] });
    } else if (option === "queryFormats") {
      if (!isStringList(value)) invalid(option, "a list of strings");
      requirements.push({ kind: "list", option, value: value as string[] });
    } else if (option === "collections") {
      // Seeded with their Collection info through `testing.seed` (D88).
      requirements.push({ kind: "harness", option, member: "seed" });
    } else if (option === "collationsIncluding") {
      // D270: a requirement only, as nativeTypesIncluding: the text collations the case needs.
      if (!isStringList(value)) invalid(option, "a list of strings");
      requirements.push({ kind: "collations", option, value: value as string[] });
    } else if (option === "schema") {
      // D149: the Data source schema simulation of `@crud-api/memory`; a provider meets it by having `schema` hooks.
      if (!isRecord(value)) invalid(option, "an object");
      requirements.push({ kind: "schemaHooks", option });
    } else if (option === "pipeline") {
      // D165: `true` or `{ filter?, sort? }` as in `createMemoryProvider`, each flag default true; a case that needs no pipeline leaves it out.
      if (value !== true && !isRecord(value)) invalid(option, "true or an object { filter?, sort? }");
      const flags = isRecord(value) ? value : {};
      for (const flag of ["filter", "sort"]) if (flags[flag] !== undefined && typeof flags[flag] !== "boolean") invalid(`${option}.${flag}`, "a boolean");
      requirements.push({ kind: "pipeline", option, filter: flags.filter !== false, sort: flags.sort !== false });
    } else if (option === "ownSchema") {
      // S112: no Collection of the case has a schema of its own in the Data source (memory's default); only `false`.
      if (value !== false) invalid(option, "false");
      requirements.push({ kind: "configurable", option });
    } else if (CONFIGURABLE_MEMBERS.has(option)) {
      requirements.push({ kind: "configurable", option });
    } else {
      requirements.push({ kind: "unknown", option });
    }
  }
  for (const name of new Set(extensions)) {
    if (!Object.hasOwn(EXTENSION_NEEDS, name)) continue;
    for (const kind of EXTENSION_NEEDS[name] ?? []) requirements.push({ kind, option: `extensions.${name}` });
  }
  return requirements;
}

/**
 * The part a provider plays for a case (D140): `"both"` when it is the data provider and the system storage, else
 * `"data"` or `"system"` (`options.server.system: "separate"`). The members of `options.provider` apply to both;
 * `systemStorage` only to the system storage, `listCollections` only to the data provider.
 */
export type ProviderRole = "both" | "data" | "system";

const show = (value: unknown): string => (value === undefined ? "none" : JSON.stringify(value));

const sameSet = (a: readonly string[] | "all", b: readonly string[] | "all"): boolean => {
  if (a === "all" || b === "all") return a === b;
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((x) => right.has(x));
};

/** The capability a requirement compares with, as declared by the provider. */
function declared(requirement: Requirement, capabilities: ProviderCapabilities): unknown {
  const { option } = requirement;
  if (Object.hasOwn(BOOLEAN_MEMBERS, option)) return (BOOLEAN_MEMBERS[option] as (c: ProviderCapabilities) => boolean)(capabilities);
  if (Object.hasOwn(NUMBER_MEMBERS, option)) return (NUMBER_MEMBERS[option] as (c: ProviderCapabilities) => number | undefined)(capabilities);
  if (option === "generator") return capabilities.ids.generator;
  if (Object.hasOwn(SET_MEMBERS, option)) return (SET_MEMBERS[option] as (c: ProviderCapabilities) => readonly string[] | "all")(capabilities);
  if (option === "queryFormats") return capabilities.queryFormats;
  if (option === "nativeTypesIncluding") return capabilities.nativeTypes === "all" ? "all" : [...capabilities.nativeTypes];
  return undefined;
}

/**
 * The requirements `provider` does not meet, one message each (`<option>: requested ..., the provider declares ...`),
 * in order; empty when the case can run. `capabilities` is `provider.capabilities()`, read once by the caller; `role`
 * the part the provider plays (D153 amended).
 */
export function unmetRequirements(requirements: readonly Requirement[], capabilities: ProviderCapabilities, provider: Provider, role: ProviderRole = "both"): string[] {
  const unmet: string[] = [];
  for (const requirement of requirements) {
    const { option } = requirement;
    switch (requirement.kind) {
      case "equal":
      case "set":
      case "list": {
        const actual = declared(requirement, capabilities);
        const met =
          requirement.kind === "equal"
            ? actual === requirement.value
            : requirement.kind === "set"
              ? actual !== undefined && sameSet(requirement.value, actual as readonly string[] | "all")
              : Array.isArray(actual) && actual.length === requirement.value.length && requirement.value.every((x, i) => actual[i] === x);
        if (!met) unmet.push(`${option}: requested ${show(requirement.value)}, the provider declares ${show(actual)}`);
        break;
      }
      case "subset": {
        const actual = declared(requirement, capabilities) as readonly string[] | "all";
        const met = actual === "all" || requirement.value.every((tag) => actual.includes(tag));
        if (!met) unmet.push(`${option}: requested at least ${show(requirement.value)}, the provider declares ${show(actual)}`);
        break;
      }
      case "harness":
        if (provider.testing === undefined) unmet.push(`${option}: the provider has no testing harness`);
        else if (typeof provider.testing[requirement.member] !== "function") unmet.push(`${option}: the provider has no testing.${requirement.member}`);
        break;
      case "pipeline": {
        const formats = capabilities.queryFormats;
        const combination = capabilities.nativeCombination;
        // An undeclared nativeCombination (or flag) means "cannot combine", as the core reads it.
        const met = formats.includes(PIPELINE_FORMAT) && (combination?.filter ?? false) === requirement.filter && (combination?.sort ?? false) === requirement.sort;
        if (!met) {
          unmet.push(
            `${option}: requested the format ${PIPELINE_FORMAT} with nativeCombination ${show({ filter: requirement.filter, sort: requirement.sort })}, the provider declares ${show(formats)} with nativeCombination ${show(combination)}`,
          );
        }
        break;
      }
      case "schemaHooks":
        if (provider.schema === undefined) unmet.push(`${option}: the provider has no schema hooks (provider.schema)`);
        break;
      case "collations": {
        const refused = requirement.value.filter((name) => name !== "exact" && provider.acceptsCollation?.(name) !== true);
        if (refused.length > 0) unmet.push(`${option}: the provider does not honour the collation${refused.length > 1 ? "s" : ""} ${refused.join(", ")} (provider.acceptsCollation)`);
        break;
      }
      case "systemStorage":
        if (role !== "data" && !capabilities.systemCollections) unmet.push(`${option}: the system storage does not declare systemCollections`);
        break;
      case "listCollections":
        if (role !== "system" && typeof provider.listCollections !== "function") unmet.push(`${option}: the provider has no listCollections`);
        break;
      case "configurable":
        break; // the factory returned a provider for this configuration, so it honours it (D90)
      case "unknown":
        unmet.push(`unknown option ${option}`);
        break;
    }
  }
  return unmet;
}

/** Capabilities of the host (common format, section 5): what `requires` of a case may name. */
export const hostCapabilities: Readonly<Record<string, boolean>> = Object.freeze({
  "temporal-native": (globalThis as { Temporal?: unknown }).Temporal !== undefined,
  float16array: typeof (globalThis as { Float16Array?: unknown }).Float16Array === "function",
  buffer: typeof (globalThis as { Buffer?: unknown }).Buffer === "function",
});

/** The host capabilities `requires` of a case names that `available` lacks (unknown names included), in order. */
export function missingHostCapabilities(testCase: Pick<VectorCase, "requires">, available: Readonly<Record<string, boolean>> = hostCapabilities): string[] {
  return (testCase.requires ?? []).filter((capability) => !(Object.hasOwn(available, capability) && available[capability] === true));
}
