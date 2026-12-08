// D155: the "extra list operation" hook point (`Extension.operations`, `listByView`), the combination of a plan with the
// Client's Search Query, Sorting and Projection, native view queries (`find` with `view`) and `ExtensionEnv.extension`.
import { assert, harness } from "../../../test-support/harness.ts";
import { createMemoryProvider } from "../../memory/src/index.ts";
import type { AfterReadInput, Extension, ExtensionEnv, HookCtx, ListOperationInput, ListPlan } from "../src/extensions.ts";
import { parseFieldList } from "../src/field-list.ts";
import { normalizeProjection } from "../src/projection.ts";
import { viewQueryFormats, type PrimitiveRequest, type Provider, type ProviderCapabilities } from "../src/provider.ts";
import { parseSearchQuery } from "../src/query.ts";
import { createCrudServer } from "../src/server.ts";
import type { OperationRequest } from "../src/operation.ts";
import { ID_KEY, type Resource, type SortPath } from "../src/types.ts";
import type { FieldListItem } from "../src/field-list.ts";
import { codes, failed, ids, NOW, okList, setup, sql, UQ_JSON, UQ_SQL } from "./engine/helpers.ts";

const { describe, test } = harness(import.meta.url);

// Ties at total 150: `o1` (Davi) and `o4` (Ana), so the Client's sort by name changes the order the Resource ID gives.
const ORDERS: Resource[] = [
  { _id: "o1", name: "Davi", status: "paid", total: 150 },
  { _id: "o2", name: "Bia", status: "paid", total: 50 },
  { _id: "o3", name: "Caio", status: "open", total: 200 },
  { _id: "o4", name: "Ana", status: "paid", total: 150 },
  { _id: "o5", name: "Edu", status: "paid", total: 120 },
];

const filter = (text: string) => parseSearchQuery({ format: UQ_SQL, text });
const sortItems = (text: string): FieldListItem<SortPath>[] => parseFieldList(text, { target: "sort", indexes: true });
const fields = (text: string) => normalizeProjection(parseFieldList(text), ID_KEY);
const plan = (extra: Partial<ListPlan> = {}): ListPlan => ({ filter: null, sort: [], projection: null, ...extra });

interface Seen {
  inputs: ListOperationInput[];
  ctx: HookCtx[];
  env?: ExtensionEnv;
}

/** A fake Views extension: claims `*\/@views`, declares `listByView` and resolves every View to `fixed`. */
function views(fixed: ListPlan, extra: Partial<Extension> = {}): { extension: Extension; seen: Seen } {
  const seen: Seen = { inputs: [], ctx: [] };
  const extension: Extension = {
    name: "views",
    spec: "views",
    versions: ["0.1.0"],
    reservedCollections: ["*/@views"],
    parameters: [{ name: "vp", operations: ["listByView"] }],
    operations: [
      {
        name: "listByView",
        resolve: async (input, ctx) => {
          seen.inputs.push(input);
          seen.ctx.push(ctx);
          return fixed;
        },
      },
    ],
    attach: (env) => {
      seen.env = env;
    },
    ...extra,
  };
  return { extension, seen };
}

const byView = (extra: Partial<OperationRequest> = {}): OperationRequest => ({ operation: "listByView", collection: "orders", view: "v", ...extra });

describe("listByView combination over the memory provider (D155)", () => {
  test("VIEW_COMBO_QUERY: the plan filter and the Client's Search Query are and-ed", async () => {
    const { extension } = views(plan({ filter: filter("status = 'paid'") }));
    const s = setup({ seed: { orders: ORDERS }, server: { extensions: [extension] } });
    const r = okList(await s.exec(byView({ query: sql("total >= 100") })));
    assert.deepEqual(ids(r.resources), ["o1", "o4", "o5"]);
    assert.deepEqual(r.meta.warnings, []);
  });

  test("the plan filter alone, and the Client's Search Query alone", async () => {
    const paid = setup({ seed: { orders: ORDERS }, server: { extensions: [views(plan({ filter: filter("status = 'paid'") })).extension] } });
    assert.deepEqual(ids(okList(await paid.exec(byView())).resources), ["o1", "o2", "o4", "o5"]);
    const all = setup({ seed: { orders: ORDERS }, server: { extensions: [views(plan()).extension] } });
    assert.deepEqual(ids(okList(await all.exec(byView({ query: sql("total >= 150") }))).resources), ["o1", "o3", "o4"]);
  });

  test("VIEW_COMBO_SORT: the Client's sort orders the ties of the View's sort", async () => {
    const { extension } = views(plan({ sort: sortItems("-total") }));
    const s = setup({ seed: { orders: ORDERS }, server: { extensions: [extension] } });
    assert.deepEqual(ids(okList(await s.exec(byView())).resources), ["o3", "o1", "o4", "o5", "o2"]);
    assert.deepEqual(ids(okList(await s.exec(byView({ params: { sort: "name" } }))).resources), ["o3", "o4", "o1", "o5", "o2"]);
  });

  test("VIEW_COMBO_FIELDS: the Client's Projection only narrows the View's fields", async () => {
    const { extension } = views(plan({ projection: fields("_id,total,name") }));
    const s = setup({ seed: { orders: ORDERS }, server: { extensions: [extension] } });
    const r = okList(await s.exec(byView({ params: { fields: "name,status" } })));
    assert.deepEqual(r.resources[0], { _id: "o1", name: "Davi" });
    assert.ok(r.resources.every((resource) => Object.keys(resource).sort().join() === "_id,name"));
    const viewOnly = okList(await s.exec(byView()));
    assert.deepEqual(viewOnly.resources[0], { _id: "o1", name: "Davi", total: 150 });
  });

  test("S85: a Client filter or sort path the View's fields hide is UNSUPPORTED, rule VIEW_COMBO_UNSUPPORTED, before reading", async () => {
    const reads: string[] = [];
    const include = views(plan({ projection: fields("name,customer.name,items") })).extension;
    const s = setup({ seed: { orders: ORDERS }, server: { extensions: [include] } });
    for (const query of ["total >= 100", "status = 'paid' OR name = 'Ana'", "NOT (total = 1)", "customer = 'x'", "customer.age = 3"]) {
      failed(await s.exec(byView({ query: sql(query) })), "UNSUPPORTED", "VIEW_COMBO_UNSUPPORTED");
    }
    failed(await s.exec(byView({ params: { sort: "-total" } })), "UNSUPPORTED", "VIEW_COMBO_UNSUPPORTED");
    failed(await s.exec(byView({ params: { sort: "customer" } })), "UNSUPPORTED", "VIEW_COMBO_UNSUPPORTED");
    // Kept paths: listed, below a listed path (also through an index), and the Resource ID.
    okList(await s.exec(byView({ query: sql("name = 'Ana' AND customer.name = 'x' AND items[0].sku = 'a' AND _id = 'o4'"), params: { sort: "items[0].qty,-name,customer.name,_id" } })));
    const exclude = views(plan({ projection: fields("-total,-customer.secret") })).extension;
    const e = setup({ seed: { orders: ORDERS }, server: { extensions: [exclude] } });
    for (const query of ["total = 150", "customer.secret = 1", "customer.secret.a = 1", "customer = 'x'"]) {
      failed(await e.exec(byView({ query: sql(query) })), "UNSUPPORTED", "VIEW_COMBO_UNSUPPORTED");
    }
    failed(await e.exec(byView({ params: { sort: "customer" } })), "UNSUPPORTED", "VIEW_COMBO_UNSUPPORTED");
    assert.deepEqual(ids(okList(await e.exec(byView({ query: sql("status = 'paid' AND customer.name = 'x' OR name = 'Ana'"), params: { sort: "name" } }))).resources), ["o4"]);
    const reading = setup({ seed: { orders: ORDERS }, server: { extensions: [include, { name: "spy", spec: "spy", versions: ["0.1.0"], afterRead: async (input: AfterReadInput) => { reads.push(input.operation); return input.resources; } } as Extension] } });
    failed(await reading.exec(byView({ query: sql("total >= 100") })), "UNSUPPORTED", "VIEW_COMBO_UNSUPPORTED");
    assert.deepEqual(reads, []);
  });

  test("S85: the View's own filter and sort may use the Fields its fields hide", async () => {
    const { extension } = views(plan({ filter: filter("total >= 150"), sort: sortItems("-total"), projection: fields("name") }));
    const s = setup({ seed: { orders: ORDERS }, server: { extensions: [extension] } });
    assert.deepEqual(okList(await s.exec(byView({ params: { sort: "name" } }))).resources, [{ _id: "o3", name: "Caio" }, { _id: "o4", name: "Ana" }, { _id: "o1", name: "Davi" }]);
  });

  test("afterRead receives the intersected Projection and the operation name", async () => {
    const reads: AfterReadInput[] = [];
    const { extension } = views(plan({ projection: fields("_id,total,name") }), { afterRead: (input) => (reads.push(input), input.resources) });
    const s = setup({ seed: { orders: ORDERS }, server: { extensions: [extension] } });
    okList(await s.exec(byView({ params: { fields: "name,status" } })));
    assert.equal(reads[0]?.operation, "listByView");
    assert.deepEqual(reads[0]?.projection, { include: [["_id"], ["name"]], exclude: [] });
  });

  test("pagination, Matched Count and hasNext count the combined items", async () => {
    const { extension } = views(plan({ filter: filter("status = 'paid'"), sort: sortItems("-total") }));
    const s = setup({ seed: { orders: ORDERS }, server: { extensions: [extension] } });
    const first = okList(await s.exec(byView({ params: { limit: 2 } })));
    assert.deepEqual(ids(first.resources), ["o1", "o4"]);
    assert.equal(first.meta.matchedCount, 4);
    assert.equal(first.meta.hasNext, true);
    const second = okList(await s.exec(byView({ params: { limit: 2, page: 2 } })));
    assert.deepEqual(ids(second.resources), ["o5", "o2"]);
    assert.equal(second.meta.matchedCount, 4);
    assert.equal(second.meta.hasNext, false);
    assert.equal(second.meta.limit, 2);
  });

  test("resolve receives the operation, the Collection, the request, its own Parameters and the capabilities", async () => {
    const { extension, seen } = views(plan());
    const s = setup({ seed: { orders: ORDERS }, server: { extensions: [extension] } });
    okList(await s.exec(byView({ viewParams: { year: 2026 }, params: { vp: 1 }, meta: { principal: "ana" } })));
    const input = seen.inputs[0] as ListOperationInput;
    assert.equal(input.operation, "listByView");
    assert.equal(input.collection, "orders");
    assert.equal(input.info.slug, "orders");
    assert.equal(input.request.view, "v");
    assert.deepEqual(input.request.viewParams, { year: 2026 });
    assert.deepEqual(input.params, { vp: 1 });
    assert.equal(input.caps, s.provider.capabilities());
    assert.equal(seen.ctx[0]?.principal, "ana");
  });

  test("the plan filter is checked against the provider's operators (OPS_UNSUPPORTED_FAIL)", async () => {
    const { extension } = views(plan({ filter: filter("total >= 100") }));
    const s = setup({ memory: { operators: ["eq"] }, seed: { orders: ORDERS }, server: { extensions: [extension] } });
    failed(await s.exec(byView()), "UNSUPPORTED");
  });

  test("a View sort on a provider that cannot sort is UNSUPPORTED, rule VIEW_SORT_FIELDS", async () => {
    const { extension } = views(plan({ sort: sortItems("total") }));
    const s = setup({ memory: { sortFields: false }, seed: { orders: ORDERS }, server: { extensions: [extension] } });
    failed(await s.exec(byView()), "UNSUPPORTED", "VIEW_SORT_FIELDS");
  });
});

describe("listByView pipeline (D155)", () => {
  test("step 5: listByView without an extension declaring it is UNSUPPORTED", async () => {
    const s = setup({ seed: { orders: ORDERS } });
    failed(await s.exec(byView()), "UNSUPPORTED");
  });

  test("step 4: a claimed name or a non-Slug is NOT_FOUND, target collection (VIEW_COLLECTION, S79)", async () => {
    const { extension, seen } = views(plan(), { reservedProvider: () => createMemoryProvider() });
    const s = setup({ seed: { orders: ORDERS }, server: { extensions: [extension] } });
    for (const collection of ["orders/@views", "@x"]) {
      const r = failed(await s.exec(byView({ collection })), "NOT_FOUND", "VIEW_COLLECTION");
      assert.equal(r.error.target, "collection");
    }
    const missing = failed(await s.exec(byView({ collection: "nothing" })), "NOT_FOUND", "COLLECTION_NOT_FOUND");
    assert.equal(missing.error.target, "collection");
    assert.equal(seen.inputs.length, 0);
  });

  test("step 6: the Parameters of list are recognized, an extension Parameter declared for list too (S81)", async () => {
    const reads: AfterReadInput[] = [];
    const other: Extension = {
      name: "other",
      spec: "other",
      versions: ["0.1.0"],
      parameters: [{ name: "expand", operations: ["get", "list"] }],
      afterRead: (input) => (reads.push(input), input.resources),
    };
    const { extension, seen } = views(plan());
    const s = setup({ seed: { orders: ORDERS }, server: { extensions: [extension, other] } });
    const r = okList(await s.exec(byView({ params: { expand: "x", vp: 2, fields: "name", sort: "name", limit: 1, expectMatch: 1 } })));
    assert.deepEqual(codes(r.meta.warnings), ["PARAM_IGNORED:expectMatch"]);
    assert.deepEqual(reads[0]?.params, { expand: "x" });
    assert.deepEqual(seen.inputs[0]?.params, { vp: 2 });
    assert.deepEqual(r.resources, [{ _id: "o4", name: "Ana" }]);
  });

  test("step 7: resolve receives only the Parameters step 6 recognized and checked (D116, D138)", async () => {
    let checked = 0;
    const { extension, seen } = views(plan(), {
      parameters: [
        { name: "vp", operations: ["listByView"] },
        { name: "off", operations: ["listByView"], appliesTo: () => false, check: () => void checked++ },
        { name: "wp", operations: ["create"] },
      ],
    });
    const s = setup({ seed: { orders: ORDERS }, server: { extensions: [extension] } });
    const r = okList(await s.exec(byView({ params: { vp: 1, off: "raw", wp: 1 } })));
    assert.deepEqual(codes(r.meta.warnings), ["PARAM_IGNORED:off", "PARAM_IGNORED:wp"]);
    assert.equal(checked, 0);
    assert.deepEqual(seen.inputs[0]?.params, { vp: 1 });
  });

  test("ExtensionEnv.extension returns the enabled instance with that name", () => {
    const other: Extension = { name: "other", spec: "other", versions: ["0.1.0"] };
    const { extension, seen } = views(plan());
    setup({ seed: { orders: ORDERS }, server: { extensions: [extension, other] } });
    assert.equal(seen.env?.extension("other"), other);
    assert.equal(seen.env?.extension("views"), extension);
    assert.equal(seen.env?.extension("nope"), undefined);
  });

  test("construction fails on a Base operation name and on one name declared twice", () => {
    const base = views(plan()).extension;
    assert.throws(() => setup({ server: { extensions: [{ ...base, operations: [{ name: "list", resolve: async () => plan() }] }] } }), /Base operation list/);
    const twice: Extension = { name: "twice", spec: "twice", versions: ["0.1.0"], operations: base.operations };
    assert.throws(() => setup({ server: { extensions: [base, twice] } }), /both declare the operation listByView/);
    // OperationName has one extra member: another name (reachable only through a cast) fails here, not as INTERNAL at run.
    const other = { ...base, operations: [{ name: "search", resolve: async () => plan() }] } as unknown as Extension;
    assert.throws(() => setup({ server: { extensions: [other] } }), /declares the operation search; the only extra list operation is listByView/);
  });
});

/** A provider stub with one native format that records every `find` request and returns `rows`. */
function nativeStub(options: { combination?: ProviderCapabilities["nativeCombination"]; rows?: Resource[]; viewOnly?: boolean } = {}): { provider: Provider; finds: PrimitiveRequest[] } {
  const finds: PrimitiveRequest[] = [];
  const caps: ProviderCapabilities = {
    operators: createMemoryProvider().capabilities().operators,
    // viewOnly: the format serves Views only (`viewFormats`), not Search Queries.
    ...(options.viewOnly === true ? { queryFormats: [], viewFormats: ["application/x-native"] } : { queryFormats: ["application/x-native"] }),
    pagination: { offset: true, cursor: false },
    sort: { fields: true, nullsLowest: true },
    projection: false,
    count: true,
    transactions: false,
    conditionalWrite: false,
    ids: { clientIds: true, generator: "core", kinds: ["string"] },
    nativeTypes: "all",
    implicitCollections: false,
    systemCollections: false,
    ...(options.combination !== undefined ? { nativeCombination: options.combination } : {}),
  };
  const rows = options.rows ?? [{ month: 1, total: 10 }, { month: 2, total: 20 }];
  const provider: Provider = {
    name: "stub",
    capabilities: () => caps,
    collection: async (slug) => (slug === "orders" ? { slug, key: ID_KEY } : null),
    prepare: (request) => {
      if (request.kind === "find") finds.push(request);
      return { request };
    },
    execute: async () => ({ kind: "find", resources: rows.map((row) => ({ ...row })), matchedCount: rows.length }),
  };
  return { provider, finds };
}

const NATIVE = { format: "application/x-native", query: { kind: "text", segments: ["SELECT month, sum(total) FROM orders WHERE y = ", { value: 2026 }] } } as const;

function nativeServer(fixed: ListPlan, options: Parameters<typeof nativeStub>[0] = {}) {
  const { provider, finds } = nativeStub(options);
  const server = createCrudServer({ provider, clock: () => NOW, extensions: [views(fixed).extension] });
  return { exec: (request: OperationRequest) => server.execute(request), finds, server };
}

describe("native view queries (D155)", () => {
  test("find gets `view`, no filter and `sort: []` when nobody sorts: the native order is kept", async () => {
    const s = nativeServer(plan({ native: NATIVE }));
    const r = okList(await s.exec(byView()));
    assert.deepEqual(r.resources, [{ month: 1, total: 10 }, { month: 2, total: 20 }]);
    assert.equal(r.meta.matchedCount, 2);
    const find = s.finds[0] as Extract<PrimitiveRequest, { kind: "find" }>;
    assert.deepEqual(find.view, NATIVE);
    assert.equal(find.filter, null);
    assert.equal(find.native, undefined);
    assert.deepEqual(find.sort, []);
  });

  test("the View's fields are applied by the core to the native rows, intersected with the Client's", async () => {
    const s = nativeServer(plan({ native: NATIVE, projection: fields("month,total,-_id") }));
    assert.deepEqual(okList(await s.exec(byView({ params: { fields: "month" } }))).resources, [{ month: 1 }, { month: 2 }]);
  });

  test("a Client filter without nativeCombination.filter is UNSUPPORTED, rule VIEW_COMBO_UNSUPPORTED", async () => {
    const s = nativeServer(plan({ native: NATIVE }), { combination: { filter: false, sort: true } });
    failed(await s.exec(byView({ query: sql("total >= 100") })), "UNSUPPORTED", "VIEW_COMBO_UNSUPPORTED");
    assert.equal(s.finds.length, 0);
    failed(await nativeServer(plan({ native: NATIVE })).exec(byView({ query: sql("total >= 100") })), "UNSUPPORTED", "VIEW_COMBO_UNSUPPORTED");
  });

  test("S85: with nativeCombination, a Client filter or sort path the View's fields hide is UNSUPPORTED before the find", async () => {
    const s = nativeServer(plan({ native: NATIVE, projection: fields("month,-_id") }), { combination: { filter: true, sort: true } });
    failed(await s.exec(byView({ query: sql("total >= 15") })), "UNSUPPORTED", "VIEW_COMBO_UNSUPPORTED");
    failed(await s.exec(byView({ params: { sort: "total" } })), "UNSUPPORTED", "VIEW_COMBO_UNSUPPORTED");
    failed(await s.exec(byView({ params: { sort: "_id" } })), "UNSUPPORTED", "VIEW_COMBO_UNSUPPORTED");
    assert.equal(s.finds.length, 0);
    okList(await s.exec(byView({ query: sql("month >= 2"), params: { sort: "-month" } })));
  });

  test("Client sort keys without nativeCombination.sort are UNSUPPORTED, rule VIEW_COMBO_UNSUPPORTED", async () => {
    const s = nativeServer(plan({ native: NATIVE, sort: sortItems("month") }));
    failed(await s.exec(byView({ params: { sort: "total" } })), "UNSUPPORTED", "VIEW_COMBO_UNSUPPORTED");
  });

  test("View sort keys without nativeCombination.sort are UNSUPPORTED, rule VIEW_SORT_FIELDS (S75)", async () => {
    const s = nativeServer(plan({ native: NATIVE, sort: sortItems("month") }));
    failed(await s.exec(byView()), "UNSUPPORTED", "VIEW_SORT_FIELDS");
    assert.equal(s.finds.length, 0);
  });

  test("with nativeCombination, the Client's filter goes in `filter` and the sort keys are the View's then the Client's", async () => {
    const s = nativeServer(plan({ native: NATIVE, sort: sortItems("-month") }), { combination: { filter: true, sort: true } });
    okList(await s.exec(byView({ query: sql("total >= 15"), params: { sort: "total" } })));
    const find = s.finds[0] as Extract<PrimitiveRequest, { kind: "find" }>;
    assert.deepEqual(find.view, NATIVE);
    assert.deepEqual(find.filter, filter("total >= 15"));
    assert.deepEqual(find.sort, [
      { path: ["month"], direction: "desc" },
      { path: ["total"], direction: "asc" },
      { path: ["_id"], direction: "asc" },
    ]);
  });

  test("a Client Search Query in a native format with a plan is UNSUPPORTED, rule VIEW_COMBO_UNSUPPORTED", async () => {
    const native = { format: "application/x-native", text: "anything" };
    failed(await nativeServer(plan({ native: NATIVE }), { combination: { filter: true, sort: true } }).exec(byView({ query: native })), "UNSUPPORTED", "VIEW_COMBO_UNSUPPORTED");
    failed(await nativeServer(plan()).exec(byView({ query: native })), "UNSUPPORTED", "VIEW_COMBO_UNSUPPORTED");
  });

  test("a plan in a native format the provider does not declare is NEGOTIATION, rule VIEW_QUERY_FORMAT", async () => {
    const s = nativeServer(plan({ native: { ...NATIVE, format: "application/sql" } }));
    failed(await s.exec(byView()), "NEGOTIATION", "VIEW_QUERY_FORMAT");
    assert.equal(s.finds.length, 0);
  });

  test("viewFormats: a View in a View-only format runs, a Search Query in it is refused and the Server does not list it", async () => {
    const s = nativeServer(plan({ native: NATIVE }), { viewOnly: true });
    assert.deepEqual(okList(await s.exec(byView())).resources, [{ month: 1, total: 10 }, { month: 2, total: 20 }]);
    assert.deepEqual((s.finds[0] as Extract<PrimitiveRequest, { kind: "find" }>).view, NATIVE);
    const query = { format: "application/x-native", text: "anything" };
    // As any undeclared Search Query format (META_RES_PREFERENCE), and `supported` does not list it.
    assert.deepEqual(failed(await s.exec({ operation: "list", collection: "orders", query }), "NEGOTIATION", "META_RES_PREFERENCE").error.data?.supported, [UQ_JSON, UQ_SQL]);
    assert.equal(s.finds.length, 1);
    assert.deepEqual(s.server.description.queryFormats, [UQ_JSON, UQ_SQL]); // Accept-Query (SEARCH_QUERY_FORMATS)
  });

  test("viewQueryFormats: queryFormats, then the viewFormats not among them", () => {
    assert.deepEqual(viewQueryFormats({ queryFormats: ["a/x"] }), ["a/x"]);
    assert.deepEqual(viewQueryFormats({ queryFormats: ["a/x"], viewFormats: ["b/y", "a/x"] }), ["a/x", "b/y"]);
    assert.deepEqual(viewQueryFormats({ queryFormats: [], viewFormats: ["b/y"] }), ["b/y"]);
  });
});
