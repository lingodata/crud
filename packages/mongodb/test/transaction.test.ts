import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError, ID_KEY, type ExecCtx, type PrimitiveRequest, type PrimitiveResult, type ProviderTx, type Resource } from "@crud-api/core";
import { condition } from "@unquery/core";
import { MongoError, type ClientSession, type Db, type MongoClient } from "mongodb";
import { createMongoProvider, type MongoProvider, type MongoProviderOptions } from "../src/index.ts";
import { transactionOf as transactionWith, type TransactionDeps, type TxScope, type TxState } from "../src/transaction.ts";
import { cleanup, close, connect, freshDatabase, skipReason } from "./support.ts";

const { test } = harness(import.meta.url);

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

const deployment = skipReason === undefined ? ((await replicaSet()) ? "replica set" : "standalone") : undefined;
const replicaSetSkip = skipReason ?? (deployment === "replica set" ? undefined : "needs a replica set");
const standaloneSkip = skipReason ?? (deployment === "standalone" ? undefined : "needs a standalone server");
const onReplicaSet = replicaSetSkip === undefined ? test : test.skip;
const onStandalone = standaloneSkip === undefined ? test : test.skip;
const rs = replicaSetSkip === undefined ? "" : ` (${replicaSetSkip})`;
const sa = standaloneSkip === undefined ? "" : ` (${standaloneSkip})`;

const CHANGED = "mongodb provider: the data changed outside the transaction while it ran; rolled back";

const ctx = (): ExecCtx => ({ warn: () => {} });

async function run(io: MongoProvider | ProviderTx, request: PrimitiveRequest): Promise<PrimitiveResult> {
  const c = ctx();
  return io.execute(io.prepare(request, c), c);
}

const insert = (io: MongoProvider | ProviderTx, collection: string, resources: Resource[]) => run(io, { kind: "insert", collection, key: ID_KEY, resources });
const replace = (io: MongoProvider | ProviderTx, collection: string, id: string, resource: Resource) => run(io, { kind: "replace", collection, key: ID_KEY, id, resource });

async function byIds(io: MongoProvider | ProviderTx, collection: string, ids: string[]): Promise<Resource[]> {
  const result = await run(io, { kind: "findByIds", collection, key: ID_KEY, ids, projection: null });
  return result.kind === "findByIds" ? result.resources : [];
}

/** Every Resource of `collection` by `n` (a sorted `find`: its statistics pass and its data read). */
async function all(io: MongoProvider | ProviderTx, collection: string): Promise<Resource[]> {
  const result = await run(io, { kind: "find", collection, key: ID_KEY, filter: null, sort: [{ path: ["n"], direction: "asc" }, { path: ["_id"], direction: "asc" }], page: { kind: "offset", offset: 0, limit: null }, projection: null, count: false });
  return result.kind === "find" ? result.resources : [];
}

async function fresh(options: Partial<MongoProviderOptions> = {}): Promise<{ client: MongoClient; provider: MongoProvider }> {
  const client = await connect();
  const provider = await createMongoProvider({ client, database: freshDatabase(client), ...options });
  return { client, provider };
}

function transactionOf(provider: MongoProvider): NonNullable<MongoProvider["transaction"]> {
  assert.equal(typeof provider.transaction, "function");
  return provider.transaction as NonNullable<MongoProvider["transaction"]>;
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("expected a rejection");
}

/** A promise resolved from outside. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

// ---------------------------------------------------------------------------------------------------------------
// Pure: the session lifecycle of `transactionOf`, with a stub session (no server).

/** A driver error carrying `label`. */
function labelled(label: string, code?: number): MongoError {
  const error = new MongoError(label);
  error.addErrorLabel(label);
  if (code !== undefined) error.code = code;
  return error;
}

interface Stub {
  readonly calls: string[];
  readonly deps: TransactionDeps;
  /** The state `execute` saw last. */
  state?: TxState;
}

/** `transactionOf`'s dependencies over a stub session: `commits` are thrown by successive commits, then commits succeed. */
function stub(commits: unknown[], extra: Partial<TransactionDeps> = {}, execute?: (scope: TxScope) => void): Stub {
  const calls: string[] = [];
  let inTransaction = false;
  const session = {
    startTransaction: () => void (calls.push("start"), (inTransaction = true)),
    commitTransaction: async () => {
      calls.push("commit");
      const error = commits.shift();
      if (error !== undefined) throw error;
      inTransaction = false;
    },
    abortTransaction: async () => void (calls.push("abort"), (inTransaction = false)),
    endSession: async () => void calls.push("end"),
    inTransaction: () => inTransaction,
  } as unknown as ClientSession;
  const result: Stub = {
    calls,
    deps: {
      client: { startSession: () => session } as unknown as MongoClient,
      db: {} as Db,
      prepare: (request) => ({ request }),
      execute: async (prepared, _ctx, scope) => {
        result.state = scope.state;
        execute?.(scope);
        return { kind: "insert", resources: [] };
      },
      exists: async () => true,
      info: (slug) => ({ slug, key: ID_KEY }) as never,
      ...extra,
    },
  };
  return result;
}

const INSERT = { request: { kind: "insert", collection: "items", key: ID_KEY, resources: [] } } as const;

test("transaction (stub): an unknown commit result is committed again, at most 3 attempts", async () => {
  const unknown = (): MongoError => labelled("UnknownTransactionCommitResult");
  const twice = stub([unknown(), unknown()]);
  assert.equal(await transactionWith(twice.deps)(async () => "value", {}), "value");
  assert.deepEqual(twice.calls, ["start", "commit", "commit", "commit", "end"]);

  const last = unknown();
  const thrice = stub([unknown(), unknown(), last]);
  assert.equal(await caught(transactionWith(thrice.deps)(async () => "value", {})), last);
  assert.deepEqual(thrice.calls, ["start", "commit", "commit", "commit", "end"]); // no abort after a commit attempt

  const other = labelled("TransientTransactionError", 251);
  const once = stub([other]);
  assert.equal(await caught(transactionWith(once.deps)(async () => "value", {})), other); // not code 112: as it is
  assert.deepEqual(once.calls, ["start", "commit", "end"]);

  const conflict = stub([labelled("TransientTransactionError", 112)]);
  const error = await caught(transactionWith(conflict.deps)(async () => "value", {}));
  assert.ok(error instanceof Error && !(error instanceof MongoError));
  assert.equal(error.message, CHANGED);
});

test("transaction (stub): a pending schema write aborts the transaction, then commitSchema runs (D199)", async () => {
  const READ = { request: { kind: "findByIds", collection: "items", key: ID_KEY, ids: [], projection: null } } as const;
  const entry = (resource = true) => ({ existed: true, jsonSchema: {}, ...(resource ? { resource: { _id: "items" } } : {}) });
  const pending = ({ state }: { state: TxState }): void => void state.pendingSchema.set("items", entry());

  const without = stub([], {}, pending);
  const error = await caught(transactionWith(without.deps)(async (tx) => void (await tx.execute(READ, ctx())), {}));
  assert.equal((error as Error).message, "own schema: no commitSchema");
  assert.deepEqual(without.calls, ["start", "abort", "end"]);

  const failure = new Error("collMod failed");
  const failing = stub([], { commitSchema: async () => Promise.reject(failure) }, pending);
  assert.equal(await caught(transactionWith(failing.deps)(async (tx) => void (await tx.execute(READ, ctx())), {})), failure);
  assert.deepEqual(failing.calls, ["start", "abort", "end"]); // aborted once, before the command

  let applied: TxState | undefined;
  const applying = stub([], { commitSchema: async (state) => void (applied = state) }, pending);
  assert.equal(await transactionWith(applying.deps)(async (tx) => (await tx.execute(READ, ctx()), "value"), {}), "value");
  assert.equal(applied?.pendingSchema.size, 1);
  assert.deepEqual(applying.calls, ["start", "abort", "end"]); // never committed: the transaction holds nothing to keep
});

test("transaction (stub): a pending schema write with any other change is UNSUPPORTED (SCHEMA_SOURCE_APPLY)", async () => {
  const READ = { request: { kind: "findByIds", collection: "items", key: ID_KEY, ids: [], projection: null } } as const;
  const entry = { existed: true, jsonSchema: {}, resource: { _id: "items" } };
  const refused = async (s: Stub, fn: (tx: ProviderTx) => Promise<void>): Promise<void> => {
    const error = await caught(transactionWith(s.deps)(fn, {}));
    assert.ok(error instanceof CrudError, String(error));
    assert.equal(error.code, "UNSUPPORTED");
    assert.equal(error.rule, "SCHEMA_SOURCE_APPLY");
    assert.deepEqual(s.calls, ["start", "abort", "end"]);
  };
  const applied: string[] = [];
  const commitSchema = async (): Promise<void> => void applied.push("applied");
  // Another write.
  await refused(stub([], { commitSchema }, ({ state }) => void state.pendingSchema.set("items", { ...entry })), async (tx) => void (await tx.execute(INSERT, ctx())));
  // Two Collections.
  const two = ({ state }: { state: TxState }): void => {
    state.pendingSchema.set("items", { ...entry });
    state.pendingSchema.set("others", { ...entry, resource: { _id: "others" } });
  };
  await refused(stub([], { commitSchema }, two), async (tx) => void (await tx.execute(READ, ctx())));
  // The validator without its `@schema` Resource.
  await refused(stub([], { commitSchema }, ({ state }) => void state.pendingSchema.set("items", { existed: true, jsonSchema: {} })), async (tx) => void (await tx.execute(READ, ctx())));
  // The creation of another collection (the one of the schema is allowed: the command creates it).
  const db = { collection: () => ({ insertOne: async () => ({}), deleteOne: async () => ({}) }) } as unknown as Db;
  const creating = (): Stub => stub([], { commitSchema, db, exists: async () => false }, ({ state }) => void state.pendingSchema.set("items", { ...entry, existed: false }));
  await refused(creating(), async (tx) => {
    await tx.createCollection?.("others", {});
    await tx.execute(READ, ctx());
  });
  assert.deepEqual(applied, []);
  const own = creating();
  await transactionWith(own.deps)(async (tx) => {
    await tx.createCollection?.("items", {});
    await tx.execute(READ, ctx());
  }, {});
  assert.deepEqual(applied, ["applied"]);
  assert.deepEqual(own.calls, ["start", "abort", "end"]);
});

test("transaction (stub): a write execute kept for the end (deferred) is not a write", async () => {
  const s = stub([], {}, (scope) => void ((scope as TxScope).deferred = true));
  await transactionWith(s.deps)(async (tx) => {
    await tx.execute(INSERT, ctx());
    assert.equal(s.state?.wrote, false);
  }, {});
});

test("transaction (stub): wrote is set only once a write succeeded", async () => {
  const failure = new Error("write failed");
  let fail = true;
  const s = stub([], {}, () => {
    if (fail) throw failure;
  });
  await transactionWith(s.deps)(async (tx) => {
    assert.equal(await caught(tx.execute(INSERT, ctx())), failure);
    assert.equal(s.state?.wrote, false);
    fail = false;
    await tx.execute({ request: { kind: "findByIds", collection: "items", key: ID_KEY, ids: [], projection: null } }, ctx());
    assert.equal(s.state?.wrote, false); // a read
    await tx.execute(INSERT, ctx());
    assert.equal(s.state?.wrote, true);
  }, {});
});

onReplicaSet(`transaction: writes are invisible outside until the commit, visible to the transaction${rs}`, async () => {
  const { client, provider } = await fresh();
  try {
    assert.equal(provider.capabilities().transactions, true);
    await insert(provider, "items", [{ _id: "old", n: 1 }]);
    const value = await transactionOf(provider)(async (tx) => {
      await insert(tx, "items", [{ _id: "a", n: 2 }, { _id: "b", n: 3 }]);
      await replace(tx, "items", "old", { n: 0 });
      // Inside: its own writes, through findByIds and find (both of find's reads in the session).
      assert.deepEqual(await byIds(tx, "items", ["old", "a", "b"]), [{ _id: "old", n: 0 }, { _id: "a", n: 2 }, { _id: "b", n: 3 }]);
      assert.deepEqual(await all(tx, "items"), [{ _id: "old", n: 0 }, { _id: "a", n: 2 }, { _id: "b", n: 3 }]);
      // Outside: what was committed.
      assert.deepEqual(await byIds(provider, "items", ["old", "a", "b"]), [{ _id: "old", n: 1 }]);
      assert.deepEqual(await all(provider, "items"), [{ _id: "old", n: 1 }]);
      return "done";
    }, {});
    assert.equal(value, "done");
    assert.deepEqual(await all(provider, "items"), [{ _id: "old", n: 0 }, { _id: "a", n: 2 }, { _id: "b", n: 3 }]);
  } finally {
    await cleanup(client);
  }
});

onReplicaSet(`transaction: a filter reads in the session, and stays exact over the transaction's own writes of another numeric type (D224)${rs}`, async () => {
  const { client, provider } = await fresh();
  try {
    await insert(provider, "items", [{ _id: "a", n: 1 }, { _id: "b", n: 2 }]);
    const byFilter = async (io: MongoProvider | ProviderTx, operand: unknown): Promise<unknown[]> => {
      const result = await run(io, { kind: "find", collection: "items", key: ID_KEY, filter: condition(["n"], "gte", operand), sort: [], page: { kind: "offset", offset: 0, limit: null }, projection: null, count: false });
      return result.kind === "find" ? result.resources.map((resource) => resource._id) : [];
    };
    await transactionOf(provider)(async (tx) => {
      await insert(tx, "items", [{ _id: "c", n: 3n }]); // `n` now mixes number and bigint, inside the transaction only
      assert.deepEqual(await byFilter(tx, 1), ["a", "b"]); // the long never matches a number
      assert.deepEqual(await byFilter(tx, 1n), ["c"]); // the transaction's own write is seen
      assert.deepEqual(await byFilter(provider, 1n), []); // outside, the uncommitted bigint is not seen
    }, {});
    assert.deepEqual(await byFilter(provider, 1n), ["c"]); // committed: seen by every read
    assert.deepEqual(await byFilter(provider, 1), ["a", "b"]);
  } finally {
    await cleanup(client);
  }
});

onReplicaSet(`transaction: fn throwing rolls back every write and an implicit createCollection${rs}`, async () => {
  const { client, provider } = await fresh();
  try {
    await insert(provider, "items", [{ _id: "old", n: 1 }]);
    const boom = new Error("boom");
    let calls = 0;
    const error = await caught(
      transactionOf(provider)(async (tx) => {
        calls += 1;
        const info = await (tx.createCollection as NonNullable<ProviderTx["createCollection"]>)("fresh", {});
        assert.equal(info.slug, "fresh");
        // Created inside the transaction: visible only to it.
        assert.equal(await provider.collection("fresh", {}), null);
        assert.deepEqual(await provider.listCollections?.({}), ["items"]);
        await insert(tx, "fresh", [{ _id: "f", n: 1 }]);
        await insert(tx, "items", [{ _id: "a", n: 2 }]);
        await run(tx, { kind: "remove", collection: "items", key: ID_KEY, ids: ["old"] });
        assert.deepEqual(await byIds(tx, "fresh", ["f"]), [{ _id: "f", n: 1 }]);
        throw boom;
      }, {}),
    );
    assert.equal(error, boom);
    assert.equal(calls, 1);
    assert.equal(await provider.collection("fresh", {}), null);
    assert.deepEqual(await provider.listCollections?.({}), ["items"]);
    assert.deepEqual(await all(provider, "items"), [{ _id: "old", n: 1 }]);
  } finally {
    await cleanup(client);
  }
});

onReplicaSet(`transaction: createCollection commits an empty Collection, and keeps an existing one${rs}`, async () => {
  const { client, provider } = await fresh();
  try {
    await insert(provider, "items", [{ _id: "old", n: 1 }]);
    await transactionOf(provider)(async (tx) => {
      const create = tx.createCollection as NonNullable<ProviderTx["createCollection"]>;
      assert.equal((await create("made", {})).slug, "made");
      assert.equal((await create("made", {})).slug, "made"); // twice in one transaction
      assert.equal((await create("items", {})).slug, "items"); // exists: nothing to create
    }, {});
    assert.equal((await provider.collection("made", {}))?.slug, "made");
    assert.deepEqual(await all(provider, "made"), []);
    assert.deepEqual(await all(provider, "items"), [{ _id: "old", n: 1 }]);
  } finally {
    await cleanup(client);
  }
});

onReplicaSet(`transaction: two transactions writing the same _id, the loser fails and the winner's data stays${rs}`, async () => {
  const { client, provider } = await fresh();
  try {
    await provider.createCollection?.("items", {});
    const transaction = transactionOf(provider);
    const written = deferred();
    const lost = deferred();
    let loserCalls = 0;
    const winner = transaction(async (tx) => {
      await insert(tx, "items", [{ _id: "x", by: "winner" }]);
      written.resolve();
      await lost.promise; // commits only once the loser failed
    }, {});
    await written.promise;
    const error = await caught(
      transaction(async (tx) => {
        loserCalls += 1;
        try {
          await insert(tx, "items", [{ _id: "x", by: "loser" }, { _id: "y", by: "loser" }]);
        } finally {
          lost.resolve();
        }
      }, {}),
    );
    await winner;
    assert.ok(error instanceof Error && !(error instanceof CrudError), `expected a plain Error, got ${String(error)}`);
    assert.equal((error as Error).message, CHANGED);
    assert.equal(loserCalls, 1); // fn never runs again
    assert.deepEqual(await byIds(provider, "items", ["x", "y"]), [{ _id: "x", by: "winner" }]);
  } finally {
    await cleanup(client);
  }
});

onReplicaSet(`transaction: a write committed outside on what it then writes rolls it back with the plain Error${rs}`, async () => {
  const { client, provider } = await fresh();
  try {
    await insert(provider, "items", [{ _id: "a", n: 1 }]);
    const error = await caught(
      transactionOf(provider)(async (tx) => {
        await insert(tx, "items", [{ _id: "b", n: 2 }]);
        assert.deepEqual(await byIds(tx, "items", ["a"]), [{ _id: "a", n: 1 }]); // the snapshot
        await replace(provider, "items", "a", { n: 10 }); // committed outside meanwhile
        await replace(tx, "items", "a", { n: 20 });
      }, {}),
    );
    assert.ok(error instanceof Error && !(error instanceof CrudError));
    assert.equal((error as Error).message, CHANGED);
    assert.deepEqual(await all(provider, "items"), [{ _id: "a", n: 10 }]);
  } finally {
    await cleanup(client);
  }
});

onReplicaSet(`transaction: a duplicate key inside is CONFLICT, and nothing is written${rs}`, async () => {
  const { client, provider } = await fresh();
  try {
    await insert(provider, "items", [{ _id: "x", n: 1 }]);
    const error = await caught(
      transactionOf(provider)(async (tx) => {
        await insert(tx, "items", [{ _id: "y", n: 2 }]);
        await insert(tx, "items", [{ _id: "x", n: 3 }]);
      }, {}),
    );
    assert.ok(error instanceof CrudError);
    assert.equal(error.code, "CONFLICT");
    assert.equal(error.rule, "RES_CONFLICT");
    assert.deepEqual(error.data, { id: "x" });
    assert.deepEqual(await all(provider, "items"), [{ _id: "x", n: 1 }]);
  } finally {
    await cleanup(client);
  }
});

onReplicaSet(`transaction: writes outside on other Collections while it is open neither conflict nor wait (D179)${rs}`, async () => {
  const { client, provider } = await fresh();
  try {
    await insert(provider, "other", [{ _id: "o", n: 1 }]);
    await transactionOf(provider)(async (tx) => {
      await (tx.createCollection as NonNullable<ProviderTx["createCollection"]>)("items", {});
      await insert(tx, "items", [{ _id: "a", n: 1 }]);
      // As `@crud-api/async` writes operation states, awaited while the transaction is open.
      await insert(provider, "@operations", [{ _id: "op", state: "running" }]); // implicit creation outside
      await replace(provider, "@operations", "op", { state: "progress" });
      await replace(provider, "other", "o", { n: 2 });
      await provider.createCollection?.("outside", {});
      await insert(tx, "items", [{ _id: "b", n: 2 }]);
    }, {});
    assert.deepEqual(await all(provider, "items"), [{ _id: "a", n: 1 }, { _id: "b", n: 2 }]);
    assert.deepEqual(await byIds(provider, "@operations", ["op"]), [{ _id: "op", state: "progress" }]);
    assert.deepEqual(await all(provider, "other"), [{ _id: "o", n: 2 }]);
    assert.equal((await provider.collection("outside", {}))?.slug, "outside");
  } finally {
    await cleanup(client);
  }
});

onReplicaSet(`transaction: its primitives fail once it is over, and an aborted signal fails before starting${rs}`, async () => {
  const { client, provider } = await fresh();
  try {
    let kept: ProviderTx | undefined;
    await transactionOf(provider)(async (tx) => {
      kept = tx;
    }, {});
    const tx = kept as ProviderTx;
    assert.throws(() => tx.prepare({ kind: "findByIds", collection: "items", key: ID_KEY, ids: ["a"], projection: null }, ctx()), { name: "TypeError", message: "the transaction is over" });
    await assert.rejects(insert(tx, "items", [{ _id: "a" }]), { name: "TypeError", message: "the transaction is over" });
    await assert.rejects((tx.createCollection as NonNullable<ProviderTx["createCollection"]>)("items", {}), { name: "TypeError", message: "the transaction is over" });
    assert.equal(await provider.collection("items", {}), null);
    const controller = new AbortController();
    controller.abort();
    let called = false;
    await assert.rejects(transactionOf(provider)(async () => void (called = true), { signal: controller.signal }), { name: "AbortError" });
    assert.equal(called, false);
  } finally {
    await cleanup(client);
  }
});

onStandalone(`transaction: absent on a standalone server, and forcing it fails at creation${sa}`, async () => {
  const client = await connect();
  try {
    const database = freshDatabase(client);
    const provider = await createMongoProvider({ client, database });
    assert.equal(provider.capabilities().transactions, false);
    assert.equal(provider.transaction, undefined);
    await assert.rejects(createMongoProvider({ client, database, transactions: true }), RangeError);
  } finally {
    await cleanup(client);
  }
});
