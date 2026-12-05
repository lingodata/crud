import { createCrudServer } from "@crud-api/core";
import type { CrudServer, Extension } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";
import * as root from "../src/index.ts";
import { MCP_EXTENSION_ID, MCP_VERSION, createMcpTools } from "../src/index.ts";
import type { Tool } from "../src/index.ts";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

function serverWith(extensions: readonly Extension[] = [], specs?: Record<string, readonly string[]>): CrudServer {
  const provider = createMemoryProvider({ collections: { orders: {} } });
  return createCrudServer({ provider, extensions, ...(specs === undefined ? {} : { specs }) });
}

const extension = (spec: string, versions: string[] = ["0.1.0"]): Extension => ({ name: spec, spec, versions });

function byName(tools: readonly Tool[]): Record<string, Tool> {
  return Object.fromEntries(tools.map((tool) => [tool.name, tool]));
}

function argumentsOf(tool: Tool): string[] {
  return Object.keys(tool.inputSchema.properties).sort();
}

const BASE_TOOLS = ["crud.get", "crud.list", "crud.create", "crud.clone", "crud.patch", "crud.replace", "crud.delete"];

describe("package surface", () => {
  test("exports the constants and the conformance declaration", () => {
    assert.equal(MCP_VERSION, "2026-07-28");
    assert.equal(MCP_EXTENSION_ID, "dev.lingodata/crud");
    assert.equal(root.conformance.spec, "@crud-api/mcp");
    assert.equal(root.conformance.version, "0.2.0");
    assert.equal(root.conformance.base, "0.2.0");
  });
});

describe("listTools (MCP_TOOLS)", () => {
  test("a Base Server exposes the seven generic tools, in a fixed order", async () => {
    const tools = await createMcpTools(serverWith()).listTools();
    assert.deepEqual(tools.map((tool) => tool.name), BASE_TOOLS);
  });

  test("the list is deterministic and fresh on every call", async () => {
    const mcp = createMcpTools(serverWith());
    const first = await mcp.listTools();
    assert.deepEqual(await mcp.listTools(), first);
    (first[0] as Tool).description = "changed";
    assert.notEqual((await mcp.listTools())[0]?.description, "changed");
  });

  test("no two calls share an object or array, at any depth", async () => {
    const mcp = createMcpTools(serverWith([extension("relationships"), extension("metadata"), extension("views")]), { collectionTools: ["orders"] });
    const pristine = JSON.stringify(await mcp.listTools());
    // Mutates every object and array of one result; a later result must not see any of it.
    const vandalize = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) vandalize(item);
        value.push("mutated");
      } else if (typeof value === "object" && value !== null) {
        for (const item of Object.values(value)) vandalize(item);
        (value as Record<string, unknown>).mutated = true;
      }
    };
    vandalize(await mcp.listTools());
    assert.equal(JSON.stringify(await mcp.listTools()), pristine);
  });

  test("every tool has a title, a one-line description and a JSON Schema object", async () => {
    for (const tool of await createMcpTools(serverWith()).listTools()) {
      assert.ok(tool.title.length > 0, tool.name);
      assert.ok(tool.description.length > 0, tool.name);
      assert.ok(!tool.description.includes("\n"), `${tool.name} description is one line`);
      assert.equal(tool.inputSchema.type, "object", tool.name);
      assert.ok(Array.isArray(tool.inputSchema.required), tool.name);
      for (const name of tool.inputSchema.required) assert.ok(name in tool.inputSchema.properties, `${tool.name}.${name}`);
    }
  });

  test("arguments follow the MCP_TOOLS table, without extension arguments", async () => {
    const tools = byName(await createMcpTools(serverWith()).listTools());
    assert.deepEqual(argumentsOf(tools["crud.get"] as Tool), ["collection", "fields", "id"]);
    assert.deepEqual(argumentsOf(tools["crud.list"] as Tool), ["collection", "cursor", "fields", "limit", "offset", "page", "query", "sort"]);
    assert.deepEqual(argumentsOf(tools["crud.create"] as Tool), ["collection", "fields", "resources"]);
    assert.deepEqual(argumentsOf(tools["crud.clone"] as Tool), ["collection", "id", "newId", "patch", "patchFormat"]);
    assert.deepEqual(argumentsOf(tools["crud.patch"] as Tool), ["collection", "expectMatch", "fields", "id", "patch", "patchFormat", "query"]);
    assert.deepEqual(argumentsOf(tools["crud.replace"] as Tool), ["collection", "denyUpsert", "expectMatch", "fields", "id", "query", "resource"]);
    assert.deepEqual(argumentsOf(tools["crud.delete"] as Tool), ["collection", "expectMatch", "id", "query"]);
  });

  test("required arguments (id or query is left to the Server, MCP_TOOLS)", async () => {
    const tools = byName(await createMcpTools(serverWith()).listTools());
    const required = (name: string) => [...(tools[name] as Tool).inputSchema.required].sort();
    assert.deepEqual(required("crud.get"), ["collection", "id"]);
    assert.deepEqual(required("crud.list"), ["collection"]);
    assert.deepEqual(required("crud.create"), ["collection", "resources"]);
    assert.deepEqual(required("crud.clone"), ["collection", "id"]);
    assert.deepEqual(required("crud.patch"), ["collection", "patch"]);
    assert.deepEqual(required("crud.replace"), ["collection", "resource"]);
    assert.deepEqual(required("crud.delete"), ["collection"]);
  });

  test("no extension argument and no extension tool on a Base Server", async () => {
    const tools = await createMcpTools(serverWith()).listTools();
    for (const tool of tools) for (const name of ["expand", "viewParams", "ifMatch", "view"]) assert.ok(!(name in tool.inputSchema.properties), `${tool.name}.${name}`);
    assert.ok(!tools.some((tool) => tool.name === "crud.listByView" || tool.name.startsWith("crud.views.") || tool.name.startsWith("crud.schema.")));
  });

  test("the schema never forbids more arguments (MCP_ARGS_CUSTOM)", async () => {
    for (const tool of await createMcpTools(serverWith([extension("relationships"), extension("metadata"), extension("views")]), { collectionTools: ["orders"] }).listTools()) {
      assert.ok(!("additionalProperties" in tool.inputSchema), `${tool.name} sets additionalProperties`);
      assert.ok(!JSON.stringify(tool.inputSchema).includes('"additionalProperties":false'), tool.name);
      assert.ok(!JSON.stringify(tool.inputSchema).includes('"unevaluatedProperties"'), `${tool.name} sets unevaluatedProperties`);
    }
  });

  test("argument schemas follow MCP_ARGS_FORMATS", async () => {
    const tools = byName(await createMcpTools(serverWith()).listTools());
    const list = (tools["crud.list"] as Tool).inputSchema.properties;
    assert.deepEqual(list["query"]?.anyOf, [{ type: "object" }, { type: "string" }]);
    assert.deepEqual(list["fields"]?.anyOf, [{ type: "string" }, { type: "array", items: { type: "string" } }]);
    assert.deepEqual(list["sort"]?.anyOf, list["fields"]?.anyOf);
    assert.equal(list["limit"]?.type, "integer");
    assert.equal(list["cursor"]?.type, "string");
    const patch = (tools["crud.patch"] as Tool).inputSchema.properties;
    assert.deepEqual(patch["patchFormat"]?.enum, ["json-patch", "merge-patch"]);
    assert.equal(patch["expectMatch"]?.type, "integer");
    const replace = (tools["crud.replace"] as Tool).inputSchema.properties;
    assert.equal(replace["denyUpsert"]?.type, "boolean");
    assert.equal(replace["resource"]?.type, "object");
    const create = (tools["crud.create"] as Tool).inputSchema.properties;
    assert.deepEqual(create["resources"]?.anyOf, [{ type: "object" }, { type: "array", items: { type: "object" } }]);
  });

  test("the schemas are plain JSON (round trip through JSON.stringify)", async () => {
    const tools = await createMcpTools(serverWith()).listTools();
    assert.deepEqual(JSON.parse(JSON.stringify(tools)), tools);
  });
});

describe("listTools: annotations (MCP_TOOL_ANNOTATIONS)", () => {
  const listed = async (): Promise<Record<string, Tool>> => byName(await createMcpTools(serverWith([extension("views")])).listTools());

  test("reads are read only", async () => {
    const tools = await listed();
    for (const name of ["crud.get", "crud.list", "crud.listByView"]) assert.equal((tools[name] as Tool).annotations?.readOnlyHint, true, name);
  });

  test("replace and delete are destructive and idempotent", async () => {
    const tools = await listed();
    for (const name of ["crud.replace", "crud.delete"]) {
      assert.equal((tools[name] as Tool).annotations?.destructiveHint, true, name);
      assert.equal((tools[name] as Tool).annotations?.idempotentHint, true, name);
      assert.notEqual((tools[name] as Tool).annotations?.readOnlyHint, true, name);
    }
  });

  test("no other tool claims a hint the specification does not list", async () => {
    const tools = await listed();
    for (const name of ["crud.create", "crud.clone", "crud.patch"]) {
      const annotations = (tools[name] as Tool).annotations ?? {};
      assert.notEqual(annotations.readOnlyHint, true, name);
      assert.notEqual(annotations.destructiveHint, true, name);
      assert.notEqual(annotations.idempotentHint, true, name);
    }
    for (const name of ["crud.get", "crud.list", "crud.listByView"]) {
      assert.notEqual((tools[name] as Tool).annotations?.destructiveHint, true, name);
      assert.notEqual((tools[name] as Tool).annotations?.idempotentHint, true, name);
    }
  });
});

describe("listTools: extension arguments (appear only with the extension)", () => {
  test("Relationships adds expand to get and list", async () => {
    const tools = byName(await createMcpTools(serverWith([extension("relationships")])).listTools());
    assert.deepEqual((tools["crud.get"] as Tool).inputSchema.properties["expand"]?.anyOf, [{ type: "string" }, { type: "array", items: { type: "string" } }]);
    assert.ok("expand" in (tools["crud.list"] as Tool).inputSchema.properties);
    assert.ok(!("expand" in (tools["crud.create"] as Tool).inputSchema.properties));
    assert.ok(!("ifMatch" in (tools["crud.patch"] as Tool).inputSchema.properties));
  });

  test("Metadata adds ifMatch to patch, replace and delete", async () => {
    const tools = byName(await createMcpTools(serverWith([extension("metadata")])).listTools());
    for (const name of ["crud.patch", "crud.replace", "crud.delete"]) assert.equal((tools[name] as Tool).inputSchema.properties["ifMatch"]?.type, "string", name);
    for (const name of ["crud.get", "crud.list", "crud.create", "crud.clone"]) assert.ok(!("ifMatch" in (tools[name] as Tool).inputSchema.properties), name);
    assert.ok(!("expand" in (tools["crud.get"] as Tool).inputSchema.properties));
  });

  test("Views adds crud.listByView with view and viewParams, after crud.list, and crud.views.* (MCP_VIEWS_TOOLS) at the end", async () => {
    const tools = await createMcpTools(serverWith([extension("views")])).listTools();
    assert.deepEqual(tools.map((tool) => tool.name), [
      "crud.get", "crud.list", "crud.listByView", "crud.create", "crud.clone", "crud.patch", "crud.replace", "crud.delete",
      "crud.views.get", "crud.views.list", "crud.views.create", "crud.views.clone", "crud.views.patch", "crud.views.replace", "crud.views.delete",
    ]);
    const view = byName(tools)["crud.listByView"] as Tool;
    assert.deepEqual(argumentsOf(view), ["collection", "cursor", "fields", "limit", "offset", "page", "query", "sort", "view", "viewParams"]);
    assert.deepEqual([...view.inputSchema.required].sort(), ["collection", "view"]);
    assert.equal(view.inputSchema.properties["viewParams"]?.type, "object");
  });

  test("an extension that adds no tool argument changes nothing", async () => {
    const base = await createMcpTools(serverWith()).listTools();
    assert.deepEqual((await createMcpTools(serverWith([extension("async")])).listTools()), base);
  });
});

describe("listTools: Collection tools (MCP_COLLECTION_TOOLS)", () => {
  test("collectionTools adds one tool per operation, without the collection argument", async () => {
    const tools = await createMcpTools(serverWith(), { collectionTools: ["orders"] }).listTools();
    const names = tools.map((tool) => tool.name);
    assert.deepEqual(names, [...BASE_TOOLS, ...BASE_TOOLS.map((name) => name.replace("crud.", "orders."))]);
    const generic = byName(tools);
    for (const name of BASE_TOOLS) {
      const specific = generic[name.replace("crud.", "orders.")] as Tool;
      const original = generic[name] as Tool;
      assert.deepEqual(argumentsOf(specific), argumentsOf(original).filter((argument) => argument !== "collection"), specific.name);
      assert.deepEqual(specific.inputSchema.required, original.inputSchema.required.filter((argument) => argument !== "collection"), specific.name);
      assert.deepEqual(specific.annotations, original.annotations, specific.name);
      assert.ok(specific.description.includes("orders"), specific.name);
      assert.ok(!specific.description.includes("\n"), specific.name);
    }
  });

  test("several Collections keep the given order; duplicates count once", async () => {
    const names = (await createMcpTools(serverWith(), { collectionTools: ["orders", "users", "orders"] }).listTools()).map((tool) => tool.name);
    assert.equal(names.length, 21);
    assert.deepEqual(names.slice(7, 9), ["orders.get", "orders.list"]);
    assert.deepEqual(names.slice(14, 16), ["users.get", "users.list"]);
  });

  test("Collection tools follow the extensions of the Server", async () => {
    const names = (await createMcpTools(serverWith([extension("views"), extension("metadata")]), { collectionTools: ["orders"] }).listTools()).map((tool) => tool.name);
    assert.ok(names.includes("orders.listByView"));
    const tools = byName(await createMcpTools(serverWith([extension("metadata")]), { collectionTools: ["orders"] }).listTools());
    assert.ok("ifMatch" in (tools["orders.patch"] as Tool).inputSchema.properties);
    assert.ok(!("collection" in (tools["orders.patch"] as Tool).inputSchema.properties));
  });

  test("a Collection name that cannot be part of a tool name is a configuration error", () => {
    for (const bad of ["", "a b", "orders/@views", "@schema", "a.b"]) assert.throws(() => createMcpTools(serverWith(), { collectionTools: [bad] }), /collectionTools/, bad);
  });

  test("a Collection whose tool names exceed the MCP limit of 128 characters: configuration error", async () => {
    // `.replace`, `.create` and `.delete` are the longest suffixes (7 characters) of a Base Server.
    assert.equal((await createMcpTools(serverWith(), { collectionTools: ["a".repeat(120)] }).listTools()).length, 14);
    assert.throws(() => createMcpTools(serverWith(), { collectionTools: ["a".repeat(121)] }), /collectionTools.*128/);
    // With Views, `.listByView` (10 characters) is the longest.
    assert.throws(() => createMcpTools(serverWith([extension("views")]), { collectionTools: ["a".repeat(118)] }), /collectionTools.*128/);
    assert.equal((await createMcpTools(serverWith([extension("views")]), { collectionTools: ["a".repeat(117)] }).listTools()).length, 23);
  });

  test("a Collection called crud would shadow the generic tools: configuration error", () => {
    assert.throws(() => createMcpTools(serverWith(), { collectionTools: ["crud"] }), /collectionTools/);
  });
});

describe("capabilities (MCP_EXTENSION_ID, MCP_SPEC_RANGES)", () => {
  test("a Base Server declares tools and the extension with its specs", () => {
    assert.deepEqual(createMcpTools(serverWith()).capabilities(), { tools: {}, extensions: { "dev.lingodata/crud": { specs: { base: "0.2.0" } } } });
  });

  test("specs hold the highest supported version of each specification", () => {
    const server = serverWith([extension("relationships", ["0.1.0", "0.1.4", "0.1.10"]), extension("metadata")], { base: ["0.2.0", "0.2.1"] });
    assert.deepEqual(createMcpTools(server).capabilities().extensions[MCP_EXTENSION_ID].specs, { base: "0.2.1", relationships: "0.1.10", metadata: "0.1.0" });
  });

  test("the result is a fresh object each call", () => {
    const mcp = createMcpTools(serverWith());
    const first = mcp.capabilities();
    first.extensions[MCP_EXTENSION_ID].specs["base"] = "9.9.9";
    assert.equal(mcp.capabilities().extensions[MCP_EXTENSION_ID].specs["base"], "0.2.0");
  });

  test("is plain JSON", () => {
    const capabilities = createMcpTools(serverWith([extension("views")])).capabilities();
    assert.deepEqual(JSON.parse(JSON.stringify(capabilities)), capabilities);
  });
});
