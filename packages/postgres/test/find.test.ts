import { assert, harness } from "../../../test-support/harness.ts";
import { compareResources, CrudError, ID_KEY, sortKeys, type ExecCtx, type Page, type PrimitiveRequest, type PrimitiveResult, type Projection, type Resource, type SortKey, type Warning } from "@crud-api/core";
import { createCodec, type Codec } from "@ecson/core";
import { condition, type Filter, type Operator, type Path } from "@unquery/core";
import pg from "pg";
import type { FindPlan } from "../src/find.ts";
import { createPostgresProvider, type PostgresProvider, type PostgresProviderOptions } from "../src/index.ts";
import { cleanup, freshSchema, pool, postgresUrl, skipReason } from "./support.ts";

const { test, timedTest } = harness(import.meta.url);
const integration = skipReason === undefined ? timedTest : (name: string, _timeout: number, fn: () => Promise<void>) => test.skip(name, fn);
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;

const codec: Codec = createCodec();
const c = (path: string, op: Operator, operand: unknown): Filter => condition(path.split(".") as Path, op, operand, codec);

type Find = Extract<PrimitiveResult, { kind: "find" }>;
type Ctx = ExecCtx & { warnings: Warning[] };

function ctxOf(): Ctx {
  const warnings: Warning[] = [];
  return { warnings, warn: (warning) => void warnings.push(warning), codec };
}

interface FindArgs {
  readonly filter?: Filter | null;
  readonly sort?: readonly SortKey[];
  readonly projection?: Projection | null;
  readonly page?: Page;
  readonly count?: boolean;
}

const requestOf = (collection: string, args: FindArgs = {}): PrimitiveRequest => ({
  kind: "find",
  collection,
  key: ID_KEY,
  filter: args.filter ?? null,
  sort: args.sort ?? sortKeys(null, ID_KEY),
  projection: args.projection ?? null,
  page: args.page ?? { kind: "offset", offset: 0, limit: null },
  count: args.count ?? false,
});

async function find(provider: PostgresProvider, collection: string, args: FindArgs = {}, ctx: Ctx = ctxOf()): Promise<Find> {
  return (await provider.execute(provider.prepare(requestOf(collection, args), ctx), ctx)) as Find;
}

const planOf = (provider: PostgresProvider, collection: string, args: FindArgs = {}): FindPlan => provider.prepare(requestOf(collection, args), ctxOf()).find as FindPlan;

async function rejectsWith(promise: Promise<unknown>, code: string, check?: (error: CrudError) => void): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof CrudError, `expected CrudError, got ${String(error)}`);
    assert.equal(error.code, code, error.message);
    check?.(error);
    return true;
  });
}

async function setup(ddl: string, options: Partial<PostgresProviderOptions> = {}, on: pg.Pool = pool()): Promise<{ provider: PostgresProvider; schema: string; sql: (text: string) => Promise<pg.QueryResult> }> {
  const schema = await freshSchema(pool());
  const sql = (text: string) => pool().query(text.replaceAll("$schema", `"${schema}"`));
  await sql(ddl);
  return { provider: await createPostgresProvider({ pool: on, schema, views: false, ...options }), schema, sql };
}

async function insert(provider: PostgresProvider, collection: string, resources: Resource[]): Promise<void> {
  const ctx = ctxOf();
  await provider.execute(provider.prepare({ kind: "insert", collection, key: ID_KEY, resources }, ctx), ctx);
}

const ids = (resources: readonly Resource[]): unknown[] => resources.map((resource) => resource._id);

const ITEMS = `CREATE TABLE $schema.items (_id text COLLATE "C" PRIMARY KEY, n float8, s text, bin bytea, items jsonb)`;

/** Twelve Resources: `n` with ties and NULLs, `bin` for in-memory sorts. */
const TWELVE: Resource[] = Array.from({ length: 12 }, (_, i) => ({
  _id: `r${String(i).padStart(2, "0")}`,
  n: i % 4 === 3 ? null : i % 5,
  s: `s${i}`,
  bin: new Uint8Array([i % 3, i]),
}));

// ---------------------------------------------------------------------------------------------------------------
// Pages

integration(`find: offset and cursor pages, LIMIT n + 1 for the next cursor, one read (D239)${suffix}`, 60_000, async () => {
  try {
    const { provider } = await setup(ITEMS);
    await provider.collection("items", {});
    await insert(provider, "items", TWELVE);
    for (const sort of [sortKeys([{ path: ["n"], modifier: true }], ID_KEY), sortKeys([{ path: ["bin"], modifier: false }], ID_KEY)]) {
      const all = (await find(provider, "items", { sort })).resources;
      assert.deepEqual(ids(all), ids([...TWELVE].sort(compareResources(sort, { codec }))));
      // Cursor pages of 5 cover everything once, in order.
      const seen: Resource[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page: Find = await find(provider, "items", { sort, page: { kind: "cursor", cursor, limit: 5 } });
        seen.push(...page.resources);
        cursor = page.nextCursor ?? null;
        pages++;
      } while (cursor !== null);
      assert.equal(pages, 3);
      assert.deepEqual(ids(seen), ids(all));
      // Offset pages, a page past the end, an empty limit.
      assert.deepEqual(ids((await find(provider, "items", { sort, page: { kind: "offset", offset: 3, limit: 4 } })).resources), ids(all.slice(3, 7)));
      assert.deepEqual((await find(provider, "items", { sort, page: { kind: "offset", offset: 20, limit: 4 } })).resources, []);
      const empty = await find(provider, "items", { sort, page: { kind: "cursor", cursor: null, limit: 0 } });
      assert.deepEqual(empty.resources, []);
      assert.equal(typeof empty.nextCursor, "string");
    }
    // The last page has no next cursor; an exact fit neither.
    const exact = await find(provider, "items", { page: { kind: "cursor", cursor: null, limit: 12 } });
    assert.equal(exact.resources.length, 12);
    assert.equal(exact.nextCursor, null);
    // A plain native page reads once, without a transaction snapshot; a count needs the statistics read.
    assert.equal(planOf(provider, "items", { page: { kind: "cursor", cursor: null, limit: 5 } }).statistics, null);
    assert.match(planOf(provider, "items", { page: { kind: "cursor", cursor: null, limit: 5 } }).page.text, /LIMIT \$1::int8$/);
    assert.notEqual(planOf(provider, "items", { count: true }).statistics, null);
    assert.notEqual(planOf(provider, "items", { sort: sortKeys([{ path: ["bin"], modifier: false }], ID_KEY) }).statistics, null);
  } finally {
    await cleanup(pool());
  }
});

integration(`find: page checks as memory: maxLimit, cursors, declared page kinds${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup(ITEMS, { maxLimit: 10, offset: false });
    await provider.collection("items", {});
    assert.throws(() => planOf(provider, "items", { page: { kind: "offset", offset: 0, limit: null } }), RangeError);
    assert.throws(() => planOf(provider, "items", { page: { kind: "offset", offset: 0, limit: 11 } }), RangeError);
    assert.throws(() => planOf(provider, "items", { page: { kind: "offset", offset: -1, limit: 5 } }), RangeError);
    assert.throws(() => planOf(provider, "items", { page: { kind: "offset", offset: 2, limit: 5 } }), (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && error.rule === "PAGINATION_OFFSET");
    for (const cursor of ["!!", btoa("x1"), btoa("o01")]) {
      assert.throws(() => planOf(provider, "items", { page: { kind: "cursor", cursor, limit: 5 } }), (error: unknown) => error instanceof CrudError && error.code === "INVALID_INPUT" && error.rule === "PAGINATION_CURSOR");
    }
    const noCursor = await setup(ITEMS, { cursor: false });
    await noCursor.provider.collection("items", {});
    assert.throws(() => planOf(noCursor.provider, "items", { page: { kind: "cursor", cursor: null, limit: 5 } }), (error: unknown) => error instanceof CrudError && error.rule === "PAGINATION_CURSOR");
  } finally {
    await cleanup(pool());
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Filters, counts, snapshot

integration(`find: filter, sort and Matched Count together${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup(ITEMS, { operators: ["eq", "gt", "exists"] });
    await provider.collection("items", {});
    await insert(provider, "items", TWELVE);
    const filter = c("n", "gt", 1);
    const sort = sortKeys([{ path: ["n"], modifier: false }], ID_KEY);
    const page = await find(provider, "items", { filter, sort, count: true, page: { kind: "offset", offset: 1, limit: 2 } });
    const matched = TWELVE.filter((r) => typeof r.n === "number" && r.n > 1).sort(compareResources(sort, { codec }));
    assert.equal(page.matchedCount, matched.length);
    assert.deepEqual(ids(page.resources), ids(matched.slice(1, 3)));
    // Without the count capability no Matched Count is given.
    const noCount = await setup(ITEMS, { count: false });
    await noCount.provider.collection("items", {});
    assert.equal((await find(noCount.provider, "items", { count: true })).matchedCount, undefined);
    // An operator outside `operators` fails in prepare.
    assert.throws(() => planOf(provider, "items", { filter: c("n", "ne", 1) }), (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && error.data.unqueryCode === "OPS_UNSUPPORTED_FAIL");
  } finally {
    await cleanup(pool());
  }
});

/** A member of `target`, methods bound to it (a proxy's internal calls, such as `pool.query` calling `connect`, stay on the target). */
function bound(target: object, name: string | symbol): unknown {
  const value: unknown = Reflect.get(target, name, target);
  return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
}

/** A pool whose clients run `after` once a statement starting with `prefix` returned (another session's write in between two reads). */
function interceptingPool(real: pg.Pool, prefix: string, after: () => Promise<void>): pg.Pool {
  return new Proxy(real, {
    get(target, name) {
      if (name !== "connect") return bound(target, name);
      return async () => {
        const client = await target.connect();
        return new Proxy(client, {
          get(inner, member) {
            if (member !== "query") return bound(inner, member);
            return async (config: unknown, ...rest: unknown[]) => {
              const result = await (inner.query as (...args: unknown[]) => Promise<unknown>).call(inner, config, ...rest);
              const text = typeof config === "string" ? config : (config as { text?: string }).text ?? "";
              if (text.startsWith(prefix)) await after();
              return result;
            };
          },
        });
      };
    },
  });
}

integration(`find: the Matched Count and the page see one snapshot under a concurrent insert (D239)${suffix}`, 60_000, async () => {
  const url = postgresUrl() as string;
  const other = new pg.Pool({ connectionString: url, max: 2 });
  try {
    let schema = "";
    let armed = false;
    let inserted = 0;
    const intercepting = interceptingPool(other, "SELECT count(*)", async () => {
      if (!armed) return;
      inserted++;
      // Autocommit, another session; the `_id` sorts first and `bin` is NULL, so a read that saw it would page it.
      await pool().query(`INSERT INTO "${schema}".items (_id, n) VALUES ('a${inserted}', 1)`);
    });
    const setupResult = await setup(ITEMS, {}, intercepting);
    schema = setupResult.schema;
    const { provider } = setupResult;
    await provider.collection("items", {});
    await insert(provider, "items", TWELVE);
    for (const sort of [sortKeys(null, ID_KEY), sortKeys([{ path: ["bin"], modifier: false }], ID_KEY)]) {
      armed = false;
      const before = await find(provider, "items", { sort, count: true });
      armed = true;
      const page = await find(provider, "items", { sort, count: true, page: { kind: "offset", offset: 0, limit: 5 } });
      assert.equal(inserted, sort.length === 1 ? 1 : 2); // the other session inserted between the two reads
      assert.equal(page.matchedCount, before.matchedCount);
      assert.deepEqual(ids(page.resources), ids(before.resources.slice(0, 5)));
    }
    assert.deepEqual((await pool().query(`SELECT count(*)::int AS n FROM "${schema}".items`)).rows, [{ n: 14 }]);
  } finally {
    await other.end();
    await cleanup(pool());
  }
});

// ---------------------------------------------------------------------------------------------------------------
// In-memory sorts, SORT_ARRAY_PATH

integration(`find: in-memory sorts up to sortInMemoryLimit, then UNSUPPORTED (D238, ruling Q4)${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup(ITEMS, { sortInMemoryLimit: 5 });
    await provider.collection("items", {});
    await insert(provider, "items", TWELVE);
    const sort = sortKeys([{ path: ["bin"], modifier: true }], ID_KEY);
    await rejectsWith(find(provider, "items", { sort }), "UNSUPPORTED", (error) => {
      assert.equal(error.rule, "SORTING_TYPES");
      assert.match(error.message, /12 matched Resources/);
    });
    // Within the limit (a filter matching 4 Resources), and a page past the end, are served.
    const filter = c("n", "eq", 0);
    const few = await find(provider, "items", { sort, filter });
    assert.deepEqual(ids(few.resources), ids(TWELVE.filter((r) => r.n === 0).sort(compareResources(sort, { codec }))));
    assert.deepEqual((await find(provider, "items", { sort, page: { kind: "offset", offset: 12, limit: 3 }, count: true })).matchedCount, 12);
    // Native keys never need the limit.
    assert.equal((await find(provider, "items", { sort: sortKeys([{ path: ["n"], modifier: false }], ID_KEY) })).resources.length, 12);
  } finally {
    await cleanup(pool());
  }
});

integration(`find: items[0].price and items.price on jsonb; SORT_ARRAY_PATH from outside the page${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup(ITEMS);
    await provider.collection("items", {});
    const rows: Resource[] = [
      { _id: "a", items: [{ price: 3 }, { price: 1 }] },
      { _id: "b", items: { price: 2 } },
      { _id: "c", items: [{ price: 0.5 }] },
      { _id: "d", items: { price: 5 } },
      { _id: "e", items: null },
      { _id: "f", items: [] },
    ];
    await insert(provider, "items", rows);
    const all = (await find(provider, "items")).resources;
    const indexed = sortKeys([{ path: ["items", 0, "price"], modifier: false }], ID_KEY);
    let ctx = ctxOf();
    assert.deepEqual(ids((await find(provider, "items", { sort: indexed }, ctx)).resources), ids([...all].sort(compareResources(indexed, { codec }))));
    assert.deepEqual(ctx.warnings, []); // an index never crosses
    // Descending: the arrays (missing) sort last, outside a page of 2; the warning still comes, once.
    const crossing = sortKeys([{ path: ["items", "price"], modifier: true }], ID_KEY);
    ctx = ctxOf();
    const page = await find(provider, "items", { sort: crossing, page: { kind: "offset", offset: 0, limit: 2 } }, ctx);
    assert.deepEqual(ids(page.resources), ids([...all].sort(compareResources(crossing, { codec })).slice(0, 2)));
    assert.deepEqual(ids(page.resources), ["d", "b"]);
    assert.deepEqual(ctx.warnings.map((w) => [w.code, w.field]), [["SORT_ARRAY_PATH", "items.price"]]);
    // A filter leaving out every array (`a` holds 3 and 1, `c` 0.5): no warning.
    ctx = ctxOf();
    await find(provider, "items", { sort: crossing, filter: c("items.price", "gt", 4) }, ctx);
    assert.deepEqual(ctx.warnings, []);
  } finally {
    await cleanup(pool());
  }
});

integration(`find: a name after an array column crosses it; paths below typed scalars and Fields without a column are missing${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup(`CREATE TABLE $schema.t (_id text COLLATE "C" PRIMARY KEY, tags text[], s text)`);
    await provider.collection("t", {});
    await insert(provider, "t", [{ _id: "b", tags: ["x"], s: "z" }, { _id: "a", tags: null, s: "y" }]);
    let ctx = ctxOf();
    const page = await find(provider, "t", { sort: sortKeys([{ path: ["tags", "x"], modifier: true }], ID_KEY) }, ctx);
    assert.deepEqual(ids(page.resources), ["a", "b"]);
    assert.deepEqual(ctx.warnings.map((w) => w.field), ["tags.x"]);
    for (const path of [["s", "x"], ["nope"], ["nope", "x"]]) {
      ctx = ctxOf();
      assert.deepEqual(ids((await find(provider, "t", { sort: sortKeys([{ path, modifier: true }], ID_KEY) }, ctx)).resources), ["a", "b"]);
      assert.deepEqual(ctx.warnings, []);
    }
  } finally {
    await cleanup(pool());
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Projection push-down

integration(`find: projection selects only projected and key columns, so an unsupported column is readable projected out (D229)${suffix}`, 30_000, async () => {
  try {
    const { provider, sql } = await setup(`CREATE TABLE $schema.p (_id text COLLATE "C" PRIMARY KEY, s text, n float8, span interval, bin bytea)`);
    await provider.collection("p", {});
    await insert(provider, "p", [{ _id: "a", s: "x", n: 1, bin: new Uint8Array([1]) }, { _id: "b", s: "y", n: 2, bin: new Uint8Array([0]) }]);
    // NULLs read as null in any column (D231); a stored interval has no host value.
    assert.deepEqual((await find(provider, "p")).resources[0], { _id: "a", s: "x", n: 1, span: null, bin: new Uint8Array([1]) });
    await sql(`UPDATE $schema.p SET span = '1 day'`);
    await rejectsWith(find(provider, "p"), "UNSUPPORTED", (error) => assert.match(error.message, /interval/));
    const include: Projection = { include: [["s"]], exclude: [] };
    assert.match(planOf(provider, "p", { projection: include }).page.text, /^SELECT "_id", "s" FROM /);
    assert.deepEqual((await find(provider, "p", { projection: include })).resources, [{ s: "x" }, { s: "y" }]); // the key column is read, then projected out
    const exclude: Projection = { include: null, exclude: [["span"]] };
    assert.deepEqual((await find(provider, "p", { projection: exclude })).resources, [{ _id: "a", s: "x", n: 1, bin: new Uint8Array([1]) }, { _id: "b", s: "y", n: 2, bin: new Uint8Array([0]) }]);
    // An in-memory sort reads its Field even when projected out, then removes it.
    const sort = sortKeys([{ path: ["bin"], modifier: false }], ID_KEY);
    assert.match(planOf(provider, "p", { projection: include, sort }).page.text, /^SELECT "_id", "s", "bin" FROM /);
    assert.deepEqual((await find(provider, "p", { projection: include, sort })).resources, [{ s: "y" }, { s: "x" }]);
    // Sorting on the unsupported column fails in prepare.
    assert.throws(() => planOf(provider, "p", { projection: include, sort: sortKeys([{ path: ["span"], modifier: false }], ID_KEY) }), (error: unknown) => error instanceof CrudError && error.rule === "SORTING_TYPES");
    // A projected-out Field filters as stored (the filter reads the column, not the projection).
    assert.deepEqual((await find(provider, "p", { projection: include, filter: c("n", "eq", 2) })).resources, [{ s: "y" }]);
  } finally {
    await cleanup(pool());
  }
});

integration(`find: a native Search Query or View format is refused (none declared)${suffix}`, 30_000, async () => {
  try {
    const { provider } = await setup(ITEMS);
    await provider.collection("items", {});
    const base = requestOf("items") as Extract<PrimitiveRequest, { kind: "find" }>;
    assert.throws(() => provider.prepare({ ...base, native: { format: "sql", text: "TRUE" } }, ctxOf()), (error: unknown) => error instanceof CrudError && error.rule === "SEARCH_QUERY_FORMATS");
    assert.throws(() => provider.prepare({ ...base, view: { format: "sql", query: "SELECT 1" } as never }, ctxOf()), (error: unknown) => error instanceof CrudError && error.rule === "VIEW_QUERY_FORMAT");
  } finally {
    await cleanup(pool());
  }
});

integration(`D266: a filter past the 65 535 bound parameters of a statement is UNSUPPORTED in prepare; at the limit it runs${suffix}`, 60_000, async () => {
  try {
    const { provider } = await setup(ITEMS);
    await provider.collection("items", {});
    await insert(provider, "items", TWELVE);
    const inList = (n: number) => c("s", "in", ["s3", ...Array.from({ length: n - 1 }, (_, i) => `x${i}`)]);
    // The page statement binds the filter's values only (no offset, no limit): 65 535 of them run.
    assert.deepEqual(ids((await find(provider, "items", { filter: inList(65_535) })).resources), ["r03"]);
    assert.throws(
      () => planOf(provider, "items", { filter: inList(65_536) }),
      (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && error.rule === "SEARCH_QUERY_UNQUERY" && (error.data as { unqueryCode?: string }).unqueryCode === "PROVIDER_EXACT_OR_FAIL",
    );
    // The page parameters count too: 65 535 filter values and a limit are one too many.
    assert.throws(() => planOf(provider, "items", { filter: inList(65_535), page: { kind: "offset", offset: 0, limit: 5 } }), /65536 bound parameters/);
  } finally {
    await cleanup(pool());
  }
});
