---
spec: http
section: "9"
title: Changes
---

# 9. Changes

This section is informative. It lists, by rule code, what each version changed from the previous one. Rules added in a version carry `since` with that version.

## 9.1 Version 0.4.0

Changes from 0.3.1. Requires Base `^0.4.0`; the Async and Relationships ranges move to `^0.3.0`, Schema to `^0.4.0` and Views to `^0.3.0` (Metadata stays `^0.2.0`).

**Changed**

- `HTTP_ASYNC_STANDARD_WEBHOOKS`: a `v1` secret that another receiver also holds is not used; the `v2a` endpoint ID depends on the Client that sent the request as well as on the callback URL, and the `202` returns it in `Callback-Endpoint-Id` and `Callback-Error-Endpoint-Id`.
- `HTTP_SPEC_RANGES`: the new ranges.

## 9.2 Version 0.3.1

Changes from 0.3.0. No rule of this specification changes behaviour.

**Changed**

- `HTTP_SPEC_RANGES`: the Schema range is `^0.3.0` (Schema 0.3.0 adds the `collation` keyword; a Server supporting it negotiates that version).

## 9.3 Version 0.3.0

Changes from 0.2.0, the version published on 2026-11-30, made while the reference implementation was built (spec issues S01 to S112 of the CRUD repository). Requires Base `^0.3.0`. Async, Metadata, Relationships, Schema and Views ranges move to `^0.2.0`.

**Added**

- `HTTP_HEAD`: `HEAD` on every endpoint that has `GET`.
- `HTTP_SUCCESS_STATUS`, `HTTP_UPSERTED`: the status code of each successful operation, and `201 Created` for an upsert.
- `HTTP_PATCH_ECSON`: ECSON forms of JSON Patch and JSON Merge Patch.
- `HTTP_JSON5_INPUT`: JSON5 input under the JSON media types.
- `HTTP_IF_MATCH_MISSING`, `HTTP_IF_MATCH_NO_TAGS`: `If-Match` on a missing Resource, and on a Server without entity tags.
- `HTTP_STRICT_WARNINGS`: the Warnings of a `STRICT_WARNINGS` error in the Problem Details.
- `HTTP_ASYNC_EXPIRES`: `Expires` on the operation URL.

**Changed**

- `HTTP_ACCEPT_QUERY`: formats for Views only are not listed.
- `HTTP_ASYNC_417`, `HTTP_ASYNC_EXPECT`: `Prefer: respond-async; async=require` as an alternative to `Expect`, and the status when it cannot be met.
- `HTTP_ASYNC_CALLBACK_PAYLOAD`, `HTTP_ASYNC_POLL_DONE`: the headers of the callback payload and the Correlation ID of polls.
- `HTTP_ASYNC_STANDARD_WEBHOOKS`: the pinned revision of Standard Webhooks and its signatures.
- `HTTP_CLONE`, `HTTP_CONTENT_TYPE`: ECSON patch forms, and the patch of a clone may set the Resource ID.
- `HTTP_CONDITIONS_BY_ID`: operations without a Search Query ignore `@q`.
- `HTTP_LOCATION`: `201 Created` always carries `Location`; deletes never do.
- `HTTP_META_ETAG`, `HTTP_META_IF_MATCH`, `HTTP_META_IF_NONE_MATCH`: entity tags carry a suffix per representation, and conditions ignore it.
- `HTTP_PARAM_VALUES`, `HTTP_VIEW_PARAM_VALUES`: a repeated parameter fails, except `@q`.
- `HTTP_PATH_ID_ENCODING`: which octets of a Resource ID are percent-encoded.
- `HTTP_QUERY_METHOD`: query string conditions with a body in another format fail with `UNSUPPORTED`.
- `HTTP_SCHEMA_DERIVE`: the Derive Parameter on another Collection.
- `HTTP_SPEC_RANGES`: Schema `^0.2.0` among the supported ranges; every range follows the new versions.
- `HTTP_WARNING`, `HTTP_WARNING_DATA`: Display Strings and member names in Warnings.
