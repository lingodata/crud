// D270: text collations in the PostgreSQL provider (Schema SCHEMA_COLLATION_SOURCE, SCHEMA_COLLATION_DERIVE; UnQuery
// D62). The three UnQuery named collations are expressions over the stored text (`@unquery/postgres`'s `textKey`), so
// they need nothing in the table; a native `postgres:<name>` collation is the column's `COLLATE "<name>"`.
import { DEFAULT_COLLATION, isNamedCollation } from "@unquery/core";

/** COLLATION_NATIVE: `postgres:<name>` is the PostgreSQL collation of that name. */
export const NATIVE_PREFIX = "postgres:";

/**
 * PostgreSQL collations that compare by code point, as `exact` does ("C", "POSIX", "ucs_basic"): a column under one
 * needs no `collation` in the derived schema, and `postgres:C` asks for nothing beyond `exact`.
 */
const EXACT_COLLATIONS: ReadonlySet<string> = new Set(["C", "POSIX", "ucs_basic", "C.UTF-8", "C.utf8"]);

/** The PostgreSQL collation name of a native `postgres:<name>`, or `undefined` for any other collation name. */
export function nativeCollation(name: string | undefined): string | undefined {
  if (name === undefined || !name.startsWith(NATIVE_PREFIX) || name.length === NATIVE_PREFIX.length) return undefined;
  return name.slice(NATIVE_PREFIX.length);
}

/** Whether a PostgreSQL collation compares by code point, as `exact` (ORDER_STRINGS). */
export const isExactCollation = (collname: string): boolean => EXACT_COLLATIONS.has(collname);

/** `Provider.acceptsCollation` (SCHEMA_COLLATION_SOURCE): the three UnQuery named collations and every `postgres:<name>`. */
export function acceptsCollation(name: string): boolean {
  return isNamedCollation(name) || nativeCollation(name) !== undefined;
}

/**
 * The collation name a derived schema states for a column (SCHEMA_COLLATION_DERIVE): `postgres:<name>` for a column
 * declared with its own collation; none for a code point one, or for the database default (`default`), which this
 * provider never uses: without a declared collation it compares under "C" (`exact`, D238), whatever the column has.
 */
export function derivedCollation(collname: string | undefined): string | undefined {
  return collname === undefined || collname === "default" || isExactCollation(collname) ? undefined : `${NATIVE_PREFIX}${collname}`;
}

/** Whether `name` leaves the column as PostgreSQL has it: `exact`, a named collation (an expression), or none. */
export const needsNoColumnCollation = (name: string | undefined): boolean => name === undefined || name === DEFAULT_COLLATION || isNamedCollation(name);
