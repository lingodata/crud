// D243: native SQL Views through a Server with `views()`, `schema()` and `metadata()` over PostgreSQL
// (CRUD_POSTGRES_URL): the View runs as the role `crud_views` (views pool), whose GRANTs decide what it reads.
import { assert, harness } from "../../../test-support/harness.ts";
import { createCrudServer, CrudError, ID_KEY, UNQUERY_JSON, type CrudServer, type ExecCtx, type OperationResult, type PrimitiveRequest, type PrimitiveResult, type Resource } from "@crud-api/core";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";
import { views } from "@crud-api/views";
import { createCodec, type Codec } from "@ecson/core";
import pg from "pg";
import { createPostgresProvider, type PostgresProvider } from "../src/index.ts";
import { SQL_VIEW_FORMAT } from "../src/views.ts";
import { cleanup, freshSchema, pool, skipReason, viewsUrl } from "./support.ts";

const { test, timedTest } = harness(import.meta.url);
const integration = skipReason === undefined ? timedTest : (name: string, _timeout: number, fn: () => Promise<void>) => test.skip(name, fn);
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;

const codec: Codec = createCodec();

const ORDERS: Resource[] = [
  { _id: "o1", status: "paid", total: 10, at: new Date("2026-01-10T00:00:00.000Z"), customer: "c1" },
  { _id: "o2", status: "paid", total: 30, at: new Date("2026-02-10T00:00:00.000Z"), customer: "c2" },
  { _id: "o3", status: "open", total: 5, at: new Date("2026-03-10T00:00:00.000Z"), customer: "c1" },
  { _id: "o4", status: "paid", total: 20, at: new Date("2026-04-10T00:00:00.000Z"), customer: "c2" },
  { _id: "o5", status: "open", total: 7, at: new Date("2026-05-10T00:00:00.000Z"), customer: "c1" },
  { _id: "o6", status: "void", total: 1, at: new Date("2026-06-10T00:00:00.000Z"), customer: null },
];

const sqlView = (id: string, query: string, params?: Record<string, unknown>): Resource => ({ _id: id, queryFormat: SQL_VIEW_FORMAT, query, ...(params === undefined ? {} : { params }) });
const STRING = (name: string) => ({ type: "object", properties: { [name]: { type: "string" } }, required: [name] });

const VIEWS: Resource[] = [
  sqlView("by-status", "SELECT _id, status, total FROM orders WHERE status = {{status}}", STRING("status")),
  sqlView("since", "SELECT _id, at FROM orders WHERE at >= {{since}}", { type: "object", properties: { since: { type: "string", format: "date-time", estype: "date" } }, required: ["since"] }),
  sqlView("counts", "SELECT status AS _id, count(*)::int4 AS n FROM orders GROUP BY status"),
  sqlView("no-id", "SELECT status, count(*)::int4 AS n, sum(total) AS total FROM orders GROUP BY status ORDER BY status DESC"),
  sqlView("buyers", "SELECT o._id, c.name FROM orders o JOIN customers c ON c._id = o.customer"),
  sqlView("secrets", "SELECT o._id, s.code FROM orders o JOIN secrets s ON s._id = o._id"),
  sqlView("broken", "SELECT nope FROM orders"),
  sqlView("interval", "SELECT _id, interval '1 day' AS span FROM orders"),
  sqlView("slow", "SELECT count(*)::int4 AS n FROM generate_series(1, 1000000000) AS g"),
  sqlView("clock", "SELECT _id, now() AS seen, current_timestamp AS also, current_date AS day FROM orders"),
  sqlView("in-string", "SELECT _id FROM orders WHERE status = '{{status}}'", STRING("status")),
  sqlView("in-comment", "SELECT _id FROM orders /* {{status}} */", STRING("status")),
  sqlView("in-dollars", "SELECT _id FROM orders WHERE status = $$ {{status}} $$", STRING("status")),
  sqlView("author-param", "SELECT _id FROM orders WHERE status = $1"),
];

/**
 * Each refused before any I/O when it runs, UNSUPPORTED (rule VIEW_QUERY) unless INVALID_INPUT is given. Those in
 * `NOT_READ_ONLY` are also refused when written (VIEW_QUERY_READ_ONLY, S110): the rig stores them through the provider,
 * as a View stored before that check, so that the check at execution is still tested.
 */
const FORBIDDEN: readonly (readonly [Resource, string?])[] = [
  [sqlView("two", "SELECT 1; DELETE FROM orders")],
  [sqlView("delete-cte", "WITH d AS (DELETE FROM orders RETURNING *) SELECT * FROM d")],
  [sqlView("into", "SELECT * INTO stolen FROM orders")],
  [sqlView("for-update", "SELECT * FROM orders FOR UPDATE")],
  [sqlView("set-config", "SELECT set_config('statement_timeout', '0', true) AS x")],
  [sqlView("sleep", "SELECT _id FROM orders WHERE pg_sleep(1) IS NOT NULL")],
  [sqlView("random", "SELECT _id FROM orders WHERE random() < 0.5")],
  [sqlView("sample", "SELECT _id FROM orders TABLESAMPLE BERNOULLI (50)")],
  [sqlView("authid", "SELECT rolname FROM pg_catalog.pg_authid")],
  [sqlView("system", 'SELECT _id FROM "@schema"')],
];

interface Rig {
  readonly provider: PostgresProvider;
  readonly server: CrudServer;
  readonly schema: string;
  readonly sql: (text: string) => Promise<pg.QueryResult>;
  readonly reader: pg.Pool;
}

const NOT_READ_ONLY: ReadonlySet<string> = new Set(["two", "delete-cte", "into", "for-update", "set-config"]);

async function rig(): Promise<Rig> {
  const on = pool();
  const name = await freshSchema(on);
  const sql = (text: string) => on.query(text.replaceAll("$schema", `"${name}"`));
  const reader = new pg.Pool({ connectionString: viewsUrl(), max: 4 });
  const provider = await createPostgresProvider({ pool: on, schema: name, views: { pool: reader, timeoutMs: 1_000 }, testing: true });
  // After the provider's setup, which creates the crud_meta types (D235). The views role reads orders and customers only.
  await sql(`CREATE TABLE $schema.orders (_id text COLLATE "C" PRIMARY KEY, status text, total float8, at timestamptz, customer text, _meta $schema.crud_meta);
    CREATE TABLE $schema.customers (_id text PRIMARY KEY, name text);
    CREATE TABLE $schema.secrets (_id text PRIMARY KEY, code text);
    INSERT INTO $schema.customers VALUES ('c1', 'Ann'), ('c2', 'Bob');
    INSERT INTO $schema.secrets VALUES ('o1', 'x');
    GRANT USAGE ON SCHEMA $schema TO crud_views;
    GRANT SELECT ON $schema.orders, $schema.customers TO crud_views;`);
  // `views()` before `metadata()` (the hash covers the View as stored); `schema()` anywhere (packages/views README).
  const server = createCrudServer({ provider, codec, extensions: [views(), schema(), metadata()] });
  const created = await server.execute({ operation: "create", collection: "orders", resources: ORDERS });
  assert.ok(created.ok, created.ok ? "" : created.error.message);
  const writable = FORBIDDEN.map(([view]) => view).filter((view) => !NOT_READ_ONLY.has(view._id as string));
  const stored = await server.execute({ operation: "create", collection: "orders/@views", resources: [...VIEWS, ...writable] });
  assert.ok(stored.ok, stored.ok ? "" : stored.error.message);
  const ctx: ExecCtx = { warn: () => {}, codec };
  const older = FORBIDDEN.map(([view]) => view).filter((view) => NOT_READ_ONLY.has(view._id as string));
  const insert: PrimitiveRequest = { kind: "insert", collection: "orders/@views", key: ID_KEY, resources: older };
  await provider.execute(provider.prepare(insert, ctx), ctx);
  return { provider, server, schema: name, sql, reader };
}

async function done(rig: Rig | undefined): Promise<void> {
  try {
    await rig?.reader.end();
  } finally {
    await cleanup(pool());
  }
}

function items(result: OperationResult): { resources: Resource[]; matchedCount?: number; hasNext?: boolean } {
  if (!result.ok) throw new assert.AssertionError({ message: `expected success, got ${result.error.code} (${result.error.rule}): ${result.error.message}` });
  return { resources: result.resources as Resource[], matchedCount: result.meta.matchedCount, hasNext: result.meta.hasNext };
}

function failed(result: OperationResult, code: string, rule: string): CrudError {
  if (result.ok) throw new assert.AssertionError({ message: `expected ${code} (${rule}), got success` });
  assert.equal(result.error.code, code, `${result.error.rule}: ${result.error.message}`);
  assert.equal(result.error.rule, rule, result.error.message);
  return result.error;
}

const byView = (server: CrudServer, view: string, extra: Record<string, unknown> = {}) => server.execute({ operation: "listByView", collection: "orders", view, ...extra });
const ids = (resources: readonly Resource[]): unknown[] => resources.map((resource) => resource._id);
const filter = (text: string) => ({ format: UNQUERY_JSON, text });

integration(`a View with a parameter lists the matching rows, the value bound by its model type${suffix}`, 60_000, async () => {
  let r: Rig | undefined;
  try {
    r = await rig();
    const paid = items(await byView(r.server, "by-status", { viewParams: { status: "paid" }, params: { sort: "_id" } }));
    assert.deepEqual(paid.resources, [
      { _id: "o1", status: "paid", total: 10 },
      { _id: "o2", status: "paid", total: 30 },
      { _id: "o4", status: "paid", total: 20 },
    ]);
    // A date parameter (VIEW_PARAMS_CONVERT) binds as timestamptz.
    const since = items(await byView(r.server, "since", { viewParams: { since: "2026-04-01T00:00:00Z" }, params: { sort: "-at" } }));
    assert.deepEqual(ids(since.resources), ["o6", "o5", "o4"]);
    // A value holding SQL stays one value.
    assert.deepEqual(items(await byView(r.server, "by-status", { viewParams: { status: "paid' OR 'x' = 'x" } })).resources, []);
  } finally {
    await done(r);
  }
});

integration(`a grouping View returns rows; the Client's filter and sort apply to them (VIEW_AGGREGATED, VIEW_COMBO_QUERY, VIEW_COMBO_SORT)${suffix}`, 60_000, async () => {
  let r: Rig | undefined;
  try {
    r = await rig();
    const all = items(await byView(r.server, "counts", { params: { sort: "_id" } }));
    assert.deepEqual(all.resources, [
      { _id: "open", n: 2 },
      { _id: "paid", n: 3 },
      { _id: "void", n: 1 },
    ]);
    const having = items(await byView(r.server, "counts", { query: filter('{ "n": { "@gt": 1 } }'), params: { sort: "-n" } }));
    assert.deepEqual(having.resources, [
      { _id: "paid", n: 3 },
      { _id: "open", n: 2 },
    ]);
    assert.equal(having.matchedCount, 2);
    // Without a Client sort, the View's own order (ORDER BY status DESC); pages follow it, and ties on a Client key keep it.
    assert.deepEqual(items(await byView(r.server, "no-id")).resources.map((row) => row.status), ["void", "paid", "open"]);
    const pages: Resource[] = [];
    for (let offset = 0; offset < 3; offset++) pages.push(...items(await byView(r.server, "no-id", { params: { sort: "n", limit: 1, offset } })).resources);
    assert.deepEqual(pages, [
      { status: "void", n: 1, total: 1 },
      { status: "open", n: 2, total: 12 },
      { status: "paid", n: 3, total: 60 },
    ]);
    const tied = items(await byView(r.server, "by-status", { viewParams: { status: "paid" }, query: filter('{ "total": { "@gte": 10 } }'), params: { sort: "status" } }));
    assert.deepEqual(ids(tied.resources), ["o1", "o2", "o4"]); // the core's `_id` tie-breaker
  } finally {
    await done(r);
  }
});

integration(`joins read what the views role is granted; a relation it is not granted is ACCESS_DENIED${suffix}`, 60_000, async () => {
  let r: Rig | undefined;
  try {
    r = await rig();
    assert.deepEqual(items(await byView(r.server, "buyers", { params: { sort: "_id" } })).resources, [
      { _id: "o1", name: "Ann" },
      { _id: "o2", name: "Bob" },
      { _id: "o3", name: "Ann" },
      { _id: "o4", name: "Bob" },
      { _id: "o5", name: "Ann" },
    ]);
    const denied = failed(await byView(r.server, "secrets"), "ACCESS_DENIED", "VIEW_QUERY");
    assert.match(denied.message, /permission denied for table secrets/);
    await r.sql("GRANT SELECT ON $schema.secrets TO crud_views");
    assert.deepEqual(items(await byView(r.server, "secrets")).resources, [{ _id: "o1", code: "x" }]);
  } finally {
    await done(r);
  }
});

integration(`server errors of a View are INVALID_INPUT VIEW_QUERY; a heavy View stops at views.timeoutMs${suffix}`, 60_000, async () => {
  let r: Rig | undefined;
  try {
    r = await rig();
    assert.match(failed(await byView(r.server, "broken"), "INVALID_INPUT", "VIEW_QUERY").message, /column "nope" does not exist/);
    assert.match(failed(await byView(r.server, "interval"), "INVALID_INPUT", "VIEW_QUERY").message, /"span".*cast it/);
    const started = Date.now();
    const slow = failed(await byView(r.server, "slow"), "UNSUPPORTED", "VIEW_QUERY");
    assert.deepEqual(slow.data, { timeoutMs: 1_000 });
    assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`);
  } finally {
    await done(r);
  }
});

integration(`refused Views fail before any I/O; values inside literals, comments or dollar quotes and $n of the author fail VIEW_TEMPLATE_ENCODING${suffix}`, 60_000, async () => {
  let r: Rig | undefined;
  try {
    r = await rig();
    const before = await r.provider.testing?.snapshot("orders");
    // D260: those that may change data cite VIEW_QUERY_READ_ONLY when they run too.
    for (const [view, code] of FORBIDDEN) {
      const id = view._id as string;
      failed(await byView(r.server, id), code ?? "UNSUPPORTED", NOT_READ_ONLY.has(id) ? "VIEW_QUERY_READ_ONLY" : "VIEW_QUERY");
    }
    // VIEW_QUERY_READ_ONLY (S110): a query that may change data is refused when the View is written.
    for (const [view] of FORBIDDEN.filter(([view]) => NOT_READ_ONLY.has(view._id as string))) {
      const write = { ...view, _id: `${view._id as string}-again` };
      failed(await r.server.execute({ operation: "create", collection: "orders/@views", resources: [write] }), "UNSUPPORTED", "VIEW_QUERY_READ_ONLY");
    }
    failed(await r.server.execute({ operation: "create", collection: "orders/@views", resources: [sqlView("lock", "SELECT _id FROM orders WHERE status = {{s}}{{#lock}} FOR UPDATE{{/lock}}")] }), "UNSUPPORTED", "VIEW_QUERY_READ_ONLY");
    for (const view of ["in-string", "in-comment", "in-dollars"]) failed(await byView(r.server, view, { viewParams: { status: "paid" } }), "INVALID_INPUT", "VIEW_TEMPLATE_ENCODING");
    failed(await byView(r.server, "author-param"), "INVALID_INPUT", "VIEW_TEMPLATE_ENCODING");
    assert.deepEqual(await r.provider.testing?.snapshot("orders"), before);
    const { rows } = await r.sql(`SELECT count(*)::int AS n FROM pg_tables WHERE tablename = 'stolen'`);
    assert.equal(rows[0].n, 0);
  } finally {
    await done(r);
  }
});

integration(`now() and the SQL clock values are one bound instant for every read of a find${suffix}`, 60_000, async () => {
  let r: Rig | undefined;
  try {
    r = await rig();
    const before = Date.now();
    const page = items(await byView(r.server, "clock", { query: filter('{ "_id": { "@ne": "o6" } }'), params: { sort: "_id", limit: 2 } }));
    const after = Date.now();
    assert.equal(page.matchedCount, 5);
    const seen = new Set(page.resources.flatMap((row) => [(row.seen as Date).getTime(), (row.also as Date).getTime()]));
    assert.equal(seen.size, 1);
    const instant = [...seen][0] as number;
    // The host's instant (milliseconds, readable as a Date); PostgreSQL's own now() has microseconds (D230).
    assert.ok(instant >= before && instant <= after, `${instant} outside [${before}, ${after}]`);
    assert.equal(String((page.resources[0] as Resource).day), new Date(instant).toISOString().slice(0, 10));
    // Each find has its own instant: a later one, which the Client's filter compares exactly.
    const at = new Date(instant).toISOString();
    assert.equal(items(await byView(r.server, "clock", { query: filter(`{ "seen": { "@gte": { "$date": "${at}" } } }`) })).resources.length, 6);
    assert.equal(items(await byView(r.server, "clock", { query: filter(`{ "seen": { "@lt": { "$date": "${at}" } } }`) })).resources.length, 0);
  } finally {
    await done(r);
  }
});

integration(`inside a caller's transaction a View runs on the views pool in its own read-only snapshot${suffix}`, 60_000, async () => {
  let r: Rig | undefined;
  try {
    r = await rig();
    const ctx: ExecCtx = { warn: () => {}, codec };
    const request: PrimitiveRequest = {
      kind: "find",
      collection: "orders",
      key: ID_KEY,
      filter: null,
      sort: [],
      projection: null,
      page: { kind: "offset", offset: 0, limit: null },
      count: true,
      view: { format: SQL_VIEW_FORMAT, query: { kind: "text", segments: ["SELECT _id FROM orders"] } },
    };
    const found = await r.provider.transaction?.(async (tx) => {
      await tx.execute(tx.prepare({ kind: "insert", collection: "orders", key: ID_KEY, resources: [{ _id: "o7", status: "open" }] }, ctx), ctx);
      return (await tx.execute(tx.prepare(request, ctx), ctx)) as Extract<PrimitiveResult, { kind: "find" }>;
    }, {});
    assert.equal(found?.matchedCount, 6); // o7 is not committed: the View's snapshot does not see it
    assert.equal(((await r.provider.execute(r.provider.prepare(request, ctx), ctx)) as Extract<PrimitiveResult, { kind: "find" }>).matchedCount, 7);
  } finally {
    await done(r);
  }
});

integration(`creation: a superuser or BYPASSRLS views role is refused unless allowSuperuser${suffix}`, 60_000, async () => {
  try {
    const on = pool();
    const name = await freshSchema(on);
    await assert.rejects(createPostgresProvider({ pool: on, schema: name, views: {} }), (error: unknown) => error instanceof RangeError && /superuser/.test(error.message));
    // D328: without the option, no native Views and no role check (the superuser pool is accepted).
    const absent = await createPostgresProvider({ pool: on, schema: name });
    assert.equal(absent.capabilities().viewFormats, undefined);
    const allowed = await createPostgresProvider({ pool: on, schema: name, views: { allowSuperuser: true } });
    assert.deepEqual(allowed.capabilities().viewFormats, [SQL_VIEW_FORMAT]);
    assert.deepEqual(allowed.capabilities().nativeCombination, { filter: true, sort: true });
    const off = await createPostgresProvider({ pool: on, schema: name, views: false });
    assert.equal(off.capabilities().viewFormats, undefined);
    const reader = new pg.Pool({ connectionString: viewsUrl(), max: 1 });
    try {
      await createPostgresProvider({ pool: on, schema: name, views: { pool: reader } });
    } finally {
      await reader.end();
    }
    await assert.rejects(createPostgresProvider({ pool: on, schema: name, views: { allowSuperuser: true, functions: ["pg_sleep"] } }), RangeError);
  } finally {
    await cleanup(pool());
  }
});
