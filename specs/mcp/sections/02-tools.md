---
spec: mcp
section: "2"
title: Tools
reviewed: 2026-11-30
---

# 2. Tools

Each CRUD operation is an MCP tool. The tools are generic: the target Collection is an argument.

```yaml rule
code: MCP_TOOLS
requirement: MUST
text: >
  Servers MUST expose each operation they support as the tool in the table
  below, with the listed arguments. In `crud.patch`, `crud.replace` and
  `crud.delete`, the Client MUST send either `id` (for the `ById`
  operation) or `query` (for the `ByQuery` operation), and the Server MUST
  fail with the `INVALID_INPUT` code when both or neither are sent.
```

| Tool | Operation | Arguments |
|---|---|---|
| `crud.get` | `get` | `collection`, `id`, `fields?`, `expand?` |
| `crud.list` | `list` | `collection`, `query?`, `fields?`, `sort?`, `page?`, `limit?`, `offset?`, `cursor?`, `expand?` |
| `crud.listByView` | `listByView` (Views) | `collection`, `view`, `viewParams?`, and the optional arguments of `crud.list` |
| `crud.create` | `create` | `collection`, `resources` (a Resource or an array of Resources), `fields?` |
| `crud.clone` | `clone` | `collection`, `id`, `patch?`, `patchFormat?`, `newId?` |
| `crud.patch` | `patchById`, `patchByQuery` | `collection`, `id` or `query`, `patch`, `patchFormat?`, `expectMatch?`, `ifMatch?`, `fields?` |
| `crud.replace` | `replaceById`, `replaceByQuery` | `collection`, `id` or `query`, `resource`, `expectMatch?`, `denyUpsert?`, `ifMatch?`, `fields?` |
| `crud.delete` | `deleteById`, `deleteByQuery` | `collection`, `id` or `query`, `expectMatch?`, `ifMatch?` |

```yaml rule
code: MCP_TOOL_ANNOTATIONS
requirement: SHOULD
text: >
  Tools SHOULD declare annotations: `readOnlyHint: true` for `crud.get`,
  `crud.list` and `crud.listByView`; `destructiveHint: true` for
  `crud.replace` and `crud.delete`; and `idempotentHint: true` for
  `crud.replace` and `crud.delete`.
```

```yaml rule
code: MCP_COLLECTION_TOOLS
requirement: MAY
text: >
  Servers MAY also expose tools specific to a Collection (for example
  `orders.list`), with the same arguments except `collection`.
```

## 2.1 Arguments

```yaml rule
code: MCP_ARGS_FORMATS
requirement: MUST
text: >
  `query` MUST be an UnQuery filter: a JSON object in the JSON syntax, or
  a string in the SQL syntax. `fields`, `sort` and `expand` MUST be field
  lists (Base section 3.3.1), as strings or as arrays of field paths.
  `patchFormat` MUST be `json-patch` (default) or `merge-patch`.
```

```yaml rule
code: MCP_ARGS_ECSON
requirement: MUST
text: >
  Resources, patches, View parameters and query operands in arguments MUST
  be read as ECSON serializations.
```

:::note
MCP has no content negotiation of the Resource Representation: arguments are read as ECSON, and results are sent as Base `META_RES_FALLBACK` chooses, in ECSON when the Server supports it. ECSON is valid JSON, so MCP clients that do not know ECSON can read results, and they see typed values as small objects, such as `{ "$date": "2026-11-06T12:00:00.000Z" }`.
:::

```yaml rule
code: MCP_ARGS_CUSTOM
requirement: MUST
since: 0.3.0
text: >
  The `inputSchema` of the tools defined by this specification MUST NOT
  forbid arguments beyond those it lists. Custom Parameters (Base section
  3.3.3) MUST be sent as arguments named after the Custom Parameter, and
  their names MUST NOT be equal to the arguments of the tool. An argument
  that is neither an argument of the tool nor a Custom Parameter of the
  Server MUST be ignored and reported as a `PARAM_IGNORED` Warning, with
  the argument name in `parameter` (Base `PARAM_CUSTOM_UNKNOWN`); with the
  strict preference, the operation fails.
```

:::note[Rationale]
Rejecting unknown arguments in the `inputSchema` would turn them into JSON-RPC errors, against Base `PARAM_CUSTOM_UNKNOWN`. This follows HTTP `HTTP_CUSTOM_PARAMS` and `HTTP_UNKNOWN_CONTROL`; MCP arguments need no `@` prefix, because they are never conditions on Fields.
:::

```yaml rule
code: MCP_ARGS_PRECONDITIONS
requirement: MUST
text: >
  `expectMatch` (Base `PARAM_EXPECT_MATCH`), `denyUpsert` (Base
  `PARAM_DENY_UPSERT`) and `ifMatch` (the expected `_meta.hash`, Metadata
  `META_DOC_CONDITIONAL`) MUST fail without writing, with the
  `EXPECT_MISMATCH`, `UPSERT_DENIED` and `PRECONDITION_FAILED` codes
  respectively.
```

## 2.2 Results

```yaml rule
code: MCP_RESULT_STRUCTURED
requirement: MUST
text: >
  The Result MUST be returned in `structuredContent` without envelopes:
  the Resource for `crud.get`, an array of Resources (or of rows, for
  aggregated Views) for `crud.list` and `crud.listByView`, the written
  Resources for writes with the `representation` preference, and `null`
  otherwise. Values MUST be in the Resource Representation that Base
  `META_RES_FALLBACK` chooses: ECSON when the Server supports it, their
  plain JSON form otherwise. `content` SHOULD include a text item with the
  same value serialized in that Representation.
```

:::tip[Example]
```json
{ "jsonrpc": "2.0", "id": 7,
  "method": "tools/call",
  "params": { "name": "crud.list",
    "arguments": { "collection": "orders",
      "query": { "status": "paid", "total": { "@gte": 100 } },
      "sort": "-createdAt", "limit": 2 } } }

{ "jsonrpc": "2.0", "id": 7,
  "result": { "resultType": "complete", "isError": false,
    "structuredContent": [
      { "_id": "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90", "status": "paid", "total": 250 },
      { "_id": "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a91", "status": "paid", "total": 120 } ],
    "content": [{ "type": "text", "text": "[{\"_id\":\"0190a5f2-...\", ...}]" }],
    "_meta": { "dev.lingodata/crud.matchedCount": 37, "dev.lingodata/crud.nextCursor": "eyJwIjoyfQ" } } }
```
:::

:::note[Rationale]
MCP clients, such as AI applications, invoke tools, and many SDKs reject unknown methods, so tools make the CRUD API usable by any MCP client. MCP `2026-07-28` allows any JSON value in `structuredContent`, so results need no envelope.
:::

:::note
Discovering which Collections a Server exposes is defined by the Schema extension (`crud.list` on `@schema`, section 6).
:::

## 2.3 Views

:::caution[Requires the Views extension]
The rules below apply only to Servers that support the [Views extension](/views/views/) (`views ^0.3.0`).
:::

```yaml rule
code: MCP_VIEWS_COLLECTION
requirement: MUST
text: >
  The tools of section 2 MUST accept `<collection>/@views` as the
  `collection` argument, for the `@views` Collection of `<collection>`
  (Views `VIEW_COLLECTION`), with the View name as `id`.
```

```yaml rule
code: MCP_VIEWS_TOOLS
requirement: MAY
text: >
  Servers MAY also expose the tools `crud.views.get`, `crud.views.list`,
  `crud.views.create`, `crud.views.clone`, `crud.views.patch`,
  `crud.views.replace` and `crud.views.delete`, equivalent to the tools of
  section 2 with `collection: "<collection>/@views"`, whose
  `collection` argument is the Collection of the Views.
```

```yaml rule
code: MCP_VIEW_TOOLS
requirement: MAY
text: >
  Servers MAY expose a tool for each View (for example
  `orders.sales-by-month`), equivalent to `crud.listByView` for that View,
  whose `inputSchema` has the View parameters as described by `params`,
  besides the optional arguments of `crud.list`. Such tools MUST NOT
  declare an `outputSchema`. A Server that exposes these tools MUST NOT
  expose one for a View whose name equals the suffix of a Collection tool
  (`get`, `list`, `listByView`, `create`, `clone`, `patch`, `replace` or
  `delete`), whose parameter is named like an argument of `crud.list` or
  of an extension (`expand`, `ifMatch`, `derive`, whether or not the
  Server enables that extension) or like a Custom Parameter of the
  Server, or whose tool name would exceed 128 characters. Such a View
  stays reachable through `crud.listByView`.
```

:::note[Rationale]
The `schema` of a View is a hint that the Server does not validate (Views `VIEW_SCHEMA`), and MCP requires tool results to conform to the `outputSchema` when one is declared. A tool per View lets AI applications see each saved report as a tool with typed parameters.
:::

:::tip[Example]
```json
{ "name": "crud.list", "arguments": { "collection": "orders/@views", "fields": "_id,description" } }
```
:::

## 2.4 Text written by Clients

Some tools are built from Resources that Clients write: the tools of Views (section 2.3) and the Collection tools of Collections with a registered schema (section 6).

```yaml rule
code: MCP_TOOLS_USER_TEXT
requirement: SHOULD
since: 0.4.0
text: >
  By default, Servers SHOULD keep the text that Clients wrote out of the
  tool list: the description of a tool of a View (`MCP_VIEW_TOOLS`)
  SHOULD NOT include the View's `description`, and an `inputSchema`
  built from a schema that Clients wrote (the `params` of a View, a
  registered schema under `MCP_SCHEMA_INPUT`) SHOULD keep only the
  keywords that identify, apply or constrain, leaving out annotations
  such as `title`, `description`, `examples`, `default` and `$comment`
  and keywords of other vocabularies. Such a tool MUST still declare
  the same arguments. A Server MAY include that text when configured
  to.
```

:::note[Rationale]
The tool list goes into the context of the models that use the Server, which may read text there as instructions. Anyone who can write a View or a schema would otherwise reach every such model. A deployment where everyone who writes Views and schemas is trusted can turn the text back on, since it helps a model choose and call the tools.
:::
