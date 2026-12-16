---
spec: schema
section: "3"
title: Changes
---

# 3. Changes

This section is informative. It lists, by rule code, what each version changed from the previous one. Rules added in a version carry `since` with that version.

## 3.1 Version 0.4.0

Changes from 0.3.0. Requires Base `^0.4.0`.

**Added**

- `SCHEMA_RECURSION_BRANCHING`: a Server may refuse a schema whose recursion branches, where the checks double at each level of a Resource.

**Clarified, no change in behavior**

- Note under `SCHEMA_LIST_ALL`: a Server that filters `@schema` in its own process may support fewer UnQuery operators there, and should leave out `regex` when its engine backtracks.

## 3.2 Version 0.3.0

Changes from 0.2.0. The `collation` keyword (section 1.4.1), with UnQuery 0.2.0 (text collations). Requires Base `^0.3.0`.

**Added**

- `SCHEMA_COLLATION`: the `collation` keyword at the root of a schema (the Collection's default) and on a Field; a UnQuery named collation or a native name; absent means `exact`.
- `SCHEMA_COLLATION_RESOLVE`: Field, else Collection, else `exact`; conditions that name none and the Sorting Parameter follow it.
- `SCHEMA_COLLATION_SOURCE`: a Data source that cannot honour the written collation fails the schema write with `UNSUPPORTED`, naming the Field.
- `SCHEMA_COLLATION_DERIVE`: a derived schema states the collations the Data source uses, when not `exact`.

**Changed**

- `SCHEMA_VOCABULARY`: `collation` belongs to the vocabulary.

## 3.3 Version 0.2.0

Changes from 0.1.0, the version published on 2026-11-30, made while the reference implementation was built (spec issues S01 to S112 of the CRUD repository). Requires Base `^0.3.0`. Metadata `^0.2.0`.

**Added**

- `SCHEMA_JSON_TREE`: `schema` is a JSON tree, with keys that start with `$`.
- `SCHEMA_DERIVE_COLLECTION`: the Derive Parameter on another Collection fails.

**Changed**

- `SCHEMA_COLLECTION_CREATE`, `SCHEMA_COLLECTION_MISSING`: writes for a missing Collection fail with `NOT_FOUND`.
- `SCHEMA_ESTYPE_VALIDATE`, `SCHEMA_LENIENT`, `SCHEMA_VIOLATION_DETAILS`: values validated in their ECSON form, one Warning per output unit.
- `SCHEMA_ID_FIELD`, `SCHEMA_RESOURCE_FIELDS`: where `_id` is found, and a written `schema` must be an object.
- `SCHEMA_LIST_ALL`, `SCHEMA_NULL`: listing every stored schema, and writes on the `null` schema.
- `SCHEMA_SOURCE_APPLY`: a Server that cannot change both atomically fails with `UNSUPPORTED`.

**Clarified, no change in behavior**

- `SCHEMA_REF_COLLECTION`.
