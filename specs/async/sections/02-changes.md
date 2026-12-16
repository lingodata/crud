---
spec: async
section: "2"
title: Changes
---

# 2. Changes

This section is informative. It lists, by rule code, what each version changed from the previous one. Rules added in a version carry `since` with that version.

## 2.1 Version 0.3.0

Changes from 0.2.0. Requires Base `^0.4.0`.

**Added**

- `ASYNC_CALLBACK_LIMIT`: a Server may limit the callbacks it is delivering at the same time, in total and per Client; a callback past the limit is not sent, and the state stays retrievable.
- `ASYNC_RUNNING_LIMIT`: a Server may limit the operations it is running asynchronously at the same time, in total and per Client; past the limit, an operation that supports both modes is answered as by a sync-only Server, and an async-only one fails with `UNSUPPORTED`.

## 2.2 Version 0.2.0

Changes from 0.1.0, the version published on 2026-11-30, made while the reference implementation was built (spec issues S01 to S112 of the CRUD repository). Requires Base `^0.3.0`.

**Added**

- `ASYNC_STALLED`: a Server ends an operation that stops updating its state.

**Changed**

- `ASYNC_CALLBACK_URL`, `ASYNC_CALLBACK_ERROR_URL`: callback URLs are checked before anything runs.
- `ASYNC_OPERATION_ID`, `ASYNC_POLL_FAILURE`: failures found before acceptance are reported synchronously.
- `ASYNC_RETENTION`: `expiresAt` on the state, which does not expire while the operation runs.
