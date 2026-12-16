---
spec: metadata
section: "2"
title: Changes
---

# 2. Changes

This section is informative. It lists, by rule code, what each version changed from the previous one. Rules added in a version carry `since` with that version.

## 2.1 Version 0.2.1

Changes from 0.2.0. No rule changed. Requires Base `^0.4.0`.

## 2.2 Version 0.2.0

Changes from 0.1.0, the version published on 2026-11-30, made while the reference implementation was built (spec issues S01 to S112 of the CRUD repository). Requires Base `^0.3.0`.

**Changed**

- `META_FIELD`: where a Provider stores `_meta`; a Server whose Data source has no place for it does not offer the extension.
- `META_SERVER_MANAGED`, `META_STATUS`: when a member counts as sent, and the status on every write.
- `META_DOC_CONDITIONAL`: only the expected hash, or a list of them, is accepted, and writes by query check every match first.
- `META_DOC_HASH`, `META_DOC_VERSION`, `META_EVENT_UPDATED`: the hash covers the Resource as read, and a write that changes nothing leaves `_meta` as stored.
- `META_ANCESTOR`, `META_ORIGIN`: the `_meta` of a copy, and a `replace` that creates the Resource.
