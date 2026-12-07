---
spec: http
section: "1"
title: Overview
reviewed: 2026-11-30
---

# 1. Overview

This Protocol specification maps the [CRUD API Base Specification](/base/overview/) and its extensions to HTTP ([RFC 9110](https://www.rfc-editor.org/rfc/rfc9110)). It is part of the **LingoData** family.

| Concept | HTTP |
|---|---|
| Operations | methods on URL paths (section 2) |
| Search Queries and Parameters | query string, following UnQuery, and the `QUERY` method body (section 3) |
| Metadata and content negotiation | header fields (section 4) |
| Errors | status codes and Problem Details bodies (section 5) |
| Asynchronous operations | `202`, operation URLs, Server-Sent Events and Standard Webhooks callbacks (section 6) |
| Schemas | the `/@schema` Collection, `describedby` links and `application/schema+json` (section 7) |

## 1.1 Conventions

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 ([RFC 2119](https://www.rfc-editor.org/rfc/rfc2119), [RFC 8174](https://www.rfc-editor.org/rfc/rfc8174)) when, and only when, they appear in all capitals, as shown here.

## 1.2 Supported specifications

```yaml rule
code: HTTP_SPEC_RANGES
requirement: MUST
text: >
  This specification supports the Base Specification `^0.2.0` and the
  extensions Asynchronous operations `^0.1.0`, Metadata `^0.1.0`,
  Relationships `^0.1.0`, Schema `^0.1.0` and Views `^0.1.0`.
```

```yaml rule
code: HTTP_EXTENSION_SECTIONS
requirement: MUST
text: >
  Rules that map an extension apply only to Servers that support that
  extension, and are marked as such. A Server that does not support an
  extension MUST ignore the rules that map it.
```

| Rules | Extension |
|---|---|
| `listByView` endpoint, View management and View parameters (sections 2, 2.5 and 3.3) | Views |
| `@expand` (section 3.1) | Relationships |
| `ETag`, `Last-Modified`, `If-Match` with entity tags, `If-None-Match` (section 4.6) | Metadata |
| Section 6 | Asynchronous operations |
| `@derive` (section 3.1) and section 7 | Schema |
