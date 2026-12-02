// Pure operations: Resource IDs (Base 3.1.3).
import { assertValidId, createUuidV7, formatCompositeId, idKindOf, parseCompositeId, uuidBase64urlToHex, uuidHexToBase64url } from "@crud-api/core";
import type { OperationHandler } from "../registry.ts";
import { fromDescription } from "@crud-api/conformance";
import { inputOf, keySpecOf, pathsOf } from "./util.ts";

const bytesOfBase64 = (text: unknown): Uint8Array => Uint8Array.from(atob(String(text)), (c) => c.charCodeAt(0));

/**
 * `uuidv7`: input `{ clock: <Unix time in ms>, random: <base64 of the 10 random bytes> }`; expect the UUIDv7 text in
 * `uuid-hex`: the 48-bit timestamp, version 7, variant 10, the random bits.
 */
const uuidv7Op: OperationHandler = {
  run(input) {
    const i = inputOf(input, "uuidv7");
    const random = bytesOfBase64(i.random);
    return createUuidV7(() => Number(i.clock), (bytes) => (bytes.set(random), bytes))();
  },
};

/**
 * `uuidBase64url`: input `{ hex: <uuid-hex> }` gives the `uuid-base64url` text; `{ base64url: <uuid-base64url> }` gives the
 * `uuid-hex` text. Errors: `INVALID_INPUT` (rule `ID_UUID` for a `hex` that is not a UUID in `uuid-hex`, `ID_UUID_BASE64URL`
 * for a `base64url` that is not a canonical `uuid-base64url`).
 */
const uuidBase64urlOp: OperationHandler = {
  run(input) {
    const i = inputOf(input, "uuidBase64url");
    if (typeof i.hex === "string") return uuidHexToBase64url(i.hex);
    if (typeof i.base64url === "string") return uuidBase64urlToHex(i.base64url);
    throw new Error("uuidBase64url: input needs hex or base64url");
  },
};

/**
 * `idKind`: input a text; expect (list) the kinds of Resource ID it belongs to, most specific first (`uuid-hex`,
 * `uuid-base64url`, `slug`, `string`), empty when it is not a valid Resource ID (ID_STRING).
 */
const idKindOp: OperationHandler = {
  run(input) {
    if (typeof input !== "string") throw new Error("idKind: input must be text");
    return idKindOf(input);
  },
};

/**
 * `formatCompositeId`: input `{ values: [<description>, ...], key: [<field path text>, ...] }`; expect the composite
 * Resource ID text (urlencoded pairs of field path and value, in key order).
 */
const formatCompositeIdOp: OperationHandler = {
  run(input) {
    const i = inputOf(input, "formatCompositeId");
    return formatCompositeId((i.values as unknown[]).map((d) => fromDescription(d)), pathsOf(i.key));
  },
};

/** `parseCompositeId`: input `{ text, key: [<field path text>, ...] }`; expect the list of described key values, in key order. Error: `INVALID_INPUT`. */
const parseCompositeIdOp: OperationHandler = {
  run(input) {
    const i = inputOf(input, "parseCompositeId");
    return parseCompositeId(String(i.text), pathsOf(i.key));
  },
};

/**
 * `assertValidId`: input `{ id, key? }` (`key` as in `normalizeProjection`: `"_id"` needs a string without control
 * characters, ID_STRING; a list of paths needs a composite ID); expect `true`. Error: `INVALID_INPUT`.
 */
const assertValidIdOp: OperationHandler = {
  run(input) {
    const i = inputOf(input, "assertValidId");
    assertValidId(i.id, keySpecOf(i.key));
    return true;
  },
};

export const idOps: Record<string, OperationHandler> = {
  uuidv7: uuidv7Op,
  uuidBase64url: uuidBase64urlOp,
  idKind: idKindOp,
  formatCompositeId: formatCompositeIdOp,
  parseCompositeId: parseCompositeIdOp,
  assertValidId: assertValidIdOp,
};
