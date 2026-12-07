import * as client from "@crud-api/http/client";
import {
  WebhookVerificationError,
  generateWebhookKeys,
  publicKeyOf,
  signWebhook,
  verifyWebhook,
  webhookEndpointId,
} from "@crud-api/http/webhooks";
import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);

// Published Standard Webhooks v1 example (recomputed with HMAC-SHA256 through Python and openssl before asserting).
const SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const ID = "msg_p5jXN8AQM9LWM0D4loKWxJek";
const TIMESTAMP = "1614265330";
const BODY = '{"test": 2432232314}';
const V1 = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";

// RFC 8032 test 1 key pair; the v2a signature of the fixed content over ENDPOINT was computed with node:crypto
// (`crypto.sign(null, sha256(content), key)`, pure Ed25519 over the 32-byte digest).
const SEED_HEX = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const SECRET_KEY = "whsk_nWGxne/9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A=";
const PUBLIC_KEY = "whpk_11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=";
const ENDPOINT = "ep_test";
const V2A =
  "v2a,mmI3tJqhwFVrOElZHmCTzRsYW2KIi6iD5dqJ3/sNji70HZ/qREq0eqFo54FpysA7Wqe1atNK3JZu5b8YHjcRBA==";

// The v2a example of the Standard Webhooks specification (revision 3d65b18), verbatim.
const SPEC = {
  id: "msg_2KWPBgLlAfxdpx2AI54pPJ85f4W",
  timestamp: "1674087231",
  endpointId: "ep_2fVZdC8Kx9TR4ZoCqHWt3NnLgRb",
  body: '{"type":"contact.created","timestamp":"2022-11-03T20:26:10.344522Z","data":{"id":"1f81eb52-5198-4599-803e-771906343485"}}',
  secretKey: "whsk_4uKPjji/dhB8w6GW3YYDnIMYvXcdHrvH6lidTr4Z+EY=",
  publicKey: "whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w=",
  signature: "v2a,kG9XaxZjAEpKB8KeQQb5G1Xp73YH5Rf5gxoWe7cg1kYMiyspdtZXe9w+dAwKeOurAwxfqmlOG/QR4m9s37DzAg==",
};

const seed = (): Uint8Array => Uint8Array.from(SEED_HEX.match(/../g)!.map((byte) => Number.parseInt(byte, 16)));
const now = (): number => 1614265330 * 1000 + 60_000;

const headers = (signature: string | undefined, id = ID, timestamp = TIMESTAMP): Record<string, string> => ({
  "webhook-id": id,
  "webhook-timestamp": timestamp,
  ...(signature === undefined ? {} : { "webhook-signature": signature }),
});

const rejects = async (promise: Promise<unknown>): Promise<WebhookVerificationError> => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof WebhookVerificationError, String(error));
    return error;
  }
  throw new assert.AssertionError({ message: "expected a WebhookVerificationError" });
};

describe("Standard Webhooks (HTTP_ASYNC_STANDARD_WEBHOOKS, ASYNC_CALLBACK_SIGNATURE, D171)", () => {
  test("the client subpath re-exports the verification", () => {
    assert.equal(client.verifyWebhook, verifyWebhook);
    assert.equal(client.WebhookVerificationError, WebhookVerificationError);
    assert.equal(client.webhookEndpointId, webhookEndpointId);
  });

  describe("v1 (HMAC-SHA256)", () => {
    test("signs the published example", async () => {
      assert.equal(await signWebhook({ id: ID, timestamp: TIMESTAMP, body: BODY, secret: SECRET }), V1);
    });

    test("verifies the published example and returns the parsed body", async () => {
      const parsed = await verifyWebhook({ headers: headers(V1), body: BODY, secrets: [SECRET], now });
      assert.deepEqual(parsed, { test: 2432232314 });
    });

    test("accepts a Headers object and any header name case", async () => {
      const object = new Headers({
        "Webhook-Id": ID,
        "WEBHOOK-TIMESTAMP": TIMESTAMP,
        "Webhook-Signature": V1,
      });
      assert.deepEqual(await verifyWebhook({ headers: object, body: BODY, secrets: [SECRET], now }), {
        test: 2432232314,
      });
      const record = {
        "Webhook-Id": ID,
        "Webhook-Timestamp": TIMESTAMP,
        "WEBHOOK-SIGNATURE": V1,
      };
      assert.deepEqual(await verifyWebhook({ headers: record, body: BODY, secrets: [SECRET], now }), {
        test: 2432232314,
      });
    });

    test("rejects a different secret, a tampered body and a tampered id", async () => {
      const other = "whsec_" + btoa("0123456789abcdef0123456789abcdef");
      await rejects(verifyWebhook({ headers: headers(V1), body: BODY, secrets: [other], now }));
      await rejects(verifyWebhook({ headers: headers(V1), body: BODY.replace("2432", "2433"), secrets: [SECRET], now }));
      await rejects(verifyWebhook({ headers: headers(V1, "msg_other"), body: BODY, secrets: [SECRET], now }));
    });

    test("rejects a secret that decodes to fewer than 24 or more than 64 bytes", async () => {
      const short = "whsec_" + btoa("x".repeat(23));
      const long = "whsec_" + btoa("x".repeat(65));
      for (const secret of [short, long])
        await assert.rejects(signWebhook({ id: ID, timestamp: TIMESTAMP, body: BODY, secret }), TypeError);
      assert.ok(await signWebhook({ id: ID, timestamp: TIMESTAMP, body: BODY, secret: "whsec_" + btoa("x".repeat(24)) }));
      assert.ok(await signWebhook({ id: ID, timestamp: TIMESTAMP, body: BODY, secret: "whsec_" + btoa("x".repeat(64)) }));
    });

    test("rejects a secret without the whsec_ prefix", async () => {
      await assert.rejects(
        signWebhook({ id: ID, timestamp: TIMESTAMP, body: BODY, secret: "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw" }),
        TypeError,
      );
    });
  });

  describe("v2a (Ed25519 over SHA-256, S88)", () => {
    test("signs and verifies the example of the specification", async () => {
      assert.equal(await publicKeyOf(SPEC.secretKey), SPEC.publicKey);
      assert.equal(await signWebhook(SPEC), SPEC.signature);
      const at = (): number => Number(SPEC.timestamp) * 1000;
      const parsed = await verifyWebhook({ headers: headers(SPEC.signature, SPEC.id, SPEC.timestamp), body: SPEC.body, publicKeys: [SPEC.publicKey], endpointId: SPEC.endpointId, now: at });
      assert.deepEqual(parsed, JSON.parse(SPEC.body));
    });

    test("another endpoint ID fails: a delivery signed for one URL does not verify at another", async () => {
      const at = (): number => Number(SPEC.timestamp) * 1000;
      await rejects(verifyWebhook({ headers: headers(SPEC.signature, SPEC.id, SPEC.timestamp), body: SPEC.body, publicKeys: [SPEC.publicKey], endpointId: "ep_other", now: at }));
    });

    test("an endpoint ID is required with a secret key or public keys, non-empty and without a dot", async () => {
      for (const endpointId of [undefined, "", "ep.1"]) {
        await assert.rejects(signWebhook({ id: ID, timestamp: TIMESTAMP, body: BODY, secretKey: SECRET_KEY, ...(endpointId === undefined ? {} : { endpointId }) }), TypeError);
        await assert.rejects(verifyWebhook({ headers: headers(V2A), body: BODY, publicKeys: [PUBLIC_KEY], ...(endpointId === undefined ? {} : { endpointId }), now }), TypeError);
      }
      // v1 alone needs none
      assert.equal(await signWebhook({ id: ID, timestamp: TIMESTAMP, body: BODY, secret: SECRET }), V1);
    });

    test("v1a, deprecated by Standard Webhooks, is an unknown version", async () => {
      const v1a = "v1a,fldxM4gAKugP6nnt1hdz3sgGfZ6d99nzrMFnZOELIxbzEHoVmAb2ADpkJK7zgPePmPsle0zV9jSeGlHFG2NVAw==";
      await rejects(verifyWebhook({ headers: headers(v1a), body: BODY, publicKeys: [PUBLIC_KEY], endpointId: ENDPOINT, now }));
    });

    test("webhookEndpointId: ep_ and the base64url SHA-256 of the serialized URL", async () => {
      const id = await webhookEndpointId("https://hooks.example.com/crud");
      assert.equal(id, "ep_NiN3G-L9VaK5Wc6dzCVWxANrwS78yJ_3uru8I_rK4ko");
      assert.equal(await webhookEndpointId(new URL("HTTPS://Hooks.Example.com:443/crud")), id);
      assert.notEqual(await webhookEndpointId("https://hooks.example.com/other"), id);
      assert.ok(!id.includes("."));
    });

    test("derives the RFC 8032 test 1 public key", async () => {
      assert.equal(await publicKeyOf(SECRET_KEY), PUBLIC_KEY);
      const raw = atob(PUBLIC_KEY.slice("whpk_".length));
      assert.equal(
        Array.from(raw, (char) => char.charCodeAt(0).toString(16).padStart(2, "0")).join(""),
        "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
      );
    });

    test("signs the same value on every runtime and verifies it", async () => {
      const signature = await signWebhook({ id: ID, timestamp: TIMESTAMP, body: BODY, secretKey: SECRET_KEY, endpointId: ENDPOINT });
      assert.equal(signature, V2A);
      assert.deepEqual(await verifyWebhook({ headers: headers(signature), body: BODY, publicKeys: [PUBLIC_KEY], endpointId: ENDPOINT, now }), {
        test: 2432232314,
      });
    });

    test("rejects a tampered body and a different public key", async () => {
      await rejects(verifyWebhook({ headers: headers(V2A), body: BODY + " ", publicKeys: [PUBLIC_KEY], endpointId: ENDPOINT, now }));
      const other = await generateWebhookKeys(() => new Uint8Array(32).fill(7));
      await rejects(verifyWebhook({ headers: headers(V2A), body: BODY, publicKeys: [other.publicKey], endpointId: ENDPOINT, now }));
    });

    test("rejects a secret key that is not 32 bytes or lacks the prefix", async () => {
      await assert.rejects(publicKeyOf("whsk_" + btoa("short")), TypeError);
      await assert.rejects(publicKeyOf(SECRET_KEY.slice("whsk_".length)), TypeError);
    });
  });

  describe("several signatures", () => {
    test("signs with both keys: v2a first, separated by one space", async () => {
      const value = await signWebhook({
        id: ID,
        timestamp: TIMESTAMP,
        body: BODY,
        secretKey: SECRET_KEY,
        endpointId: ENDPOINT,
        secret: SECRET,
      });
      assert.equal(value, `${V2A} ${V1}`);
    });

    test("verifies with either key", async () => {
      const both = `${V2A} ${V1}`;
      const expected = { test: 2432232314 };
      assert.deepEqual(await verifyWebhook({ headers: headers(both), body: BODY, publicKeys: [PUBLIC_KEY], endpointId: ENDPOINT, now }), expected);
      assert.deepEqual(await verifyWebhook({ headers: headers(both), body: BODY, secrets: [SECRET], now }), expected);
      assert.deepEqual(
        await verifyWebhook({ headers: headers(both), body: BODY, publicKeys: [PUBLIC_KEY], endpointId: ENDPOINT, secrets: [SECRET], now }),
        expected,
      );
    });

    test("a non matching signature before a matching one does not stop the search", async () => {
      const value = `v1,${btoa("x".repeat(32))} v2,whatever ${V2A}`;
      assert.deepEqual(await verifyWebhook({ headers: headers(value), body: BODY, publicKeys: [PUBLIC_KEY], endpointId: ENDPOINT, now }), {
        test: 2432232314,
      });
    });

    test("an unsigned secret or public key list matches nothing", async () => {
      await rejects(verifyWebhook({ headers: headers(`${V2A} ${V1}`), body: BODY, now }));
      await rejects(verifyWebhook({ headers: headers(`${V2A} ${V1}`), body: BODY, publicKeys: [], secrets: [], now }));
    });
  });

  describe("verification failures", () => {
    test("missing headers", async () => {
      await rejects(verifyWebhook({ headers: headers(undefined), body: BODY, secrets: [SECRET], now }));
      await rejects(verifyWebhook({ headers: { "webhook-timestamp": TIMESTAMP, "webhook-signature": V1 }, body: BODY, secrets: [SECRET], now }));
      await rejects(verifyWebhook({ headers: { "webhook-id": ID, "webhook-signature": V1 }, body: BODY, secrets: [SECRET], now }));
      await rejects(verifyWebhook({ headers: new Headers(), body: BODY, secrets: [SECRET], now }));
    });

    test("timestamp outside the tolerance (default 300 seconds), past and future", async () => {
      const base = 1614265330 * 1000;
      const check = (at: number, tolerance?: number): Promise<unknown> =>
        verifyWebhook({
          headers: headers(V1),
          body: BODY,
          secrets: [SECRET],
          now: () => at,
          ...(tolerance === undefined ? {} : { tolerance }),
        });
      await check(base + 300_000);
      await check(base - 300_000);
      await rejects(check(base + 300_001));
      await rejects(check(base - 300_001));
      await check(base + 600_000, 600);
      await rejects(check(base + 600_001, 600));
    });

    test("a tolerance that is not a finite non-negative number fails closed with a TypeError (never disables the check)", async () => {
      const old = now; // a delivery a minute off, which the default tolerance accepts
      for (const tolerance of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, "300" as unknown as number]) {
        await assert.rejects(
          verifyWebhook({ headers: headers(V1), body: BODY, secrets: [SECRET], now: () => old() + 10 ** 12, tolerance }),
          TypeError,
          String(tolerance),
        );
      }
      await verifyWebhook({ headers: headers(V1), body: BODY, secrets: [SECRET], now, tolerance: 0 }).then(
        () => assert.fail("a tolerance of 0 is a valid number that rejects a minute"),
        (error: unknown) => assert.ok(error instanceof WebhookVerificationError),
      );
    });

    test("a now() that is not finite fails the delivery (never disables the check)", async () => {
      for (const at of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        await rejects(verifyWebhook({ headers: headers(V1), body: BODY, secrets: [SECRET], now: () => at }));
      }
    });

    test("at most 10 signature entries are read; more is refused before any crypto", async () => {
      const noise = Array.from({ length: 9 }, () => "v2,AAAA");
      await verifyWebhook({ headers: headers([...noise, V1].join(" ")), body: BODY, secrets: [SECRET], now });
      const error = await rejects(verifyWebhook({ headers: headers([...noise, "v2,AAAA", V1].join(" ")), body: BODY, secrets: [SECRET], now }));
      assert.match(error.message, /signature/);
      // Unknown or malformed entries count too, and runs of spaces do not add entries.
      await verifyWebhook({ headers: headers([...noise, "", "", V1].join(" ")), body: BODY, secrets: [SECRET], now });
    });

    test("a malformed timestamp", async () => {
      for (const timestamp of ["abc", "1614265330.5", "", " "])
        await rejects(verifyWebhook({ headers: headers(V1, ID, timestamp), body: BODY, secrets: [SECRET], now }));
    });

    test("a body that is not JSON, after the signature checks out", async () => {
      const body = "not json";
      const signature = await signWebhook({ id: ID, timestamp: TIMESTAMP, body, secret: SECRET });
      await rejects(verifyWebhook({ headers: headers(signature), body, secrets: [SECRET], now }));
    });

    test("defaults to the current time", async () => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = await signWebhook({ id: ID, timestamp, body: BODY, secret: SECRET });
      assert.deepEqual(await verifyWebhook({ headers: headers(signature, ID, timestamp), body: BODY, secrets: [SECRET] }), {
        test: 2432232314,
      });
      await rejects(verifyWebhook({ headers: headers(V1), body: BODY, secrets: [SECRET] }));
    });

    test("WebhookVerificationError is an Error with its own name", async () => {
      const error = await rejects(verifyWebhook({ headers: new Headers(), body: BODY, now }));
      assert.ok(error instanceof Error);
      assert.equal(error.name, "WebhookVerificationError");
    });
  });

  describe("generateWebhookKeys", () => {
    test("is deterministic for a fixed random source and matches RFC 8032 test 1", async () => {
      const keys = await generateWebhookKeys((bytes) => {
        bytes.set(seed());
        return bytes;
      });
      assert.deepEqual(keys, { secretKey: SECRET_KEY, publicKey: PUBLIC_KEY });
      assert.deepEqual(await generateWebhookKeys(() => seed()), keys);
    });

    test("uses crypto.getRandomValues by default and the pair signs and verifies", async () => {
      const first = await generateWebhookKeys();
      const second = await generateWebhookKeys();
      assert.match(first.secretKey, /^whsk_[A-Za-z0-9+/]{43}=$/);
      assert.match(first.publicKey, /^whpk_[A-Za-z0-9+/]{43}=$/);
      assert.notEqual(first.secretKey, second.secretKey);
      assert.equal(await publicKeyOf(first.secretKey), first.publicKey);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = await signWebhook({ id: ID, timestamp, body: BODY, secretKey: first.secretKey, endpointId: ENDPOINT });
      await verifyWebhook({ headers: headers(signature, ID, timestamp), body: BODY, publicKeys: [first.publicKey], endpointId: ENDPOINT });
    });
  });
});
