import { createCrudServer, type OperationRequest, type OperationResult, type Resource, type ResultMeta } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { Rel } from "@ecson/core";
import { condition } from "@unquery/core";
import { assert, harness } from "../../../test-support/harness.ts";
import { base64url, crc32, metadata, metaHash } from "../src/index.ts";

const { describe, test } = harness(import.meta.url);

const NOW = Date.UTC(2026, 10, 1, 10, 0, 0);
const LATER = Date.UTC(2026, 10, 4, 15, 30, 0);

function setup(seed: Resource[] = [], options: Parameters<typeof metadata>[0] = {}, memory: Parameters<typeof createMemoryProvider>[0] = {}) {
  const provider = createMemoryProvider(memory);
  provider.testing.seed("items", seed);
  let now = NOW;
  const server = createCrudServer({ provider, extensions: [metadata(options)], clock: () => now });
  return {
    exec: (request: OperationRequest) => server.execute(request),
    at: (ms: number) => {
      now = ms;
    },
    stored: (id: string) => (provider.testing.snapshot("items") ?? []).find((r) => r._id === id),
  };
}

function ok(result: OperationResult): { resources: Resource[] | Resource | null; meta: ResultMeta } {
  if (!result.ok) throw new assert.AssertionError({ message: `expected success, got ${result.error.code} (${result.error.rule}): ${result.error.message}` });
  return result;
}
function one(result: OperationResult): { resource: Resource; meta: ResultMeta } {
  const r = ok(result);
  const resource = Array.isArray(r.resources) ? r.resources[0] : r.resources;
  return { resource: resource as Resource, meta: r.meta };
}
function failed(result: OperationResult, code: string, rule?: string) {
  if (result.ok) throw new assert.AssertionError({ message: `expected ${code}, got success` });
  assert.equal(result.error.code, code, result.error.message);
  if (rule !== undefined) assert.equal(result.error.rule, rule);
  return result;
}
const ignored = (meta: ResultMeta) => meta.warnings.filter((w) => w.code === "META_IGNORED").map((w) => w.field);
const meta = (r: Resource) => r._meta as Record<string, unknown> & { events: Record<string, Record<string, unknown>> };
const merge = (doc: unknown) => ({ type: "merge-patch" as const, doc });

describe("hash (META_DOC_HASH, D119)", () => {
  test("CRC-32/ISO-HDLC check value and base64url", () => {
    assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
    assert.equal(base64url(new Uint8Array([0xe5, 0xf5, 0x89, 0xe8])), "5fWJ6A");
    assert.equal(base64url(new Uint8Array([0xff])), "_w");
    assert.equal(base64url(new Uint8Array([0xfb, 0xff])), "-_8");
  });
  test("the example of the specification", () => {
    assert.equal(metaHash({ _id: "x", name: "Ana", total: 10 }), "5fWJ6A");
    assert.equal(metaHash({ total: 10, name: "Ana", _meta: { version: 3 } }), "5fWJ6A");
  });
  test("typed values hash in canonical ECSON", () => {
    assert.notEqual(metaHash({ at: new Date(0) }), metaHash({ at: { $date: "1970-01-01T00:00:00.000Z" } }));
  });
});

describe("create (META_FIELD, META_DOC_VERSION, META_EVENT_CREATED, META_EVENT_AUTHOR)", () => {
  test("version 1, hash and created event with the principal as author", async () => {
    const s = setup();
    const { resource, meta: m } = one(await s.exec({ operation: "create", collection: "items", resources: { _id: "a", name: "Ana", total: 10 }, meta: { principal: "gustavo@example.com" } }));
    assert.deepEqual(resource._meta, { version: 1, hash: "5fWJ6A", events: { created: { timestamp: new Date(NOW), author: "gustavo@example.com" } } });
    assert.deepEqual(m.reserved, { _meta: resource._meta });
    assert.deepEqual(m.warnings, []);
  });
  test("no author without a string principal; a custom author function", async () => {
    const s = setup();
    const { resource } = one(await s.exec({ operation: "create", collection: "items", resources: { _id: "a" }, meta: { principal: { id: 7 } } }));
    assert.deepEqual(meta(resource).events.created, { timestamp: new Date(NOW) });
    const t = setup([], { author: (p) => `user-${(p as { id: number }).id}` });
    const r = one(await t.exec({ operation: "create", collection: "items", resources: { _id: "a" }, meta: { principal: { id: 7 } } }));
    assert.equal(meta(r.resource).events.created?.author, "user-7");
  });
  test("META_SERVER_MANAGED: version, hash, unknown members and other events are ignored", async () => {
    const s = setup();
    const { resource, meta: m } = one(
      await s.exec({
        operation: "create",
        collection: "items",
        resources: { _id: "a", _meta: { version: 9, hash: "x", foo: 1, events: { created: { timestamp: new Date(0), comments: "first" }, updated: { timestamp: new Date(0) } } } },
      }),
    );
    assert.deepEqual(ignored(m).sort(), ["_meta.events.created.timestamp", "_meta.events.updated", "_meta.foo", "_meta.hash", "_meta.version"]);
    assert.deepEqual(meta(resource).events, { created: { timestamp: new Date(NOW), comments: "first" } });
    assert.equal(meta(resource).version, 1);
  });
  test("a _meta that is not an object is ignored", async () => {
    const s = setup();
    const { resource, meta: m } = one(await s.exec({ operation: "create", collection: "items", resources: { _id: "a", _meta: 5 } }));
    assert.deepEqual(ignored(m), ["_meta"]);
    assert.equal(meta(resource).version, 1);
  });
  test("status, ancestor and origin on create (META_STATUS, META_STATUS_EVENT, META_ANCESTOR, META_ORIGIN)", async () => {
    const s = setup();
    const ancestor = new Rel({ collection: "items", id: "z" });
    const origin = new Rel("https://pipedrive.com/contacts/123");
    const { resource, meta: m } = one(
      await s.exec({ operation: "create", collection: "items", resources: { _id: "a", _meta: { status: "draft", ancestor, origin, events: { draft: { reason: "import" } } } } }),
    );
    assert.deepEqual(m.warnings, []);
    const x = meta(resource);
    assert.equal(x.status, "draft");
    assert.deepEqual(x.events.draft, { timestamp: new Date(NOW), reason: "import" });
    assert.ok(x.ancestor instanceof Rel && (x.ancestor as Rel).kind === "collection");
    assert.ok(x.origin instanceof Rel);
  });
  test("wrong types fail with INVALID_INPUT", async () => {
    const s = setup();
    failed(await s.exec({ operation: "create", collection: "items", resources: { _meta: { status: 3 } } }), "INVALID_INPUT", "META_STATUS");
    failed(await s.exec({ operation: "create", collection: "items", resources: { _meta: { status: "created" } } }), "INVALID_INPUT", "META_STATUS");
    failed(await s.exec({ operation: "create", collection: "items", resources: { _meta: { status: "$x" } } }), "INVALID_INPUT", "META_STATUS");
    failed(await s.exec({ operation: "create", collection: "items", resources: { _meta: { ancestor: new Rel("https://x.y/") } } }), "INVALID_INPUT", "META_ANCESTOR");
    failed(await s.exec({ operation: "create", collection: "items", resources: { _meta: { origin: "https://x.y/" } } }), "INVALID_INPUT", "META_ORIGIN");
    failed(await s.exec({ operation: "create", collection: "items", resources: { _meta: { events: { created: { comments: 1 } } } } }), "INVALID_INPUT", "META_EVENT_COMMENTS");
  });
});

describe("writes on existing Resources (META_DOC_VERSION, META_EVENT_UPDATED, D118, D121)", () => {
  async function created() {
    const s = setup();
    one(await s.exec({ operation: "create", collection: "items", resources: { _id: "a", name: "Ana", _meta: { status: "draft" } }, meta: { principal: "gustavo@example.com" } }));
    s.at(LATER);
    return s;
  }
  test("patch: version + 1, new hash, updated event with comments, created kept", async () => {
    const s = await created();
    const { resource, meta: m } = one(
      await s.exec({ operation: "patchById", collection: "items", id: "a", patch: merge({ name: "Bia", _meta: { events: { updated: { comments: "Fix name" } } } }), meta: { principal: "thamirys@example.com" } }),
    );
    assert.deepEqual(m.warnings, []);
    const x = meta(resource);
    assert.equal(x.version, 2);
    assert.equal(x.hash, metaHash({ name: "Bia" }));
    assert.deepEqual(x.events.created, { timestamp: new Date(NOW), author: "gustavo@example.com" });
    assert.deepEqual(x.events.updated, { timestamp: new Date(LATER), author: "thamirys@example.com", comments: "Fix name" });
    assert.equal(x.status, "draft");
  });
  test("a replacement echoing the stored _meta reports nothing; the version still grows", async () => {
    const s = await created();
    const current = s.stored("a") as Resource;
    const { resource, meta: m } = one(await s.exec({ operation: "replaceById", collection: "items", id: "a", resource: { ...current, name: "Bia" } }));
    assert.deepEqual(m.warnings, []);
    assert.equal(meta(resource).version, 2);
    assert.equal(meta(resource).status, "draft");
  });
  test("a replacement without _meta keeps status and provenance", async () => {
    const s = await created();
    const { resource } = one(await s.exec({ operation: "replaceById", collection: "items", id: "a", resource: { _id: "a", name: "Bia" } }));
    assert.equal(meta(resource).status, "draft");
    assert.ok(meta(resource).events.created);
  });
  test("changing version, events or provenance is ignored on patch", async () => {
    const s = await created();
    const { resource, meta: m } = one(
      await s.exec({
        operation: "patchById",
        collection: "items",
        id: "a",
        patch: merge({ name: "Bia", _meta: { version: 40, origin: new Rel("https://x.y/"), events: { created: null, updated: { author: "me" } } } }),
      }),
    );
    assert.deepEqual(ignored(m).sort(), ["_meta.events.created", "_meta.events.updated.author", "_meta.origin", "_meta.version"]);
    assert.equal(meta(resource).version, 2);
    assert.equal(meta(resource).origin, undefined);
    assert.ok(meta(resource).events.created);
  });
  test("an unchanged write keeps _meta as stored; comments sent then are ignored (D121)", async () => {
    const s = await created();
    const before = s.stored("a") as Resource;
    const { resource, meta: m } = one(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: merge({ name: "Ana", _meta: { events: { updated: { comments: "x" } } } }) }));
    assert.deepEqual(resource._meta, before._meta);
    assert.deepEqual(ignored(m), ["_meta.events.updated"]);
    assert.equal(m.modifiedCount, 1);
  });
  test("status change records its event and replaces an earlier one; removing it records nothing", async () => {
    const s = await created();
    let r = one(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: merge({ _meta: { status: "published", events: { published: { reason: "review" } } } }) })).resource;
    assert.equal(meta(r).status, "published");
    assert.deepEqual(meta(r).events.published, { timestamp: new Date(LATER), reason: "review" });
    assert.ok(meta(r).events.updated, "a status change is a change");
    s.at(LATER + 1000);
    r = one(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: merge({ _meta: { status: "draft" } }) })).resource;
    assert.deepEqual(meta(r).events.draft, { timestamp: new Date(LATER + 1000) });
    assert.deepEqual(meta(r).events.published, { timestamp: new Date(LATER), reason: "review" });
    r = one(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: merge({ _meta: { status: null } }) })).resource;
    assert.equal(meta(r).status, undefined);
    assert.equal(meta(r).version, 4);
  });
  test("a patch replacing _meta with a non-object is ignored as a whole", async () => {
    const s = await created();
    const { resource, meta: m } = one(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: merge({ name: "Bia", _meta: 7 }) }));
    assert.deepEqual(ignored(m), ["_meta"]);
    assert.equal(meta(resource).status, "draft");
    assert.equal(meta(resource).version, 2);
    assert.ok(meta(resource).events.created);
  });
  test("wrong types from a patch fail with INVALID_PATCH", async () => {
    const s = await created();
    failed(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: merge({ _meta: { status: 1 } }) }), "INVALID_PATCH", "META_STATUS");
  });
  test("a Resource without _meta: first change gives version 1 and no created event", async () => {
    const s = setup([{ _id: "a", n: 1 }]);
    const { resource } = one(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: merge({ n: 2 }) }));
    assert.equal(meta(resource).version, 1);
    assert.deepEqual(Object.keys(meta(resource).events), ["updated"]);
  });
  test("patch by query reports an ignored member once", async () => {
    const s = setup([
      { _id: "a", n: 1 },
      { _id: "b", n: 1 },
    ]);
    const r = ok(await s.exec({ operation: "patchByQuery", collection: "items", query: { filter: condition(["n"], "eq", 1) }, patch: merge({ m: 1, _meta: { version: 5 } }) }));
    assert.deepEqual(ignored(r.meta), ["_meta.version"]);
  });
  test("upsert creates with version 1 and accepts provenance", async () => {
    const s = setup();
    const { resource, meta: m } = one(await s.exec({ operation: "replaceById", collection: "items", id: "n", resource: { _id: "n", _meta: { origin: new Rel("https://x.y/") } } }));
    assert.equal(m.upserted, true);
    assert.equal(meta(resource).version, 1);
    assert.ok(meta(resource).events.created);
    assert.ok(meta(resource).origin instanceof Rel);
  });
});

describe("review findings (D128)", () => {
  test("the hash describes the Resource as stored: a downgraded value hashes in its plain form", async () => {
    const s = setup([], {}, { nativeTypes: ["$date", "$rel"] });
    const { resource, meta: m } = one(await s.exec({ operation: "create", collection: "items", resources: { _id: "a", tags: new Set(["x"]) } }));
    assert.deepEqual(m.warnings.map((w) => w.code), ["TYPE_DOWNGRADED"]);
    assert.equal(meta(resource).hash, metaHash({ tags: ["x"] }));
    one(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: merge({ n: 1 }), params: { ifMatch: meta(resource).hash as string } }));
    const again = one(await s.exec({ operation: "replaceById", collection: "items", id: "a", resource: { _id: "a", tags: new Set(["x"]), n: 1 } }));
    assert.equal(meta(again.resource).version, 2, "the same content as stored is not a change");
  });
  test("a patch that sends a value equal to the stored one still sends it", async () => {
    const s = setup();
    one(await s.exec({ operation: "create", collection: "items", resources: { _id: "a", n: 1 } }));
    one(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: merge({ n: 2, _meta: { events: { updated: { comments: "Fix" } } } }) }));
    const { resource, meta: m } = one(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: merge({ n: 3, _meta: { version: 2, events: { updated: { comments: "Fix" } } } }) }));
    assert.equal(meta(resource).events.updated?.comments, "Fix");
    assert.deepEqual(ignored(m), ["_meta.version"], "a value the patch touched is sent, even when equal");
  });
  test("a clone patch may set the status the source has", async () => {
    const s = setup();
    one(await s.exec({ operation: "create", collection: "items", resources: { _id: "a", _meta: { status: "published" } } }));
    const { resource } = one(await s.exec({ operation: "clone", collection: "items", id: "a", newId: "b", patch: merge({ _meta: { status: "published" } }) }));
    assert.equal(meta(resource).status, "published");
    assert.ok(meta(resource).events.published);
  });
  test("a JSON Patch touching a member reports it; one left untouched by a parent replacement is not sent", async () => {
    const s = setup();
    one(await s.exec({ operation: "create", collection: "items", resources: { _id: "a", n: 1 } }));
    const stored = (s.stored("a") as Resource)._meta as Record<string, unknown>;
    const r = one(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: { type: "json-patch", ops: [{ op: "replace", path: "/_meta", value: { ...stored, status: "draft" } }, { op: "replace", path: "/n", value: 2 }] } }));
    assert.deepEqual(r.meta.warnings, []);
    assert.equal(meta(r.resource).status, "draft");
  });
  test("a status named __proto__ is an own event", async () => {
    const s = setup();
    const { resource } = one(await s.exec({ operation: "create", collection: "items", resources: { _id: "a", _meta: { status: "__proto__" } } }));
    const events = meta(resource).events;
    assert.ok(Object.hasOwn(events, "__proto__"));
    assert.equal(Object.getPrototypeOf(events), Object.prototype);
  });
  test("_meta.__proto__ sent by the Client is reported", async () => {
    const s = setup();
    const r = one(await s.exec({ operation: "create", collection: "items", resources: JSON.parse('{"_id":"a","_meta":{"__proto__":{}}}') as Resource }));
    assert.deepEqual(ignored(r.meta), ["_meta.__proto__"]);
  });
});

describe("clone (META_ANCESTOR, D122)", () => {
  test("a new _meta with the ancestor; status and origin are not copied", async () => {
    const s = setup();
    one(await s.exec({ operation: "create", collection: "items", resources: { _id: "a", name: "Ana", _meta: { status: "published", origin: new Rel("https://x.y/") } } }));
    s.at(LATER);
    const { resource, meta: m } = one(await s.exec({ operation: "clone", collection: "items", id: "a", newId: "b" }));
    assert.deepEqual(m.warnings, []);
    const x = meta(resource);
    assert.equal(x.version, 1);
    assert.equal(x.hash, metaHash({ name: "Ana" }));
    assert.deepEqual(Object.keys(x.events), ["created"]);
    assert.deepEqual(x.events.created, { timestamp: new Date(LATER) });
    assert.deepEqual((x.ancestor as Rel).value, { collection: "items", id: "a" });
    assert.equal(x.status, undefined);
    assert.equal(x.origin, undefined);
  });
  test("a clone patch may set the status and the created comments; the ancestor stays the Server's", async () => {
    const s = setup([{ _id: "a", n: 1 }]);
    const { resource, meta: m } = one(
      await s.exec({ operation: "clone", collection: "items", id: "a", patch: merge({ _meta: { status: "draft", ancestor: new Rel({ collection: "x", id: "y" }), events: { created: { comments: "copy" } } } }) }),
    );
    assert.deepEqual(ignored(m), ["_meta.ancestor"]);
    assert.equal(meta(resource).status, "draft");
    assert.equal(meta(resource).events.created?.comments, "copy");
    assert.deepEqual((meta(resource).ancestor as Rel).value, { collection: "items", id: "a" });
  });
});

describe("conditional writes (META_DOC_CONDITIONAL, D120)", () => {
  const hash = metaHash({ name: "Ana" });
  test("matching hash writes; another fails with nothing written", async () => {
    const s = setup([{ _id: "a", name: "Ana" }]);
    failed(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: merge({ name: "B" }), params: { ifMatch: "AAAAAA" } }), "PRECONDITION_FAILED", "META_DOC_CONDITIONAL");
    assert.equal(s.stored("a")?.name, "Ana");
    one(await s.exec({ operation: "patchById", collection: "items", id: "a", patch: merge({ name: "B" }), params: { ifMatch: ["AAAAAA", hash] } }));
    assert.equal(s.stored("a")?.name, "B");
  });
  test("a missing Resource fails PRECONDITION_FAILED, not NOT_FOUND nor an upsert", async () => {
    const s = setup();
    failed(await s.exec({ operation: "deleteById", collection: "items", id: "z", params: { ifMatch: hash } }), "PRECONDITION_FAILED");
    failed(await s.exec({ operation: "replaceById", collection: "items", id: "z", resource: { _id: "z" }, params: { ifMatch: hash } }), "PRECONDITION_FAILED");
    assert.equal(s.stored("z"), undefined);
  });
  test("by query: every matched Resource must match", async () => {
    const s = setup([
      { _id: "a", name: "Ana" },
      { _id: "b", name: "Bia" },
    ]);
    const query = { filter: condition(["name"], "exists", true) };
    failed(await s.exec({ operation: "deleteByQuery", collection: "items", query, params: { ifMatch: hash } }), "PRECONDITION_FAILED");
    assert.ok(s.stored("a") && s.stored("b"));
  });
  test("ifMatch must be a string or a list of strings; ignored on get and create", async () => {
    const s = setup([{ _id: "a", name: "Ana" }]);
    failed(await s.exec({ operation: "deleteById", collection: "items", id: "a", params: { ifMatch: 5 } }), "INVALID_INPUT", "META_DOC_CONDITIONAL");
    const r = ok(await s.exec({ operation: "get", collection: "items", id: "a", params: { ifMatch: hash } }));
    assert.deepEqual(r.meta.warnings.map((w) => [w.code, w.parameter]), [["PARAM_IGNORED", "ifMatch"]]);
  });
});
