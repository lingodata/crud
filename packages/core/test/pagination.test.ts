import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);
import { CrudError } from "../src/errors.ts";
import { createMemoryProvider, type MemoryOptions } from "../../memory/src/index.ts";
import { DEFAULT_LIMIT, DEFAULT_MAX_LIMIT, isPaginationRequested, normalizePagination, type PaginationCaps, type PaginationInput } from "../src/pagination.ts";
import { createCrudServer, type CrudServerOptions } from "../src/server.ts";
import type { Warning } from "../src/warnings.ts";

const both: PaginationCaps = { offset: true, cursor: true };

function run(input: PaginationInput, caps: PaginationCaps = both) {
  const warnings: Warning[] = [];
  const page = normalizePagination(input, caps, (w) => warnings.push(w));
  return { page, warnings };
}

function fails(input: PaginationInput, caps: PaginationCaps = both): CrudError {
  try {
    run(input, caps);
  } catch (error) {
    assert.ok(error instanceof CrudError, `expected CrudError, got ${String(error)}`);
    return error;
  }
  throw new assert.AssertionError({ message: "expected the call to fail" });
}

describe("PAGINATION_EXCLUSIVE (INVALID_INPUT combined pagination Parameters)", () => {
  test("every pair of page, offset, cursor fails", () => {
    for (const input of [{ page: 1, offset: 0 }, { page: 1, cursor: "c" }, { offset: 0, cursor: "c" }, { page: 1, offset: 0, cursor: "c" }]) {
      const error = fails({ ...input, limit: 5 });
      assert.equal(error.code, "INVALID_INPUT");
      assert.equal(error.rule, "PAGINATION_EXCLUSIVE");
    }
  });

  test("limit combines with each of them", () => {
    assert.equal(run({ page: 1, limit: 5 }).page.kind, "offset");
    assert.equal(run({ offset: 2, limit: 5 }).page.kind, "offset");
    assert.equal(run({ cursor: "c", limit: 5 }).page.kind, "cursor");
  });
});

describe("PAGINATION_PAGE", () => {
  test("page becomes an offset", () => {
    assert.deepEqual(run({ page: 1, limit: 10 }).page, { kind: "offset", offset: 0, limit: 10 });
    assert.deepEqual(run({ page: 3, limit: 10 }).page, { kind: "offset", offset: 20, limit: 10 });
  });

  test("page without limit uses the default limit", () => {
    assert.deepEqual(run({ page: 2 }, { ...both, defaultLimit: 25 }).page, { kind: "offset", offset: 25, limit: 25 });
  });

  test("page without any limit is INVALID_INPUT", () => {
    const error = fails({ page: 2 });
    assert.equal(error.code, "INVALID_INPUT");
    assert.equal(error.rule, "PAGINATION_PAGE");
  });

  test("page uses the reduced limit", () => {
    const { page, warnings } = run({ page: 2, limit: 500 }, { ...both, maxLimit: 100 });
    assert.deepEqual(page, { kind: "offset", offset: 100, limit: 100 });
    assert.equal(warnings.length, 1);
  });

  test("invalid page values", () => {
    for (const page of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2" as unknown as number]) {
      const error = fails({ page, limit: 10 });
      assert.equal(error.code, "INVALID_INPUT");
      assert.equal(error.rule, "PAGINATION_PAGE");
    }
    assert.equal(fails({ page: Number.MAX_SAFE_INTEGER, limit: 10 }).code, "INVALID_INPUT");
  });

  test("a provider without offset gives UNSUPPORTED", () => {
    const error = fails({ page: 1, limit: 10 }, { offset: false, cursor: true });
    assert.equal(error.code, "UNSUPPORTED");
    assert.equal(error.rule, "PAGINATION_PAGE");
  });
});

describe("PAGINATION_OFFSET", () => {
  test("offset and limit", () => {
    assert.deepEqual(run({ offset: 7, limit: 3 }).page, { kind: "offset", offset: 7, limit: 3 });
    assert.deepEqual(run({ offset: 0 }).page, { kind: "offset", offset: 0, limit: null });
  });

  test("nothing sent means offset 0", () => {
    assert.deepEqual(run({}).page, { kind: "offset", offset: 0, limit: null });
    assert.deepEqual(run({ limit: 4 }).page, { kind: "offset", offset: 0, limit: 4 });
  });

  test("invalid offsets", () => {
    for (const offset of [-1, 0.5, Number.NaN, "1" as unknown as number]) {
      const error = fails({ offset });
      assert.equal(error.code, "INVALID_INPUT");
      assert.equal(error.rule, "PAGINATION_OFFSET");
    }
  });

  test("a provider without offset gives UNSUPPORTED", () => {
    const error = fails({ offset: 1 }, { offset: false, cursor: true });
    assert.equal(error.code, "UNSUPPORTED");
    assert.equal(error.rule, "PAGINATION_OFFSET");
  });
});

describe("PAGINATION_CURSOR", () => {
  test("cursor passes through unchanged", () => {
    assert.deepEqual(run({ cursor: "opaque==", limit: 2 }).page, { kind: "cursor", cursor: "opaque==", limit: 2 });
  });

  test("invalid cursors", () => {
    for (const cursor of ["", 5 as unknown as string]) {
      const error = fails({ cursor });
      assert.equal(error.code, "INVALID_INPUT");
      assert.equal(error.rule, "PAGINATION_CURSOR");
    }
  });

  test("a provider without cursor gives UNSUPPORTED", () => {
    const error = fails({ cursor: "c" }, { offset: true, cursor: false });
    assert.equal(error.code, "UNSUPPORTED");
    assert.equal(error.rule, "PAGINATION_CURSOR");
  });

  test("a cursor only provider starts at the first cursor page", () => {
    assert.deepEqual(run({ limit: 3 }, { offset: false, cursor: true }).page, { kind: "cursor", cursor: null, limit: 3 });
  });
});

describe("PAGINATION_LIMIT_MAX", () => {
  test("a limit above the cap is reduced with the LIMIT_REDUCED Warning", () => {
    const { page, warnings } = run({ limit: 1000 }, { ...both, maxLimit: 100 });
    assert.equal(page.limit, 100);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]?.code, "LIMIT_REDUCED");
    assert.equal(warnings[0]?.parameter, "limit");
    assert.equal(typeof warnings[0]?.message, "string");
  });

  test("a limit at or below the cap is kept without Warning", () => {
    const { page, warnings } = run({ limit: 100 }, { ...both, maxLimit: 100 });
    assert.equal(page.limit, 100);
    assert.deepEqual(warnings, []);
  });

  test("the default limit applies without Warning", () => {
    const { page, warnings } = run({}, { ...both, defaultLimit: 20 });
    assert.equal(page.limit, 20);
    assert.deepEqual(warnings, []);
  });

  test("without limit the cap still bounds the page, silently", () => {
    const { page, warnings } = run({}, { ...both, maxLimit: 50 });
    assert.equal(page.limit, 50);
    assert.deepEqual(warnings, []);
    assert.equal(run({}, { ...both, defaultLimit: 80, maxLimit: 50 }).page.limit, 50);
  });

  test("no limit at all gives null", () => assert.equal(run({}).page.limit, null));

  test("invalid limits, including 0", () => {
    for (const limit of [0, -1, 1.5, Number.NaN, "5" as unknown as number]) {
      const error = fails({ limit });
      assert.equal(error.code, "INVALID_INPUT");
      assert.equal(error.rule, "PAGINATION_LIMIT_MAX");
    }
  });

  test("D28: capabilities are checked before the LIMIT_REDUCED Warning, so a failed request reports none", () => {
    const caps = { offset: false, cursor: true, maxLimit: 10 };
    const warnings: Warning[] = [];
    assert.throws(() => normalizePagination({ offset: 1, limit: 500 }, caps, (w) => warnings.push(w)), (e: unknown) => e instanceof CrudError && e.code === "UNSUPPORTED" && e.rule === "PAGINATION_OFFSET");
    assert.equal(warnings.length, 0);
    assert.throws(() => normalizePagination({ page: 2, limit: 500 }, caps, (w) => warnings.push(w)), (e: unknown) => e instanceof CrudError && e.code === "UNSUPPORTED");
    assert.throws(() => normalizePagination({ cursor: "c", limit: 500 }, { offset: true, cursor: false, maxLimit: 10 }, (w) => warnings.push(w)), (e: unknown) => e instanceof CrudError && e.code === "UNSUPPORTED");
    assert.deepEqual(warnings, []);
  });

  test("D28: a page too large fails before the LIMIT_REDUCED Warning", () => {
    const warnings: Warning[] = [];
    assert.throws(() => normalizePagination({ page: Number.MAX_SAFE_INTEGER, limit: 500 }, { ...both, maxLimit: 10 }, (w) => warnings.push(w)), (e: unknown) => e instanceof CrudError && e.code === "INVALID_INPUT" && e.rule === "PAGINATION_PAGE");
    assert.deepEqual(warnings, []);
  });

  test("a reduced limit on a successful page still reports LIMIT_REDUCED", () => {
    const { page, warnings } = run({ page: 3, limit: 500 }, { ...both, maxLimit: 10 });
    assert.deepEqual(page, { kind: "offset", offset: 20, limit: 10 });
    assert.deepEqual(warnings.map((w) => w.code), ["LIMIT_REDUCED"]);
  });

  test("principle 5: without offset or cursor support a bare limit is the first page, offset 0 (D41)", () => {
    assert.deepEqual(run({ limit: 5 }, { offset: false, cursor: false }), { page: { kind: "offset", offset: 0, limit: 5 }, warnings: [] });
    assert.deepEqual(run({}, { offset: false, cursor: false }).page, { kind: "offset", offset: 0, limit: null });
  });

  test("isPaginationRequested", () => {
    assert.equal(isPaginationRequested({}), false);
    assert.equal(isPaginationRequested({ limit: 1 }), true);
    assert.equal(isPaginationRequested({ cursor: "c" }), true);
  });
});

describe("Server defaults (PAGINATION_LIMIT_MAX, D334)", () => {
  const items = Array.from({ length: 1500 }, (_, i) => ({ _id: `r${String(i).padStart(4, "0")}`, n: i }));
  const serve = (limits?: CrudServerOptions["limits"], memory?: MemoryOptions) => {
    const provider = createMemoryProvider(memory);
    provider.testing.seed("items", items);
    return createCrudServer({ provider, ...(limits === undefined ? {} : { limits }) });
  };
  const list = async (server: ReturnType<typeof serve>, params?: Record<string, unknown>) => {
    const result = await server.execute({ operation: "list", collection: "items", ...(params === undefined ? {} : { params }) });
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    return { count: (result.resources as unknown[]).length, warnings: result.meta.warnings.map((w) => w.code), matched: result.meta.matchedCount };
  };

  test("without options: a list without limit returns 100, a limit above 1000 is reduced, page uses the default", async () => {
    assert.equal(DEFAULT_LIMIT, 100);
    assert.equal(DEFAULT_MAX_LIMIT, 1000);
    const server = serve();
    assert.deepEqual(await list(server), { count: 100, warnings: [], matched: 1500 });
    assert.deepEqual(await list(server, { limit: 5000 }), { count: 1000, warnings: ["LIMIT_REDUCED"], matched: 1500 });
    assert.deepEqual(await list(server, { limit: 1000 }), { count: 1000, warnings: [], matched: 1500 });
    assert.deepEqual(await list(server, { page: 15 }), { count: 100, warnings: [], matched: 1500 });
  });

  test("the provider's own default comes before DEFAULT_LIMIT, and its cap still bounds the Server's", async () => {
    assert.equal((await list(serve(undefined, { defaultLimit: 7 }))).count, 7);
    assert.equal((await list(serve(undefined, { maxLimit: 50 }))).count, 50);
    assert.equal((await list(serve({ defaultLimit: 9 }, { defaultLimit: 7 }))).count, 9);
  });

  test("null sets none: the provider's limits alone, else every match", async () => {
    const open = serve({ maxLimit: null, defaultLimit: null });
    assert.deepEqual(await list(open), { count: 1500, warnings: [], matched: 1500 });
    assert.deepEqual(await list(open, { limit: 1200 }), { count: 1200, warnings: [], matched: 1500 });
    assert.equal((await list(serve({ defaultLimit: null }, { defaultLimit: 7 }))).count, 7);
    assert.equal((await list(serve({ maxLimit: 2000, defaultLimit: null }))).count, 1500);
  });
});
