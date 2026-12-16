---
spec: base
section: "6"
title: Changes
---

# 6. Changes

This section is informative. It lists, by rule code, what each version changed from the previous one. Rules added in a version carry `since` with that version.

## 6.1 Version 0.4.0

Changes from 0.3.1. Limits a Server sets on what one request can make it do (security review of 2026-12-15).

**Added**

- `PATCH_SIZE_LIMIT`: a Server may limit the size of the Resource a patch produces, counted after each JSON Patch operation; a patch that passes it fails with `INVALID_PATCH`.
- `WRITE_QUERY_LIMIT`: a Server may limit the number of Resources a ByQuery operation writes; a Search Query that matches more fails with `UNSUPPORTED` before anything is written.

## 6.2 Version 0.3.1

Changes from 0.3.0. No rule changed.

**Clarified, no change in behavior**

- Notes under `SEARCH_QUERY_UNQUERY` and `SORTING_SAME_TYPE`: a Field's text compares and sorts under the collation the Schema extension declares (Schema 0.3.0, `SCHEMA_COLLATION_RESOLVE`); without one, as before, `exact` (code points).

## 6.3 Version 0.3.0

Changes from 0.2.0, the version published on 2026-11-30, made while the reference implementation was built (spec issues S01 to S112 of the CRUD repository).

**Added**

- `ID_STRING`, `ID_INVALID`: a simple Resource ID is a non-empty string without control characters; an invalid one fails with `INVALID_INPUT`.
- `ID_COMP_KEY`, `ID_COMP_KEY_TEXT`, `ID_COMP_KEY_FIELDS`: composite keys are ordered lists of top-level field paths; the Collection's key alone decides how a Resource ID in text is read.
- `FIELDS_MISSING_AS_NULL`: on a Data source with a fixed set of Fields, a Field without a value may be read as `null`.
- `FIELDS_RESERVED_UNSUPPORTED`: a reserved Field of an extension the Server does not implement is not stored with another meaning.
- `REPR_DEPTH_LIMIT`: a Server may limit the nesting depth of Resources.
- `SORTING_TYPES`, `SORTING_SAME_TYPE`, `SORTING_ARRAY_PATH`: the order across types, within a type (as UnQuery orders), and through arrays.
- `PAGINATION_VALUES`: valid values of the Pagination Parameters.
- `PATCH_NO_ID`, `PATCH_RESULT`, `PATCH_QUERY_ALL`: a patch keeps the Resource ID, must produce a valid Resource, and a by-query patch that fails on one Resource writes nothing.
- `WARN_MEMBER_NAMES`: names of Warning members.
- `WRITE_STRICT_LATE_WARNINGS`: under the strict preference, a write undone when a Warning appears only after writing.

**Removed**

- `WRITE_ATOMICITY_DECLARE`: Clients that need all-or-nothing writes use the strict preference (`WRITE_ATOMIC_STRICT`).
- `PARAM_CUSTOM_DECLARE`: documenting Custom Parameters belongs to the API, outside the protocol; unknown ones stay `PARAM_IGNORED`.

**Requirement changed**

- `ID_SLUG`: MUST to SHOULD; simple Resource IDs follow `ID_STRING`.

**Changed**

- `ID_KEY`, `ID_COMP_KEY_URLENCODED`: the composite key exception and the text form of composite Resource IDs.
- `COLLECTION_CREATE_IMPLICIT`: implicit creation keys Resources by `_id`; otherwise `create` on a missing Collection fails with `NOT_FOUND`.
- `FIELD_LIST_NO_INDEX`: indexes are allowed in the Sorting Parameter only.
- `META_CRUD_RANGE_MATCH`: an invalid range fails with `INVALID_INPUT`.
- `META_UPSERTED`: may be sent as false on a replace.
- `PAGINATION_LIMIT_MAX`: the cap also bounds the default `limit`.
- `REPR_DOWNGRADE`, `REPR_NATIVE_STORAGE`: where native types and the plain JSON form are stored, and Data source limits fail with `UNSUPPORTED`.
- `RES_CLONE`, `SUB_CLONE`: the Resource ID of a copy, set by the Client or generated.
- `RES_EMPTY`: deletes ignore the Projection Parameter.
- `RES_NO_IDS`: only valid Resource IDs; invalid ones fail with `INVALID_INPUT`.
- `SORTING_NULLS`: `undefined` sorts with `null`.
- `SUB_JSON_PATCH`: `test` compares with UnQuery equality, without coercion.
- `SUB_NO_ID`: the Warning is reported once.
- `WRITE_ATOMIC_STRICT`: when a write is on several Resources, and the `WRITE_FAILED` exception.

**Clarified, no change in behavior**

- `FIELD_LIST_TEXT`, `ID_UUID_BASE64URL`.
