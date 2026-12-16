---
spec: async
section: "1"
title: Asynchronous operations
reviewed: 2026-11-30
---

# 1. Asynchronous operations

The **Asynchronous operations** extension lets Client and Server agree that an operation runs in the background: the Server accepts it, returns an Operation ID, and the Client retrieves the outcome later, by polling or through a callback. It is optional: Servers that do not implement it are not required to follow any rule in this document. By default, every operation is synchronous.

This extension requires the Base Specification `^0.4.0`.

## 1.1 Negotiation

Neither Participant is required to declare its abilities. A Client that declares nothing is treated as a synchronous-only Client, and a Server that declares nothing is treated according to how it responds.

```yaml rule
code: ASYNC_CLIENT_PREFER
requirement: MAY
text: >
  A Client that supports both modes MAY declare a preference for
  asynchronous processing.
```

```yaml rule
code: ASYNC_CLIENT_REQUIRE
requirement: MAY
text: >
  A Client that supports only asynchronous processing MAY declare that it
  requires it.
```

```yaml rule
code: ASYNC_CLIENT_DEFAULT
requirement: MUST
text: >
  A Client that declares neither a preference nor a requirement MUST be
  treated as supporting only synchronous processing.
```

```yaml rule
code: ASYNC_SERVER_MATRIX
requirement: MUST
text: >
  The Server MUST respond according to the table below. A preference MUST
  NOT make an operation fail: when the Server cannot run the operation
  asynchronously, it MUST run it synchronously.
```

| | Client declares nothing | Client prefers async | Client requires async |
|---|---|---|---|
| **Server supports sync only** | sync | sync | `NEGOTIATION` error |
| **Server supports async only** | `NEGOTIATION` error | async | async |
| **Server supports both** | sync | async | async |

:::note[Rationale]
The absence of a declaration is the inference: no declaration means synchronous only, so no Participant has to guess the abilities of the other.
:::

```yaml rule
code: ASYNC_RUNNING_LIMIT
requirement: MAY
since: 0.3.0
text: >
  Servers MAY limit the operations they are running asynchronously at the
  same time, in total and for each Client, since each one holds resources
  of the Server until it completes. For an operation past the limit, a
  Server that supports both modes MUST respond as a Server that supports
  only synchronous processing (`ASYNC_SERVER_MATRIX`), and a Server that
  supports only asynchronous processing MUST fail with the `UNSUPPORTED`
  error. In both cases no operation is created.
```

## 1.2 Accepting an operation

```yaml rule
code: ASYNC_OPERATION_ID
requirement: MUST
text: >
  When the Server runs an operation asynchronously, it MUST respond
  immediately that the operation was accepted, with an Operation ID: a
  UUIDv7 in `uuid-hex` format that identifies the operation. Failures
  the Server detects before accepting the operation, by validating the
  request as for a synchronous call, MUST be reported synchronously, as
  for a synchronous call, and no operation is created.
```

```yaml rule
code: ASYNC_PROTOCOL_LOOKUP
requirement: MUST
text: >
  Each Protocol specification MUST define how a Client retrieves the
  state of an operation from its Operation ID.
```

:::note
For example, HTTP can return the URL of the operation in the `Location` header, and MCP can define a method that takes the Operation ID.
:::

## 1.3 Operation state

The state of an operation is one of **pending** (still running), **succeeded** or **failed**.

```yaml rule
code: ASYNC_POLL_PENDING
requirement: MUST
text: >
  While the operation runs, retrieving its state MUST indicate that it is
  pending.
```

```yaml rule
code: ASYNC_PROGRESS
requirement: MAY
text: >
  A pending state MAY include progress, as the number of items done and,
  when known, the total. Each Protocol specification MAY define how
  progress is pushed to the Client as it happens.
```

```yaml rule
code: ASYNC_POLL_SUCCESS
requirement: MUST
text: >
  When the operation has succeeded, retrieving its state MUST return the
  Result and the Metadata (such as counts, Warnings and specification
  versions) that a synchronous execution of the same operation would have
  returned.
```

```yaml rule
code: ASYNC_POLL_FAILURE
requirement: MUST
text: >
  When the operation has failed, retrieving its state MUST return the
  error data (Base section 3.4.4) that a synchronous execution would have
  returned, or the failure of an operation the Server ended
  (`ASYNC_STALLED`). The state holds only failures of the execution,
  since failures detected before accepting are reported synchronously
  (`ASYNC_OPERATION_ID`).
```

```yaml rule
code: ASYNC_RETENTION
requirement: SHOULD
text: >
  The state of an operation SHOULD include `expiresAt`, the instant until
  which the Server keeps it. While the operation runs, its state MUST NOT
  expire: the Server keeps it until the operation completes, and counts
  the retention from the completion. An `expiresAt` reported while the
  operation runs MUST NOT have passed, so the Server moves it forward as
  time passes, and the final `expiresAt` MUST NOT be earlier than any
  `expiresAt` reported before. After the final `expiresAt`, retrieving
  the state MUST fail with the `NOT_FOUND` error, with the `operation`
  target.
```

:::tip[Example]
A `deleteByQuery` that matches 50,000 Resources is accepted with the Operation ID `0190a5f2-9a00-7c00-8000-00000000abcd`. While it runs, its state is `{ "status": "pending", "progress": { "done": 12000, "total": 50000 }, "expiresAt": "2026-11-05T18:20:00.000Z" }`. When it succeeds, its state carries what the synchronous response would have carried: no Resources (`RES_EMPTY`) and the Modified Count `50000`, with `expiresAt` as Metadata.
:::

:::note[Rationale]
Servers do not declare retention outside their responses: each state says until when it is kept, so a Client knows when to stop polling from the state itself. A running state never expires, so an operation that completes late always has a final state to return and to send in a callback.
:::

```yaml rule
code: ASYNC_STALLED
requirement: SHOULD
since: 0.2.0
text: >
  The Server SHOULD limit how long an operation may run without an update
  of its state, counted from the last update: the accept or the last
  progress. An operation that reaches the limit MUST be ended by the
  Server as failed, with the `INTERNAL` error, and that final state is
  sent as for any other completion (`ASYNC_CALLBACK_URL`). When the
  operation completes after that, its outcome MUST be discarded: the
  state keeps the failure.
```

:::note[Rationale]
The limit counts from the last update, not from the accept, so a long operation that reports progress keeps running, while one that is stuck, or whose process stopped, still ends with a final state.
:::

:::caution
Ending an operation does not undo what it already did. A write that is ended may have changed Resources before the limit, or may change them later, and its failed state does not tell which. A Client that gets this failure for a write should read the data before it sends the write again.
:::

## 1.4 Callbacks

```yaml rule
code: ASYNC_CALLBACK_URL
requirement: MAY
text: >
  The Client MAY send a callback URL. When the operation completes, the
  Server MUST send its final state (`ASYNC_POLL_SUCCESS` or
  `ASYNC_POLL_FAILURE`) to that URL. A Server that does not send
  callbacks ignores the callback fields. A Server that does send them
  MUST check them whenever the request asks for asynchronous processing,
  before anything runs: a callback URL that is not an absolute `http` or
  `https` URL, or whose host the Server does not allow, fails the request
  with `INVALID_INPUT`. When the operation turns out to run synchronously,
  the Server sends no callback, since the response is the outcome. A
  request that does not ask for asynchronous processing has the callback
  fields ignored.
```

```yaml rule
code: ASYNC_CALLBACK_ERROR_URL
requirement: MAY
text: >
  The Client MAY send a separate callback URL for failures. When it does,
  the Server MUST send failed states to it instead of the callback URL.
  It is checked as `ASYNC_CALLBACK_URL` defines.
```

```yaml rule
code: ASYNC_CALLBACK_SIGNATURE
requirement: SHOULD
text: >
  Callbacks SHOULD be sent and signed as defined by
  [Standard Webhooks](https://www.standardwebhooks.com/), so that Clients
  can verify that they come from the Server.
```

```yaml rule
code: ASYNC_CALLBACK_POLL_FALLBACK
requirement: MUST
text: >
  Even when the Client sends a callback URL, the Server MUST keep the state
  of the operation retrievable by its Operation ID.
```

```yaml rule
code: ASYNC_CALLBACK_LIMIT
requirement: MAY
since: 0.3.0
text: >
  Servers MAY limit the callbacks they are delivering at the same time, in
  total and for each Client, since each delivery may be retried for hours.
  A callback past the limit is not sent, instead of `ASYNC_CALLBACK_URL`
  and `ASYNC_CALLBACK_ERROR_URL`; the Client retrieves the state by its
  Operation ID (`ASYNC_CALLBACK_POLL_FALLBACK`).
```

:::caution[Security]
A callback URL makes the Server send requests to an address chosen by the Client, which can be abused to reach internal networks (server-side request forgery). Servers MAY restrict the hosts accepted as callback URLs; a refused URL fails the request as `ASYNC_CALLBACK_URL` defines.
:::
