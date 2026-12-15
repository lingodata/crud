import { cpSync, mkdirSync, mkdtempSync, rmSync, appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VectorCase } from "@crud-api/conformance";
import { repoRoot } from "../conformance/runner/vectors.ts";
import { assert, harness } from "../test-support/harness.ts";
import { absentOf, classify, collectionOfTarget, collectionsOf, listsAll, main, notebookOf, renderNotebook, rewriteExpected, staleNotebooks, usedCollectionsOf, writeNotebooks } from "./http-notebooks.ts";
import { mongoUrl, postgresUrl, startReferenceServer } from "./notebooks-server.ts";
import { checkOutcomes, EXPECTED_OUTCOMES, failuresOf, mergeJunit, parseArgs, unexpectedSkipsOf } from "./run-notebooks.ts";

const { describe, test } = harness(import.meta.url);

const ID = "0190a5f2-9a00-7c00-8000-00000000abcd";
const OP = "0190a5f2-9a00-7c00-8000-00000000abce";

const httpCase = (over: Partial<VectorCase> = {}): VectorCase => ({
  name: "read an order",
  rule: "HTTP_READ",
  op: "http",
  input: { method: "GET", target: "/orders/a" },
  expect: { status: 200 },
  ...over,
});

const withExtensions = (...extensions: unknown[]): Record<string, unknown> => ({ server: { extensions } });

/** The reason a case is left out (fails when it is black box). */
function reasonOf(testCase: VectorCase): string {
  const c = classify(testCase);
  assert.equal(c.blackBox, false, "left out");
  return c.blackBox ? "" : c.reason;
}

describe("http-notebooks classify", () => {
  test("a plain HTTP case is black box", () => {
    assert.deepEqual(classify(httpCase()), { blackBox: true });
    const withFixtures = httpCase({ fixtures: { orders: [{ type: "object", value: { _id: "a", total: 1 } }] }, options: { clock: "2025-12-01T00:00:00.000Z", ids: [ID] } });
    assert.deepEqual(classify(withFixtures), { blackBox: true });
  });

  test("a pure operation is left out", () => {
    assert.match(reasonOf(httpCase({ op: "parseAccept", input: "text/plain" })), /pure operation `parseAccept`/);
  });

  test("an engine-level sequence step is left out", () => {
    const steps = [
      { op: "execute", input: { op: "create" }, expect: { ok: true } },
      { op: "http", input: { method: "GET", target: "/orders/a" }, expect: { status: 200 } },
    ];
    assert.match(reasonOf(httpCase({ op: "sequence", input: steps, expect: {} })), /sequence step `execute`/);
  });

  test("injected configuration is left out", () => {
    assert.match(reasonOf(httpCase({ options: { provider: { failWrites: true } } })), /options\.provider\.failWrites/);
    assert.match(reasonOf(httpCase({ options: { server: { limits: { maxLimit: 5 } } } })), /options\.server\.limits/);
    assert.match(reasonOf(httpCase({ options: { http: { callbacks: [] } } })), /callbacks/);
    assert.match(reasonOf(httpCase({ options: { other: 1 } })), /option `other`/);
  });

  test("allowed options keep the case black box", () => {
    assert.equal(classify(httpCase({ options: { provider: { nativeTypesIncluding: ["date"] }, server: { system: true } } })).blackBox, true);
  });

  test("extension options other than async operationIds are left out", () => {
    const configured = httpCase({ options: withExtensions({ extension: "async", options: { operations: ["deleteByQuery"] } }) });
    assert.match(reasonOf(configured), /extension configuration `async\.operations`/);
    const ids = httpCase({ options: withExtensions({ extension: "async", options: { operationIds: [OP] } }) });
    assert.equal(classify(ids).blackBox, true);
    assert.equal(classify(httpCase({ options: withExtensions("views", { extension: "metadata" }) })).blackBox, true);
  });

  test("server-managed fixtures are left out", () => {
    // A `status` in `_meta` cannot be reproduced by writes through the API.
    const meta = httpCase({ fixtures: { orders: [{ type: "object", value: { _id: "a", _meta: { type: "object", value: { status: "deleted" } } } }] } });
    assert.match(reasonOf(meta), /fixtures with server-managed `_meta`/);
    assert.match(reasonOf(httpCase({ fixtures: { "@operations": [] } })), /fixtures of `@operations`/);
  });

  test("a malformed percent escape in the target is left out", () => {
    assert.match(reasonOf(httpCase({ input: { method: "GET", target: "/orders/%E0%A4%A" } })), /malformed percent escape/);
    assert.equal(classify(httpCase({ input: { method: "GET", target: "/orders/S%C3%A3o" } })).blackBox, true);
  });

  test("a request after a 202 step is left out until settle", () => {
    const accepted = { op: "http", input: { method: "POST", target: "/orders" }, expect: { status: 202 } };
    const read = { op: "http", input: { method: "GET", target: "/orders/a" }, expect: { status: 200 } };
    assert.match(reasonOf(httpCase({ op: "sequence", input: [accepted, read], expect: {} })), /a request while an accepted operation waits for `settle`/);
    assert.equal(classify(httpCase({ op: "sequence", input: [accepted, { op: "settle" }, read], expect: {} })).blackBox, true);
    assert.match(reasonOf(httpCase({ op: "sequence", input: [accepted, { op: "clock", input: "2025-12-01T00:00:01.000Z" }, { op: "settle" }, read], expect: {} })), /clock moves/);
  });

  test("an exact body text holding an injected ID is left out", () => {
    const text = httpCase({ options: { ids: [ID] }, expect: { status: 200, bodyText: `{"_id":"${ID}"}` } });
    assert.match(reasonOf(text), /exact body text/);
    assert.equal(classify(httpCase({ options: { ids: [ID] }, expect: { status: 200, bodyText: "{}" } })).blackBox, true);
  });
});

describe("http-notebooks notebookOf", () => {
  const rule = (code: string, spec: string, file: string) => [code, { code, spec, file }] as const;
  const rules = new Map([
    rule("HTTP_SCHEMA_DOC", "http", "07-schema.md"),
    rule("HTTP_CONTROL_PARAMS", "http", "03-parameters.md"),
    rule("HTTP_ASYNC_202", "http", "06-async.md"),
    rule("HTTP_VIEWS_LIST", "views", "02-views.md"),
    rule("RES_CONFLICT", "base", "03-resources.md"),
  ]);

  test("an HTTP rule of the schema section goes to the schema notebook", () => {
    assert.equal(notebookOf(httpCase({ rule: "HTTP_SCHEMA_DOC" }), rules), "schema");
  });

  test("a control rule alone goes to the extension the case enables", () => {
    const enabled = httpCase({ rule: "HTTP_CONTROL_PARAMS", options: withExtensions("relationships") });
    assert.equal(notebookOf(enabled, rules), "relationships");
  });

  test("base only rules go to base", () => {
    assert.equal(notebookOf(httpCase({ rule: ["HTTP_CONTROL_PARAMS", "RES_CONFLICT"] }), rules), "base");
    assert.equal(notebookOf(httpCase({ rule: "UNKNOWN_RULE" }), rules), "base");
  });

  test("the most dependent extension wins", () => {
    assert.equal(notebookOf(httpCase({ rule: ["HTTP_VIEWS_LIST", "HTTP_ASYNC_202"] }), rules), "async");
    assert.equal(notebookOf(httpCase({ rule: ["HTTP_VIEWS_LIST", "HTTP_SCHEMA_DOC"] }), rules), "views");
  });
});

describe("http-notebooks rewriteExpected", () => {
  const injected = new Map([[ID, "id1"]]);
  const instant = "2025-12-01T00:00:00.000Z";

  test("an instant of the injected clock is checked for form only", () => {
    assert.deepEqual(rewriteExpected({ at: instant }, new Set(), injected), { at: { type: "match", kind: "instant", bind: `instant:${instant}` } });
  });

  test("an instant the case wrote stays a string", () => {
    assert.deepEqual(rewriteExpected({ at: instant }, new Set([instant]), injected), { at: instant });
  });

  test("an HTTP date becomes an http-date matcher", () => {
    assert.deepEqual(rewriteExpected(["Mon, 01 Dec 2025 00:00:00 GMT"], new Set(), injected), [{ type: "match", kind: "http-date", bind: `instant:${instant}` }]);
  });

  test("an injected ID is bound", () => {
    assert.deepEqual(rewriteExpected({ _id: ID }, new Set(), injected), { _id: { type: "match", kind: "bind", name: "id1" } });
  });

  test("a URL holding an injected ID becomes a template", () => {
    assert.deepEqual(rewriteExpected(`http://crud.test/@operations/${ID}`, new Set(), injected), {
      type: "match",
      kind: "template",
      parts: ["http://crud.test/@operations/", { bind: "id1" }],
    });
  });

  test("other values and matchers are kept", () => {
    const matcher = { type: "match", kind: "uuidv7" };
    assert.deepEqual(rewriteExpected({ a: "plain", b: 1, c: null, d: matcher }, new Set(), injected), { a: "plain", b: 1, c: null, d: matcher });
  });
});

describe("http-notebooks absentOf", () => {
  const request = (target: string, headers?: Record<string, string>): VectorCase => httpCase({ input: { method: "GET", target, ...(headers === undefined ? {} : { headers }) } });

  test("a surface of an extension the case does not enable", () => {
    assert.deepEqual(absentOf(request("/@schema")), ["schema"]);
    assert.deepEqual(absentOf(request("/orders?@expand=author")), ["relationships"]);
    assert.deepEqual(absentOf(request("/orders", { Prefer: "respond-async" })), ["async"]);
    assert.deepEqual(absentOf(request("/orders", { "CRUD-Require": 'views="^0.1.0"' })), ["views"]);
    assert.deepEqual(absentOf(request("/orders", { "If-Match": '"1"' })), ["metadata"]);
  });

  test("nothing when the case enables the extension, or uses no surface", () => {
    assert.deepEqual(absentOf({ ...request("/@schema"), options: withExtensions("schema") }), []);
    assert.deepEqual(absentOf({ ...request("/orders", { Prefer: "respond-async" }), options: withExtensions({ extension: "async" }) }), []);
    assert.deepEqual(absentOf(request("/orders/a")), []);
  });
});

describe("http-notebooks collections", () => {
  test("collectionsOf gathers fixtures, targets, state and $rel collections", () => {
    const testCase = httpCase({
      fixtures: { orders: [], "customers/@views": [], "@schema": [] },
      input: { method: "POST", target: "/invoices", body: { buyer: { $rel: { collection: "people", id: "p" } } } },
      expect: { status: 200, state: { stock: [] } },
    });
    assert.deepEqual(collectionsOf(testCase).sort(), ["customers", "invoices", "orders", "people", "stock"]);
  });

  test("collectionsOf reads a $rel in the description language and the schema target", () => {
    const rel = { type: "unknown", tag: "$rel", value: { collection: "authors", id: "x" } };
    const testCase = httpCase({ fixtures: { books: [{ type: "object", value: { author: rel } }] }, input: { method: "GET", target: "/@schema/shelves" } });
    assert.deepEqual(collectionsOf(testCase).sort(), ["authors", "books", "shelves"]);
  });

  test("collectionOfTarget", () => {
    assert.equal(collectionOfTarget("/orders/a?x=1"), "orders");
    assert.equal(collectionOfTarget("/@schema/customers"), "customers");
    assert.equal(collectionOfTarget("/@schema"), undefined);
    assert.equal(collectionOfTarget("/@operations/x"), undefined);
    assert.equal(collectionOfTarget("/"), undefined);
    assert.equal(collectionOfTarget("/S%C3%A3o"), "São");
  });
});

describe("http-notebooks renderNotebook", () => {
  const generated = (testCase: VectorCase) => [{ file: "http/test.json", index: 0, testCase, notebook: "base" as const }];
  const render = (testCase: VectorCase): string => renderNotebook("base", generated(testCase));

  test("a plain case", () => {
    const out = render(httpCase({ fixtures: { orders: [{ type: "object", value: { _id: "a", total: 1 } }] } }));
    assert.match(out, /^# @name base_001_read_an_order$/m);
    assert.match(out, /^# Case: read an order$/m);
    assert.match(out, /^# Rules: HTTP_READ$/m);
    assert.ok(out.includes("GET {{baseUrl}}/{{c.orders}}/a\n"), "request line");
    assert.ok(out.includes("await crud.begin("), "begin script");
    assert.ok(out.includes("await crud.verify("), "verify script");
  });

  test("no comment line starts with @ except # @name", () => {
    // 21 words fill the first line to column 110: "@views" would start the next one if lines could break before it.
    const name = `${"word ".repeat(21)}@views and @operations stay`;
    const out = render(httpCase({ name, note: `@schema ${name}` }));
    assert.doesNotMatch(out, /^#\s*@(?!name )/m);
    assert.ok(out.includes("word @views and @operations stay"), "no break before @views");
    assert.match(out, /^# Case: word /m);
    assert.match(out, /^# Note: @schema word /m);
  });

  test("a body with braces is set by a script", () => {
    const out = render(httpCase({ input: { method: "POST", target: "/orders", body: { note: "{{min}}" } } }));
    assert.ok(out.includes("{{@request"), "request script");
    assert.ok(out.includes("crud.body("), "crud.body");
    assert.ok(!out.includes('"note": "{{min}}"'), "not in the request body");
  });

  test("a body without braces is written in the request", () => {
    const out = render(httpCase({ input: { method: "POST", target: "/orders", body: { note: "hi" } } }));
    assert.ok(out.includes('"note": "hi"'));
    assert.ok(!out.includes("{{@request"));
  });

  test("QUERY is set by a script and the request line uses GET", () => {
    const out = render(httpCase({ input: { method: "QUERY", target: "/orders", body: { a: 1 } } }));
    assert.ok(out.includes("{{@request"));
    assert.ok(out.includes('request.method = "QUERY";'));
    assert.ok(out.includes("GET {{baseUrl}}/{{c.orders}}\n"));
  });

  test("a raw body goes through request.body", () => {
    const out = render(httpCase({ input: { method: "POST", target: "/orders", bodyText: '{"a":' } }));
    assert.ok(out.includes('request.body = "{\\"a\\":";'));
  });

  test("steps of a sequence get their own regions", () => {
    const steps = [
      { op: "http", input: { method: "POST", target: "/orders", body: { _id: "a" } }, expect: { status: 201 } },
      { op: "clock", input: "2025-12-01T00:00:10.000Z" },
      { op: "http", input: { method: "GET", target: "/orders/a" }, expect: { status: 200 } },
    ];
    const out = render(httpCase({ op: "sequence", input: steps, expect: {} }));
    assert.match(out, /^# @name base_001_s1_read_an_order$/m);
    assert.match(out, /^# @name base_001_s2_read_an_order$/m);
    assert.ok(out.includes("await crud.step("));
    assert.ok(out.includes('"clock":"2025-12-01T00:00:10.000Z"'));
  });
});

describe("http-notebooks files", () => {
  test("the committed notebooks are fresh", () => {
    const log = console.log;
    console.log = () => undefined;
    try {
      assert.equal(main(["--check", "--root", repoRoot]), 0, "run `bun run notebooks` and commit the result");
    } finally {
      console.log = log;
    }
    assert.deepEqual(staleNotebooks(repoRoot), []);
  });

  test("a changed or extra file is reported as stale", () => {
    const root = mkdtempSync(join(tmpdir(), "http-notebooks-"));
    try {
      cpSync(join(repoRoot, "specs"), join(root, "specs"), { recursive: true });
      cpSync(join(repoRoot, "conformance", "vectors", "http"), join(root, "conformance", "vectors", "http"), { recursive: true });
      mkdirSync(join(root, "conformance", "http"), { recursive: true });
      cpSync(join(repoRoot, "conformance", "http", "crud-conformance.cjs"), join(root, "conformance", "http", "crud-conformance.cjs"));
      assert.ok(staleNotebooks(root).length > 0, "nothing written yet");
      writeNotebooks(root);
      assert.deepEqual(staleNotebooks(root), []);
      appendFileSync(join(root, "conformance", "http", "base.http"), "# edited by hand\n");
      assert.deepEqual(staleNotebooks(root), [join("conformance", "http", "base.http")]);
      writeNotebooks(root);
      assert.deepEqual(staleNotebooks(root), []);
      writeFileSync(join(root, "packages", "conformance", "http", "old.http"), "GET http://x\n");
      assert.deepEqual(staleNotebooks(root), [join("packages", "conformance", "http", "old.http")]);
      writeNotebooks(root);
      assert.deepEqual(staleNotebooks(root), []);
    } finally {
      rmSync(root, { recursive: true });
    }
  });
});

describe("http-notebooks collection mode", () => {
  test("usedCollectionsOf: targets, states and the $rel targets of used fixtures, not unused fixtures", () => {
    const c = {
      name: "views",
      rule: "HTTP_ENDPOINTS",
      op: "http",
      input: { method: "GET", target: "/posts/p1" },
      fixtures: {
        posts: [{ type: "object", value: { _id: "p1", author: { type: "unknown", tag: "$rel", value: { collection: "users", id: "u1" } } } }],
        users: [{ type: "object", value: { _id: "u1" } }],
        events: [{ type: "object", value: { _id: "e1" } }],
      },
      expect: { status: 200 },
    } as unknown as VectorCase;
    assert.deepEqual(usedCollectionsOf(c), ["posts", "users"]);
  });

  test("listsAll: GET /@schema lists every Collection, GET /@schema/orders does not", () => {
    const of = (target: string) => ({ name: "x", rule: "R", op: "http", input: { method: "GET", target }, expect: { status: 200 } }) as unknown as VectorCase;
    assert.equal(listsAll(of("/@schema")), true);
    assert.equal(listsAll(of("/@schema?@fields=_id")), true);
    assert.equal(listsAll(of("/@schema/orders")), false);
  });
});

describe("run-notebooks reports", () => {
  const junit = (body: string) => `<testsuites tests="1"><testsuite name="base_001" tests="1">${body}</testsuite></testsuites>`;

  test("failuresOf finds failures and errors, also after <properties>", () => {
    assert.deepEqual(failuresOf(junit('<testcase name="status 200"><failure message="x"/></testcase>')), ["base_001: status 200"]);
    assert.deepEqual(failuresOf(junit('<testcase name="boom"><properties><property name="a" value="b"/></properties><error message="x"/></testcase>')), ["base_001: boom"]);
    assert.deepEqual(failuresOf(junit('<testcase name="ok"/>')), []);
  });

  test("unexpectedSkipsOf allows only the skips a correct reference Server gives", () => {
    assert.deepEqual(unexpectedSkipsOf(junit('<testcase name="skipped: the case checks a Server without metadata, and this Server announces it"><skipped/></testcase>')), []);
    assert.deepEqual(unexpectedSkipsOf(junit('<testcase name="request is skipped"><skipped/></testcase>')), []);
    const bad = '<testcase name="skipped: the fixtures cannot be created: POST orders: 405"><skipped/></testcase>';
    assert.deepEqual(unexpectedSkipsOf(junit(bad)), ["base_001: skipped: the fixtures cannot be created: POST orders: 405"]);
  });

  test("mergeJunit sums the counts of one report per notebook and keeps every suite", () => {
    const report = (suite: string, tests: number, failures: number, disabled: number) =>
      `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="httpyac" tests="${tests}" errors="0" disabled="${disabled}" failures="${failures}" time="1">\n  <testsuite name="${suite}" tests="${tests}"><testcase name="x"${failures > 0 ? '><failure message="m"/></testcase>' : "/>"}</testsuite>\n</testsuites>\n`;
    const merged = mergeJunit([report("base_001_a", 3, 1, 0), report("views_001_b", 2, 0, 1)]);
    assert.match(merged, /<testsuites name="httpyac" tests="5" errors="0" disabled="1" failures="1">/);
    assert.deepEqual(failuresOf(merged), ["base_001_a: x"]);
    assert.match(merged, /views_001_b/);
  });

  test("checkOutcomes takes out the listed failures and skips, and reports a listed case that did neither", () => {
    const report = junit('<testcase name="body"><failure message="x"/></testcase>').replace("base_001", "base_001_get") + junit('<testcase name="skipped: the Server answered 501 UNSUPPORTED: big"><skipped/></testcase>').replace("base_001", "base_002_patch");
    const expected = { base_001: { outcome: "failed", reason: "r" }, base_002: { outcome: "skipped", reason: "r" }, base_003: { outcome: "failed", reason: "r" }, views_009: { outcome: "failed", reason: "r" } } as const;
    assert.deepEqual(checkOutcomes(report, expected, ["base.http"]), { failed: [], unexpectedSkips: [], expected: ["base_001", "base_002"], unmet: ["base_003"] });
    // A failure where the list expects a skip (or no entry at all) stays a failure.
    assert.deepEqual(checkOutcomes(report, { base_002: { outcome: "failed", reason: "r" } }, ["base.http"]).unexpectedSkips, ["base_002_patch: skipped: the Server answered 501 UNSUPPORTED: big"]);
    assert.deepEqual(checkOutcomes(report, {}, ["base.http"]).failed, ["base_001_get: body"]);
  });

  test("EXPECTED_OUTCOMES lists nothing for memory and MongoDB, and gives each PostgreSQL and Notion case a reason citing a decision", () => {
    assert.deepEqual(EXPECTED_OUTCOMES.memory, {});
    assert.deepEqual(EXPECTED_OUTCOMES.mongodb, {});
    for (const [id, { reason }] of Object.entries(EXPECTED_OUTCOMES.postgres)) assert.match(reason, /\(D\d+/, id);
    for (const [id, { reason }] of Object.entries(EXPECTED_OUTCOMES.notion)) assert.match(reason, /\(D\d+/, id);
  });
});

describe("run-notebooks command line", () => {
  test("parseArgs defaults to the memory provider, every notebook, no clock", () => {
    assert.deepEqual(parseArgs([]), { clock: false, assignedIds: false, provider: "memory", junitFile: undefined, notebooks: [] });
  });

  test("parseArgs reads --provider, --clock, --junit and notebook names, flag values are not notebooks", () => {
    const options = parseArgs(["--provider", "mongodb", "--clock", "--assigned-ids", "--junit", "out.http", "base.http", "views.http"]);
    assert.deepEqual(options, { clock: true, assignedIds: true, provider: "mongodb", junitFile: "out.http", notebooks: ["base.http", "views.http"] });
    assert.equal(parseArgs(["--provider", "memory"]).provider, "memory");
    assert.equal(parseArgs(["--provider", "postgres"]).provider, "postgres");
  });

  test("parseArgs fails on an unknown or missing --provider", () => {
    assert.throws(() => parseArgs(["--provider", "sqlite"]), /--provider takes memory, mongodb, postgres or notion, not sqlite/);
    assert.throws(() => parseArgs(["--provider"]), /not nothing/);
  });

  test("the mongodb provider needs CRUD_MONGODB_URL", () => {
    assert.throws(() => mongoUrl({}), /needs CRUD_MONGODB_URL/);
    assert.throws(() => mongoUrl({ CRUD_MONGODB_URL: "" }), /needs CRUD_MONGODB_URL/);
    assert.equal(mongoUrl({ CRUD_MONGODB_URL: "mongodb://localhost:27017" }), "mongodb://localhost:27017");
  });

  const integration = process.env.CRUD_MONGODB_URL ? test : test.skip;
  integration(`the reference Server on MongoDB writes and reads a Resource, then drops its database${process.env.CRUD_MONGODB_URL ? "" : " (CRUD_MONGODB_URL not set)"}`, async () => {
    // The driver is reached through @crud-api/mongodb's test helper, never imported by the root.
    const { databasesNamed, NOTEBOOKS_PREFIX } = await import("../packages/mongodb/test/notebooks-provider.ts");
    const databases = () => databasesNamed(mongoUrl(), NOTEBOOKS_PREFIX);
    const before = new Set(await databases());
    const server = await startReferenceServer(0, { provider: "mongodb" });
    let added: string[] = [];
    try {
      const created = await fetch(`${server.url}/orders`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ _id: "a", total: 1 }) });
      assert.equal(created.status, 201);
      const read = await fetch(`${server.url}/orders/a`);
      assert.equal(read.status, 200);
      assert.equal(((await read.json()) as { total: number }).total, 1);
      // Only this Server's database: another run on the same MongoDB server may add or drop its own meanwhile.
      added = (await databases()).filter((name) => !before.has(name));
      assert.equal(added.length, 1);
    } finally {
      await server.close();
    }
    assert.ok(!(await databases()).includes(added[0]!), `${added[0]} still exists`);
  });

  test("the postgres provider needs CRUD_POSTGRES_URL", () => {
    assert.throws(() => postgresUrl({}), /needs CRUD_POSTGRES_URL/);
    assert.throws(() => postgresUrl({ CRUD_POSTGRES_URL: "" }), /needs CRUD_POSTGRES_URL/);
    assert.equal(postgresUrl({ CRUD_POSTGRES_URL: "postgresql://localhost:25432/crud" }), "postgresql://localhost:25432/crud");
  });

  const postgres = process.env.CRUD_POSTGRES_URL ? test : test.skip;
  postgres(`the reference Server on PostgreSQL writes and reads a Resource in a notebooks.sql table, then drops its schema${process.env.CRUD_POSTGRES_URL ? "" : " (CRUD_POSTGRES_URL not set)"}`, async () => {
    // pg is reached through @crud-api/postgres's test helper, never imported by the root.
    const { schemasNamed, NOTEBOOKS_PREFIX } = await import("../packages/postgres/test/notebooks-provider.ts");
    const schemas = () => schemasNamed(postgresUrl(), NOTEBOOKS_PREFIX);
    const before = new Set(await schemas());
    const server = await startReferenceServer(0, { provider: "postgres" });
    let added: string[] = [];
    try {
      assert.equal(server.prefixOf?.("base.http"), "nb-base");
      assert.deepEqual(server.variables, ["absentReadsAsNull=true"]);
      // nb-base-3-orders: the table of base_003 (POST /:collection is create), columns _id, status, total.
      const created = await fetch(`${server.url}/nb-base-3-orders`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ _id: "a", total: 1 }) });
      assert.equal(created.status, 201);
      const read = await fetch(`${server.url}/nb-base-3-orders/a`);
      assert.equal(read.status, 200);
      const body = (await read.json()) as { total: number; status: unknown };
      assert.equal(body.total, 1);
      assert.equal(body.status, null, "every column reads, a missing value as null (D231)");
      // Implicit creation is off (D237, D245): a Collection without a table is not created by a write.
      const implicit = await fetch(`${server.url}/nb-none`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ _id: "a" }) });
      assert.ok(implicit.status >= 400, `POST to a Collection without a table answered ${implicit.status}`);
      added = (await schemas()).filter((name) => !before.has(name));
      assert.equal(added.length, 1);
    } finally {
      await server.close();
    }
    assert.ok(!(await schemas()).includes(added[0]!), `${added[0]} still exists`);
  });
});
