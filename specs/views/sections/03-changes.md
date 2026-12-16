---
spec: views
section: "3"
title: Changes
---

# 3. Changes

This section is informative. It lists, by rule code, what each version changed from the previous one. Rules added in a version carry `since` with that version.

## 3.1 Version 0.3.0

Changes from 0.2.1. Requires Base `^0.4.0` and Schema `^0.4.0`.

**Clarified, no change in behavior**

- Note under `VIEW_READ`: as for `@schema`, a Server that filters `@views` in its own process may support fewer UnQuery operators there, and should leave out `regex` when its engine backtracks.
- Note under `VIEW_DEFINITION_VALIDATE`: a Server that refuses schemas whose recursion branches (Schema `SCHEMA_RECURSION_BRANCHING`) refuses them in `params` and `schema` too.
- Note under `VIEW_QUERY_FORMAT`: a native format runs with the Server's access to the Data source, so a Server should support one only when configured to, with that access limited.

## 3.2 Version 0.2.1

Changes from 0.2.0. No rule changed. Requires Schema `^0.3.0` (the `collation` keyword; a View's `schema` may carry it as any schema).

## 3.3 Version 0.2.0

Changes from 0.1.0, the version published on 2026-11-30, made while the reference implementation was built (spec issues S01 to S112 of the CRUD repository). Requires Base `^0.3.0`. Metadata and Schema `^0.2.0`.

**Added**

- `VIEW_QUERY_READ_ONLY`: a native View query must not change data.

**Changed**

- `VIEW_COLLECTION`: `listByView` on a name that cannot have Views fails with `NOT_FOUND`.
- `VIEW_COMBO_QUERY`, `VIEW_COMBO_SORT`, `VIEW_COMBO_UNSUPPORTED`: paths the View does not keep fail with `UNSUPPORTED`.
- `VIEW_QUERY`, `VIEW_QUERY_FORMAT`: the type of `query`, and native formats for Views only.
- `VIEW_SORT_FIELDS`: a Server that cannot sort the View's items fails.
- `VIEW_TEMPLATE`, `VIEW_TEMPLATE_ENCODING`, `VIEW_TEMPLATE_OBJECT`: missing values, values without an encoding, and native JSON formats.
