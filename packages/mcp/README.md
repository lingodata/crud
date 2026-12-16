# @crud-api/mcp

MCP Protocol adapter of the CRUD API reference implementation (MCP Protocol specification `0.4.0`, `specs/mcp`, MCP revision `2026-07-28`). The tool layer depends only on `@crud-api/core` (and its peer `@ecson/core`); it uses only standard APIs, no `node:*` module. ESM only, requires Node 24 or later (also runs on Bun and Deno). Apache-2.0.

This version has the tool definitions, the capability declaration, tool calls, the MCP Tasks extension for asynchronous operations, a JSON-RPC dispatcher and a binding to the official MCP TypeScript SDK v2 (subpath `@crud-api/mcp/sdk`).

```ts
import { createCrudServer } from "@crud-api/core";
import { createMcpTools } from "@crud-api/mcp";

const server = createCrudServer({ provider });
const mcp = createMcpTools(server, { collectionTools: ["orders"] });

await mcp.listTools();     // crud.get ... crud.delete, then orders.get ... orders.delete
mcp.capabilities();  // { tools: {}, extensions: { "dev.lingodata/crud": { specs: { base: "0.4.0" } } } }

await mcp.callTool("crud.list", { collection: "orders", query: { status: "paid" }, sort: "-total", limit: 2 }, { traceparent });
// { isError: false, structuredContent: [...], content: [{ type: "text", text: "[...]" }],
//   _meta: { "dev.lingodata/crud.specs": { base: "0.4.0" }, "dev.lingodata/crud.matchedCount": 37, traceparent } }
```

## Tools

- `crud.get`, `crud.list`, `crud.create`, `crud.clone`, `crud.patch`, `crud.replace`, `crud.delete`, each with a `collection` argument (MCP_TOOLS).
- `inputSchema` is a JSON Schema 2020-12 object with `properties` and `required`; it never sets `additionalProperties: false`, so Custom Parameters can travel as extra arguments (MCP_ARGS_CUSTOM).
- Annotations (MCP_TOOL_ANNOTATIONS): `readOnlyHint` on reads, `destructiveHint` and `idempotentHint` on `crud.replace` and `crud.delete`.
- `collectionTools: ["orders"]` adds `orders.get` to `orders.delete`, without the `collection` argument (MCP_COLLECTION_TOOLS). A name must be a Slug other than `crud`.
- Extension arguments appear only when the Server supports the extension: `expand` with Relationships, `ifMatch` with Metadata, `crud.listByView` with `view` and `viewParams` with Views.
- With Metadata, `ifMatch` on `crud.patch`, `crud.replace` and `crud.delete` (and their Collection tool variants) is the expected `_meta.hash`, one string (MCP_ARGS_PRECONDITIONS). The write fails with `PRECONDITION_FAILED`, as a tool result with `isError: true`, and writes nothing when the hash differs or the Resource does not exist; with `query`, every matched Resource must match. A value that is not a string is `INVALID_INPUT` (MCP_ARGS_FORMATS). Without Metadata, `ifMatch` is ignored with `PARAM_IGNORED`. Results carry `_meta` with `version`, `hash` and `events` in `structuredContent`, and `META_IGNORED` Warnings in `dev.lingodata/crud.warnings`.
- With Schema (D152), see the Schema section below: `derive`, the `crud.schema.*` tools, schema-typed Collection tools and the MCP resources.
- With Views (D164), see the Views section below: `crud.listByView`, the `crud.views.*` tools and a tool per View.
- With Async (D175), see the Async section below: tool calls may return MCP tasks.
- `userText: "omit" | "include"` (MCP_TOOLS_USER_TEXT, D327; default `"omit"`): whether `tools/list` carries what Clients wrote in Views and schemas. By default a View tool's description leaves out the View's `description`, and the `params` of a View and the compiled schema of a Collection keep only the JSON Schema keywords that identify, apply or constrain (`type`, `properties`, `required`, `$ref`, `enum`, `pattern`, ...), without `title`, `description`, `examples`, `default`, `$comment` or keywords of other vocabularies (ESType's `estype` included): the tool list reaches every model that uses the Server, and that text would reach them as instructions. The tools take the same arguments either way. Use `"include"` when everyone who writes Views and schemas is trusted.
- `principal(context)` (D175 item 8): the Client's identity for one request, from `context.meta` (the request `_meta`) and `context.authInfo` (the validated token the host passes as the last argument of `handle`, `callTool`, `getTask`, `cancelTask` and `updateTask`, `{ authInfo }`, or the SDK binding takes from its request context). It becomes `meta.principal` of every tool call (and of the View lookup behind a View tool) and the `principal` of every `tasks/*` lookup, so the host's `authorize` and the `owner` option of `@crud-api/async` tell MCP Clients apart. A throw is the `INTERNAL` tool error, or `-32603` on `tasks/*`; a value that is not a function is a `TypeError`. The reads of `resources/list` and `resources/read` carry it too (D337), so `authorize` decides who reads the schemas; `tools/list` carries none.
- With Relationships, `expand` on `crud.get`, `crud.list` and their Collection tool variants is a field list of relationship Fields, a string or an array of strings, read like `fields` (MCP_ARGS_FORMATS): another type is `INVALID_INPUT`, and the engine checks the paths (`-author` is `INVALID_INPUT`, REL_EXPAND). The referenced Resources come back in the `data` member of each `$rel` inside `structuredContent`, and `REFERENCE_NOT_FOUND` and `EXPAND_IGNORED` Warnings in `dev.lingodata/crud.warnings`. `crud.create` and the other writes keep only the reference: `data` is dropped (REL_WRITE_REFERENCE), and `expand` there is ignored with `PARAM_IGNORED`. Without Relationships, `expand` is ignored with `PARAM_IGNORED` whatever its type (D135).

## Schema

With `schema` among the Server's specifications (Schema extension, MCP section 6, D152) the adapter maps it as follows. `listTools()` is asynchronous for this reason.

- `@schema` works with the generic tools: `crud.get` with `collection: "@schema"` and the Slug of a Collection as `id` (MCP_SCHEMA_COLLECTION). `crud.clone` on `@schema` needs `newId`, or it is `INVALID_INPUT` (MCP_SCHEMA_CLONE).
- `crud.schema.get`, `.list`, `.create`, `.clone`, `.patch`, `.replace` and `.delete` are the tools of section 2 with the Collection fixed to `@schema` and no `collection` argument (MCP_SCHEMA_TOOLS). There is no `crud.schema.listByView`.
- `derive` (boolean) on `crud.create`, `crud.replace`, `crud.schema.create` and `crud.schema.replace` is the engine's `derive` Parameter. Another type is `INVALID_INPUT` (MCP_ARGS_FORMATS); `derive`, `false` included, with a Collection other than `@schema` is `INVALID_INPUT` (MCP_SCHEMA_DERIVE). The Collection tools `<collection>.create` and `<collection>.replace` do not declare it, since their Collection is never `@schema`; a `derive` sent to them is `INVALID_INPUT` too. Without Schema it is ignored with `PARAM_IGNORED`.
- Results of `crud.get` and `crud.list` (and Collection tools) of a Collection with a registered schema carry `_meta["dev.lingodata/crud.schema"]` with `{ collection, version }` (MCP_SCHEMA_META), read from the engine's `annotations.schema`; `version` is `null` when the schema has none.
- Collection tools (`collectionTools`) of a Collection with a registered schema declare its compiled schema `S` (ESType) as the `resource` argument of `replace`, and `anyOf: [S, { type: "array", items: S }]` as `resources` of `create` (MCP_SCHEMA_INPUT). `listTools()` reads the schemas with `list` on `@schema` and `compiled: true` on every call and caches nothing; if that read fails, the tools keep their generic argument types. `S` becomes a subschema of the tool's `inputSchema`, so a schema without an `$id` is embedded with `$id: "lingodata-crud://schema/<collection>"` (the URI of its MCP resource): `$id` starts a new schema resource (JSON Schema 2020-12), so `$ref: "#/$defs/..."` inside it still resolves against `S`. A schema that already has an `$id` keeps it. Annotations are left out unless `userText: "include"` (MCP_TOOLS_USER_TEXT). The generic `description` of the argument stays beside the schema for `resource` (with `userText: "include"`, the schema's own wins) and on the `anyOf` wrapper for `resources`. A compiled schema that cannot be copied leaves the tools of its Collection generic. An `$id` can name only one schema of a document, so in the array form `items` is `{ "$ref": "<the $id>" }` and not a second copy of `S`.
- No tool declares an `outputSchema` (MCP_SCHEMA_OUTPUT, D150): `fields` can drop required Fields, and a lenient schema does not describe what is stored.
- Resources (MCP_SCHEMA_RESOURCES): the capability `resources: {}`, `resources/templates/list` (the template `lingodata-crud://schema/{collection}`, `application/json`), `resources/list` (one resource per schema Resource, Collections without a schema included, in one page; the adapter reads every page of `@schema`, by cursor or by offset) and `resources/read` (the schema Resource as plain JSON text). The same methods are `listResourceTemplates()`, `listResources(meta?, context?)` and `readResource(uri, meta?, context?)`, where `meta` (the request `_meta`) and `context` (`{ authInfo }`) give the principal of the reads (D337), and the SDK binding registers the three handlers. A malformed or unknown URI is `-32602`; a Collection that does not exist is `-32602` "Resource not found" with `{ uri }` in `data`, which is what MCP `2026-07-28` requires (the `-32002` of earlier revisions is only accepted by clients).
- Errors and Warnings (MCP_SCHEMA_ERRORS): the `errors` member of the Problem Details and the `instance` and `keyword` members of `SCHEMA_VIOLATION` Warnings pass as the engine produced them.
- Every call carries `meta.input: "ecson"` to the engine (MCP_ARGS_ECSON): arguments are always read as ECSON.

## Views

With the Views extension among the Server's specifications (MCP section 2.3, D164):

- `crud.listByView` (and `<collection>.listByView`) takes `collection`, `view` (a string: missing is `INVALID_INPUT`, rule MCP_TOOLS; another type, rule MCP_ARGS_FORMATS), `viewParams` (an object read as ECSON, so `{ "$date": ... }` is a `Date`) and the arguments of `crud.list`, which combine with the View (the `query` narrows it, `fields` intersect, `sort` orders its ties).
- The tools of section 2 accept `<collection>/@views` as `collection`, with a View name as `id` (MCP_VIEWS_COLLECTION).
- `crud.views.get`, `.list`, `.create`, `.clone`, `.patch`, `.replace` and `.delete` (MCP_VIEWS_TOOLS) are those tools on `<collection>/@views`, with `collection` (required) the Collection whose Views they manage; they are listed after `crud.schema.*`.
- `viewTools: ["orders"]` (MCP_VIEW_TOOLS) adds one tool per View of each listed Collection, `orders.<view>`, listed after every other tool: title `View <view> of orders`, the View's `description` (only with `userText: "include"`), `readOnlyHint`, no `outputSchema`, and an `inputSchema` with the View parameters (from its compiled `params`, `required` included, `$defs` hoisted) besides the optional arguments of `crud.list`. `listTools()` reads the Views on every call (`list` on `orders/@views`, every page: by cursor, or by offset when the engine reports `hasNext` without a cursor, as under `maxLimit`); when that fails, the other tools are still listed. A call resolves the View with one `get`; a View that no longer exists is JSON-RPC `-32602` unknown tool. Parameter arguments become `viewParams`; unknown arguments are Custom Parameters (`PARAM_IGNORED`). A View gets no tool (S77) when its name is a Collection tool suffix (`list`, `get`, ...), a parameter is named like an argument of `crud.list` (or `expand`, `ifMatch`, `derive`) or like a Server Custom Parameter (MCP_ARGS_CUSTOM), or the tool name would exceed 128 characters; `crud.listByView` still runs it. `viewTools` entries must be Slugs other than `crud` (`TypeError`), and are ignored without Views.

## Async (MCP Tasks)

With the Async extension among the Server's specifications (`createCrudServer({ extensions: [asyncOperations()] })`, `@crud-api/async`; MCP section 5, D175), long operations run as tasks of the MCP Tasks extension (`io.modelcontextprotocol/tasks`, revision `2026-07-28`):

```ts
const meta = {
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } },
  "dev.lingodata/crud.async": "prefer",
};
const task = await mcp.callTool("crud.delete", { collection: "orders", query: { status: "cancelled" } }, meta);
// { resultType: "task", taskId: "01a2...", status: "working", createdAt, lastUpdatedAt, ttlMs: 86400000, pollIntervalMs: 1000, _meta }
await mcp.getTask(task.taskId, meta);
// { taskId, status: "working", statusMessage: "1200 of 5000 items done", ... }, later
// { taskId, status: "completed", ..., result: { resultType: "complete", isError: false, structuredContent: null, _meta: { ... } } }
```

- Capability: `capabilities()` adds `extensions["io.modelcontextprotocol/tasks"] = {}` beside `dev.lingodata/crud` (`TASKS_EXTENSION_ID`).
- Declaration (MCP_ASYNC_TASKS): the request `_meta` key `dev.lingodata/crud.async` is `"prefer"` or `"require"` (another value is `INVALID_INPUT`, rule MCP_ASYNC_TASKS), and counts only when the same request declares the Tasks capability in `_meta["io.modelcontextprotocol/clientCapabilities"].extensions`. Without the capability, `prefer` runs synchronously and `require` is the tool execution error `NEGOTIATION` (rule MCP_ASYNC_NEGOTIATION). With the capability and no key, an operation that runs only asynchronously becomes a task and the others run synchronously (S90).
- `-32021` (MCP_ASYNC_NEGOTIATION): an operation that runs only asynchronously, for a Client without the Tasks capability, is the JSON-RPC error `MissingRequiredClientCapability` (`MISSING_REQUIRED_CLIENT_CAPABILITY`) with `data: { requiredCapabilities: { extensions: { "io.modelcontextprotocol/tasks": {} } } }`, whatever the key says; nothing runs. `require` on an operation that runs only synchronously is the tool execution error `NEGOTIATION`.
- Task (MCP_ASYNC_CREATE_TASK, MCP_ASYNC_EXPIRES): an accepted call returns the flat `CreateTaskResult` `{ resultType: "task", taskId, status: "working", createdAt, lastUpdatedAt, ttlMs, pollIntervalMs, _meta }`: the Operation ID as `taskId`, ISO 8601 times, `ttlMs` such that `createdAt + ttlMs` is the state's `expiresAt` (it grows when completion extends the retention), and the usual result `_meta` (specs, the Warnings found so far, `traceparent`). Failures found before the accept are ordinary tool results (S87).
- `tasks/get` (`getTask(taskId, _meta)`; MCP_ASYNC_RESULT, MCP_ASYNC_PROGRESS): requires the Tasks capability on that request (else `-32021`). A working task carries progress in `statusMessage` (`"<done> of <total> items done"`, or `"<done> items done"`); no progress notification is sent, since MCP Tasks forbids them for tasks (S89). A completed task (MCP's `failed` status is never used: CRUD failures are tool results) has `status: "completed"` and `result`, the tool result the synchronous call would have returned (`isError` false or true, its `_meta`), rendered by the same function, with `resultType: "complete"`. An unknown, foreign, malformed or expired `taskId` is `-32602` with the CRUD error (`code: "NOT_FOUND"`, `target: "operation"`, no `status`) in `data` (S93); an `ACCESS_DENIED` from `authorize` is `-32602` too, and a Server failure `-32603` with the generic `INTERNAL` Problem.
- `tasks/cancel` and `tasks/update` (`cancelTask`, `updateTask`): checked as `tasks/get`, acknowledged with an empty result, and change nothing: CRUD operations cannot be cancelled and never wait for input (S94).
- Authorization (MCP Tasks: "Servers MUST perform authentication and authorization checks on each task-related request"): every `tasks/*` lookup goes through the host's `authorize` with the `principal` option's value, and with `asyncOperations({ owner })` a task is found only by a request whose principal gives its owner; another Client gets `-32602` "Task not found", as for an unknown ID. Without `principal`, MCP lookups carry no identity, so `owner` finds only tasks stored without an owner.

```ts
const mcp = createMcpTools(server, { principal: ({ authInfo }) => (authInfo === undefined ? undefined : { sub: (authInfo as { clientId: string }).clientId }) });
await mcp.handle(message, { authInfo }); // the token the host verified
```
- `callTool` returns `CallToolResult | CreateTaskResult`: TypeScript hosts that read `.isError` must first narrow on `"resultType" in result` (a breaking type change of 0.7.0). A synchronous tool result still has no `resultType` (`handle` adds it on the wire), while `getTask(...).result` carries `resultType: "complete"`.
- Without Async, the key is ignored, no Tasks capability is advertised and `tasks/*` are `-32601`.

## Capabilities

`capabilities()` returns what the Server advertises in `server/discover` (MCP_EXTENSION_ID): `tools`, `resources` with the Schema extension, the `io.modelcontextprotocol/tasks` extension with Async, and the `dev.lingodata/crud` extension, whose `specs` hold the highest supported version of each specification the Server implements.

## Tool calls

`callTool(name, arguments, _meta)` runs one operation through the Server and returns the MCP tool result, or a `CreateTaskResult` when it runs as a task (Async section).

- Arguments (MCP_ARGS_FORMATS, MCP_ARGS_ECSON): `query` is UnQuery JSON as an object or UnQuery SQL as a string; `fields` and `sort` are strings or arrays of field paths; `page`, `limit` and `offset` are integers; Resources, patches (`value` of JSON Patch operations, whole Merge Patch documents) and query operands are read as ECSON with the Server's codec. `crud.patch`, `crud.replace` and `crud.delete` take `id` or `query`, never both (MCP_TOOLS).
- An argument that is neither of the tool nor a Custom Parameter of the Server is ignored with a `PARAM_IGNORED` Warning (MCP_ARGS_CUSTOM). Extension arguments the Server does not map are ignored the same way.
- Request `_meta` (MCP_META_KEYS): `dev.lingodata/crud.require`, `.prefer`, `.handling`, `.allowedWarnings`, and `traceparent`, whose trace-id is the Correlation ID (MCP_META_TRACEPARENT). `.async` counts only with the Async extension and the Tasks capability (Async section); otherwise it is ignored.
- Results (MCP_RESULT_STRUCTURED): `structuredContent` is the Resource, the list, the written list or `null`, in ECSON, and `content` has the same value as text. `_meta` has `.specs`, `.matchedCount`, `.modifiedCount`, `.upserted`, `.warnings`, `.nextCursor` and the request's `traceparent`, when they apply.
- Errors: a failed operation, including an argument of the wrong type, is a tool result with `isError: true` and the Problem Details object, without `status` (MCP_ERROR_TOOL_RESULT, MCP_ERROR_META, MCP_STRICT_WARNINGS). Only an unknown tool or a malformed request rejects, with `McpProtocolError` (JSON-RPC `-32602`, MCP_ERROR_PROTOCOL).

## JSON-RPC

`handle(message)` answers one parsed JSON-RPC message of MCP `2026-07-28` (the modern era: no `initialize` handshake, every request carries its protocol version), so any transport that delivers JSON-RPC messages can serve the tools without the SDK.

```ts
const mcp = createMcpTools(server, { serverInfo: { name: "orders-api", version: "1.0.0" } });
await mcp.handle({
  jsonrpc: "2.0", id: 1, method: "server/discover",
  params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
});
// { jsonrpc: "2.0", id: 1, result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { ... },
//   ttlMs: 0, cacheScope: "private", _meta: { "io.modelcontextprotocol/serverInfo": { name: "orders-api", version: "1.0.0" } } } }
```

- `server/discover` returns the supported versions and `capabilities()`; `tools/list` returns `listTools()` in one page; both carry `ttlMs: 0` and `cacheScope: "private"`. With Schema, `resources/templates/list`, `resources/list` and `resources/read` answer as the Schema section says, also with `ttlMs: 0` and `cacheScope: "private"` (a cursor on the lists is `-32602`); without it they are `-32601`. `tools/call` returns the tool result of `callTool` with `resultType: "complete"`, or its `CreateTaskResult` (`resultType: "task"`). With Async, `tasks/get`, `tasks/cancel` and `tasks/update` answer as the Async section says; without it they are `-32601`. `serverInfo`, when configured, goes to the `_meta` of every result.
- JSON-RPC errors (MCP_ERROR_PROTOCOL): `-32600` for a malformed message (the `id` is `null` when it cannot be read), `-32601` for any other method (including `initialize`, whose error names the supported versions), `-32602` for missing per-request `_meta` fields, a cursor, an unknown tool or malformed `tools/call` params, and `-32022` (UnsupportedProtocolVersionError, with `data.supported` and `data.requested`) for another protocol version (MCP_VERSION). A notification resolves `null`. `handle` never rejects.

## Binding to the official SDK

The subpath `@crud-api/mcp/sdk` binds the tool layer to the official MCP TypeScript SDK v2. `@modelcontextprotocol/server` (`^2.4.0`) is an optional peer dependency: install it only to use the subpath; the main entry never imports it.

```ts
import { createMcpTools } from "@crud-api/mcp";
import { createMcpFetchHandler, createSdkServer } from "@crud-api/mcp/sdk";

const mcp = createMcpTools(server, { collectionTools: ["orders"] });
const fetchHandler = createMcpFetchHandler(mcp, { name: "orders-api", version: "1.0.0" });
// (request: Request) => Promise<Response>: MCP 2026-07-28 over Streamable HTTP, on any web-standard host
Deno.serve((request) => fetchHandler(request));

const sdkServer = createSdkServer(mcp, { name: "orders-api", version: "1.0.0" }); // a low-level SDK Server
```

- `createSdkServer(tools, info)` returns a low-level SDK `Server` that declares `tools.capabilities()` (with the `dev.lingodata/crud` extension) and handles `tools/list` with `listTools()` and `tools/call` with `callTool(name, arguments, _meta)`, and, with the Schema extension, `resources/templates/list`, `resources/list` and `resources/read`. The `McpProtocolError` of `callTool` (an unknown tool, malformed params) becomes the SDK's `ProtocolError` with the same code, message and data; a cursor on `tools/list` is `-32602`, as in `handle`.
- `createMcpFetchHandler(tools, info)` serves MCP `2026-07-28` with the SDK's `createMcpHandler`, statelessly (one `Server` per request). Its handler takes `(request, { authInfo }?)`: the host verifies the token and passes the SDK `AuthInfo`, which the handlers read from `ctx.http.authInfo` and hand to the `principal` option (D175 item 8). The SDK answers `server/discover` and checks the protocol headers. Clients of the 2025 revisions (`initialize`) are refused with `-32022` naming `2026-07-28`, since the 2025 wire cannot carry the array `structuredContent` of `crud.list` and other tools.
- With Async, the binding serves the whole task flow (D175): the Tasks capability passes through the SDK's `server/discover`; `tasks/get`, `tasks/cancel` and `tasks/update` are registered with `setRequestHandler` and explicit schemas (the SDK would otherwise answer the 2025 methods `tasks/get` and `tasks/cancel` with `-32601`); the SDK moves the `io.modelcontextprotocol/*` keys out of `params._meta` into its request envelope, and the binding joins them again so the Tasks capability is seen; and the server class overrides the SDK's `Server._wrapHandler` for `tools/call` to remove the `content: []` the SDK adds to a task result, so the wire `CreateTaskResult` is the flat MCP Tasks shape. That override relies on an SDK internal (tested on 2.4.0; the peer range is `^2.4.0`). The `Mcp-Name` header that MCP Tasks asks Streamable HTTP clients to send on `tasks/*` is neither required nor checked.
- The SDK `Client` 2.4.0 does not support tasks: `client.callTool` rejects a `CreateTaskResult` with `SdkError` `UNSUPPORTED_RESULT_TYPE` after the Server sent it. Hosts on that client send the call with `client.request({ method: "tools/call", params }, schema)` and a schema that accepts `resultType: "task"`, and call `tasks/get` the same way.
- An SDK `Client` must negotiate the modern era: `new Client(info, { versionNegotiation: { mode: { pin: "2026-07-28" } } })` (or `mode: "auto"`) with `StreamableHTTPClientTransport`.
- The SDK depends on `zod` at run time. The low-level `Server` does not validate arguments against `inputSchema`: the tool layer checks them, so an argument of the wrong type is a tool execution error `INVALID_INPUT`, never a JSON-RPC error (MCP_ERROR_PROTOCOL). Only `arguments` that is not an object fails in the SDK, with `-32602`.

## Conformance

`conformance` declares the MCP Protocol specification `0.4.0` (vector spec id `@crud-api/mcp`, MCP revision `2026-07-28`) over the CRUD Base specification `0.4.0`.

```ts
import { conformance } from "@crud-api/mcp";
```

The package implements every rule of the MCP specification, those of the extension mappings included; 138 Base vectors, 25 Metadata vectors, 23 Relationships vectors, 64 Schema vectors, 48 Views vectors and 21 Async vectors (`conformance/vectors/mcp/`, op `mcp`, run by the repository runner against `handle` over `@crud-api/memory`) cover them, and `conformance/COVERAGE.md` lists each rule.

## Limits

- Every extension is mapped: Metadata (`ifMatch`, D126), Relationships (`expand`, D135), Schema (D152), Views (`crud.listByView`, `crud.views.*` and the `viewTools` option with a tool per View, D164) and Async (MCP Tasks, D175). Other extension arguments are ignored with `PARAM_IGNORED`.
- Async: progress travels only in `statusMessage` (S89); `tasks/cancel` does not cancel (S94); a task still working when its process stops stays `working` until it expires (the in-process runner of `@crud-api/async`); the nested `result` of a completed task does not get the `serverInfo` `_meta` a synchronous result gets.
- Only the modern era (`2026-07-28`) is served. A 2025 revision Client (`initialize`) is refused with `-32022`: that wire cannot carry the array `structuredContent` of `crud.list` (D105, D107).
- Nesting depth (D108, closing the limit of D104): a Resource the Server could not encode back inside a list (deeper than 999 levels with the default ECSON `DEPTH_LIMIT` of 1000, typed values counted in their ECSON form) is refused by the core with `INVALID_INPUT` (`ecsonCode: "DEPTH_LIMIT"`) before anything is written, for `crud.create`, `crud.clone`, `crud.patch` and `crud.replace`; arguments are read with the codec's limit, and a `query` object deeper than 1000 levels is `INVALID_INPUT` too. A Server built with a codec whose `maxDepth` is below 1000 is still checked against 999 for plain Resources.
- `structuredContent` of a Server without ECSON is plain JSON, which loses the precision of typed values (S41). The base example of an MCP error and the client side of the extension are open in the specification (S43, S44).
- The readings chosen for the MCP rules are D102 to D107 in `docs/decisions.md` and S40 to S44 in `docs/spec-issues.md`.
