---
spec: relationships
section: "2"
title: Changes
---

# 2. Changes

This section is informative. It lists, by rule code, what each version changed from the previous one. Rules added in a version carry `since` with that version.

## 2.1 Version 0.3.0

Changes from 0.2.0. Requires Base `^0.4.0`.

**Added**

- `REL_EXPAND_LIMIT`: a Server may limit the number and the total size of the Resources expansion places in one Result, every level counted, the first one included; a level past a limit is not expanded and is reported with `EXPAND_DEPTH_LIMITED`.

**Changed**

- `REL_EXPAND`: a limit of the Server may stop a level.
- `REL_EXPAND_NESTED`: keeps the depth limit only; the count limit moves to `REL_EXPAND_LIMIT`, which covers the first level too.
- `EXPAND_DEPTH_LIMITED`: also for a first level stopped by a limit.

## 2.2 Version 0.2.0

Changes from 0.1.0, the version published on 2026-11-30, made while the reference implementation was built (spec issues S01 to S112 of the CRUD repository). Requires Base `^0.3.0`.

**Added**

- `REL_EXPAND_REACH`: an item that reaches no reference expands nothing.
- `REL_EXPAND_PROJECTION`: the Projection Parameter applies after expansion.

**Changed**

- `REL_EXPAND`, `REL_EXPAND_EXTERNAL`, `REL_EXPAND_NESTED`: items without the `-` modifier, mixed arrays, and limits on depth and count.
- `REL_FIELD`: references stored in a form of the Provider's own when the Data source has none.
- `REL_INTERNAL`, `REL_VALIDATE`: only references a write introduces are checked.
