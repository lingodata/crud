---
spec: http
section: "5"
title: Errors
reviewed: 2026-11-30
---

# 5. Errors

```yaml rule
code: HTTP_ERROR_STATUS
requirement: MUST
text: >
  Servers MUST respond to failed operations with the status code mapped to
  the error code in the table below (Base `ERROR_PROTOCOL_MAPPING`).
```

| Error code | Status |
|---|---|
| `INVALID_INPUT` | `400 Bad Request`, or `422 Unprocessable Content` for Resources that do not conform to a `strict` schema (section 7) |
| `INVALID_PATCH` | `400 Bad Request` when the patch is malformed, `422 Unprocessable Content` when it cannot be applied ([RFC 5789](https://www.rfc-editor.org/rfc/rfc5789)) |
| `NOT_FOUND` | `404 Not Found` |
| `CONFLICT` | `409 Conflict` |
| `EXPECT_MISMATCH` | `412 Precondition Failed` |
| `UPSERT_DENIED` | `412 Precondition Failed` |
| `NEGOTIATION` | `406 Not Acceptable` for the response format, `415 Unsupported Media Type` for the request format, `400 Bad Request` for specification versions and other negotiations, such as a Resource ID type (Base `RES_NO_IDS`) |
| `UNSUPPORTED` | `405 Method Not Allowed`, with an `Allow` header field, for a method not supported on the endpoint; `501 Not Implemented` for other features and operators |
| `STRICT_WARNINGS` | `422 Unprocessable Content` |
| `ACCESS_DENIED` | `403 Forbidden`, or `401 Unauthorized`, with the `WWW-Authenticate` header field of the authentication scheme ([RFC 9110, section 15.5.2](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.2)), when the Client is not authenticated |
| `INTERNAL` | `500 Internal Server Error`, or `503 Service Unavailable`, with `Retry-After`, when the Data source is unavailable |
| `PRECONDITION_FAILED` (Metadata, and `HTTP_IF_MATCH_NO_TAGS` without it) | `412 Precondition Failed` |
| `SCHEMA_INCOMPATIBLE` (Schema) | `409 Conflict` |
| Codes a Server defines (Base `ERROR_CUSTOM_CODES`) | the status code the Server chooses for each, or `500 Internal Server Error` |

```yaml rule
code: HTTP_ERROR_BODY
requirement: SHOULD
text: >
  Error bodies SHOULD be Problem Details objects
  ([RFC 9457](https://www.rfc-editor.org/rfc/rfc9457)) labeled
  `application/problem+json`, with the `code` and `target` members of
  Base `ERROR_PROBLEM_DETAILS`.
```

```yaml rule
code: HTTP_STRICT_WARNINGS
requirement: MUST
since: 0.3.0
text: >
  The Warnings that make an operation fail with the `STRICT_WARNINGS` error
  (Base `META_WARN_PREFERENCE`) MUST be sent in a `warnings` member of the
  Problem Details object: an array of Warning objects with the `code`, the
  `message` and the other members of Base `WARN_DATA`, in the format of
  the MCP `dev.lingodata/crud.warnings` key. The error response MUST NOT
  carry them in the `Warning` header field.
```

:::tip[Example]
```http
HTTP/1.1 422 Unprocessable Content
Content-Type: application/problem+json

{ "type": "about:blank", "title": "Unprocessable Content", "status": 422,
  "detail": "The operation produced Warnings under the strict preference",
  "code": "STRICT_WARNINGS",
  "warnings": [ { "code": "LIMIT_REDUCED", "message": "limit reduced to 100", "parameter": "@limit" } ] }
```
:::

:::tip[Example]
```http
HTTP/1.1 404 Not Found
Content-Type: application/problem+json

{ "type": "about:blank", "title": "Not Found", "status": 404,
  "detail": "Order 0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90 not found",
  "code": "NOT_FOUND", "target": "resource" }
```
:::
