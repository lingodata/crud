import { assert, harness } from "../../../test-support/harness.ts";
import { createNotionProvider } from "../src/index.ts";
import { FakeNotion } from "./fake/notion.ts";
import { provisionFor } from "./notebooks-provider.ts";

// D294: the notebooks' Server provisions the database of a data Collection from the first POST of Resources into it.

const { test } = harness(import.meta.url);

test("a POST of Resources into a missing data Collection provisions it with typed properties; other requests do nothing (D294)", async () => {
  const fake = new FakeNotion();
  const provider = await createNotionProvider({ token: "t", parent: fake.createRootPage(), fetch: fake.fetch, requestsPerSecond: 10_000, implicitCollections: true, testing: true });
  const post = (path: string, body: unknown): Request => new Request(`http://127.0.0.1${path}`, { method: "POST", body: JSON.stringify(body) });
  const typesOf = (title: string): Record<string, string> | undefined => {
    const dataSource = [...fake.dataSources.values()].find((candidate) => candidate.title === title);
    return dataSource === undefined ? undefined : Object.fromEntries([...dataSource.properties.values()].map((property) => [property.name, property.type]));
  };
  await provisionFor(provider, post("/items", [{ n: 1, s: "x", when: { $plaindate: "2026-01-01" } }, { n: 2, tags: ["a"] }]));
  assert.deepEqual({ n: typesOf("items")?.n, s: typesOf("items")?.s, when: typesOf("items")?.when, tags: typesOf("items")?.tags }, { n: "number", s: "rich_text", when: "date", tags: "multi_select" });
  // An existing Collection, a system Collection, an item path, another method and a body that is no Resource do nothing.
  await provisionFor(provider, post("/items", { other: true }));
  assert.equal(typesOf("items")?.other, undefined);
  await provisionFor(provider, post("/@schema", { _id: "x" }));
  await provisionFor(provider, post("/notes/1", { a: 1 }));
  await provisionFor(provider, new Request("http://127.0.0.1/notes", { method: "PUT", body: "{}" }));
  await provisionFor(provider, post("/notes", "text"));
  assert.equal(typesOf("notes"), undefined);
  assert.equal(typesOf("@schema"), undefined);
});
