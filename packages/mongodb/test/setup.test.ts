import { assert, harness } from "../../../test-support/harness.ts";
import { ID_KEY, type ExecCtx, type PrimitiveRequest, type PrimitiveResult, type ProviderTx, type Resource } from "@crud-api/core";
import type { Document, MongoClient } from "mongodb";
import { createMongoProvider, type MongoProvider } from "../src/index.ts";
import { cleanup, close, connect, freshDatabase, skipReason } from "./support.ts";

const { test } = harness(import.meta.url);
const integration = skipReason === undefined ? test : test.skip;
const suffix = skipReason === undefined ? "" : ` (${skipReason})`;

/** Whether the server of `CRUD_MONGODB_URL` runs transactions (a replica set or `mongos`), asked with `hello`. */
async function replicaSet(): Promise<boolean> {
  const client = await connect();
  try {
    const hello = await client.db("admin").command({ hello: 1 });
    return typeof hello.setName === "string" || hello.msg === "isdbgrid";
  } finally {
    await close();
  }
}

const replicaSetSkip = skipReason ?? ((await replicaSet()) ? undefined : "needs a replica set");
const onReplicaSet = replicaSetSkip === undefined ? test : test.skip;

const ctx = (): ExecCtx => ({ warn: () => {} });

async function run(io: MongoProvider | ProviderTx, request: PrimitiveRequest): Promise<PrimitiveResult> {
  const c = ctx();
  return io.execute(io.prepare(request, c), c);
}

const insert = (io: MongoProvider | ProviderTx, collection: string, resources: Resource[]) => run(io, { kind: "insert", collection, key: ID_KEY, resources });

async function fresh(): Promise<{ client: MongoClient; database: string; provider: MongoProvider }> {
  const client = await connect();
  const database = freshDatabase(client);
  return { client, database, provider: await createMongoProvider({ client, database }) };
}

/** The indexes of `collection` but `_id_`, by name, with their key and TTL. */
async function indexes(client: MongoClient, database: string, collection: string): Promise<Document[]> {
  const all = await client.db(database).collection(collection).listIndexes().toArray();
  return all.filter((index) => index.name !== "_id_").map(({ name, key, expireAfterSeconds }) => ({ name, key, ...(expireAfterSeconds === undefined ? {} : { expireAfterSeconds }) }));
}

integration(`D322: the first @operations insert creates the expiresAt index, once${suffix}`, async () => {
  const { client, database, provider } = await fresh();
  try {
    await insert(provider, "items", [{ _id: "i" }]);
    assert.deepEqual(await indexes(client, database, "items"), []); // data Collections are left alone
    await insert(provider, "@operations", [{ _id: "op1", status: "pending", expiresAt: 1_000 }]);
    assert.deepEqual(await indexes(client, database, "@operations"), [{ name: "crud_expiresAt", key: { expiresAt: 1 } }]);
    await insert(provider, "@operations", [{ _id: "op2", status: "pending", expiresAt: 2_000 }]);
    const again = await createMongoProvider({ client, database });
    await insert(again, "@operations", [{ _id: "op3", status: "pending", expiresAt: 3_000 }]);
    assert.deepEqual(await indexes(client, database, "@operations"), [{ name: "crud_expiresAt", key: { expiresAt: 1 } }]);
    assert.equal(await client.db(database).collection("@operations").countDocuments(), 3);
  } finally {
    await cleanup(client);
  }
});

integration(`D322: a user's TTL index on expiresAt counts, no second index${suffix}`, async () => {
  const { client, database, provider } = await fresh();
  try {
    await client.db(database).collection("@operations").createIndex({ expiresAt: -1, status: 1 }, { name: "mine" });
    await insert(provider, "@operations", [{ _id: "op1", status: "pending", expiresAt: 1_000 }]);
    assert.deepEqual(await indexes(client, database, "@operations"), [{ name: "mine", key: { expiresAt: -1, status: 1 } }]);

    const other = freshDatabase(client);
    await client.db(other).collection("@operations").createIndex({ expiresAt: 1 }, { name: "ttl", expireAfterSeconds: 3600 });
    await insert(await createMongoProvider({ client, database: other }), "@operations", [{ _id: "op1", expiresAt: 1_000 }]);
    assert.deepEqual(await indexes(client, other, "@operations"), [{ name: "ttl", key: { expiresAt: 1 }, expireAfterSeconds: 3600 }]);
  } finally {
    await cleanup(client);
  }
});

onReplicaSet(`D322: inside a transaction the index is created outside it, the insert commits${replicaSetSkip === undefined ? "" : ` (${replicaSetSkip})`}`, async () => {
  const { client, database, provider } = await fresh();
  try {
    assert.equal(typeof provider.transaction, "function");
    await (provider.transaction as NonNullable<MongoProvider["transaction"]>)(async (tx) => void (await insert(tx, "@operations", [{ _id: "op1", status: "pending", expiresAt: 1_000 }])), {});
    assert.deepEqual(await indexes(client, database, "@operations"), [{ name: "crud_expiresAt", key: { expiresAt: 1 } }]);
    assert.equal(await client.db(database).collection("@operations").countDocuments(), 1);
  } finally {
    await cleanup(client);
  }
});
