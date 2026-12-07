---
spec: mcp
section: "6"
title: Schemas
reviewed: 2026-11-30
---

# 6. Schemas

:::caution[Requires the Schema extension]
This section applies only to Servers that support the [Schema extension](/schema/schema/) (`schema ^0.1.0`).
:::

## 6.1 Tools

```yaml rule
code: MCP_SCHEMA_COLLECTION
requirement: MUST
text: >
  The tools of section 2 MUST accept `@schema` as the `collection`
  argument, with the Slug of the described Collection as `id`
  (Schema `SCHEMA_COLLECTION`).
```

```yaml rule
code: MCP_SCHEMA_TOOLS
requirement: MAY
text: >
  Servers MAY also expose the tools `crud.schema.get`, `crud.schema.list`,
  `crud.schema.create`, `crud.schema.clone`, `crud.schema.patch`,
  `crud.schema.replace` and `crud.schema.delete`, equivalent to the tools
  of section 2 with `collection: "@schema"`, with the same arguments except
  `collection`.
```

:::note[Rationale]
MCP tool names should use only letters, digits, `_`, `-` and `.` ([MCP, Tool Names](https://modelcontextprotocol.io/specification/2026-07-28/server/tools.md)), so the Collection tools of `MCP_COLLECTION_TOOLS` cannot be named `@schema.list`. The `crud.schema.*` tools give MCP clients a declared option for schemas.
:::

```yaml rule
code: MCP_SCHEMA_CLONE
requirement: MUST
text: >
  `crud.clone` with `collection: "@schema"`, and `crud.schema.clone`, MUST
  receive `newId` (Schema `SCHEMA_CLONE_ID`).
```

```yaml rule
code: MCP_SCHEMA_DERIVE
requirement: MUST
text: >
  The "Derive" Parameter (Schema `SCHEMA_DERIVE`) MUST be sent as the
  boolean argument `derive` of `crud.create` and `crud.replace` (and of
  `crud.schema.create` and `crud.schema.replace`). The Server MUST fail
  with the `INVALID_INPUT` code when `derive` is sent with a Collection
  other than `@schema` (Schema `SCHEMA_DERIVE_COLLECTION`).
```

:::tip[Example]
```json
{
  "name": "crud.get",
  "arguments": { "collection": "@schema", "id": "customers" }
}
```
:::

## 6.2 Linking Resources to their schema

```yaml rule
code: MCP_SCHEMA_META
requirement: SHOULD
text: >
  Results of `crud.get` and `crud.list` on a Collection
  with a registered schema SHOULD include, in `_meta`, the key
  `dev.lingodata/crud.schema` with an object holding the `collection` and
  the `version` of its schema.
```

```yaml rule
code: MCP_SCHEMA_RESOURCES
requirement: MAY
text: >
  Servers MAY expose the schema Resource of every Collection, including
  Collections without a registered schema (Schema `SCHEMA_NULL`), as an
  MCP resource with the URI template `lingodata-crud://schema/{collection}`
  and the MIME type `application/json`, whose content is the schema
  Resource (`_id`, `validation`, `schema` and `_meta`).
```

:::note
MCP lists database schemas among the examples of resources ([MCP, Resources](https://modelcontextprotocol.io/specification/2026-07-28/server/resources.md)), which lets AI applications read schemas as context without calling a tool. Listing these resources also discovers the Collections of the Server; a Collection with `schema: null` has free-form Fields.
:::

:::caution[Provisional]
The `lingodata-crud` URI scheme is provisional until the publication domain of the LingoData family is defined.
:::

## 6.3 Collection tools

```yaml rule
code: MCP_SCHEMA_INPUT
requirement: SHOULD
text: >
  Collection tools (`MCP_COLLECTION_TOOLS`) on a Collection with a
  registered schema SHOULD use that schema, compiled as specified by
  ESType (ESType section 2), in their `inputSchema` for the `resources`
  and `resource` arguments.
```

```yaml rule
code: MCP_SCHEMA_OUTPUT
requirement: MAY
text: >
  Collection tools on a Collection with a `strict` schema MAY declare an
  `outputSchema` built from it, compiled as specified by ESType (ESType
  section 2). They MUST NOT declare one for a `lenient` schema.
```

:::note[Rationale]
MCP requires tool results to conform to the `outputSchema` when one is declared. With a `lenient` schema, stored Resources may not conform, so the result could break that requirement. MCP clients treat the keywords of the Schema vocabulary (`refCollection`, `dbType`) and `estype` as annotations ([JSON Schema Core, section 6.5](https://json-schema.org/draft/2020-12/json-schema-core#section-6.5)). The compiled schema accepts both the plain JSON form and the ECSON form of each value.
:::

## 6.4 Errors and Warnings

```yaml rule
code: MCP_SCHEMA_ERRORS
requirement: SHOULD
text: >
  The Problem Details object of a `SCHEMA_STRICT` error SHOULD carry the
  violations (Schema `SCHEMA_VIOLATION_DETAILS`) in an `errors` member,
  and each `SCHEMA_VIOLATION` Warning in `dev.lingodata/crud.warnings`
  SHOULD have the members `instance` (the `instanceLocation`) and
  `keyword` (the `keywordLocation`).
```
