---
spec: http
section: "4"
title: Headers and metadata
reviewed: 2026-11-30
---

# 4. Headers and metadata

Operation Metadata (Base section 3.4) is carried in HTTP header fields. New header fields defined by this specification have no `X-` prefix ([RFC 6648](https://www.rfc-editor.org/rfc/rfc6648)) and, when structured, use Structured Field Values ([RFC 9651](https://www.rfc-editor.org/rfc/rfc9651)).

## 4.1 Content negotiation

```yaml rule
code: HTTP_ACCEPT
requirement: SHOULD
text: >
  Clients SHOULD send the `Accept` header field with the Resource
  Representations they accept (`application/vnd.ecson+json`,
  `application/json`). Servers MUST respond with a matching `Content-Type`,
  chosen as specified in section 4.1.1, or fail with the `NEGOTIATION`
  error.
```

```yaml rule
code: HTTP_PLAIN_JSON
requirement: MUST
text: >
  `application/json` MUST be treated as the plain JSON Resource
  Representation (Base `REPR_PLAIN_JSON`), and `application/vnd.ecson+json`
  as ECSON, both in responses and in request bodies.
```

```yaml rule
code: HTTP_CONTENT_TYPE
requirement: MUST
text: >
  Request bodies MUST be labeled with `Content-Type`: a Resource
  Representation for Resources, `application/json-patch+json` or
  `application/merge-patch+json` for patches (or their ECSON forms,
  `HTTP_PATCH_ECSON`), and an UnQuery media type for Search Queries in
  `QUERY` requests.
```

```yaml rule
code: HTTP_PATCH_ECSON
requirement: MAY
since: 0.3.0
text: >
  Servers and Clients MAY support the media types
  `application/vnd.ecson.json-patch+json` and
  `application/vnd.ecson.merge-patch+json`, a JSON Patch and a JSON Merge
  Patch read as ECSON: the Merge Patch document, and the `value` members
  of JSON Patch operations, are ECSON serializations, as in MCP (MCP
  `MCP_ARGS_ECSON`). A patch labeled `application/json-patch+json` or
  `application/merge-patch+json` MUST be read as plain JSON (Base
  `REPR_PLAIN_JSON`). A Server that does not support an ECSON patch type
  fails with the `NEGOTIATION` error (`415 Unsupported Media Type`).
```

:::tip[Example]
```http
PATCH /events/launch HTTP/1.1
Content-Type: application/vnd.ecson.merge-patch+json

{ "at": { "$date": "2026-11-06T12:00:00.000Z" } }
```
This patch sets `at` to a date. Labeled `application/merge-patch+json`, the same body is plain JSON, where `$date` is a Field name: the result of the patch breaks Base `FIELDS_NO_PREFIXES`, so it cannot be applied and fails with the `INVALID_PATCH` error (Base `PATCH_RESULT`).
:::

:::note[Rationale]
Without these types, an HTTP Client could not write a typed value with a patch, while an MCP Client can. The names follow the vendor tree of [RFC 6838, section 3.2](https://www.rfc-editor.org/rfc/rfc6838#section-3.2), as `application/vnd.ecson+json` does, with the `+json` suffix ([RFC 6839](https://www.rfc-editor.org/rfc/rfc6839)) because every ECSON patch is valid JSON. Servers may list the patch types they accept in the `Accept-Patch` header field ([RFC 5789, section 3.1](https://www.rfc-editor.org/rfc/rfc5789#section-3.1)).
:::

```yaml rule
code: HTTP_JSON5_INPUT
requirement: SHOULD
since: 0.3.0
text: >
  A Server that accepts JSON5 input (Base `REPR_JSON`) SHOULD read request
  bodies labeled `application/json`, `application/vnd.ecson+json`,
  `application/json-patch+json` or `application/merge-patch+json`, and the
  ECSON patch types (`HTTP_PATCH_ECSON`), as JSON5, which is a superset of JSON (ECSON section 8.2). JSON5 has no
  media type of its own. Responses MUST still be valid JSON.
```

```yaml rule
code: HTTP_ACCEPT_QUERY
requirement: SHOULD
text: >
  Servers that support the `QUERY` method SHOULD advertise the Search
  Query formats they accept in the `Accept-Query` response header field
  ([RFC 10008](https://www.rfc-editor.org/rfc/rfc10008)). Formats that a
  Server supports for Views only (Views `VIEW_QUERY_FORMAT`) are not
  Search Query formats: they MUST NOT be listed in `Accept-Query`, nor in
  the `Accept` field of a `415 Unsupported Media Type` response to a
  `QUERY` request.
```

```yaml rule
code: HTTP_PREFER
requirement: MUST
text: >
  The return preference (Base `META_PREFER_REPRESENTATION`) MUST be sent
  as `Prefer: return=representation` or `Prefer: return=minimal`, and the
  strict preference (Base `META_WARN_PREFERENCE`) as
  `Prefer: handling=strict` (with `handling=lenient` as the default), as
  defined by [RFC 7240](https://www.rfc-editor.org/rfc/rfc7240).
```

```yaml rule
code: HTTP_PREFER_ALLOW
requirement: MUST
text: >
  The Warning codes that remain Warnings under the strict preference (Base
  `META_WARN_PREFERENCE_EXCEPT`) MUST be sent as the `allow` parameter of
  `handling=strict`, as a quoted string of codes separated by spaces.
```

:::tip[Example]
```http
Prefer: handling=strict; allow="LIMIT_REDUCED ORDER_NOT_PRESERVED"
```
:::

:::note
RFC 7240 lets preferences carry parameters, and Servers ignore what they do not recognize. A Server that does not know the `allow` parameter applies `handling=strict` to every Warning, which fails more operations, never fewer.
:::

```yaml rule
code: HTTP_PREFERENCE_APPLIED
requirement: SHOULD
text: >
  Servers SHOULD report the preferences they applied in the
  `Preference-Applied` response header field.
```

### 4.1.1 Choosing the Resource Representation

The `Accept` header field decides between ECSON (`application/vnd.ecson+json`) and plain JSON (`application/json`) in responses. ECSON is the default: plain JSON is sent only when the Client asks for it explicitly.

```yaml rule
code: HTTP_ACCEPT_WEIGHT
requirement: MUST
text: >
  The Server MUST give ECSON and plain JSON the weight (`q`) of the most
  specific media range of `Accept` that matches each of them
  ([RFC 9110, section 12.5.1](https://www.rfc-editor.org/rfc/rfc9110#section-12.5.1)),
  where `*/*` and `application/*` match both. A Representation that no
  media range matches, or whose weight is `0`, is not accepted.
```

```yaml rule
code: HTTP_ACCEPT_ECSON_DEFAULT
requirement: MUST
text: >
  The Server MUST respond in ECSON, if it supports ECSON, when there is no
  `Accept` header field, when `Accept` has only wildcard media ranges
  (`*/*`, `application/*`), and when ECSON and plain JSON have the same
  weight (Base `META_RES_FALLBACK` and `META_RES_TIE`).
```

```yaml rule
code: HTTP_ACCEPT_PLAIN_JSON
requirement: MUST
text: >
  The Server MUST respond in plain JSON only when ECSON is not accepted,
  or when plain JSON has a higher weight than ECSON.
```

| `Accept` sent by the Client | Response `Content-Type` | Why |
|---|---|---|
| (none) | `application/vnd.ecson+json` | no declaration |
| `*/*` (default of curl and of `fetch`) | `application/vnd.ecson+json` | only wildcards |
| `application/json, text/plain, */*` (default of [axios](https://axios-http.com/docs/req_config)) | `application/vnd.ecson+json` | same weight: `*/*` also accepts ECSON |
| `application/json` | `application/json` | ECSON is not accepted |
| `application/json, */*;q=0.8` | `application/json` | plain JSON has the higher weight |
| `application/json, application/vnd.ecson+json;q=0` | `application/json` | ECSON is refused |
| `application/vnd.ecson+json` | `application/vnd.ecson+json` | explicit |

:::caution[Clients that need plain JSON]
Most HTTP clients send `*/*` by default, alone or beside `application/json`, and receive ECSON. A Client that needs plain values MUST send `Accept: application/json` without wildcards, or give ECSON a lower weight, as in the table above. ECSON responses are valid JSON ([RFC 8259](https://www.rfc-editor.org/rfc/rfc8259)) with the `+json` suffix ([RFC 6839](https://www.rfc-editor.org/rfc/rfc6839)), so generic JSON parsers read them; only typed values look different, such as `{ "$date": "2026-11-06T12:00:00.000Z" }` instead of `"2026-11-06T12:00:00.000Z"`.
:::

```yaml rule
code: HTTP_VARY_ACCEPT
requirement: SHOULD
text: >
  Responses whose Representation depends on `Accept` SHOULD include
  `Vary: Accept`
  ([RFC 9110, section 12.5.5](https://www.rfc-editor.org/rfc/rfc9110#section-12.5.5)),
  so that caches do not serve an ECSON response to a plain JSON Client.
```

:::caution[Request bodies]
`Accept` only chooses the response. The request body is read according to its own `Content-Type` (`HTTP_PLAIN_JSON`): a body labeled `application/json` is plain JSON, and objects such as `{ "$date": "..." }` in it are not dates: being Fields named with `$`, they are refused with the `INVALID_INPUT` error (Base `FIELDS_NO_PREFIXES`), except in Fields with `estype`, which convert them (Schema `SCHEMA_VALUE_CONVERSION`, ESType `CONVERT_FORM_PER_FIELD`). Many clients label every JSON body `application/json` (for example, [axios](https://github.com/axios/axios) does so for objects). A Client that sends typed values MUST label the body `application/vnd.ecson+json`.
:::

## 4.2 Specification versions

```yaml rule
code: HTTP_CRUD_SPECS
requirement: MUST
text: >
  Servers MUST send the `CRUD-Specs` response header field, a Structured
  Field Dictionary whose keys are specification names and whose values are
  Strings with the version (Base `META_CRUD_SPECS`).
```

```yaml rule
code: HTTP_CRUD_REQUIRE
requirement: MAY
text: >
  Clients MAY send the `CRUD-Require` request header field, a Structured
  Field Dictionary whose keys are specification names and whose values are
  Strings with node-semver ranges (Base `META_CRUD_REQUIRE`).
```

:::tip[Example]
```http
CRUD-Require: base="^0.3.0", async="~0.2.0"

CRUD-Specs: base="0.3.0", async="0.2.0", relationships="0.2.0"
```
:::

## 4.3 Counts

```yaml rule
code: HTTP_COUNTS
requirement: SHOULD
text: >
  The Matched Count and the Modified Count (Base `META_MATCHED_COUNT` and
  `META_MODIFIED_COUNT`) SHOULD be sent in the `Matched-Count` and
  `Modified-Count` response header fields, as decimal integers.
```

## 4.4 Pagination links

```yaml rule
code: HTTP_PAGINATION_LINKS
requirement: SHOULD
text: >
  Paginated responses SHOULD include a `Link` header field
  ([RFC 8288](https://www.rfc-editor.org/rfc/rfc8288)) with the URLs of the
  `next` and `prev` pages and, when known, the `first` and `last` pages.
  With cursor pagination, the `next` link MUST carry the cursor of the next
  page (Base `PAGINATION_CURSOR`), and its absence means there is no next
  page.
```

:::tip[Example]
```http
Link: </orders?status=paid&@page=3&@limit=20>; rel="next", </orders?status=paid&@page=1&@limit=20>; rel="prev"
```
:::

## 4.5 Written Resources

```yaml rule
code: HTTP_LOCATION
requirement: MUST
text: >
  When a write operation other than a delete targets a single Resource,
  the Server MUST send its URL in `Content-Location` when the response
  carries the Resource (`return=representation`), and in `Location`
  otherwise. A `201 Created` response MUST always carry `Location`, with
  the URL of the created Resource
  ([RFC 9110, section 15.3.2](https://www.rfc-editor.org/rfc/rfc9110#section-15.3.2)).
  Deletes send neither: the URL no longer names a Resource.
```

## 4.6 Resource metadata

:::caution[Requires the Metadata extension]
This section applies only to Servers that support the [Metadata extension](/metadata/metadata/) (`metadata ^0.2.0`).
:::

When the Metadata extension is supported, Resource metadata is also mirrored in standard header fields for operations on a single Resource (Metadata `META_PROTOCOL_MIRROR`).

```yaml rule
code: HTTP_META_ETAG
requirement: SHOULD
text: >
  The `ETag` response header field SHOULD be a strong entity tag whose
  opaque value is `_meta.hash`, a `.` and a suffix naming the
  representation of the response, and `Last-Modified` the timestamp of
  the `updated` event (or of `created`, before any update). The suffix is
  `e` for ECSON, `j` for plain JSON and `s` for `application/schema+json`,
  followed, when the request sends `@fields`, by the CRC-32 of the UTF-8
  bytes of its value, encoded as `_meta.hash` is (Metadata
  `META_DOC_HASH`). Each representation of a Resource then has its own
  strong entity tag
  ([RFC 9110, section 8.8.1](https://www.rfc-editor.org/rfc/rfc9110#section-8.8.1)).
  A response with expanded references (Relationships `REL_EXPAND`) MUST
  NOT carry `ETag`: its content depends on other Resources, whose changes
  do not change `_meta.hash`.
```

:::tip[Example]
For the Resource whose `_meta.hash` is `5fWJ6A`, `GET /orders/a` answers `ETag: "5fWJ6A.e"` in ECSON and `ETag: "5fWJ6A.j"` in plain JSON. `GET /orders/a?@fields=name` in ECSON answers `ETag: "5fWJ6A.eXiN-Bg"`, where `XiN-Bg` is the CRC-32 of `name`.
:::

:::note[Content codings]
A content coding (`Content-Encoding`) also changes the representation data, so the strong entity tag of a content-encoded representation has to differ from the one of the unencoded representation ([RFC 9110, section 8.8.3.3](https://www.rfc-editor.org/rfc/rfc9110#section-8.8.3.3)). A Server or an intermediary that compresses responses can append to the suffix (for example `"5fWJ6A.e-gzip"`); without a `.`, the appended text stays part of the suffix that `If-Match` and `If-None-Match` ignore.
:::

```yaml rule
code: HTTP_META_IF_MATCH
requirement: SHOULD
text: >
  Servers SHOULD support `If-Match` on write operations as the expected
  hash (Metadata `META_DOC_CONDITIONAL`), failing with
  `412 Precondition Failed` (`PRECONDITION_FAILED`) when it does not match.
  An entity tag matches when its opaque value is `_meta.hash`, or
  `_meta.hash` followed by a `.` and a suffix without `.`, whatever the
  representation the suffix names (`HTTP_META_ETAG`): an `ETag` received
  in plain JSON, or the `_meta.hash` of a body, is a valid condition for
  any representation.
```

```yaml rule
code: HTTP_IF_MATCH_MISSING
requirement: MUST
since: 0.3.0
text: >
  An `If-Match` with an entity tag on a Resource that does not exist MUST
  fail with `412 Precondition Failed` and the `PRECONDITION_FAILED` code,
  since the condition is false when there is no current representation
  ([RFC 9110, section 13.1.1](https://www.rfc-editor.org/rfc/rfc9110#section-13.1.1)).
  The `UPSERT_DENIED` code is used only for `If-Match: *` (`HTTP_DENY_UPSERT`).
```

```yaml rule
code: HTTP_META_IF_NONE_MATCH
requirement: MAY
text: >
  Servers MAY support `If-None-Match` on `GET /:collection/:id`,
  responding `304 Not Modified` without a body when the hash matches, as
  `HTTP_META_IF_MATCH` matches it, ignoring the suffix, by the weak
  comparison (a `W/` tag matches too). Entity tags never match a response
  that carries no `ETag` (`@expand`). The `304` carries
  the `ETag` of the representation the request selects, so a cache
  updates only the stored response with that tag
  ([RFC 9111, section 4.3.4](https://www.rfc-editor.org/rfc/rfc9111#section-4.3.4)).
```

## 4.7 Correlation and Warnings

### 4.7.1 Correlation ID

```yaml rule
code: HTTP_CORRELATION_ID
requirement: SHOULD
text: >
  The Correlation ID (Base `META_CORRELATION_ID`) SHOULD be sent in the
  `Correlation-ID` header field, in `uuid-hex` format, by Clients in
  requests and by Servers in responses.
```

```yaml rule
code: HTTP_TRACEPARENT
requirement: SHOULD
text: >
  Servers SHOULD accept and propagate the `traceparent` header field of
  [W3C Trace Context](https://www.w3.org/TR/trace-context/). When a request
  has `traceparent` and no `Correlation-ID`, the Correlation ID MUST be its
  `trace-id`, formatted as `uuid-hex`. When both are present and differ,
  `Correlation-ID` prevails.
```

:::tip[Example]
The Correlation ID `0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90` and the trace ID in `traceparent: 00-0190a5f27c3e7b1a9f4e2d8c6b1e4a90-00f067aa0ba902b7-01` are the same 16 bytes, so CRUD operations appear in tracing tools without any mapping.
:::

### 4.7.2 Warnings

```yaml rule
code: HTTP_WARNING
requirement: MUST
text: >
  Warnings (Base `META_WARN`) MUST be sent in the `Warning` response header
  field as a Structured Field List of Strings, each String being a Warning
  code with a `message` parameter. Text with characters outside printable
  ASCII, which a String cannot hold, MUST be sent as a Display String
  ([RFC 9651, section 3.3.8](https://www.rfc-editor.org/rfc/rfc9651#section-3.3.8)),
  and Clients MUST read both alike. Several Warnings MAY be sent in one
  field value, separated by commas, or in several `Warning` field lines,
  which are equivalent. The Warnings of a `STRICT_WARNINGS` error are sent
  in the body instead (`HTTP_STRICT_WARNINGS`).
```

```yaml rule
code: HTTP_WARNING_DATA
requirement: MUST
text: >
  The other members of a Warning (Base `WARN_DATA`), such as `parameter`,
  `field`, `id` and `error`, MUST be sent as parameters of its item, under
  the same names (Base `WARN_MEMBER_NAMES`, which keeps them valid
  Structured Field keys), with String values (or Display String values,
  as in `HTTP_WARNING`). Clients MUST ignore parameters whose names do not
  follow Base `WARN_MEMBER_NAMES`.
  `parameter` holds the name of the Parameter as the Client wrote it in
  HTTP: the query string key (such as `@limit`) or the header field name
  (such as `Expect-Match`).
```

:::tip[Example]
```http
Warning: "PARAM_IGNORED";message="Unknown parameter @srot";parameter="@srot", "LIMIT_REDUCED";message="limit reduced to 100";parameter="@limit"
```
:::

:::caution[Compatibility]
This specification redefines the `Warning` header field, which [RFC 9111](https://www.rfc-editor.org/rfc/rfc9111#section-5.5) obsoleted for HTTP caching, with a different syntax (`299 - "text"`). Old caches and intermediaries may still process or remove it.
:::

## 4.8 Preconditions

Preconditions make a write operation fail, without writing, when the current state is not the one the Client expects. They are header fields, as HTTP conditional requests are, and fail with `412 Precondition Failed`.

```yaml rule
code: HTTP_EXPECT_MATCH
requirement: MUST
text: >
  The expected match count (Base `PARAM_EXPECT_MATCH`) MUST be sent in the
  `Expect-Match` request header field, as a decimal integer. When it does
  not match, the Server MUST respond `412 Precondition Failed` with the
  `EXPECT_MISMATCH` code.
```

```yaml rule
code: HTTP_DENY_UPSERT
requirement: MUST
text: >
  The denial of upserts (Base `PARAM_DENY_UPSERT`) MUST be sent as
  `If-Match: *` on `PUT /:collection/:id`, which by
  [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110#section-13.1.1) is
  false when the Resource does not exist. The Server MUST then respond
  `412 Precondition Failed` with the `UPSERT_DENIED` code.
```

```yaml rule
code: HTTP_IF_MATCH_NO_TAGS
requirement: MUST
since: 0.3.0
text: >
  A Server that does not support entity tags (it does not support the
  Metadata extension) MUST fail a write operation (`PATCH`, `PUT` or
  `DELETE`) whose `If-Match` is other than `*` with
  `412 Precondition Failed` and the `PRECONDITION_FAILED` code, without
  writing: a list of entity tags is true only if one of them matches the
  entity tag of the selected representation, so with none it is false
  ([RFC 9110, section 13.1.1](https://www.rfc-editor.org/rfc/rfc9110#section-13.1.1)),
  and a false `If-Match` is a `412` ([RFC 9110, section 13.2.2](https://www.rfc-editor.org/rfc/rfc9110#section-13.2.2)).
  The condition is evaluated once the request is read (route, method,
  media types and content), so the errors of those checks prevail
  ([RFC 9110, section 13.2.1](https://www.rfc-editor.org/rfc/rfc9110#section-13.2.1)).
  `If-Match: *` stays as `HTTP_DENY_UPSERT` defines.
```

:::tip[Example]
```http
PUT /customers/0190a5f2-1111-7000-8000-000000000001
If-Match: *

PATCH /orders?status=pending
Expect-Match: 1
```
The first request replaces the customer only if it exists; the second patches only if exactly one pending order matches.
:::

:::note
`If-None-Match: *` on `PUT /:collection/:id` has the opposite effect, also defined by RFC 9110: the Resource is created only if it does not exist yet.
:::
