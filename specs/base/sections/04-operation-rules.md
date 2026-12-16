---
spec: base
section: "4"
title: Operation rules
reviewed: 2026-11-30
---

# 4. Operation rules

## 4.1 Get

### 4.1.1 Operation `get`

```yaml rule
code: SUB_ID
requirement: MUST
text: >
  Client MUST send a single Resource ID in the Subject.
```

```yaml rule
code: RES_RESOURCES_FOUND
requirement: MUST
text: >
  Server MUST return the Resources matched by the Subject.
```

```yaml rule
code: RES_MATCHING_REQUIRED
requirement: MUST
text: >
  If no Resource matches the Resource ID, the Server MUST fail the
  operation with the `NOT_FOUND` error.
```

```yaml rule
code: PARAM_PROJECTION
requirement: MAY
text: >
  Client MAY send a [Projection Parameter](03-general-rules.md#332-projection-parameter).
```

## 4.2 List

### 4.2.1 Operation `list`

```yaml rule
code: SUB_SEARCH_QUERY
requirement: MUST
text: >
  If the Client specifies a Subject, it MUST be a Search Query as defined in [Section 3.2.1 Definition and representation](03-general-rules.md#321-definition-and-representation). CRUD Participants MUST negotiate the Search Query format as specified in [3.4.1 Content negotiation](03-general-rules.md#341-content-negotiation).
```

```yaml rule
code: SUB_EMPTY
requirement: MAY
text: >
  The Client MAY omit the Subject. In this case, every Resource of the
  Collection matches, subject to pagination.
```

```yaml rule-ref
code: RES_RESOURCES_FOUND
```

```yaml rule
code: RES_NO_RESULTS
requirement: MUST
text: >
  If no Resource matches the Search Query, the Server MUST NOT fail the
  operation: read operations return an empty list and write operations
  modify nothing, with a Modified Count of 0.
```

```yaml rule
code: PARAM_PAGINATION
requirement: MAY
text: >
  Client MAY send a [Pagination Parameter](#424-pagination-parameters).
```

```yaml rule
code: PARAM_CUSTOM
requirement: MAY
text: >
  Client MAY send a [Custom Parameter](#425-custom-parameters).
```

```yaml rule-ref
code: PARAM_PROJECTION
```

```yaml rule
code: PARAM_SORTING
requirement: MAY
text: >
  Client MAY send a [Sorting Parameter](#423-sorting-parameter).
```

### 4.2.3 Sorting Parameter

A "**Sorting Parameter**" determines the order of the Results of `list` operations.

```yaml rule
code: SORTING_FIELD_LIST
requirement: MUST
text: >
  A Sorting Parameter MUST be a field list (section 3.3.1), where the `-`
  modifier means descending order and Fields without it are sorted in
  ascending order. The Server MUST sort by each Field in the order of the
  list.
```

```yaml rule
code: SORTING_NULLS
requirement: MUST
text: >
  `null`, `undefined` (UnQuery `NULL_UNDEFINED`) and missing Fields MUST
  be sorted as lower than any other value, so they come first in
  ascending order and last in descending order.
```

```yaml rule
code: SORTING_TYPES
requirement: MUST
since: 0.3.0
text: >
  When the sorted Field has values of different types, the Server MUST
  order the types in this ascending order: `null`, `undefined` and
  missing Fields (`SORTING_NULLS`); numbers (JSON numbers and the ECSON
  `$number`, `$bigint` and `$numberDecimal` types, compared by their exact
  numeric value, where equal values are equal for sorting); strings;
  objects; arrays; `$bytes`; `$oid`; booleans; `$date`; `$instant`;
  `$zoneddatetime`; `$plaindatetime`; `$plaindate`; `$plaintime`;
  `$plainyearmonth`; `$duration`; and then any other ECSON type, such as
  the BSON `$binary`, ordered by tag.
```

```yaml rule
code: SORTING_SAME_TYPE
requirement: MUST
since: 0.3.0
text: >
  Values of the same type MUST be ordered as
  [UnQuery](https://github.com/lingodata/unquery) orders them for range
  operators (UnQuery section 1.3.1: `ORDER_TYPES`, `ORDER_TEMPORAL`,
  `ORDER_STRINGS`, `EQUALITY_DECIMAL`), with `false` before `true`. Values
  that UnQuery does not order (UnQuery `ORDER_UNORDERABLE`, such as `NaN`
  or an invalid `$date`) MUST come first within their type. Arrays MUST be
  compared element by element with these rules, an array that is a prefix
  of another coming first. Objects, values of the types after `$duration`
  and values that UnQuery does not order MUST be compared among themselves
  by their ECSON canonical serialization (ECSON `CANONICAL_JCS`), by
  Unicode code point.
```

:::tip[Example]
Objects are compared as text: `{"a":1,"b":0}` comes before `{"a":1}` (`,` is before `}`), `{"n":10}` before `{"n":2}`, and `{}` after every object with members.
:::

:::note[Text collation]
The code point order of strings is the order of UnQuery's `exact` collation (UnQuery `ORDER_STRINGS`). When the Schema extension declares another collation for a Field (Schema `SCHEMA_COLLATION_RESOLVE`), the strings of that Field are ordered as that collation defines, as range filters on it compare: under `case-insensitive`, `ana`, `Ana` and `ANA` are equal for sorting and `Zé` comes after them (under `exact`, `Z` comes before `a`). Without the extension, or without a declared collation, nothing changes.
:::

:::note[Rationale]
A total order makes the same `list` return the same Resources in the same order on every Server, whatever the Data source. Within a type, it is the order of UnQuery, so that sorting agrees with range filters. Between types, it follows the BSON comparison order of MongoDB where the types exist there (null, numbers, strings, objects, arrays, binary data, ObjectId, booleans, dates), so that schemaless Data sources that keep several types in one Field can sort natively; MongoDB orders arrays by their lowest or highest element instead, and picks one element of each array for a path that crosses arrays, so its Providers sort arrays as specified here and `SORTING_ARRAY_PATH`. Data sources with typed columns never have values of different types in one Field. Numbers are compared across their types by value, as MongoDB and SQL numeric columns do, although UnQuery filters never match a value of one numeric type with an operand of another (UnQuery `NO_COERCION`).
:::

```yaml rule
code: SORTING_ARRAY_PATH
requirement: MUST
since: 0.3.0
text: >
  A field path of the Sorting Parameter with an index (UnQuery
  `PATH_INDEX`, for example `items[0].price`) MUST sort by the value of
  the element it selects. A field path that crosses an array without an
  index, where a segment before the last one resolves to an array (UnQuery
  `PATH_ARRAYS`, for example `items.price` when `items` is an array), MUST
  give a missing value, which sorts as in `SORTING_NULLS`; the Server MUST
  NOT choose an element, such as the lowest or the highest. When a
  Resource matched by the operation, in the returned page or not, has such
  a path, the Server MUST report the `SORT_ARRAY_PATH` Warning with the
  path in `field`, once per operation for each path.
```

:::tip[Example]
With `{ "_id": "a", "items": [{ "price": 5 }, { "price": 9 }] }` and `{ "_id": "b", "items": { "price": 7 } }`, sorting by `items[0].price` puts `b` (no element 0, so missing) before `a` (5); sorting by `items.price` gives `a` a missing value and puts it first, and reports `SORT_ARRAY_PATH` with `field` `items.price`.
:::

```yaml rule
code: SORTING_DEFAULT
requirement: SHOULD
text: >
  Without a Sorting Parameter, the Server SHOULD sort by Resource ID, and
  it SHOULD add the Resource ID as the last sorting key, so that pages are
  stable.
```

:::note
With UUIDv7 Resource IDs in `uuid-hex` format (`ID_UUID`), sorting by Resource ID is equivalent to sorting by creation time. Providers for SQL Data sources implement `SORTING_NULLS` with `NULLS FIRST` (ascending) and `NULLS LAST` (descending).
:::

### 4.2.4 Pagination Parameters

"**Pagination Parameters**" split the Results of `list` operations into pages. There are three ways to paginate, all with a `limit`, the maximum number of Resources per page.

| Way | Parameters | Best for |
|---|---|---|
| Page | `page` (starting at 1) and `limit` | screens and charts that jump to a page |
| Offset | `offset` (number of Resources to skip, starting at 0, also called skip) and `limit` | clients that compute positions |
| Cursor | `cursor` (an opaque token returned by the previous page) and `limit` | large Collections, where skipping many Resources is slow |

```yaml rule
code: PAGINATION_PAGE
requirement: SHOULD
text: >
  A Server that paginates SHOULD support the `page` and `limit`
  Parameters.
```

```yaml rule
code: PAGINATION_OFFSET
requirement: MAY
text: >
  A Server MAY support the `offset` and `limit` Parameters.
```

```yaml rule
code: PAGINATION_CURSOR
requirement: MAY
text: >
  A Server MAY support cursor pagination. When it does, the Result
  metadata MUST include the cursor of the next page, or indicate that
  there is no next page, and the cursor MUST be opaque to the Client.
```

```yaml rule
code: PAGINATION_VALUES
requirement: MUST
since: 0.3.0
text: >
  `page` MUST be an integer from 1, `offset` an integer from 0, `limit` an
  integer from 1, and `cursor` a non-empty cursor returned by the Server.
  `page` needs a `limit`, sent by the Client or applied by the Server
  (`PAGINATION_LIMIT_MAX`). The Server MUST fail with the `INVALID_INPUT`
  error otherwise.
```

```yaml rule
code: PAGINATION_EXCLUSIVE
requirement: MUST
text: >
  `page`, `offset` and `cursor` MUST NOT be combined in the same
  operation; the Server MUST fail if they are.
```

```yaml rule
code: PAGINATION_LIMIT_MAX
requirement: MAY
text: >
  A Server MAY cap `limit` and MAY apply a default `limit` when the Client
  sends none. The cap also bounds the default `limit`, and applies when
  the Client sends none. When it reduces the `limit` sent by the Client, it
  MUST report the `LIMIT_REDUCED` Warning; a cap applied to a `limit` the
  Client did not send reports no Warning.
```

:::note
The total number of matching Resources is reported by `META_MATCHED_COUNT`.
:::

### 4.2.5 Custom Parameters

Custom Parameters are defined in section 3.3.3.

## 4.3 Create

### 4.3.1 Operation `create`

```yaml rule
code: SUB_RESOURCES_CREATE
requirement: MUST
text: >
  Client MUST send either a single Resource or a list of multiple Resources.
```

```yaml rule
code: SUB_WITH_IDS
requirement: MAY
text: >
  The Client MAY send Resources with Resource IDs, in a type the Server
  accepts for the Collection.
```

```yaml rule
code: RES_RESOURCES_WRITTEN
requirement: MUST
text: >
  Server MUST return the Resource(s) that were the subject of the operation (created, modified, or replaced).
```

```yaml rule
code: RES_WITH_IDS
requirement: MUST
text: >
  Resource IDs MUST be returned with their Resources
```

```yaml rule
code: RES_NO_IDS
requirement: MUST
text: >
  If the Server cannot create Resources with the valid Resource IDs
  (`ID_STRING`) sent by the Client, such as IDs of a kind the Collection
  does not generate, the operation MUST fail with the `NEGOTIATION` error.
  An invalid Resource ID fails with the `INVALID_INPUT` error instead
  (`ID_INVALID`).
```

```yaml rule
code: RES_CONFLICT
requirement: MUST
text: >
  If a Resource ID sent by the Client already exists in the Collection,
  the Server MUST fail the operation with the `CONFLICT` error.
```

```yaml rule
code: RES_DETERMINISTIC_WRITES
requirement: SHOULD
text: >
  When the Subject has several Resources, the Server SHOULD return the
  Result in the same order as the Subject. If it cannot, it MUST report the
  `ORDER_NOT_PRESERVED` Warning.
```

```yaml rule
code: PARAM_PROJECTION_WRITE
requirement: MAY
text: >
  Client MAY send a Projection Parameter in order to reduce redundancy of Resources returned in the Result.
```

### 4.3.2 Operation `clone`

`clone` is a shorthand for creating a copy of an existing Resource with a new Resource ID.

```yaml rule
code: SUB_CLONE
requirement: MUST
text: >
  The Client MUST send the Resource ID of the source Resource. The Client
  MAY also send a patch (as in `SUB_JSON_PATCH` and `SUB_MERGE_PATCH`) to
  apply to the copy, and MAY send the Resource ID of the copy, by setting
  it in the patch or as the Protocol defines. Setting the Resource ID in
  the patch is an exception to `PATCH_NO_ID`. When the Client sends it
  both ways with different values, the Server MUST fail with the
  `INVALID_INPUT` error.
```

```yaml rule
code: RES_CLONE
requirement: MUST
text: >
  The Server MUST create a new Resource in the same Collection with the
  Fields of the source Resource, apply the patch if one was sent, and
  assign it the Resource ID sent by the Client or, without one, a new
  Resource ID, generated as in `create`. Reserved
  Fields defined by extensions follow the rules of each extension. A
  patch sets the Resource ID of the copy only when its result has a
  Resource ID different from the source's. A composite key cannot be
  generated: a copy that keeps the key of the source fails with the
  `CONFLICT` error (`RES_CONFLICT`).
```

```yaml rule-ref
code: PATCH_SIZE_LIMIT
```

```yaml rule-ref
code: RES_MATCHING_REQUIRED
```

```yaml rule-ref
code: RES_RESOURCES_WRITTEN
```

```yaml rule-ref
code: RES_CONFLICT
```

```yaml rule-ref
code: PARAM_PROJECTION_WRITE
```

:::note
Without `clone`, a Client would need a `get` followed by a `create`, which is two round trips and can copy a stale version. The Metadata extension records the source Resource as the ancestor of the copy.
:::

## 4.4 Patch

### 4.4.1 Operation `patchById`

```yaml rule-ref
code: SUB_ID
```

```yaml rule
code: SUB_JSON_PATCH
requirement: MUST
text: >
  The Client MUST send the patch as a JSON Patch
  ([RFC 6902](https://www.rfc-editor.org/rfc/rfc6902)) document. If the
  patch is malformed or cannot be applied, the Server MUST fail the
  operation with the `INVALID_PATCH` error. The `test` operation MUST
  compare values with the equality of
  [UnQuery](https://github.com/lingodata/unquery) (`EQUALITY_VALUES`,
  `NO_COERCION`), so values of different types, such as `1` and the
  `$bigint` `1`, are not equal.
```

```yaml rule
code: SUB_MERGE_PATCH
requirement: MAY
text: >
  The Server MAY also accept the patch as a JSON Merge Patch
  ([RFC 7396](https://www.rfc-editor.org/rfc/rfc7396)) document,
  negotiated with the `application/merge-patch+json` media type.
```

:::note
A JSON Merge Patch is a partial Resource with the new values, for example `{ "name": "Ana", "nickname": null }`. In a Merge Patch, `null` removes the Field, so a Field cannot be set to `null`; a JSON Patch with a `replace` operation can. On a Data source that reads a Field without a value as `null` (`FIELDS_MISSING_AS_NULL`), the removed Field reads back as `null`.
:::

```yaml rule
code: PATCH_NO_ID
requirement: MUST
since: 0.3.0
text: >
  A patch MUST NOT change the Resource ID of the patched Resource (`_id`,
  or any Field of a composite key, section 3.1.3). The Server MUST fail
  with the `INVALID_PATCH` error for a patch that does, except in `clone`
  (`SUB_CLONE`). The check compares the Resource before and after the
  patch: a patch that removes the Resource ID and adds the same value back
  does not change it.
```

```yaml rule
code: PATCH_RESULT
requirement: MUST
since: 0.3.0
text: >
  The result of a patch, in either format, MUST be a valid Resource: an
  object (section 2.5) whose Field names follow `FIELDS_NAMES` and
  `FIELDS_NO_PREFIXES`. Otherwise the patch cannot be applied, and the
  Server MUST fail with the `INVALID_PATCH` error.
```

```yaml rule
code: PATCH_SIZE_LIMIT
requirement: MAY
since: 0.4.0
text: >
  Servers MAY limit the size of the Resource a patch produces, in either
  format, counted after each operation of a JSON Patch, since a few
  `copy` operations can double the Resource each time. A patch that would
  pass the limit cannot be applied, and the Server MUST fail with the
  `INVALID_PATCH` error before writing anything.
```

```yaml rule-ref
code: RES_RESOURCES_WRITTEN
```

```yaml rule-ref
code: RES_MATCHING_REQUIRED
```

```yaml rule-ref
code: PARAM_PROJECTION_WRITE
```


### 4.4.2 Operation `patchByQuery`

```yaml rule
code: SUB_SEARCH_QUERY_WRITE
requirement: MUST
text: >
  Client MUST send a Search Query as defined in [Section 3.2.1 Definition and representation](03-general-rules.md#321-definition-and-representation) in the Subject. CRUD Participants MUST negotiate the Search Query format as specified in [3.4.1 Content negotiation](03-general-rules.md#341-content-negotiation).
```

```yaml rule-ref
code: WRITE_QUERY_LIMIT
```

```yaml rule-ref
code: SUB_JSON_PATCH
```

```yaml rule-ref
code: SUB_MERGE_PATCH
```

```yaml rule-ref
code: PATCH_NO_ID
```

```yaml rule-ref
code: PATCH_RESULT
```

```yaml rule-ref
code: PATCH_SIZE_LIMIT
```

```yaml rule
code: PATCH_QUERY_ALL
requirement: MUST
since: 0.3.0
text: >
  When the patch cannot be applied to one of the matched Resources, the
  Server MUST fail the operation with the `INVALID_PATCH` error before
  writing anything, and MUST NOT report it as a `WRITE_FAILED` Warning
  (`WRITE_PARTIAL`).
```

```yaml rule-ref
code: RES_RESOURCES_WRITTEN
```

```yaml rule-ref
code: RES_NO_RESULTS
```

```yaml rule-ref
code: PARAM_PROJECTION_WRITE
```

```yaml rule
code: PARAM_EXPECT_MATCH
requirement: MAY
text: >
  The Client MAY send an "Expect Match" Parameter with the number of
  Resources the Search Query is expected to match. The Server MUST check
  it before writing anything and, if the matched count differs, MUST fail
  the operation with the `EXPECT_MISMATCH` error without modifying any
  Resource.
```

## 4.5 Replace

### 4.5.1 Operation `replaceById`

```yaml rule
code: SUB_ID_REPLACE
requirement: MUST
text: >
  The Subject MUST contain the Resource ID of the Resource to replace,
  inside the replacement Resource or separately. If both are present and
  differ, the Server MUST fail the operation with the `INVALID_INPUT`
  error.
```

```yaml rule
code: SUB_RESOURCE_REPLACE
requirement: MUST
text: >
  Client MUST send a new Resource to replace the original Resource(s) matched
```

```yaml rule-ref
code: RES_RESOURCES_WRITTEN
```

```yaml rule
code: RES_UPSERT_PREVENTED
requirement: MUST
text: >
  If no Resource has the Resource ID and the Client denied upserts
  (`PARAM_DENY_UPSERT`), the Server MUST fail the operation with the
  `UPSERT_DENIED` error.
```

```yaml rule-ref
code: PARAM_PROJECTION_WRITE
```

```yaml rule
code: PARAM_DENY_UPSERT
requirement: MAY
text: >
  Client MAY send a “Deny Upsert” Parameter to explicitly indicate that the Server MUST NOT create a new Resource if the Resource ID is not found in the Collection.
```

```yaml rule
code: META_UPSERTED
requirement: MUST
text: >
  If the Resource ID is not found during the operation and the Server creates the Resource, the Server MUST send an “Upserted” Metadata indicating the Resource was created instead of replaced. It MAY also send it, as false, when it replaces an existing Resource.
```

```yaml rule-ref
code: RES_NO_IDS
```

### 4.5.2 Operation `replaceByQuery`

```yaml rule-ref
code: SUB_SEARCH_QUERY_WRITE
```

```yaml rule-ref
code: WRITE_QUERY_LIMIT
```

```yaml rule-ref
code: SUB_RESOURCE_REPLACE
```

```yaml rule
code: REPLACE_QUERY_EACH
requirement: MUST
text: >
  The Server MUST replace each Resource matched by the Search Query with
  the replacement Resource, keeping the Resource ID of each one, and MUST
  NOT create Resources (no upsert).
```

```yaml rule
code: SUB_NO_ID
requirement: SHOULD
text: >
  The replacement Resource SHOULD NOT include a Resource ID. If it does,
  the Server MUST ignore it, keep the Resource ID of each matched Resource,
  and report the `ID_IGNORED` Warning once, whether or not the Search
  Query matched any Resource.
```

```yaml rule-ref
code: RES_RESOURCES_WRITTEN
```

```yaml rule-ref
code: RES_NO_RESULTS
```

```yaml rule-ref
code: PARAM_PROJECTION_WRITE
```

```yaml rule-ref
code: PARAM_EXPECT_MATCH
```

:::tip
To replace exactly one Resource found by a Search Query, send an "Expect Match" Parameter of `1`: the Server fails with `EXPECT_MISMATCH`, without writing, if the Search Query matches any other number of Resources.
:::

## 4.6 Delete

### 4.6.1 Operation `deleteById`

```yaml rule-ref
code: SUB_ID
```

```yaml rule
code: RES_EMPTY
requirement: MUST
text: >
  Delete operations MUST behave as if the Client declared the `minimal`
  return preference when it declares none: the Server returns no Resources.
  When the Client declares `representation`, the Server MUST return the
  deleted Resources, whole: deletes take no Projection Parameter, and one
  sent is ignored with the `PARAM_IGNORED` Warning.
```

```yaml rule-ref
code: RES_MATCHING_REQUIRED
```

### 4.6.2 Operation `deleteByQuery`

```yaml rule-ref
code: SUB_SEARCH_QUERY_WRITE
```

```yaml rule-ref
code: WRITE_QUERY_LIMIT
```

```yaml rule-ref
code: RES_EMPTY
```

```yaml rule-ref
code: RES_NO_RESULTS
```

```yaml rule-ref
code: PARAM_EXPECT_MATCH
```

## 4.7 Writes on several Resources

A write operation may affect several Resources: `create` with a list, and the `ByQuery` operations. This section defines what happens when some of them fail.

```yaml rule
code: WRITE_MODIFIED_COUNT
requirement: MUST
text: >
  A write operation on several Resources MUST always report the Modified
  Count (`META_MODIFIED_COUNT`), whether it succeeds or fails.
```

```yaml rule
code: WRITE_ATOMIC_STRICT
requirement: MUST
text: >
  When the Client declared the strict preference (`META_WARN_PREFERENCE`),
  a write operation on several Resources MUST be atomic: either every
  Resource is written or none is. A Server that cannot guarantee atomicity
  for the Collection MUST fail with the `UNSUPPORTED` error before writing
  anything. Whether a write is on several Resources is known before
  writing: a `create` with more than one Resource, or a ByQuery operation
  whose Search Query matched more than one. This rule does not apply when the strict preference lists
  `WRITE_FAILED` among the Warning codes that remain Warnings
  (`META_WARN_PREFERENCE_EXCEPT`): the Client then accepts partial writes,
  which follow `WRITE_PARTIAL` when the Data source has no transactions.
```

```yaml rule
code: WRITE_STRICT_LATE_WARNINGS
requirement: MUST
since: 0.3.0
text: >
  When the Client declared the strict preference and the Server can know
  whether a write produces a Warning (such as `TYPE_DOWNGRADED`) only after
  writing, the Server MUST undo the write when the Warning is produced, or,
  if it cannot undo it, MUST fail with the `UNSUPPORTED` error before
  writing anything. This applies to writes on one or several Resources,
  and not to Warnings whose code the strict preference lists
  (`META_WARN_PREFERENCE_EXCEPT`), which do not make the operation fail. A
  Server that cannot tell the code of a late Warning before writing
  applies this rule to every late Warning.
```

```yaml rule
code: WRITE_ATOMIC_TRANSACTIONAL
requirement: MUST
text: >
  When the Data source supports transactions, a write operation on several
  Resources MUST be atomic: if any Resource cannot be written, the
  operation MUST fail and no Resource is written.
```

```yaml rule
code: WRITE_PARTIAL
requirement: MAY
text: >
  Otherwise, a write operation on several Resources MAY be partial: the
  Server writes the Resources it can, returns them in the Result, and
  reports each Resource it could not write as a `WRITE_FAILED` Warning,
  with the error code and, when known, the Resource ID.
```

```yaml rule
code: WRITE_QUERY_LIMIT
requirement: MAY
since: 0.4.0
text: >
  Servers MAY limit the number of Resources a ByQuery operation writes,
  since the matched set is known before writing anything. When the Search
  Query matches more Resources than the limit, the Server MUST fail with
  the `UNSUPPORTED` error before writing anything, and MUST NOT report it
  as a `WRITE_FAILED` Warning (`WRITE_PARTIAL`).
```

| Data source | Strict preference | Behavior |
|---|---|---|
| Transactional (PostgreSQL) | any | atomic: any failure fails the operation, nothing is written |
| Not transactional (Notion, Airtable) | strict | `UNSUPPORTED`, nothing is written |
| Not transactional (Notion, Airtable) | not strict | partial: written Resources in the Result, failures as Warnings |

:::note[Rationale]
Partial failures follow the same model as other Warnings: Clients that need all-or-nothing behavior declare the strict preference, which turns any Warning into an error, and therefore requires a transaction.
:::
