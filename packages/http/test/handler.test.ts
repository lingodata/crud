import { createCrudServer, CrudError } from "@crud-api/core";
import type { CrudServer } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import * as root from "@crud-api/http";
import { createFetchHandler } from "../src/handler.ts";
import { decodeSpecs, decodeWarnings } from "../src/headers.ts";
import type { HttpOptions } from "../src/request.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

const ORIGIN = "http://api.test";
const CORRELATION = "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90";

function makeServer(): CrudServer {
  const provider = createMemoryProvider({ collections: { orders: {} } });
  provider.testing.seed("orders", [{ _id: "r1", n: 1 }]);
  return createCrudServer({ provider });
}

function handlerOf(options?: HttpOptions, server: CrudServer = makeServer()): (method: string, target: string, init?: { headers?: Record<string, string>; body?: string }) => Promise<Response> {
  const handle = createFetchHandler(server, options);
  return (method, target, init = {}) =>
    handle(new Request(`${ORIGIN}${target}`, { method, ...(init.headers === undefined ? {} : { headers: init.headers }), ...(init.body === undefined ? {} : { body: init.body }) }));
}

async function problem(response: Response): Promise<{ code: string; detail: string; status: number }> {
  assert.equal(response.headers.get("content-type"), "application/problem+json");
  return JSON.parse(await response.text()) as { code: string; detail: string; status: number };
}

describe("createFetchHandler", () => {
  test("is exported by the package", () => {
    assert.equal(root.createFetchHandler, createFetchHandler);
  });

  test("registers the HTTP codes once, so CONDITION_IGNORED reaches the Client (WARN_EXTENSION_CODES)", async () => {
    const server = makeServer();
    const send = handlerOf({}, server);
    createFetchHandler(server); // a second handler on the same server: registration is idempotent
    const response = await send("GET", "/orders/r1?status=paid");
    assert.equal(response.status, 200);
    assert.deepEqual(decodeWarnings([response.headers.get("warning") as string]).map((w) => [w.code, w.parameter]), [["CONDITION_IGNORED", "status"]]);
  });

  test("@sort takes indexed paths; a path through an array gives the Warning SORT_ARRAY_PATH with field (SORTING_ARRAY_PATH)", async () => {
    const provider = createMemoryProvider({ collections: { orders: {} } });
    provider.testing.seed("orders", [
      { _id: "a", lines: [{ q: 5 }, { q: 9 }] },
      { _id: "b", lines: { q: 7 } },
      { _id: "c", lines: [{ q: 1 }] },
    ]);
    const send = handlerOf({}, createCrudServer({ provider }));
    const body = async (response: Response): Promise<unknown[]> => (JSON.parse(await response.text()) as { _id: string }[]).map((r) => r._id);
    for (const target of ["/orders?@sort=lines[0].q", "/orders?@sort=lines%5B0%5D.q"]) {
      const indexed = await send("GET", target, { headers: { accept: "application/json" } });
      assert.equal(indexed.status, 200);
      assert.deepEqual(await body(indexed), ["b", "c", "a"]);
      assert.equal(indexed.headers.get("warning"), null);
    }
    const crossing = await send("GET", "/orders?@sort=-lines.q", { headers: { accept: "application/json" } });
    assert.deepEqual(await body(crossing), ["b", "a", "c"]);
    assert.equal(crossing.headers.get("warning"), '"SORT_ARRAY_PATH";message="the sort path lines.q crosses an array without an index, so it sorts as a missing value";field="lines.q"');
    assert.deepEqual(decodeWarnings([crossing.headers.get("warning") as string]).map((w) => [w.code, w.field]), [["SORT_ARRAY_PATH", "lines.q"]]);
    assert.equal((await send("GET", "/orders?@fields=lines[0]")).status, 400); // FIELD_LIST_NO_INDEX
  });

  test("routes, executes and maps: a write and a read", async () => {
    const send = handlerOf();
    const created = await send("POST", "/orders", { headers: { "content-type": "application/json" }, body: '{"_id":"a","n":2}' });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get("content-location"), `${ORIGIN}/orders/a`);
    const read = await send("GET", "/orders/a", { headers: { accept: "application/json" } });
    assert.deepEqual(JSON.parse(await read.text()), { _id: "a", n: 2 });
  });

  test("early protocol failures come back as they are (404, 405 with Allow)", async () => {
    const send = handlerOf();
    assert.equal((await send("GET", "/orders/r1/x")).status, 404);
    const notAllowed = await send("POST", "/orders/r1");
    assert.equal(notAllowed.status, 405);
    assert.equal(notAllowed.headers.get("allow"), "GET, HEAD, PATCH, PUT, DELETE");
  });

  test("a thrown value is a 500 INTERNAL with a generic detail, never the thrown message", async () => {
    const real = makeServer();
    const throwing: CrudServer = {
      ...real,
      registerProtocol: (protocol) => real.registerProtocol(protocol),
      execute: () => {
        throw new Error("secret connection string");
      },
    };
    const response = await handlerOf({}, throwing)("GET", "/orders", { headers: { "correlation-id": CORRELATION } });
    assert.equal(response.status, 500);
    const body = await problem(response);
    assert.equal(body.code, "INTERNAL");
    assert.equal(body.status, 500);
    assert.ok(!body.detail.includes("secret"));
    assert.deepEqual(decodeSpecs(response.headers.get("crud-specs") as string), { base: "0.2.0" });
    assert.equal(response.headers.get("correlation-id"), CORRELATION);

    const badCodec: CrudServer = {
      ...real,
      registerProtocol: (protocol) => real.registerProtocol(protocol),
      execute: (operation) => real.execute(operation),
      codec: {
        ...real.codec,
        stringify: () => {
          throw new Error("secret codec");
        },
      },
    };
    const failed = await handlerOf({}, badCodec)("GET", "/orders/r1");
    assert.equal(failed.status, 500);
    assert.ok(!(await problem(failed)).detail.includes("secret"));
  });

  test("an engine that rejects: also 500", async () => {
    const real = makeServer();
    const rejecting: CrudServer = { ...real, registerProtocol: (p) => real.registerProtocol(p), execute: () => Promise.reject(new Error("secret")) };
    assert.equal((await handlerOf({}, rejecting)("GET", "/orders")).status, 500);
  });
});

describe("createFetchHandler: hostile header fields (review focus 1)", () => {
  test("Expect-Match that is not a decimal integer: 400 INVALID_INPUT, never 500", async () => {
    const send = handlerOf();
    for (const value of ["1.5", "-1", "01", "99999999999999999999", "abc", ""]) {
      const response = await send("PATCH", "/orders?n=1", { headers: { "content-type": "application/merge-patch+json", "expect-match": value }, body: '{"n":0}' });
      assert.equal(response.status, 400, JSON.stringify(value));
      assert.equal((await problem(response)).code, "INVALID_INPUT");
    }
  });

  test("malformed CRUD-Require: 400 INVALID_INPUT; an unsatisfiable range: 400 NEGOTIATION", async () => {
    const send = handlerOf();
    for (const value of ["base", "base=1", "base=\"x", "(((", 'base=?1']) {
      const response = await send("GET", "/orders", { headers: { "crud-require": value } });
      assert.equal(response.status, 400, value);
      assert.equal((await problem(response)).code, "INVALID_INPUT", value);
    }
    const unsatisfied = await send("GET", "/orders", { headers: { "crud-require": 'base="^9.0.0"' } });
    assert.equal(unsatisfied.status, 400);
    assert.equal((await problem(unsatisfied)).code, "NEGOTIATION");
  });

  test("malformed Accept and Prefer are ignored as the rules say", async () => {
    const send = handlerOf();
    for (const accept of [";;;", ",,,", "application/json;q=1.5, */*;q=-1", 'x/y;q="0.5"', "*/json"]) {
      const response = await send("GET", "/orders", { headers: { accept } });
      assert.ok(response.status === 200 || response.status === 406, `${accept}: ${response.status}`);
    }
    for (const prefer of [";", "return", "return=", 'handling=strict; allow="', "handling=STRICT", "=,=,="]) {
      assert.equal((await send("GET", "/orders", { headers: { prefer } })).status, 200, prefer);
    }
  });

  test("an invalid Correlation-ID or traceparent is ignored: the engine generates one", async () => {
    const send = handlerOf();
    const response = await send("GET", "/orders", { headers: { "correlation-id": "NOT-A-UUID", traceparent: "ff-xyz" } });
    assert.equal(response.status, 200);
    assert.notEqual(response.headers.get("correlation-id"), "NOT-A-UUID");
  });
});

describe("createFetchHandler: bodies (review focus 3)", () => {
  test("an empty POST body is 400; a missing or wrong Content-Type is 415 with Accept", async () => {
    const send = handlerOf();
    const empty = await send("POST", "/orders", { headers: { "content-type": "application/json" }, body: "" });
    assert.equal(empty.status, 400);
    const missing = await send("POST", "/orders", { body: '{"n":1}' });
    assert.equal(missing.status, 415);
    const wrong = await send("POST", "/orders", { headers: { "content-type": "text/plain" }, body: '{"n":1}' });
    assert.equal(wrong.status, 415);
    assert.equal(wrong.headers.get("accept"), "application/vnd.ecson+json, application/json");
  });

  test("JSON5 only when enabled", async () => {
    const json5 = '{_id: "j", n: 1,}';
    assert.equal((await handlerOf()("POST", "/orders", { headers: { "content-type": "application/json" }, body: json5 })).status, 201);
    const strict = await handlerOf({ json5: false })("POST", "/orders", { headers: { "content-type": "application/json" }, body: json5 });
    assert.equal(strict.status, 400);
    assert.equal((await problem(strict)).code, "INVALID_INPUT");
  });

  test("ECSON-looking objects in an application/json body stay plain objects (HTTP_PLAIN_JSON)", async () => {
    const send = handlerOf();
    const at = { $date: "2026-11-06T12:00:00.000Z" };
    // Plain JSON: `{ "$date": ... }` is an object with a Field named `$date`, which Field names refuse; not a date.
    const plain = await send("POST", "/orders", { headers: { "content-type": "application/json" }, body: JSON.stringify({ _id: "p", at }) });
    assert.equal(plain.status, 400);
    const failure = await problem(plain);
    assert.equal(failure.code, "INVALID_INPUT");
    assert.match(failure.detail, /\$date/);
    // Labeled ECSON, the same text is a date.
    assert.equal((await send("POST", "/orders", { headers: { "content-type": "application/vnd.ecson+json" }, body: JSON.stringify({ _id: "e", at }) })).status, 201);
    const typed = makeServer().codec.parse(await (await send("GET", "/orders/e")).text()) as { at: unknown };
    assert.ok(typed.at instanceof Date);
    const asPlain = JSON.parse(await (await send("GET", "/orders/e", { headers: { accept: "application/json" } })).text()) as { at: unknown };
    assert.equal(asPlain.at, "2026-11-06T12:00:00.000Z");
  });

  describe("nesting depth (D108): hostile bodies are 400, never a 500 or a Collection that cannot be listed", () => {
    const nest = (n: number): string => "[".repeat(n) + "]".repeat(n);
    async function unchanged(send: ReturnType<typeof handlerOf>): Promise<void> {
      for (const accept of ["application/vnd.ecson+json", "application/json"]) {
        const list = await send("GET", "/orders", { headers: { accept } });
        assert.equal(list.status, 200);
        assert.deepEqual(JSON.parse(await list.text()), [{ _id: "r1", n: 1 }]);
      }
    }
    /** `early`: refused by the adapter while reading the body (no Correlation ID is generated before the engine runs). */
    async function depthProblem(response: Response, code: string, early = true): Promise<void> {
      assert.equal(response.status, 400);
      assert.equal(response.headers.get("correlation-id") === null, early, early ? "refused by the adapter" : "refused by the engine");
      const body = (await problem(response)) as unknown as { code: string; ecsonCode?: string };
      assert.equal(body.code, code);
      assert.equal(body.ecsonCode, "DEPTH_LIMIT");
    }
    for (const depth of [2000, 200_000]) {
      test(`an application/json Resource nested ${depth} deep`, async () => {
        const send = handlerOf();
        await depthProblem(await send("POST", "/orders", { headers: { "content-type": "application/json" }, body: `{"x":${nest(depth)}}` }), "INVALID_INPUT");
        await depthProblem(await send("PUT", "/orders/r1", { headers: { "content-type": "application/json" }, body: `{"x":${nest(depth)}}` }), "INVALID_INPUT");
        await unchanged(send);
      });
      test(`a Merge Patch and a JSON Patch nested ${depth} deep`, async () => {
        const send = handlerOf();
        await depthProblem(await send("PATCH", "/orders/r1", { headers: { "content-type": "application/merge-patch+json" }, body: `{"x":${nest(depth)}}` }), "INVALID_PATCH");
        await depthProblem(
          await send("PATCH", "/orders/r1", { headers: { "content-type": "application/json-patch+json" }, body: `[{"op":"add","path":"/x","value":${nest(depth)}}]` }),
          "INVALID_PATCH",
        );
        await unchanged(send);
      });
    }
    test("an ECSON Resource the parser accepts but a list could not carry is refused by the engine (400)", async () => {
      const send = handlerOf();
      // {"x": [[...]]} with 999 arrays nests 1000 levels: the ECSON parser reads it, the list around it would be 1001.
      await depthProblem(await send("POST", "/orders", { headers: { "content-type": "application/vnd.ecson+json" }, body: `{"x":${nest(999)}}` }), "INVALID_INPUT", false);
      assert.equal((await send("POST", "/orders", { headers: { "content-type": "application/vnd.ecson+json" }, body: `{"_id":"ok","x":${nest(998)}}` })).status, 201);
      assert.equal((await send("GET", "/orders")).status, 200);
      assert.equal((await send("GET", "/orders", { headers: { accept: "application/json" } })).status, 200);
    });
  });

  test("Problem Details keep typed values of data in their plain JSON form (a bigint in a provider CONFLICT)", async () => {
    const provider = createMemoryProvider({ collections: { orders: {} } });
    const server = createCrudServer({ provider });
    provider.execute = async () => {
      throw new CrudError("CONFLICT", "dup", { data: { n: 5n, at: new Date("2026-01-01T00:00:00.000Z") } });
    };
    const response = await handlerOf({}, server)("POST", "/orders", { headers: { "content-type": "application/json" }, body: '{"_id":"a"}' });
    assert.equal(response.status, 409);
    assert.equal(response.headers.get("content-type"), "application/problem+json");
    const text = await response.text();
    assert.match(text, /"n":5[,}]/);
    const body = JSON.parse(text) as { code: string; n: number; at: string };
    assert.equal(body.code, "CONFLICT");
    assert.equal(body.at, "2026-01-01T00:00:00.000Z");
  });

  test("a Problem whose data cannot be serialized at all is the generic INTERNAL 500", async () => {
    const provider = createMemoryProvider({ collections: { orders: {} } });
    const server = createCrudServer({ provider });
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    provider.execute = async () => {
      throw new CrudError("CONFLICT", "dup", { data: { loop } });
    };
    const response = await handlerOf({}, server)("POST", "/orders", { headers: { "content-type": "application/json" }, body: '{"_id":"a"}' });
    assert.equal(response.status, 500);
    const body = await problem(response);
    assert.equal(body.code, "INTERNAL");
    assert.equal(body.detail, "the Server failed to answer the request");
    assert.equal(body.status, 500);
  });

});
