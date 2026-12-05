// Negotiation of Resource Representations, Search Query formats and specification versions
// (Base sections 3.2.1 and 3.4.1 to 3.4.2).

import semver from "semver";
import { CrudError } from "./errors.ts";
import { UNQUERY_JSON, UNQUERY_SQL } from "./query.ts";
import type { Representation } from "./types.ts";

/**
 * One entry of the Output Representation the Client accepts, already parsed by the Protocol adapter:
 * `value` is `ecson`, `json` or `*` (any), `q` the preference weight (0 means not acceptable).
 */
export interface Accepted {
  value: string;
  q: number;
}

/**
 * Chooses the Output Resource Representation (META_RES_PREFERENCE).
 *
 * Only the Output is negotiated here: the Input Representation is chosen separately, by the label
 * the Protocol puts on the Input (an Input labeled plain JSON is read as plain JSON, REPR_PLAIN_JSON).
 *
 * - Nothing declared: ECSON if supported, JSON otherwise (META_RES_FALLBACK).
 * - A specific entry beats `*` for the same Representation, as HTTP specificity does, so an explicit
 *   `ecson;q=0` makes ECSON unacceptable even with `*;q=1`.
 * - The highest preference among the supported Representations wins; on a tie, including a tie through
 *   `*`, ECSON wins (META_RES_TIE).
 * - Nothing acceptable fails with NEGOTIATION (META_RES_PREFERENCE).
 */
export function negotiateRepresentation(
  accepted: readonly Accepted[] | undefined,
  supported: readonly Representation[],
): Representation {
  const ecson = supported.includes("ecson");
  const json = supported.includes("json");
  if (accepted === undefined || accepted.length === 0) {
    // META_RES_FALLBACK
    if (ecson) return "ecson";
    if (json) return "json";
    throw notAcceptable("no Resource Representation is supported", supported);
  }
  const explicit = new Map<string, number>();
  let wildcard: number | undefined;
  for (const entry of accepted) {
    const value = entry.value.trim().toLowerCase();
    const q = Number.isNaN(entry.q) ? 0 : entry.q;
    if (value === "*") wildcard = Math.max(wildcard ?? q, q);
    else explicit.set(value, Math.max(explicit.get(value) ?? q, q));
  }
  const weight = (representation: Representation, isSupported: boolean): number =>
    isSupported ? (explicit.get(representation) ?? wildcard ?? 0) : 0;
  const qEcson = weight("ecson", ecson);
  const qJson = weight("json", json);
  // META_RES_TIE: ECSON unless the Client does not accept it or prefers plain JSON.
  if (qEcson > 0 && qEcson >= qJson) return "ecson";
  if (qJson > 0) return "json";
  throw notAcceptable("none of the accepted Resource Representations is supported", supported);
}

function notAcceptable(message: string, supported: readonly string[]): CrudError {
  return new CrudError("NEGOTIATION", message, { rule: "META_RES_PREFERENCE", data: { supported: [...supported] } });
}

/**
 * Chooses the Search Query format (SEARCH_QUERY_FORMATS). Formats are media types: UnQuery JSON
 * and SQL (SEARCH_QUERY_UNQUERY) or the Provider's native type.
 *
 * - Nothing declared: UnQuery (META_RES_FALLBACK: "Search Queries as UnQuery if it supports UnQuery"): UnQuery JSON
 *   if supported, else UnQuery SQL if supported; only a Server without UnQuery falls back to its first format.
 * - A declared format that is not supported fails with NEGOTIATION (META_RES_PREFERENCE).
 */
export function negotiateQueryFormat(declared: string | undefined, supported: readonly string[]): string {
  const wanted = declared?.trim().toLowerCase();
  if (wanted === undefined || wanted === "") {
    // META_RES_FALLBACK
    if (supported.includes(UNQUERY_JSON)) return UNQUERY_JSON;
    if (supported.includes(UNQUERY_SQL)) return UNQUERY_SQL;
    const first = supported[0];
    if (first !== undefined) return first;
    throw notAcceptable("no Search Query format is supported", supported);
  }
  const match = supported.find((format) => format.toLowerCase() === wanted);
  if (match !== undefined) return match;
  throw notAcceptable(`Search Query format ${declared} is not supported`, supported);
}

/** How a Server can run one operation (ASYNC_SERVER_MATRIX, D167): synchronously only, asynchronously only, or both. */
export type ExecutionSupport = "sync" | "async" | "both";

/** What the Client declares about asynchronous processing: a preference or a requirement (ASYNC_CLIENT_*, D167). */
export type AsyncDeclaration = "prefer" | "require";

/**
 * Chooses how an operation runs (ASYNC_SERVER_MATRIX, D167). Nothing declared means the Client supports only
 * synchronous processing (ASYNC_CLIENT_DEFAULT); a preference never fails (the Server runs synchronously when it
 * cannot run asynchronously); a requirement the Server cannot meet, or an async-only operation without a declaration,
 * fails with NEGOTIATION and `data.supported` listing what the Server supports. Any other declaration is
 * INVALID_INPUT.
 */
export function negotiateExecution(support: ExecutionSupport, declared: AsyncDeclaration | undefined): "sync" | "async" {
  if (declared !== undefined && declared !== "prefer" && declared !== "require") {
    throw new CrudError("INVALID_INPUT", `the asynchronous processing declaration must be "prefer" or "require"`, { rule: "ASYNC_SERVER_MATRIX" });
  }
  switch (support) {
    case "sync":
      if (declared === "require") throw unsupportedMode("this operation can only run synchronously", "sync");
      return "sync";
    case "async":
      if (declared === undefined) throw unsupportedMode("this operation can only run asynchronously, and the Client did not declare asynchronous processing", "async");
      return "async";
    case "both":
      return declared === undefined ? "sync" : "async";
    default:
      throw new TypeError(`unknown execution support ${String(support)}`); // a programming error of the hook (INTERNAL)
  }
}

function unsupportedMode(message: string, supported: "sync" | "async"): CrudError {
  return new CrudError("NEGOTIATION", message, { rule: "ASYNC_SERVER_MATRIX", data: { supported: [supported] } });
}

const SPEC_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/**
 * Formats the specifications a Server supports, `base@0.2.0, async@0.1.0` (META_CRUD_SPECS).
 * A spec with several versions is listed as one item per version.
 */
export function formatSpecList(specs: Record<string, string | readonly string[]>): string {
  const items: string[] = [];
  for (const [name, versions] of Object.entries(specs)) {
    for (const version of typeof versions === "string" ? [versions] : versions) items.push(`${name}@${version}`);
  }
  return items.join(", ");
}

/**
 * Parses `name@version-or-range` items separated by commas with optional whitespace (META_CRUD_REQUIRE).
 * Ranges use node-semver syntax and may contain spaces (`base@>=0.2.0 <0.4.0`), so items are split
 * only on commas. A malformed item, an invalid range or a repeated name fails with INVALID_INPUT.
 */
export function parseSpecList(text: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const raw of text.split(",")) {
    const item = raw.trim();
    const at = item.indexOf("@");
    const name = at < 0 ? "" : item.slice(0, at);
    const range = at < 0 ? "" : item.slice(at + 1).trim();
    if (!SPEC_NAME.test(name) || range === "") throw malformed(`malformed specification item "${item}"`);
    if (semver.validRange(range) === null) throw malformed(`"${range}" is not a valid version range for ${name}`);
    if (name in result) throw malformed(`specification ${name} is listed more than once`);
    result[name] = range;
  }
  return { ...result };
}

function malformed(message: string): CrudError {
  return new CrudError("INVALID_INPUT", message, { rule: "META_CRUD_REQUIRE" });
}

/**
 * Selects the version of each supported specification (META_CRUD_RANGE_MATCH).
 *
 * - A required spec gets the highest supported version that satisfies its range.
 * - A spec the Client did not require gets its highest supported version.
 * - A required spec that is not supported, or whose range no supported version satisfies, fails
 *   with NEGOTIATION and `data.supported` listing the supported versions of every spec.
 * - A required range that is not valid node-semver syntax fails with INVALID_INPUT: the Metadata is
 *   malformed, which is a different failure from a version that is not accepted (the spec is silent;
 *   see the decision note on META_CRUD_REQUIRE).
 * - A supported version that is not a valid SemVer version is a Server configuration error (INTERNAL): loose forms
 *   (`0.2`, `v0.2.0`, surrounding spaces) are refused, build metadata (`0.2.0+b1`) is valid.
 */
export function negotiateSpecs(
  supported: Readonly<Record<string, readonly string[]>>,
  required?: Readonly<Record<string, string>>,
): Record<string, string> {
  const listing: Record<string, string[]> = {};
  for (const [name, versions] of Object.entries(supported)) {
    if (versions.length === 0) {
      throw new CrudError("INTERNAL", `specification ${name} declares no version`, { rule: "META_CRUD_SPECS" });
    }
    for (const version of versions) {
      if (!isStrictVersion(version)) {
        throw new CrudError("INTERNAL", `specification ${name} declares invalid version "${version}"`, {
          rule: "META_CRUD_SPECS",
        });
      }
    }
    listing[name] = [...versions];
  }
  for (const [name, range] of Object.entries(required ?? {})) {
    if (semver.validRange(range) === null) throw malformed(`"${range}" is not a valid version range for ${name}`);
  }
  const selected: Record<string, string> = {};
  for (const [name, versions] of Object.entries(listing)) {
    const range = required !== undefined && Object.hasOwn(required, name) ? required[name] : undefined;
    const version =
      range === undefined ? [...versions].sort(semver.rcompare)[0] : semver.maxSatisfying(versions, range);
    if (version === undefined || version === null) throw unsatisfied(name, range, listing);
    selected[name] = version;
  }
  for (const [name, range] of Object.entries(required ?? {})) {
    if (!Object.hasOwn(listing, name)) throw unsatisfied(name, range, listing);
  }
  return selected;
}

// META_CRUD_SPECS (D25): `semver.valid` drops build metadata (`0.2.0+b1` gives `0.2.0`), so comparing its result
// with the text would refuse valid versions; it also accepts loose forms, refused here.
function isStrictVersion(version: string): boolean {
  return typeof version === "string" && semver.valid(version) !== null && !/^[vV=]/.test(version) && version.trim() === version;
}

function unsatisfied(name: string, range: string | undefined, supported: Record<string, string[]>): CrudError {
  const detail = Object.hasOwn(supported, name) ? `no supported version of ${name} satisfies ${range}` : `specification ${name} is not supported`;
  return new CrudError("NEGOTIATION", detail, {
    rule: "META_CRUD_RANGE_MATCH",
    data: { supported, unsatisfied: name },
  });
}
