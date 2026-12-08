// D197: `provider.transaction` as a multi-document transaction of a client session (replica sets and `mongos`).

import type { CollectionInfo, Ctx, ExecCtx, Prepared, PrepareCtx, PrimitiveRequest, PrimitiveResult, ProviderTx } from "@crud-api/core";
import { ObjectId, type ClientSession, type Db, type MongoClient, type TransactionOptions } from "mongodb";
import { hasLabel, transactionError, UNKNOWN_COMMIT_RESULT } from "./errors.ts";

/** A schema write of an own-schema Collection, applied once `fn` ended (D199): its shape is Task 10's. */
export type PendingSchema = Readonly<Record<string, unknown>>;

/** What a transaction's primitives record for its end. */
export interface TxState {
  /** The schema writes `fn` made, by Collection: MongoDB runs no `collMod` inside a transaction (D198, D199). */
  readonly pendingSchema: Map<string, PendingSchema>;
  /** Whether a write of `fn`, or a creation of a Collection, succeeded. */
  wrote: boolean;
}

/** What `execute` gets inside a transaction: the session every driver call passes, and the transaction's state. */
export interface TxScope {
  readonly session: ClientSession;
  readonly state: TxState;
}

export interface TransactionDeps {
  readonly client: MongoClient;
  readonly db: Db;
  readonly prepare: (request: PrimitiveRequest, ctx: PrepareCtx) => Prepared;
  readonly execute: (prepared: Prepared, ctx: ExecCtx, scope: TxScope) => Promise<PrimitiveResult>;
  /** Whether a regular collection of that name exists, read outside the transaction (`listCollections` cannot run in one). */
  readonly exists: (slug: string, ctx: Ctx) => Promise<boolean>;
  readonly info: (slug: string) => CollectionInfo;
  /** Applies `state.pendingSchema` at the end of `fn` (Task 10); absent, a pending schema write fails the transaction. */
  readonly commitSchema?: (state: TxState, session: ClientSession) => Promise<void>;
}

/** D197: every read of the transaction from one snapshot of majority-committed data; its commit majority-acknowledged. */
const TRANSACTION_OPTIONS: TransactionOptions = Object.freeze<TransactionOptions>({ readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });

/** Commit attempts while the result of the commit is unknown (`UnknownTransactionCommitResult`). */
const COMMIT_ATTEMPTS = 3;

const WRITES: ReadonlySet<PrimitiveRequest["kind"]> = new Set(["insert", "replace", "remove"]);

/** Commits, again while MongoDB cannot tell whether the commit happened (committing twice is safe; `fn` never runs again). */
async function commit(session: ClientSession): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await session.commitTransaction();
      return;
    } catch (error) {
      if (attempt >= COMMIT_ATTEMPTS || !hasLabel(error, UNKNOWN_COMMIT_RESULT)) throw error;
    }
  }
}

/**
 * `provider.transaction` (WRITE_ATOMIC_TRANSACTIONAL): runs `fn` once in a transaction of a new session and commits
 * when it returns; any throw aborts it, so none of its writes happen. A write conflict fails it with the plain Error of
 * `transactionError` (D197); `fn` is never run again.
 */
export function transactionOf(deps: TransactionDeps): <T>(fn: (tx: ProviderTx) => Promise<T>, ctx: Ctx) => Promise<T> {
  const { client, db } = deps;

  /**
   * COLLECTION_CREATE_IMPLICIT inside the transaction, so it rolls back with it (D51) and only the transaction sees it.
   * Decision: MongoDB refuses the `create` command in a transaction whose read concern is `snapshot` (code 72, "read
   * concern not supported"), but an insert creates its collection implicitly in any transaction; the collection is
   * created by inserting a placeholder document and removing it again, so a committed transaction leaves it empty.
   * Cost: watchers of change streams see that insert and delete.
   */
  async function create(slug: string, ctx: Ctx, { session, state }: TxScope, created: Set<string>): Promise<CollectionInfo> {
    if (!created.has(slug) && !(await deps.exists(slug, ctx))) {
      const collection = db.collection(slug);
      const _id = new ObjectId();
      const options = ctx.signal === undefined ? { session } : { session, signal: ctx.signal };
      await collection.insertOne({ _id }, options);
      await collection.deleteOne({ _id }, options);
      state.wrote = true;
    }
    created.add(slug);
    return deps.info(slug);
  }

  return async <T>(fn: (tx: ProviderTx) => Promise<T>, ctx: Ctx): Promise<T> => {
    ctx.signal?.throwIfAborted();
    const session = client.startSession();
    const state: TxState = { pendingSchema: new Map(), wrote: false };
    const created = new Set<string>();
    let open = true;
    let committing = false;
    const guard = (): void => {
      if (!open) throw new TypeError("the transaction is over");
    };
    const tx: ProviderTx = {
      prepare: (request, prepareCtx) => {
        guard();
        return deps.prepare(request, prepareCtx);
      },
      execute: async (prepared, execCtx) => {
        guard();
        try {
          const result = await deps.execute(prepared, execCtx, { session, state });
          if (WRITES.has(prepared.request.kind)) state.wrote = true; // only once the write succeeded
          return result;
        } catch (error) {
          throw transactionError(error);
        }
      },
      createCollection: async (slug, createCtx) => {
        guard();
        createCtx.signal?.throwIfAborted();
        try {
          return await create(slug, createCtx, { session, state }, created);
        } catch (error) {
          throw transactionError(error);
        }
      },
    };
    try {
      session.startTransaction(TRANSACTION_OPTIONS);
      let value: T;
      try {
        value = await fn(tx);
        if (state.pendingSchema.size > 0) {
          if (deps.commitSchema === undefined) throw new Error("own schema: Task 10");
          await deps.commitSchema(state, session);
        }
      } finally {
        open = false;
      }
      committing = true;
      await commit(session);
      return value;
    } catch (error) {
      // Abort on any throw (none of the writes happen); after a commit attempt, the driver allows no abort.
      if (!committing && session.inTransaction()) await session.abortTransaction().catch(() => undefined);
      throw transactionError(error);
    } finally {
      await session.endSession();
    }
  };
}
