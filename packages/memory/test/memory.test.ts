import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError, ID_KEY, OPERATIONS, type KeySpec, type Page, type PrimitiveRequest, type PrimitiveResult, type Resource, type Warning } from "@crud-api/core";
import { createCodec, decode, references, Rel, UnknownTag } from "@ecson/core";
import { evaluatorOperators, parseJsonFilter, type Filter } from "@unquery/core";
import { conformance, createMemoryProvider, isSystemCollection, type MemoryOptions, type MemoryProvider } from "../src/index.ts";

const { describe, test } = harness(import.meta.url);

// ---- helpers ----

function sink() {
  const warnings: Warning[] = [];
  return { warnings, warn: (w: Warning) => void warnings.push(w) };
}

async function run(p: MemoryProvider, request: PrimitiveRequest): Promise<PrimitiveResult & { warnings: Warning[] }> {
  const ctx = sink();
  const result = await p.execute(p.prepare(request, ctx), ctx);
  return { ...result, warnings: ctx.warnings };
}

async function fails(fn: () => unknown): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new assert.AssertionError({ message: "expected the call to fail" });
}

async function crudFails(fn: () => unknown, code: string): Promise<CrudError> {
  const error = await fails(fn);
  assert.ok(error instanceof CrudError, `expected CrudError, got ${String(error)}`);
  assert.equal(error.code, code);
  return error;
}

const key: KeySpec = ID_KEY;
const offset = (o: number, limit: number | null = null): Page => ({ kind: "offset", offset: o, limit });
const cursor = (c: string | null, limit: number | null = null): Page => ({ kind: "cursor", cursor: c, limit });

function find(collection: string, extra: Partial<Extract<PrimitiveRequest, { kind: "find" }>> = {}): PrimitiveRequest {
  return { kind: "find", collection, key, filter: null, sort: [{ path: ["_id"], direction: "asc" }], projection: null, page: offset(0), count: false, ...extra };
}
const insert = (collection: string, resources: Resource[], k: KeySpec = key): PrimitiveRequest => ({ kind: "insert", collection, key: k, resources });
const replace = (collection: string, id: string, resource: Resource): PrimitiveRequest => ({ kind: "replace", collection, key, id, resource });
const remove = (collection: string, ids: string[]): PrimitiveRequest => ({ kind: "remove", collection, key, ids });
const findByIds = (collection: string, ids: string[]): PrimitiveRequest => ({ kind: "findByIds", collection, key, ids, projection: null });

function seeded(options: MemoryOptions = {}, docs: Resource[] = [{ _id: "a", n: 1 }, { _id: "b", n: 2 }, { _id: "c", n: 3 }]): MemoryProvider {
  const p = createMemoryProvider(options);
  p.testing.seed("items", docs);
  return p;
}

const ids = (resources: readonly Resource[]): unknown[] => resources.map((r) => r._id);
const resourcesOf = (result: PrimitiveResult): Resource[] => {
  assert.ok(result.kind === "find" || result.kind === "findByIds" || result.kind === "insert");
  return result.resources;
};

// ---- tests ----

describe("capabilities (MemoryOptions)", () => {
  test("defaults", () => {
    const caps = createMemoryProvider().capabilities();
    assert.equal(caps.operators, caps.operators);
    assert.deepEqual([...caps.operators].sort(), [...evaluatorOperators].sort());
    assert.deepEqual(
      { ...caps, operators: undefined },
      {
        operators: undefined,
        queryFormats: [],
        pagination: { offset: true, cursor: true },
        sort: { fields: true, nullsLowest: true },
        projection: false,
        count: true,
        transactions: true,
        conditionalWrite: false,
        ids: { clientIds: true, generator: "core", kinds: ["uuid-hex", "uuid-base64url", "slug", "string"] },
        nativeTypes: "all",
        implicitCollections: false,
        systemCollections: true,
        lateWarnings: false,
      },
    );
    assert.ok(Object.isFrozen(caps));
    assert.equal(typeof createMemoryProvider().transaction, "function");
  });

  test("every option toggles its capability", () => {
    const caps = createMemoryProvider({
      transactions: false,
      count: false,
      offset: false,
      cursor: false,
      maxLimit: 50,
      defaultLimit: 10,
      clientIds: false,
      generator: "provider",
      idKinds: ["slug"],
      nativeTypes: ["$date"],
      implicitCollections: true,
      systemCollections: false,
      sortFields: false,
      sortNullsLowest: false,
      projection: true,
      lateWarnings: true,
      operators: ["eq"],
      queryFormats: ["application/x-test"],
    }).capabilities();
    assert.deepEqual(caps.pagination, { offset: false, cursor: false, maxLimit: 50, defaultLimit: 10 });
    assert.deepEqual(caps.sort, { fields: false, nullsLowest: false });
    assert.deepEqual(caps.ids, { clientIds: false, generator: "provider", kinds: ["slug"] });
    assert.deepEqual([...(caps.nativeTypes as Set<string>)], ["$date"]);
    assert.deepEqual([...caps.operators], ["eq"]);
    assert.deepEqual(caps.queryFormats, ["application/x-test"]);
    assert.equal(caps.count, false);
    assert.equal(caps.transactions, false);
    assert.equal(caps.implicitCollections, true);
    assert.equal(caps.systemCollections, false);
    assert.equal(caps.projection, true);
    assert.equal(caps.lateWarnings, true);
  });

  test("WRITE_ATOMIC_TRANSACTIONAL: no transaction method when transactions is false", () => {
    assert.equal(createMemoryProvider({ transactions: false }).transaction, undefined);
  });

  test("maxLimit and defaultLimit must be positive integers", () => {
    assert.throws(() => createMemoryProvider({ maxLimit: 0 }), RangeError);
    assert.throws(() => createMemoryProvider({ defaultLimit: 1.5 }), RangeError);
  });

  test("REPR_DOWNGRADE (D218): with integers int64, a bigint outside int64 fails in prepare, native or downgraded", () => {
    assert.throws(() => createMemoryProvider({ integers: "int32" as "int64" }), RangeError);
    const unsupported = (field: string) => (e: unknown) =>
      e instanceof CrudError && e.code === "UNSUPPORTED" && e.rule === "REPR_NATIVE_STORAGE" && (e.data as { field?: string }).field === field;
    for (const nativeTypes of ["all", []] as const) {
      const p = createMemoryProvider({ integers: "int64", nativeTypes, collections: { items: {} } });
      assert.throws(() => p.prepare(insert("items", [{ _id: "a", n: 2n ** 63n }]), sink()), unsupported("n"));
      assert.throws(() => p.prepare(replace("items", "a", { _id: "a", deep: { m: new Map([[1n, -(2n ** 63n) - 1n]]) } }), sink()), unsupported("deep.m"));
      p.prepare(insert("items", [{ _id: "a", n: 2n ** 63n - 1n, list: [new Set([-(2n ** 63n)])] }]), sink());
    }
    createMemoryProvider().prepare(insert("items", [{ _id: "a", n: 2n ** 64n }]), sink());
  });
});

describe("Collections (COLLECTION_NOT_FOUND, COLLECTION_CREATE_IMPLICIT, design 6.10)", () => {
  test("pre-declared Collections exist, empty, with their key and atomicity", async () => {
    const compositeKey: KeySpec = { kind: "composite", paths: [["country"], ["city"]] };
    const p = createMemoryProvider({ collections: { cities: { key: compositeKey, atomic: true, idKinds: ["slug"] }, users: {} } });
    assert.deepEqual(await p.collection("cities", {}), { slug: "cities", key: compositeKey, atomic: true, idKinds: ["slug"] });
    assert.deepEqual(await p.collection("users", {}), { slug: "users", key: ID_KEY });
    assert.deepEqual(p.testing.snapshot("users"), []);
    assert.equal(await p.collection("missing", {}), null);
    assert.equal(p.testing.snapshot("missing"), undefined);
    assert.deepEqual(await p.listCollections?.({}), ["cities", "users"]);
  });

  test("COLLECTION_NOT_FOUND: primitives on a missing Collection fail with NOT_FOUND target collection", async () => {
    const p = createMemoryProvider();
    for (const request of [find("nope"), findByIds("nope", ["a"]), insert("nope", [{ _id: "a" }]), replace("nope", "a", { _id: "a" }), remove("nope", ["a"])]) {
      const error = await crudFails(() => run(p, request), "NOT_FOUND");
      assert.equal(error.target, "collection");
      assert.equal(error.rule, "COLLECTION_NOT_FOUND");
    }
    assert.equal(p.testing.snapshot("nope"), undefined);
  });

  test("COLLECTION_CREATE_IMPLICIT: createCollection creates an empty Collection, idempotent", async () => {
    const p = createMemoryProvider({ implicitCollections: true });
    assert.deepEqual(await p.createCollection?.("notes", {}), { slug: "notes", key: ID_KEY });
    await run(p, insert("notes", [{ _id: "n1" }]));
    assert.deepEqual(await p.createCollection?.("notes", {}), { slug: "notes", key: ID_KEY });
    assert.deepEqual(p.testing.snapshot("notes"), [{ _id: "n1" }]);
  });

  test("COLLECTION_CREATE_IMPLICIT, D51: dropEmptyCollection removes only an empty Collection", async () => {
    const p = createMemoryProvider({ implicitCollections: true });
    await p.createCollection?.("notes", {});
    await p.createCollection?.("kept", {});
    await run(p, insert("kept", [{ _id: "k1" }]));
    assert.equal(await p.dropEmptyCollection?.("notes", {}), true);
    assert.equal(await p.collection("notes", {}), null);
    assert.equal(await p.dropEmptyCollection?.("kept", {}), false);
    assert.equal(await p.dropEmptyCollection?.("missing", {}), false);
    assert.deepEqual(await p.listCollections?.({}), ["kept"]);
  });

  test("system Collections always exist when systemCollections is true, and are created on first insert", async () => {
    assert.ok(isSystemCollection("@schema") && isSystemCollection("@operations") && isSystemCollection("orders/@views"));
    assert.ok(!isSystemCollection("orders"));
    const p = createMemoryProvider();
    assert.deepEqual(await p.collection("@schema", {}), { slug: "@schema", key: ID_KEY });
    assert.deepEqual(await p.collection("orders/@views", {}), { slug: "orders/@views", key: ID_KEY });
    assert.deepEqual(resourcesOf(await run(p, find("@operations"))), []);
    assert.deepEqual(p.testing.snapshot("@operations"), []);
    assert.deepEqual(await p.listCollections?.({}), []);
    await run(p, insert("@operations", [{ _id: "op1", status: "pending" }]));
    assert.deepEqual(await p.listCollections?.({}), ["@operations"]);
    assert.deepEqual(resourcesOf(await run(p, find("@operations"))), [{ _id: "op1", status: "pending" }]);
  });

  test("system Collections do not exist when systemCollections is false", async () => {
    const p = createMemoryProvider({ systemCollections: false });
    assert.equal(await p.collection("@schema", {}), null);
    await crudFails(() => run(p, insert("@schema", [{ _id: "x" }])), "NOT_FOUND");
  });
});

describe("find", () => {
  test("filtering with the UnQuery evaluator (createMatcher)", async () => {
    const p = seeded();
    const result = await run(p, find("items", { filter: parseJsonFilter({ n: { "@gte": 2 } }) }));
    assert.deepEqual(ids(resourcesOf(result)), ["b", "c"]);
  });

  test("SORTING_NULLS, SORTING_TYPES: null and missing lowest; descending reverses", async () => {
    const p = seeded({}, [
      { _id: "s", v: "x" },
      { _id: "n", v: null },
      { _id: "m" },
      { _id: "two", v: 2 },
      { _id: "one", v: 1 },
      { _id: "t", v: true },
    ]);
    const asc = await run(p, find("items", { sort: [{ path: ["v"], direction: "asc" }, { path: ["_id"], direction: "asc" }] }));
    assert.deepEqual(ids(resourcesOf(asc)), ["m", "n", "one", "two", "s", "t"]);
    const desc = await run(p, find("items", { sort: [{ path: ["v"], direction: "desc" }, { path: ["_id"], direction: "asc" }] }));
    assert.deepEqual(ids(resourcesOf(desc)), ["t", "s", "two", "one", "m", "n"]);
  });

  test("SORTING_ARRAY_PATH: indexed paths sort by the element; crossing paths are missing, one SORT_ARRAY_PATH per path", async () => {
    const p = seeded({}, [
      { _id: "a", items: [{ price: 5 }, { price: 9 }] },
      { _id: "b", items: { price: 7 } },
      { _id: "c", items: [{ price: 1 }] },
    ]);
    const by = (path: (string | number)[], page = offset(0)) =>
      run(p, find("items", { sort: [{ path, direction: "asc" }, { path: ["_id"], direction: "asc" }], page }));
    const indexed = await by(["items", 0, "price"]);
    assert.deepEqual(ids(resourcesOf(indexed)), ["b", "c", "a"]);
    assert.deepEqual(indexed.warnings, []);
    const crossing = await by(["items", "price"], offset(2, 1));
    assert.deepEqual(ids(resourcesOf(crossing)), ["b"]); // the page holds no crossing Resource; the matched ones do
    assert.deepEqual(crossing.warnings.map((w) => [w.code, w.field]), [["SORT_ARRAY_PATH", "items.price"]]);
    const prepareCtx = sink();
    p.prepare(find("items", { sort: [{ path: ["items", "price"], direction: "asc" }] }), prepareCtx);
    assert.deepEqual(prepareCtx.warnings, []); // known only once the Resources are read: reported by execute
  });

  test("without sort keys, insertion order", async () => {
    const p = seeded({}, [{ _id: "z" }, { _id: "a" }]);
    assert.deepEqual(ids(resourcesOf(await run(p, find("items", { sort: [] })))), ["z", "a"]);
  });

  test("PAGINATION_OFFSET: offset and limit; META_MATCHED_COUNT when requested", async () => {
    const p = seeded();
    const page = await run(p, find("items", { page: offset(1, 1), count: true }));
    assert.deepEqual(ids(resourcesOf(page)), ["b"]);
    assert.equal(page.kind === "find" && page.matchedCount, 3);
    assert.equal(page.kind === "find" && "nextCursor" in page, false);
    const notAsked = await run(p, find("items"));
    assert.equal(notAsked.kind === "find" && notAsked.matchedCount, undefined);
    const past = await run(p, find("items", { page: offset(10, 5), count: true }));
    assert.deepEqual(resourcesOf(past), []);
    assert.equal(past.kind === "find" && past.matchedCount, 3);
    assert.deepEqual(resourcesOf(await run(p, find("items", { page: offset(0, 0) }))), []);
  });

  test("META_MATCHED_COUNT: no matchedCount when count is disabled", async () => {
    const p = seeded({ count: false });
    const result = await run(p, find("items", { count: true }));
    assert.equal(result.kind === "find" && result.matchedCount, undefined);
  });

  test("PAGINATION_CURSOR: opaque base64url cursors through every page; null when there is no next page", async () => {
    const p = seeded({}, [{ _id: "a" }, { _id: "b" }, { _id: "c" }, { _id: "d" }, { _id: "e" }]);
    const seen: unknown[] = [];
    let next: string | null = null;
    let pages = 0;
    do {
      const result = await run(p, find("items", { page: cursor(next, 2) }));
      assert.ok(result.kind === "find");
      seen.push(...ids(result.resources));
      next = result.nextCursor ?? null;
      if (next !== null) assert.match(next, /^[A-Za-z0-9_-]+$/);
      pages++;
    } while (next !== null);
    assert.deepEqual(seen, ["a", "b", "c", "d", "e"]);
    assert.equal(pages, 3);
    const all = await run(p, find("items", { page: cursor(null, null) }));
    assert.equal(all.kind === "find" && all.nextCursor, null);
    const exact = await run(p, find("items", { page: cursor(null, 5) }));
    assert.equal(exact.kind === "find" && exact.nextCursor, null);
  });

  test("PAGINATION_CURSOR: an invalid cursor fails with INVALID_INPUT in prepare", async () => {
    const p = seeded();
    for (const bad of ["***", "eA", btoa("o-1"), btoa("o01")]) {
      const error = await crudFails(() => p.prepare(find("items", { page: cursor(bad, 2) }), sink()), "INVALID_INPUT");
      assert.equal(error.rule, "PAGINATION_CURSOR");
    }
  });

  test("unsupported pages fail with UNSUPPORTED (PAGINATION_OFFSET, PAGINATION_CURSOR)", async () => {
    const noOffset = seeded({ offset: false });
    assert.equal((await crudFails(() => run(noOffset, find("items", { page: offset(1, 1) })), "UNSUPPORTED")).rule, "PAGINATION_OFFSET");
    assert.deepEqual(ids(resourcesOf(await run(noOffset, find("items", { page: offset(0, null) })))), ["a", "b", "c"]);
    const noCursor = seeded({ cursor: false });
    assert.equal((await crudFails(() => run(noCursor, find("items", { page: cursor(null, 1) })), "UNSUPPORTED")).rule, "PAGINATION_CURSOR");
  });

  test("PAGINATION_LIMIT_MAX: a page above maxLimit, or unbounded with one, is a programming error", async () => {
    const p = seeded({ maxLimit: 2 });
    assert.deepEqual(ids(resourcesOf(await run(p, find("items", { page: offset(0, 2) })))), ["a", "b"]);
    await assert.rejects(() => run(p, find("items", { page: offset(0, 3) })), RangeError);
    await assert.rejects(() => run(p, find("items", { page: offset(0, null) })), RangeError);
  });

  test("projection: full copies by default; applied when pushed down (the core re-applies it either way)", async () => {
    const projection = { include: [["_id"], ["n"]], exclude: [] };
    const docs = [{ _id: "a", n: 1, secret: "x" }];
    const full = await run(seeded({}, docs), find("items", { projection }));
    assert.deepEqual(resourcesOf(full), docs);
    const pushed = await run(seeded({ projection: true }, docs), find("items", { projection }));
    assert.deepEqual(resourcesOf(pushed), [{ _id: "a", n: 1 }]);
    const byIds = await run(seeded({ projection: true }, docs), { ...findByIds("items", ["a"]), projection } as PrimitiveRequest);
    assert.deepEqual(resourcesOf(byIds), [{ _id: "a", n: 1 }]);
  });

  test("PROVIDER_EXACT_OR_FAIL: operators outside the declaration fail with UNSUPPORTED in prepare", async () => {
    const p = seeded({ operators: ["eq"] });
    assert.deepEqual(ids(resourcesOf(await run(p, find("items", { filter: parseJsonFilter({ n: 2 }) })))), ["b"]);
    const error = await crudFails(() => p.prepare(find("items", { filter: parseJsonFilter({ n: { "@gt": 1 } }) }), sink()), "UNSUPPORTED");
    assert.equal(error.data.unqueryCode, "OPS_UNSUPPORTED_FAIL");
  });

  test("SEARCH_QUERY_FORMATS: a declared native format is translated in prepare; others fail with UNSUPPORTED", async () => {
    const translate = (format: string, text: string): Filter => parseJsonFilter({ n: Number(text) });
    const p = seeded({ queryFormats: ["application/x-n"], nativeQuery: translate });
    const result = await run(p, find("items", { native: { format: "application/x-n", text: "3" } }));
    assert.deepEqual(ids(resourcesOf(result)), ["c"]);
    const error = await crudFails(() => p.prepare(find("items", { native: { format: "application/sql", text: "x" } }), sink()), "UNSUPPORTED");
    assert.equal(error.rule, "SEARCH_QUERY_FORMATS");
    await crudFails(() => seeded().prepare(find("items", { native: { format: "application/x-n", text: "1" } }), sink()), "UNSUPPORTED");
  });
});

describe("findByIds", () => {
  test("in the order of the request, missing IDs ignored, each ID once", async () => {
    const p = seeded();
    assert.deepEqual(ids(resourcesOf(await run(p, findByIds("items", ["c", "x", "a", "c"])))), ["c", "a"]);
    assert.deepEqual(resourcesOf(await run(p, findByIds("@schema", ["a"]))), []);
  });
});

describe("insert", () => {
  test("REPR_NATIVE_STORAGE: stores and returns copies of host values", async () => {
    const p = createMemoryProvider({ collections: { items: {} } });
    const input = { _id: "a", when: new Date(0), tags: new Set(["x"]), nested: { list: [1] } };
    const result = await run(p, insert("items", [input]));
    const [returned] = resourcesOf(result) as [Resource];
    assert.deepEqual(returned, input);
    input.nested.list.push(2);
    input.when.setTime(5);
    (returned.nested as { list: number[] }).list.push(3);
    const [stored] = p.testing.snapshot("items") as [Resource];
    assert.deepEqual(stored, { _id: "a", when: new Date(0), tags: new Set(["x"]), nested: { list: [1] } });
    assert.ok(stored.when instanceof Date && stored.tags instanceof Set);
    (stored.nested as { list: number[] }).list.push(9);
    assert.deepEqual((p.testing.snapshot("items") as [Resource])[0]?.nested, { list: [1] });
  });

  test("RES_CONFLICT: an existing ID fails with CONFLICT and nothing of the request is written", async () => {
    const p = seeded();
    const error = await crudFails(() => run(p, insert("items", [{ _id: "new" }, { _id: "b" }])), "CONFLICT");
    assert.equal(error.rule, "RES_CONFLICT");
    assert.equal(error.data.id, "b");
    assert.deepEqual(ids(p.testing.snapshot("items") ?? []), ["a", "b", "c"]);
  });

  test("RES_CONFLICT: the same ID twice in one request fails with nothing written", async () => {
    const p = seeded();
    await crudFails(() => run(p, insert("items", [{ _id: "x" }, { _id: "x" }])), "CONFLICT");
    assert.deepEqual(ids(p.testing.snapshot("items") ?? []), ["a", "b", "c"]);
  });

  test("ID_UUID: with generator core, a Resource without an ID is a programming error", () => {
    const p = seeded();
    assert.throws(() => p.prepare(insert("items", [{ n: 1 }]), sink()), TypeError);
  });

  test("generator provider: sequential numeric-string IDs per Collection, skipping IDs in use", async () => {
    const p = createMemoryProvider({ generator: "provider", collections: { a: {}, b: {} } });
    p.testing.seed("a", [{ _id: "2" }]);
    const first = await run(p, insert("a", [{ n: 1 }, { n: 2 }, { _id: "3", n: 3 }]));
    assert.deepEqual(resourcesOf(first), [{ _id: "1", n: 1 }, { _id: "4", n: 2 }, { _id: "3", n: 3 }]);
    assert.deepEqual(ids(resourcesOf(await run(p, insert("a", [{}])))), ["5"]);
    assert.deepEqual(ids(resourcesOf(await run(p, insert("b", [{}])))), ["1"]);
    assert.throws(() => p.prepare(insert("a", [{}], { kind: "composite", paths: [["x"]] }), sink()), TypeError);
  });

  test("ID_COMP_KEY: Resources indexed by their composite key", async () => {
    const compositeKey: KeySpec = { kind: "composite", paths: [["country"], ["city"]] };
    const p = createMemoryProvider({ collections: { cities: { key: compositeKey } } });
    await run(p, insert("cities", [{ country: "BR", city: "SP", pop: 12 }], compositeKey));
    const result = await run(p, { kind: "findByIds", collection: "cities", key: compositeKey, ids: ["country=BR&city=SP"], projection: null });
    assert.deepEqual(resourcesOf(result), [{ country: "BR", city: "SP", pop: 12 }]);
    await crudFails(() => run(p, insert("cities", [{ country: "BR", city: "SP" }], compositeKey)), "CONFLICT");
  });
});

describe("replace", () => {
  test("replaces the Resource in place, keeping its position", async () => {
    const p = seeded();
    const result = await run(p, replace("items", "b", { _id: "b", m: 9 }));
    assert.deepEqual(result.kind === "replace" && result.resource, { _id: "b", m: 9 });
    assert.deepEqual(p.testing.snapshot("items"), [{ _id: "a", n: 1 }, { _id: "b", m: 9 }, { _id: "c", n: 3 }]);
  });

  test("ID_KEY: a Resource without its ID gets the target ID; a different ID is a programming error", async () => {
    const p = seeded();
    const result = await run(p, replace("items", "a", { m: 1 }));
    assert.deepEqual(result.kind === "replace" && result.resource, { _id: "a", m: 1 });
    assert.throws(() => p.prepare(replace("items", "a", { _id: "z" }), sink()), TypeError);
  });

  test("a missing ID fails with NOT_FOUND target resource and inserts nothing", async () => {
    const p = seeded();
    const error = await crudFails(() => run(p, replace("items", "zz", { _id: "zz" })), "NOT_FOUND");
    assert.equal(error.target, "resource");
    assert.deepEqual(ids(p.testing.snapshot("items") ?? []), ["a", "b", "c"]);
  });

  test("conditional writes are not supported (conditionalWrite false)", async () => {
    const p = seeded();
    await crudFails(() => p.prepare({ kind: "replace", collection: "items", key, id: "a", resource: {}, ifVersion: 1 }, sink()), "UNSUPPORTED");
  });
});

describe("remove", () => {
  test("returns the number removed; missing and repeated IDs are ignored", async () => {
    const p = seeded();
    const result = await run(p, remove("items", ["a", "x", "c", "a"]));
    assert.equal(result.kind === "remove" && result.removed, 2);
    assert.deepEqual(ids(p.testing.snapshot("items") ?? []), ["b"]);
    const none = await run(p, remove("@operations", ["a"]));
    assert.equal(none.kind === "remove" && none.removed, 0);
  });
});

describe("progress (ASYNC_PROGRESS, D167)", () => {
  /** Executes `request` with an `ExecCtx.progress` that records every report. */
  async function withProgress(p: MemoryProvider, request: PrimitiveRequest): Promise<[number, number | undefined][]> {
    const reports: [number, number | undefined][] = [];
    const ctx = { ...sink(), progress: (done: number, total?: number) => void reports.push([done, total]) };
    await p.execute(p.prepare(request, ctx), ctx);
    return reports;
  }

  test("remove of 3 Resources reports after each one", async () => {
    assert.deepEqual(await withProgress(seeded(), remove("items", ["a", "b", "c"])), [
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
  });

  test("insert of several Resources reports after each one, also inside a transaction", async () => {
    assert.deepEqual(await withProgress(seeded(), insert("items", [{ _id: "x" }, { _id: "y" }])), [
      [1, 2],
      [2, 2],
    ]);
    const p = seeded();
    const reports: [number, number | undefined][] = [];
    const ctx = { ...sink(), progress: (done: number, total?: number) => void reports.push([done, total]) };
    await p.transaction?.(async (tx) => {
      await tx.execute(tx.prepare(remove("items", ["a", "b"]), ctx), ctx);
    }, {});
    assert.deepEqual(reports, [
      [1, 2],
      [2, 2],
    ]);
  });

  test("one Resource, a replace, reads and a failed write report nothing", async () => {
    assert.deepEqual(await withProgress(seeded(), remove("items", ["a"])), []);
    assert.deepEqual(await withProgress(seeded(), remove("items", ["a", "x"])), []);
    assert.deepEqual(await withProgress(seeded(), insert("items", [{ _id: "x" }])), []);
    assert.deepEqual(await withProgress(seeded(), replace("items", "a", { n: 9 })), []);
    assert.deepEqual(await withProgress(seeded(), find("items")), []);
    assert.deepEqual(await withProgress(seeded(), findByIds("items", ["a", "b"])), []);
    const p = seeded();
    const reports: [number, number | undefined][] = [];
    const ctx = { ...sink(), progress: (done: number, total?: number) => void reports.push([done, total]) };
    await crudFails(() => p.execute(p.prepare(insert("items", [{ _id: "x" }, { _id: "a" }]), ctx), ctx), "CONFLICT");
    assert.deepEqual(reports, []);
  });
});

describe("failWrites (WRITE_PARTIAL simulation)", () => {
  const failOn = (id: string): MemoryOptions["failWrites"] => (_request, resource) =>
    resource._id === id ? new CrudError("INTERNAL", `simulated failure of ${id}`) : undefined;

  test("insert: one failing Resource fails the primitive with nothing written", async () => {
    const p = seeded({ failWrites: failOn("y") });
    const error = await crudFails(() => run(p, insert("items", [{ _id: "x" }, { _id: "y" }])), "INTERNAL");
    assert.equal(error.message, "simulated failure of y");
    assert.deepEqual(ids(p.testing.snapshot("items") ?? []), ["a", "b", "c"]);
    await run(p, insert("items", [{ _id: "x" }]));
    assert.deepEqual(ids(p.testing.snapshot("items") ?? []), ["a", "b", "c", "x"]);
  });

  test("replace and remove: the failing Resource is left unchanged", async () => {
    const calls: string[] = [];
    const p = seeded({
      failWrites: (request, resource) => {
        calls.push(`${request.kind}:${String(resource._id)}`);
        return resource._id === "b" ? new CrudError("CONFLICT", "simulated") : undefined;
      },
    });
    await crudFails(() => run(p, replace("items", "b", { _id: "b", m: 1 })), "CONFLICT");
    await crudFails(() => run(p, remove("items", ["a", "b"])), "CONFLICT");
    assert.deepEqual(p.testing.snapshot("items"), [{ _id: "a", n: 1 }, { _id: "b", n: 2 }, { _id: "c", n: 3 }]);
    assert.deepEqual(calls, ["replace:b", "remove:a", "remove:b"]);
  });
});

describe("prepare is pure", () => {
  test("calling it twice gives equal results and changes nothing", () => {
    const p = createMemoryProvider({ generator: "provider", nativeTypes: [] });
    p.testing.seed("items", [{ _id: "a" }]);
    const requests: PrimitiveRequest[] = [
      find("items", { filter: parseJsonFilter({ n: 1 }), page: cursor(null, 1), count: true }),
      findByIds("items", ["a"]),
      insert("items", [{ n: 1, when: new Date(0) }]),
      replace("items", "a", { tags: new Set([1]) }),
      remove("items", ["a"]),
    ];
    for (const request of requests) {
      const before = p.testing.snapshot("items");
      const one = sink();
      const two = sink();
      const first = p.prepare(request, one);
      const second = p.prepare(request, two);
      const comparable = (prepared: object) => Object.fromEntries(Object.entries(prepared).filter(([, v]) => typeof v !== "function"));
      assert.deepEqual(comparable({ ...first, find: undefined }), comparable({ ...second, find: undefined }));
      assert.deepEqual(one.warnings, two.warnings);
      assert.deepEqual(p.testing.snapshot("items"), before);
    }
    assert.deepEqual(p.testing.snapshot("items"), [{ _id: "a" }]);
  });

  test("execute rejects a prepared request from elsewhere", async () => {
    const p = seeded();
    await assert.rejects(() => p.execute({ request: find("items") }, sink()), TypeError);
  });
});

describe("REPR_DOWNGRADE (nativeTypes, TYPE_DOWNGRADED)", () => {
  test("values without a native type are stored in plain JSON form, reported in prepare with field and id", async () => {
    const p = createMemoryProvider({ nativeTypes: ["$date"], collections: { items: {} } });
    const ctx = sink();
    const prepared = p.prepare(insert("items", [{ _id: "a", when: new Date(0), deep: { tags: new Set(["x"]) }, list: [/x/g, /y/] }]), ctx);
    assert.deepEqual(
      ctx.warnings.map((w) => [w.code, w.field, w.id]),
      [
        ["TYPE_DOWNGRADED", "deep.tags", "a"],
        ["TYPE_DOWNGRADED", "list", "a"],
      ],
    );
    assert.ok(ctx.warnings.every((w) => typeof w.message === "string" && w.message !== ""));
    const exec = sink();
    await p.execute(prepared, exec);
    assert.deepEqual(exec.warnings, []);
    const [stored] = p.testing.snapshot("items") as [Resource];
    assert.ok(stored.when instanceof Date);
    assert.deepEqual(stored.deep, { tags: ["x"] });
    assert.deepEqual(stored.list, ["/x/g", "/y/"]);
  });

  test("the Server's codec in the context (design 6.4): a Rel has its tag $rel, so it is downgraded when not native", async () => {
    const codec = createCodec({ types: [references] });
    const rel = new Rel({ collection: "users", id: "u1" });
    const p = createMemoryProvider({ nativeTypes: ["$date"], collections: { items: {} } });
    const ctx = { ...sink(), codec };
    await p.execute(p.prepare(insert("items", [{ _id: "a", owner: rel }]), ctx), ctx);
    assert.deepEqual(ctx.warnings.map((w) => [w.code, w.field]), [["TYPE_DOWNGRADED", "owner"]]);
    assert.deepEqual(p.testing.snapshot("items"), [{ _id: "a", owner: codec.toPlain(rel) }]);
    const native = createMemoryProvider({ nativeTypes: ["$rel"], collections: { items: {} } });
    const quiet = { ...sink(), codec };
    await native.execute(native.prepare(insert("items", [{ _id: "a", owner: rel }]), quiet), quiet);
    assert.deepEqual(quiet.warnings, []);
    assert.ok(native.testing.snapshot("items")?.[0]?.owner instanceof Rel);
  });

  test("the Server's codec reaches the UnQuery evaluator (D82): a Search Query operand of an extension type matches", async () => {
    const codec = createCodec({ types: [references] });
    const mine = new Rel({ collection: "users", id: "u1" });
    const filter = parseJsonFilter({ owner: { $rel: { collection: "users", id: "u1" } } }, { ecson: codec });
    // nativeTypes "all" keeps the Rel as a host value; the downgraded form (not native) is the same tree in plain JSON.
    for (const nativeTypes of ["all" as const, ["$date"]]) {
      const p = createMemoryProvider({ nativeTypes, collections: { items: {} } });
      p.testing.seed("items", [{ _id: "a", owner: mine }, { _id: "b", owner: new Rel({ collection: "users", id: "u2" }) }, { _id: "c" }]);
      const ctx = { ...sink(), codec };
      assert.deepEqual(ids(resourcesOf(await p.execute(p.prepare(find("items", { filter }), ctx), ctx))), ["a"]);
    }
  });

  test("without the Server's codec the default codec applies; without References an extension operand is refused, never matched approximately (D82, D111)", async () => {
    const codec = createCodec({ types: [references] });
    const filter = parseJsonFilter({ owner: { $rel: { collection: "users", id: "u1" } } }, { ecson: codec });
    const p = createMemoryProvider({ collections: { items: {} } });
    p.testing.seed("items", [{ _id: "a", owner: new Rel({ collection: "users", id: "u1" }) }, { _id: "b" }]);
    const ctx = sink();
    assert.deepEqual(ids(resourcesOf(await p.execute(p.prepare(find("items", { filter }), ctx), ctx))), ["a"]);
    const core = { ...sink(), codec: createCodec({ typeSets: { references: false, error: false } }) };
    const error = await fails(() => p.prepare(find("items", { filter }), core));
    assert.ok(error instanceof CrudError);
    assert.equal(error.code, "INVALID_INPUT");
  });

  test("Field names needing quotes are formatted with the UnQuery path syntax", () => {
    const p = createMemoryProvider({ nativeTypes: [], collections: { items: {} } });
    const ctx = sink();
    p.prepare(insert("items", [{ _id: "a", "a.b": { c: new Date(0) } }]), ctx);
    assert.deepEqual(ctx.warnings.map((w) => w.field), ['"a.b".c']);
  });

  test("elements of a native $set are checked too", async () => {
    const p = createMemoryProvider({ nativeTypes: ["$set"], collections: { items: {} } });
    const result = await run(p, insert("items", [{ _id: "a", s: new Set([1, new Date(0)]) }]));
    assert.deepEqual(result.warnings.map((w) => w.field), ["s"]);
    const [stored] = p.testing.snapshot("items") as [Resource];
    assert.deepEqual(stored.s, new Set([1, "1970-01-01T00:00:00.000Z"]));
  });

  test("non-JSON numbers and an UnknownTag outside the set are downgraded", async () => {
    const p = createMemoryProvider({ nativeTypes: [], collections: { items: {} } });
    const money = decode({ "$acme.money": { amount: 1 } });
    assert.ok(money instanceof UnknownTag);
    const result = await run(p, insert("items", [{ _id: "a", nan: Number.NaN, z: -0, ok: 1.5, money }]));
    assert.deepEqual(result.warnings.map((w) => w.field), ["nan", "z", "money"]);
    assert.deepEqual(p.testing.snapshot("items"), [{ _id: "a", nan: null, z: 0, ok: 1.5, money: { amount: 1 } }]);
  });

  test("replace downgrades too", async () => {
    const p = seeded({ nativeTypes: [] });
    const result = await run(p, replace("items", "a", { _id: "a", when: new Date(0) }));
    assert.deepEqual(result.warnings.map((w) => w.field), ["when"]);
    assert.deepEqual(p.testing.snapshot("items")?.[0], { _id: "a", when: "1970-01-01T00:00:00.000Z" });
  });

  test("nativeTypes all: nothing downgraded, no Warning", async () => {
    const p = createMemoryProvider({ collections: { items: {} } });
    const result = await run(p, insert("items", [{ _id: "a", s: new Set([1]), big: 5n }]));
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(p.testing.snapshot("items"), [{ _id: "a", s: new Set([1]), big: 5n }]);
  });

  test("WRITE_STRICT_LATE_WARNINGS: with lateWarnings, TYPE_DOWNGRADED comes from execute, after writing", async () => {
    const p = createMemoryProvider({ nativeTypes: [], lateWarnings: true, collections: { items: {} } });
    const prepareCtx = sink();
    const prepared = p.prepare(insert("items", [{ _id: "a", when: new Date(0) }]), prepareCtx);
    assert.deepEqual(prepareCtx.warnings, []);
    let storedWhenWarned: Resource[] | undefined;
    await p.execute(prepared, {
      warn: () => {
        storedWhenWarned = p.testing.snapshot("items");
      },
    });
    assert.deepEqual(storedWhenWarned, [{ _id: "a", when: "1970-01-01T00:00:00.000Z" }]);
  });
});

describe("transaction (WRITE_ATOMIC_TRANSACTIONAL, copy-on-write)", () => {
  test("every write of the callback is committed at once; reads inside see them, outside only after", async () => {
    const p = seeded();
    const value = await p.transaction!(async (tx) => {
      const ctx = sink();
      await tx.execute(tx.prepare(insert("items", [{ _id: "d" }]), ctx), ctx);
      await tx.execute(tx.prepare(remove("items", ["a"]), ctx), ctx);
      const inside = await tx.execute(tx.prepare(find("items"), ctx), ctx);
      assert.deepEqual(ids(resourcesOf(inside)), ["b", "c", "d"]);
      assert.deepEqual(ids(p.testing.snapshot("items") ?? []), ["a", "b", "c"]);
      return 42;
    }, {});
    assert.equal(value, 42);
    assert.deepEqual(ids(p.testing.snapshot("items") ?? []), ["b", "c", "d"]);
  });

  test("a throwing callback rolls every write back, including system Collections and generated IDs", async () => {
    const p = createMemoryProvider({ generator: "provider", collections: { items: {} } });
    const boom = new Error("boom");
    const error = await fails(() =>
      p.transaction!(async (tx) => {
        const ctx = sink();
        await tx.execute(tx.prepare(insert("items", [{}, {}]), ctx), ctx);
        await tx.execute(tx.prepare(insert("@operations", [{ _id: "op" }]), ctx), ctx);
        throw boom;
      }, {}),
    );
    assert.equal(error, boom);
    assert.deepEqual(p.testing.snapshot("items"), []);
    assert.deepEqual(await p.listCollections?.({}), ["items"]);
    assert.deepEqual(ids(resourcesOf(await run(p, insert("items", [{}])))), ["1"]);
  });

  test("a primitive failing inside (RES_CONFLICT) rolls back the earlier writes", async () => {
    const p = seeded();
    await crudFails(
      () =>
        p.transaction!(async (tx) => {
          const ctx = sink();
          await tx.execute(tx.prepare(insert("items", [{ _id: "d" }]), ctx), ctx);
          await tx.execute(tx.prepare(insert("items", [{ _id: "a" }]), ctx), ctx);
        }, {}),
      "CONFLICT",
    );
    assert.deepEqual(ids(p.testing.snapshot("items") ?? []), ["a", "b", "c"]);
  });

  test("COLLECTION_CREATE_IMPLICIT: createCollection inside a transaction commits and rolls back with it (D51)", async () => {
    const p = createMemoryProvider({ implicitCollections: true });
    await fails(() =>
      p.transaction!(async (tx) => {
        assert.deepEqual(await tx.createCollection?.("notes", {}), { slug: "notes", key: ID_KEY });
        const ctx = sink();
        await tx.execute(tx.prepare(insert("notes", [{ _id: "n1" }]), ctx), ctx);
        throw new Error("boom");
      }, {}),
    );
    assert.equal(await p.collection("notes", {}), null);
    await p.transaction!(async (tx) => {
      await tx.createCollection?.("notes", {});
      const ctx = sink();
      await tx.execute(tx.prepare(insert("notes", [{ _id: "n1" }]), ctx), ctx);
    }, {});
    assert.deepEqual(p.testing.snapshot("notes"), [{ _id: "n1" }]);
  });

  test("the transaction object cannot be used after it ends", async () => {
    const p = seeded();
    let kept: Parameters<Parameters<NonNullable<MemoryProvider["transaction"]>>[0]>[0] | undefined;
    await p.transaction!(async (tx) => {
      kept = tx;
    }, {});
    assert.throws(() => kept?.prepare(find("items"), sink()), TypeError);
  });

  test("a write committed outside while the transaction runs fails it, nothing of it applied", async () => {
    const p = seeded();
    await assert.rejects(
      () =>
        p.transaction!(async (tx) => {
          const ctx = sink();
          await tx.execute(tx.prepare(insert("items", [{ _id: "in" }]), ctx), ctx);
          await run(p, insert("items", [{ _id: "out" }]));
        }, {}),
      /outside the transaction/,
    );
    assert.deepEqual(ids(p.testing.snapshot("items") ?? []), ["a", "b", "c", "out"]);
  });

  test("a write outside on a Collection the transaction does not use keeps both, as a Data source with row locks does", async () => {
    const p = seeded();
    await p.transaction!(async (tx) => {
      const ctx = sink();
      await tx.execute(tx.prepare(insert("items", [{ _id: "in" }]), ctx), ctx);
      // Such as the state of an asynchronous operation written while its data transaction runs (D169).
      await run(p, insert("@operations", [{ _id: "op" }]));
      await tx.execute(tx.prepare(insert("items", [{ _id: "in2" }]), ctx), ctx);
    }, {});
    assert.deepEqual(ids(p.testing.snapshot("items") ?? []), ["a", "b", "c", "in", "in2"]);
    assert.deepEqual(p.testing.snapshot("@operations"), [{ _id: "op" }]);
  });

  test("a Collection the transaction only read and that changed outside also fails it", async () => {
    const p = seeded();
    p.testing.seed("other", [{ _id: "o1" }]);
    await assert.rejects(
      () =>
        p.transaction!(async (tx) => {
          const ctx = sink();
          await tx.execute(tx.prepare(find("other"), ctx), ctx);
          await run(p, insert("other", [{ _id: "o2" }]));
          await tx.execute(tx.prepare(insert("items", [{ _id: "in" }]), ctx), ctx);
        }, {}),
      /outside the transaction/,
    );
    assert.deepEqual(ids(p.testing.snapshot("items") ?? []), ["a", "b", "c"]);
    assert.deepEqual(ids(p.testing.snapshot("other") ?? []), ["o1", "o2"]);
  });
});

describe("testing harness", () => {
  test("seed creates or fills a Collection, with key and atomicity; an existing ID is replaced", async () => {
    const p = createMemoryProvider();
    p.testing.seed("items", [{ _id: "a", n: 1 }], { atomic: true });
    p.testing.seed("items", [{ _id: "a", n: 2 }, { _id: "b" }]);
    assert.deepEqual(await p.collection("items", {}), { slug: "items", key: ID_KEY, atomic: true });
    assert.deepEqual(p.testing.snapshot("items"), [{ _id: "a", n: 2 }, { _id: "b" }]);
    assert.throws(() => p.testing.seed("items", [{ n: 3 }]), TypeError);
  });

  test("seed with a new key re-indexes the Collection", async () => {
    const p = createMemoryProvider();
    p.testing.seed("cities", [{ _id: "x", country: "BR", city: "SP" }]);
    const compositeKey: KeySpec = { kind: "composite", paths: [["country"], ["city"]] };
    p.testing.seed("cities", [], { key: compositeKey });
    const result = await run(p, { kind: "findByIds", collection: "cities", key: compositeKey, ids: ["country=BR&city=SP"], projection: null });
    assert.equal(resourcesOf(result).length, 1);
  });

  test("seed generates IDs with generator provider", () => {
    const p = createMemoryProvider({ generator: "provider" });
    p.testing.seed("items", [{ n: 1 }, { n: 2 }]);
    assert.deepEqual(p.testing.snapshot("items"), [{ _id: "1", n: 1 }, { _id: "2", n: 2 }]);
  });

  test("an aborted signal stops execute and transaction", async () => {
    const p = seeded();
    const signal = AbortSignal.abort();
    await assert.rejects(() => p.execute(p.prepare(find("items"), sink()), { signal, warn: () => {} }));
    await assert.rejects(() => p.transaction!(async () => 1, { signal }));
  });
});

describe("conformance declaration", () => {
  test("the ten Base operations, no extension", () => {
    assert.deepEqual(conformance.operations, [...OPERATIONS]);
    assert.equal(conformance.operations.length, 10);
    assert.deepEqual(conformance.extensions, []);
    assert.ok(Object.isFrozen(conformance.operations));
  });
});

describe("testing.inspectNative (REPR_NATIVE_STORAGE)", () => {
  const values: [string, unknown, string][] = [
    ["$date", new Date(0), "Date"],
    ["$bigint", 12n, "bigint"],
    ["$set", new Set([1]), "Set"],
    ["$map", new Map([["k", 1]]), "Map"],
    ["$regexp", /a/g, "RegExp"],
    ["$bytes", new Uint8Array([1, 2]), "Uint8Array"],
    ["$undefined", undefined, "undefined"],
    ["$number", Number.NaN, "number"],
  ];

  for (const [tag, value, nativeType] of values) {
    test(`a native ${tag} reads back as ${tag}, the JavaScript type as nativeType`, async () => {
      const p = createMemoryProvider();
      p.testing.seed("items", []);
      await run(p, insert("items", [{ _id: "a", v: value }]));
      assert.deepEqual(await p.testing.inspectNative?.("items", "a", ["v"]), { ecsonTag: tag, nativeType });
    });

    test(`a downgraded ${tag} (nativeTypes excluding it) is plain JSON: ecsonTag null`, async () => {
      const p = createMemoryProvider({ nativeTypes: tag === "$date" ? [] : ["$date"] });
      p.testing.seed("items", []);
      const { warnings } = await run(p, insert("items", [{ _id: "a", v: value }]));
      assert.deepEqual(warnings.map((w) => [w.code, w.field]), [["TYPE_DOWNGRADED", "v"]]);
      assert.equal((await p.testing.inspectNative?.("items", "a", ["v"]))?.ecsonTag, null);
    });
  }

  test("the stored value decides, not nativeTypes: a Date seeded natively under nativeTypes [] reads $date", async () => {
    const p = createMemoryProvider({ nativeTypes: [] });
    p.testing.seed("items", [{ _id: "a", at: new Date(0), tags: new Set(["x"]) }]); // seed stores as given, no downgrade
    assert.deepEqual(await p.testing.inspectNative("items", "a", ["at"]), { ecsonTag: "$date", nativeType: "Date" });
    assert.deepEqual(await p.testing.inspectNative("items", "a", ["tags"]), { ecsonTag: "$set", nativeType: "Set" });
  });

  test("D91: a bigint is the one exception, read through nativeTypes (its plain JSON form is a bigint too)", async () => {
    const p = createMemoryProvider({ nativeTypes: ["$date"] });
    p.testing.seed("items", [{ _id: "a", n: 12n }]);
    assert.deepEqual(await p.testing.inspectNative("items", "a", ["n"]), { ecsonTag: null, nativeType: "bigint" });
    const all = createMemoryProvider();
    all.testing.seed("items", [{ _id: "a", n: 12n }]);
    assert.deepEqual(await all.testing.inspectNative("items", "a", ["n"]), { ecsonTag: "$bigint", nativeType: "bigint" });
  });

  test("plain JSON values have no tag; nested paths and array indexes are followed", async () => {
    const p = createMemoryProvider();
    p.testing.seed("items", [{ _id: "a", s: "x", n: 1, b: true, z: null, o: { list: [1, new Date(0)] } }]);
    const inspect = (path: string[]) => p.testing.inspectNative?.("items", "a", path);
    assert.deepEqual(await inspect(["s"]), { ecsonTag: null, nativeType: "string" });
    assert.deepEqual(await inspect(["n"]), { ecsonTag: null, nativeType: "number" });
    assert.deepEqual(await inspect(["b"]), { ecsonTag: null, nativeType: "boolean" });
    assert.deepEqual(await inspect(["z"]), { ecsonTag: null, nativeType: "null" });
    assert.deepEqual(await inspect(["o"]), { ecsonTag: null, nativeType: "Object" });
    assert.deepEqual(await inspect(["o", "list"]), { ecsonTag: null, nativeType: "Array" });
    assert.deepEqual(await inspect(["o", "list", "1"]), { ecsonTag: "$date", nativeType: "Date" });
  });

  test("an unknown tag keeps its tag; the Server's codec names extension types", async () => {
    const p = createMemoryProvider();
    p.testing.seed("items", []);
    const codec = createCodec({ types: [references] });
    const ctx = { ...sink(), codec };
    const rel = new Rel({ collection: "users", id: "u1" });
    await p.execute(p.prepare(insert("items", [{ _id: "a", money: decode({ "$acme.money": { amount: "1" } } as never), owner: rel }]), ctx), ctx);
    assert.equal((await p.testing.inspectNative?.("items", "a", ["money"]))?.ecsonTag, "$acme.money");
    assert.equal((await p.testing.inspectNative?.("items", "a", ["money"]))?.nativeType, "UnknownTag");
    assert.equal((await p.testing.inspectNative?.("items", "a", ["owner"]))?.ecsonTag, "$rel");
  });

  test("a missing Resource, Collection or path is an Error", async () => {
    const p = seeded();
    await assert.rejects(async () => p.testing.inspectNative?.("items", "zz", ["n"]), /no Resource zz/);
    await assert.rejects(async () => p.testing.inspectNative?.("nope", "a", ["n"]), /no Collection nope/);
    await assert.rejects(async () => p.testing.inspectNative?.("items", "a", ["missing"]), /no value at missing/);
  });
});
