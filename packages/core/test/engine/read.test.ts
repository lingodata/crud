// `get` and `list` (Base 4.1, 4.2; design 6.5, 6.7).
import { assert, harness } from "../../../../test-support/harness.ts";
import type { Extension } from "../../src/extensions.ts";
import { codes, failed, ids, items, ok, okList, setup, sql } from "./helpers.ts";

const { describe, test } = harness(import.meta.url);

describe("get", () => {
  const seed = { items: [{ _id: "a", n: 1, secret: "s", address: { city: "SP", zip: "1" } }] };
  test("RES_RESOURCES_FOUND: the Resource itself, not a list", async () => {
    const { exec } = setup({ seed });
    assert.deepEqual(ok(await exec({ operation: "get", collection: "items", id: "a" })).resources, seed.items[0]);
  });
  test("RES_MATCHING_REQUIRED: NOT_FOUND with target resource", async () => {
    const { exec } = setup({ seed });
    const r = failed(await exec({ operation: "get", collection: "items", id: "zz" }), "NOT_FOUND", "RES_MATCHING_REQUIRED");
    assert.equal(r.error.target, "resource");
  });
  test("PARAM_PROJECTION, PROJECTION_ID: projection applied, with the Resource ID unless omitted", async () => {
    const { exec } = setup({ seed });
    assert.deepEqual(ok(await exec({ operation: "get", collection: "items", id: "a", params: { fields: "n,address.city" } })).resources, {
      _id: "a",
      n: 1,
      address: { city: "SP" },
    });
    assert.deepEqual(ok(await exec({ operation: "get", collection: "items", id: "a", params: { fields: ["n", "-_id"] } })).resources, { n: 1 });
    assert.deepEqual(ok(await exec({ operation: "get", collection: "items", id: "a", params: { fields: "-secret,-address" } })).resources, { _id: "a", n: 1 });
  });
  test("design 6.5: the projection is applied again even when the provider pushes it down", async () => {
    const { exec } = setup({ seed, memory: { projection: true } });
    assert.deepEqual(ok(await exec({ operation: "get", collection: "items", id: "a", params: { fields: "n" } })).resources, { _id: "a", n: 1 });
  });
  test("returned Resources are copies: changing them changes nothing stored", async () => {
    const { exec, snapshot } = setup({ seed });
    const r = ok(await exec({ operation: "get", collection: "items", id: "a" })).resources as Record<string, unknown>;
    (r.address as Record<string, unknown>).city = "RJ";
    assert.equal((snapshot()[0]?.address as Record<string, unknown>).city, "SP");
  });
  test("design 7: afterRead runs before projection; its Warnings reach the result", async () => {
    const ext: Extension = {
      name: "x",
      spec: "x",
      versions: ["0.3.0"],
      warningCodes: ["X_READ"],
      afterRead: ({ resources }, ctx) => {
        ctx.warn({ code: "X_READ", message: "read" });
        return resources.map((r) => ({ ...r, extra: true }));
      },
    };
    const { exec } = setup({ seed, server: { extensions: [ext] } });
    const r = ok(await exec({ operation: "get", collection: "items", id: "a", params: { fields: "n,extra" } }));
    assert.deepEqual(r.resources, { _id: "a", n: 1, extra: true });
    assert.deepEqual(codes(r.meta.warnings), ["X_READ"]);
    failed(await exec({ operation: "get", collection: "items", id: "a", meta: { strict: { strict: true } } }), "STRICT_WARNINGS");
  });
  test("WARN_MEMBER_NAMES (D114): Warnings of the adapter, an extension and the provider keep only valid member names", async () => {
    const members = { docUrl: "u1", Doc: "u2", "1x": "u3", doc_url: "u4", "retry-after": "30" };
    const ext: Extension = {
      name: "x",
      spec: "x",
      versions: ["0.3.0"],
      warningCodes: ["X_READ"],
      afterRead: ({ resources }, ctx) => {
        ctx.warn({ code: "X_READ", message: "read", ...members });
        return resources;
      },
    };
    const { provider } = setup({ seed });
    const io = { ...provider, prepare: ((request, ctx) => {
      ctx.warn({ code: "acme.PROVIDER", message: "from the provider", ...members });
      return provider.prepare(request, ctx);
    }) as typeof provider.prepare };
    const { exec } = setup({ seed, server: { provider: io, extensions: [ext] } });
    const adapter = { code: "acme.ADAPTER", message: "from the adapter", ...members };
    const valid = { doc_url: "u4", "retry-after": "30" };
    const r = ok(await exec({ operation: "get", collection: "items", id: "a", warnings: [adapter] }));
    assert.deepEqual(r.meta.warnings, [
      { code: "acme.ADAPTER", message: "from the adapter", ...valid },
      { code: "acme.PROVIDER", message: "from the provider", ...valid },
      { code: "X_READ", message: "read", ...valid },
    ]);
    // The failing Warnings of STRICT_WARNINGS are the collected ones too.
    const s = failed(await exec({ operation: "get", collection: "items", id: "a", warnings: [adapter], meta: { strict: { strict: true } } }), "STRICT_WARNINGS");
    assert.deepEqual(s.error.data.warnings, [{ code: "acme.ADAPTER", message: "from the adapter", ...valid }]);
  });
  test("REPR_NO_CONVERSION: values are returned as stored, host values untouched", async () => {
    const when = new Date(Date.UTC(2025, 0, 1));
    const { exec } = setup({ seed: { items: [{ _id: "d", when, big: 12n, tags: new Set(["a"]) }] } });
    const r = ok(await exec({ operation: "get", collection: "items", id: "d" })).resources as Record<string, unknown>;
    assert.ok(r.when instanceof Date && r.when.getTime() === when.getTime());
    assert.equal(r.big, 12n);
    assert.ok(r.tags instanceof Set);
  });
  test("no returnApplied and no modifiedCount on reads", async () => {
    const { exec } = setup({ seed });
    const r = ok(await exec({ operation: "get", collection: "items", id: "a" }));
    assert.equal(r.meta.returnApplied, undefined);
    assert.equal(r.meta.modifiedCount, undefined);
  });
});

describe("list", () => {
  const seed = { items: items(5, (i) => ({ tag: i % 2 === 0 ? "even" : "odd", score: i === 3 ? null : 10 - i })) };
  test("RES_RESOURCES_FOUND, SORTING_DEFAULT: every Resource, sorted by Resource ID", async () => {
    const { exec } = setup({ seed: { items: [{ _id: "c" }, { _id: "a" }, { _id: "b" }] } });
    assert.deepEqual(ids(okList(await exec({ operation: "list", collection: "items" })).resources), ["a", "b", "c"]);
  });
  test("RES_NO_RESULTS: an empty result is not a failure", async () => {
    const { exec } = setup({ seed });
    const r = okList(await exec({ operation: "list", collection: "items", query: sql("tag = 'none'") }));
    assert.deepEqual(r.resources, []);
    assert.equal(r.meta.matchedCount, 0);
  });
  test("SORTING_FIELD_LIST, SORTING_NULLS: sort keys in order, nulls lowest, Resource ID last", async () => {
    const { exec } = setup({ seed });
    assert.deepEqual(ids(okList(await exec({ operation: "list", collection: "items", params: { sort: "score" } })).resources), ["r3", "r5", "r4", "r2", "r1"]);
    assert.deepEqual(ids(okList(await exec({ operation: "list", collection: "items", params: { sort: "-score" } })).resources), ["r1", "r2", "r4", "r5", "r3"]);
    assert.deepEqual(ids(okList(await exec({ operation: "list", collection: "items", params: { sort: ["tag", "-_id"] } })).resources), ["r4", "r2", "r5", "r3", "r1"]);
  });
  test("PAGINATION_PAGE, PAGINATION_OFFSET: pages and offsets", async () => {
    const { exec } = setup({ seed });
    assert.deepEqual(ids(okList(await exec({ operation: "list", collection: "items", params: { page: 2, limit: 2 } })).resources), ["r3", "r4"]);
    assert.deepEqual(ids(okList(await exec({ operation: "list", collection: "items", params: { offset: 3, limit: 5 } })).resources), ["r4", "r5"]);
  });
  test("META_MATCHED_COUNT: total matched regardless of pagination; hasNext from the count", async () => {
    const { exec } = setup({ seed });
    const r = okList(await exec({ operation: "list", collection: "items", query: sql("tag = 'odd'"), params: { limit: 2 } }));
    assert.deepEqual(ids(r.resources), ["r1", "r3"]);
    assert.equal(r.meta.matchedCount, 3);
    assert.equal(r.meta.hasNext, true);
    const last = okList(await exec({ operation: "list", collection: "items", query: sql("tag = 'odd'"), params: { offset: 2, limit: 2 } }));
    assert.equal(last.meta.hasNext, false);
  });
  test("design 6.5: without a count, one more Resource tells whether a next page exists", async () => {
    const { exec } = setup({ seed, memory: { count: false } });
    const r = okList(await exec({ operation: "list", collection: "items", params: { limit: 2 } }));
    assert.deepEqual(ids(r.resources), ["r1", "r2"]);
    assert.equal(r.meta.matchedCount, undefined);
    assert.equal(r.meta.hasNext, true);
    const end = okList(await exec({ operation: "list", collection: "items", params: { offset: 3, limit: 2 } }));
    assert.deepEqual(ids(end.resources), ["r4", "r5"]);
    assert.equal(end.meta.hasNext, false);
  });
  test("meta.limit: the page size the list used (requested, reduced, default, or null without any; D97)", async () => {
    const { exec } = setup({ seed, server: { limits: { maxLimit: 3, defaultLimit: 2 } } });
    assert.equal(okList(await exec({ operation: "list", collection: "items", params: { limit: 1 } })).meta.limit, 1);
    assert.equal(okList(await exec({ operation: "list", collection: "items", params: { limit: 50, offset: 1 } })).meta.limit, 3);
    assert.equal(okList(await exec({ operation: "list", collection: "items" })).meta.limit, 2);
    const cursor = setup({ seed, memory: { offset: false } });
    assert.equal(okList(await cursor.exec({ operation: "list", collection: "items", params: { limit: 2 } })).meta.limit, 2);
    assert.equal(okList(await setup({ seed }).exec({ operation: "list", collection: "items" })).meta.limit, 100); // DEFAULT_LIMIT (D334)
    const unbounded = setup({ seed, server: { limits: { maxLimit: null, defaultLimit: null } } });
    assert.equal(okList(await unbounded.exec({ operation: "list", collection: "items" })).meta.limit, null);
    assert.equal(ok(await unbounded.exec({ operation: "get", collection: "items", id: "r1" })).meta.limit, undefined);
  });
  test("D64: without a count and at the provider's maximum page size, a second read probes the next page", async () => {
    const { exec } = setup({ seed, memory: { count: false, maxLimit: 2 } });
    const r = okList(await exec({ operation: "list", collection: "items", params: { limit: 2 } }));
    assert.deepEqual(ids(r.resources), ["r1", "r2"]);
    assert.equal(r.meta.hasNext, true);
    assert.equal(okList(await exec({ operation: "list", collection: "items", params: { offset: 4, limit: 2 } })).meta.hasNext, false);
  });
  test("PAGINATION_CURSOR: the provider's opaque cursor, then null at the end", async () => {
    const { exec } = setup({ seed, memory: { offset: false } });
    const first = okList(await exec({ operation: "list", collection: "items", params: { limit: 2 } }));
    assert.deepEqual(ids(first.resources), ["r1", "r2"]);
    assert.equal(typeof first.meta.nextCursor, "string");
    assert.equal(first.meta.hasNext, true);
    const pages = [first.resources];
    let cursor = first.meta.nextCursor as string | null;
    while (cursor !== null) {
      const next = okList(await exec({ operation: "list", collection: "items", params: { cursor, limit: 2 } }));
      pages.push(next.resources);
      cursor = next.meta.nextCursor ?? null;
    }
    assert.deepEqual(pages.map(ids), [["r1", "r2"], ["r3", "r4"], ["r5"]]);
  });
  test("PAGINATION_CURSOR: offset pages carry no nextCursor", async () => {
    const { exec } = setup({ seed });
    assert.equal(okList(await exec({ operation: "list", collection: "items", params: { limit: 4 } })).meta.nextCursor, undefined);
  });
  test("PROJECTION_EXCLUDE: projection on every Resource", async () => {
    const { exec } = setup({ seed });
    const r = okList(await exec({ operation: "list", collection: "items", params: { fields: "-tag,-score,-n", limit: 2 } }));
    assert.deepEqual(r.resources, [{ _id: "r1" }, { _id: "r2" }]);
  });
  describe("SORTING_ARRAY_PATH: sorting by a path through an array", () => {
    const orders = {
      items: [
        { _id: "a", items: [{ price: 5 }, { price: 9 }], tags: ["x", "b"] },
        { _id: "b", items: { price: 7 }, tags: ["a"] },
        { _id: "c", items: [{ price: 1 }], tags: [] },
        { _id: "d", items: [], tags: ["x", "a"] },
      ],
    };
    const sorted = async (sort: string | string[], memory = {}) => {
      const { exec } = setup({ seed: orders, memory });
      return okList(await exec({ operation: "list", collection: "items", params: { sort } }));
    };
    test("an index selects the element; out of range or not an array is missing", async () => {
      const up = await sorted("items[0].price");
      assert.deepEqual(ids(up.resources), ["b", "d", "c", "a"]);
      assert.deepEqual(up.meta.warnings, []);
      assert.deepEqual(ids((await sorted(["-items[0].price"])).resources), ["a", "c", "b", "d"]);
      assert.deepEqual(ids((await sorted("items[1].price,_id")).resources), ["b", "c", "d", "a"]);
    });
    test("a path that crosses an array is missing, with one SORT_ARRAY_PATH for the whole list", async () => {
      const r = await sorted("items.price");
      assert.deepEqual(ids(r.resources), ["a", "c", "d", "b"]); // b (7) is the only value; the others tie on missing
      assert.deepEqual(r.meta.warnings.map((w) => ({ code: w.code, field: w.field })), [{ code: "SORT_ARRAY_PATH", field: "items.price" }]);
      const down = await sorted("-items.price,-items.price");
      assert.deepEqual(ids(down.resources), ["b", "a", "c", "d"]);
      assert.deepEqual(codes(down.meta.warnings), ["SORT_ARRAY_PATH:items.price"]);
    });
    test("two crossing paths give two Warnings, in key order; the page does not matter", async () => {
      const r = await sorted("tags.x,items.price", { count: false, maxLimit: 1 });
      assert.deepEqual(ids(r.resources), ["a"]);
      // D64: the second read that probes the next page reports them again; the operation keeps one of each (D112).
      assert.deepEqual(codes(r.meta.warnings), ["SORT_ARRAY_PATH:tags.x", "SORT_ARRAY_PATH:items.price"]);
      const page = setup({ seed: orders });
      const last = okList(await page.exec({ operation: "list", collection: "items", params: { sort: "items.price", offset: 3, limit: 1 } }));
      assert.deepEqual(ids(last.resources), ["b"]); // the only Resource of the page does not cross; the matched ones do
      assert.deepEqual(codes(last.meta.warnings), ["SORT_ARRAY_PATH:items.price"]);
    });
    test("no Warning when no matched Resource crosses the array", async () => {
      const { exec } = setup({ seed: orders });
      const r = okList(await exec({ operation: "list", collection: "items", query: sql("_id = 'b'"), params: { sort: "items.price" } }));
      assert.deepEqual(r.meta.warnings, []);
    });
    test("a path that ends at an array sorts by the whole array, without Warning", async () => {
      const r = await sorted("tags");
      assert.deepEqual(ids(r.resources), ["c", "b", "d", "a"]);
      assert.deepEqual(r.meta.warnings, []);
    });
    test("the strict preference fails on SORT_ARRAY_PATH unless allowed", async () => {
      const { exec } = setup({ seed: orders });
      const request = { operation: "list" as const, collection: "items", params: { sort: "items.price" } };
      failed(await exec({ ...request, meta: { strict: { strict: true } } }), "STRICT_WARNINGS");
      okList(await exec({ ...request, meta: { strict: { strict: true, allow: ["SORT_ARRAY_PATH"] } } }));
    });
  });
  test("composite keys: default sorting by every key Field (ID_COMP_KEY_FIELDS)", async () => {
    const s = setup({ seed: {} });
    s.provider.testing.seed(
      "cities",
      [
        { country: "BR", city: "SP" },
        { country: "AR", city: "BA" },
        { country: "BR", city: "RJ" },
      ],
      { key: { kind: "composite", paths: [["country"], ["city"]] } },
    );
    const r = okList(await s.exec({ operation: "list", collection: "cities" }));
    assert.deepEqual(r.resources.map((x) => `${x.country}-${x.city}`), ["AR-BA", "BR-RJ", "BR-SP"]);
  });
});
