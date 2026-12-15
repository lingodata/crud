import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError, type Prepared, type PrimitiveRequest, type PrimitiveResult, type Resource } from "@crud-api/core";
import { createCodec } from "@ecson/core";
import { createNotionProvider, type NotionProvider } from "../src/index.ts";
import { cleanup, client, runPage, skipReason } from "./support.ts";

// The provider against real Notion (D293): what the fake cannot prove. Everything lives under one run page of the
// shared test database, trashed at the end. Economical: one database per concern, a few pages each.

const { test, timedTest } = harness(import.meta.url);
const live = skipReason === undefined ? timedTest : (name: string, _timeout: number, fn: () => Promise<void>) => test.skip(name, fn);
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;
const codec = createCodec();
const ctx = { warn: () => undefined, codec };
const KEY = { kind: "id" as const };

async function run(provider: NotionProvider, request: PrimitiveRequest): Promise<PrimitiveResult> {
  const prepared: Prepared = provider.prepare(request, ctx);
  return provider.execute(prepared, ctx);
}

const find = (collection: string, extra: Partial<Extract<PrimitiveRequest, { kind: "find" }>> = {}): PrimitiveRequest => ({
  kind: "find",
  collection,
  key: KEY,
  filter: null,
  sort: [],
  projection: null,
  page: { kind: "offset", offset: 0, limit: null },
  count: false,
  ...extra,
});

live(`live: a Collection created under the run page: insert, read, sort, replace, remove, _meta${suffix}`, 300_000, async () => {
  const on = client();
  const page = await runPage(on, "provider");
  try {
    const provider = await createNotionProvider({ token: process.env.NOTION_TOKEN as string, parent: page.id, requestsPerSecond: 2.5, testing: true });
    assert.equal(await provider.collection("items", {}), null);
    const skip = await provider.testing!.provision("items", [{ n: 1, s: "x", b: true, tags: ["a", "b"], when: new Date("2026-01-01T10:00:00.000Z"), day: codec.decode({ $plaindate: "2026-01-02" }), site: "https://example.com" }]);
    assert.equal(skip, null);
    assert.deepEqual(await provider.collection("items", {}), { slug: "items", key: KEY, atomic: false });
    assert.deepEqual(await provider.listCollections({}), ["items"]);
    const meta = { version: 1, hash: "abc", events: { created: { timestamp: new Date("2026-12-14T16:29:00.000Z"), author: "ana", comments: "c" } } };
    const inserted = (await run(provider, {
      kind: "insert",
      collection: "items",
      key: KEY,
      resources: [{ n: 1.5, s: "héllo 😀  ", b: true, tags: ["b", "a"], when: new Date("2026-01-01T10:00:00.000Z"), day: codec.decode({ $plaindate: "2026-01-02" }), site: "https://example.com", _meta: meta }],
    })) as Extract<PrimitiveResult, { kind: "insert" }>;
    const first = inserted.resources[0]!;
    assert.equal(first._id, "1");
    assert.deepEqual({ ...first, _meta: undefined }, { _id: "1", n: 1.5, s: "héllo 😀  ", b: true, tags: ["b", "a"], when: new Date("2026-01-01T10:00:00.000Z"), day: codec.decode({ $plaindate: "2026-01-02" }), site: "https://example.com", _meta: undefined });
    const storedMeta = first._meta as { version: number; hash: string; events: Record<string, { timestamp: Date; author?: string; comments?: string }> };
    assert.equal(storedMeta.version, 1);
    assert.equal(storedMeta.hash, "abc");
    assert.equal(storedMeta.events.created!.comments, "c");
    assert.equal(storedMeta.events.created!.timestamp.getUTCSeconds(), 0, "Notion keeps the minute");
    assert.ok(typeof storedMeta.events.created!.author === "string" && storedMeta.events.created!.author.length > 0, "the author is the integration's user");
    assert.ok(storedMeta.events.updated!.timestamp instanceof Date);
    // Empty values read back as D285 says; a second page gets the next ID.
    const second = (await run(provider, { kind: "insert", collection: "items", key: KEY, resources: [{ n: null, s: "", b: false, tags: [] }] })) as Extract<PrimitiveResult, { kind: "insert" }>;
    assert.deepEqual(second.resources[0], { _id: "2", n: null, s: "", b: false, tags: [], when: null, day: null, site: "" }); // `site` was provisioned as rich_text
    // Reads by ID, in request order; the whole listing in ID order; a native sort.
    const found = (await run(provider, { kind: "findByIds", collection: "items", key: KEY, ids: ["2", "7", "1"], projection: null })) as Extract<PrimitiveResult, { kind: "findByIds" }>;
    assert.deepEqual(found.resources.map((r) => r._id), ["2", "1"]);
    const all = (await run(provider, find("items", { count: true, page: { kind: "offset", offset: 0, limit: 1 } }))) as Extract<PrimitiveResult, { kind: "find" }>;
    assert.deepEqual(all.resources.map((r) => r._id), ["1"]);
    assert.equal(all.matchedCount, 2);
    const desc = (await run(provider, find("items", { sort: [{ path: ["n"], direction: "desc" }] }))) as Extract<PrimitiveResult, { kind: "find" }>;
    assert.deepEqual(desc.resources.map((r) => r._id), ["1", "2"]);
    // Replace: unchanged skips the update (P15), changed writes every property.
    // "Unchanged" compares the whole Resource, `_meta` included (the native events are part of it): the stored one is replaced with itself.
    const stored = found.resources[0] as Resource;
    const sent = () => provider.client.requests - provider.client.retries;
    const before = sent();
    const same = (await run(provider, { kind: "replace", collection: "items", key: KEY, id: "2", resource: stored })) as Extract<PrimitiveResult, { kind: "replace" }>;
    assert.equal(sent() - before, 1, "an unchanged replace costs the lookup only");
    assert.deepEqual(same.resource, stored);
    const changed = (await run(provider, { kind: "replace", collection: "items", key: KEY, id: "2", resource: { n: 3, s: "z", b: true, tags: ["a"] } })) as Extract<PrimitiveResult, { kind: "replace" }>;
    assert.deepEqual(changed.resource, { _id: "2", n: 3, s: "z", b: true, tags: ["a"], when: null, day: null, site: "" });
    await assert.rejects(run(provider, { kind: "replace", collection: "items", key: KEY, id: "9", resource: { n: 1 } }), (error: unknown) => error instanceof CrudError && error.code === "NOT_FOUND");
    // Values Notion would coerce never reach it.
    assert.throws(() => provider.prepare({ kind: "insert", collection: "items", key: KEY, resources: [{ n: 1, s: "a\rb" }] }, ctx), (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED");
    // Remove, then the snapshot and inspectNative of the harness.
    const removed = (await run(provider, { kind: "remove", collection: "items", key: KEY, ids: ["1", "9"] })) as Extract<PrimitiveResult, { kind: "remove" }>;
    assert.equal(removed.removed, 1);
    assert.deepEqual((await provider.testing!.snapshot("items"))?.map((r) => r._id), ["2"]);
    assert.deepEqual(await provider.testing!.inspectNative("items", "2", ["tags"]), { ecsonTag: null, nativeType: "multi_select" });
    // The system Collection: a document in the page body, found by its ID exactly.
    const document = { _id: "items", validation: "strict", schema: { type: "object" }, _meta: { version: 1, hash: "x", events: {} } };
    assert.deepEqual(await run(provider, { kind: "insert", collection: "@schema", key: KEY, resources: [document] }), { kind: "insert", resources: [document] });
    assert.deepEqual(await run(provider, { kind: "findByIds", collection: "@schema", key: KEY, ids: ["Items", "items"], projection: null }), { kind: "findByIds", resources: [document] });
    const replaced = { ...document, validation: "lenient" };
    assert.deepEqual(await run(provider, { kind: "replace", collection: "@schema", key: KEY, id: "items", resource: replaced }), { kind: "replace", resource: replaced });
    assert.deepEqual(await run(provider, find("@schema")), { kind: "find", resources: [replaced] });
    assert.deepEqual(await provider.listCollections({}), ["items"]);
    assert.equal(await provider.dropEmptyCollection("items", {}), false, "a database with the case's columns is the user's");
    console.log(`live: ${provider.client.requests} requests, ${provider.client.retries} retries`);
  } finally {
    await page.trash();
  }
});

live(`live: cleanup of the run pages${suffix}`, 60_000, async () => {
  await cleanup();
});
