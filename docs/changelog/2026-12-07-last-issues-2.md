# 2026-12-07: the author's choices on the last open spec issues (S47, S84, S88, S96, S97)

## Summary

The five items the [second triage](2026-12-06-spec-issues-triage-2.md) left to the author (S47, S84, S88, S96 with the HTTP part of S90, S97) were decided by the author and written into the specs; the reference implementation, its tests and the conformance vectors follow. `docs/spec-issues.md` has no open item left. Decisions D180 to D185 record the details of the implementation.

## Decisions of the author and the rules that carry them

- **S47, one strong `ETag` per representation** (HTTP `HTTP_META_ETAG`, `HTTP_META_IF_MATCH`, `HTTP_META_IF_NONE_MATCH`). The `ETag` is `"<_meta.hash>.<suffix>"`: `e` for ECSON, `j` for plain JSON, `s` for `application/schema+json`, followed, when the request sends `@fields`, by the CRC-32 of its value encoded as `_meta.hash` is. A response with `@expand` carries no `ETag`, since its content depends on other Resources. `If-Match` and `If-None-Match` ignore the suffix: a tag matches when its value is the hash, or the hash followed by `.` and a suffix without `.`, whatever the representation it came from. A note covers content codings (RFC 9110 section 8.8.3.3); the `304` carries the `ETag` of the representation the request selects (RFC 9111 section 4.3.4).
- **S84, lists in UnQuery SQL templates** (Views `VIEW_TEMPLATE_ENCODING`). A non-empty list of scalars is inserted as a parenthesized list of literals only as the whole operand of `IN` or `NOT IN`; elsewhere, empty, nested or with non-scalar items it fails with `INVALID_INPUT`.
- **S88, Standard Webhooks `v2a`** (HTTP `HTTP_ASYNC_STANDARD_WEBHOOKS`). The rule cites the specification at commit 3d65b18 (PR #372, merged on 2026-11-18, still the text of `main`): Servers SHOULD sign with `v2a` (Ed25519 over the SHA-256 of `endpoint_id.msg_id.timestamp.payload`, keys `whsk_` and `whpk_`), MAY add `v1` (HMAC), and MUST NOT send the deprecated `v1a`. Each callback URL has its own endpoint ID, without `.`, which the Server documents with the public keys; a note explains why the ID is a function of the URL here (the Client names the URL per request) and gives one such function.
- **S96 and the HTTP part of S90, requiring asynchronous processing** (HTTP `HTTP_ASYNC_EXPECT`, `HTTP_ASYNC_417`). A Client requires it with the preference parameter `Prefer: respond-async; async=require` (RFC 7240 section 2; recommended) or with `Expect: 202-accepted`, and Servers accept both. A failed negotiation is `417 Expectation Failed` only when the request sent `Expect`, else `400`, both with `NEGOTIATION`, including an async-only operation the Client declared nothing for.
- **S97, operations that outlive their retention** (Async `ASYNC_RETENTION`, new `ASYNC_STALLED`, `ASYNC_POLL_FAILURE`). A running state never expires; the retention counts from the completion, and a reported `expiresAt` never lies in the past nor moves backwards. The Server SHOULD limit how long an operation may run without an update of its state (counted from the accept or the last progress); one that reaches the limit is ended as failed with `INTERNAL`, its final state sent as any other (callback included), and a later outcome is discarded. A caution says that ending an operation does not undo what it already wrote.

The specs have 344 rules (Base 120, HTTP 76, MCP 37, Async 16, Metadata 14, Relationships 13, Schema 43, Views 25), no duplicates, every block with `code`, `requirement` and `text`; every rule code the specs cite exists (the other uppercase codes are error and Warning codes or rules of ECSON, UnQuery and ESType).

## Behaviour changes in the implementation

- `@crud-api/http` 0.8.0:
  - `ETag` is `"<hash>.<suffix>"` (`representationTag`); no `ETag` with `@expand`; `If-Match` passes each strong tag as the hashes it stands for (`entityTagHashes`); `If-None-Match` ignores the suffix and never matches a response without `ETag` (D180).
  - Callbacks are signed `v2a` (with `secretKey`) and `v1` (with `secret`), `v2a` first; the endpoint ID of a callback URL is `callbacks.endpointId(url)`, by default `webhookEndpointId(url)`, `ep_` and the base64url SHA-256 of the URL. `signWebhook` needs `endpointId` with `secretKey`; `verifyWebhook` needs it with `publicKeys` and skips `v1a` (D182).
  - `Prefer: respond-async; async=require` requires asynchronous processing (`parsePrefer` gives `requireAsync`); a failed negotiation is `417` only with `Expect: 202-accepted`, else `400`. The client sends the preference parameter for `async: "require"`; `requireAsyncWith: "expect"` keeps `Expect` (D183).
- `@crud-api/views` 0.2.0: a list in an UnQuery SQL template is encoded only right after `IN` or `NOT IN`, the renderer passing the tail of the text before each tag (D181).
- `@crud-api/async` 0.2.0: running states never expire; progress writes no longer move `expiresAt`; a late completion is stored and calls back; the new option `stallTimeout` (default one day) ends a stalled operation as failed with `INTERNAL`, rule `ASYNC_STALLED`, written by whoever notices first (the task's timer, a lookup, a late progress or the late completion) (D184).
- `@crud-api/conformance` 0.8.0: its bundled vectors expect the behaviours above.

## Versions

`@crud-api/http` and `@crud-api/conformance` 0.8.0, `@crud-api/async` and `@crud-api/views` 0.2.0. `@crud-api/core` has no change and stays at 0.7.1 (not published yet), so the four pack with `^0.7.1` on core; `memory`, `metadata`, `relationships` and `mcp` have no change in their packed contents and keep their published versions, whose `^0.7.0` accepts core 0.7.1; `schema` stays at 0.2.2. `bun.lock` was edited by hand and checked with `bun install --frozen-lockfile`. Nothing is published (D185).

## Vectors

- `http/metadata.json`: 37 cases (7 new: plain JSON, a projection, `If-Match` with another representation's tag, a tag with two suffixes, `If-None-Match` across representations, `@expand` without `ETag`).
- `views/engine-templates.json`: 6 new cases for lists.
- `http/async.json`: the async-only case without a declaration moves from 417 to 400; 4 new cases for the preference parameter; the two `v2a` signatures, verified with `node:crypto` independently of the Web Crypto signing path; one case for the callback of a stalled operation.
- `async/engine-states.json`: 25 cases (3 new, 4 changed) for running states, retention from the completion and stalls.

## Learnings

- Standard Webhooks binds `v2a` signatures to an endpoint ID the producer hands out with the public key, so a webhook replayed to another endpoint fails. Here the Client names the callback URL per request, so the reference derives the ID from the URL (`ep_` plus the SHA-256 of `URL.href`), which both sides compute without any exchange; the spec leaves the function to the Server and asks it to document it.
- The `v2a` example of the specification reproduces with pure Ed25519 over the 32 raw bytes of the SHA-256 (not Ed25519ph, not the raw message); it is a test of `@crud-api/http/webhooks`. The `v1` value in the specification's example headers has no published secret and cannot be reproduced; the `v1` test vector comes from the reference library's tests.
- Ignoring the suffix in `If-Match` is a lenient reading of the strong comparison: the tag `"h.j"` matches a write answered in ECSON because the condition is about the Resource's content, which `_meta.hash` already identifies. `If-None-Match` stays safe for caches because the `304` carries the selected representation's own tag.

## Gaps and next steps

- The stall failure's Metadata (specs, representation, Correlation ID, Warnings before the accept) is rebuilt by `@crud-api/async`, since the core's `ExecutionHook.accept` does not receive the accepted `ResultMeta`. Adding that input to the core (an additive change, a minor version of core) would make it exact; it was left out of this round (D184).
- When the process that ran an operation stops, the first lookup stores the stall failure, but no callback is sent, since no task holds the callback URLs (they are not stored with the state).
- The packages are not published: core 0.7.1, async 0.2.0, schema 0.2.2, views 0.2.0, conformance 0.8.0 and http 0.8.0 wait for the publish workflow.

## Tests

- `bun run verify`: build, typecheck, Node 8355 tests, Bun 8355 tests, Deno 4216 tests (4548 steps), vectors and coverage checks.
- `conformance/COVERAGE.md`: every rule covered by vectors, not testable or deferred; `ASYNC_STALLED` is covered by 4 cases (3 engine, 1 HTTP).
- Spec validator (Ruby, `specs/*/sections`): 344 rules, no duplicates, every rule with `code`, `requirement` and `text`.
