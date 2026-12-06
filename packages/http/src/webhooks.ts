// Standard Webhooks 1.0.0 signing and verification (HTTP_ASYNC_STANDARD_WEBHOOKS, ASYNC_CALLBACK_SIGNATURE, D171).
// Used by the Server to sign callbacks and by `@crud-api/http/client` to verify them. It imports nothing from the
// Server modules (D110) and nothing from `node:*` (D10): Web Crypto, TextEncoder and atob/btoa only.

/** Signed content is `${id}.${timestamp}.${body}` in UTF-8; the header names are fixed by the specification. */
const ID_HEADER = "webhook-id";
const TIMESTAMP_HEADER = "webhook-timestamp";
const SIGNATURE_HEADER = "webhook-signature";

const SECRET_KEY_PREFIX = "whsk_";
const PUBLIC_KEY_PREFIX = "whpk_";
const SECRET_PREFIX = "whsec_";
/** Fixed PKCS#8 prefix of a raw 32-byte Ed25519 seed (RFC 8410). */
const PKCS8_ED25519_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const TIMESTAMP = /^[0-9]{1,15}$/;
/** Most entries of `webhook-signature` that are read: a header cannot force unbounded crypto work (D171). */
const MAX_SIGNATURES = 10;
const ED25519 = { name: "Ed25519" } as const;
const HMAC = { name: "HMAC", hash: "SHA-256" } as const;
const encoder = new TextEncoder();

type Bytes = Uint8Array<ArrayBuffer>;
// The packages compile without the DOM library, so Web Crypto types are derived from the global `crypto`.
type Key = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
type Usages = Parameters<typeof crypto.subtle.importKey>[4];

/** Raised by {@link verifyWebhook} when a delivery cannot be trusted (HTTP_ASYNC_STANDARD_WEBHOOKS). */
export class WebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookVerificationError";
  }
}

/** A key pair for `v1a` signatures: the Server keeps `secretKey`, receivers get `publicKey`. */
export interface WebhookKeys {
  /** `whsk_` followed by the base64 of the 32-byte Ed25519 seed. */
  readonly secretKey: string;
  /** `whpk_` followed by the base64 of the 32 raw public key bytes. */
  readonly publicKey: string;
}

/** Input of {@link signWebhook}. With both `secretKey` and `secret`, the header carries both signatures. */
export interface SignWebhookOptions {
  /** The `webhook-id` value (unique per message). */
  readonly id: string;
  /** The `webhook-timestamp` value: Unix time in seconds. */
  readonly timestamp: string | number;
  /** The exact request body that will be sent. */
  readonly body: string;
  /** `v1a` signer: `whsk_` + base64 of the 32-byte seed. */
  readonly secretKey?: string;
  /** `v1` signer: `whsec_` + base64 of 24 to 64 bytes. */
  readonly secret?: string;
}

/** Input of {@link verifyWebhook}. */
export interface VerifyWebhookOptions {
  /** The request headers: a `Headers` object or a record, names matched case-insensitively. */
  readonly headers: Headers | Readonly<Record<string, string | undefined>>;
  /** The exact request body as received, before any parsing. */
  readonly body: string;
  /** Accepted `v1a` public keys (`whpk_…`). */
  readonly publicKeys?: readonly string[];
  /** Accepted `v1` secrets (`whsec_…`). */
  readonly secrets?: readonly string[];
  /** Allowed distance in seconds between the timestamp and `now()`; default 300. */
  readonly tolerance?: number;
  /** Clock in Unix milliseconds; default `Date.now`. */
  readonly now?: () => number;
}

const toBase64 = (bytes: Uint8Array): string => {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
};

/** Strict base64 decoding; `undefined` for text that is not canonical padded base64. */
const fromBase64 = (text: string): Bytes | undefined => {
  if (!BASE64.test(text)) return undefined;
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
  return bytes;
};

const decodeKey = (text: string, prefix: string, label: string): Bytes => {
  const bytes = text.startsWith(prefix) ? fromBase64(text.slice(prefix.length)) : undefined;
  if (bytes === undefined) throw new TypeError(`${label} must be "${prefix}" followed by base64`);
  return bytes;
};

const decodeSeed = (secretKey: string): Bytes => {
  const seed = decodeKey(secretKey, SECRET_KEY_PREFIX, "secret key");
  if (seed.length !== 32) throw new TypeError("secret key must hold a 32-byte Ed25519 seed");
  return seed;
};

const decodePublicKey = (publicKey: string): Bytes => {
  const bytes = decodeKey(publicKey, PUBLIC_KEY_PREFIX, "public key");
  if (bytes.length !== 32) throw new TypeError("public key must hold 32 raw Ed25519 bytes");
  return bytes;
};

const decodeSecret = (secret: string): Bytes => {
  const bytes = decodeKey(secret, SECRET_PREFIX, "secret");
  if (bytes.length < 24 || bytes.length > 64) throw new TypeError("secret must decode to 24 to 64 bytes");
  return bytes;
};

const importSeed = (seed: Bytes, extractable: boolean, usages: Usages): Promise<Key> => {
  const pkcs8 = new Uint8Array(PKCS8_ED25519_PREFIX.length + seed.length);
  pkcs8.set(PKCS8_ED25519_PREFIX);
  pkcs8.set(seed, PKCS8_ED25519_PREFIX.length);
  return crypto.subtle.importKey("pkcs8", pkcs8, ED25519, extractable, usages);
};

const contentOf = (id: string, timestamp: string, body: string): Bytes =>
  encoder.encode(`${id}.${timestamp}.${body}`);

/**
 * Derives the public key (`whpk_…`) of a `v1a` secret key (`whsk_…`): imports the seed as PKCS#8 and reads the `x`
 * member of the exported JWK (ASYNC_CALLBACK_SIGNATURE).
 */
export const publicKeyOf = async (secretKey: string): Promise<string> => {
  const key = await importSeed(decodeSeed(secretKey), true, ["sign"]);
  const { x } = await crypto.subtle.exportKey("jwk", key);
  if (x === undefined) throw new TypeError("the runtime did not export the Ed25519 public key");
  const base64 = x.replaceAll("-", "+").replaceAll("_", "/");
  return PUBLIC_KEY_PREFIX + base64 + "=".repeat((4 - (base64.length % 4)) % 4);
};

/**
 * Generates a `v1a` key pair from 32 random seed bytes. `random` receives a 32-byte array and returns the bytes to
 * use (it may fill and return its argument, as `crypto.getRandomValues` does); the default is
 * `crypto.getRandomValues`, so a fixed `random` gives a fixed pair.
 */
export const generateWebhookKeys = async (
  random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array = (bytes) => crypto.getRandomValues(bytes),
): Promise<WebhookKeys> => {
  const seed = random(new Uint8Array(32));
  if (seed.length !== 32) throw new TypeError("the random source must return 32 bytes");
  const secretKey = SECRET_KEY_PREFIX + toBase64(seed);
  return { secretKey, publicKey: await publicKeyOf(secretKey) };
};

/**
 * Signs a delivery and returns the `webhook-signature` header value: `v1a,…` for `secretKey`, `v1,…` for `secret`,
 * space separated with `v1a` first when both are given (HTTP_ASYNC_STANDARD_WEBHOOKS, ASYNC_CALLBACK_SIGNATURE).
 */
export const signWebhook = async (options: SignWebhookOptions): Promise<string> => {
  const { id, body, secretKey, secret } = options;
  if (secretKey === undefined && secret === undefined) throw new TypeError("signWebhook needs a secretKey or a secret");
  const content = contentOf(id, String(options.timestamp), body);
  const signatures: string[] = [];
  if (secretKey !== undefined) {
    const key = await importSeed(decodeSeed(secretKey), false, ["sign"]);
    signatures.push("v1a," + toBase64(new Uint8Array(await crypto.subtle.sign(ED25519, key, content))));
  }
  if (secret !== undefined) {
    const key = await crypto.subtle.importKey("raw", decodeSecret(secret), HMAC, false, ["sign"]);
    signatures.push("v1," + toBase64(new Uint8Array(await crypto.subtle.sign(HMAC.name, key, content))));
  }
  return signatures.join(" ");
};

const headerOf = (headers: VerifyWebhookOptions["headers"], name: string): string | undefined => {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === name) return value;
  return undefined;
};

const required = (headers: VerifyWebhookOptions["headers"], name: string): string => {
  const value = headerOf(headers, name);
  if (value === undefined || value.trim() === "") throw new WebhookVerificationError(`missing ${name} header`);
  return value;
};

/**
 * Verifies a delivery and returns its body parsed with `JSON.parse`, so plain JSON integers above 2^53 lose precision
 * there although the callback body keeps their digits (D173): a receiver that needs them exact parses the raw `body` it
 * passed in, once this resolves. Throws {@link WebhookVerificationError} on a missing header,
 * a timestamp farther than `tolerance` seconds from `now()`, or when no signature matches a configured public key
 * (`v1a`) or secret (`v1`), or when the header holds more than 10 entries. A `tolerance` that is not a finite, non-negative
 * number is a `TypeError` and a `now()` that is not finite a verification failure: neither disables the timestamp check.
 * Unknown signature versions are ignored; HMAC comparison is constant time
 * (`crypto.subtle.verify`). Configured keys that are malformed throw `TypeError`.
 */
export const verifyWebhook = async (options: VerifyWebhookOptions): Promise<unknown> => {
  const { headers, body, publicKeys = [], secrets = [], tolerance = 300, now = Date.now } = options;
  // Fail closed (D171): a NaN or infinite tolerance would make every timestamp pass the check below.
  if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance < 0)
    throw new TypeError("tolerance must be a finite, non-negative number of seconds");
  const id = required(headers, ID_HEADER);
  const timestamp = required(headers, TIMESTAMP_HEADER);
  const header = required(headers, SIGNATURE_HEADER);
  if (!TIMESTAMP.test(timestamp)) throw new WebhookVerificationError(`malformed ${TIMESTAMP_HEADER} header`);
  const current = now();
  // Fail closed (D171): `Math.abs(NaN) > x` is false, so a clock that is not a finite number would skip the check.
  if (typeof current !== "number" || !Number.isFinite(current)) throw new WebhookVerificationError("the clock did not return a finite time");
  if (Math.abs(current - Number(timestamp) * 1000) > tolerance * 1000)
    throw new WebhookVerificationError(`${TIMESTAMP_HEADER} is outside the tolerance of ${tolerance} seconds`);
  const entries = header.split(" ").filter((entry) => entry !== "");
  if (entries.length > MAX_SIGNATURES) throw new WebhookVerificationError(`${SIGNATURE_HEADER} holds more than ${MAX_SIGNATURES} signatures`);

  const content = contentOf(id, timestamp, body);
  const keys = {
    v1a: await Promise.all(
      publicKeys.map((publicKey) => crypto.subtle.importKey("raw", decodePublicKey(publicKey), ED25519, false, ["verify"])),
    ),
    v1: await Promise.all(secrets.map((secret) => crypto.subtle.importKey("raw", decodeSecret(secret), HMAC, false, ["verify"]))),
  };
  let matched = false;
  for (const entry of entries) {
    const comma = entry.indexOf(",");
    if (comma < 0) continue;
    const version = entry.slice(0, comma);
    if (version !== "v1a" && version !== "v1") continue;
    const signature = fromBase64(entry.slice(comma + 1));
    if (signature === undefined) continue;
    for (const key of keys[version]) {
      if (await crypto.subtle.verify(version === "v1a" ? ED25519 : HMAC.name, key, signature, content)) matched = true;
    }
    if (matched) break;
  }
  if (!matched) throw new WebhookVerificationError("no matching signature");
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new WebhookVerificationError("the body is not JSON");
  }
};
