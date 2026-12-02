---
spec: mcp
section: "1"
title: Overview
reviewed: 2026-11-30
---

# 1. Overview

This Protocol specification maps the CRUD API Base Specification and its extensions to the [Model Context Protocol](https://modelcontextprotocol.io/specification/2026-07-28) (MCP), so that AI agents and other MCP clients can operate on Resources of any Data source. It is part of the **LingoData** family.

| Concept | MCP |
|---|---|
| Operations | MCP tools named `crud.<operation>` (section 2) |
| Search Queries and Parameters | tool arguments |
| Metadata | the `_meta` object of requests and results |
| Errors | tool execution errors (`isError`) with Problem Details |
| Asynchronous operations | the MCP Tasks extension (section 5) |
| Schemas | the `@schema` Collection, `crud.schema.*` tools and MCP resources (section 6) |

## 1.1 Conventions

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 ([RFC 2119](https://www.rfc-editor.org/rfc/rfc2119), [RFC 8174](https://www.rfc-editor.org/rfc/rfc8174)) when, and only when, they appear in all capitals, as shown here.

## 1.2 MCP version

```yaml rule
code: MCP_VERSION
requirement: MUST
text: >
  This specification targets MCP `2026-07-28`. Servers MAY also support
  earlier MCP revisions that negotiate extensions during the `initialize`
  handshake (`2025-11-25`).
```

## 1.3 MCP extension

```yaml rule
code: MCP_EXTENSION_ID
requirement: MUST
text: >
  This specification is an MCP extension with the identifier
  `dev.lingodata/crud`. Servers MUST advertise it in the `extensions`
  field of their capabilities (`server/discover`), with the specifications
  they implement as settings (Base `META_CRUD_SPECS`). Clients MAY declare
  it in their capabilities, with `{}`. Servers MUST NOT require it: the
  tools and the `_meta` keys of this specification work the same for
  every MCP client, as the core protocol already carries them.
```

:::tip[Example]
```json
{ "capabilities": {
    "tools": {},
    "extensions": {
      "dev.lingodata/crud": { "specs": { "base": "0.2.0", "relationships": "0.1.0" } }
    } } }
```
:::

:::note
The identifier is provisional, as is the LingoData name. MCP requires extension identifiers to start with a reversed domain name owned by the publisher.
:::

```yaml rule
code: MCP_SPEC_RANGES
requirement: MUST
text: >
  This specification supports the Base Specification `^0.2.0` and the
  extensions Asynchronous operations `^0.1.0`, Metadata `^0.1.0`,
  Relationships `^0.1.0`, Schema `^0.1.0` and Views `^0.1.0`. Rules that
  map an extension apply only to Servers that support it.
```
