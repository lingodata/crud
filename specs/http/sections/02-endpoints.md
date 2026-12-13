---
spec: http
section: "2"
title: Endpoints
reviewed: 2026-11-30
---

# 2. Endpoints

Each operation of the Base Specification and of the extensions is an HTTP method on a URL path, relative to the base URL of the API.

| Operation | Method and path | Specification |
|---|---|---|
| `get` | `GET /:collection/:id` | Base |
| `list` | `GET /:collection`, or `QUERY /:collection` | Base |
| `create` | `POST /:collection` | Base |
| `clone` | `POST /:collection/:id/clone` | Base |
| `patchById` | `PATCH /:collection/:id` | Base |
| `patchByQuery` | `PATCH /:collection` | Base |
| `replaceById` | `PUT /:collection/:id` | Base |
| `replaceByQuery` | `PUT /:collection` | Base |
| `deleteById` | `DELETE /:collection/:id` | Base |
| `deleteByQuery` | `DELETE /:collection` | Base |
| `listByView` | `GET /:collection/:view`, or `QUERY /:collection/:view` | Views (extension) |

```yaml rule
code: HTTP_ENDPOINTS
requirement: MUST
text: >
  Servers MUST expose each operation they support with the method and path
  in the table above, where `:collection` is the Collection Slug, `:id` the
  Resource ID and `:view` the View name.
```

```yaml rule
code: HTTP_HEAD
requirement: MUST
since: 0.3.0
text: >
  Servers MUST answer `HEAD` on every endpoint that has `GET` as they
  answer the `GET`, without content
  ([RFC 9110, section 9.3.2](https://www.rfc-editor.org/rfc/rfc9110#section-9.3.2)),
  and MUST list it in `Allow`. Other methods outside the table, such as
  `OPTIONS`, fail with the `UNSUPPORTED` error unless the Server defines
  them.
```

:::note
Discovering which Collections an API exposes is defined by the Schema extension (`GET /@schema`, section 7).
:::

## 2.1 Paths

```yaml rule
code: HTTP_PATH_ID_ENCODING
requirement: MUST
text: >
  The `:id` segment MUST be percent-encoded as required by
  [RFC 3986](https://www.rfc-editor.org/rfc/rfc3986): every octet of the
  UTF-8 encoding of the Resource ID outside the unreserved characters
  (RFC 3986, section 2.3) and the sub-delimiters MUST be written as `%HH`,
  and a leading `@` MUST be written as `%40` (`HTTP_PATH_RESERVED`).
  Composite Resource IDs (Base `ID_COMP_KEY_URLENCODED`) are encoded as a
  whole in the segment. Servers MUST decode the segment before reading the
  Resource ID, and MUST fail with the `INVALID_INPUT` error when it is not
  valid UTF-8 or the decoded Resource ID is invalid (Base `ID_INVALID`).
```

:::tip[Example]
The Resource ID `São Paulo` is addressed as `GET /cities/S%C3%A3o%20Paulo`, and the Resource ID `@home` as `GET /pages/%40home`. JavaScript's `encodeURIComponent` produces these segments.
:::

:::tip[Example]
The composite Resource ID `store=12&number=345` is addressed as `GET /orders/store%3D12%26number%3D345`. A `list` with the same Fields as conditions, `GET /orders?store=12&number=345`, matches the same Resource, but returns a list (with zero or one Resource) and never fails with `404`.
:::

```yaml rule
code: HTTP_PATH_VIEW_PRECEDENCE
requirement: MUST
text: >
  For `GET /:collection/:segment` and `QUERY /:collection/:segment`, when
  the Views extension is supported and a View named `:segment` exists in
  the Collection, the Server MUST execute the View; otherwise, `:segment`
  MUST be interpreted as a Resource ID.
```

:::note
View names and Resource IDs of the same Collection never collide (Views `VIEW_ID_CONFLICT`).
:::

```yaml rule
code: HTTP_PATH_RESERVED
requirement: MUST
text: >
  Path segments starting with `@` right after `/:collection` (for example
  `/:collection/@views`) are reserved for extensions, to expose resources
  about the Collection itself, and MUST NOT be interpreted as Resource IDs
  or View names.
```

:::note
A Resource ID that starts with `@` is always sent as `%40` (`HTTP_PATH_ID_ENCODING`), so a segment that starts with a literal `@` is never a Resource ID. Extensions use this space for their own resources, such as the management of Views (`/:collection/@views`) and of schemas (`/:collection/@schema`, section 7), and, in the future, user interfaces (`/:collection/@ui`).
:::

## 2.2 The `QUERY` method

```yaml rule
code: HTTP_QUERY_METHOD
requirement: MAY
text: >
  Servers MAY support the `QUERY` method
  ([RFC 10008](https://www.rfc-editor.org/rfc/rfc10008)) for `list` and
  `listByView`, with the Search Query in the request body, labeled with its
  media type (such as `application/vnd.unquery+json` or
  `text/vnd.unquery.sql`). Conditions in the query string, if any, are
  combined with the body with `and`. With a body in another Search Query
  format (Base `SEARCH_QUERY_FORMATS`), which cannot be combined exactly
  with them, conditions in the query string MUST fail with the
  `UNSUPPORTED` error.
```

:::note
`QUERY` is safe and idempotent, like `GET`, and carries the Search Query in the body, which avoids URL length limits.
:::

## 2.3 Writes on several Resources

```yaml rule
code: HTTP_BYQUERY_FILTER_REQUIRED
requirement: MUST
text: >
  `PATCH`, `PUT` and `DELETE` on `/:collection` without any condition MUST
  fail with the `INVALID_INPUT` error. To affect every Resource of the
  Collection, the Client MUST send the empty filter `@q={}` explicitly.
```

:::note[Rationale]
`DELETE /orders` without a filter would delete every order. Requiring an explicit empty filter makes that intent visible in the request.
:::

## 2.4 The `clone` operation

```yaml rule
code: HTTP_CLONE
requirement: MUST
text: >
  `POST /:collection/:id/clone` MAY carry a patch in the body, as a JSON
  Patch ([RFC 6902](https://www.rfc-editor.org/rfc/rfc6902), `application/json-patch+json`)
  or a JSON Merge Patch ([RFC 7396](https://www.rfc-editor.org/rfc/rfc7396),
  `application/merge-patch+json`), or in their ECSON forms
  (`HTTP_PATCH_ECSON`), and MUST respond with `201 Created` and
  a `Location` header with the URL of the copy. The patch MAY set `_id`
  (or the Fields of a composite key) to choose the Resource ID of the copy
  (Base `SUB_CLONE`, an exception to Base `PATCH_NO_ID`); without it, the
  Server generates the Resource ID as in a `create`.
```

:::tip[Example]
```http
POST /@schema/customers/clone
Content-Type: application/merge-patch+json

{ "_id": "suppliers" }
```
copies the schema of `customers` to `suppliers`, as Schema `SCHEMA_CLONE_ID` requires.
:::

## 2.5 Managing Views

:::caution[Requires the Views extension]
This section applies only to Servers that support the [Views extension](/views/views/) (`views ^0.2.0`).
:::

The `@views` Collection of each Collection (Views `VIEW_COLLECTION`) uses the endpoints of section 2 under `/:collection/@views`, with the View name as the Resource ID.

| Operation | Method and path |
|---|---|
| `list` | `GET /:collection/@views` |
| `get` | `GET /:collection/@views/:view` |
| `create` | `POST /:collection/@views` |
| `clone` | `POST /:collection/@views/:view/clone` |
| `patchById`, `patchByQuery` | `PATCH /:collection/@views/:view`, `PATCH /:collection/@views` |
| `replaceById`, `replaceByQuery` | `PUT /:collection/@views/:view`, `PUT /:collection/@views` |
| `deleteById`, `deleteByQuery` | `DELETE /:collection/@views/:view`, `DELETE /:collection/@views` |

```yaml rule
code: HTTP_VIEWS_ENDPOINTS
requirement: MUST
text: >
  Servers MUST expose the operations on Views they support with the method
  and path in the table above.
```

:::tip[Example: listing the Views of a Collection]
```http
GET /orders/@views?@fields=_id,description
```
:::

```yaml rule
code: HTTP_VIEW_DESCRIBEDBY
requirement: SHOULD
text: >
  Responses of `listByView` for a View with a `schema` (Views
  `VIEW_SCHEMA`) SHOULD include a `Link` header field with the
  `describedby` relation to `/:collection/@views/:view`.
```

:::tip[Example: executing a View and its describedby link]
```http
GET /orders/sales-by-month?year=2026

HTTP/1.1 200 OK
Link: </orders/@views/sales-by-month>; rel="describedby"
```
:::

```yaml rule
code: HTTP_VIEW_SCHEMA_RAW
requirement: MUST
text: >
  `GET /:collection/@views/:view` with `Accept: application/schema+json`
  MUST respond with only the value of the `schema` Field of the View,
  compiled as specified by ESType (ESType section 2), labeled
  `application/schema+json`. When the View has no `schema`, the
  Server MUST fail with the `NOT_FOUND` error, with target `schema`.
```

:::tip[Example: reading only the schema of a View]
```http
GET /orders/@views/sales-by-month
Accept: application/schema+json

HTTP/1.1 200 OK
Content-Type: application/schema+json

{ "type": "object", "properties": { "month": { "type": "string" } } }
```
:::

## 2.6 Success status codes

```yaml rule
code: HTTP_SUCCESS_STATUS
requirement: MUST
since: 0.3.0
text: >
  Operations that succeed synchronously MUST respond with the status code
  in the table below ([RFC 9110, section 15.3](https://www.rfc-editor.org/rfc/rfc9110#section-15.3)).
  A write responds `200 OK` when the response carries Resources and
  `204 No Content` when it carries none, as with the `minimal` return
  preference (Base `META_PREFER_STATUS`) and with deletes without the
  `representation` preference (Base `RES_EMPTY`). An empty list of
  Resources, such as that of a write by query that matches nothing, is a
  Result: `200 OK` with `[]`. Asynchronous operations
  respond as specified in section 6, and conditional reads as in section 4.6.
```

| Operation | Status |
|---|---|
| `get`, `list`, `listByView` | `200 OK` |
| `create`, `clone` | `201 Created` |
| `replaceById` that creates the Resource (upsert) | `201 Created` (`HTTP_UPSERTED`) |
| `patchById`, `patchByQuery`, `replaceById` that replaces, `replaceByQuery`, `deleteById`, `deleteByQuery` | `200 OK` with Resources, `204 No Content` without |

```yaml rule
code: HTTP_UPSERTED
requirement: MUST
since: 0.3.0
text: >
  The "Upserted" Metadata (Base `META_UPSERTED`) MUST be sent as the status
  `201 Created` of `PUT /:collection/:id`. A `PUT` that replaces an existing
  Resource MUST respond `200 OK` or `204 No Content`, as
  [RFC 9110, section 9.3.4](https://www.rfc-editor.org/rfc/rfc9110#section-9.3.4)
  defines for `PUT`.
```

:::note
`201 Created` with no body is valid HTTP: with the `minimal` return preference, `create` and `clone` respond `201` without Resources, and the `Location` header field carries the URL (`HTTP_LOCATION`, `HTTP_CLONE`).
:::
