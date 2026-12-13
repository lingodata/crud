---
spec: mcp
section: "4"
title: Errors
reviewed: 2026-11-30
---

# 4. Errors

MCP distinguishes protocol errors, returned as JSON-RPC errors, from tool execution errors, returned in tool results with `isError: true` so that models can correct themselves and retry.

```yaml rule
code: MCP_ERROR_TOOL_RESULT
requirement: MUST
text: >
  Failed CRUD operations MUST be reported as tool execution errors: a tool
  result with `isError: true`, whose `structuredContent` is the error data
  as a Problem Details object (Base `ERROR_PROBLEM_DETAILS`, without the
  `status` member) and whose `content` has a text item with the same
  object serialized.
```

```yaml rule
code: MCP_ERROR_META
requirement: MUST
since: 0.3.0
text: >
  A tool result with `isError: true` MUST carry in its `_meta` the
  Metadata keys of section 3 that apply to the failed operation, as a
  successful result does, in particular `dev.lingodata/crud.modifiedCount`
  for a failed write on several Resources (Base `WRITE_MODIFIED_COUNT`).
```

```yaml rule
code: MCP_STRICT_WARNINGS
requirement: MUST
since: 0.3.0
text: >
  The Warnings that make an operation fail with the `STRICT_WARNINGS` error
  (Base `META_WARN_PREFERENCE`) MUST be sent in a `warnings` member of the
  Problem Details object in `structuredContent` (`MCP_ERROR_TOOL_RESULT`),
  as an array of Warning objects in the format of the
  `dev.lingodata/crud.warnings` key, and not in that key of `_meta`.
```

```yaml rule
code: MCP_ERROR_PROTOCOL
requirement: MUST
text: >
  JSON-RPC errors MUST be used only for errors defined by MCP itself, such
  as an unknown tool or a malformed request. This specification defines no
  JSON-RPC error codes.
```

:::tip[Example]
```json
{ "jsonrpc": "2.0", "id": 4,
  "result": {
    "resultType": "complete",
    "isError": true,
    "structuredContent": { "type": "about:blank", "title": "Not Found",
      "detail": "Order 0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90 not found",
      "code": "NOT_FOUND", "target": "resource" },
    "content": [{ "type": "text", "text": "{\"code\":\"NOT_FOUND\", ...}" }]
  } }
```
:::

:::note[Rationale]
MCP `2026-07-28` forbids new codes in `-32000` to `-32019` and reserves `-32020` to `-32099` for the MCP specification. Tool execution errors need no codes of their own, and the Base error codes travel in the Problem Details object.
:::
