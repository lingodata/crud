import { caseResources, failWritesOf, keySpecOf } from "@crud-api/conformance";
import type { ProviderConfig, VectorCase } from "@crud-api/conformance";
import type { CollectionInfo, Resource } from "@crud-api/core";
import { createNotionProvider, NOTION_NATIVE_TAGS, PROVISION_REASONS } from "../src/index.ts";
import type { NotionProvider, NotionProviderOptions, NotionTestHarness } from "../src/index.ts";
import type { NotionClient } from "../src/client.ts";
import { textObject } from "../src/text.ts";

/** What every provider of a run shares: the client, the run page every case page goes under, and the reasons. */
export interface KitEnv {
  readonly client: NotionClient;
  /** The run page (a row of the shared test database): each case gets a child page of it, trashed after the case. */
  readonly runPageId: string;
  /** The `SKIP_REASONS` key the factory returned null for (by case object: the kit passes its own). */
  readonly skips: Map<VectorCase, string>;
  /** The case pages created and not trashed yet. */
  readonly casePages: Set<string>;
  /** The `fetch` of every case's provider (default: the global one): `NOTION_KIT_TRACE` passes one that logs each request. */
  readonly fetch?: typeof fetch;
}

/**
 * D294: the configurations and contents Notion cannot honour, by member of `options.provider` or by what the case
 * holds, and why. The README lists the same reasons; `conformance.test.ts` checks that every skipped case has one.
 */
export const SKIP_REASONS: Readonly<Record<string, string>> = Object.freeze({
  clientIds: "clientIds: true: the case declares a Data source that accepts the Client's Resource IDs; every ID of a Notion Collection is Notion's own (D284, RES_NO_IDS)",
  assignedIds:
    "the kit runs with assignedIds (D299): fixtures are seeded without their _id and Notion's IDs stand for the vectors'; a case that writes an ID of its own, gives a clone's ID, names a View like a fixture, holds a $rel or a composite key, or depends on an ID's value cannot run, as every Notion ID is Notion's (D284, RES_NO_IDS)",
  generator: 'generator: "core", or an expected ID matching the core\'s format (a uuidv7 or uuid-base64url matcher): Notion assigns every ID, as a number or a page ID, so the generator is the provider (D284)',
  lateWarnings: "lateWarnings: true: this provider reports every Warning in prepare, never after writing (WRITE_STRICT_LATE_WARNINGS)",
  pipeline: "pipeline: the in-memory test format application/vnd.crud-api.memory-pipeline+json; Notion runs queries natively or not at all (D287)",
  nativeQuery: "nativeQuery: a native query format; the provider declares none until @unquery/notion exists (D287, Task U1)",
  queryFormats: "queryFormats: the provider declares no native query format yet (D287, Task U1)",
  filter:
    "a filter Notion cannot run exactly: the provider translates every filter to a Notion query filter or fails UNSUPPORTED (SEARCH_QUERY_UNQUERY), never filtering in memory; text compares under the collation notion only, so the default exact collation and the named ones fail (D302, D303, D304)",
  sort: "a sort Notion cannot run exactly (SORTING_TYPES): Notion orders text its own way and empties last (D287)",
  schema: "schema: the in-memory dbType vocabulary (D149); a Notion data source's own schema is its property types (D290)",
  ownSchema: "ownSchema: false: the case declares a Data source where no Collection has a schema of its own; every Notion data source types its properties (D290)",
  nativeTypes: "nativeTypes: the case declares native ECSON types other than Notion's ($date and $plaindate, both in a date property: D282)",
  nativeTypesIncluding: "nativeTypesIncluding: the case needs a tag Notion has no property type for; the kit skips it as an unmet requirement (D124)",
  idKinds: "idKinds: Notion Resource IDs are strings only (D284)",
  integers: "integers: Notion numbers are doubles; integers beyond 2^53 are not held exactly (D282)",
  transactions: "transactions: true: Notion has no transactions; writes on several Resources are partial (D286, WRITE_PARTIAL)",
  atomic: "collections.<slug>.atomic: true: Notion has no transactions, so no Collection is atomic (D286)",
  projection: "projection: true: the provider reads every property and the core applies the Projection (D285)",
  conditionalWrite: "the case needs conditional writes (ifVersion); Notion has no compare-and-set (D286)",
  ...PROVISION_REASONS,
  emptyIsPresent:
    "the expected outcome depends on a text Field being absent where a Notion page has its property, read as \"\" (D279, S115): a JSON Patch that removes it",
});

/** The cases whose outcome depends on an absent text Field (`emptyIsPresent`), by name, and why (as PostgreSQL's `nullIsPresent`). */
export const EMPTY_IS_PRESENT: ReadonlyMap<string, string> = new Map([
  ["patchByQuery: a patch that fails on one matched Resource writes nothing", 'JSON Patch remove /tag succeeds on b, whose tag property reads "" (SUB_JSON_PATCH)'],
  ["patchByQuery: without transactions, a patch that fails on one matched Resource still writes nothing", "the same, without transactions"],
]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The member of `SKIP_REASONS` that makes `config` impossible, if any (D294). */
export function skipReasonOf(config: ProviderConfig): string | undefined {
  if (config.clientIds === true) return "clientIds";
  if (config.generator === "core") return "generator";
  if (config.lateWarnings === true) return "lateWarnings";
  if (config.pipeline !== undefined) return "pipeline";
  if (config.nativeQuery !== undefined) return "nativeQuery";
  if (Array.isArray(config.queryFormats) && config.queryFormats.length > 0) return "queryFormats";
  if (config.schema !== undefined) return "schema";
  if (config.ownSchema === false) return "ownSchema";
  // `nativeTypes` declares the Data source's set exactly (the kit compares it whole): only Notion's own set runs.
  if (Array.isArray(config.nativeTypes) && (config.nativeTypes.length !== NOTION_NATIVE_TAGS.size || config.nativeTypes.some((tag) => !NOTION_NATIVE_TAGS.has(tag as string)))) return "nativeTypes";
  if (Array.isArray(config.idKinds) && config.idKinds.some((kind) => kind !== "string")) return "idKinds";
  if (config.integers === "unbounded") return "integers";
  if (config.transactions === true) return "transactions";
  if (isRecord(config.collections) && Object.values(config.collections).some((c) => isRecord(c) && c.atomic === true)) return "atomic";
  if (config.projection === true) return "projection";
  return undefined;
}

/** `options.provider.collections`: the key of each Collection (`key` written like the `key` of the pure operations). */
function infosOf(config: ProviderConfig): Map<string, Partial<Omit<CollectionInfo, "slug">>> {
  const infos = new Map<string, Partial<Omit<CollectionInfo, "slug">>>();
  if (!isRecord(config.collections)) return infos;
  for (const [slug, entry] of Object.entries(config.collections)) {
    const c = isRecord(entry) ? entry : {};
    infos.set(slug, {
      key: keySpecOf(c.key),
      ...(Array.isArray(c.idKinds) ? { idKinds: c.idKinds as CollectionInfo["idKinds"] } : {}),
    });
  }
  return infos;
}

/** D284: whether the case expects an ID in the core generator's format (a `uuidv7` or `uuid-base64url` matcher); Notion's IDs are numbers or page IDs. */
function expectsCoreId(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(expectsCoreId);
  if (!isRecord(value)) return false;
  if (value.type === "match" && (value.kind === "uuidv7" || value.kind === "uuid-base64url")) return true;
  return Object.values(value).some(expectsCoreId);
}

/** Whether a case expects a core ID, or a request (or a sequence step) carries a conditional write Notion cannot run. */
function needs(testCase: VectorCase): "conditionalWrite" | "generator" | undefined {
  if (expectsCoreId(testCase.expect) || expectsCoreId(testCase.error) || (testCase.op === "sequence" && expectsCoreId(testCase.input))) return "generator";
  const inputs: unknown[] = testCase.op === "sequence" && Array.isArray(testCase.input) ? testCase.input.map((step) => (isRecord(step) ? step.input : undefined)) : [testCase.input];
  for (const input of inputs) {
    if (!isRecord(input)) continue;
    if (input.ifVersion !== undefined) return "conditionalWrite";
  }
  return undefined;
}

/**
 * The Collections a case expects to exist before its operation: its `fixtures` and `options.provider.collections`
 * (what the kit seeds), and the scratch Collection of a harness check (which seeds it itself).
 */
function existingCollections(testCase: VectorCase, config: ProviderConfig): Set<string> {
  const slugs = new Set([...infosOf(config).keys(), ...Object.keys(isRecord(testCase.fixtures) ? testCase.fixtures : {})]);
  if (testCase.op === "check" && isRecord(testCase.input) && typeof testCase.input.collection === "string") slugs.add(testCase.input.collection);
  return slugs;
}

/** A child page of the run page for one case; the parent of everything the case creates (trashed by `trashCasePages`). */
async function casePage(env: KitEnv, testCase: VectorCase): Promise<string> {
  const title = `${testCase.op}: ${testCase.name}`.slice(0, 200);
  const page = await env.client.request<{ id: string }>("POST", "/pages", {
    parent: { type: "page_id", page_id: env.runPageId },
    properties: { title: { title: [textObject(title)] } },
  });
  env.casePages.add(page.id);
  return page.id;
}

/** Trashes the case pages still registered (the databases under them go with them). */
export async function trashCasePages(env: KitEnv): Promise<void> {
  for (const id of [...env.casePages]) {
    await env.client.request("PATCH", `/pages/${id}`, { in_trash: true });
    env.casePages.delete(id);
  }
}

/**
 * A fresh `@crud-api/notion` provider honouring a case's `options.provider`, under a page of its own inside the run
 * page, with the databases the case needs provisioned (D294); null when Notion cannot honour the configuration or the
 * content (the reason recorded in `env.skips`). Members that are requirements only (`nativeTypesIncluding`, D124) are
 * left to the kit's requirements.
 */
export async function notionProviderFor(config: ProviderConfig, testCase: VectorCase, env: KitEnv): Promise<NotionProvider | null> {
  const refuse = (key: string): null => {
    env.skips.set(testCase, key);
    return null;
  };
  const configured = skipReasonOf(config);
  if (configured !== undefined) return refuse(configured);
  const needed = needs(testCase);
  if (needed !== undefined) return refuse(needed);
  if (EMPTY_IS_PRESENT.has(testCase.name)) return refuse("emptyIsPresent");
  const resources = caseResources(testCase);
  const infos = infosOf(config);
  for (const info of infos.values()) if (info.key !== undefined && info.key.kind !== "id") return refuse("compositeKey");
  const {
    failWrites,
    collections: _collections,
    nativeTypesIncluding: _including,
    queryFormats: _formats,
    integers: _integers,
    generator: _generator,
    transactions: _transactions,
    projection: _projection,
    clientIds: _clientIds,
    idKinds: _idKinds,
    nativeTypes: _nativeTypes,
    ...rest
  } = config;
  const options: Record<string, unknown> = { ...rest };
  const fail = failWritesOf(failWrites);
  if (fail !== undefined) options.failWrites = fail;
  options.implicitCollections = config.implicitCollections === true;
  const parent = await casePage(env, testCase);
  const provider = await createNotionProvider({
    ...(options as Partial<NotionProviderOptions>),
    token: process.env.NOTION_TOKEN as string,
    ...(env.fetch === undefined ? {} : { fetch: env.fetch }),
    parent,
    requestsPerSecond: 2.5,
    testing: true,
  });
  const testing = provider.testing as NotionTestHarness;
  const existing = existingCollections(testCase, config);
  for (const slug of existing) {
    if (slug.startsWith("@")) continue;
    const skip = await testing.provision(slug, resources.get(slug) ?? [], infos.get(slug));
    if (skip !== null) return refuse(skip.reason);
  }
  return provider;
}
