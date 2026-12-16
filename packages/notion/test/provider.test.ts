import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError, type Prepared, type PrimitiveRequest, type PrimitiveResult } from "@crud-api/core";
import { createCodec } from "@ecson/core";
import { conformance, createNotionProvider, type NotionProvider } from "../src/index.ts";
import { FakeNotion } from "./fake/notion.ts";

// The provider against the fake (D293): the primitives end to end, with the fake behaving as the probes recorded.

const { test } = harness(import.meta.url);
const codec = createCodec();
const ctx = { warn: () => undefined, codec };
const KEY = { kind: "id" as const };

async function setup(options: Partial<Parameters<typeof createNotionProvider>[0]> = {}): Promise<{ fake: FakeNotion; provider: NotionProvider; root: string }> {
  const fake = new FakeNotion({ resultCap: 50 });
  const root = fake.createRootPage();
  const provider = await createNotionProvider({ token: "t", parent: root, fetch: fake.fetch, requestsPerSecond: 10_000, testing: true, ...options });
  return { fake, provider, root };
}

async function run(provider: NotionProvider, request: PrimitiveRequest): Promise<PrimitiveResult> {
  const prepared: Prepared = provider.prepare(request, ctx);
  return provider.execute(prepared, ctx);
}

const insert = (collection: string, resources: Record<string, unknown>[]): PrimitiveRequest => ({ kind: "insert", collection, key: KEY, resources });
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

test("notion declares the CRUD Base spec", () => {
  assert.equal(conformance.spec, "crud-base");
  assert.equal(conformance.provider, "@crud-api/notion");
  assert.ok(Object.isFrozen(conformance));
});

test("createCollection creates a database with the reserved title, the ID column and the Metadata columns; listCollections lists it (D281)", async () => {
  const { fake, provider } = await setup();
  assert.equal(await provider.collection("items", {}), null);
  const info = await provider.createCollection("items", {});
  assert.deepEqual(info, { slug: "items", key: KEY, atomic: false });
  const dataSource = [...fake.dataSources.values()][0]!;
  assert.deepEqual(
    [...dataSource.properties.values()].map((p) => [p.name, p.type]),
    [
      ["_id", "title"],
      ["ID", "unique_id"],
      ["Created time", "created_time"],
      ["Created by", "created_by"],
      ["Last edited time", "last_edited_time"],
      ["Last edited by", "last_edited_by"],
      ["_meta.version", "number"],
      ["_meta.hash", "rich_text"],
      ["_meta.events", "rich_text"],
      ["_meta.status", "rich_text"],
      ["_meta.ancestor", "rich_text"],
      ["_meta.origin", "rich_text"],
    ],
  );
  assert.deepEqual(await provider.createCollection("items", {}), info); // idempotent
  assert.deepEqual(await provider.listCollections({}), ["items"]);
  assert.deepEqual(await provider.collection("items", {}), info);
  assert.equal(await provider.dropEmptyCollection("items", {}), true);
  assert.equal(await provider.collection("items", {}), null);
  assert.deepEqual(await provider.listCollections({}), []);
});

test("insert assigns Notion's IDs; findByIds keeps the request order and skips what does not exist; replace and remove (D284, D286)", async () => {
  const { fake, provider } = await setup();
  await provider.testing!.provision("items", [{ n: 1, s: "x", b: true, tags: ["a", "b"] }]);
  await provider.collection("items", {});
  const inserted = (await run(provider, insert("items", [{ n: 1, s: "x", b: true, tags: ["a"] }, { n: 2, s: "", b: false, tags: [] }]))) as Extract<PrimitiveResult, { kind: "insert" }>;
  assert.deepEqual(inserted.resources, [
    { _id: "1", n: 1, s: "x", b: true, tags: ["a"] },
    { _id: "2", n: 2, s: "", b: false, tags: [] },
  ]);
  const found = (await run(provider, { kind: "findByIds", collection: "items", key: KEY, ids: ["2", "9", "1", "x", "2"], projection: null })) as Extract<PrimitiveResult, { kind: "findByIds" }>;
  assert.deepEqual(found.resources.map((r) => r._id), ["2", "1"]);
  // A replace writes every property; an unchanged one sends no update (P15).
  const requests = fake.log.length;
  const same = (await run(provider, { kind: "replace", collection: "items", key: KEY, id: "1", resource: { n: 1, s: "x", b: true, tags: ["a"] } })) as Extract<PrimitiveResult, { kind: "replace" }>;
  assert.deepEqual(same.resource, { _id: "1", n: 1, s: "x", b: true, tags: ["a"] });
  assert.ok(!fake.log.slice(requests).some((entry) => entry.method === "PATCH"), "an unchanged replace sends no PATCH");
  const changed = (await run(provider, { kind: "replace", collection: "items", key: KEY, id: "1", resource: { _id: "1", n: 10, s: "y", b: false, tags: ["b"] } })) as Extract<PrimitiveResult, { kind: "replace" }>;
  assert.deepEqual(changed.resource, { _id: "1", n: 10, s: "y", b: false, tags: ["b"] });
  await assert.rejects(run(provider, { kind: "replace", collection: "items", key: KEY, id: "9", resource: { n: 1, s: "", b: false, tags: [] } }), (error: unknown) => error instanceof CrudError && error.code === "NOT_FOUND");
  assert.throws(() => provider.prepare({ kind: "replace", collection: "items", key: KEY, id: "1", resource: { _id: "2", n: 1 } }, ctx), TypeError);
  const removed = (await run(provider, { kind: "remove", collection: "items", key: KEY, ids: ["1", "9", "1"] })) as Extract<PrimitiveResult, { kind: "remove" }>;
  assert.equal(removed.removed, 1);
  const left = (await run(provider, find("items"))) as Extract<PrimitiveResult, { kind: "find" }>;
  assert.deepEqual(left.resources.map((r) => r._id), ["2"]);
  // A composite key is never Notion's.
  assert.throws(() => provider.prepare({ kind: "findByIds", collection: "items", key: { kind: "composite", paths: [["n"]] }, ids: ["1"], projection: null }, ctx), (error: unknown) => error instanceof CrudError && error.rule === "ID_COMP_KEY");
});

test("find: pages in ID order by default, native sorts only, offset and cursor pages, the Matched Count, the cap (D287)", async () => {
  const { provider } = await setup();
  await provider.testing!.provision("items", [{ n: 1, s: "x", b: true, d: new Date("2026-01-01T00:00:00.000Z") }]);
  await provider.collection("items", {});
  await run(provider, insert("items", [{ n: 2, s: "b", b: true }, { n: null, s: "a", b: false }, { n: 1, s: "c", b: false }]));
  const all = (await run(provider, find("items", { count: true }))) as Extract<PrimitiveResult, { kind: "find" }>;
  assert.deepEqual(all.resources.map((r) => r._id), ["1", "2", "3"]);
  assert.equal(all.matchedCount, 3);
  assert.deepEqual(all.resources[1], { _id: "2", n: null, s: "a", b: false, d: null });
  const desc = (await run(provider, find("items", { sort: [{ path: ["n"], direction: "desc" }] }))) as Extract<PrimitiveResult, { kind: "find" }>;
  assert.deepEqual(desc.resources.map((r) => r._id), ["1", "3", "2"]);
  const byCheckbox = (await run(provider, find("items", { sort: [{ path: ["b"], direction: "asc" }, { path: ["n"], direction: "desc" }] }))) as Extract<PrimitiveResult, { kind: "find" }>;
  assert.deepEqual(byCheckbox.resources.map((r) => r._id), ["3", "2", "1"]);
  // D301: the core's SORTING_DEFAULT key (`_id` ascending, last) is the ID column ascending.
  const withDefault = (await run(provider, find("items", { sort: [{ path: ["n"], direction: "desc" }, { path: ["_id"], direction: "asc" }] }))) as Extract<PrimitiveResult, { kind: "find" }>;
  assert.deepEqual(withDefault.resources.map((r) => r._id), ["1", "3", "2"]);
  const byId = (await run(provider, find("items", { sort: [{ path: ["_id"], direction: "asc" }] }))) as Extract<PrimitiveResult, { kind: "find" }>;
  assert.deepEqual(byId.resources.map((r) => r._id), ["1", "2", "3"]);
  for (const sort of [[{ path: ["n"], direction: "asc" as const }], [{ path: ["s"], direction: "asc" as const }], [{ path: ["_id"], direction: "desc" as const }], [{ path: ["_id"], direction: "asc" as const }, { path: ["b"], direction: "asc" as const }], [{ path: ["d"], direction: "desc" as const }], [{ path: ["n", "x"], direction: "desc" as const }]]) {
    assert.throws(() => provider.prepare(find("items", { sort }), ctx), (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && error.rule === "SORTING_TYPES");
  }
  // D302: a date compares as null or not null only.
  assert.throws(() => provider.prepare(find("items", { filter: { type: "condition", path: ["d"], op: "gt", operand: new Date("2026-01-01T00:00:00.000Z") } }), ctx), (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED");
  // Pages: an offset page and cursor pages agree with the whole listing.
  const second = (await run(provider, find("items", { page: { kind: "offset", offset: 1, limit: 1 }, count: true }))) as Extract<PrimitiveResult, { kind: "find" }>;
  assert.deepEqual(second.resources.map((r) => r._id), ["2"]);
  assert.equal(second.matchedCount, 3);
  assert.equal(second.nextCursor, undefined);
  const first = (await run(provider, find("items", { page: { kind: "cursor", cursor: null, limit: 2 } }))) as Extract<PrimitiveResult, { kind: "find" }>;
  assert.deepEqual(first.resources.map((r) => r._id), ["1", "2"]);
  assert.equal(typeof first.nextCursor, "string");
  const last = (await run(provider, find("items", { page: { kind: "cursor", cursor: first.nextCursor as string, limit: 2 } }))) as Extract<PrimitiveResult, { kind: "find" }>;
  assert.deepEqual(last.resources.map((r) => r._id), ["3"]);
  assert.equal(last.nextCursor, null);
  await assert.rejects(run(provider, find("items", { page: { kind: "cursor", cursor: "nope!", limit: 2 } })), (error: unknown) => error instanceof CrudError && error.code === "INVALID_INPUT");
  // The cap (the fake's is 50): a result cut off never answers.
  await run(provider, insert("items", Array.from({ length: 50 }, (_, i) => ({ n: i, s: "", b: false }))));
  await assert.rejects(run(provider, find("items", { page: { kind: "offset", offset: 0, limit: 1 } })), (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && /10,000/.test(error.message));
});

test("values Notion cannot hold fail in prepare, before any request; a changed data source fails the write (D282, D281)", async () => {
  const { fake, provider } = await setup();
  await provider.testing!.provision("items", [{ n: 1, s: "x" }]);
  await provider.collection("items", {});
  const requests = fake.log.length;
  for (const resource of [{ n: "1", s: "" }, { n: 1, s: null }, { n: -0, s: "" }, { n: 1, s: "a\rb" }, { n: 1, s: "", extra: true }, { n: 1, s: "", "_meta.version": 2 }]) {
    assert.throws(() => provider.prepare(insert("items", [resource]), ctx), (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && error.rule === "REPR_NATIVE_STORAGE");
  }
  assert.equal(fake.log.length, requests, "no request for a refused value");
  // A property retyped in Notion between prepare and execute: Notion refuses the write, nothing is coerced (P11).
  const prepared = provider.prepare(insert("items", [{ n: 1, s: "x" }]), ctx);
  const dataSource = [...fake.dataSources.values()][0]!;
  const n = [...dataSource.properties.values()].find((p) => p.name === "n")!;
  n.type = "rich_text";
  await assert.rejects(provider.execute(prepared, ctx), /changed since the request was prepared/);
  assert.equal([...fake.pages.values()].filter((p) => "data_source_id" in p.parent && p.parent.data_source_id === dataSource.id).length, 0);
});

test("_meta lives in the _meta.* properties; a Collection without them names them and the setup command (D288, D296)", async () => {
  const { fake, provider } = await setup();
  await provider.testing!.provision("items", [{ n: 1 }]);
  await provider.collection("items", {});
  const meta = { version: 1, hash: "h", events: { created: { timestamp: new Date("2026-12-14T16:29:00.000Z"), author: "ana" } } };
  const inserted = (await run(provider, insert("items", [{ n: 1, _meta: meta }]))) as Extract<PrimitiveResult, { kind: "insert" }>;
  const stored = inserted.resources[0]!._meta as { version: number; hash: string; events: Record<string, { timestamp: Date; author: string }> };
  assert.equal(stored.version, 1);
  assert.equal(stored.hash, "h");
  assert.equal(stored.events.created!.author, "00000000-0000-4000-8000-00000000b0b0");
  assert.ok(stored.events.created!.timestamp instanceof Date);
  assert.ok(stored.events.updated !== undefined, "updated comes from the page's last edited time");
  // Without the columns: an error naming every missing column and the command; autoSetup adds them.
  const bare = new FakeNotion();
  const root = bare.createRootPage();
  const plain = await createNotionProvider({ token: "t", parent: root, fetch: bare.fetch, requestsPerSecond: 10_000, metadataColumns: false, testing: true });
  await plain.createCollection("items", {});
  await plain.collection("items", {});
  assert.throws(() => plain.prepare(insert("items", [{ _meta: meta }]), ctx), (error: unknown) => error instanceof CrudError && /"Created time" \(created_time\).*"_meta\.events" \(rich_text\).*crud-api-notion setup/.test(error.message));
  const auto = await createNotionProvider({ token: "t", parent: root, fetch: bare.fetch, requestsPerSecond: 10_000, autoSetup: true });
  await auto.collection("items", {});
  const properties = [...[...bare.dataSources.values()][0]!.properties.values()].map((p) => p.name);
  assert.ok(properties.includes("_meta.events") && properties.includes("ID"), properties.join(","));
  void fake;
});

test("system Collections: documents in page bodies, created on the first write, read as empty before (D289)", async () => {
  const { fake, provider } = await setup();
  assert.deepEqual(await provider.collection("@schema", {}), { slug: "@schema", key: KEY, atomic: false });
  assert.deepEqual(await run(provider, find("@schema", { count: true })), { kind: "find", resources: [], matchedCount: 0 });
  assert.deepEqual(await run(provider, { kind: "findByIds", collection: "@schema", key: KEY, ids: ["items"], projection: null }), { kind: "findByIds", resources: [] });
  const document = { _id: "items", validation: "strict", schema: { type: "object", properties: { n: { type: "number" } } }, _meta: { version: 1, hash: "x", events: {} } };
  assert.deepEqual(await run(provider, insert("@schema", [document])), { kind: "insert", resources: [document] });
  assert.deepEqual(await provider.listCollections({}), []);
  assert.deepEqual(await run(provider, { kind: "findByIds", collection: "@schema", key: KEY, ids: ["items", "Items"], projection: null }), { kind: "findByIds", resources: [document] });
  const replaced = { ...document, validation: "lenient", _meta: { version: 2, hash: "y", events: {} } };
  assert.deepEqual(await run(provider, { kind: "replace", collection: "@schema", key: KEY, id: "items", resource: replaced }), { kind: "replace", resource: replaced });
  assert.deepEqual(await run(provider, find("@schema")), { kind: "find", resources: [replaced] });
  assert.deepEqual(await run(provider, { kind: "remove", collection: "@schema", key: KEY, ids: ["items"] }), { kind: "remove", removed: 1 });
  assert.deepEqual(await run(provider, find("@schema")), { kind: "find", resources: [] });
  // The database holds the title (the document ID) and the block property; the body holds the JSON.
  const database = [...fake.databases.values()].find((d) => d.title === "@schema");
  assert.ok(database !== undefined);
  assert.throws(() => provider.prepare(find("@nope"), ctx), (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED");
});

test("failWrites undoes the written page (WRITE_PARTIAL simulation); implicit creation makes the database on the first insert", async () => {
  const { fake, provider } = await setup({ implicitCollections: true, failWrites: (request, resource) => (request.kind === "insert" && resource.n === 2 ? new CrudError("INVALID_INPUT", "no 2") : undefined) });
  assert.equal(await provider.collection("fresh", {}), null);
  const prepared = provider.prepare(insert("fresh", [{}]), ctx); // the core prepares before creating (D51)
  await provider.createCollection("fresh", {});
  assert.deepEqual(await provider.execute(prepared, ctx), { kind: "insert", resources: [{ _id: "1" }] });
  await provider.testing!.provision("items", [{ n: 1 }]);
  await provider.collection("items", {});
  await assert.rejects(run(provider, insert("items", [{ n: 2 }])), /no 2/);
  const dataSource = [...fake.dataSources.values()].find((d) => d.title === "items")!;
  assert.deepEqual([...fake.pages.values()].filter((p) => "data_source_id" in p.parent && p.parent.data_source_id === dataSource.id).map((p) => p.in_trash), [true]);
});

test("the testing harness: seed, snapshot, inspectNative, provision reasons (D294)", async () => {
  const { provider } = await setup();
  const testing = provider.testing!;
  assert.equal(await testing.snapshot("items"), undefined);
  assert.equal(await testing.provision("items", [{ n: 1, s: "x", when: codec.decode({ $plaindate: "2026-01-01" }) }, { n: null, s: "" }]), null);
  await testing.seed("items", [{ n: 1, s: "x" }, { n: 2, s: "y" }]);
  assert.deepEqual(await testing.snapshot("items"), [
    { _id: "1", n: 1, s: "x", when: null },
    { _id: "2", n: 2, s: "y", when: null },
  ]);
  await testing.seed("items", [{ _id: "2", n: 3, s: "z" }]); // an existing ID is replaced
  assert.deepEqual((await testing.snapshot("items"))?.[1], { _id: "2", n: 3, s: "z", when: null });
  await assert.rejects(testing.seed("items", [{ _id: "a", n: 1, s: "" }]), /not one Notion assigned/);
  assert.deepEqual(await testing.inspectNative("items", "1", ["n"]), { ecsonTag: null, nativeType: "number" });
  assert.deepEqual(await testing.inspectNative("items", "1", ["_id"]), { ecsonTag: null, nativeType: "unique_id" });
  await assert.rejects(testing.inspectNative("items", "1", ["nope"]), /no value at nope/);
  for (const [resources, reason] of [
    [[{ x: 1 }, { x: "a" }], "mixedTypes"],
    [[{ x: { a: 1 } }], "nestedValue"],
    [[{ x: [1] }], "nonStringArray"],
    [[{ x: ["a", "a"] }], "nonStringArray"],
    [[{ x: 5n }], "untypedValue"],
    [[{ x: new Date("2026-01-01T00:00:01Z") }], "untypedValue"],
    [[{ x: "a".repeat(200_001) }], "longText"],
    [[{ "_meta.version": 1 }], "fieldName"],
    [[{ "": 1 }], "fieldName"],
  ] as const) {
    const skip = await testing.provision(`c-${reason}-${Math.random()}`, resources as never);
    assert.equal(skip?.reason, reason, String(Object.keys(resources[0]!)));
  }
  assert.equal((await testing.provision("comp", [{ a: 1 }], { key: { kind: "composite", paths: [["a"]] } }))?.reason, "compositeKey");
  assert.equal(await testing.provision("@schema", []), null);
  await testing.seed("@schema", [{ _id: "items", schema: {} }]);
  assert.deepEqual(await testing.snapshot("@schema"), [{ _id: "items", schema: {} }]);
  assert.deepEqual(await testing.snapshot("@operations"), []);
});
