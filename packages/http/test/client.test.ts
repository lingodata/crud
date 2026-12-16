import { readdirSync, readFileSync } from "node:fs";
import { createCrudServer, CrudError, isUuidHex } from "@crud-api/core";
import { Rel } from "@ecson/core";
import type { CrudServer } from "@crud-api/core";
import { createFetchHandler } from "../src/index.ts";
import { decodeSpecs } from "../src/headers.ts";
import { createMemoryProvider } from "@crud-api/memory";
import { metadata, metaHash } from "@crud-api/metadata";
import { relationships } from "@crud-api/relationships";
import { schema } from "@crud-api/schema";
import { views } from "@crud-api/views";
import { createHttpClient } from "../src/client/client.ts";
import * as root from "../src/client/index.ts";
import { conformance } from "../src/conformance.ts";
import type { HttpClientOptions } from "../src/client/client.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const BASE = "http://api.test";
const CORRELATION = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90";

interface Rig {
  client: ReturnType<typeof createHttpClient>;
  server: CrudServer;
  /** Every request the client sent, with its body text. */
  sent: { method: string; url: URL; headers: Headers; body: string }[];
}

/** A client over the real handler, in the same process (design 10.3), recording what it sends. */
function rig(options: Partial<HttpClientOptions> = {}, seed: Record<string, unknown>[] = [{ _id: "r1", n: 1 }, { _id: "r2", n: 2 }, { _id: "r3", n: 3 }]): Rig {
  const provider = createMemoryProvider({ collections: { orders: {}, lines: { key: { kind: "composite", paths: [["store"], ["number"]] } } } });
  provider.testing.seed("orders", seed);
  provider.testing.seed("lines", [{ store: 12, number: 345, qty: 0 }]);
  const server = createCrudServer({ provider });
  const handle = createFetchHandler(server);
  const sent: Rig["sent"] = [];
  const client = createHttpClient({
    baseUrl: BASE,
    fetch: async (request) => {
      sent.push({ method: request.method, url: new URL(request.url), headers: request.headers, body: await request.clone().text() });
      return handle(request);
    },
    ...options,
  });
  return { client, server, sent };
}

/** A client over a canned response (a Server the tests do not control). */
function stub(response: () => Response, options: Partial<HttpClientOptions> = {}): ReturnType<typeof createHttpClient> {
  return createHttpClient({ baseUrl: BASE, fetch: async () => response(), ...options });
}

describe("package", () => {
  test("exports createHttpClient and the conformance declaration", () => {
    assert.equal(root.createHttpClient, createHttpClient);
    assert.equal(root.conformance, conformance);
    assert.equal(conformance.spec, "@crud-api/http");
    // HTTP_CONTENT_TYPE, HTTP_PATCH_ECSON: the patch media types, the same constants as the Server's.
    assert.equal(root.JSON_PATCH_TYPE, "application/json-patch+json");
    assert.equal(root.MERGE_PATCH_TYPE, "application/merge-patch+json");
    assert.equal(root.ECSON_JSON_PATCH_TYPE, "application/vnd.ecson.json-patch+json");
    assert.equal(root.ECSON_MERGE_PATCH_TYPE, "application/vnd.ecson.merge-patch+json");
  });
  test("is the ./client subpath of @crud-api/http and imports no Server module (D110)", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(manifest.exports["./client"]["@crud-api/source"], "./src/client/index.ts");
    const importsOf = (url: URL): string[] => [...readFileSync(url, "utf8").matchAll(/^(?:import|export)\b[^;]*?from "([^"]+)";/gms)].map((m) => m[1] as string);
    const dir = new URL("../src/client/", import.meta.url);
    for (const file of readdirSync(dir)) {
      for (const spec of importsOf(new URL(file, dir))) {
        if (spec.startsWith("./")) continue;
        assert.ok(["../headers.ts", "../conformance.ts", "../webhooks.ts", "@crud-api/core", "@ecson/core"].includes(spec), `client/${file} imports ${spec}`);
      }
    }
    // the shared modules import nothing else of the package
    for (const file of ["headers.ts", "conformance.ts", "webhooks.ts"]) {
      for (const spec of importsOf(new URL(`../src/${file}`, import.meta.url))) assert.ok(!spec.startsWith("."), `${file} imports ${spec}`);
    }
  });
});

describe("requests", () => {
  test("Accept is ECSON by default and plain JSON on request (HTTP_ACCEPT); a new UUIDv7 Correlation ID each time (HTTP_CORRELATION_ID)", async () => {
    const { client, sent } = rig();
    await client.get("orders", "r1");
    await client.get("orders", "r1");
    assert.equal(sent[0]?.headers.get("accept"), "application/vnd.ecson+json");
    const ids = sent.map((request) => request.headers.get("correlation-id") as string);
    assert.ok(ids.every((id) => isUuidHex(id) && id[14] === "7"), "UUIDv7 in uuid-hex");
    assert.notEqual(ids[0], ids[1]);

    const plain = rig({ accept: "json" });
    await plain.client.get("orders", "r1");
    assert.equal(plain.sent[0]?.headers.get("accept"), "application/json");
  });

  test("the Correlation ID comes from the injected generator and the server echoes it; a call can override it", async () => {
    const { client, sent } = rig({ correlationId: () => CORRELATION });
    const result = await client.get("orders", "r1");
    assert.equal(sent[0]?.headers.get("correlation-id"), CORRELATION);
    assert.equal(result.meta.correlationId, CORRELATION);
    const other = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a91";
    await client.get("orders", "r1", { correlationId: other });
    assert.equal(sent[1]?.headers.get("correlation-id"), other);
  });

  test("Prefer: return, and handling=strict with allow (HTTP_PREFER, HTTP_PREFER_ALLOW)", async () => {
    const { client, sent } = rig({ strict: { allow: ["PARAM_IGNORED", "LIMIT_REDUCED"] } });
    await client.create("orders", { n: 4 }, { return: "minimal" });
    assert.equal(sent[0]?.headers.get("prefer"), 'return=minimal, handling=strict; allow="PARAM_IGNORED LIMIT_REDUCED"');
    await client.get("orders", "r1", { strict: true });
    assert.equal(sent[1]?.headers.get("prefer"), "handling=strict");
    await client.get("orders", "r1", { strict: false });
    assert.equal(sent[2]?.headers.get("prefer"), "handling=lenient");
    await client.get("orders", "r1");
    assert.equal(sent[3]?.headers.get("prefer"), 'handling=strict; allow="PARAM_IGNORED LIMIT_REDUCED"');
    const none = rig();
    await none.client.get("orders", "r1");
    assert.equal(none.sent[0]?.headers.get("prefer"), null);
  });

  test("a code of allow that cannot be written inside the quoted string is refused before sending", async () => {
    const { client, sent } = rig();
    await assert.rejects(client.get("orders", "r1", { strict: { allow: ['A"B'] } }), { code: "INVALID_INPUT" });
    await assert.rejects(client.get("orders", "r1", { strict: { allow: ["A B"] } }), { code: "INVALID_INPUT" });
    assert.equal(sent.length, 0);
  });

  test("CRUD-Require is an SF Dictionary of Strings (HTTP_CRUD_REQUIRE); the call replaces the client default", async () => {
    const { client, sent } = rig({ require: { base: "^0.4.0" } });
    const ok = await client.get("orders", "r1");
    assert.deepEqual(decodeSpecs(sent[0]?.headers.get("crud-require") as string), { base: "^0.4.0" });
    assert.equal(ok.ok, true);
    const refused = await client.get("orders", "r1", { require: { base: "^0.3.0" } });
    assert.equal(refused.ok, false);
    assert.equal(refused.error?.code, "NEGOTIATION");
    assert.deepEqual(decodeSpecs(sent[1]?.headers.get("crud-require") as string), { base: "^0.3.0" });
  });

  test("conditions, @q and control parameters are written in the query string with @ names (HTTP_CONTROL_PARAMS)", async () => {
    const { client, sent } = rig();
    await client.list("orders", {
      conditions: { n: ">1", "a b": "x&y=z" },
      q: '{"n":{"$lt":9}}',
      fields: ["_id", "n"],
      sort: "-n",
      limit: 2,
      offset: 0,
      custom: { trace: "1" },
    });
    const url = sent[0]?.url as URL;
    assert.equal(url.pathname, "/orders");
    assert.equal(url.searchParams.get("n"), ">1");
    assert.equal(url.searchParams.get("a b"), "x&y=z");
    assert.equal(url.searchParams.get("@q"), '{"n":{"$lt":9}}');
    assert.equal(url.searchParams.get("@fields"), "_id,n");
    assert.equal(url.searchParams.get("@sort"), "-n");
    assert.equal(url.searchParams.get("@limit"), "2");
    assert.equal(url.searchParams.get("@offset"), "0");
    assert.equal(url.searchParams.get("@trace"), "1");
    assert.ok(!url.search.includes(" "), "spaces are percent-encoded");
  });

  test("a composite ID is percent-encoded as a whole, so `=` and `&` stay inside the one path segment (HTTP_PATH_ID_ENCODING)", async () => {
    const { client, sent } = rig();
    const found = await client.get("lines", "store=12&number=345");
    assert.equal(sent[0]?.url.pathname, "/lines/store%3D12%26number%3D345");
    assert.deepEqual(found.resources, { store: 12, number: 345, qty: 0 });
    const replaced = await client.replaceById("lines", "store=12&number=345", { store: 12, number: 345, qty: 1 });
    assert.equal(replaced.status, 200);
    assert.equal(sent[1]?.url.pathname, "/lines/store%3D12%26number%3D345");
    assert.equal((await client.get("lines", "store=12&number=345")).resources?.qty, 1);
    // `/`, `%`, a space and a non-ASCII letter inside an ID never split the segment or collide with an escape.
    await client.deleteById("orders", "a/b%c d\u00e9");
    assert.equal(sent[3]?.url.pathname, "/orders/a%2Fb%25c%20d%C3%A9");
  });

  test("a Resource ID that is not a Slug is percent-encoded; a leading @ as %40 (HTTP_PATH_ID_ENCODING, ID_STRING)", async () => {
    const { client, sent } = rig();
    await client.get("cities", "S\u00e3o Paulo");
    assert.equal(sent[0]?.url.pathname, "/cities/S%C3%A3o%20Paulo");
    await client.get("pages", "@home");
    assert.equal(sent[1]?.url.pathname, "/pages/%40home");
    await client.clone("pages", "@home");
    assert.equal(sent[2]?.url.pathname, "/pages/%40home/clone");
    await client.get("items", "a=1&b=2");
    assert.equal(sent[3]?.url.pathname, "/items/a%3D1%26b%3D2");
  });

  test("a Resource ID that cannot be a segment fails before sending: INVALID_INPUT, ID_INVALID (D113)", async () => {
    const { client, sent } = rig();
    for (const id of ["", "a\ud800"]) {
      await assert.rejects(client.get("items", id), (e: unknown) => e instanceof CrudError && e.code === "INVALID_INPUT" && e.rule === "ID_INVALID");
    }
    assert.equal(sent.length, 0);
  });

  test("the base URL may have a path and a trailing slash; a reserved Collection segment keeps its literal @ (HTTP_PATH_RESERVED)", async () => {
    const seen: string[] = [];
    const client = createHttpClient({
      baseUrl: "http://api.test/v1/",
      fetch: async (request) => {
        seen.push(new URL(request.url).pathname);
        return new Response(null, { status: 204 });
      },
    });
    await client.get("orders", "r1");
    await client.list("orders/@views");
    assert.deepEqual(seen, ["/v1/orders/r1", "/v1/orders/@views"]);
  });

  test("expectMatch is Expect-Match and denyUpsert is If-Match: * (HTTP_EXPECT_MATCH, HTTP_DENY_UPSERT)", async () => {
    const { client, sent } = rig();
    const mismatch = await client.deleteByQuery("orders", { conditions: { n: ">=1" } }, { expectMatch: 2 });
    assert.equal(sent[0]?.headers.get("expect-match"), "2");
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.error?.code, "EXPECT_MISMATCH");
    const denied = await client.replaceById("orders", "new", { n: 1 }, { denyUpsert: true });
    assert.equal(sent[1]?.headers.get("if-match"), "*");
    assert.equal(denied.ok, false);
    assert.equal(denied.error?.code, "UPSERT_DENIED");
    await client.replaceById("orders", "new", { n: 1 });
    assert.equal(sent[2]?.headers.get("if-match"), null);
  });

  test("ifMatch is If-Match with strong entity tags (HTTP_META_IF_MATCH, HTTP_IF_MATCH_MISSING)", async () => {
    const provider = createMemoryProvider({ collections: { orders: {} } });
    provider.testing.seed("orders", [{ _id: "a", name: "Ana", total: 10 }]);
    const handle = createFetchHandler(createCrudServer({ provider, extensions: [metadata()] }));
    const sent: Headers[] = [];
    const client = createHttpClient({ baseUrl: BASE, fetch: (request) => (sent.push(request.headers), handle(request)) });
    const hash = metaHash({ name: "Ana", total: 10 });
    const mismatch = await client.patchById("orders", "a", { type: "merge-patch", doc: { total: 11 } }, { ifMatch: "other" });
    assert.equal(sent[0]?.get("if-match"), '"other"');
    assert.equal(mismatch.status, 412);
    assert.equal(mismatch.error?.code, "PRECONDITION_FAILED");
    const patched = await client.patchById("orders", "a", { type: "merge-patch", doc: { total: 11 } }, { ifMatch: ["old", hash] });
    assert.equal(sent[1]?.get("if-match"), `"old", "${hash}"`);
    assert.equal(patched.ok, true);
    const next = metaHash({ name: "Ana", total: 11 });
    assert.equal((await client.patchByQuery("orders", { conditions: { name: "Ana" } }, { type: "merge-patch", doc: { total: 12 } }, { ifMatch: next })).ok, true);
    const third = metaHash({ name: "Ana", total: 12 });
    assert.equal((await client.replaceByQuery("orders", { conditions: { name: "Ana" } }, { name: "Ana", total: 13 }, { ifMatch: [] })).status, 412);
    assert.equal(sent[3]?.get("if-match"), "");
    assert.equal((await client.replaceById("orders", "a", { name: "Ana", total: 13 }, { ifMatch: third })).ok, true);
    const missing = await client.replaceById("orders", "z", { n: 1 }, { ifMatch: third });
    assert.equal(missing.status, 412);
    assert.equal(missing.error?.code, "PRECONDITION_FAILED");
    assert.equal((await client.deleteByQuery("orders", { conditions: { name: "Ana" } }, { ifMatch: "other" })).status, 412);
    assert.equal((await client.deleteById("orders", "a", { ifMatch: metaHash({ name: "Ana", total: 13 }) })).status, 204);
  });

  test("ifMatch with denyUpsert, or with a value that cannot be an entity tag, is refused before sending", async () => {
    const { client, sent } = rig();
    await assert.rejects(client.replaceById("orders", "r1", { n: 1 }, { ifMatch: "x", denyUpsert: true }), { code: "INVALID_INPUT", rule: "HTTP_META_IF_MATCH" });
    for (const value of ['a"b', "a b", "\u00e9", "a\nb"]) {
      await assert.rejects(client.deleteById("orders", "r1", { ifMatch: value }), { code: "INVALID_INPUT", rule: "HTTP_META_IF_MATCH" }, value);
      await assert.rejects(client.deleteById("orders", "r1", { ifMatch: ["ok", value] }), { code: "INVALID_INPUT" }, value);
    }
    assert.equal(sent.length, 0);
  });

  test("expand is @expand, a field list like fields (REL_EXPAND, HTTP_CONTROL_PARAMS)", async () => {
    const provider = createMemoryProvider({ collections: { posts: {}, users: {} } });
    provider.testing.seed("users", [{ _id: "u1", name: "Ana" }]);
    provider.testing.seed("posts", [{ _id: "p1", author: new Rel({ collection: "users", id: "u1" }), other: new Rel({ collection: "users", id: "zz" }) }]);
    const handle = createFetchHandler(createCrudServer({ provider, extensions: [relationships()] }));
    const sent: URL[] = [];
    const client = createHttpClient({ baseUrl: BASE, fetch: (request) => (sent.push(new URL(request.url)), handle(request)) });
    const got = await client.get<{ author: Rel }>("posts", "p1", { expand: "author" });
    assert.equal(sent[0]?.search, "?%40expand=author");
    assert.ok(got.resources?.author instanceof Rel);
    assert.deepEqual(got.resources.author.value, { collection: "users", id: "u1", data: { _id: "u1", name: "Ana" } });
    const listed = await client.list<Record<string, Rel>>("posts", { expand: ["author", "other"], fields: ["author", "other"] });
    assert.equal(sent[1]?.searchParams.get("@expand"), "author,other");
    assert.equal(sent[1]?.searchParams.get("@fields"), "author,other");
    assert.equal(listed.meta.warnings.length, 1);
    assert.deepEqual(listed.meta.warnings[0], { code: "REFERENCE_NOT_FOUND", message: listed.meta.warnings[0]?.message, field: "other", id: "zz" });
    assert.deepEqual(listed.resources?.[0]?.other?.value, { collection: "users", id: "zz", data: null });
    const invalid = await client.get("posts", "p1", { expand: "-author" });
    assert.equal(invalid.error?.code, "INVALID_INPUT");
    // a write has no use for it: the Server answers a Warning naming @expand
    const patched = await client.patchById("posts", "p1", { type: "merge-patch", doc: { title: "T" } }, { expand: "author" });
    assert.equal(patched.ok, true);
    assert.deepEqual(patched.meta.warnings.map((w) => [w.code, w.parameter]), [["PARAM_IGNORED", "@expand"]]);
  });

  test("without Relationships a Server ignores expand with a Warning naming @expand", async () => {
    const { client } = rig();
    const got = await client.get("orders", "r1", { expand: "author" });
    assert.equal(got.ok, true);
    assert.deepEqual(got.meta.warnings.map((w) => [w.code, w.parameter]), [["PARAM_IGNORED", "@expand"]]);
  });

  test("a condition key starting with @ is refused before sending: it would be a control parameter (M2)", async () => {
    const { client, sent } = rig();
    await assert.rejects(client.list("orders", { conditions: { "@limit": "1" } }), { code: "INVALID_INPUT" });
    await assert.rejects(client.deleteByQuery("orders", { conditions: { "@q": "{}" } }), { code: "INVALID_INPUT" });
    assert.equal(sent.length, 0);
    // A key with `@` elsewhere is a Field path as any other.
    const list = await client.list("orders", { conditions: { "n@x": "1" } });
    assert.equal(list.ok, true);
    assert.equal(sent[0]?.url.search, "?n%40x=1");
  });

  test("a failed list has no nextCursor, not null (null reads as the last page) (M3)", async () => {
    const { client } = rig();
    const missing = await client.list("nope", { cursor: "abc" });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
    assert.equal(Object.hasOwn(missing.meta, "nextCursor"), false);
  });

  test("an Expect Match that is not a non-negative safe integer is refused before sending", async () => {
    const { client, sent } = rig();
    for (const bad of [-1, 1.5, Number.NaN, 2 ** 53]) {
      await assert.rejects(client.deleteByQuery("orders", { q: "{}" }, { expectMatch: bad }), { code: "INVALID_INPUT" });
    }
    assert.equal(sent.length, 0);
  });

  test("bodies are ECSON; patches are labeled by type (HTTP_CONTENT_TYPE)", async () => {
    const { client, sent } = rig();
    await client.create("orders", { n: 4 });
    assert.equal(sent[0]?.headers.get("content-type"), "application/vnd.ecson+json");
    await client.patchById("orders", "r1", { type: "merge-patch", doc: { n: 10 } });
    assert.equal(sent[1]?.headers.get("content-type"), "application/merge-patch+json");
    assert.equal(sent[1]?.body, '{"n":10}');
    await client.patchById("orders", "r1", { type: "json-patch", ops: [{ op: "replace", path: "/n", value: 11 }] });
    assert.equal(sent[2]?.headers.get("content-type"), "application/json-patch+json");
    assert.equal(sent[2]?.body, '[{"op":"replace","path":"/n","value":11}]');
    await client.clone("orders", "r1");
    assert.equal(sent[3]?.method, "POST");
    assert.equal(sent[3]?.url.pathname, "/orders/r1/clone");
    assert.equal(sent[3]?.body, "");
    assert.equal(sent[3]?.headers.get("content-type"), null);
  });
});

describe("every operation, against the handler over @crud-api/memory", () => {
  test("get", async () => {
    const { client } = rig();
    const found = await client.get("orders", "r1");
    assert.equal(found.ok, true);
    assert.equal(found.status, 200);
    assert.deepEqual(found.resources, { _id: "r1", n: 1 });
    assert.deepEqual(found.meta.specs, { base: "0.4.0" });
    assert.ok(isUuidHex(found.meta.correlationId as string));
    assert.deepEqual(found.meta.warnings, []);
    const missing = await client.get("orders", "nope");
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
    assert.equal(missing.resources, null);
    assert.equal(missing.error?.code, "NOT_FOUND");
    assert.equal(missing.error?.target, "resource");
  });

  test("list with conditions, projection, sorting, counts and offset pagination links (HTTP_COUNTS, HTTP_PAGINATION_LINKS)", async () => {
    const { client } = rig();
    const page = await client.list("orders", { conditions: { n: ">=1" }, sort: "-n", fields: "n", limit: 2 });
    assert.equal(page.status, 200);
    assert.deepEqual(page.resources, [{ _id: "r3", n: 3 }, { _id: "r2", n: 2 }]); // the key is always projected
    assert.equal(page.meta.matchedCount, 3);
    assert.ok(page.meta.links.next?.includes("@offset=2"));
    assert.ok(page.meta.links.first !== undefined && page.meta.links.last !== undefined);
    assert.equal(page.meta.nextCursor, undefined);
    const query = await client.list("orders", { q: '{"n":2}' });
    assert.deepEqual(query.resources, [{ _id: "r2", n: 2 }]);
  });

  test("list on a cursor provider: nextCursor from the next link, null on the last page (PAGINATION_CURSOR)", async () => {
    const provider = createMemoryProvider({ collections: { orders: {} }, offset: false, cursor: true });
    provider.testing.seed("orders", [{ _id: "a" }, { _id: "b" }, { _id: "c" }]);
    const handle = createFetchHandler(createCrudServer({ provider }));
    const client = createHttpClient({ baseUrl: BASE, fetch: handle });
    const first = await client.list("orders", { limit: 2, sort: "_id" });
    assert.equal(first.ok, true);
    assert.equal(typeof first.meta.nextCursor, "string");
    const second = await client.list("orders", { limit: 2, sort: "_id", cursor: first.meta.nextCursor as string });
    assert.deepEqual(second.resources, [{ _id: "c" }]);
    assert.equal(second.meta.nextCursor, null);
    assert.deepEqual(second.meta.links, {});
  });

  test("create: one Resource, a list; Location or Content-Location; the Modified Count", async () => {
    const { client } = rig();
    const one = await client.create("orders", { n: 4 });
    assert.equal(one.status, 201);
    assert.equal(one.meta.modifiedCount, 1);
    assert.ok(one.meta.location?.startsWith(`${BASE}/orders/`));
    assert.deepEqual(one.resources, [{ _id: one.meta.location?.slice(`${BASE}/orders/`.length), n: 4 }]);
    const minimal = await client.create("orders", { n: 5 }, { return: "minimal" });
    assert.equal(minimal.status, 201);
    assert.equal(minimal.resources, null);
    assert.ok(minimal.meta.location?.startsWith(`${BASE}/orders/`));
    const many = await client.create("orders", [{ n: 6 }, { n: 7 }]);
    assert.equal(many.meta.modifiedCount, 2);
    assert.equal(many.resources?.length, 2);
    assert.equal(many.meta.location, undefined);
  });

  test("clone, with and without a patch (HTTP_CLONE)", async () => {
    const { client } = rig();
    const copy = await client.clone("orders", "r1", { type: "merge-patch", doc: { n: 100 } });
    assert.equal(copy.status, 201);
    assert.ok(copy.meta.location !== undefined && !copy.meta.location.endsWith("/r1"));
    assert.equal((copy.resources as { n: number }[])[0]?.n, 100);
    const plain = await client.clone("orders", "r2");
    assert.equal(plain.status, 201);
    assert.equal((plain.resources as { n: number }[])[0]?.n, 2);
  });

  test("patchById and patchByQuery with both patch types", async () => {
    const { client } = rig();
    const byId = await client.patchById("orders", "r1", { type: "merge-patch", doc: { n: 10 } });
    assert.equal(byId.status, 200);
    assert.deepEqual(byId.resources, [{ _id: "r1", n: 10 }]);
    const byQuery = await client.patchByQuery("orders", { conditions: { n: ">=2" } }, { type: "json-patch", ops: [{ op: "add", path: "/flag", value: true }] }, { return: "minimal" });
    assert.equal(byQuery.meta.matchedCount, 3); // r1 is 10 now
    assert.equal(byQuery.meta.modifiedCount, 3);
    assert.equal((await client.get("orders", "r3")).resources?.flag, true);
  });

  test("a write by query without a condition is refused by the Server; { q: \"{}\" } says every Resource (HTTP_BYQUERY_FILTER_REQUIRED)", async () => {
    const { client } = rig();
    const refused = await client.deleteByQuery("orders", {});
    assert.equal(refused.status, 400);
    assert.equal(refused.error?.code, "INVALID_INPUT");
    const all = await client.deleteByQuery("orders", { q: "{}" });
    assert.equal(all.ok, true);
    assert.equal(all.meta.modifiedCount, 3);
  });

  test("replaceById: 201 is an upsert, 200 a replacement (HTTP_UPSERTED)", async () => {
    const { client } = rig();
    const created = await client.replaceById("orders", "fresh", { n: 1 });
    assert.equal(created.status, 201);
    assert.equal(created.meta.upserted, true);
    assert.deepEqual(created.resources, [{ _id: "fresh", n: 1 }]);
    assert.ok(created.meta.location?.endsWith("/orders/fresh"));
    const replaced = await client.replaceById("orders", "fresh", { n: 2 });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.meta.upserted, false);
    const quiet = await client.replaceById("orders", "fresh", { n: 3 }, { return: "minimal" });
    assert.equal(quiet.status, 204);
    assert.equal(quiet.resources, null);
    assert.equal((await client.get("orders", "fresh")).resources?.n, 3);
    assert.equal((await client.get("orders", "r1")).meta.upserted, undefined);
  });

  test("replaceByQuery, deleteById, deleteByQuery", async () => {
    const { client } = rig();
    const replaced = await client.replaceByQuery("orders", { conditions: { n: "1" } }, { n: 11 }, { return: "minimal" });
    assert.equal(replaced.meta.matchedCount, 1);
    assert.equal((await client.get("orders", "r1")).resources?.n, 11);
    const removed = await client.deleteById("orders", "r2");
    assert.equal(removed.ok, true);
    assert.equal(removed.meta.modifiedCount, 1);
    assert.equal((await client.get("orders", "r2")).status, 404);
    const many = await client.deleteByQuery("orders", { conditions: { n: ">=0" } });
    assert.equal(many.meta.matchedCount, 2);
    assert.equal(many.meta.modifiedCount, 2);
  });
});

describe("Representations", () => {
  test("Date and bigint make a round trip through ECSON (REPR_ECSON)", async () => {
    const { client } = rig({}, []);
    const when = new Date("2025-03-04T05:06:07.000Z");
    const big = 2n ** 70n + 1n;
    const created = await client.create("orders", { _id: "t", when, big });
    assert.equal(created.status, 201);
    const back = (await client.get("orders", "t")).resources as { when: unknown; big: unknown };
    assert.ok(back.when instanceof Date);
    assert.equal((back.when as Date).getTime(), when.getTime());
    assert.equal(back.big, big);
    const listed = (await client.list("orders")).resources as { when: unknown }[];
    assert.ok(listed[0]?.when instanceof Date);
  });

  test("plain JSON mode: values come back in their plain JSON form (HTTP_PLAIN_JSON, REPR_PLAIN_JSON)", async () => {
    const ecson = rig({}, []);
    await ecson.client.create("orders", { _id: "t", when: new Date("2025-03-04T05:06:07.000Z") });
    const { client, sent } = rig({ accept: "json" }, []);
    await client.create("orders", { _id: "t", when: new Date("2025-03-04T05:06:07.000Z") });
    const found = await client.get("orders", "t");
    assert.equal(found.ok, true);
    assert.deepEqual(found.resources, { _id: "t", when: "2025-03-04T05:06:07.000Z" });
    assert.equal(sent[0]?.headers.get("content-type"), "application/vnd.ecson+json");
  });

  test("a codec option decodes typed values of extensions; the default is the core ECSON type set", async () => {
    const parsed: string[] = [];
    const codec = {
      stringify: (value: unknown) => JSON.stringify(value),
      stringifyPlain: (value: unknown) => JSON.stringify(value),
      parse: (text: string) => {
        parsed.push(text);
        return JSON.parse(text);
      },
    };
    const client = createHttpClient({
      baseUrl: BASE,
      codec: codec as never,
      fetch: async () => new Response('{"a":1}', { status: 200, headers: { "content-type": "application/vnd.ecson+json" } }),
    });
    assert.deepEqual((await client.get("orders", "x")).resources, { a: 1 });
    assert.deepEqual(parsed, ['{"a":1}']);
  });
});

describe("ECSON patches (HTTP_PATCH_ECSON, D115)", () => {
  const at = new Date("2026-11-06T12:00:00.000Z");

  test("patchRepresentation ecson: the Merge Patch document is ECSON, labeled with the ECSON type, and the date is stored", async () => {
    const { client, sent, server } = rig({ patchRepresentation: "ecson" });
    const result = await client.patchById("orders", "r1", { type: "merge-patch", doc: { at, big: 2n ** 70n, meta: { $x: null } } });
    assert.equal(sent[0]?.headers.get("content-type"), "application/vnd.ecson.merge-patch+json");
    assert.equal(sent[0]?.body, '{"at":{"$date":"2026-11-06T12:00:00.000Z"},"big":{"$bigint":"1180591620717411303424"},"meta":{"$$x":null}}');
    assert.equal(result.status, 200);
    const stored = await server.execute({ operation: "get", collection: "orders", id: "r1" });
    assert.ok(stored.ok);
    const resource = stored.resources as { at: unknown; big: unknown; meta: unknown };
    assert.ok(resource.at instanceof Date);
    assert.equal(resource.big, 2n ** 70n);
    assert.deepEqual(resource.meta, {});
  });

  test("JSON Patch: only the value members are ECSON; test compares typed values", async () => {
    const { client, sent } = rig({ patchRepresentation: "ecson" }, [{ _id: "r1", at }]);
    const ops = [
      { op: "test", path: "/at", value: at },
      { op: "replace", path: "/at", value: new Date("2027-01-01T00:00:00.000Z") },
      { op: "add", path: "/tags", value: new Set(["a"]) },
    ];
    const result = await client.patchById("orders", "r1", { type: "json-patch", ops });
    assert.equal(sent[0]?.headers.get("content-type"), "application/vnd.ecson.json-patch+json");
    assert.equal(
      sent[0]?.body,
      '[{"op":"test","path":"/at","value":{"$date":"2026-11-06T12:00:00.000Z"}},{"op":"replace","path":"/at","value":{"$date":"2027-01-01T00:00:00.000Z"}},{"op":"add","path":"/tags","value":{"$set":["a"]}}]',
    );
    assert.equal(result.status, 200, JSON.stringify(result.error));
    const back = (result.resources as { at: unknown; tags: unknown }[])[0];
    assert.ok(back?.at instanceof Date && back.at.toISOString() === "2027-01-01T00:00:00.000Z");
    assert.deepEqual(back?.tags, new Set(["a"]));
    // A test against another date fails the patch (422, the engine's INVALID_PATCH).
    const failed = await client.patchById("orders", "r1", { type: "json-patch", ops: [{ op: "test", path: "/at", value: at }] });
    assert.equal(failed.status, 422);
    assert.equal(failed.error?.code, "INVALID_PATCH");
  });

  test("a call option replaces the client's; the default stays plain JSON, where a Date is its plain form", async () => {
    const { client, sent } = rig();
    await client.patchById("orders", "r1", { type: "merge-patch", doc: { at } });
    assert.equal(sent[0]?.headers.get("content-type"), "application/merge-patch+json");
    assert.equal(sent[0]?.body, '{"at":"2026-11-06T12:00:00.000Z"}');
    await client.patchByQuery("orders", { q: "{}" }, { type: "merge-patch", doc: { at } }, { patchRepresentation: "ecson", return: "minimal" });
    assert.equal(sent[1]?.headers.get("content-type"), "application/vnd.ecson.merge-patch+json");
    assert.equal(sent[1]?.body, '{"at":{"$date":"2026-11-06T12:00:00.000Z"}}');
    const ecson = rig({ patchRepresentation: "ecson" });
    await ecson.client.patchById("orders", "r1", { type: "json-patch", ops: [{ op: "add", path: "/n", value: 5 }] }, { patchRepresentation: "json" });
    assert.equal(ecson.sent[0]?.headers.get("content-type"), "application/json-patch+json");
  });

  test("clone with an ECSON patch (HTTP_CLONE)", async () => {
    const { client, sent } = rig({ patchRepresentation: "ecson" });
    const copy = await client.clone("orders", "r1", { type: "merge-patch", doc: { _id: "c1", at } });
    assert.equal(sent[0]?.headers.get("content-type"), "application/vnd.ecson.merge-patch+json");
    assert.equal(copy.status, 201);
    const resource = (copy.resources as { _id: string; at: unknown }[])[0];
    assert.equal(resource?._id, "c1");
    assert.ok(resource?.at instanceof Date);
  });

  test("a Server that does not read the ECSON patch types answers 415 NEGOTIATION, which reaches the caller", async () => {
    const provider = createMemoryProvider({ collections: { orders: {} } });
    provider.testing.seed("orders", [{ _id: "r1", n: 1 }]);
    const handle = createFetchHandler(createCrudServer({ provider }), { ecsonPatch: false });
    const client = createHttpClient({ baseUrl: BASE, fetch: handle, patchRepresentation: "ecson" });
    const result = await client.patchById("orders", "r1", { type: "merge-patch", doc: { at } });
    assert.equal(result.ok, false);
    assert.equal(result.status, 415);
    assert.equal(result.error?.code, "NEGOTIATION");
  });
});

describe("failures and Warnings", () => {
  test("Problem Details become `error`, with extra members kept", async () => {
    const { client } = rig();
    const result = await client.create("orders", { _id: "r1", n: 9 });
    assert.equal(result.ok, false);
    assert.equal(result.status, 409);
    assert.equal(result.error?.code, "CONFLICT");
    assert.equal(result.error?.status, 409);
    assert.equal(result.resources, null);
    assert.deepEqual(result.meta.specs, { base: "0.4.0" });
    assert.ok(isUuidHex(result.meta.correlationId as string));
  });

  test("Warnings are read from the Warning field (HTTP_WARNING, HTTP_WARNING_DATA)", async () => {
    const { client } = rig();
    const result = await client.get("orders", "r1", { custom: { bogus: "1" } });
    assert.equal(result.ok, true);
    assert.equal(result.meta.warnings.length, 1);
    assert.equal(result.meta.warnings[0]?.code, "PARAM_IGNORED");
    assert.equal(result.meta.warnings[0]?.parameter, "@bogus");
  });

  test("handling=strict fails STRICT_WARNINGS and the failing Warnings are in the error body (HTTP_STRICT_WARNINGS)", async () => {
    const { client, sent } = rig({ strict: true });
    const result = await client.get("orders", "r1", { custom: { bogus: "1" } });
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "STRICT_WARNINGS");
    const warnings = result.error?.warnings as { code: string; parameter: string }[];
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]?.code, "PARAM_IGNORED");
    assert.equal(warnings[0]?.parameter, "@bogus");
    assert.deepEqual(result.meta.warnings, []);
    assert.equal(sent[0]?.headers.get("prefer"), "handling=strict");
    // allow keeps a Warning a Warning (HTTP_PREFER_ALLOW)
    const allowed = await client.get("orders", "r1", { custom: { bogus: "1" }, strict: { allow: ["PARAM_IGNORED"] } });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.meta.warnings[0]?.code, "PARAM_IGNORED");
  });

  test("a Warning with a code the Client does not know is kept, as a generic Warning (WARN_UNKNOWN_CODES)", async () => {
    const client = stub(
      () =>
        new Response('{"_id":"x"}', {
          status: 200,
          headers: {
            "content-type": "application/vnd.ecson+json",
            "crud-specs": 'base="0.4.0"',
            warning: '"CACHE_STALE";message="served from cache";age="30", "acme:SOMETHING_NEW";message="vendor code";docurl="https://acme.test/w", "LIMIT_REDUCED";message="limit reduced";parameter="@limit"',
          },
        }),
    );
    const result = await client.get("orders", "x");
    assert.equal(result.ok, true);
    assert.deepEqual(result.resources, { _id: "x" });
    assert.deepEqual(
      result.meta.warnings.map((warning) => warning.code),
      ["CACHE_STALE", "acme:SOMETHING_NEW", "LIMIT_REDUCED"],
    );
    assert.equal(result.meta.warnings[0]?.message, "served from cache");
    assert.equal(result.meta.warnings[0]?.age, "30");
    assert.equal(result.meta.warnings[1]?.docurl, "https://acme.test/w");
    assert.equal(result.meta.warnings[2]?.parameter, "@limit");
  });

  test("Warning members whose names do not follow WARN_MEMBER_NAMES are ignored, in the field and in a STRICT_WARNINGS body (HTTP_WARNING_DATA, D114)", async () => {
    const ok = stub(
      () =>
        new Response(null, {
          status: 204,
          headers: { warning: '"acme.DOC";message="see the docs";doc.url="a";*x="b";doc_url="c";retry-after="30"' },
        }),
    );
    const result = await ok.deleteById("orders", "x");
    assert.equal(result.ok, true);
    assert.deepEqual(result.meta.warnings, [{ code: "acme.DOC", message: "see the docs", doc_url: "c", "retry-after": "30" }]);
    const problem = { type: "about:blank", title: "Strict warnings", detail: "d", code: "STRICT_WARNINGS", warnings: [{ code: "acme.DOC", message: "m", docUrl: "a", Doc: "b", "1x": "c", doc_url: "d", "retry-after": 30 }, "not an object"] };
    const strict = stub(() => new Response(JSON.stringify(problem), { status: 422, headers: { "content-type": "application/problem+json" } }));
    const failed = await strict.deleteById("orders", "x", { strict: true });
    assert.equal(failed.ok, false);
    assert.deepEqual(failed.error?.warnings, [{ code: "acme.DOC", message: "m", doc_url: "d", "retry-after": 30 }, "not an object"]);
  });

  test("a malformed Warning field is ignored, never a failure of the call", async () => {
    const client = stub(() => new Response(null, { status: 204, headers: { warning: "this is (not) a list ;;" } }));
    const result = await client.deleteById("orders", "x");
    assert.equal(result.ok, true);
    assert.deepEqual(result.meta.warnings, []);
  });

  test("a failure that is not Problem Details (a proxy) gets a Problem Details of its own", async () => {
    const bad = stub(() => new Response("<html>bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } }));
    const result = await bad.get("orders", "x");
    assert.equal(result.ok, false);
    assert.equal(result.status, 502);
    assert.equal(result.error?.code, "INTERNAL");
    assert.equal(result.error?.status, 502);
    assert.equal(result.error?.type, "about:blank");
    const missing = await stub(() => new Response(null, { status: 404 })).get("orders", "x");
    assert.equal(missing.error?.code, "NOT_FOUND");
    const refused = await stub(() => new Response("nope", { status: 403, headers: { "content-type": "application/problem+json" } })).get("orders", "x");
    assert.equal(refused.error?.code, "INVALID_INPUT");
  });

  test("a 2xx answer with a body that cannot be read is a thrown INTERNAL error, a network failure propagates", async () => {
    const broken = stub(() => new Response("{not json", { status: 200, headers: { "content-type": "application/vnd.ecson+json" } }));
    await assert.rejects(broken.get("orders", "x"), { code: "INTERNAL" });
    const foreign = stub(() => new Response("hello", { status: 200, headers: { "content-type": "text/plain" } }));
    await assert.rejects(foreign.get("orders", "x"), { code: "INTERNAL" });
    const down = createHttpClient({
      baseUrl: BASE,
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await assert.rejects(down.get("orders", "x"), { name: "TypeError" });
  });

  test("plain JSON bodies are read with JSON.parse, `$` keys stay plain objects (HTTP_PLAIN_JSON)", async () => {
    const client = stub(() => new Response('{"d":{"$date":"2025-01-01T00:00:00Z"}}', { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }));
    assert.deepEqual((await client.get("orders", "x")).resources, { d: { $date: "2025-01-01T00:00:00Z" } });
  });

  test("a malformed CRUD-Specs or count field is left out, never a failure", async () => {
    const client = stub(() => new Response("[]", { status: 200, headers: { "content-type": "application/json", "crud-specs": "not a dictionary (", "matched-count": "12abc", "modified-count": "7", link: "garbage" } }));
    const result = await client.list("orders");
    assert.deepEqual(result.meta.specs, {});
    assert.equal(result.meta.matchedCount, undefined);
    assert.equal(result.meta.modifiedCount, 7);
    assert.deepEqual(result.meta.links, {});
  });

  test("the default fetch is the global one", async () => {
    const original = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: Request) => {
      urls.push(input.url);
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    try {
      const result = await createHttpClient({ baseUrl: BASE }).deleteById("orders", "x");
      assert.equal(result.status, 204);
      assert.deepEqual(urls, [`${BASE}/orders/x`]);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("listByView (D163)", () => {
  const BY_YEAR = {
    _id: "by-year",
    query: { year: "{{year}}", at: { "@gte": "{{from}}" } },
    params: {
      type: "object",
      properties: { year: { type: "integer" }, from: { type: "string", format: "date-time", estype: "date" } },
      required: ["year", "from"],
    },
    schema: { type: "object" },
  };

  function viewsRig(): Pick<Rig, "client" | "sent"> {
    const provider = createMemoryProvider({ collections: { orders: {} } });
    provider.testing.seed("orders", [
      { _id: "o1", year: 2026, at: new Date("2026-01-10T00:00:00.000Z"), status: "paid" },
      { _id: "o2", year: 2026, at: new Date("2026-05-10T00:00:00.000Z"), status: "paid" },
      { _id: "o3", year: 2026, at: new Date("2026-06-10T00:00:00.000Z"), status: "open" },
      { _id: "o4", year: 2026, at: new Date("2026-07-10T00:00:00.000Z"), status: "paid" },
      { _id: "o5", year: 2025, at: new Date("2025-07-10T00:00:00.000Z"), status: "paid" },
    ]);
    const server = createCrudServer({ provider, extensions: [schema(), views({ views: { orders: [BY_YEAR] } }), metadata()] });
    const handle = createFetchHandler(server);
    const sent: Rig["sent"] = [];
    const client = createHttpClient({
      baseUrl: BASE,
      fetch: async (request) => {
        sent.push({ method: request.method, url: new URL(request.url), headers: request.headers, body: await request.clone().text() });
        return handle(request);
      },
    });
    return { client, sent };
  }

  test("GET /:collection/:view with each parameter as its ECSON JSON text, read back as typed values", async () => {
    const { client, sent } = viewsRig();
    const from = new Date("2026-03-01T00:00:00.000Z");
    const result = await client.listByView("orders", "by-year", { params: { year: 2026, from }, conditions: { status: "paid" }, limit: 1, fields: ["_id"] });
    assert.equal(result.status, 200, JSON.stringify(result.error));
    assert.equal(sent[0]?.method, "GET");
    assert.equal(sent[0]?.url.pathname, "/orders/by-year");
    assert.deepEqual([...(sent[0]?.url.searchParams ?? [])], [
      ["status", "paid"],
      ["year", "2026"],
      ["from", '{"$date":"2026-03-01T00:00:00.000Z"}'],
      ["@fields", "_id"],
      ["@limit", "1"],
    ]);
    assert.deepEqual(result.resources, [{ _id: "o2" }]);
    assert.equal(result.meta.matchedCount, 2);
    assert.equal(result.meta.links.describedby, `${BASE}/orders/@views/by-year`);
    // The next page keeps the parameters.
    const next = result.meta.links.next;
    assert.ok(next !== undefined && new URL(next).searchParams.get("from") === '{"$date":"2026-03-01T00:00:00.000Z"}');
  });

  test("a string parameter is sent as JSON text, so it is never read as a condition or a number", async () => {
    const { client, sent } = viewsRig();
    const result = await client.listByView("orders", "by-year", { params: { year: "2026", from: "2026-03-01T00:00:00Z" } });
    assert.equal(sent[0]?.url.searchParams.get("year"), '"2026"');
    assert.equal(sent[0]?.url.searchParams.get("from"), '"2026-03-01T00:00:00Z"');
    // The engine validates the values: "2026" is not an integer (VIEW_PARAMS_VALIDATE).
    assert.equal(result.status, 400);
    const converted = await client.listByView("orders", "by-year", { params: { year: 2026, from: "2026-06-01T00:00:00Z" } });
    assert.deepEqual((converted.resources ?? []).map((r) => r._id), ["o3", "o4"]);
  });

  test("an undefined parameter is not sent", async () => {
    const { client, sent } = viewsRig();
    await client.listByView("orders", "by-year", { params: { year: 2026, from: undefined } });
    assert.deepEqual([...(sent[0]?.url.searchParams.keys() ?? [])], ["year"]);
  });

  test("a View or parameter name that is not a Slug, or a parameter also given as a condition, is a TypeError before sending", async () => {
    const { client, sent } = viewsRig();
    await assert.rejects(client.listByView("orders", "@home"), TypeError);
    await assert.rejects(client.listByView("orders", "by year"), TypeError);
    await assert.rejects(client.listByView("orders", "by-year", { params: { "@year": 1 } }), TypeError);
    await assert.rejects(client.listByView("orders", "by-year", { params: { "a.b": 1 } }), TypeError);
    await assert.rejects(client.listByView("orders", "by-year", { params: { year: 1 }, conditions: { year: "2" } }), TypeError);
    // An object with an @ key would be read back as an UnQuery condition (HTTP_VIEW_PARAM_VALUES), not as the value.
    await assert.rejects(client.listByView("orders", "by-year", { params: { year: { "@gt": 1 } } }), TypeError);
    await assert.rejects(client.listByView("orders", "by-year", { params: { year: { a: 1, "@eq": 2 } } }), TypeError);
    assert.equal(sent.length, 0);
    await client.listByView("orders", "by-year", { params: { year: { a: { "@gt": 1 } }, list: [{ "@gt": 1 }] } });
    assert.equal(sent.length, 1);
  });
});

describe("maxResponseBytes (D331)", () => {
  /** A JSON body of `n` bytes, sent in chunks of 1000 bytes without Content-Length; `pulled` counts the chunks read. */
  function chunked(n: number, status = 200) {
    const counter = { pulled: 0, cancelled: false };
    const text = JSON.stringify({ _id: "r1", s: "x".repeat(n - 19) });
    const bytes = new TextEncoder().encode(text);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const start = counter.pulled * 1000;
        counter.pulled += 1;
        if (start >= bytes.length) controller.close();
        else controller.enqueue(bytes.slice(start, start + 1000));
      },
      cancel() {
        counter.cancelled = true;
      },
    });
    return { counter, length: bytes.length, response: () => new Response(body, { status, headers: { "Content-Type": "application/json" } }) };
  }

  test("a body above the limit is cancelled after the limit and rejects with INTERNAL", async () => {
    const big = chunked(10_000);
    const client = stub(big.response, { accept: "json", maxResponseBytes: 2_500 });
    const error = await client.get("orders", "r1").then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(error instanceof CrudError);
    assert.equal(error.code, "INTERNAL");
    assert.deepEqual(error.data, { maxResponseBytes: 2_500 });
    assert.ok(big.counter.pulled <= 4, `read ${big.counter.pulled} chunks of 10`);
    assert.equal(big.counter.cancelled, true);
  });

  test("a body at the limit is read whole, also by operation()", async () => {
    const exact = chunked(2_500);
    assert.equal(exact.length, 2_500);
    const client = stub(exact.response, { accept: "json", maxResponseBytes: 2_500 });
    const result = await client.operation("0190a5f2-9a00-7c00-8000-00000000abcd");
    assert.ok(!("pending" in result) && result.ok);
  });

  test("a Content-Length above the limit fails before reading, an error body too", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull() {
        pulled += 1;
      },
    });
    const client = stub(() => new Response(body, { status: 500, headers: { "Content-Type": "application/problem+json", "Content-Length": "9999" } }), { maxResponseBytes: 100 });
    await assert.rejects(client.get("orders", "r1"), (e: unknown) => e instanceof CrudError && e.code === "INTERNAL");
    assert.ok(pulled <= 1);
  });

  test("the default is 64 MiB; a limit that is no positive integer is a TypeError", () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) assert.throws(() => createHttpClient({ baseUrl: BASE, maxResponseBytes: bad }), TypeError);
  });
});
