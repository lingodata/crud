import { createCrudServer, type Extension, type HookCtx, type OperationRequest, type OperationResult, type Resource, type ResultMeta } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import { metadata } from "@crud-api/metadata";
import { createCodec, Rel } from "@ecson/core";
import { assert, harness } from "../../../test-support/harness.ts";
import { expand } from "../src/expand.ts";
import { parseExpand, relationships, type RelationshipsOptions } from "../src/index.ts";

const { describe, test } = harness(import.meta.url);

const codec = createCodec();
const rel = (value: unknown) => new Rel(value);
const ecson = (value: unknown) => JSON.parse(codec.stringify(value)) as unknown;

const USERS: Resource[] = [
  { _id: "u1", name: "Ana", company: rel({ collection: "companies", id: "c1" }) },
  { _id: "u2", name: "Bia", company: rel({ collection: "companies", id: "c2" }) },
];
const COMPANIES: Resource[] = [{ _id: "c1", name: "Acme", country: rel({ collection: "countries", id: "br" }) }];
const COUNTRIES: Resource[] = [{ _id: "br", name: "Brasil" }];

function setup(seed: Record<string, Resource[]>, options: RelationshipsOptions = {}, extra: { extensions?: Extension[]; authorize?: (r: OperationRequest) => boolean; transactions?: boolean } = {}) {
  const provider = createMemoryProvider({ transactions: extra.transactions ?? true });
  for (const [collection, resources] of Object.entries({ posts: [], users: USERS, companies: COMPANIES, countries: COUNTRIES, ...seed })) provider.testing.seed(collection, resources);
  const server = createCrudServer({ provider, extensions: extra.extensions ?? [relationships(options)], ...(extra.authorize ? { authorize: extra.authorize } : {}) });
  let reads = 0;
  const execute = provider.execute.bind(provider);
  provider.execute = (prepared, ctx) => {
    if ((prepared as { request?: { kind?: string } }).request?.kind === "findByIds") reads++;
    return execute(prepared, ctx);
  };
  return {
    exec: (request: OperationRequest) => server.execute(request),
    stored: (collection: string, id: string) => (provider.testing.snapshot(collection) ?? []).find((r) => r._id === id),
    reads: () => reads,
  };
}

function ok(result: OperationResult): { resources: Resource[] | Resource | null; meta: ResultMeta } {
  if (!result.ok) throw new assert.AssertionError({ message: `expected success, got ${result.error.code} (${result.error.rule}): ${result.error.message}` });
  return result;
}
function one(result: OperationResult): { resource: Resource; meta: ResultMeta } {
  const r = ok(result);
  return { resource: (Array.isArray(r.resources) ? r.resources[0] : r.resources) as Resource, meta: r.meta };
}
function failed(result: OperationResult, code: string, rule?: string) {
  if (result.ok) throw new assert.AssertionError({ message: `expected ${code}, got success` });
  assert.equal(result.error.code, code, result.error.message);
  if (rule !== undefined) assert.equal(result.error.rule, rule);
  return result;
}
const warnings = (meta: ResultMeta) => meta.warnings.map(({ message: _, ...rest }) => rest);
const merge = (doc: unknown) => ({ type: "merge-patch" as const, doc });

describe("the extension (D130)", () => {
  test("declares the specification, its Warning codes and the expand Parameter on get and list", () => {
    const extension = relationships();
    assert.equal(extension.name, "relationships");
    assert.deepEqual(extension.versions, ["0.3.0"]);
    assert.deepEqual(extension.warningCodes, ["REFERENCE_NOT_FOUND", "EXPAND_IGNORED", "EXPAND_DEPTH_LIMITED"]);
    assert.deepEqual(extension.parameters?.map((p) => [p.name, p.operations]), [["expand", ["get", "list"]]]);
  });
  test("options are checked", () => {
    assert.throws(() => relationships({ maxDepth: 0 }), /maxDepth/);
    assert.throws(() => relationships({ maxDepth: 1.5 }), /maxDepth/);
    assert.throws(() => relationships({ validate: "yes" as unknown as boolean }), /validate/);
  });
  test("parseExpand reads a field list and refuses the - modifier and indexes", () => {
    assert.deepEqual(parseExpand("author,author.company"), [["author"], ["author", "company"]]);
    assert.deepEqual(parseExpand(["a,b"]), [["a,b"]]);
    assert.deepEqual(parseExpand(""), []);
    assert.throws(() => parseExpand("-author"), (e: { code?: string; rule?: string }) => e.code === "INVALID_INPUT" && e.rule === "REL_EXPAND");
    assert.throws(() => parseExpand("a[0]"), (e: { rule?: string }) => e.rule === "FIELD_LIST_NO_INDEX");
    assert.throws(() => parseExpand(1), (e: { rule?: string }) => e.rule === "FIELD_LIST_PATHS");
  });
  test("an invalid expand fails before anything is read", async () => {
    const s = setup({ posts: [{ _id: "p1" }] });
    failed(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "-author" } }), "INVALID_INPUT", "REL_EXPAND");
    assert.equal(s.reads(), 0);
  });
  test("expand on a write is PARAM_IGNORED", async () => {
    const s = setup({ posts: [{ _id: "p1" }] });
    const { meta } = one(await s.exec({ operation: "patchById", collection: "posts", id: "p1", patch: merge({ n: 1 }), params: { expand: "author" } }));
    assert.deepEqual(warnings(meta), [{ code: "PARAM_IGNORED", parameter: "expand" }]);
  });
});

describe("writes (REL_FIELD, REL_WRITE_REFERENCE, REL_INTERNAL, REL_CARDINALITY, D131)", () => {
  test("every form is stored and returned as it was written", async () => {
    const s = setup({});
    const forms = {
      one: rel({ collection: "users", id: "u1" }),
      many: rel({ collection: "tags", ids: ["promo", "delivery"] }),
      none: rel({ collection: "tags", ids: [] }),
      empty: rel(null),
      uri: rel("https://api.example.com/customers/42"),
      header: rel('<https://example.com/u/42>; rel="author", <https://example.com/u/7>; rel="editor"'),
      link: rel({ href: "https://example.com/b", rel: "related" }),
      array: rel([{ collection: "products", id: "p1" }, "https://example.com/x", { href: "https://example.com/b" }]),
      nothing: rel([]),
    };
    const { resource } = one(await s.exec({ operation: "create", collection: "posts", resources: { _id: "p1", ...forms } }));
    assert.deepEqual(ecson(resource), ecson({ _id: "p1", ...forms }));
    assert.ok(s.stored("posts", "p1")?.one instanceof Rel);
    assert.deepEqual(ecson(s.stored("posts", "p1")), ecson({ _id: "p1", ...forms }));
  });
  test("a plain object shaped like a reference stays a plain object", async () => {
    const s = setup({});
    one(await s.exec({ operation: "create", collection: "posts", resources: { _id: "p1", author: { collection: "users", id: "u1" } } }));
    assert.ok(!(s.stored("posts", "p1")?.author instanceof Rel));
  });
  test("data is dropped on create, replace, patch and clone, everywhere in the Resource", async () => {
    const s = setup({});
    const withData = rel({ collection: "users", id: "u1", data: { _id: "u1", name: "Ana" } });
    const many = rel([{ collection: "users", ids: ["u1"], data: [null] }, "https://example.com/x"]);
    one(await s.exec({ operation: "create", collection: "posts", resources: { _id: "p1", author: withData, nested: { list: [many] } } }));
    assert.deepEqual(ecson(s.stored("posts", "p1")), ecson({ _id: "p1", author: rel({ collection: "users", id: "u1" }), nested: { list: [rel([{ collection: "users", ids: ["u1"] }, "https://example.com/x"])] } }));
    one(await s.exec({ operation: "replaceById", collection: "posts", id: "p1", resource: { author: withData } }));
    assert.deepEqual(ecson(s.stored("posts", "p1")?.author), ecson(rel({ collection: "users", id: "u1" })));
    one(await s.exec({ operation: "patchById", collection: "posts", id: "p1", patch: { type: "json-patch", ops: [{ op: "add", path: "/editor", value: withData }] } }));
    assert.deepEqual(ecson(s.stored("posts", "p1")?.editor), ecson(rel({ collection: "users", id: "u1" })));
    one(await s.exec({ operation: "clone", collection: "posts", id: "p1", newId: "p2", patch: merge({ reviewer: withData }) }));
    assert.deepEqual(ecson(s.stored("posts", "p2")?.reviewer), ecson(rel({ collection: "users", id: "u1" })));
  });
  test("an introduced collection object must name a Collection Slug (REL_INTERNAL)", async () => {
    const s = setup({});
    const r = failed(await s.exec({ operation: "create", collection: "posts", resources: { _id: "p1", a: { b: rel({ collection: "two words", id: "x" }) } } }), "INVALID_INPUT", "REL_INTERNAL");
    if (!r.ok) assert.deepEqual(r.error.data, { field: "a.b" });
  });
  test("an introduced collection object must hold valid string IDs (REL_INTERNAL)", async () => {
    const s = setup({ posts: [{ _id: "p1" }] });
    failed(await s.exec({ operation: "create", collection: "posts", resources: { _id: "p2", a: rel({ collection: "users", id: 42 }) } }), "INVALID_INPUT", "REL_INTERNAL");
    failed(await s.exec({ operation: "create", collection: "posts", resources: { _id: "p2", a: rel({ collection: "users", ids: ["u1", ""] }) } }), "INVALID_INPUT", "REL_INTERNAL");
    failed(await s.exec({ operation: "patchById", collection: "posts", id: "p1", patch: merge({ a: rel([{ collection: "users", id: "\u0001" }]) }) }), "INVALID_PATCH", "REL_INTERNAL");
  });
  test("references already stored are not checked again", async () => {
    const s = setup({ posts: [{ _id: "p1", bad: rel({ collection: "two words", id: 1 }) }] });
    one(await s.exec({ operation: "patchById", collection: "posts", id: "p1", patch: merge({ n: 1 }) }));
    one(await s.exec({ operation: "clone", collection: "posts", id: "p1", newId: "p2" }));
  });
});

describe("validation (REL_VALIDATE, REL_EXTERNAL_NO_RESOLVE)", () => {
  test("off by default: a reference to a missing Resource is written", async () => {
    const s = setup({});
    one(await s.exec({ operation: "create", collection: "posts", resources: { _id: "p1", author: rel({ collection: "users", id: "nobody" }) } }));
  });
  test("on: a reference to a missing Resource or Collection fails with INVALID_INPUT, nothing written", async () => {
    const s = setup({}, { validate: true });
    const r = failed(await s.exec({ operation: "create", collection: "posts", resources: { _id: "p1", tags: rel({ collection: "users", ids: ["u1", "nobody"] }) } }), "INVALID_INPUT", "REL_VALIDATE");
    if (!r.ok) assert.deepEqual(r.error.data, { field: "tags", id: "nobody" });
    failed(await s.exec({ operation: "create", collection: "posts", resources: { _id: "p1", c: rel({ collection: "nope", id: "x" }) } }), "INVALID_INPUT", "REL_VALIDATE");
    assert.equal(s.stored("posts", "p1"), undefined);
  });
  test("on: existing references pass; a patch gets INVALID_PATCH", async () => {
    const s = setup({ posts: [{ _id: "p1" }] }, { validate: true });
    one(await s.exec({ operation: "patchById", collection: "posts", id: "p1", patch: merge({ author: rel({ collection: "users", id: "u1" }), tags: rel({ collection: "users", ids: [] }) }) }));
    failed(await s.exec({ operation: "patchById", collection: "posts", id: "p1", patch: merge({ editor: rel({ collection: "users", id: "zz" }) }) }), "INVALID_PATCH", "REL_VALIDATE");
  });
  test("on: external references are never resolved", async () => {
    const s = setup({}, { validate: true });
    one(await s.exec({ operation: "create", collection: "posts", resources: { _id: "p1", c: rel("https://nowhere.invalid/x"), d: rel([{ href: "https://nowhere.invalid/y" }]) } }));
  });
  test("on: a reference already stored is not checked again", async () => {
    const s = setup({ posts: [{ _id: "p1", author: rel({ collection: "users", id: "gone" }) }] }, { validate: true });
    one(await s.exec({ operation: "patchById", collection: "posts", id: "p1", patch: merge({ n: 1 }) }));
  });
});

describe("expansion (REL_EXPAND, REL_EXPAND_MISSING, REL_EXPAND_EXTERNAL, REL_EXPAND_NESTED, D132)", () => {
  const posts = [
    {
      _id: "p1",
      title: "Hello",
      author: rel({ collection: "users", id: "u1" }),
      tags: rel({ collection: "tags", ids: ["t2", "zz", "t1"] }),
      customer: rel("https://api.example.com/customers/42"),
      mixed: rel([{ collection: "users", id: "u2" }, "https://example.com/x"]),
      lines: [{ product: rel({ collection: "users", id: "u2" }) }, { product: "none" }],
    },
    { _id: "p2", title: "Other", author: rel({ collection: "users", id: "zz" }) },
  ];
  const tags = [{ _id: "t1", name: "promo" }, { _id: "t2", name: "delivery" }];

  test("id: data is the referenced Resource, the reference is kept", async () => {
    const s = setup({ posts, tags });
    const { resource, meta } = one(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "author" } }));
    assert.deepEqual(ecson(resource.author), { $rel: { collection: "users", id: "u1", data: ecson(USERS[0]) } });
    assert.deepEqual(warnings(meta), []);
    assert.deepEqual(ecson(s.stored("posts", "p1")?.author), ecson(posts[0]?.author), "the stored Resource is unchanged");
  });
  test("ids: data in the same order, null and REFERENCE_NOT_FOUND for a missing one", async () => {
    const s = setup({ posts, tags });
    const { resource, meta } = one(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: ["tags"] } }));
    assert.deepEqual(ecson(resource.tags), { $rel: { collection: "tags", ids: ["t2", "zz", "t1"], data: [tags[1], null, tags[0]] } });
    assert.deepEqual(warnings(meta), [{ code: "REFERENCE_NOT_FOUND", field: "tags", id: "zz" }]);
  });
  test("external: unchanged and EXPAND_IGNORED; a mixed array expands its collection objects", async () => {
    const s = setup({ posts, tags });
    const { resource, meta } = one(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "customer,mixed" } }));
    assert.deepEqual(ecson(resource.customer), ecson(posts[0]?.customer));
    assert.deepEqual(ecson(resource.mixed), { $rel: [{ collection: "users", id: "u2", data: ecson(USERS[1]) }, "https://example.com/x"] });
    assert.deepEqual(warnings(meta), [
      { code: "EXPAND_IGNORED", field: "customer" },
      { code: "EXPAND_IGNORED", field: "mixed" },
    ]);
  });
  test("arrays of objects: the path applies to each element; other values are left alone", async () => {
    const s = setup({ posts, tags });
    const { resource, meta } = one(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "lines.product,title,nothing" } }));
    assert.deepEqual(ecson(resource.lines), [{ product: { $rel: { collection: "users", id: "u2", data: ecson(USERS[1]) } } }, { product: "none" }]);
    assert.equal(resource.title, "Hello");
    assert.deepEqual(warnings(meta), []);
  });
  test("list: each Warning once, one read per Collection and level", async () => {
    const s = setup({ posts: [...posts, { _id: "p3", author: rel({ collection: "users", id: "zz" }) }], tags });
    const r = ok(await s.exec({ operation: "list", collection: "posts", params: { expand: "author,tags" } }));
    const list = r.resources as Resource[];
    assert.deepEqual(ecson(list[1]?.author), { $rel: { collection: "users", id: "zz", data: null } });
    assert.deepEqual(warnings(r.meta), [
      { code: "REFERENCE_NOT_FOUND", field: "tags", id: "zz" },
      { code: "REFERENCE_NOT_FOUND", field: "author", id: "zz" },
    ]);
    assert.equal(s.reads(), 2, "users and tags, once each");
  });
  test("nested: author.company.country expands through each level", async () => {
    const s = setup({ posts, tags });
    const { resource } = one(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "author.company.country" } }));
    assert.deepEqual(ecson(resource.author), {
      $rel: {
        collection: "users",
        id: "u1",
        data: { _id: "u1", name: "Ana", company: { $rel: { collection: "companies", id: "c1", data: { _id: "c1", name: "Acme", country: { $rel: { collection: "countries", id: "br", data: { _id: "br", name: "Brasil" } } } } } } },
      },
    });
  });
  test("nested: a missing intermediate stops there; the field of a nested Warning is the whole path", async () => {
    const s = setup({ posts: [{ _id: "p1", a: rel({ collection: "users", ids: ["u1", "u2"] }) }] });
    const { resource, meta } = one(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "a.company" } }));
    assert.deepEqual((ecson(resource.a) as { $rel: { data: { company: unknown }[] } }).$rel.data.map((d) => d.company), [
      { $rel: { collection: "companies", id: "c1", data: ecson(COMPANIES[0]) } },
      { $rel: { collection: "companies", id: "c2", data: null } },
    ]);
    assert.deepEqual(warnings(meta), [{ code: "REFERENCE_NOT_FOUND", field: "a.company", id: "c2" }]);
  });
  test("depth: a relationship deeper than maxDepth is not expanded, EXPAND_DEPTH_LIMITED", async () => {
    const s = setup({ posts }, { maxDepth: 1 });
    const { resource, meta } = one(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "author.company" } }));
    assert.deepEqual(ecson(resource.author), { $rel: { collection: "users", id: "u1", data: ecson(USERS[0]) } });
    assert.deepEqual(warnings(meta), [{ code: "EXPAND_DEPTH_LIMITED", field: "author.company" }]);
  });
  test("default depth 3: a fourth relationship is limited", async () => {
    const s = setup({ posts: [{ _id: "p1", a: rel({ collection: "posts", id: "p2" }) }, { _id: "p2", a: rel({ collection: "posts", id: "p3" }) }, { _id: "p3", a: rel({ collection: "posts", id: "p1" }) }] });
    const { meta } = one(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "a.a.a.a" } }));
    assert.deepEqual(warnings(meta), [{ code: "EXPAND_DEPTH_LIMITED", field: "a.a.a.a" }]);
  });
  test("strict preference: a REFERENCE_NOT_FOUND fails the read with STRICT_WARNINGS", async () => {
    const s = setup({ posts, tags });
    failed(await s.exec({ operation: "get", collection: "posts", id: "p2", params: { expand: "author" }, meta: { strict: { strict: true } } }), "STRICT_WARNINGS");
  });
  test("projection applies after expansion, to the outer Resource", async () => {
    const s = setup({ posts, tags });
    const { resource } = one(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "author", fields: "author" } }));
    assert.deepEqual(ecson(resource), { _id: "p1", author: { $rel: { collection: "users", id: "u1", data: ecson(USERS[0]) } } });
    const { resource: other } = one(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "author", fields: "title" } }));
    assert.deepEqual(ecson(other), { _id: "p1", title: "Hello" });
  });
  test("a refused read of a referenced Collection is ACCESS_DENIED", async () => {
    const s = setup({ posts, tags }, {}, { authorize: (r) => r.collection !== "users" });
    failed(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "author" } }), "ACCESS_DENIED");
    one(await s.exec({ operation: "get", collection: "posts", id: "p1" }));
  });
  test("without the extension, expand is PARAM_IGNORED", async () => {
    const s = setup({ posts }, {}, { extensions: [] });
    const { resource, meta } = one(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "author" } }));
    assert.deepEqual(ecson(resource.author), ecson(posts[0]?.author));
    assert.deepEqual(warnings(meta), [{ code: "PARAM_IGNORED", parameter: "expand" }]);
  });
});

describe("with Metadata", () => {
  test("a Resource read expanded and written back raises nothing and keeps its hash", async () => {
    const s = setup({}, {}, { extensions: [relationships(), metadata()] });
    const created = one(await s.exec({ operation: "create", collection: "posts", resources: { _id: "p1", author: rel({ collection: "users", id: "u1", data: { name: "x" } }) } }));
    const hash = (created.resource._meta as { hash: string }).hash;
    const { resource } = one(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "author" } }));
    const back = one(await s.exec({ operation: "replaceById", collection: "posts", id: "p1", resource }));
    assert.deepEqual(warnings(back.meta), []);
    assert.equal((back.resource._meta as { hash: string }).hash, hash);
    assert.equal((back.resource._meta as { version: number }).version, (created.resource._meta as { version: number }).version);
  });
});

describe("expansion and the Projection, with and without push-down (D132, S56)", () => {
  const posts = [{ _id: "p2", title: "Other", author: rel({ collection: "users", id: "zz" }), mixed: rel(["https://example.com/x"]), lines: [{ product: rel({ collection: "users", id: "zz" }) }] }];
  for (const projection of [false, true]) {
    test(`a relationship the Projection drops is neither expanded nor reported (push-down ${projection})`, async () => {
      const provider = createMemoryProvider({ projection });
      provider.testing.seed("posts", posts);
      provider.testing.seed("users", USERS);
      const server = createCrudServer({ provider, extensions: [relationships()] });
      for (const fields of ["title", "-author,-mixed,-lines", "lines.other"]) {
        const r = one(await server.execute({ operation: "get", collection: "posts", id: "p2", params: { expand: "author,mixed,lines.product", fields } }));
        assert.deepEqual(warnings(r.meta), [], fields);
      }
      const kept = one(await server.execute({ operation: "get", collection: "posts", id: "p2", params: { expand: "author,lines.product", fields: "author,lines.product" } }));
      assert.deepEqual(warnings(kept.meta), [{ code: "REFERENCE_NOT_FOUND", field: "author", id: "zz" }, { code: "REFERENCE_NOT_FOUND", field: "lines.product", id: "zz" }]);
    });
  }
});

describe("fixes of the review (D137)", () => {
  test("references inside $set and $map lose data and are checked", async () => {
    const s = setup({});
    const bad = rel({ collection: "two words", id: "x" });
    failed(await s.exec({ operation: "create", collection: "posts", resources: { _id: "p1", s: new Set([bad]) } }), "INVALID_INPUT", "REL_INTERNAL");
    failed(await s.exec({ operation: "create", collection: "posts", resources: { _id: "p1", m: new Map([["k", bad]]) } }), "INVALID_INPUT", "REL_INTERNAL");
    const withData = rel({ collection: "users", id: "u1", data: { secret: 1 } });
    one(await s.exec({ operation: "create", collection: "posts", resources: { _id: "p1", s: new Set([withData]), m: new Map([[withData, withData]]) } }));
    assert.deepEqual(ecson(s.stored("posts", "p1")), ecson({ _id: "p1", s: new Set([rel({ collection: "users", id: "u1" })]), m: new Map([[rel({ collection: "users", id: "u1" }), rel({ collection: "users", id: "u1" })]]) }));
  });
  test("references under _meta are left to Metadata", async () => {
    const s = setup({}, { validate: true }, { extensions: [relationships({ validate: true }), metadata()] });
    const { meta } = one(await s.exec({ operation: "create", collection: "posts", resources: { _id: "p1", _meta: { x: rel({ collection: "users", id: "nobody" }) } } }));
    assert.deepEqual(warnings(meta), [{ code: "META_IGNORED", field: "_meta.x" }]);
  });
  test("relationships() after metadata() fails at construction", () => {
    assert.throws(() => createCrudServer({ provider: createMemoryProvider(), extensions: [metadata(), relationships()] }), /relationships must come before extension metadata/);
  });
  test("adding an ID to a stored ids list checks only the new ID", async () => {
    const s = setup({ posts: [{ _id: "p1", tags: rel({ collection: "users", ids: ["gone"] }) }] }, { validate: true });
    one(await s.exec({ operation: "patchById", collection: "posts", id: "p1", patch: merge({ tags: rel({ collection: "users", ids: ["gone", "u1"] }) }) }));
    failed(await s.exec({ operation: "patchById", collection: "posts", id: "p1", patch: merge({ tags: rel({ collection: "users", ids: ["gone", "zz"] }) }) }), "INVALID_PATCH", "REL_VALIDATE");
  });
  test("references stored with data are returned without it", async () => {
    const s = setup({ posts: [{ _id: "p1", a: rel({ collection: "users", id: "u9", data: { leaked: true } }), b: rel({ collection: "users", id: "u1" }) }], users: [{ _id: "u1", c: rel({ collection: "users", id: "u9", data: { leaked: true } }) }] });
    const { resource } = one(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "b" } }));
    assert.deepEqual(ecson(resource), { _id: "p1", a: { $rel: { collection: "users", id: "u9" } }, b: { $rel: { collection: "users", id: "u1", data: { _id: "u1", c: { $rel: { collection: "users", id: "u9" } } } } } });
  });
  test("a referenced Collection the Client may not read is refused whether or not it exists", async () => {
    const posts = [{ _id: "p1", a: rel({ collection: "secret", id: "x" }), b: rel({ collection: "secret2", id: "x" }) }];
    const s = setup({ posts, secret: [{ _id: "x" }] }, {}, { authorize: (r) => !r.collection.startsWith("secret") });
    failed(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "a" } }), "ACCESS_DENIED");
    failed(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "b" } }), "ACCESS_DENIED");
  });
  test("validation reads each referenced Resource once per operation", async () => {
    const s = setup({ posts: [{ _id: "p1" }, { _id: "p2" }, { _id: "p3" }] }, { validate: true }, { transactions: false });
    const before = s.reads();
    one(await s.exec({ operation: "patchByQuery", collection: "posts", query: { format: "text/vnd.unquery.sql", text: "_id != 'zz'" }, patch: merge({ a: rel({ collection: "users", id: "u1" }) }) }));
    assert.equal(s.reads() - before, 1);
  });
  test("maxExpanded caps nested expansion with EXPAND_DEPTH_LIMITED", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `p${i}`);
    const posts = ids.map((id) => ({ _id: id, a: rel({ collection: "posts", ids }) }));
    const s = setup({ posts }, { maxExpanded: 50 });
    const { resource, meta } = one(await s.exec({ operation: "get", collection: "posts", id: "p0", params: { expand: "a.a" } }));
    assert.deepEqual(warnings(meta), [{ code: "EXPAND_DEPTH_LIMITED", field: "a.a" }]);
    const data = (ecson(resource.a) as { $rel: { data: { a: unknown }[] } }).$rel.data;
    assert.equal(data.length, 10);
    assert.deepEqual(data[0]?.a, { $rel: { collection: "posts", ids } });
    const wide = setup({ posts }, { maxExpanded: 110 }); // 10 at the first level and 100 nested (D325)
    assert.deepEqual(warnings(one(await wide.exec({ operation: "get", collection: "posts", id: "p0", params: { expand: "a.a" } })).meta), []);
    assert.throws(() => relationships({ maxExpanded: -1 }), /maxExpanded/);
  });
  test("the first level counts toward maxExpanded, and maxExpandedBytes caps the size of a level (REL_EXPAND_LIMIT, D325)", async () => {
    const posts = [{ _id: "p1", a: rel({ collection: "users", ids: Array.from({ length: 5 }, () => "u1") }) }];
    const get = (options: Parameters<typeof relationships>[0]) => setup({ posts }, options).exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "a" } });
    const capped = one(await get({ maxExpanded: 4 }));
    assert.deepEqual(warnings(capped.meta), [{ code: "EXPAND_DEPTH_LIMITED", field: "a" }]);
    assert.equal((ecson(capped.resource.a) as { $rel: { data?: unknown } }).$rel.data, undefined);
    assert.deepEqual(warnings(one(await get({ maxExpanded: 5 })).meta), []);
    // u1 is {"_id":"u1","name":"Ana",...}: five occurrences take five times its size.
    const size = new TextEncoder().encode(codec.stringify(USERS[0] as Resource)).length;
    assert.deepEqual(warnings(one(await get({ maxExpandedBytes: 5 * size - 1 })).meta), [{ code: "EXPAND_DEPTH_LIMITED", field: "a" }]);
    assert.deepEqual(warnings(one(await get({ maxExpandedBytes: 5 * size })).meta), []);
    assert.throws(() => relationships({ maxExpandedBytes: 1.5 }), /maxExpandedBytes/);
  });
  test("thousands of missing references are reported in linear time", async () => {
    const ids = Array.from({ length: 4000 }, (_, i) => `missing${i}`);
    const s = setup({ posts: [{ _id: "p1", a: rel({ collection: "users", ids }) }] });
    const start = Date.now();
    const { meta } = one(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "a" } }));
    assert.equal(meta.warnings.length, 4000);
    assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
  });
});

describe("one copy per repeated reference (D275)", () => {
  test("repeated IDs expand as when each occurrence had its own copy", async () => {
    const posts = [{ _id: "p1", a: rel({ collection: "users", ids: ["u1", "u1", "zz", "u2", "u1"] }), b: [rel({ collection: "users", id: "u1" }), { c: rel({ collection: "users", id: "u1" }) }] }];
    const s = setup({ posts });
    const { resource, meta } = one(await s.exec({ operation: "get", collection: "posts", id: "p1", params: { expand: "a.company.country,b,b.c.company" } }));
    const ana = { _id: "u1", name: "Ana", company: { $rel: { collection: "companies", id: "c1", data: { _id: "c1", name: "Acme", country: { $rel: { collection: "countries", id: "br", data: { _id: "br", name: "Brasil" } } } } } } };
    const bia = { _id: "u2", name: "Bia", company: { $rel: { collection: "companies", id: "c2", data: null } } };
    const plainAna = { _id: "u1", name: "Ana", company: { $rel: { collection: "companies", id: "c1" } } };
    const anaWithCompany = { _id: "u1", name: "Ana", company: { $rel: { collection: "companies", id: "c1", data: { _id: "c1", name: "Acme", country: { $rel: { collection: "countries", id: "br" } } } } } };
    assert.deepEqual(ecson(resource), {
      _id: "p1",
      a: { $rel: { collection: "users", ids: ["u1", "u1", "zz", "u2", "u1"], data: [ana, ana, null, bia, ana] } },
      b: [{ $rel: { collection: "users", id: "u1", data: plainAna } }, { c: { $rel: { collection: "users", id: "u1", data: anaWithCompany } } }],
    });
    assert.deepEqual(warnings(meta), [
      { code: "REFERENCE_NOT_FOUND", field: "a", id: "zz" },
      { code: "REFERENCE_NOT_FOUND", field: "a.company", id: "c2" },
    ]);
    // Expanded data stays deeply frozen and separate per occurrence, as Rel builds it.
    const data = (resource.a as Rel).value as { data: Record<string, unknown>[] };
    assert.ok(Object.isFrozen(data.data[0]));
    assert.notEqual(data.data[0], data.data[1]);
  });
  test("maxExpanded counts every occurrence of a shared Resource", async () => {
    const inner = Array.from({ length: 5 }, (_, i) => `q${i}`);
    const posts = [
      { _id: "p0", a: rel({ collection: "posts", ids: Array.from({ length: 10 }, () => "q") }) },
      { _id: "q", a: rel({ collection: "posts", ids: inner }) },
      ...inner.map((id) => ({ _id: id })),
    ];
    const get = (maxExpanded: number) => setup({ posts }, { maxExpanded }).exec({ operation: "get", collection: "posts", id: "p0", params: { expand: "a.a" } });
    // 10 occurrences of q at depth 1, each placing 5 Resources at depth 2: 60 Resources, the first level counted (D325).
    assert.deepEqual(warnings(one(await get(59)).meta), [{ code: "EXPAND_DEPTH_LIMITED", field: "a.a" }]);
    const { resource, meta } = one(await get(60));
    assert.deepEqual(warnings(meta), []);
    const data = (ecson(resource.a) as { $rel: { data: { a: { $rel: { data: unknown[] } } }[] } }).$rel.data;
    assert.equal(data.length, 10);
    for (const item of data) assert.deepEqual(item.a.$rel.data, inner.map((_id) => ({ _id })));
  });
  test("a Resource referenced thousands of times is copied once", async () => {
    let reads = 0;
    const big: Resource = { _id: "big", b: rel({ collection: "users", ids: ["u", "u"] }) };
    Object.defineProperty(big, "counted", { enumerable: true, get: () => ++reads });
    const ctx = {
      codec,
      warnOnce: () => undefined,
      read: async (_collection: string, ids: readonly unknown[]) => ids.map((id) => (id === "big" ? big : id === "u" ? { _id: "u" } : null)),
    } as unknown as HookCtx;
    const post: Resource = { _id: "p1", a: rel({ collection: "users", ids: Array.from({ length: 3000 }, () => "big") }) };
    const [result] = await expand([post], parseExpand("a.b"), ctx, 3, null, 10_000);
    // The getter is read a fixed number of times for the one copy (dropping `data`, then cloning), not once per occurrence.
    const once = reads;
    assert.ok(once <= 3, `${once} reads`);
    const data = ((result?.a as Rel).value as { data: Record<string, unknown>[] }).data;
    assert.equal(data.length, 3000);
    assert.deepEqual(ecson(data[2999]), { _id: "big", b: { $rel: { collection: "users", ids: ["u", "u"], data: [{ _id: "u" }, { _id: "u" }] } }, counted: data[0]?.counted });
  });
});
