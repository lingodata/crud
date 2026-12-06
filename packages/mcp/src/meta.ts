// Operation Metadata in MCP `_meta` (MCP section 3): the request keys a Client sends with `tools/call`, and the keys
// of the tool result, under the `dev.lingodata/crud.` prefix of the MCP extension (MCP_META_KEYS, MCP_EXTENSION_ID).
import { CrudError } from "@crud-api/core";
import type { OperationRequest, ResultMeta, StrictPreference } from "@crud-api/core";

/** `_meta` key of a CRUD Metadata field: the MCP extension identifier, a `.` and the name (MCP_META_KEYS). */
export const metaKey = (name: string): string => `dev.lingodata/crud.${name}`;

/** True for a JSON object (not an array, not null). */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const invalid = (key: string, expected: string): CrudError =>
  new CrudError("INVALID_INPUT", `the _meta key ${metaKey(key)} must be ${expected}`, { rule: "MCP_META_KEYS" });

// W3C Trace Context section 3.2: version "-" trace-id "-" parent-id "-" trace-flags, lowercase hex.
const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;

/**
 * The Correlation ID a `traceparent` carries: its trace-id formatted as `uuid-hex` (MCP_META_TRACEPARENT), or undefined
 * when the value is not a valid `traceparent`. W3C Trace Context says an invalid one is ignored, never an error: version
 * `ff` is invalid, version `00` has exactly four fields (later versions are read by their first four), and an all-zero
 * trace-id or parent-id is invalid. `traceparent` is a key MCP defines, not one of this specification, so a value of
 * another type is ignored too (D103).
 */
export function correlationIdOf(traceparent: unknown): string | undefined {
  if (typeof traceparent !== "string") return undefined;
  const match = TRACEPARENT.exec(traceparent.trim());
  if (match === null) return undefined;
  const [, version, traceId = "", parentId = "", , rest] = match;
  if (version === "ff" || (version === "00" && rest !== undefined)) return undefined;
  if (/^0+$/.test(traceId) || /^0+$/.test(parentId)) return undefined;
  return `${traceId.slice(0, 8)}-${traceId.slice(8, 12)}-${traceId.slice(12, 16)}-${traceId.slice(16, 20)}-${traceId.slice(20)}`;
}

/**
 * Request `_meta` to the operation's Metadata (MCP_META_KEYS): `require` (Base META_CRUD_REQUIRE), `prefer`
 * (META_PREFER_REPRESENTATION), `handling` and `allowedWarnings` (META_WARN_PREFERENCE, META_WARN_PREFERENCE_EXCEPT) and
 * the Correlation ID of `traceparent` (MCP_META_TRACEPARENT). A value of the wrong type fails with INVALID_INPUT.
 * `async` belongs to the Asynchronous operations extension (MCP section 5): `asyncDeclarationOf` reads it on a Server
 * that supports it (D175); a Server without it ignores it like any other key (D103).
 */
export function readRequestMeta(meta: Record<string, unknown>): NonNullable<OperationRequest["meta"]> {
  const out: NonNullable<OperationRequest["meta"]> = {};
  const get = (name: string): unknown => (Object.hasOwn(meta, metaKey(name)) ? meta[metaKey(name)] : undefined);

  const require = get("require");
  if (require !== undefined) {
    // An object of specification names to node-semver ranges; the ranges themselves are the engine's (NEGOTIATION).
    if (!isObject(require) || !Object.values(require).every((range) => typeof range === "string")) throw invalid("require", "an object of specification names to version ranges");
    out.require = { ...(require as Record<string, string>) };
  }

  const prefer = get("prefer");
  if (prefer !== undefined) {
    if (prefer !== "representation" && prefer !== "minimal") throw invalid("prefer", '"representation" or "minimal"');
    out.returnPreference = prefer;
  }

  const handling = get("handling");
  if (handling !== undefined && handling !== "strict" && handling !== "lenient") throw invalid("handling", '"strict" or "lenient"');
  const allowed = get("allowedWarnings");
  if (allowed !== undefined && (!Array.isArray(allowed) || !allowed.every((code) => typeof code === "string"))) throw invalid("allowedWarnings", "an array of Warning codes");
  // META_WARN_PREFERENCE_EXCEPT: `allowedWarnings` qualifies `strict` and means nothing without it.
  if (handling === "strict") out.strict = allowed === undefined ? { strict: true } : ({ strict: true, allow: [...(allowed as string[])] } satisfies StrictPreference);
  else if (handling === "lenient") out.strict = { strict: false };

  const correlationId = correlationIdOf(meta.traceparent);
  if (correlationId !== undefined) out.correlationId = correlationId;
  return out;
}

/** MCP extension identifier of MCP Tasks, revision `2026-07-28` (MCP section 5, D175). */
export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";

/**
 * True when the request declares MCP Tasks in its per-request client capabilities:
 * `_meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/tasks"]` is an object
 * (MCP Tasks: the capability counts on that request only, "regardless of prior declarations"; D175 item 2).
 */
export function declaresTasks(meta: Record<string, unknown>): boolean {
  const capabilities = Object.hasOwn(meta, CLIENT_CAPABILITIES) ? meta[CLIENT_CAPABILITIES] : undefined;
  if (!isObject(capabilities) || !Object.hasOwn(capabilities, "extensions") || !isObject(capabilities.extensions)) return false;
  return Object.hasOwn(capabilities.extensions, TASKS_EXTENSION_ID) && isObject(capabilities.extensions[TASKS_EXTENSION_ID]);
}

/**
 * MCP_ASYNC_TASKS (D175 item 2): the `dev.lingodata/crud.async` key, `prefer` or `require`; undefined when absent.
 * Another value fails with INVALID_INPUT, as `readRequestMeta` does for `prefer`.
 */
export function asyncDeclarationOf(meta: Record<string, unknown>): "prefer" | "require" | undefined {
  const value = Object.hasOwn(meta, metaKey("async")) ? meta[metaKey("async")] : undefined;
  if (value === undefined || value === "prefer" || value === "require") return value;
  throw new CrudError("INVALID_INPUT", `the _meta key ${metaKey("async")} must be "prefer" or "require"`, { rule: "MCP_ASYNC_TASKS" });
}

/**
 * The `traceparent` of the Server's own span for a Correlation ID the engine generated: version `00`, the Correlation
 * ID as the trace-id, a random parent-id and no trace flags (MCP_META_TRACEPARENT, W3C Trace Context; S40).
 */
export function ownTraceparent(correlationId: string): string | undefined {
  const traceId = correlationId.replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(traceId) || /^0+$/.test(traceId)) return undefined;
  const span = new Uint8Array(8);
  do crypto.getRandomValues(span);
  while (span.every((byte) => byte === 0));
  return `00-${traceId}-${Array.from(span, (byte) => byte.toString(16).padStart(2, "0")).join("")}-00`;
}

/**
 * MCP_SCHEMA_META (D152): the `schema` annotation of a read of a Collection with a registered schema, `{ collection,
 * version }` (`version` null when the schema has none stored, D144), as the value of the `_meta` key
 * `dev.lingodata/crud.schema`; undefined for an annotation that is absent or not of that shape.
 */
function schemaLink(annotations: ResultMeta["annotations"]): { collection: string; version: unknown } | undefined {
  const link = annotations !== undefined && Object.hasOwn(annotations, "schema") ? annotations.schema : undefined;
  if (!isObject(link) || typeof link.collection !== "string") return undefined;
  return { collection: link.collection, version: link.version ?? null };
}

/**
 * Result `_meta` (MCP_META_KEYS, MCP_ERROR_META): `specs`, the counts, `upserted` when the engine reports it, the
 * Warnings when there are any (the failing Warnings of STRICT_WARNINGS are never among them, MCP_STRICT_WARNINGS:
 * the engine keeps them in the error data), `nextCursor` when it is a string, the link to the schema of the read
 * Collection (MCP_SCHEMA_META, D152) and the request's `traceparent` when it was valid (MCP_META_TRACEPARENT, D103).
 */
export function resultMeta(
  meta: Pick<ResultMeta, "specs" | "warnings" | "matchedCount" | "modifiedCount" | "upserted" | "nextCursor" | "annotations">,
  traceparent: string | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = { [metaKey("specs")]: { ...meta.specs } };
  if (typeof meta.matchedCount === "number") out[metaKey("matchedCount")] = meta.matchedCount;
  if (typeof meta.modifiedCount === "number") out[metaKey("modifiedCount")] = meta.modifiedCount;
  if (typeof meta.upserted === "boolean") out[metaKey("upserted")] = meta.upserted;
  if (meta.warnings.length > 0) out[metaKey("warnings")] = meta.warnings.map((warning) => ({ ...warning }));
  if (typeof meta.nextCursor === "string") out[metaKey("nextCursor")] = meta.nextCursor;
  const link = schemaLink(meta.annotations);
  if (link !== undefined) out[metaKey("schema")] = link;
  if (traceparent !== undefined) out.traceparent = traceparent;
  return out;
}
