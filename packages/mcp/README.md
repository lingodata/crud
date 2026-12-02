# @crud-api/mcp

MCP Protocol adapter of the CRUD API reference implementation (MCP Protocol specification `0.2.0`, `specs/mcp`, MCP revision `2026-07-28`). The tool layer depends only on `@crud-api/core`; it uses only standard APIs, no `node:*` module. ESM only, requires Node 24 or later (also runs on Bun and Deno). Apache-2.0.

Work in progress: this version has the tool definitions and the capability declaration. Calling the tools, the JSON-RPC dispatcher and the binding to the official MCP SDK follow.

```ts
import { createCrudServer } from "@crud-api/core";
import { createMcpTools } from "@crud-api/mcp";

const server = createCrudServer({ provider });
const mcp = createMcpTools(server, { collectionTools: ["orders"] });

mcp.listTools();     // crud.get ... crud.delete, then orders.get ... orders.delete
mcp.capabilities();  // { tools: {}, extensions: { "dev.lingodata/crud": { specs: { base: "0.2.0" } } } }
```

## Tools

- `crud.get`, `crud.list`, `crud.create`, `crud.clone`, `crud.patch`, `crud.replace`, `crud.delete`, each with a `collection` argument (MCP_TOOLS).
- `inputSchema` is a JSON Schema 2020-12 object with `properties` and `required`; it never sets `additionalProperties: false`, so Custom Parameters can travel as extra arguments (MCP_ARGS_CUSTOM).
- Annotations (MCP_TOOL_ANNOTATIONS): `readOnlyHint` on reads, `destructiveHint` and `idempotentHint` on `crud.replace` and `crud.delete`.
- `collectionTools: ["orders"]` adds `orders.get` to `orders.delete`, without the `collection` argument (MCP_COLLECTION_TOOLS). A name must be a Slug other than `crud`.
- Extension arguments appear only when the Server supports the extension: `expand` with Relationships, `ifMatch` with Metadata, `crud.listByView` with `view` and `viewParams` with Views.

## Capabilities

`capabilities()` returns what the Server advertises in `server/discover` (MCP_EXTENSION_ID): `tools` and the `dev.lingodata/crud` extension, whose `specs` hold the highest supported version of each specification the Server implements.
