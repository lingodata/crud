// D240 (WRITE_ATOMIC_TRANSACTIONAL): `provider.transaction(fn)` as one PostgreSQL transaction on one client of the
// pool, `REPEATABLE READ`, so that the core's read-compare-write inside it is exact (a concurrent update of a row it
// read makes its own update fail with a serialization failure instead of being lost). `fn` runs once and is never run
// again; a serialization failure or a deadlock rolls everything back and surfaces as a plain Error (INTERNAL), as D197
// and memory's D179. DDL is transactional in PostgreSQL, so a table the transaction creates (COLLECTION_CREATE_IMPLICIT,
// system tables, D241) commits or rolls back with its writes (D51).

import type { CollectionInfo, Ctx, ExecCtx, Prepared, PrepareCtx, PrimitiveRequest, PrimitiveResult, ProviderTx } from "@crud-api/core";
import type { ClientBase, Pool } from "pg";
import { transactionError } from "./errors.ts";
import { SESSION_SETTINGS, type Scope } from "./sql.ts";

/** What a transaction needs from the provider: its pool and its primitives, run in a caller's transaction (`scope`). */
export interface TransactionDeps {
  readonly pool: Pool;
  readonly prepare: (request: PrimitiveRequest, ctx: PrepareCtx) => Prepared;
  readonly execute: (prepared: Prepared, ctx: ExecCtx, scope: Scope) => Promise<PrimitiveResult>;
  readonly createCollection: (slug: string, scope: Scope) => Promise<CollectionInfo>;
}

/** D240: the isolation of `transaction(fn)`. */
export const BEGIN_TRANSACTION = "BEGIN ISOLATION LEVEL REPEATABLE READ";

/** The savepoint each primitive of a transaction runs under. */
const SAVEPOINT = "crud_primitive";

/**
 * Runs `step` under a savepoint of the transaction of `client`: when it throws, what it wrote is rolled back and the
 * transaction stays usable. Decision: a failed primitive inside `fn` writes nothing and leaves the transaction as it
 * was, as a failed primitive leaves `@crud-api/memory`'s working copy; without the savepoint PostgreSQL would refuse
 * every later statement of the transaction (SQLSTATE 25P02), so whether `fn` may go on after catching a failure would
 * depend on the provider.
 */
async function underSavepoint<T>(client: ClientBase, step: () => Promise<T>): Promise<T> {
  await client.query(`SAVEPOINT ${SAVEPOINT}`);
  let result: T;
  try {
    result = await step();
  } catch (error) {
    // A failed rollback leaves the transaction aborted: COMMIT then reports it (`commit` below).
    await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`).catch(() => undefined);
    throw error;
  }
  await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
  return result;
}

/**
 * COMMIT; PostgreSQL answers an aborted transaction's COMMIT with a ROLLBACK instead of an error, which must not pass
 * for a commit.
 */
async function commit(client: ClientBase): Promise<void> {
  const result = await client.query("COMMIT");
  if (result.command !== "COMMIT") throw new Error("postgres provider: the transaction was aborted and rolled back at commit");
}

/** D240: `provider.transaction` over `deps`. */
export function transactionOf(deps: TransactionDeps): <T>(fn: (tx: ProviderTx) => Promise<T>, ctx: Ctx) => Promise<T> {
  return async <T>(fn: (tx: ProviderTx) => Promise<T>, ctx: Ctx): Promise<T> => {
    ctx.signal?.throwIfAborted();
    const client = await deps.pool.connect();
    const scope: Scope = { client };
    let open = true;
    let broken: Error | undefined;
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
        return underSavepoint(client, () => deps.execute(prepared, execCtx, scope));
      },
      // COLLECTION_CREATE_IMPLICIT inside the transaction: the table is created by it and rolls back with it (D51).
      createCollection: async (slug, collectionCtx) => {
        guard();
        collectionCtx.signal?.throwIfAborted();
        return underSavepoint(client, () => deps.createCollection(slug, scope));
      },
    };
    try {
      await client.query(`${BEGIN_TRANSACTION}; ${SESSION_SETTINGS}`);
      let value: T;
      try {
        value = await fn(tx);
      } finally {
        open = false;
      }
      await commit(client);
      return value;
    } catch (error) {
      // Any throw rolls back: none of the writes happened. A client whose rollback fails is not returned to the pool.
      try {
        await client.query("ROLLBACK");
      } catch (rollback) {
        broken = rollback instanceof Error ? rollback : new Error(String(rollback));
      }
      throw transactionError(error);
    } finally {
      client.release(broken);
    }
  };
}
