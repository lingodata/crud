import { assert, harness } from "../../../test-support/harness.ts";
import { createCrudServer, CrudError, type OperationRequest, type OperationResult, type Prepared, type PrimitiveRequest, type PrimitiveResult, type Resource } from "@crud-api/core";
import { createCodec, Rel } from "@ecson/core";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";
import { createNotionProvider, type NotionProvider } from "../src/index.ts";
import { FakeNotion } from "./fake/notion.ts";

// D306: a relation property whose related data source is a Collection of the provider is a Field of `$rel`
// references, by Resource ID, against the fake (D293). Notion holds existing pages only, so a reference to a missing
// Resource fails the write (REL_VALIDATE) before anything is written.

const { test } = harness(import.meta.url);
const codec = createCodec();
const ctx = { warn: () => undefined, codec };
const KEY = { kind: "id" as const };

interface Setup {
  fake: FakeNotion;
  provider: NotionProvider;
  dataSource: (slug: string) => string;
  patch: (slug: string, properties: Record<string, unknown>) => Promise<void>;
}

async function setup(): Promise<Setup> {
  const fake = new FakeNotion({ resultCap: 50 });
  const root = fake.createRootPage();
  const provider = await createNotionProvider({ token: "t", parent: root, fetch: fake.fetch, requestsPerSecond: 10_000, testing: true });
  for (const slug of ["companies", "places", "people"]) await provider.testing!.provision(slug, [{ name: "x" }]);
  const dataSource = (slug: string): string => [...fake.dataSources.values()].find((candidate) => candidate.title === slug)!.id;
  const patch = async (slug: string, properties: Record<string, unknown>): Promise<void> => {
    const response = await fake.fetch(`https://api.notion.com/v1/data_sources/${dataSource(slug)}`, {
      method: "PATCH",
      headers: { Authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ properties }),
    });
    assert.equal(response.status, 200, await response.clone().text());
  };
  // places keys by page ID (no unique_id column); a database outside the provider stands for a relation it cannot follow.
  await patch("places", { ID: null });
  const outside = await fake.fetch("https://api.notion.com/v1/databases", {
    method: "POST",
    headers: { Authorization: "Bearer t", "content-type": "application/json" },
    body: JSON.stringify({ title: [{ text: { content: "elsewhere" } }], initial_data_source: { properties: { Name: { title: {} } } } }),
  });
  const elsewhere = ((await outside.json()) as { data_sources: { id: string }[] }).data_sources[0]!.id;
  // Relations are made in Notion, as a person would (D305).
  await patch("people", {
    company: { relation: { data_source_id: dataSource("companies"), single_property: {}, limit: 1 } },
    partners: { relation: { data_source_id: dataSource("companies"), single_property: {} } },
    place: { relation: { data_source_id: dataSource("places"), single_property: {}, limit: 1 } },
    other: { relation: { data_source_id: elsewhere, single_property: {} } },
  });
  for (const slug of ["companies", "places", "people"]) await provider.collection(slug, {}); // the snapshot prepare reads
  return { fake, provider, dataSource, patch };
}

async function run(provider: NotionProvider, request: PrimitiveRequest): Promise<PrimitiveResult> {
  const prepared: Prepared = provider.prepare(request, ctx);
  return provider.execute(prepared, ctx);
}

const insert = (collection: string, resources: Record<string, unknown>[]): PrimitiveRequest => ({ kind: "insert", collection, key: KEY, resources });
const inserted = async (provider: NotionProvider, collection: string, resources: Record<string, unknown>[]): Promise<Resource[]> =>
  ((await run(provider, insert(collection, resources))) as Extract<PrimitiveResult, { kind: "insert" }>).resources;
const byIds = async (provider: NotionProvider, collection: string, ids: string[]): Promise<Resource[]> =>
  ((await run(provider, { kind: "findByIds", collection, key: KEY, ids, projection: null })) as Extract<PrimitiveResult, { kind: "findByIds" }>).resources;

const one = (id: string): Rel => new Rel({ collection: "companies", id });
const many = (ids: string[]): Rel => new Rel({ collection: "companies", ids });
/** A `$rel` as a comparable value. */
const relOf = (value: unknown): unknown => (value instanceof Rel ? { kind: value.kind, value: value.value } : value);
const fails = (code: string, rule?: string, message?: RegExp) => (error: unknown) =>
  error instanceof CrudError && error.code === code && (rule === undefined || error.rule === rule) && (message === undefined || message.test(error.message));

test("a relation to a Collection of the provider is a Field of $rel references by Resource ID; deriveSchema describes it (D306)", async () => {
  const { provider } = await setup();
  const [a, b, c] = await inserted(provider, "companies", [{ name: "A" }, { name: "B" }, { name: "C" }]);
  const [here] = await inserted(provider, "places", [{ name: "here" }]);
  assert.deepEqual([a!._id, b!._id, c!._id], ["1", "2", "3"]);
  assert.match(String(here!._id), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const [person] = await inserted(provider, "people", [{ name: "P", company: one("2"), partners: many(["3", "1"]), place: new Rel({ collection: "places", id: here!._id }) }]);
  assert.deepEqual(relOf(person!.company), { kind: "collection", value: { collection: "companies", id: "2" } });
  assert.deepEqual(relOf(person!.partners), { kind: "collection", value: { collection: "companies", ids: ["3", "1"] } });
  assert.deepEqual(relOf(person!.place), { kind: "collection", value: { collection: "places", id: here!._id } });
  assert.equal(Object.hasOwn(person!, "other"), false, "a relation the provider cannot follow is no Field");
  const [read] = await byIds(provider, "people", [String(person!._id)]);
  assert.deepEqual(relOf(read!.partners), relOf(person!.partners));
  // A Field left out reads as the empty value of a relation: null for one page, an empty list otherwise (S115).
  const [bare] = await inserted(provider, "people", [{ name: "Q" }]);
  assert.deepEqual([relOf(bare!.company), relOf(bare!.partners), relOf(bare!.place)], [null, { kind: "collection", value: { collection: "companies", ids: [] } }, null]);
  // A replace translates its references too; null clears a relation limited to one page.
  const replaced = (await run(provider, { kind: "replace", collection: "people", key: KEY, id: String(person!._id), resource: { name: "P", company: null, partners: many(["2"]), place: null } })) as Extract<PrimitiveResult, { kind: "replace" }>;
  assert.deepEqual([relOf(replaced.resource.company), relOf(replaced.resource.partners), relOf(replaced.resource.place)], [null, { kind: "collection", value: { collection: "companies", ids: ["2"] } }, null]);
  const derived = (await provider.schema?.deriveSchema?.("people", {})) as { properties: Record<string, unknown> };
  assert.deepEqual(derived.properties.company, { dbType: "relation", type: ["object", "null"], estype: "rel", refCollection: "companies" });
  assert.deepEqual(derived.properties.partners, { dbType: "relation", type: "object", estype: "rel", refCollection: "companies" });
  assert.deepEqual(derived.properties.place, { dbType: "relation", type: ["object", "null"], estype: "rel", refCollection: "places" });
  assert.equal(Object.hasOwn(derived.properties, "other"), false);
});

test("a reference to a missing Resource fails INVALID_INPUT (REL_VALIDATE) and writes nothing, the whole batch included (D306)", async () => {
  const { fake, provider, dataSource } = await setup();
  await inserted(provider, "companies", [{ name: "A" }]);
  const pages = (): number => [...fake.pages.values()].filter((page) => "data_source_id" in page.parent && page.parent.data_source_id === dataSource("people")).length;
  const before = pages();
  await assert.rejects(run(provider, insert("people", [{ name: "ok", company: one("1") }, { name: "no", partners: many(["1", "9"]) }])), fails("INVALID_INPUT", "REL_VALIDATE"));
  assert.equal(pages(), before, "nothing written");
  // An ID the target cannot have fails in prepare, before any request.
  const requests = fake.log.length;
  assert.throws(() => provider.prepare(insert("people", [{ name: "x", company: one("abc") }]), ctx), fails("INVALID_INPUT", "REL_VALIDATE"));
  assert.throws(() => provider.prepare(insert("people", [{ name: "x", place: new Rel({ collection: "places", id: "1" }) }]), ctx), fails("INVALID_INPUT", "REL_VALIDATE"));
  assert.equal(fake.log.length, requests);
  // A trashed page is no longer a Resource of its Collection.
  const [gone] = await inserted(provider, "places", [{ name: "gone" }]);
  await run(provider, { kind: "remove", collection: "places", key: KEY, ids: [String(gone!._id)] });
  await assert.rejects(run(provider, insert("people", [{ name: "x", place: new Rel({ collection: "places", id: gone!._id }) }])), fails("INVALID_INPUT", "REL_VALIDATE"));
});

test("the forms a relation cannot hold are UNSUPPORTED in prepare, and so is a relation the provider cannot follow (D306)", async () => {
  const { fake, provider } = await setup();
  await inserted(provider, "companies", [{ name: "A" }, { name: "B" }]);
  const requests = fake.log.length;
  for (const value of [
    new Rel(null),
    "1",
    { collection: "companies", id: "1" },
    new Rel({ collection: "places", id: "1" }),
    many(["1"]),
    new Rel("https://example.com/a"),
    new Rel([]),
  ]) {
    assert.throws(() => provider.prepare(insert("people", [{ name: "x", company: value }]), ctx), fails("UNSUPPORTED", undefined, /\(D306\)/), `company: ${String(value)}`);
  }
  for (const value of [one("1"), null, new Rel(null), many(["1", "1"]), many(Array.from({ length: 101 }, (_, i) => String(i + 1)))]) {
    assert.throws(() => provider.prepare(insert("people", [{ name: "x", partners: value }]), ctx), fails("UNSUPPORTED", undefined, /\(D306\)/), `partners: ${String(value)}`);
  }
  assert.throws(() => provider.prepare(insert("people", [{ name: "x", other: many([]) }]), ctx), fails("UNSUPPORTED"));
  assert.equal(fake.log.length, requests, "no request for a refused value");
});

test("a relation with more pages than Notion returns within a page is read in full (has_more), each ID translated once (D306)", async () => {
  const { fake, provider } = await setup();
  const companies = await inserted(provider, "companies", Array.from({ length: 30 }, (_, i) => ({ name: `C${i}` })));
  const ids = companies.map((company) => String(company._id)).reverse();
  const [person] = await inserted(provider, "people", [{ name: "P", partners: many(ids) }]);
  assert.deepEqual(relOf(person!.partners), { kind: "collection", value: { collection: "companies", ids } });
  const requests = fake.log.length;
  const [read] = await byIds(provider, "people", [String(person!._id)]);
  assert.deepEqual(relOf(read!.partners), relOf(person!.partners));
  const log = fake.log.slice(requests);
  assert.equal(log.filter((entry) => /\/properties\//.test(entry.path)).length, 1, "one listing of the related pages");
  assert.equal(log.filter((entry) => entry.method === "GET" && /^\/pages\/[^/]+$/.test(entry.path)).length, 30, "one read per related page, translated to its unique_id");
});

test("the Server with the derived schema: references in their plain JSON form become $rel; refCollection is checked (SCHEMA_REF_COLLECTION, D306)", async () => {
  const { provider } = await setup();
  await inserted(provider, "companies", [{ name: "A" }, { name: "B" }]);
  const server = createCrudServer({ provider, codec, extensions: [schema(), metadata()] });
  const exec = (request: OperationRequest): Promise<OperationResult> => server.execute(request);
  const ok = (result: OperationResult): Resource[] => {
    assert.ok(result.ok, result.ok ? "" : `${result.error.code} ${result.error.rule}: ${result.error.message}`);
    const value = result.ok ? result.resources : null;
    return Array.isArray(value) ? value : value === null ? [] : [value as Resource];
  };
  ok(await exec({ operation: "create", collection: "@schema", resources: { _id: "people" }, params: { derive: true } }));
  const [person] = ok(await exec({ operation: "create", collection: "people", resources: { name: "P", company: { collection: "companies", id: "2" }, partners: { collection: "companies", ids: ["1", "2"] }, place: null } }));
  assert.deepEqual([relOf(person!.company), relOf(person!.partners), relOf(person!.place)], [
    { kind: "collection", value: { collection: "companies", id: "2" } },
    { kind: "collection", value: { collection: "companies", ids: ["1", "2"] } },
    null,
  ]);
  const refused = await exec({ operation: "create", collection: "people", resources: { name: "Q", company: { collection: "places", id: "2" } } });
  assert.ok(!refused.ok && refused.error.code === "INVALID_INPUT", refused.ok ? "accepted" : refused.error.message);
  const missing = await exec({ operation: "create", collection: "people", resources: { name: "Q", company: { collection: "companies", id: "7" } } });
  assert.ok(!missing.ok && missing.error.rule === "REL_VALIDATE", missing.ok ? "accepted" : missing.error.message);
  // No native query on a relation: the query fails as a whole (ruling: native or UNSUPPORTED).
  for (const text of ['{"company":{"collection":"companies","id":"2"}}', '{"company":null}', '{"partners.ids":"1"}']) {
    const listed = await exec({ operation: "list", collection: "people", query: { text } });
    assert.ok(!listed.ok && listed.error.code === "UNSUPPORTED", listed.ok ? `${text} answered` : listed.error.message);
  }
  // A relation Field is present in every Resource, so `exists` needs no query (D285).
  assert.equal(ok(await exec({ operation: "list", collection: "people", query: { text: '{"partners":{"@exists":true}}' } })).length, 1);
  assert.throws(() => provider.prepare({ kind: "find", collection: "people", key: KEY, filter: null, sort: [{ path: ["company"], direction: "asc" }], projection: null, page: { kind: "offset", offset: 0, limit: null }, count: false } as PrimitiveRequest, ctx), fails("UNSUPPORTED", "SORTING_TYPES"));
});

test("provision types a $rel Field as a relation to the target's data source, limited to one page for an id (D294, D306)", async () => {
  const { fake, provider, dataSource } = await setup();
  const testing = provider.testing!;
  assert.equal(await testing.provision("deals", [{ name: "a", company: one("c1"), partners: many(["c1", "c2"]) }, { name: "b", company: null }]), null);
  const properties = fake.dataSources.get(dataSource("deals"))!.properties;
  const relationOfProperty = (name: string): unknown => [...properties.values()].find((property) => property.name === name)?.relation;
  assert.deepEqual(relationOfProperty("company"), { dataSourceId: dataSource("companies"), limit: 1 });
  assert.deepEqual(relationOfProperty("partners"), { dataSourceId: dataSource("companies"), limit: null });
  const derived = (await provider.schema!.deriveSchema!("deals", {})) as { properties: Record<string, unknown> };
  assert.deepEqual(derived.properties.company, { dbType: "relation", type: ["object", "null"], estype: "rel", refCollection: "companies" });
  // A reference to a Collection with no database (itself included), or to two Collections, has no relation to make.
  assert.equal((await testing.provision("orphans", [{ company: new Rel({ collection: "missing", id: "1" }) }]))?.reason, "untypedValue");
  assert.equal((await testing.provision("trees", [{ parent: new Rel({ collection: "trees", id: "1" }) }]))?.reason, "untypedValue");
  assert.equal((await testing.provision("mixed", [{ ref: one("c1") }, { ref: new Rel({ collection: "places", id: "p" }) }]))?.reason, "mixedTypes");
  assert.equal((await testing.provision("shapes", [{ ref: one("c1") }, { ref: many(["c1"]) }]))?.reason, "mixedTypes");
});
