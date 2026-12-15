// D197: `provider.transaction` as a multi-document transaction of a client session (replica sets and `mongos`).

import { CrudError, type CollectionInfo, type Ctx, type ExecCtx, type Prepared, type PrepareCtx, type PrimitiveRequest, type PrimitiveResult, type ProviderTx } from "@crud-api/core";
import { ObjectId, type ClientSession, type Db, type Document, type MongoClient, type TransactionOptions } from "mongodb";
import { hasLabel, transactionError, UNKNOWN_COMMIT_RESULT } from "./errors.ts";

/**
 * The schema write of an own-schema Collection, applied once `fn` ended (D199): `applySchema` records the validator
 * after its data check, and the write of the Collection's `@schema` Resource records that Resource.
 */
export interface PendingSchema {
  /** Whether the MongoDB collection existed before the transaction (`collMod`), or `fn` created it (`create`). */
  readonly existed: boolean;
  /** The `$jsonSchema` of the validator. */
  readonly jsonSchema: Document;
  /** D270: the default collation of the collection `commit` creates (the schema's root `collation`), when not binary. */
  collation?: { readonly locale: string; readonly strength?: number };
  /** The `@schema` Resource as BSON (`prepareDocument`), the validator's `$comment`; absent until it is written. */
  resource?: Document;
}

/** What a transaction's primitives record for its end. */
export interface TxState {
  /** The schema writes `fn` made, by Collection: MongoDB runs no `create` or `collMod` inside a transaction (D199). */
  readonly pendingSchema: Map<string, PendingSchema>;
  /** Whether a write of `fn` succeeded in MongoDB (a write kept for the end, `TxScope.deferred`, does not count). */
  wrote: boolean;
  /** The collections `fn` created (COLLECTION_CREATE_IMPLICIT, by a placeholder document). */
  readonly created: Set<string>;
}

/** What `execute` gets inside a transaction: the session every driver call passes, and the transaction's state. */
export interface TxScope {
  readonly session: ClientSession;
  readonly state: TxState;
  /** Set by `execute` when it kept its write for the end of `fn` (a `@schema` Resource in `pendingSchema`) instead of writing. */
  deferred?: boolean;
}

export interface TransactionDeps {
  readonly client: MongoClient;
  readonly db: Db;
  readonly prepare: (request: PrimitiveRequest, ctx: PrepareCtx) => Prepared;
  readonly execute: (prepared: Prepared, ctx: ExecCtx, scope: TxScope) => Promise<PrimitiveResult>;
  /** Whether a regular collection of that name exists, read outside the transaction (`listCollections` cannot run in one). */
  readonly exists: (slug: string, ctx: Ctx) => Promise<boolean>;
  readonly info: (slug: string) => CollectionInfo;
  /**
   * Applies `state.pendingSchema` once `fn` ended and the transaction was aborted (D199): one command, so it happens or
   * not at all. Absent, a pending schema write fails the transaction.
   */
  readonly commitSchema?: (state: TxState, ctx: Ctx) => Promise<void>;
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
      state.created.add(slug);
    }
    created.add(slug);
    return deps.info(slug);
  }

  /**
   * D199, SCHEMA_SOURCE_APPLY: MongoDB runs no `create` or `collMod` in a transaction, so a schema write of an
   * own-schema Collection is one command after `fn`, atomic by itself. That holds only when it is the transaction's one
   * change: one Collection, its `@schema` Resource written with it, and no other write (the creation of that Collection
   * excepted, which the command makes). Otherwise UNSUPPORTED, changing nothing (the caller aborts). Else the
   * transaction, holding nothing to keep, is aborted, and `commitSchema` runs the command.
   */
  async function applyPendingSchema(state: TxState, session: ClientSession, ctx: Ctx): Promise<void> {
    const refuse = (reason: string): CrudError =>
      new CrudError("UNSUPPORTED", `the schema of a Collection with its own schema changes only alone: ${reason}`, { rule: "SCHEMA_SOURCE_APPLY" });
    const [slug, pending] = [...state.pendingSchema][0] as [string, PendingSchema];
    if (state.pendingSchema.size > 1) throw refuse("one Collection per transaction (MongoDB changes one validator per command)");
    if (state.wrote || [...state.created].some((name) => name !== slug)) throw refuse("the transaction also writes other data");
    if (pending.resource === undefined) throw refuse(`the @schema Resource of ${slug} is not written with it`);
    if (deps.commitSchema === undefined) throw new Error("own schema: no commitSchema");
    await session.abortTransaction();
    await deps.commitSchema(state, ctx);
  }

  return async <T>(fn: (tx: ProviderTx) => Promise<T>, ctx: Ctx): Promise<T> => {
    ctx.signal?.throwIfAborted();
    const session = client.startSession();
    const state: TxState = { pendingSchema: new Map(), wrote: false, created: new Set() };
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
          const scope: TxScope = { session, state };
          const result = await deps.execute(prepared, execCtx, scope);
          if (WRITES.has(prepared.request.kind) && scope.deferred !== true) state.wrote = true; // only once the write succeeded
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
      } finally {
        open = false;
      }
      if (state.pendingSchema.size > 0) {
        await applyPendingSchema(state, session, ctx);
        return value;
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
