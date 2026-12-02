---
spec: mcp
section: "3"
title: Metadata
reviewed: 2026-11-30
---

# 3. Metadata

Operation Metadata (Base section 3.4) is carried in the `_meta` object of the `tools/call` request and of its result, under keys with the `dev.lingodata/crud.` prefix, as required by MCP `_meta` key naming.

```yaml rule
code: MCP_META_KEYS
requirement: MUST
text: >
  Metadata MUST use the keys in the table below, in the request `_meta`
  (Client to Server) or in the result `_meta` (Server to Client).
```

| Key | Direction | Value | Implements |
|---|---|---|---|
| `dev.lingodata/crud.specs` | result | object of specification names to versions | Base `META_CRUD_SPECS` |
| `dev.lingodata/crud.require` | request | object of specification names to node-semver ranges | Base `META_CRUD_REQUIRE` |
| `dev.lingodata/crud.prefer` | request | `representation` (default) or `minimal` | Base `META_PREFER_REPRESENTATION` |
| `dev.lingodata/crud.handling` | request | `lenient` (default) or `strict` | Base `META_WARN_PREFERENCE` |
| `dev.lingodata/crud.allowedWarnings` | request | array of Warning codes that remain Warnings, with `handling` set to `strict` | Base `META_WARN_PREFERENCE_EXCEPT` |
| `dev.lingodata/crud.async` | request | `prefer` or `require` | Async (section 5) |
| `dev.lingodata/crud.matchedCount` | result | integer | Base `META_MATCHED_COUNT` |
| `dev.lingodata/crud.modifiedCount` | result | integer | Base `META_MODIFIED_COUNT` |
| `dev.lingodata/crud.upserted` | result | `true` when `crud.replace` with `id` created the Resource instead of replacing it, `false` (optional) when it replaced one | Base `META_UPSERTED` |
| `dev.lingodata/crud.warnings` | result | array of Warning objects: `code`, `message` and the other members of Base `WARN_DATA` | Base `META_WARN` |
| `dev.lingodata/crud.nextCursor` | result | the cursor of the next page | Base `PAGINATION_CURSOR` |
| `dev.lingodata/crud.schema` | result | `{ "collection", "version" }` of the schema | Schema (section 6) |

```yaml rule
code: MCP_META_TRACEPARENT
requirement: SHOULD
text: >
  The Correlation ID (Base `META_CORRELATION_ID`) SHOULD be carried in the
  `traceparent` key of `_meta`, as defined by MCP for W3C Trace Context,
  with the Correlation ID as the `trace-id` (its 16 bytes in hexadecimal,
  without hyphens). When the request has no valid `traceparent`, the
  Server SHOULD return the Correlation ID it generated in a `traceparent`
  of its own span: version `00`, a `parent-id` of its own and trace flags
  `00` ([W3C Trace Context](https://www.w3.org/TR/trace-context/)).
```
