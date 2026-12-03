// The Relationships extension over HTTP (HTTP section 3.1, D134): `@expand` is a text control parameter when the Server
// supports Relationships, and a Warning names it `@expand` where the engine ignores it.
import { createCrudServer } from "@crud-api/core";
import type { CrudServer, OperationRequest } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { relationships } from "@crud-api/relationships";
import { createFetchHandler } from "../src/handler.ts";
import { decodeWarnings } from "../src/headers.ts";
import { HTTP_PROTOCOL, toOperationRequest } from "../src/request.ts";
import { httpWarnings } from "../src/response.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const ORIGIN = "http://api.test";
const ECSON = "application/vnd.ecson+json";

function makeServer(withRelationships: boolean, customParams: string[] = []): CrudServer {
  const provider = createMemoryProvider({ collections: { posts: {}, users: {} } });
  const server = createCrudServer({ provider, customParams, ...(withRelationships ? { extensions: [relationships()] } : {}) });
  server.registerProtocol(HTTP_PROTOCOL);
  return server;
}

async function mapped(server: CrudServer, method: string, target: string): Promise<OperationRequest> {
  const mapping = await toOperationRequest(server, new Request(`${ORIGIN}${target}`, { method }));
  if (mapping.kind !== "operation") assert.fail(`expected an operation, got ${mapping.response.status}`);
  return mapping.operation;
}

/** A Server with Relationships and `users/u1`, `posts/p1` (an internal `author`, a dangling `other`, an external `ext`). */
async function rig(): Promise<{ send(method: string, target: string, headers?: Record<string, string>, body?: unknown): Promise<Response>; server: CrudServer }> {
  const server = makeServer(true);
  const handle = createFetchHandler(server);
  const send = (method: string, target: string, headers: Record<string, string> = {}, body?: unknown): Promise<Response> =>
    handle(new Request(`${ORIGIN}${target}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  await send("POST", "/users", { "content-type": ECSON }, { _id: "u1", name: "Ana" });
  await send("POST", "/posts", { "content-type": ECSON }, {
    _id: "p1",
    author: { $rel: { collection: "users", id: "u1" } },
    other: { $rel: { collection: "users", id: "zz" } },
    ext: { $rel: "https://example.com/a" },
  });
  return { send, server };
}

describe("@expand (HTTP_CONTROL_PARAMS, HTTP_EXTENSION_SECTIONS)", () => {
  test("with Relationships it is the text control parameter params.expand, as sent", async () => {
    const server = makeServer(true);
    for (const target of ["/posts/p1?@expand=author", "/posts?@expand=author"]) {
      const op = await mapped(server, "GET", target);
      assert.deepEqual(op.params, { expand: "author" }, target);
      assert.equal(op.warnings, undefined, target);
    }
    assert.deepEqual((await mapped(server, "GET", "/posts/p1?@expand=author,tags.owner&@fields=title")).params, { expand: "author,tags.owner", fields: "title" });
    assert.deepEqual((await mapped(server, "GET", "/posts/p1?@expand=")).params, { expand: "" });
  });

  test("given twice it is 400 INVALID_INPUT (HTTP_PARAM_VALUES)", async () => {
    const mapping = await toOperationRequest(makeServer(true), new Request(`${ORIGIN}/posts/p1?@expand=a&@expand=b`));
    if (mapping.kind !== "response") assert.fail("expected a response");
    assert.deepEqual([mapping.response.status, mapping.error.code, mapping.error.rule], [400, "INVALID_INPUT", "HTTP_PARAM_VALUES"]);
  });

  test("without Relationships it is an unknown control: PARAM_IGNORED @expand, no Parameter (HTTP_UNKNOWN_CONTROL)", async () => {
    const op = await mapped(makeServer(false), "GET", "/posts/p1?@expand=author&@expand=other");
    assert.equal(op.params, undefined);
    assert.deepEqual(op.warnings?.map((w) => [w.code, w.parameter]), [["PARAM_IGNORED", "@expand"]]);
  });

  test("a Custom Parameter named expand is the control with Relationships (HTTP_CUSTOM_PARAMS) and a Custom Parameter without", async () => {
    assert.deepEqual((await mapped(makeServer(true, ["expand"]), "GET", "/posts?@expand=author")).params, { expand: "author" });
    assert.deepEqual((await mapped(makeServer(false, ["expand"]), "GET", "/posts?@expand=author")).params, { custom: { expand: "author" } });
  });

  test("on a write the Parameter is passed through and the Warning names @expand (httpWarnings)", async () => {
    const { send, server } = await rig();
    assert.deepEqual((await mapped(server, "DELETE", "/posts/p1?@expand=author")).params, { expand: "author" });
    const response = await send("PATCH", "/posts/p1?@expand=author", { "content-type": "application/merge-patch+json" }, { title: "T" });
    assert.equal(response.status, 200);
    assert.deepEqual(decodeWarnings([response.headers.get("warning") as string]).map((w) => [w.code, w.parameter]), [["PARAM_IGNORED", "@expand"]]);
    assert.deepEqual(
      httpWarnings(server, [{ code: "PARAM_IGNORED", message: "m", parameter: "expand" }]),
      [{ code: "PARAM_IGNORED", message: "m", parameter: "@expand" }],
    );
  });
});

describe("expansion end to end (REL_EXPAND, REL_EXPAND_MISSING, REL_EXPAND_EXTERNAL)", () => {
  test("get and list put the referenced Resource in data; the plain JSON form is a plain collection object", async () => {
    const { send } = await rig();
    const author = { collection: "users", id: "u1", data: { _id: "u1", name: "Ana" } };
    const got = await send("GET", "/posts/p1?@expand=author");
    assert.equal(got.headers.get("content-type"), ECSON);
    assert.deepEqual((JSON.parse(await got.text()) as { author: unknown }).author, { $rel: author });
    const plain = await send("GET", "/posts/p1?@expand=author", { accept: "application/json" });
    assert.deepEqual((JSON.parse(await plain.text()) as { author: unknown }).author, author);
    const listed = await send("GET", "/posts?@expand=author");
    assert.deepEqual((JSON.parse(await listed.text()) as { author: unknown }[])[0]?.author, { $rel: author });
  });

  test("a missing target and an external reference are Warnings with their members; strict fails with STRICT_WARNINGS", async () => {
    const { send } = await rig();
    const lenient = await send("GET", "/posts/p1?@expand=other,ext");
    assert.equal(lenient.status, 200);
    assert.deepEqual(
      decodeWarnings([lenient.headers.get("warning") as string]).map((w) => [w.code, w.field, w.id]),
      [["EXPAND_IGNORED", "ext", undefined], ["REFERENCE_NOT_FOUND", "other", "zz"]],
    );
    const strict = await send("GET", "/posts/p1?@expand=other,ext", { prefer: "handling=strict" });
    assert.equal(strict.status, 422);
    assert.equal(((await strict.json()) as { code: string }).code, "STRICT_WARNINGS");
  });

  test("an invalid Expand Parameter is 400 INVALID_INPUT", async () => {
    const { send } = await rig();
    for (const target of ["/posts/p1?@expand=-author", "/posts?@expand=a,,b"]) {
      const response = await send("GET", target);
      assert.equal(response.status, 400, target);
      assert.equal(((await response.json()) as { code: string }).code, "INVALID_INPUT", target);
    }
  });
});
