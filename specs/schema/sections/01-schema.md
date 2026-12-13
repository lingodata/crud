---
spec: schema
section: "1"
title: Schemas
reviewed: 2026-11-30
---

# 1. Schemas

The **Schema** extension lets Clients register, read and change the schema of each Collection, and lets them discover which Collections an API exposes. It is optional: Servers that do not implement it are not required to follow any rule in this document.

This extension requires the Base Specification `^0.3.0` and the Metadata extension `^0.2.0`. Schemas are written in [JSON Schema 2020-12](https://json-schema.org/draft/2020-12/json-schema-core).

Schemas are managed as a "CRUD inside the CRUD": each schema is a Resource of a reserved Collection, and the operations of the Base Specification read and write it.

:::note[Rationale]
The Base Specification does not depend on schemas: a Collection does not imply a schema (Base section 2.5), and no rule of the Base Specification, of the other extensions or of the Protocols requires one. This extension adds schemas for the Servers and Clients that want them, without changing how the other specifications work.
:::

## 1.1 The `@schema` Collection

```yaml rule
code: SCHEMA_COLLECTION
requirement: MUST
text: >
  The Server MUST expose schemas as Resources of a reserved Collection
  named `@schema`, with one Resource per Collection of the API, whose
  Resource ID is the Slug of the described Collection. Every operation of
  the Base Specification that the Server supports MUST apply to `@schema`,
  as specified in this document.
```

:::note
Slugs never contain `@` (Base `COLLECTION_SLUG`), so `@schema` cannot be the name of another Collection.
:::

```yaml rule
code: SCHEMA_LIST_ALL
requirement: MUST
text: >
  `list` on `@schema` MUST return a schema Resource for every Collection
  of the API, including the Collections without a registered schema
  (`SCHEMA_NULL`), and for every stored schema, even when its Collection
  no longer exists. Names that are not Slugs, such as `@schema`, are not
  Collections of the API and MUST NOT be listed.
```

```yaml rule
code: SCHEMA_LIST_CACHE
requirement: MAY
text: >
  The Server MAY cache the enumeration of the Collections of the Data
  source.
```

:::tip
To discover the Collections of an API, a Client lists `@schema` with a projection of `_id` only (Base `PROJECTION_FIELD_LIST`).
:::

## 1.2 Schema Resources

:::tip[Example]
```json
{
  "_id": "customers",
  "validation": "strict",
  "schema": {
    "type": "object",
    "properties": {
      "name": { "type": "string", "dbType": "varchar(120)" },
      "birthday": { "type": "string", "format": "date", "estype": "plaindate" },
      "company": { "type": "object", "estype": "rel", "refCollection": "companies" }
    },
    "required": ["name"]
  },
  "_meta": { "version": 3 }
}
```
:::

```yaml rule
code: SCHEMA_RESOURCE_FIELDS
requirement: MUST
text: >
  A schema Resource MUST have the Fields `_id`, with the Slug of the
  described Collection; `validation`, with `strict` or `lenient`
  (section 1.6); and `schema`, with a JSON Schema, an object, that
  describes each Resource of the Collection. A written `schema` MUST be an
  object, and the Server MUST fail with the `INVALID_INPUT` error when it
  is not. `null` is only how `SCHEMA_NULL` shows a Collection without a
  schema, never a written value.
```

```yaml rule
code: SCHEMA_JSON_TREE
requirement: MUST
since: 0.2.0
text: >
  The value of `schema` is a JSON tree: Base `FIELDS_NO_PREFIXES` does not
  apply inside it, so it may have keys that start with `$`, such as
  `$schema`, `$id`, `$ref` and `$defs`. In an ECSON body, an unknown
  ECSON tag, a single-member object such as `{ "$ref": "#/x" }`, MUST be
  read as that object. Plain objects keep their keys, and ECSON responses
  MUST escape keys as ECSON requires. A `schema` sent as plain JSON or as
  ECSON MUST be stored and returned as sent.
```

```yaml rule
code: SCHEMA_VALIDATION_DEFAULT
requirement: MUST
text: >
  When the Client does not send `validation`, the Server MUST store
  `lenient`, unless it forces strict validation (`SCHEMA_FORCED_STRICT`).
```

```yaml rule
code: SCHEMA_NULL
requirement: MUST
text: >
  A Collection without a registered schema MUST be represented by a schema
  Resource with `_id` and `schema: null`, without `validation` and
  `_meta`. The Server MUST NOT store anything for it. This Resource
  behaves as an existing Resource: reads return it, and `create` and
  `clone` onto it are not conflicts (Base `RES_CONFLICT`). `replaceById`
  and `patchById` on it write the first version of the schema, reported
  as not upserted (Base `META_UPSERTED`), with `_meta.version` 1 and, with
  Metadata, the `created` event (Metadata `META_EVENT_CREATED`).
  `deleteById` on it succeeds, stores nothing and counts one removal, and
  the Collection is still represented by this Resource afterwards.
```

```yaml rule
code: SCHEMA_VERSION
requirement: MUST
text: >
  The version of a schema is the `_meta.version` of its Resource
  (Metadata `META_DOC_VERSION`). The Server MUST increment it on every
  change of `schema` or `validation`.
```

:::note
Migrations of existing Resources between schema versions are out of the scope of this version.
:::

## 1.3 Writing schemas

```yaml rule
code: SCHEMA_CREATE_ID
requirement: MUST
text: >
  `create` on `@schema` MUST receive the `_id` of each schema Resource.
  The Server MUST NOT generate it, and MUST fail with the `INVALID_INPUT`
  error when it is missing.
```

```yaml rule
code: SCHEMA_CREATE_NULL
requirement: MUST
text: >
  `create` on `@schema` MUST be accepted for a Collection represented by
  `SCHEMA_NULL`, and MUST fail with the `CONFLICT` error only when the
  Collection already has a registered schema.
```

```yaml rule
code: SCHEMA_CLONE_ID
requirement: MUST
text: >
  `clone` on `@schema` MUST receive the `_id` of the copy, the Slug of the
  target Collection. The Server MUST fail with the `INVALID_INPUT` error
  when it is missing.
```

```yaml rule
code: SCHEMA_COLLECTION_MISSING
requirement: MUST
text: >
  `create`, `clone` and `replace` on `@schema` for a Collection that does
  not exist MUST fail with the `NOT_FOUND` error, with target
  `collection`, unless the Server creates the Collection as allowed by
  `SCHEMA_COLLECTION_CREATE`. `patchById` and `deleteById` for it fail as
  for any Resource that does not exist, with target `resource` (Base
  `RES_MATCHING_REQUIRED`).
```

```yaml rule
code: SCHEMA_COLLECTION_CREATE
requirement: MAY
text: >
  A Server MAY create the Collection when a schema is written for a
  Collection that does not exist. A Server that does not MUST fail the
  write with the `NOT_FOUND` error, with target `collection`
  (`SCHEMA_COLLECTION_MISSING`).
```

```yaml rule
code: SCHEMA_DELETE
requirement: MUST
text: >
  Deleting a schema MUST NOT delete the Collection or its Resources, and
  MUST NOT store any schema in its place. After the deletion, the
  Collection MUST be represented as specified in `SCHEMA_NULL`. Data
  sources with their own schema follow `SCHEMA_SOURCE_DELETE` instead.
```

```yaml rule
code: SCHEMA_META_SCHEMA
requirement: MUST
text: >
  The Server MUST validate every written `schema` against the meta-schema
  of its dialect, the vocabulary of this extension and the ESType
  vocabulary (section 1.4), and MUST fail with the `INVALID_INPUT` error
  when it is invalid.
```

```yaml rule
code: SCHEMA_DIALECT
requirement: MUST
text: >
  A `schema` without the `$schema` keyword MUST be interpreted as JSON
  Schema 2020-12. A schema in another dialect MUST declare it with
  `$schema`. Servers MUST accept the ESType dialect (ESType section 1),
  which is JSON Schema 2020-12 with the ESType vocabulary
  (`SCHEMA_VOCABULARY`). Servers MAY support other dialects, and MUST
  fail with the `NEGOTIATION` error for a dialect they do not support.
```

```yaml rule
code: SCHEMA_ID_FIELD
requirement: MUST
text: >
  A `schema` MUST describe the `_id` Field with an explicit type, even
  when the Resource IDs follow the defaults of the Base Specification
  (Base section 3.1.3): its top-level `properties` MUST have `_id`, an
  object with the `type` keyword. Nothing else is followed to find it
  (`allOf`, `$ref`, `if` and `then`, `patternProperties`). The Server MUST
  fail with the `INVALID_INPUT` error when a written `schema` does not
  describe `_id` this way.
```

```yaml rule
code: SCHEMA_NO_META_FIELD
requirement: MUST NOT
text: >
  A `schema` MUST NOT describe the `_meta` Field. The Server MUST fail
  with the `INVALID_INPUT` error when it does.
```

:::note
On a Data source with its own schema, the Provider stores `_meta` outside the written schema, in a place it manages (Metadata `META_FIELD`), and changing the schema never changes that place.
:::

### 1.3.1 Derivation

A Server may build the schema from the Data source, for example from the catalog of a relational database, the properties of a Notion data source or the fields of an Airtable table, or a sample of MongoDB documents. Derivation only happens when the Client asks for it.

```yaml rule
code: SCHEMA_DERIVE
requirement: MAY
text: >
  The Server MAY derive the schema of a Collection from the Data source
  when the Client sends the "Derive" Parameter in `create` or `replace` on
  `@schema`. The derived schema MUST be stored and returned as any written
  schema.
```

```yaml rule
code: SCHEMA_DERIVE_EXPLICIT
requirement: MUST NOT
text: >
  The Server MUST NOT derive a schema without the "Derive" Parameter: the
  `schema` sent by the Client MUST be stored as sent, except for the
  `dbType` values inferred as specified in `SCHEMA_DB_TYPE_INFER`.
```

```yaml rule
code: SCHEMA_DERIVE_NO_SCHEMA
requirement: MUST
text: >
  A request with the "Derive" Parameter MUST NOT include `schema`, and MAY
  include `validation`. The Server MUST fail with the `INVALID_INPUT`
  error when it includes `schema`.
```

```yaml rule
code: SCHEMA_DERIVE_COLLECTION
requirement: MUST
since: 0.2.0
text: >
  The "Derive" Parameter is defined for `@schema` only. When it is sent
  in `create` or `replace` with another Collection, with any value,
  `false` included, the Server MUST fail with the `INVALID_INPUT` error.
```

:::note[Rationale]
The Parameter is recognized, it is only misapplied, so the Base rule for unrecognized Parameters (`PARAM_CUSTOM_UNKNOWN`) does not apply. When in doubt, the request fails explicitly, so the result is the same in every Protocol.
:::

```yaml rule
code: SCHEMA_DERIVE_UNSUPPORTED
requirement: MUST
text: >
  A Server that cannot derive the schema of the Collection MUST fail with
  the `UNSUPPORTED` error.
```

## 1.4 Vocabulary

ECSON is a serialization for transport: Resources are not stored as ECSON, so a schema describes values, not their serialization. Schemas may use the [ESType](https://github.com/lingodata/estype) vocabulary, whose `estype` keyword states the ES type of a Field (ESType section 0.2, for example `date` or `bigint`) and accepts the value in its plain JSON form and in its ECSON form. This extension adds the keywords below.

| Keyword | Value | Meaning |
|---|---|---|
| `refCollection` | a Collection Slug | with `estype: rel`, the Collection that internal references point to |
| `dbType` | a string, in the dialect of the Data source (for example `varchar(120)`, `timestamptz`, `select`) | the native type of the Field in the Data source |

```yaml rule
code: SCHEMA_VOCABULARY
requirement: MUST
text: >
  Servers MUST support the keywords of the table above, identified by the
  vocabulary URI `https://lingodata.dev/crud/schema/vocab/0.1`, and the
  `estype` keyword of the [ESType](https://github.com/lingodata/estype) vocabulary `^0.1.0`.
```

:::caution[Provisional]
The vocabulary URI and the URI of its meta-schema are provisional until the publication domain of the LingoData family is defined.
:::

```yaml rule
code: SCHEMA_ESTYPE
requirement: MAY
text: >
  A Field MAY have `estype`.
```

```yaml rule
code: SCHEMA_ESTYPE_VALIDATE
requirement: MUST
text: >
  When a Field has `estype`, the Server MUST validate its written values,
  as received, against the schema compiled as specified by ESType
  (ESType section 2). Values are validated in their ECSON form: `NaN`,
  `Infinity`, `-Infinity` and `-0`, also when they come from a plain JSON
  body, are ECSON objects and fail `type: "number"`. A reference is
  checked against `refCollection` in either form (`SCHEMA_REF_COLLECTION`).
```

```yaml rule
code: SCHEMA_ESTYPE_TYPE
requirement: SHOULD
text: >
  A Field with `estype` and `refCollection` or `dbType` SHOULD also have
  `type`.
```

:::note[Rationale]
For ESType, `refCollection` and `dbType` are declared keywords like any other, so the plain branch of the compiled schema holds the declared schema instead of the default plain schema of the type (ESType `COMPILE_PLAIN_BRANCH`). Without `type`, `{ "estype": "rel", "refCollection": "companies" }` passes validation for any plain JSON value, such as `123`, and only the conversion catches the values that cannot be converted: `123` cannot become a reference, so it does not conform (`SCHEMA_VALUE_CONVERSION`). For an application type, which has no default plain schema, these keywords also keep compilation from failing (ESType `COMPILE_NO_DEFAULT`), and any plain JSON value passes validation.
:::

```yaml rule
code: SCHEMA_VALUE_CONVERSION
requirement: MUST
text: >
  When a Field has `estype`, the Server MUST deserialize each written
  value to the native value of that type, from its ECSON form or from its
  plain JSON form (ESType `CONVERT_ECSON_WITH_SCHEMA`), after validating
  it (`SCHEMA_ESTYPE_VALIDATE`) and before storing it, and MUST treat a
  value it cannot convert as not conforming to the schema (section 1.6).
```

```yaml rule
code: SCHEMA_VALUE_NO_ESTYPE
requirement: MUST
text: >
  When a Field has no `estype` but has `dbType`, the Provider MUST convert
  the JSON value directly to that type of the Data source. When a Field
  has neither, the value MUST NOT be converted: the Provider stores it in
  the native type of the Data source for the value as read (Base
  `REPR_NO_CONVERSION`, `REPR_NATIVE_STORAGE`).
```

:::note
JSON Schema validates JSON values, and the compiled schema accepts both forms of each value, so validation comes first, on the value as the Client sent it, and conversion to the native value comes after.
:::

:::note[Rationale]
`estype` is optional: a schema made only of standard JSON Schema keywords still works, and the Provider converts JSON values to the `dbType` of each Field that has one. With `estype`, the value already arrives as a native JavaScript value, whichever form the Client sent, so Clients that send plain JSON, such as AI agents reading an MCP `inputSchema`, get the same result as Clients that send ECSON.
:::

```yaml rule
code: SCHEMA_REF_COLLECTION
requirement: MUST
text: >
  `refCollection` MUST be used only with `estype: rel`. The Server MUST
  validate that every internal reference (ECSON collection object) in the
  Field points to that Collection, whether it was sent in its plain JSON
  form or in its ECSON form. Checking that the referenced Resource
  exists is out of the scope of this keyword.
```

```yaml rule
code: SCHEMA_DB_TYPE_INFER
requirement: MUST
text: >
  When the Data source has its own schema and the Client does not send
  `dbType` for a Field, the Provider MUST infer it from `type`, `format`
  and `estype`, and the Server MUST store and return the inferred
  value in the schema.
```

```yaml rule
code: SCHEMA_DB_TYPE_CLIENT
requirement: MUST
text: >
  When the Client sends `dbType`, the Provider MUST apply it, or the
  Server MUST fail with the `SCHEMA_INCOMPATIBLE` error when the Data
  source does not accept it.
```

:::note
In any Data source, `dbType` is a hint for the Provider and its driver, which may change how values are converted and stored: for example `decimal` in MongoDB, `select`, `multi_select` and `people` in Notion, or `singleSelect` and `multipleRecordLinks` in Airtable.
:::

## 1.5 Data sources with their own schema

Some Data sources enforce their own schema: relational databases, such as PostgreSQL and MySQL, have tables with typed columns, and Notion data sources and Airtable tables have typed properties and fields.

```yaml rule
code: SCHEMA_SOURCE_APPLY
requirement: MUST
text: >
  When the Data source has its own schema, writing a schema MUST change
  the schema of the Data source accordingly. Both changes MUST happen, or
  neither. A Server that cannot guarantee this for the Collection, for
  example because schema changes in the Data source are not transactional,
  MUST fail with the `UNSUPPORTED` error before changing either. Making
  both changes in one operation of the Data source, such as keeping the
  schema Resource in the schema of the Data source itself, meets this
  rule. A write to the Collection made between the compatibility check
  (`SCHEMA_SOURCE_INCOMPATIBLE`) and the change does not make the change
  fail, provided that the Data source enforces the new schema on every
  write after the change. Removing a property MUST remove its native
  field as the Data source does, values included; native fields the API
  cannot read, which have no property, MUST be left unchanged.
```

:::note
In MongoDB, a `$jsonSchema` validator is changed with `collMod`, which cannot run inside a transaction. A Provider that keeps the `@schema` Resource in the validator (for example in its `$comment`) changes both with one command. A Resource written between the check of the existing data and the command was checked against the previous schema only, and stays stored; with `validationLevel: "strict"`, every later write is checked against the new one.
:::

:::note
In PostgreSQL, removing a property runs `ALTER TABLE ... DROP COLUMN`. The loss of the column's values is the Data source's own behaviour and the user's responsibility, as any other schema change the Client asks for (`SCHEMA_NO_REVALIDATION`). Columns of types the Provider does not support and computed columns are left unchanged.
:::

```yaml rule
code: SCHEMA_SOURCE_INCOMPATIBLE
requirement: MUST
text: >
  A change that the Data source cannot apply, such as changing the type of
  a Field whose existing values cannot be converted, MUST fail with the
  `SCHEMA_INCOMPATIBLE` error, without changing the schema or the Data
  source.
```

```yaml rule
code: SCHEMA_SOURCE_DELETE
requirement: MUST
text: >
  When the Data source has its own schema, deleting the schema of a
  Collection MUST fail with the `UNSUPPORTED` error.
```

:::note[Rationale]
The Data source would still enforce its schema, so the Collection would keep being validated after the deletion.
:::

```yaml rule
code: SCHEMA_FORCED_STRICT
requirement: MAY
text: >
  The Server MAY force strict validation, for example when the Data source
  enforces its own schema. When the Client sends `validation: lenient`
  for such a Collection, the Server MUST store `strict` and report the
  `VALIDATION_FORCED` Warning.
```

## 1.6 Validation of Resources

The `validation` Field of a schema, chosen by whoever registers the schema, defines what happens to Resources that do not conform to it.

```yaml rule
code: SCHEMA_VALIDATE_WRITES
requirement: MUST
text: >
  When a Collection has a registered schema, the Server MUST validate
  every Resource that results from `create`, `clone`, `patch` and
  `replace` operations on it (after the patch is applied, for `patch`),
  without the `_meta` Field.
```

```yaml rule
code: SCHEMA_NO_READ_VALIDATION
requirement: MUST NOT
text: >
  The Server MUST NOT validate Resources on read operations.
```

```yaml rule
code: SCHEMA_STRICT
requirement: MUST
text: >
  With `validation: strict`, a Resource that does not conform to the
  schema MUST NOT be written, and the operation MUST fail with the
  `INVALID_INPUT` error. Writes on several Resources follow Base section
  4.7.
```

```yaml rule
code: SCHEMA_LENIENT
requirement: MUST
text: >
  With `validation: lenient`, a Resource that does not conform to the
  schema MUST be written, and the Server MUST report a
  `SCHEMA_VIOLATION` Warning for each violation, one per output unit
  (`SCHEMA_VIOLATION_DETAILS`), without repeating units. Each value that
  cannot be converted (`SCHEMA_VALUE_CONVERSION`) MUST be stored as
  received, and the other values MUST be converted. The Field names of
  what is stored are then checked as usual (Base `FIELDS_NO_PREFIXES`).
```

:::note
With the strict preference of the Client (Base `META_WARN_PREFERENCE`), the `SCHEMA_VIOLATION` Warnings make the operation fail with the `STRICT_WARNINGS` error. This is how a Client requires strict validation on a `lenient` schema.
:::

```yaml rule
code: SCHEMA_VIOLATION_DETAILS
requirement: SHOULD
text: >
  The error data of `SCHEMA_STRICT` and each `SCHEMA_VIOLATION` Warning
  SHOULD describe the violations as output units of the
  [`basic` output format](https://json-schema.org/draft/2020-12/json-schema-core#section-12.4.2)
  of JSON Schema, with `instanceLocation`, `keywordLocation` and
  `error`. `keywordLocation` refers to the schema used for validation,
  compiled as specified by ESType (`SCHEMA_ESTYPE_VALIDATE`). Each output
  unit that the validator reports in the `basic` format is a violation,
  whether it comes from a keyword or from an applicator above it. The
  `keywordLocation` of a value that cannot be converted is the location
  of the subschema with `estype` reached from its `instanceLocation`,
  followed by `/estype` (`/dbType` for the conversion of
  `SCHEMA_VALUE_NO_ESTYPE`); when the path goes through `$ref` or
  `anyOf`, it is the last subschema reached.
```

:::note
Protocols publish the compiled schema (for example HTTP `HTTP_SCHEMA_RAW`), so Clients can follow `keywordLocation` in it.
:::

```yaml rule
code: SCHEMA_NO_REVALIDATION
requirement: MUST NOT
text: >
  Changing a schema MUST NOT validate or change the existing Resources of
  the Collection, except for the changes required by `SCHEMA_SOURCE_APPLY`.
```

## 1.7 Errors and Warnings

```yaml rule
code: SCHEMA_NOT_FOUND_TARGET
requirement: MUST
text: >
  When a Protocol lets Clients request the JSON Schema of a Collection
  alone, without its schema Resource, the request for a Collection
  without a registered schema (`SCHEMA_NULL`) MUST fail with the
  `NOT_FOUND` error, with target `schema` (Base `RES_ERROR_DATA`).
```

This extension adds the following error code to those of the Base Specification (Base `ERROR_EXTENSION_CODES`):

| Code | Condition |
|---|---|
| `SCHEMA_INCOMPATIBLE` | The Data source cannot apply the schema change or the `dbType` sent by the Client (`SCHEMA_DB_TYPE_CLIENT`, `SCHEMA_SOURCE_INCOMPATIBLE`) |

It also defines the following Warning codes (Base `WARN_EXTENSION_CODES`):

| Code | Condition |
|---|---|
| `SCHEMA_VIOLATION` | A Resource written to a `lenient` schema does not conform to it (`SCHEMA_LENIENT`) |
| `VALIDATION_FORCED` | The Client sent `validation: lenient` and the Server stored `strict` (`SCHEMA_FORCED_STRICT`) |

## 1.8 Out of scope

The following topics are left to future versions or extensions: migrations of Resources between schema versions, translation of schemas between Data sources, mapping of schemas to user interface components (a future `@ui` extension), and open schema ontologies.
