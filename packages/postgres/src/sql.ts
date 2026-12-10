// SQL text, bound parameters and the driver calls. No SQL text ever holds a value: every value is a bound parameter
// with an explicit cast (`$n::type`, SEC_BOUND_PARAMETERS) and every identifier goes through `quoteIdentifier`
// (SEC_QUOTE_FIELDS). Every query asks `pg` for PostgreSQL's text output (D228), decoded by `decode.ts`.

import type { ClientBase, CustomTypesConfig } from "pg";
import type { ResultField } from "./decode.ts";

/** PostgreSQL's limit of bound parameters per statement (a 16-bit count in the Bind message). */
export const MAX_PARAMETERS = 65_535;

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
export async function run(client: ClientBase, statement: Statement): Promise<Rows> {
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
