---
spec: mcp
section: "5"
title: Asynchronous operations
reviewed: 2026-11-30
---

# 5. Asynchronous operations

:::caution[Requires the Asynchronous operations extension]
This section maps the **[Asynchronous operations extension](/async/async/)** (`async ^0.1.0`) to MCP, using the MCP Tasks extension ([`io.modelcontextprotocol/tasks`](https://github.com/modelcontextprotocol/ext-tasks), revision `2026-07-28`). It applies only to Servers that support both.
:::

In MCP, an asynchronous CRUD operation is an MCP task: the CRUD term "operation" corresponds to the MCP term "task".

| Asynchronous operations extension | MCP Tasks |
|---|---|
| Operation ID | `taskId` |
| pending | `working` |
| succeeded | `completed`, with a result whose `isError` is `false` |
| failed (a CRUD error) | `completed`, with a result whose `isError` is `true` (section 4) |
| `expiresAt` (`ASYNC_RETENTION`) | `createdAt` plus `ttlMs` |
| suggested polling interval | `pollIntervalMs` |

## 5.1 Negotiation

```yaml rule
code: MCP_ASYNC_TASKS
requirement: MUST
text: >
  A Client that prefers or requires asynchronous processing (Async
  `ASYNC_CLIENT_PREFER` and `ASYNC_CLIENT_REQUIRE`) MUST declare the MCP
  Tasks extension in its request capabilities, and MUST declare which one
  it means in the `dev.lingodata/crud.async` key of the request `_meta`,
  with the value `prefer` or `require`.
```

```yaml rule
code: MCP_ASYNC_NEGOTIATION
requirement: MUST
text: >
  When the Client requires asynchronous processing and the Server cannot
  provide it, the Server MUST fail with a tool execution error with the
  `NEGOTIATION` code. When the Server can only run the operation
  asynchronously and the Client did not declare the MCP Tasks extension,
  the Server MUST return the MCP `MissingRequiredClientCapability` error
  (`-32021`), as defined by MCP Tasks.
```

## 5.2 Tasks

```yaml rule
code: MCP_ASYNC_CREATE_TASK
requirement: MUST
text: >
  When the Server runs an operation asynchronously, it MUST respond to
  `tools/call` with a `CreateTaskResult` (`resultType: "task"`), whose
  `taskId` is the Operation ID, a UUIDv7 in `uuid-hex` format (Async
  `ASYNC_OPERATION_ID`).
```

```yaml rule
code: MCP_ASYNC_RESULT
requirement: MUST
text: >
  When the operation has completed, `tasks/get` MUST return the task with
  `status: "completed"` and, in `result`, the tool result that the
  synchronous call would have returned, including its `_meta` and, for
  CRUD errors, `isError: true` (Async `ASYNC_POLL_SUCCESS` and
  `ASYNC_POLL_FAILURE`).
```

```yaml rule
code: MCP_ASYNC_EXPIRES
requirement: MUST
text: >
  When the state of an operation has `expiresAt` (Async `ASYNC_RETENTION`),
  the task MUST carry a `ttlMs` such that its `createdAt` plus `ttlMs` is
  that instant, updated whenever the Server extends it, as MCP Tasks
  allows `ttlMs` to change over the lifetime of a task.
```

```yaml rule
code: MCP_ASYNC_PROGRESS
requirement: MAY
text: >
  Servers MAY report progress (Async `ASYNC_PROGRESS`) with MCP progress
  notifications, when the request carries a `progressToken`, and in the
  `statusMessage` of the task.
```

:::note
Callbacks (Async `ASYNC_CALLBACK_URL`) are not mapped to MCP: MCP clients follow tasks by polling `tasks/get` or through MCP notifications.
:::
