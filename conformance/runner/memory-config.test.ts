import { assert, harness } from "../../test-support/harness.ts";
import { memoryProviderFor } from "./memory-config.ts";

const { test } = harness(import.meta.url);

test("ownSchema: false is memory's default, honoured by leaving it out (S112)", async () => {
  const provider = memoryProviderFor({ ownSchema: false });
  assert.equal(provider.schema, undefined);
  const withHooks = memoryProviderFor({ ownSchema: false, schema: { ownSchema: {} } });
  assert.equal(await withHooks.schema?.ownSchema("orders", {}), false);
});

test("ownSchema: false with Collections of a schema of their own is a bug of the case (S112)", () => {
  assert.throws(() => memoryProviderFor({ ownSchema: false, schema: { ownSchema: { orders: { total: "integer" } } } }), /contradicts/);
  assert.throws(() => memoryProviderFor({ ownSchema: true }), /options\.provider\.ownSchema must be false/);
});

test("collections.<slug>.atomic: false is memory's default, a Collection whose writes on several Resources are not atomic", async () => {
  const provider = memoryProviderFor({ collections: { items: { atomic: false } } });
  assert.equal((await provider.collection("items", {}))?.atomic, false);
});
