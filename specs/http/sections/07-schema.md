---
spec: http
section: "7"
title: Schemas
reviewed: 2026-11-30
---

# 7. Schemas

:::caution[Requires the Schema extension]
This section applies only to Servers that support the [Schema extension](/schema/schema/) (`schema ^0.1.0`).
:::

## 7.1 Endpoints

The `@schema` Collection (Schema `SCHEMA_COLLECTION`) uses the endpoints of section 2, with `@schema` as the Collection and the Slug of the described Collection as the Resource ID.

| Operation | Method and path |
|---|---|
| `list` | `GET /@schema` |
| `get` | `GET /@schema/:collection` |
| `create` | `POST /@schema` |
| `clone` | `POST /@schema/:collection/clone` |
| `patchById` | `PATCH /@schema/:collection` |
| `patchByQuery` | `PATCH /@schema` |
| `replaceById` | `PUT /@schema/:collection` |
| `replaceByQuery` | `PUT /@schema` |
| `deleteById` | `DELETE /@schema/:collection` |
| `deleteByQuery` | `DELETE /@schema` |

```yaml rule
code: HTTP_SCHEMA_ENDPOINTS
requirement: MUST
text: >
  Servers MUST expose the operations on schemas they support with the
  method and path in the table above.
```

```yaml rule
code: HTTP_SCHEMA_ALIAS
requirement: MUST
text: >
  `GET`, `PUT`, `PATCH` and `DELETE` on `/:collection/@schema` MUST be
  equivalent to the same method on `/@schema/:collection`.
```

:::tip[Example]
```http
GET /@schema?@fields=_id
GET /customers/@schema
PUT /@schema/customers
PATCH /@schema?@q={}
```
:::

## 7.2 Derivation

```yaml rule
code: HTTP_SCHEMA_DERIVE
requirement: MUST
text: >
  The "Derive" Parameter (Schema `SCHEMA_DERIVE`) MUST be sent as the
  control parameter `@derive=true`. On a Collection other than `@schema`
  the request fails as specified by Schema `SCHEMA_DERIVE_COLLECTION`,
  with `400 Bad Request`.
```

:::tip[Example]
```http
PUT /@schema/customers?@derive=true
Content-Type: application/json

{ "_id": "customers", "validation": "strict" }
```
:::

## 7.3 Linking Resources to their schema

```yaml rule
code: HTTP_SCHEMA_DESCRIBEDBY
requirement: SHOULD
text: >
  Responses of `get` and `list` on a Collection with a
  registered schema SHOULD include a `Link` header field with the
  `describedby` relation to `/@schema/:collection`.
```

:::tip[Example: describedby link in a list response]
```http
GET /customers

HTTP/1.1 200 OK
Link: </@schema/customers>; rel="describedby"
```
:::

```yaml rule
code: HTTP_SCHEMA_RAW
requirement: MUST
text: >
  `GET /@schema/:collection` with `Accept: application/schema+json` MUST
  respond with only the value of the `schema` Field, compiled as specified
  by ESType (ESType section 2), labeled `application/schema+json`. When
  the Collection has no registered schema (Schema `SCHEMA_NULL`), the
  Server MUST fail with the `NOT_FOUND` error, with target `schema`
  (Schema `SCHEMA_NOT_FOUND_TARGET`).
```

:::tip[Example: reading only the JSON Schema]
```http
GET /@schema/customers
Accept: application/schema+json

HTTP/1.1 200 OK
Content-Type: application/schema+json

{ "type": "object", "properties": { "_id": { "type": "string" }, "name": { "type": "string" } }, "required": ["_id", "name"] }
```
:::

:::note
[JSON Schema Core, section 9.5.1.1](https://json-schema.org/draft/2020-12/json-schema-core) recommends the `describedby` relation ([IANA Link Relations](https://www.iana.org/assignments/link-relations/link-relations.xhtml)) to link instances to their schema. The media type `application/schema+json` is proposed by JSON Schema but not yet registered by IANA.
:::

## 7.4 Errors and Warnings

```yaml rule
code: HTTP_SCHEMA_STATUS
requirement: MUST
text: >
  An `INVALID_INPUT` error caused by a Resource that does not conform to a
  `strict` schema (Schema `SCHEMA_STRICT`) MUST be mapped to
  `422 Unprocessable Content`; other `INVALID_INPUT` errors keep
  `400 Bad Request`.
```

```yaml rule
code: HTTP_SCHEMA_PROBLEM_ERRORS
requirement: SHOULD
text: >
  The Problem Details object of a `SCHEMA_STRICT` error SHOULD carry the
  violations (Schema `SCHEMA_VIOLATION_DETAILS`) in an `errors` member, as
  an array of output units.
```

```yaml rule
code: HTTP_SCHEMA_WARNING_PARAMS
requirement: SHOULD
text: >
  Each `SCHEMA_VIOLATION` Warning SHOULD be a separate item of the
  `Warning` header field, with the parameters `instance` (the
  `instanceLocation`) and `keyword` (the `keywordLocation`).
```

:::tip[Example]
```http
HTTP/1.1 201 Created
Warning: "SCHEMA_VIOLATION";message="must be integer";instance="/age";keyword="/properties/age/type"
```
:::
