// Checks of the Subject of an operation (design 6.3 step 7): Resources, Field names, reserved Fields, Resource IDs.
import { formatPath, valuesEqual } from "@unquery/core";
import { CrudError } from "./errors.ts";
import { KNOWN_RESERVED_FIELDS, type OwnedValues } from "./extensions.ts";
import { assertValidId, formatCompositeId, idKindOf, parseCompositeId, type IdOptions } from "./ids.ts";
import { cloneValue, isPlainObject } from "./patch.ts";
import type { CollectionInfo, ProviderCapabilities } from "./provider.ts";
import type { KeySpec, Resource, ResourceId } from "./types.ts";
import type { Warning } from "./warnings.ts";

/** SUB_RESOURCES_CREATE, SUB_RESOURCE_REPLACE: a Resource is a plain object. */
export function assertResource(value: unknown, rule: string): asserts value is Resource {
  if (!isPlainObject(value)) throw new CrudError("INVALID_INPUT", "a Resource must be an object", { rule });
}

/**
 * FIELDS_NAMES, FIELDS_NO_PREFIXES: every Field name, at every depth of plain objects (also inside arrays), is
 * non-empty and does not start with `$` or `@`. Host values (Map, Set, Date, ...) are values, not Fields, and are
 * not entered (D47). `code` is INVALID_INPUT for a Subject Resource and INVALID_PATCH for the result of a patch.
 * `at` is the path of `value` (Field names and array indexes); the values whose path `owned` accepts, and everything
 * inside them, are skipped: an extension reads them itself (D138).
 */
export function checkFieldNames(
  value: unknown,
  code: "INVALID_INPUT" | "INVALID_PATCH" = "INVALID_INPUT",
  at: readonly (string | number)[] = [],
  owned: OwnedValues | null = null,
): void {
  if (owned !== null && at.length > 0 && owned(at)) return;
  if (Array.isArray(value)) {
    for (const [i, element] of value.entries()) checkFieldNames(element, code, [...at, i], owned);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const name of Object.keys(value)) {
    if (name === "") {
      throw new CrudError(code, `a Field name must not be empty${at.length > 0 ? ` (inside ${formatPath(at)})` : ""}`, { rule: "FIELDS_NAMES" });
    }
    if (name.startsWith("$") || name.startsWith("@")) {
      throw new CrudError(code, `the Field name ${JSON.stringify(name)} must not start with "$" or "@"`, { rule: "FIELDS_NO_PREFIXES" });
    }
    checkFieldNames(value[name], code, [...at, name], owned);
  }
}

/**
 * FIELDS_RESERVED_UNSUPPORTED: reserved top-level Fields of extensions that are not enabled (`_meta` without
 * Metadata) are dropped, each with a FIELD_IGNORED Warning. Fields handled by an enabled extension are kept.
 * Returns the same object when nothing is dropped.
 */
export function dropReservedFields(resource: Resource, handled: ReadonlySet<string>, warn: (w: Warning) => void): Resource {
  let result = resource;
  for (const field of Object.keys(KNOWN_RESERVED_FIELDS)) {
    if (handled.has(field) || !Object.hasOwn(result, field)) continue;
    const { [field]: _, ...rest } = result;
    result = rest;
    warn(reservedIgnored(field));
  }
  return result;
}

function reservedIgnored(field: string): Warning {
  return {
    code: "FIELD_IGNORED",
    message: `the reserved Field ${field} of the ${KNOWN_RESERVED_FIELDS[field]} extension is not supported and was ignored`,
    field,
  };
}

/**
 * FIELDS_RESERVED_UNSUPPORTED on a Resource changed by the Client (patch, clone): the rule covers "a received
 * value", so only what the Client's input introduced or changed is dropped. For each reserved top-level Field of an
 * extension that is not enabled, `next` gets back the value stored in `previous` (or loses the Field when `previous`
 * has none); a FIELD_IGNORED Warning is reported only when the Client changed it, once per Field across the calls
 * sharing `reported` (the Client sent the patch once). A stored value left untouched is kept without a Warning: it
 * is not Client input, and keeping it unchanged gives it no meaning. Returns `next` when nothing changes.
 */
export function dropReservedChanges(
  previous: Resource,
  next: Resource,
  handled: ReadonlySet<string>,
  warn: (w: Warning) => void,
  reported: Set<string> = new Set(),
): Resource {
  let result = next;
  for (const field of Object.keys(KNOWN_RESERVED_FIELDS)) {
    if (handled.has(field)) continue;
    const before = Object.hasOwn(previous, field);
    const after = Object.hasOwn(result, field);
    if (!before && !after) continue;
    const changed = before !== after || !valuesEqual(previous[field], result[field]);
    if (before) {
      // the stored value, in place when the Field is still there
      result = { ...result, [field]: cloneValue(previous[field]) };
    } else {
      const { [field]: _, ...rest } = result;
      result = rest;
    }
    if (changed && !reported.has(field)) {
      reported.add(field);
      warn(reservedIgnored(field));
    }
  }
  return result;
}

/** ID_KEY: whether the composite key is entirely at the top level, so that `_id` is not part of it. */
export function keyIsTopLevel(key: KeySpec): boolean {
  return key.kind === "composite" && key.paths.every((path) => path[0] !== "_id");
}

/**
 * FIELDS_RESERVED, ID_KEY: in a Collection whose composite key is at the top level, `_id` has no meaning. `code` is
 * INVALID_INPUT for a Subject Resource and INVALID_PATCH for the result of a patch (as D54).
 */
export function assertNoStrayId(resource: Resource, key: KeySpec, code: "INVALID_INPUT" | "INVALID_PATCH" = "INVALID_INPUT"): void {
  if (keyIsTopLevel(key) && Object.hasOwn(resource, "_id")) {
    throw new CrudError(code, "this Collection has a composite key at the top level: `_id` is reserved and cannot be sent", {
      rule: "FIELDS_RESERVED",
    });
  }
}

/**
 * SUB_ID, ID_INVALID: the Subject has a Resource ID (SUB_ID when it has none) and it is valid: a string without
 * control characters for an `_id` key (ID_STRING), the urlencoded pairs for a composite key (ID_COMP_KEY_URLENCODED).
 */
export function assertSubjectId(id: unknown, key: KeySpec, options: IdOptions = {}): asserts id is ResourceId {
  if (id === undefined) throw new CrudError("INVALID_INPUT", "the Subject needs a Resource ID", { rule: "SUB_ID" });
  assertValidId(id, key, options);
}

/**
 * The canonical text of a Resource ID: a composite ID has several texts (`%22a%22=1` and `a=1`), so IDs are compared
 * through `formatCompositeId(parseCompositeId(text))` (D30).
 */
export function canonicalId(id: ResourceId, key: KeySpec, options: IdOptions = {}): ResourceId {
  return key.kind === "id" ? id : formatCompositeId(parseCompositeId(id, key.paths, options), key.paths, options);
}

/**
 * SUB_WITH_IDS, RES_NO_IDS: a Client `_id` must first be a valid Resource ID (ID_INVALID: INVALID_INPUT); then the
 * provider must accept Client IDs and the ID must be of a kind the Collection accepts (`info.idKinds ??
 * capabilities.ids.kinds`), otherwise NEGOTIATION: a valid ID the Server cannot give to a new Resource (D113).
 * Composite keys are data the Client always sends, so they are not subject to `clientIds` (D48).
 */
export function assertClientId(id: unknown, info: CollectionInfo, caps: ProviderCapabilities): void {
  if (info.key.kind !== "id") return;
  assertValidId(id, info.key);
  const fail = (reason: string): never => {
    throw new CrudError("NEGOTIATION", `the Resource ID ${JSON.stringify(id)} cannot be used: ${reason}`, { rule: "RES_NO_IDS" });
  };
  if (!caps.ids.clientIds) fail("this Collection does not accept Resource IDs sent by the Client");
  const kinds = info.idKinds ?? caps.ids.kinds;
  if (!idKindOf(id).some((kind) => kinds.includes(kind))) fail(`this Collection accepts only ${kinds.join(", ")}`);
}
