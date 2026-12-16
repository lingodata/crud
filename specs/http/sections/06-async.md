---
spec: http
section: "6"
title: Asynchronous operations
reviewed: 2026-11-30
---

# 6. Asynchronous operations

:::caution[Requires the Asynchronous operations extension]
This section maps the **[Asynchronous operations extension](/async/async/)** (`async ^0.3.0`) to HTTP. It applies only to Servers that support that extension; Servers that do not support it ignore this section, and every operation is synchronous.
:::

## 6.1 Negotiation

```yaml rule
code: HTTP_ASYNC_PREFER
requirement: MUST
text: >
  A Client that prefers asynchronous processing (Async
  `ASYNC_CLIENT_PREFER`) MUST send `Prefer: respond-async`
  ([RFC 7240](https://www.rfc-editor.org/rfc/rfc7240)).
```

```yaml rule
code: HTTP_ASYNC_EXPECT
requirement: MUST
text: >
  A Client that requires asynchronous processing (Async
  `ASYNC_CLIENT_REQUIRE`) MUST send either the `async=require` parameter
  of the `respond-async` preference
  (`Prefer: respond-async; async=require`, a preference parameter of
  [RFC 7240, section 2](https://www.rfc-editor.org/rfc/rfc7240#section-2))
  or `Expect: 202-accepted`. Servers MUST accept both. Clients SHOULD send
  the preference parameter.
```

```yaml rule
code: HTTP_ASYNC_417
requirement: MUST
text: >
  When the negotiation fails (Async `ASYNC_SERVER_MATRIX`), the Server MUST
  respond with the `NEGOTIATION` code and the status
  `417 Expectation Failed` when the request sent `Expect: 202-accepted`
  ([RFC 9110, section 15.5.18](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.18)),
  or `400 Bad Request` otherwise, including an operation that runs only
  asynchronously when the Client declared nothing.
```

:::note[Rationale]
Some HTTP implementations refuse to send `Expect` with any value other than `100-continue`, and some servers and intermediaries answer such an expectation with `417` before the application reads the request, as RFC 9110 ([section 10.1.1](https://www.rfc-editor.org/rfc/rfc9110#section-10.1.1)) allows. The preference parameter travels in `Prefer`, which they pass through unchanged. `417` describes an expectation that failed, so it is used only when the request carried one.
:::

:::tip[Example]
```http
DELETE /orders?status=old HTTP/1.1
Prefer: respond-async; async=require
```
A Server that can run the `deleteByQuery` only synchronously responds `400 Bad Request` with the `NEGOTIATION` code; the same request with `Expect: 202-accepted` instead receives `417 Expectation Failed`.
:::

## 6.2 Accepting an operation

```yaml rule
code: HTTP_ASYNC_202
requirement: MUST
text: >
  When the Server runs an operation asynchronously, it MUST respond
  `202 Accepted`, with the Operation ID in the `Operation-ID` header field
  and the URL of the operation state in the `Location` header field.
```

```yaml rule
code: HTTP_ASYNC_OPERATIONS_PATH
requirement: SHOULD
text: >
  When the operation state is served by the same API, its URL SHOULD be
  `/@operations/:operationId`, relative to the base URL of the API. Servers
  MAY use any other URL, including on another host.
```

## 6.3 Operation state

```yaml rule
code: HTTP_ASYNC_POLL_425
requirement: MUST
text: >
  While the operation is pending, `GET` on the operation URL MUST respond
  `425 Too Early`, with the state (`status: "pending"`) and, when known,
  the progress in the body, and SHOULD include `Retry-After`.
```

```yaml rule
code: HTTP_ASYNC_POLL_DONE
requirement: MUST
text: >
  When the operation has completed, `GET` on the operation URL MUST respond
  with the status code, header fields and body that the synchronous
  response would have had, for both success and failure (Async
  `ASYNC_POLL_SUCCESS` and `ASYNC_POLL_FAILURE`). The `Correlation-ID`
  header field follows Base `META_CORRELATION_ID` for the poll: a
  completed response (and the `done` event of `HTTP_ASYNC_SSE`) carries
  the Correlation ID the poll sends, or else the one of the original
  request. A `425 Too Early` response, an event stream response and a
  failed lookup carry the Correlation ID the poll sends, or else, when
  the state is known and the original request sent one, that one. A
  callback carries the one of the original request.
```

```yaml rule
code: HTTP_ASYNC_EXPIRES
requirement: MUST
since: 0.3.0
text: >
  When the state of an operation has `expiresAt` (Async `ASYNC_RETENTION`),
  every response to `GET` on the operation URL MUST include the `Expires`
  header field with that instant
  ([RFC 9111, section 5.3](https://www.rfc-editor.org/rfc/rfc9111#section-5.3)),
  and the body of a `425 Too Early` response MUST also carry it as
  `expiresAt`, in ISO 8601 format. Completed operations carry it only in
  `Expires`, since their body is the synchronous response.
```

:::tip[Example]
```http
GET /@operations/0190a5f2-9a00-7c00-8000-00000000abcd

HTTP/1.1 425 Too Early
Retry-After: 5
Expires: Thu, 05 Nov 2026 18:20:00 GMT
Content-Type: application/json

{ "status": "pending", "progress": { "done": 12000, "total": 50000 },
  "expiresAt": "2026-11-05T18:20:00.000Z" }
```
When the `deleteByQuery` completes, the same request returns `204 No Content` with `Modified-Count: 50000`, as the synchronous response would, and the same `Expires`.
:::

:::note[Rationale]
`202 Accepted` is the response to the original request. Responding to polls of a pending operation with a different status (`425`) keeps every `2xx` poll response equal to the final result, so a Client never mistakes a progress object for the Result.
:::

## 6.4 Progress stream

```yaml rule
code: HTTP_ASYNC_SSE
requirement: MAY
text: >
  Servers MAY stream the state of an operation as
  [Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html)
  when the Client requests the operation URL with
  `Accept: text/event-stream`: `progress` events carry the progress, and a
  final `done` event carries the completed state, after which the stream
  ends.
```

## 6.5 Callbacks

```yaml rule
code: HTTP_ASYNC_CALLBACK_HEADERS
requirement: MAY
text: >
  The callback URLs (Async `ASYNC_CALLBACK_URL` and
  `ASYNC_CALLBACK_ERROR_URL`) MAY be sent in the `Callback` and
  `Callback-Error` request header fields. The `Location` of the operation
  state MUST be sent even when callbacks are requested (Async
  `ASYNC_CALLBACK_POLL_FALLBACK`).
```

```yaml rule
code: HTTP_ASYNC_STANDARD_WEBHOOKS
requirement: MUST
text: >
  Callbacks MUST be `POST` requests that conform to
  [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/3d65b1824b6697f05a5a4584e7062bd23512fc8e/spec/standard-webhooks.md)
  1.0, as revised on 2026-11-18: the `webhook-id` header field MUST be the
  Operation ID, and the `webhook-timestamp` and `webhook-signature` header
  fields MUST be sent and computed as that specification defines. Servers
  SHOULD sign with the asymmetric scheme `v2a` (Ed25519 over the SHA-256 of
  `endpoint_id.msg_id.timestamp.payload`, keys `whsk_` and `whpk_`) and
  MAY also sign with the symmetric scheme `v1` (HMAC-SHA256, secrets
  `whsec_`), but MUST NOT sign with a `v1` secret that another receiver
  also holds. Servers MUST NOT send the deprecated scheme `v1a`. With
  `v2a`, the endpoint ID, without `.`, MUST depend on the callback URL and,
  when the Server identifies the Client that sent the request, on that
  Client, and be the same for every delivery to that URL for that Client.
  The `202 Accepted` response MUST carry the endpoint ID of the `Callback`
  URL in the `Callback-Endpoint-Id` header field and that of the
  `Callback-Error` URL in the `Callback-Error-Endpoint-Id` header field,
  each when that URL was accepted; the Server MUST document how Clients
  obtain the public keys.
```

:::note[Endpoint IDs]
In Standard Webhooks, the producer gives the consumer the endpoint ID together with the public key when the endpoint is created. Here the Client names its callback URL in each request, so the Server returns the endpoint ID in the `202` instead, and the receiver verifies with the one of the request that named its URL. Binding the URL makes a delivery signed for one URL fail verification at another, even when one key pair signs for every URL. Binding the Client makes a callback that another Client requested for the same URL fail too: without it, any Client could name someone else's URL and have the Server send there a genuinely signed message about an operation of its own. A Server can, for example, use `ep_` followed by the base64url SHA-256 of the URL, preceded by a key of the Client and a line feed when it has one. When the Server does not identify Clients, every Client can name every URL, and the endpoint ID binds only the URL.

A `v1` secret is a shared key: whoever can verify can also sign. One secret for every receiver lets each receiver forge callbacks to the others, so a Server signs with `v1` only when each receiver has a secret of its own.
:::

```yaml rule
code: HTTP_ASYNC_CALLBACK_PAYLOAD
requirement: MUST
text: >
  The callback body MUST be a JSON object with `type`
  (`crud.operation.succeeded` or `crud.operation.failed`), `timestamp`
  (ISO 8601, when the operation completed) and `data`, an object with the
  `operationId` and the completed state: the `status` code, the `headers`
  and the `body` of the response that the operation URL returns. The
  `headers` object holds every header field of that response, with
  lowercase names.
```

```yaml rule
code: HTTP_ASYNC_CALLBACK_LARGE
requirement: MAY
text: >
  When the body exceeds the size the Server accepts for callbacks, the
  Server MAY omit `data.body` and set `data.truncated` to `true`; the
  Client then retrieves the state from the operation URL.
```

```yaml rule
code: HTTP_ASYNC_CALLBACK_RETRIES
requirement: SHOULD
text: >
  Servers SHOULD retry failed deliveries as recommended by Standard
  Webhooks: only `2xx` responses are successful, retries use exponential
  backoff with jitter, `410 Gone` stops deliveries to that URL, and
  `Retry-After` is honored.
```

:::tip[Example]
```http
POST /hooks/crud HTTP/1.1
Host: client.example.com
Content-Type: application/json
webhook-id: 0190a5f2-9a00-7c00-8000-00000000abcd
webhook-timestamp: 1793816405
webhook-signature: v2a,FPox/NNG7upFVVUaOEdEUFG/ZPF8AcE6th4eXvBHy9+p/aSc74c45XKaqPpSK/Ks8ltqKicefYuCvj88SRGKDw==

{ "type": "crud.operation.succeeded",
  "timestamp": "2026-11-04T18:20:00.000Z",
  "data": {
    "operationId": "0190a5f2-9a00-7c00-8000-00000000abcd",
    "status": 204,
    "headers": { "modified-count": "50000",
                 "expires": "Thu, 05 Nov 2026 18:20:00 GMT" },
    "body": null
  } }
```
The `headers` object is shortened here. The `v2a` signature is computed over the body as shown, with the endpoint ID `ep_3fp_Ofga3J5MAowAtqxAgkfKz-0apZD1TxNWceSg5q0` (`ep_` and the base64url SHA-256 of `https://client.example.com/hooks/crud`, for a request without a Client identity; the `202` returned it in `Callback-Endpoint-Id`) and the key pair of [RFC 8032, section 7.1](https://www.rfc-editor.org/rfc/rfc8032#section-7.1), test 1.
:::
