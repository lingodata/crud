---
spec: mcp
section: "8"
title: Changes
---

# 8. Changes

This section is informative. It lists, by rule code, what each version changed from the previous one. Rules added in a version carry `since` with that version.

## 8.1 Version 0.4.0

Changes from 0.3.1. Requires Base `^0.4.0`; the Async and Relationships ranges move to `^0.3.0`, Schema to `^0.4.0` and Views to `^0.3.0` (Metadata stays `^0.2.0`).

**Added**

- `MCP_TOOLS_USER_TEXT`: by default the tool list leaves out what Clients wrote in Views and schemas (the View's description, annotations of `params` and of registered schemas); a Server may include it when configured to.

**Changed**

- `MCP_SPEC_RANGES`: the new ranges.

## 8.2 Version 0.3.1

Changes from 0.3.0. No rule of this specification changes behaviour.

**Changed**

- `MCP_SPEC_RANGES`: the Schema range is `^0.3.0` (Schema 0.3.0 adds the `collation` keyword).

## 8.3 Version 0.3.0

Changes from 0.2.0, the version published on 2026-11-30, made while the reference implementation was built (spec issues S01 to S112 of the CRUD repository). Requires Base `^0.3.0`. Async, Metadata, Relationships, Schema and Views ranges move to `^0.2.0`.

**Added**

- `MCP_ARGS_CUSTOM`: Custom Parameters as tool arguments.
- `MCP_ERROR_META`: Metadata keys on error results.
- `MCP_STRICT_WARNINGS`: the Warnings of a `STRICT_WARNINGS` error.
- `MCP_ASYNC_EXPIRES`: `ttlMs` of a task from `expiresAt`.
- `MCP_ASYNC_TASKS_GET_ERROR`, `MCP_ASYNC_TASKS_CANCEL_UPDATE`: errors of `tasks/get`, and `tasks/cancel` and `tasks/update` acknowledged without effect.

**Changed**

- `MCP_ASYNC_PROGRESS`, `MCP_ASYNC_TASKS`: progress in the task status only, and the async key without the Tasks capability.
- `MCP_EXTENSION_ID`: Clients may declare the extension, Servers must not require it.
- `MCP_META_TRACEPARENT`: a `traceparent` returned when the request has none.
- `MCP_RESULT_STRUCTURED`: values in the representation `META_RES_FALLBACK` chooses.
- `MCP_SPEC_RANGES`: Schema `^0.2.0` among the supported ranges; every range follows the new versions.
- `MCP_VIEW_TOOLS`: View tools must not clash with Collection tools.

**Clarified, no change in behavior**

- `MCP_SCHEMA_DERIVE`.
