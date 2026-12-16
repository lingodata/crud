import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assert, harness } from "../../../test-support/harness.ts";
import { ID_KEY, type ExecCtx, type PrimitiveRequest, type PrimitiveResult, type ProviderTx, type Resource } from "@crud-api/core";
import type { Document, MongoClient } from "mongodb";
import { createMongoProvider, setupMongoDatabase, type MongoProvider } from "../src/index.ts";
import { validatorSchema } from "../src/schema.ts";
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
  const all = await client
    .db(database)
    .collection(collection)
    .listIndexes()
    .toArray()
    .catch((error: { code?: number }) => (error.code === 26 ? [] : Promise.reject(error))); // NamespaceNotFound: no collection yet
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

const INDEX_COMMAND = 'db.getCollection("@operations").createIndex({"expiresAt":1}, {"name":"crud_expiresAt"})';

integration(`D322: setupMongoDatabase creates the index, then adds nothing; a dry run creates nothing${suffix}`, async () => {
  const client = await connect();
  try {
    const db = client.db(freshDatabase(client));
    const dry = await setupMongoDatabase(db, { dryRun: true });
    assert.deepEqual(dry, { added: [], missing: [{ kind: "index", target: "@operations.crud_expiresAt", command: INDEX_COMMAND }], conflicts: [] });
    assert.deepEqual(await indexes(client, db.databaseName, "@operations"), []);
    const first = await setupMongoDatabase(db);
    assert.deepEqual(first.added, first.missing);
    assert.equal(first.added.length, 1);
    assert.deepEqual(await indexes(client, db.databaseName, "@operations"), [{ name: "crud_expiresAt", key: { expiresAt: 1 } }]);
    assert.deepEqual(await setupMongoDatabase(db), { added: [], missing: [], conflicts: [] });
  } finally {
    await cleanup(client);
  }
});

integration(`D322: setupMongoDatabase takes a TTL index on expiresAt, reports an index named crud_expiresAt with another key${suffix}`, async () => {
  const client = await connect();
  try {
    const ttl = client.db(freshDatabase(client));
    await ttl.collection("@operations").createIndex({ expiresAt: 1 }, { name: "ttl", expireAfterSeconds: 60 });
    assert.deepEqual(await setupMongoDatabase(ttl), { added: [], missing: [], conflicts: [] });

    const taken = client.db(freshDatabase(client));
    await taken.collection("@operations").createIndex({ status: 1 }, { name: "crud_expiresAt" });
    const result = await setupMongoDatabase(taken);
    assert.deepEqual(result, { added: [], missing: [], conflicts: [{ target: "@operations.crud_expiresAt", found: '{"status":1}', expected: '{"expiresAt":1}' }] });
    assert.deepEqual(await indexes(client, taken.databaseName, "@operations"), [{ name: "crud_expiresAt", key: { status: 1 } }]);
  } finally {
    await cleanup(client);
  }
});

integration(`D322: setupMongoDatabase reports a validator that diverged from its @schema Resource and leaves it${suffix}`, async () => {
  const client = await connect();
  try {
    const db = client.db(freshDatabase(client));
    const schema = { type: "object", properties: { title: { type: "string", dbType: "string" } } };
    await db.createCollection("books", { validator: { $jsonSchema: validatorSchema(schema), $comment: { _id: "books", schema } } });
    await db.createCollection("mine", { validator: { $jsonSchema: { bsonType: "object", required: ["x"] } } }); // no @schema Resource: not the provider's
    assert.deepEqual((await setupMongoDatabase(db)).conflicts, []);
    const edited = { bsonType: "object", properties: { title: { bsonType: ["int", "null"] } } };
    await db.command({ collMod: "books", validator: { $jsonSchema: edited, $comment: { _id: "books", schema } } });
    const { conflicts } = await setupMongoDatabase(db);
    assert.deepEqual(conflicts, [{ target: "books.validator", found: JSON.stringify(edited), expected: JSON.stringify(validatorSchema(schema)) }]);
    const [info] = await db.listCollections({ name: "books" }).toArray();
    assert.deepEqual((info as { options: Document }).options.validator.$jsonSchema, edited);
  } finally {
    await cleanup(client);
  }
});

const CLI = fileURLToPath(new URL("../bin/crud-api-mongodb.mjs", import.meta.url));

/** Runs the CLI with node against the test server. */
function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("node", ["--conditions=@crud-api/source", CLI, ...args], { env: { ...process.env, MONGODB_URL: process.env.CRUD_MONGODB_URL ?? "", ...env } }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : ((error as { code?: number }).code ?? null), stdout, stderr });
    });
  });
}

integration(`D322: the CLI prints the command of a dry run, adds, then adds nothing${suffix}`, async () => {
  const client = await connect();
  try {
    const database = freshDatabase(client);
    const dry = await cli(["setup", "--db", database, "--dry-run"]);
    assert.equal(dry.code, 0, dry.stderr);
    assert.ok(dry.stdout.includes(INDEX_COMMAND), dry.stdout);
    assert.deepEqual(await indexes(client, database, "@operations"), []);
    const added = await cli(["setup", "--db", database]);
    assert.equal(added.code, 0, added.stderr);
    assert.match(added.stdout, /got 1 item\(s\)/);
    assert.match((await cli(["setup", "--db", database])).stdout, /nothing was added/);
    assert.equal((await cli(["setup"])).code, 2); // no database in the URL nor --db
    assert.equal((await cli(["setup", "--db"])).code, 2);
    assert.equal((await cli(["setup", "--nope"])).code, 2);
    assert.equal((await cli(["nope"])).code, 2);
  } finally {
    await cleanup(client);
  }
});
