// SQL text, bound parameters and the driver calls. No SQL text ever holds a value: every value is a bound parameter
// with an explicit cast (`$n::type`, SEC_BOUND_PARAMETERS) and every identifier goes through `quoteIdentifier`
// (SEC_QUOTE_FIELDS). Every query asks `pg` for PostgreSQL's text output (D228), decoded by `decode.ts`.

import { CrudError } from "@crud-api/core";
import type { ClientBase, CustomTypesConfig, Pool } from "pg";
import type { ResultField } from "./decode.ts";

/** PostgreSQL's limit of bound parameters per statement (a 16-bit count in the Bind message). */
export const MAX_PARAMETERS = 65_535;

/**
 * D266: a read statement holding more bound parameters than PostgreSQL takes (a filter with a very long `in` list) is
 * a Search Query this Data source cannot run exactly: UNSUPPORTED, as the translator's own refusals (rule
 * SEARCH_QUERY_UNQUERY, `data.unqueryCode` PROVIDER_EXACT_OR_FAIL), in `prepare`. It depends on the request only.
 */
export function boundedStatement(statement: Statement): Statement {
  if (statement.values.length <= MAX_PARAMETERS) return statement;
  throw new CrudError("UNSUPPORTED", `the Search Query needs ${statement.values.length} bound parameters in one statement, more than the ${MAX_PARAMETERS} PostgreSQL takes`, {
    rule: "SEARCH_QUERY_UNQUERY",
    data: { unqueryCode: "PROVIDER_EXACT_OR_FAIL" },
  });
}

/** D228: no type parser, so every value reaches `decode.ts` as PostgreSQL wrote it. */
export const RAW_TYPES: CustomTypesConfig = Object.freeze({ getTypeParser: () => (text: string) => text }) as unknown as CustomTypesConfig;

/**
 * The session settings the text forms of `values.ts` and `decode.ts` assume, set with `SET LOCAL` at the start of every
 * transaction the provider runs a statement in (so a pool shared with other code keeps its own settings): ISO dates
 * (year first, `BC` suffix), UTC offsets, shortest exact float text (PostgreSQL 12+ with a positive
 * `extra_float_digits`), hex `bytea`.
 */
export const SESSION_SETTINGS =
  "SET LOCAL datestyle = 'ISO, YMD'; SET LOCAL timezone = 'UTC'; SET LOCAL extra_float_digits = 1; SET LOCAL bytea_output = 'hex'; SET LOCAL intervalstyle = 'postgres'";

/** An identifier as SQL text: double-quoted, inner quotes doubled (SEC_QUOTE_FIELDS). */
export function quoteIdentifier(name: string): string {
  if (name.includes("\u0000")) throw new TypeError("an identifier cannot hold U+0000");
  return `"${name.replaceAll('"', '""')}"`;
}

/** `"schema"."table"`. */
export const qualified = (schema: string, table: string): string => `${quoteIdentifier(schema)}.${quoteIdentifier(table)}`;

/** One statement: SQL text with `$n` placeholders and the parameter texts (`null` for SQL NULL). */
export interface Statement {
  readonly text: string;
  readonly values: readonly (string | null)[];
}

/** The result of a statement in array mode, every value as PostgreSQL's text. */
export interface Rows {
  readonly fields: readonly ResultField[];
  readonly rows: readonly (readonly (string | null)[])[];
  readonly rowCount: number;
}

/** Runs one statement on `client`, values as text, results as text (D228). */
export async function run(client: Pick<ClientBase, "query">, statement: Statement): Promise<Rows> {
  const result = await client.query({ text: statement.text, values: [...statement.values], rowMode: "array", types: RAW_TYPES });
  return {
    fields: result.fields.map((field) => ({ name: field.name, dataTypeID: field.dataTypeID })),
    rows: result.rows as (string | null)[][],
    rowCount: result.rowCount ?? 0,
  };
}

/** Builds `$n` placeholders: each `add` binds one parameter text with its cast and returns its placeholder. */
export class Params {
  readonly values: (string | null)[] = [];
  readonly first: number;
  constructor(first = 1) {
    this.first = first;
  }
  add(text: string | null, cast: string): string {
    this.values.push(text);
    return `$${this.first + this.values.length - 1}::${cast}`;
  }
}

/** A transaction a caller opened on `client` (a `transaction(fn)` of the provider): statements run inside it. */
export interface Scope {
  readonly client: ClientBase;
}

/**
 * The transaction a statement runs in: read-write, read-only, or `"snapshot"`, a `REPEATABLE READ READ ONLY`
 * transaction whose reads all see one snapshot (D239: a `find` that reads more than once).
 */
export type Access = "write" | "read" | "snapshot";

const BEGIN: Readonly<Record<Access, string>> = { write: "BEGIN", read: "BEGIN READ ONLY", snapshot: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" };

/**
 * Runs `fn` inside a transaction with the provider's session settings: the caller's (`scope`), or one opened on a
 * client of `pool` with `access` and committed when `fn` resolves, rolled back when it throws. A client whose rollback
 * fails is destroyed rather than returned to the pool.
 */
export async function inTransaction<T>(pool: Pool, scope: Scope | undefined, access: Access, fn: (client: ClientBase) => Promise<T>): Promise<T> {
  if (scope !== undefined) {
    await scope.client.query(SESSION_SETTINGS);
    return fn(scope.client);
  }
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query(`${BEGIN[access]}; ${SESSION_SETTINGS}`);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollback) {
      broken = rollback instanceof Error ? rollback : new Error(String(rollback));
    }
    throw error;
  } finally {
    client.release(broken);
  }
}
