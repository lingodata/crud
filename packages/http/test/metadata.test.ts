// The Metadata extension over HTTP (HTTP section 4.6, D125): `ETag` and `Last-Modified` mirror `_meta`, `If-Match`
// carries the expected hashes of a write and `If-None-Match` answers `304 Not Modified` on a `get`.
import { createCrudServer } from "@crud-api/core";
import type { CrudServer, OperationResult, Resource } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { metadata, metaHash } from "@crud-api/metadata";
import { relationships } from "@crud-api/relationships";
import { createFetchHandler } from "../src/handler.ts";
import { decodeWarnings } from "../src/headers.ts";
import { toOperationRequest } from "../src/request.ts";
import { httpWarnings, toResponse } from "../src/response.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const ORIGIN = "http://api.test";
const CORRELATION = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90";
const CREATED = Date.UTC(2026, 10, 1, 10, 0, 0);
const UPDATED = Date.UTC(2026, 10, 4, 15, 30, 0);
const CREATED_TEXT = "Sun, 01 Nov 2026 10:00:00 GMT";
const UPDATED_TEXT = "Wed, 04 Nov 2026 15:30:00 GMT";
const HASH = "5fWJ6A"; // { name: "Ana", total: 10 }
const MERGE = "application/merge-patch+json";

interface Rig {
  server: CrudServer;
  send(method: string, target: string, headers?: Record<string, string>, body?: unknown): Promise<Response>;
  stored(id: string): Resource | undefined;
  at(ms: number): void;
}

/** A Server with or without Metadata; `orders/a` is `{ name: "Ana", total: 10 }`, created at CREATED through the API. */
async function rig(withMetadata = true): Promise<Rig> {
  const provider = createMemoryProvider({ collections: { orders: {} } });
  let now = CREATED;
  const server = createCrudServer({ provider, clock: () => now, ...(withMetadata ? { extensions: [metadata()] } : {}) });
  const handle = createFetchHandler(server);
  const send: Rig["send"] = (method, target, headers = {}, body) => {
    const all = { ...(body === undefined || headers["content-type"] !== undefined ? {} : { "content-type": "application/json" }), ...headers };
    return handle(new Request(`${ORIGIN}${target}`, { method, headers: all, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  };
  const created = await send("POST", "/orders", {}, { _id: "a", name: "Ana", total: 10 });
  assert.equal(created.status, 201);
  return {
    server,
    send,
    stored: (id) => (provider.testing.snapshot("orders") ?? []).find((r) => r._id === id),
    at: (ms) => {
      now = ms;
    },
  };
}

async function problem(response: Response): Promise<{ code: string }> {
  assert.equal(response.headers.get("content-type"), "application/problem+json");
  return JSON.parse(await response.text()) as { code: string };
}

describe("ETag and Last-Modified (HTTP_META_ETAG, META_PROTOCOL_MIRROR)", () => {
  test("get, HEAD and a single-object create send the strong tag of the hash with the ECSON suffix and the created timestamp", async () => {
    const { send } = await rig();
    for (const method of ["GET", "HEAD"]) {
      const got = await send(method, "/orders/a");
      assert.equal(got.status, 200);
      assert.equal(got.headers.get("etag"), `"${HASH}.e"`);
      assert.equal(got.headers.get("last-modified"), CREATED_TEXT);
    }
    const created = await send("POST", "/orders", {}, { _id: "b", name: "Bia" });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get("etag"), `"${metaHash({ name: "Bia" })}.e"`);
    assert.equal(created.headers.get("last-modified"), CREATED_TEXT);
  });
  test("writes on one Resource: Last-Modified is the updated event's, also with return=minimal", async () => {
    const { send, at } = await rig();
    at(UPDATED);
    const patched = await send("PATCH", "/orders/a", { "content-type": MERGE, prefer: "return=minimal" }, { total: 11 });
    assert.equal(patched.status, 204);
    assert.equal(patched.headers.get("etag"), `"${metaHash({ name: "Ana", total: 11 })}.e"`);
    assert.equal(patched.headers.get("last-modified"), UPDATED_TEXT);
    const replaced = await send("PUT", "/orders/a", {}, { name: "Ana", total: 12 });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.headers.get("etag"), `"${metaHash({ name: "Ana", total: 12 })}.e"`);
    const upserted = await send("PUT", "/orders/n", {}, { name: "Neo" });
    assert.equal(upserted.status, 201);
    assert.equal(upserted.headers.get("last-modified"), UPDATED_TEXT); // created now, never updated
    const cloned = await send("POST", "/orders/a/clone", { "content-type": MERGE }, {});
    assert.equal(cloned.status, 201);
    assert.equal(cloned.headers.get("etag"), `"${metaHash({ name: "Ana", total: 12 })}.e"`);
  });
  test("each representation has its own strong tag: ECSON, plain JSON and the Projection (S47)", async () => {
    const { send } = await rig();
    const got = await send("GET", "/orders/a?@fields=name");
    assert.deepEqual(JSON.parse(await got.text()), { _id: "a", name: "Ana" });
    assert.equal(got.headers.get("etag"), `"${HASH}.eXiN-Bg"`); // XiN-Bg: the CRC-32 of "name"
    assert.equal(got.headers.get("last-modified"), CREATED_TEXT);
    const plain = await send("GET", "/orders/a", { accept: "application/json" });
    assert.equal(plain.headers.get("content-type"), "application/json");
    assert.equal(plain.headers.get("etag"), `"${HASH}.j"`);
    const projected = await send("GET", "/orders/a?@fields=name,total", { accept: "application/json" });
    assert.equal(projected.headers.get("etag"), `"${HASH}.jgb_MdA"`);
    const written = await send("PATCH", "/orders/a?@fields=name", { "content-type": MERGE, accept: "application/json" }, { total: 11 });
    assert.equal(written.headers.get("etag"), `"${metaHash({ name: "Ana", total: 11 })}.jXiN-Bg"`);
  });
  test("a response that expands references has no ETag, and If-None-Match never matches it (S47)", async () => {
    const provider = createMemoryProvider({ collections: { users: {}, posts: {} } });
    const handle = createFetchHandler(createCrudServer({ provider, clock: () => CREATED, extensions: [relationships(), metadata()] }));
    const send = (target: string, headers: Record<string, string> = {}, body?: unknown): Promise<Response> =>
      handle(new Request(`${ORIGIN}${target}`, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/vnd.ecson+json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    await send("/users", {}, { _id: "u1", name: "Ana" });
    await send("/posts", {}, { _id: "p1", author: { $rel: { collection: "users", id: "u1" } } });
    const plain = await send("/posts/p1");
    const tag = plain.headers.get("etag");
    assert.ok(tag?.endsWith('.e"'));
    const expanded = await send("/posts/p1?@expand=author");
    assert.equal(expanded.status, 200);
    assert.equal(expanded.headers.get("etag"), null);
    assert.equal(expanded.headers.get("last-modified"), CREATED_TEXT);
    assert.equal((await send("/posts/p1?@expand=author", { "if-none-match": tag ?? "" })).status, 200);
    assert.equal((await send("/posts/p1", { "if-none-match": tag ?? "" })).status, 304);
  });
  test("no mirror for lists, writes by query, deletes, a list create or failures", async () => {
    const { send } = await rig();
    const responses = [
      await send("GET", "/orders"),
      await send("PATCH", "/orders?name=Ana", { "content-type": MERGE }, { total: 13 }),
      await send("POST", "/orders", {}, [{ _id: "c" }]),
      await send("DELETE", "/orders/c", { prefer: "return=representation" }),
      await send("GET", "/orders/zz"),
    ];
    for (const response of responses) {
      assert.equal(response.headers.get("etag"), null, String(response.status));
      assert.equal(response.headers.get("last-modified"), null);
    }
  });
  test("without the extension nothing is mirrored", async () => {
    const { send } = await rig(false);
    const got = await send("GET", "/orders/a");
    assert.equal(got.headers.get("etag"), null);
    assert.equal(got.headers.get("last-modified"), null);
  });
  test("a hash that cannot be an entity tag and an invalid timestamp send no field (toResponse)", async () => {
    const { server } = await rig();
    const mapping = await toOperationRequest(server, new Request(`${ORIGIN}/orders/a`));
    const result = (reserved: unknown): OperationResult => ({
      ok: true,
      resources: { _id: "a" },
      meta: { specs: { base: "0.2.0" }, correlationId: CORRELATION, warnings: [], representation: "ecson", reserved: { _meta: reserved } },
    });
    const sent = (reserved: unknown): [string | null, string | null] => {
      const response = toResponse(server, mapping, result(reserved));
      return [response.headers.get("etag"), response.headers.get("last-modified")];
    };
    assert.deepEqual(sent({ hash: 'a"b', events: { created: { timestamp: new Date(NaN) } } }), [null, null]);
    assert.deepEqual(sent({ hash: 7, events: { created: { timestamp: "2026-11-01T10:00:00Z" } } }), [null, null]);
    assert.deepEqual(sent({ hash: "x", events: { created: { timestamp: new Date(Date.UTC(10000, 0, 1)) } } }), ['"x.e"', null]);
    // the updated event chooses the timestamp when it exists, even without a valid one
    assert.deepEqual(sent({ hash: "x", events: { created: { timestamp: new Date(CREATED) }, updated: {} } }), ['"x.e"', null]);
    assert.deepEqual(sent({ hash: "x", events: { created: { timestamp: new Date(CREATED) }, updated: { timestamp: new Date(UPDATED) } } }), ['"x.e"', UPDATED_TEXT]);
    assert.deepEqual(sent("not an object"), [null, null]);
  });
});

describe("If-Match (HTTP_META_IF_MATCH, HTTP_IF_MATCH_MISSING)", () => {
  test("a matching strong tag writes; a list matches when any tag does", async () => {
    const { send } = await rig();
    const patched = await send("PATCH", "/orders/a", { "content-type": MERGE, "if-match": `"${HASH}"` }, { total: 11 });
    assert.equal(patched.status, 200);
    const next = metaHash({ name: "Ana", total: 11 });
    const replaced = await send("PUT", "/orders/a", { "if-match": `"old", "${next}"` }, { name: "Ana", total: 12 });
    assert.equal(replaced.status, 200);
    const deleted = await send("DELETE", "/orders/a", { "if-match": `"${metaHash({ name: "Ana", total: 12 })}"` });
    assert.equal(deleted.status, 204);
  });
  test("the suffix of a representation is ignored: any ETag of the hash matches (S47)", async () => {
    const { send, stored } = await rig();
    const plain = await send("GET", "/orders/a?@fields=name", { accept: "application/json" });
    const tag = plain.headers.get("etag") ?? "";
    assert.equal(tag, `"${HASH}.jXiN-Bg"`);
    const patched = await send("PATCH", "/orders/a", { "content-type": MERGE, "if-match": tag }, { total: 11 });
    assert.equal(patched.status, 200);
    assert.equal(stored("a")?.total, 11);
    // more than one suffix is not the hash with a suffix
    const next = metaHash({ name: "Ana", total: 11 });
    const failed = await send("PATCH", "/orders/a", { "content-type": MERGE, "if-match": `"${next}.e.j"` }, { total: 12 });
    assert.equal(failed.status, 412);
    assert.equal(stored("a")?.total, 11);
  });
  test("a tag that does not match is 412 PRECONDITION_FAILED and writes nothing", async () => {
    const { send, stored } = await rig();
    for (const [method, body] of [["PATCH", { total: 11 }], ["PUT", { total: 11 }], ["DELETE", undefined]] as const) {
      const response = await send(method, "/orders/a", { "if-match": '"other"', ...(method === "PATCH" ? { "content-type": MERGE } : {}) }, body);
      assert.equal(response.status, 412, method);
      assert.equal((await problem(response)).code, "PRECONDITION_FAILED");
    }
    assert.equal(stored("a")?.total, 10);
  });
  test("weak tags never match (strong comparison): only weak tags is 412", async () => {
    const { send } = await rig();
    const response = await send("PATCH", "/orders/a", { "content-type": MERGE, "if-match": `W/"${HASH}"` }, { total: 11 });
    assert.equal(response.status, 412);
    assert.equal((await problem(response)).code, "PRECONDITION_FAILED");
  });
  test("an empty field is an empty list, which never matches", async () => {
    const { server } = await rig();
    const mapping = await toOperationRequest(server, new Request(`${ORIGIN}/orders/a`, { method: "DELETE", headers: { "if-match": "" } }));
    assert.equal(mapping.kind, "operation");
    if (mapping.kind === "operation") assert.deepEqual(mapping.operation.params, { ifMatch: [] });
  });
  test("the strong tags' opaque values are the ifMatch Parameter, always a list; writes by query too", async () => {
    const { server } = await rig();
    const params = async (method: string, target: string, field: string): Promise<unknown> => {
      const mapping = await toOperationRequest(server, new Request(`${ORIGIN}${target}`, { method, headers: { "if-match": field } }));
      assert.equal(mapping.kind, "operation");
      return mapping.kind === "operation" ? mapping.operation.params : undefined;
    };
    assert.deepEqual(await params("DELETE", "/orders/a", '"x"'), { ifMatch: ["x"] });
    // a tag with a suffix stands for itself and for the text before its last `.` (S47)
    assert.deepEqual(await params("DELETE", "/orders/a", '"x.e", "a.b.c"'), { ifMatch: ["x.e", "x", "a.b.c", "a.b"] });
    assert.deepEqual(await params("DELETE", "/orders?name=Ana", 'W/"w", "x", "y"'), { ifMatch: ["x", "y"] });
    // `*` keeps HTTP_DENY_UPSERT on replaceById only
    assert.deepEqual(await params("DELETE", "/orders/a", "*"), undefined);
    // GET is not a conditional write: If-Match is ignored
    assert.deepEqual(await params("GET", "/orders/a", '"x"'), undefined);
  });
  test("a write by query with If-Match", async () => {
    const { send, stored } = await rig();
    const failed = await send("PATCH", "/orders?name=Ana", { "content-type": MERGE, "if-match": '"other"' }, { total: 11 });
    assert.equal(failed.status, 412);
    assert.equal(stored("a")?.total, 10);
    const patched = await send("PATCH", "/orders?name=Ana", { "content-type": MERGE, "if-match": `"${HASH}"` }, { total: 11 });
    assert.equal(patched.status, 200);
    assert.equal(stored("a")?.total, 11);
  });
  test("a missing Resource: 412 PRECONDITION_FAILED, never an upsert or a 404", async () => {
    const { send, stored } = await rig();
    const put = await send("PUT", "/orders/z", { "if-match": `"${HASH}"` }, { total: 1 });
    assert.equal(put.status, 412);
    assert.equal((await problem(put)).code, "PRECONDITION_FAILED");
    assert.equal(stored("z"), undefined);
    const deleted = await send("DELETE", "/orders/z", { "if-match": `"${HASH}"` });
    assert.equal(deleted.status, 412);
    assert.equal((await problem(deleted)).code, "PRECONDITION_FAILED");
  });
  test("If-Match: * keeps UPSERT_DENIED (HTTP_DENY_UPSERT)", async () => {
    const { send } = await rig();
    const denied = await send("PUT", "/orders/z", { "if-match": "*" }, { total: 1 });
    assert.equal(denied.status, 412);
    assert.equal((await problem(denied)).code, "UPSERT_DENIED");
    assert.equal((await send("PUT", "/orders/a", { "if-match": "*" }, { name: "Ana", total: 10 })).status, 200);
  });
  test("a malformed field is 400 INVALID_INPUT, before the body is read", async () => {
    const { server } = await rig();
    for (const field of ["abc", '*, "x"', '"x" "y"', 'w/"x"']) {
      const request = new Request(`${ORIGIN}/orders/a`, { method: "PUT", headers: { "if-match": field, "content-type": "application/json" }, body: "{}" });
      const mapping = await toOperationRequest(server, request);
      assert.equal(mapping.kind, "response", field);
      if (mapping.kind !== "response") continue;
      assert.equal(mapping.response.status, 400);
      assert.equal(mapping.error.code, "INVALID_INPUT");
      assert.equal(mapping.error.rule, "HTTP_META_IF_MATCH");
      assert.equal(request.bodyUsed, false);
    }
  });
  test("without the extension a field other than * is 412 PRECONDITION_FAILED, nothing written (HTTP_IF_MATCH_NO_TAGS)", async () => {
    const { send, stored } = await rig(false);
    for (const field of ['"other"', "abc", '*, "x"', ""]) {
      const response = await send("PUT", "/orders/a", { "if-match": field }, { total: 11 });
      assert.equal(response.status, 412, field);
      assert.equal((await problem(response)).code, "PRECONDITION_FAILED");
    }
    assert.equal((await send("DELETE", "/orders/z", { "if-match": '"other"' })).status, 412);
    assert.equal(stored("a")?.total, 10);
    assert.equal((await send("GET", "/orders/a", { "if-match": '"other"' })).status, 200);
    assert.equal((await send("PUT", "/orders/a", { "if-match": "*" }, { total: 12 })).status, 200);
    assert.equal(stored("a")?.total, 12);
    assert.equal((await send("PUT", "/orders/z", { "if-match": "*" }, { total: 1 })).status, 412);
  });
});

describe("If-None-Match (HTTP_META_IF_NONE_MATCH)", () => {
  test("a matching tag is 304 without content, with the fields describing the Resource", async () => {
    const { send } = await rig();
    for (const method of ["GET", "HEAD"]) {
      const response = await send(method, "/orders/a?@x=1", { "if-none-match": `"${HASH}"`, "correlation-id": CORRELATION });
      assert.equal(response.status, 304, method);
      assert.equal(await response.text(), "");
      assert.equal(response.headers.get("etag"), `"${HASH}.e"`);
      assert.equal(response.headers.get("last-modified"), CREATED_TEXT);
      assert.equal(response.headers.get("vary"), "Accept");
      assert.equal(response.headers.get("correlation-id"), CORRELATION);
      assert.ok(response.headers.get("crud-specs")?.includes('metadata="0.1.0"'));
      assert.deepEqual(decodeWarnings([response.headers.get("warning") as string]).map((w) => w.code), ["PARAM_IGNORED"]);
      assert.equal(response.headers.get("content-type"), null);
      assert.equal(response.headers.get("content-location"), null);
    }
  });
  test("weak comparison: a weak tag matches; * matches; a list matches when any tag does", async () => {
    const { send } = await rig();
    for (const field of [`W/"${HASH}"`, "*", `"x", W/"${HASH}"`]) assert.equal((await send("GET", "/orders/a", { "if-none-match": field })).status, 304, field);
  });
  test("the suffix is ignored: the tag of another representation matches, and the 304 carries this one's (S47)", async () => {
    const { send } = await rig();
    for (const field of [`"${HASH}.j"`, `W/"${HASH}.eXiN-Bg"`]) {
      const response = await send("GET", "/orders/a", { "if-none-match": field });
      assert.equal(response.status, 304, field);
      assert.equal(response.headers.get("etag"), `"${HASH}.e"`);
    }
    const plain = await send("GET", "/orders/a?@fields=name", { "if-none-match": `"${HASH}.e"`, accept: "application/json" });
    assert.equal(plain.status, 304);
    assert.equal(plain.headers.get("etag"), `"${HASH}.jXiN-Bg"`);
  });
  test("no match, a malformed field, a missing Resource and lists answer as without the field", async () => {
    const { send } = await rig();
    for (const field of ['"x"', "abc", `"${HASH}`]) {
      const response = await send("GET", "/orders/a", { "if-none-match": field });
      assert.equal(response.status, 200, field);
      assert.deepEqual(JSON.parse(await response.text()).total, 10);
    }
    assert.equal((await send("GET", "/orders/zz", { "if-none-match": "*" })).status, 404);
    assert.equal((await send("GET", "/orders", { "if-none-match": "*" })).status, 200);
  });
  test("without the extension the field is ignored", async () => {
    const { send } = await rig(false);
    assert.equal((await send("GET", "/orders/a", { "if-none-match": "*" })).status, 200);
  });
});

describe("Warnings (HTTP_WARNING, D98)", () => {
  test("META_IGNORED reaches the Warning field with its field member", async () => {
    const { send } = await rig();
    const response = await send("PUT", "/orders/a", {}, { name: "Ana", total: 10, _meta: { version: 9 } });
    assert.equal(response.status, 200);
    assert.deepEqual(
      decodeWarnings([response.headers.get("warning") as string]).map((w) => [w.code, w.field]),
      [["META_IGNORED", "_meta.version"]],
    );
  });
  test("a Warning naming the ifMatch Parameter names If-Match", async () => {
    const { server } = await rig();
    assert.deepEqual(httpWarnings(server, [{ code: "PARAM_IGNORED", message: "m", parameter: "ifMatch" }]), [{ code: "PARAM_IGNORED", message: "m", parameter: "If-Match" }]);
  });
});
