// META_DOC_HASH (D119): the content hash of a Resource.
import { isPlainObject, type Resource } from "@crud-api/core";
import { createCodec, type Codec } from "@ecson/core";
import { base64url, crc32 } from "./crc32.ts";

const defaultCodec = createCodec();
const utf8 = new TextEncoder();

/** The content of a Resource: every Field but `_id` and `_meta`. */
export function contentOf(resource: Resource): Resource {
  const { _id: _, _meta: __, ...content } = resource;
  return content;
}

/** ECSON canonical serialization of the content (ECSON CANONICAL_JCS), with the Server's codec. */
export function canonicalContent(resource: Resource, codec: Codec = defaultCodec): string {
  return codec.stringify(contentOf(resource), { canonical: true });
}

/**
 * META_DOC_HASH: CRC-32 (ISO-HDLC) of the UTF-8 bytes of the ECSON canonical serialization of the Resource without
 * `_id` and `_meta`, its 4 bytes in big-endian order in base64url without padding. The same for any Representation:
 * the canonical form is always ECSON. `{ "name": "Ana", "total": 10 }` gives `5fWJ6A`.
 */
export function metaHash(resource: Resource, codec: Codec = defaultCodec): string {
  const crc = crc32(utf8.encode(canonicalContent(resource, codec)));
  return base64url(new Uint8Array([crc >>> 24, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff]));
}

/** The `_meta` of a stored Resource as an object (`{}` when it has none or it is not an object). */
export function storedMeta(resource: Resource | null | undefined): Record<string, unknown> {
  const meta = resource?._meta;
  return isPlainObject(meta) ? meta : {};
}
