// `options.provider` of a vector case (conformance README, section 6) as the options of `createMongoProvider`: the
// MongoDB half of the provider conformance kit, as `conformance/runner/memory-config.ts` is for `@crud-api/memory`.
// D201: a configuration MongoDB cannot honour returns null (the kit skips the case), each with its reason below.
import { failWritesOf, keySpecOf } from "@crud-api/conformance";
import type { ProviderConfig } from "@crud-api/conformance";
import type { MongoClient } from "mongodb";
import { createMongoProvider, MONGO_NATIVE_TAGS } from "../src/index.ts";
import type { MongoCollectionOptions, MongoProvider, MongoProviderOptions } from "../src/index.ts";
import { freshDatabase } from "./support.ts";

/** What every provider of a run shares: the client, and whether its deployment has transactions (D197). */
export interface KitEnv {
  readonly client: MongoClient;
  readonly transactionsAvailable: boolean;
}

/**
 * D201: the configurations MongoDB cannot honour, by member of `options.provider`, and why. The README lists the same
 * reasons; `conformance.test.ts` checks that every skipped case has one: the factory returns null for each of them but
 * `nativeTypesIncluding` and `collationsIncluding`, which the kit itself skips as unmet requirements.
 */
export const SKIP_REASONS: Readonly<Record<string, string>> = Object.freeze({
  lateWarnings: "lateWarnings: true: this provider reports every Warning in prepare, never after writing (WRITE_STRICT_LATE_WARNINGS)",
  pipeline: "pipeline: the in-memory test format application/vnd.crud-api.memory-pipeline+json; the MongoDB pipeline format has its own tests (D200)",
  schema: "schema: the in-memory dbType vocabulary (D149); MongoDB's is the $jsonSchema bsonType aliases (D199)",
  fixedFields:
    "schema.fixedFields: true: the case declares tables with a fixed set of Fields, a Field without a value read as null and table constraints (S105, S106, D261); a MongoDB document holds any Field and keeps it absent",
  nativeTypes: "nativeTypes: a tag MongoDB has no type for ($set, $map, $undefined, Temporal tags, $symbol; D192)",
  integers: 'integers: "unbounded": MongoDB holds integers within int64 only (D192, D218)',
  atomic: "collections.<slug>.atomic: true without transactions: MongoDB makes several writes atomic only in a transaction",
  transactions: "transactions: true on a standalone server: MongoDB has transactions only on a replica set or mongos (D197)",
  nativeTypesIncluding: "nativeTypesIncluding: the case needs a tag MongoDB has no type for ($set, application tags); the kit skips it as an unmet requirement (D124)",
  collationsIncluding:
    "collationsIncluding: the case needs a UnQuery named collation (case-insensitive, case-accent-insensitive), which no MongoDB collation compares exactly (UnQuery D63); the kit skips it as an unmet requirement (D270)",
  dropEmptyCollection:
    "implicitCollections: true with failWrites and no transactions: a create that fails must remove the Collection it created, and MongoDB has no conditional drop, so the provider has no dropEmptyCollection (D197)",
});

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** D197: whether a provider for `config` has transactions on `env` (absent member: what the deployment has). */
function resolvedTransactions(config: ProviderConfig, env: Pick<KitEnv, "transactionsAvailable">): boolean {
  return config.transactions === undefined ? env.transactionsAvailable : config.transactions === true && env.transactionsAvailable;
}

/** The member of `SKIP_REASONS` that makes `config` impossible on `env`, if any (D201). */
export function skipReasonOf(config: ProviderConfig, env: Pick<KitEnv, "transactionsAvailable">): string | undefined {
  if (config.lateWarnings === true) return "lateWarnings";
  if (config.pipeline !== undefined) return "pipeline";
  if (isRecord(config.schema) && config.schema.fixedFields === true) return "fixedFields";
  if (config.schema !== undefined) return "schema";
  if (config.integers === "unbounded") return "integers";
  if (Array.isArray(config.nativeTypes) && config.nativeTypes.some((tag) => !MONGO_NATIVE_TAGS.has(tag as string))) return "nativeTypes";
  const transactions = resolvedTransactions(config, env);
  if (config.transactions === true && !env.transactionsAvailable) return "transactions";
  if (!transactions && isRecord(config.collections) && Object.values(config.collections).some((c) => isRecord(c) && c.atomic === true)) return "atomic";
  if (!transactions && config.implicitCollections === true && config.failWrites !== undefined) return "dropEmptyCollection";
  return undefined;
}

/** `options.provider.collections`: `key` written like the `key` of the pure operations; `atomic` is passed by the kit to `testing.seed`. */
function collectionsOf(value: unknown): Record<string, MongoCollectionOptions> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error("options.provider.collections must be an object");
  return Object.fromEntries(
    Object.entries(value).map(([slug, c]) => {
      const entry = isRecord(c) ? c : {};
      const out: { key: MongoCollectionOptions["key"]; idKinds?: MongoCollectionOptions["idKinds"] } = { key: keySpecOf(entry.key) };
      if (entry.idKinds !== undefined) out.idKinds = entry.idKinds as MongoCollectionOptions["idKinds"];
      return [slug, out];
    }),
  );
}

/**
 * A fresh `@crud-api/mongodb` provider honouring a case's `options.provider`, on a fresh database of `env.client`
 * (dropped by `dropDatabases`), with the testing harness; null when MongoDB cannot honour it (D201, `SKIP_REASONS`).
 * Members that are requirements only (`nativeTypesIncluding`, D124) or that the provider declares itself
 * (`queryFormats`) are left to the kit's requirements.
 */
export async function mongoProviderFor(config: ProviderConfig, env: KitEnv): Promise<MongoProvider | null> {
  if (skipReasonOf(config, env) !== undefined) return null;
  // D218: `integers: "int64"` is what MongoDB holds anyway (D192). S112: `ownSchema: false` is what a fresh database
  // is (the kit creates no `$jsonSchema` validator), and the provider's own `ownSchema` option is a list of Collections,
  // so the member never reaches it. `collections.<slug>.atomic: false` reaches `testing.seed` through the kit (D88).
  const { failWrites, collections, nativeTypesIncluding: _including, queryFormats: _formats, transactions: _transactions, integers: _integers, ownSchema: _ownSchema, ...rest } = config;
  const options: Record<string, unknown> = { ...rest };
  const fail = failWritesOf(failWrites);
  if (fail !== undefined) options.failWrites = fail;
  const declared = collectionsOf(collections);
  if (declared !== undefined) options.collections = declared;
  // Decision: the vectors are written against the defaults of `@crud-api/memory` (conformance README, D90); where this
  // provider can take the same default, the factory gives it: Collections are not created implicitly unless the case says so.
  options.implicitCollections = config.implicitCollections ?? false;
  // D197: `hello` once per run, not per provider; `transactions: false` skips the detection.
  options.transactions = resolvedTransactions(config, env);
  return createMongoProvider({ ...(options as Partial<MongoProviderOptions>), client: env.client, database: freshDatabase(env.client), testing: true });
}
