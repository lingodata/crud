---
spec: relationships
section: "1"
title: Relationships
reviewed: 2026-11-30
---

# 1. Relationships

The **Relationships** extension defines how Resources reference other Resources and external resources. It is optional: Servers that do not implement it are not required to follow any rule in this document.

This extension requires the Base Specification `^0.4.0` and the References type set of [ECSON](https://github.com/lingodata/ecson) (ECSON section 4.2), which defines the `$rel` typed value.

:::tip[Example]
```json
{
  "_id": "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90",
  "title": "Hello World",
  "author": { "$rel": { "collection": "users", "id": "0190a5f2-1111-7000-8000-000000000001" } },
  "tags": { "$rel": { "collection": "tags", "ids": ["promo", "delivery"] } },
  "customer": { "$rel": "https://api.example.com/customers/42" },
  "reviewers": { "$rel": "<https://example.com/u/42>; rel=\"author\", <https://example.com/u/7>; rel=\"editor\"" },
  "related": { "$rel": [{ "collection": "products", "id": "p1" }, { "href": "https://example.com/b", "rel": "related" }] }
}
```
:::

## 1.1 Relationship Fields

```yaml rule
code: REL_FIELD
requirement: MUST
text: >
  A relationship is a Field whose value is a reference ([ECSON `$rel`](/ecson/extension-types/#42-references-type-set)).
  Servers MUST store references in the native form of the Data source
  (Base `REPR_NATIVE_STORAGE`), return them as references, and MUST NOT
  convert other values into relationships. When the Data source has no
  native form for a reference, or for some of its forms, the Provider
  MUST store it in a form of its own, made of native values of the Data
  source, that is read back as the same reference and cannot be confused
  with any other stored value. Such a form is not the ECSON serialization
  that Base `REPR_NATIVE_STORAGE` forbids.
```

:::tip[Example]
MongoDB's DBRef (`{ $ref, $id }`) holds a collection reference with one ID. A Provider may store it so, and store the other forms (several IDs, URIs, link objects) as a document with one member of its own, such as `$rel`, whose nested values are native BSON values (a date as a BSON date, not as `{ "$date": "..." }` text). Field names never start with `$` (Base `FIELDS_NO_PREFIXES`), so no Resource value has that shape, and filters compare references in the same form.
:::

:::note
In the plain JSON Representation, a reference travels in its plain JSON form (ECSON section 5.3), such as a plain collection object or a URI string, and a value read as plain JSON is never a reference (Base `REPR_NO_CONVERSION`). Clients that create relationships use ECSON, or a schema with `refCollection` (Schema extension).
:::

```yaml rule
code: REL_WRITE_REFERENCE
requirement: MUST
text: >
  On write operations, Servers MUST store only the reference: the `data`
  member of collection objects (ECSON `REF_COLLECTION_DATA`) MUST be
  ignored.
```

:::note[Rationale]
Recognizing relationships by the shape of a Field would require knowing which Fields are relationships, which is a schema. With the ECSON `$rel` type, a relationship is recognized by its value alone, and denormalized data, when needed, goes in regular Fields (for example `authorName`).
:::

## 1.2 Targets

```yaml rule
code: REL_INTERNAL
requirement: MUST
text: >
  A relationship to Resources in the same Data source MUST use the
  [ECSON collection object](/ecson/extension-types/#42-references-type-set) form, with the Collection Slug in `collection`.
  A write that introduces a collection object (one absent from the
  previous state of the Resource, or from the source of a `clone`,
  compared without `data`) whose `collection` is not a Collection Slug,
  or whose `id` or `ids` are not valid string Resource IDs (Base
  `ID_STRING`), makes the reference invalid, and the Server MUST fail the
  write with the `INVALID_INPUT` error (`INVALID_PATCH` when a patch
  produced the Resource, Base `PATCH_RESULT`).
```

```yaml rule
code: REL_EXTERNAL
requirement: MUST
text: >
  A relationship to anything else, including Resources of another Data
  source in the same API, MUST use the URI, Link header
  ([RFC 8288](https://www.rfc-editor.org/rfc/rfc8288)) or link object
  ([RFC 9264](https://www.rfc-editor.org/rfc/rfc9264)) forms, alone or combined in arrays.
```

```yaml rule
code: REL_EXTERNAL_NO_RESOLVE
requirement: MUST NOT
text: >
  Servers MUST NOT resolve or validate external relationships: they are
  opaque references for Clients to resolve.
```

## 1.3 Cardinality

| Cardinality | Form | Empty |
|---|---|---|
| One | collection object with `id`, a URI, a link object, or a Link header with one link | `{ "$rel": null }` |
| Many | collection object with `ids`, a Link header with several links, or an array | `{ "$rel": { "collection": "tags", "ids": [] } }` or `{ "$rel": [] }` |

```yaml rule
code: REL_CARDINALITY
requirement: MUST
text: >
  Servers MUST preserve the cardinality chosen by the Client: a
  relationship written with a single reference MUST be returned with a
  single reference, and one written with several references (`ids`, an
  array or a Link header with several links) MUST be returned in the same
  form, in the same order.
```

## 1.4 Integrity

```yaml rule
code: REL_VALIDATE
requirement: MAY
text: >
  Servers MAY check that internal relationships refer to existing
  Resources, and fail write operations with the `INVALID_INPUT` error
  (`INVALID_PATCH` when a patch produced the Resource) when they do not.
  The check applies only to the collection objects a write introduces
  (`REL_INTERNAL`), so relationships already stored are not checked again.
  Resources written by the same `create` do not see each other. The Server
  MUST read each referenced Resource with the Client's permissions, as a
  `get` of the Client, and MUST fail the whole operation with the
  `ACCESS_DENIED` error when a read is refused.
```

:::note
This extension does not define what happens to relationships when a referenced Resource is deleted (cascade, nullify or nothing); each Server decides and SHOULD document it.
:::

## 1.5 Expansion

The **Expand Parameter** asks the Server to include the referenced Resources in the Result, inside the relationship values.

```yaml rule
code: REL_EXPAND
requirement: MAY
text: >
  Servers MAY support an Expand Parameter in read operations: a field list
  (Base section 3.3.1) of relationship Fields, whose items MUST NOT carry
  the `-` modifier: an item with one MUST fail the operation with the
  `INVALID_INPUT` error, before anything is read. For each listed Field
  with an internal relationship, the Server MUST include the referenced
  Resources in the `data` member of the collection object, unless a limit
  of the Server stops that level (`REL_EXPAND_NESTED`,
  `REL_EXPAND_LIMIT`). The Server MUST
  read each referenced Resource with the Client's permissions, as a `get`
  of the Client, and MUST fail the whole operation with the `ACCESS_DENIED`
  error when a read is refused, never returning a filled or `null` `data`
  instead.
```

```yaml rule
code: REL_EXPAND_REACH
requirement: MUST
since: 0.2.0
text: >
  A listed item that reaches no reference in a Resource (an absent Field,
  or a value that is not a reference) MUST expand nothing and raise
  nothing in that Resource, which is decided Resource by Resource. Paths
  go through plain objects and arrays of objects to the references inside
  them.
```

:::note[Rationale]
Without a schema, a Field can be a relationship in one Resource and not in another (Base section 2.5), so the Server cannot know in advance which Resources hold one.
:::

```yaml rule
code: REL_EXPAND_PROJECTION
requirement: MUST
since: 0.2.0
text: >
  The Projection Parameter (Base `PARAM_PROJECTION`) MUST apply to the
  outer Resource, after expansion. A reference is one value, kept or
  dropped whole: a Projection path into it, such as `author.name`, drops
  it. Expanded Resources MUST NOT be projected. A listed relationship that
  the Projection leaves out MUST be neither expanded nor reported.
```

```yaml rule
code: REL_EXPAND_MISSING
requirement: MUST
text: >
  When an expanded reference does not exist, its `data` MUST be `null`
  (or a `null` element, for `ids`), and the Server MUST report the
  `REFERENCE_NOT_FOUND` Warning, with the `field` and the `id`.
```

```yaml rule
code: REL_EXPAND_EXTERNAL
requirement: MUST
text: >
  External relationships MUST NOT be expanded; listing them in the Expand
  Parameter MUST be reported as an `EXPAND_IGNORED` Warning, with the
  `field`. In an array that mixes forms (`REL_EXTERNAL`), each item is
  read on its own: collection objects are expanded, the other items are
  left as they are, and the Field is reported once.
```

```yaml rule
code: REL_EXPAND_NESTED
requirement: MAY
text: >
  Servers MAY support nested expansion with field paths through expanded
  Resources (for example `author.company`), and MAY limit its depth. A
  level that would go beyond the depth limit MUST NOT be expanded, and
  MUST be reported with the `EXPAND_DEPTH_LIMITED` Warning, with the
  `field`.
```

```yaml rule
code: REL_EXPAND_LIMIT
requirement: MAY
since: 0.3.0
text: >
  Servers MAY limit the number and the total size of the Resources that
  expansion places in one Result, counting every level, the first one
  included, and every occurrence of a Resource referenced more than once.
  A level, first or nested, that would go beyond a limit MUST NOT be
  expanded: its references keep no `data`, and the Server MUST report
  the `EXPAND_DEPTH_LIMITED` Warning, with the `field`.
```

:::note[Rationale]
The stored references alone do not bound the first level: one Resource can hold thousands of references to the same large Resource, and the Result repeats it in each one.
:::

:::tip[Example]
`list` on `posts` with the Expand Parameter `author` returns:

```json
{
  "_id": "0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90",
  "title": "Hello World",
  "author": { "$rel": {
    "collection": "users",
    "id": "0190a5f2-1111-7000-8000-000000000001",
    "data": { "_id": "0190a5f2-1111-7000-8000-000000000001", "name": "Ana" }
  } }
}
```
The relationship keeps its reference, so the Resource can be written back unchanged: `data` is ignored on writes (`REL_WRITE_REFERENCE`).
:::

:::note[Rationale]
The Base Specification forbids envelopes (Base `REPR_NO_ENVELOPES`), so expanded Resources cannot go in a separate `included` list, as in [JSON:API](https://jsonapi.org/format/#fetching-includes). Placing them in `data`, inside the reference, keeps the relationship explicit and the Resource round-trippable.
:::

## 1.6 Filtering

:::note
Relationships can be filtered with UnQuery, whose operands are read as ECSON: `{ "author": { "$rel": { "collection": "users", "id": "0190a5f2-..." } } }` matches Resources whose `author` is that reference. No additional rule is needed.
:::

## 1.7 Warnings

This extension defines the following Warning codes (Base `WARN_EXTENSION_CODES`):

| Code | Condition | Members |
|---|---|---|
| `REFERENCE_NOT_FOUND` | An expanded reference points to a Resource that does not exist (`REL_EXPAND_MISSING`) | `field`, `id` |
| `EXPAND_IGNORED` | An external relationship was listed in the Expand Parameter (`REL_EXPAND_EXTERNAL`) | `field` |
| `EXPAND_DEPTH_LIMITED` | A level was not expanded because of the depth limit of nested expansion (`REL_EXPAND_NESTED`) or a limit on what expansion places in one Result (`REL_EXPAND_LIMIT`) | `field` |
