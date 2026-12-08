import { assert, harness } from "../../../test-support/harness.ts";
import { conformance } from "@crud-api/mongodb";
import { close, connect, dropDatabases, freshDatabase, skipReason } from "./support.ts";

const { test } = harness(import.meta.url);
const integration = skipReason === undefined ? test : test.skip;

test("mongodb declares the CRUD Base spec for the MongoDB provider", () => {
  assert.equal(conformance.spec, "crud-base");
  assert.equal(conformance.version, "0.2.0");
  assert.equal(conformance.provider, "@crud-api/mongodb");
  assert.deepEqual(conformance.extensions, ["metadata", "relationships", "schema", "views", "async"]);
  assert.ok(Object.isFrozen(conformance));
});

integration(`mongodb server is reachable and a fresh database takes a document${skipReason === undefined ? "" : ` (${skipReason})`}`, async () => {
  const client = await connect();
  try {
    assert.equal((await client.db().admin().command({ ping: 1 })).ok, 1);
    const items = client.db(freshDatabase(client)).collection<{ _id: string; n: number }>("items");
    await items.insertOne({ _id: "a", n: 1 });
    assert.deepEqual(await items.findOne({}), { _id: "a", n: 1 });
  } finally {
    await dropDatabases(client);
    await close();
  }
});
