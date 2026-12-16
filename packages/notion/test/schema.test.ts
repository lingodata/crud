import { assert, harness } from "../../../test-support/harness.ts";
import { createCrudServer, CrudError, type OperationRequest, type OperationResult, type Resource } from "@crud-api/core";
import { metadata } from "@crud-api/metadata";
import { schema } from "@crud-api/schema";
import { createCodec } from "@ecson/core";
import { createNotionProvider, NOTION_COLLATION, type NotionProvider } from "../src/index.ts";
import { acceptsDbType, convertValue, inferDbType } from "../src/schema.ts";
import { FakeNotion } from "./fake/notion.ts";

// D305: the own schema of a Notion data source, against the fake (D293). A schema write is accepted only when the
// data source already is what it describes; derive gives that schema, with the `notion` collation (D303).

const { test } = harness(import.meta.url);
const codec = createCodec();
const KEY = { kind: "id" as const };

async function setup(): Promise<{ fake: FakeNotion; provider: NotionProvider; dataSourceId: string; patch: (properties: Record<string, unknown>) => Promise<void> }> {
  const fake = new FakeNotion({ resultCap: 50 });
  const root = fake.createRootPage();
  const provider = await createNotionProvider({ token: "t", parent: root, fetch: fake.fetch, requestsPerSecond: 10_000, testing: true });
  await provider.testing!.provision("items", [{ n: 1, s: "x", b: true, tags: ["a", "b"], d: new Date("2026-01-01T10:00:00.000Z") }]);
  const dataSourceId = [...fake.dataSources.values()][0]!.id;
  const patch = async (properties: Record<string, unknown>): Promise<void> => {
    const response = await fake.fetch(`https://api.notion.com/v1/data_sources/${dataSourceId}`, {
      method: "PATCH",
      headers: { Authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ properties }),
    });
    assert.equal(response.status, 200, await response.clone().text());
  };
  // select and status come from Notion's own schema only: added to the data source as a person would.
  await patch({ sel: { select: { options: [{ name: "red" }, { name: "green" }] } }, st: { status: {} } });
  return { fake, provider, dataSourceId, patch };
}

const ok = (result: OperationResult): OperationResult => {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code} ${result.error.rule}: ${result.error.message}`);
  return result;
};
const resources = (result: OperationResult): Resource[] => {
  ok(result);
  const value = result.ok ? result.resources : null;
  return Array.isArray(value) ? value : value === null ? [] : [value];
};
const failed = (result: OperationResult, code: string, rule: string): void => {
  assert.ok(!result.ok, "the operation succeeded");
  if (!result.ok) assert.deepEqual([result.error.code, result.error.rule], [code, rule], result.error.message);
};

test("deriveSchema: every Field property with its type, options and collation (SCHEMA_DERIVE, SCHEMA_COLLATION_DERIVE)", async () => {
  const { provider } = await setup();
  assert.deepEqual(await provider.schema?.deriveSchema?.("items", {}), {
    type: "object",
    collation: NOTION_COLLATION,
    properties: {
      _id: { type: "string", collation: "exact" },
      n: { dbType: "number", type: ["number", "null"] },
      s: { dbType: "rich_text", type: "string" },
      b: { dbType: "checkbox", type: "boolean" },
      tags: { dbType: "multi_select", type: "array", items: { type: "string", enum: ["a", "b"] }, uniqueItems: true, maxItems: 100, collation: "exact" },
      d: { dbType: "date" },
      sel: { dbType: "select", type: ["string", "null"], enum: ["red", "green", null], collation: "exact" },
      st: { dbType: "status", type: "string", enum: ["Not started", "In progress", "Done"], collation: "exact" },
    },
    additionalProperties: false,
  });
  assert.equal(await provider.schema?.deriveSchema?.("nope", {}), null);
  assert.equal(await provider.schema?.deriveSchema?.("@schema", {}), null);
  assert.equal(await provider.schema?.ownSchema("items", {}), true);
  assert.equal(await provider.schema?.ownSchema("@schema", {}), false);
});

test("sourceDifference: only a schema the data source already is changes nothing (D305)", async () => {
  const { provider } = await setup();
  await provider.collection("items", {});
  const derived = (await provider.schema?.deriveSchema?.("items", {})) as Record<string, unknown> & { properties: Record<string, Record<string, unknown>> };
  assert.equal(await provider.schema?.sourceUnchanged?.("items", derived, {}), true);
  // Validation keywords and collations change nothing in Notion.
  const tighter = { ...derived, properties: { ...derived.properties, s: { ...derived.properties.s, maxLength: 10 }, sel: { ...derived.properties.sel, enum: ["red", null] } } };
  assert.equal(await provider.schema?.sourceUnchanged?.("items", tighter, {}), true);
  const cases: [string, Record<string, unknown>][] = [
    ["a Field without a property", { ...derived, properties: { ...derived.properties, x: { type: "string", dbType: "rich_text" } } }],
    ["a property left out", { ...derived, properties: Object.fromEntries(Object.entries(derived.properties).filter(([name]) => name !== "n")) }],
    ["another type", { ...derived, properties: { ...derived.properties, s: { type: "string", dbType: "title" } } }],
    ["no dbType", { ...derived, properties: { ...derived.properties, sel: { type: "string" } } }],
    ["a new option", { ...derived, properties: { ...derived.properties, sel: { ...derived.properties.sel, enum: ["red", "blue", null] } } }],
    ["a new multi_select option", { ...derived, properties: { ...derived.properties, tags: { ...derived.properties.tags, items: { type: "string", enum: ["z"] } } } }],
  ];
  for (const [name, written] of cases) assert.equal(await provider.schema?.sourceUnchanged?.("items", written, {}), false, name);
  assert.equal(await provider.schema?.sourceUnchanged?.("items", true, {}), false); // every property would go
  assert.equal(await provider.schema?.sourceUnchanged?.("nope", derived, {}), false); // the data source would be created
});

test("the Server: derive, then text compares under notion; a write that would change the data source fails before anything (SCHEMA_SOURCE_APPLY, SCHEMA_SOURCE_DELETE)", async () => {
  const { provider, patch } = await setup();
  const server = createCrudServer({ provider, codec, extensions: [schema(), metadata()] });
  const exec = (request: OperationRequest): Promise<OperationResult> => server.execute(request);
  const created = ok(await exec({ operation: "create", collection: "@schema", resources: { _id: "items", validation: "lenient" }, params: { derive: true } }));
  const stored = resources(created)[0] as Record<string, unknown> & { schema: Record<string, unknown> };
  assert.equal(stored.validation, "strict"); // SCHEMA_FORCED_STRICT
  assert.ok(created.meta.warnings.some((w) => w.code === "VALIDATION_FORCED"));
  assert.equal(stored.schema.collation, NOTION_COLLATION);

  ok(
    await exec({
      operation: "create",
      collection: "items",
      resources: [
        { n: 1, s: "Apple", b: true, tags: ["a"], d: null, sel: "red", st: "Done" },
        { n: 2, s: "apple  ", b: false, tags: [], d: null, sel: null, st: "Not started" },
        { n: 3, s: "banana", b: false, tags: ["b"], d: "2026-02-03", sel: "green", st: "Done" },
      ],
    }),
  );
  const names = async (text: string): Promise<string[]> =>
    resources(await exec({ operation: "list", collection: "items", query: { text } })).map((r) => String(r.s)).sort();
  assert.deepEqual(await names('{"s":"apple"}'), ["Apple", "apple  "]); // case and trailing spaces ignored (P2)
  assert.deepEqual(await names('{"sel":"red"}'), ["Apple"]); // options compare exactly
  failed(await exec({ operation: "list", collection: "items", query: { text: '{"s":{"@eq":"apple","@collate":"exact"}}' } }), "UNSUPPORTED", "SEARCH_QUERY_UNQUERY");
  // SCHEMA_VALUE_NO_ESTYPE: the ISO text became a $plaindate.
  const banana = resources(await exec({ operation: "list", collection: "items", query: { text: '{"s":"banana"}' } }))[0] as Record<string, unknown>;
  assert.equal((codec.encode(banana.d) as Record<string, unknown>).$plaindate, "2026-02-03");
  // SCHEMA_VALIDATE_WRITES: a Field the data source has no property for.
  failed(await exec({ operation: "create", collection: "items", resources: { s: "x", extra: 1 } }), "INVALID_INPUT", "SCHEMA_STRICT");

  const properties = stored.schema.properties as Record<string, Record<string, unknown>>;
  const before = JSON.stringify(resources(await exec({ operation: "get", collection: "@schema", id: "items" })));
  for (const schemaValue of [
    { ...stored.schema, properties: { ...properties, x: { type: "string" } } },
    { ...stored.schema, properties: Object.fromEntries(Object.entries(properties).filter(([name]) => name !== "b")) },
  ]) {
    failed(await exec({ operation: "replaceById", collection: "@schema", id: "items", resource: { schema: schemaValue } }), "UNSUPPORTED", "SCHEMA_SOURCE_APPLY");
  }
  assert.equal(JSON.stringify(resources(await exec({ operation: "get", collection: "@schema", id: "items" }))), before);
  // A validation keyword alone changes nothing in Notion.
  ok(await exec({ operation: "replaceById", collection: "@schema", id: "items", resource: { schema: { ...stored.schema, properties: { ...properties, s: { ...properties.s, maxLength: 20 } } } } }));
  failed(await exec({ operation: "deleteById", collection: "@schema", id: "items" }), "UNSUPPORTED", "SCHEMA_SOURCE_DELETE");

  // A property added in Notion: the stored schema no longer leaves the data source as it is, until derived again.
  await patch({ extra: { rich_text: {} } });
  failed(await exec({ operation: "replaceById", collection: "@schema", id: "items", resource: { schema: stored.schema } }), "UNSUPPORTED", "SCHEMA_SOURCE_APPLY");
  ok(await exec({ operation: "replaceById", collection: "@schema", id: "items", resource: {}, params: { derive: true } }));
});

test("applySchema: checked on the snapshot in prepare and on the live data source in execute (D305, D281)", async () => {
  const { provider, patch } = await setup();
  const ctx = { warn: () => undefined, codec };
  await provider.collection("items", {});
  const derived = (await provider.schema?.deriveSchema?.("items", {})) as Record<string, unknown>;
  const request = { kind: "applySchema" as const, collection: "items", key: KEY, schema: derived };
  assert.deepEqual(await provider.execute(provider.prepare(request, ctx), ctx), { kind: "applySchema" });
  assert.throws(
    () => provider.prepare({ ...request, schema: { ...derived, properties: {} } }, ctx),
    (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && error.rule === "SCHEMA_SOURCE_APPLY",
  );
  const prepared = provider.prepare(request, ctx);
  await patch({ extra: { rich_text: {} } });
  await assert.rejects(provider.execute(prepared, ctx), (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && error.rule === "SCHEMA_SOURCE_APPLY");
});

test("the dbType hooks: acceptsDbType, inferDbType, convertValue (SCHEMA_DB_TYPE_CLIENT, SCHEMA_DB_TYPE_INFER, SCHEMA_VALUE_NO_ESTYPE)", () => {
  assert.equal(acceptsDbType("rich_text", { type: "string" }), true);
  assert.equal(acceptsDbType("rich_text", { type: "number" }), false);
  assert.equal(acceptsDbType("number", { type: ["integer", "null"] }), true);
  assert.equal(acceptsDbType("date", { estype: "plaindate" }), true);
  assert.equal(acceptsDbType("date", { estype: "bigint" }), false);
  assert.equal(acceptsDbType("multi_select", { type: "array", items: { type: "string" } }), true);
  assert.equal(acceptsDbType("multi_select", { type: "array", items: { type: "number" } }), false);
  assert.equal(acceptsDbType("people", {}), false);
  assert.equal(inferDbType({ type: "string" }), "rich_text");
  assert.equal(inferDbType({ type: "string", enum: ["a"] }), "select");
  assert.equal(inferDbType({ type: "string", format: "email" }), "email");
  assert.equal(inferDbType({ type: ["number", "null"] }), "number");
  assert.equal(inferDbType({ type: "boolean" }), "checkbox");
  assert.equal(inferDbType({ type: "array", items: { type: "string" } }), "multi_select");
  assert.equal(inferDbType({ estype: "date" }), "date");
  assert.equal(inferDbType({ type: "object" }), undefined);
  assert.equal(convertValue("rich_text", "2026-01-01"), "2026-01-01");
  assert.ok(convertValue("date", "2026-01-01T10:00Z") instanceof Date);
  assert.equal((codec.encode(convertValue("date", "2026-01-01")) as Record<string, unknown>).$plaindate, "2026-01-01");
  assert.throws(() => convertValue("date", "2026-02-31"), (error: unknown) => error instanceof CrudError && error.code === "INVALID_INPUT");
  assert.throws(() => convertValue("date", "soon"), (error: unknown) => error instanceof CrudError && error.code === "INVALID_INPUT");
});
