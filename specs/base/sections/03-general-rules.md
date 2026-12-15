---
spec: base
section: "3"
title: General rules and definitions
reviewed: 2026-11-30
---

# 3. General rules and definitions

This section defines rules and definitions that apply to many or all CRUD operations.

## 3.1 Resources

Resources, Collections, Fields, Resource IDs and Resource Representations are defined in section 2.5.

### 3.1.1 Collections

```yaml rule
code: COLLECTION_SLUG
requirement: MUST
text: >
  Collections in the same CRUD API MUST be uniquely identified by [Slugs](02-terminology.md#26-general-terminology), regardless of language-specific typing or naming.
```

```yaml rule
code: COLLECTION_NOT_FOUND
requirement: MUST
text: >
  An operation on a Collection that does not exist MUST fail with the
  `NOT_FOUND` error, except as allowed by `COLLECTION_CREATE_IMPLICIT`.
```

```yaml rule
code: COLLECTION_CREATE_IMPLICIT
requirement: MAY
text: >
  A Server MAY create a Collection implicitly on the first `create`
  operation on it that writes a Resource, with `_id` as its key
  (`ID_KEY`). A Server that does not MUST fail a `create` on a
  Collection that does not exist with the `NOT_FOUND` error, with target
  `collection` (`COLLECTION_NOT_FOUND`).
```

:::note[Rationale]
Servers do not declare capabilities outside their responses: a Client learns whether Collections are created implicitly from the result of the `create` itself, as it learns everything else about the Server from its responses.
:::

:::note
Schemaless Data sources, such as MongoDB, create collections on the first insert; others, such as relational databases, Notion or Airtable, cannot.
:::

:::note
This specification does not define schemas nor the discovery of Collections. Both are defined by the optional [Schema extension](/schema/schema/), which no other specification depends on.
:::

### 3.1.2 Fields

```yaml rule
code: FIELDS_CAMEL_CASE
requirement: SHOULD
text: >
  Fields in the same Collection SHOULD be formatted in camelCase.
```

```yaml rule
code: FIELDS_NAMES
requirement: MUST
text: >
  A Field name MUST be a non-empty string. It MAY contain any character,
  including spaces and `.`, subject to `FIELDS_NO_PREFIXES`; nested Fields
  are addressed with the field path syntax of
  [UnQuery](https://github.com/lingodata/unquery) (`PATH_DOT_NOTATION`),
  which defines how names with special characters are quoted.
```

:::note[Rationale]
Data sources such as spreadsheets, Notion and Airtable often use names like `Customer name` or `Total.value`. Accepting them lets Providers expose existing data without renaming Fields; `FIELDS_CAMEL_CASE` still recommends simple names for new APIs.
:::

```yaml rule
code: FIELDS_NO_PREFIXES
requirement: MUST NOT
text: >
  Field names MUST NOT start with `$` or `@`. In the LingoData family,
  `$` marks ECSON typed values and `@` marks operators and control
  parameters.
```

```yaml rule
code: FIELDS_RESERVED
requirement: MUST
text: >
  Fields defined by this specification or by an extension, such as `_id`,
  are reserved and MUST be used only with the meaning defined for them.
  Other Field names MAY start with `_`.
```

```yaml rule
code: FIELDS_RESERVED_UNSUPPORTED
requirement: MUST
since: 0.3.0
text: >
  A Server that does not implement the extension that defines a reserved
  Field, such as `_meta` without the Metadata extension, MUST NOT store a
  received value of that Field with another meaning: it MUST ignore the
  Field and report the `FIELD_IGNORED` Warning. The same applies to a
  patch that sets, changes or removes such a Field in a stored Resource:
  the stored value is kept. Supporting an extension is never required to
  accept a Resource.
```

```yaml rule
code: FIELDS_MISSING_AS_NULL
requirement: MAY
since: 0.3.0
text: >
  On a Data source whose Collections have a fixed set of Fields, such as
  the columns of a table, a Field without a value MAY be read as `null`
  instead of missing, consistently for every Resource of the Collection.
  Every operation then sees the Field as `null`: UnQuery `exists`, a JSON
  Merge Patch that removes it (it reads back as `null`), a JSON Patch
  `remove` (it succeeds and the Field reads back as `null`) and a strict
  schema (Schema extension) that does not accept `null`.
```

:::note
SQL has one `NULL` for a missing value and a `null` one, and a table has a column for every Field of every row, so `{ "_id": "a" }` reads back as `{ "_id": "a", "name": null }`. A Client tells such a Collection by its Resources, which carry every Field, and by its schema (Schema extension), which lists the Fields of the Data source's own schema (Schema section 1.5).
:::

```yaml rule
code: REPR_DEPTH_LIMIT
requirement: MUST
since: 0.3.0
text: >
  A Server MAY limit the nesting depth of Resource Representations, as
  ECSON allows (ECSON `DEPTH_LIMIT`). A write whose Resources exceed the
  limit MUST fail with the `INVALID_INPUT` error before anything is
  written, so that every stored Resource can be read back.
```

```yaml rule
code: FIELDS_EXTENSION_RESERVED
requirement: SHOULD
text: >
  Extensions that define reserved Fields SHOULD name them with a leading
  `_`, and MUST list them explicitly.
```

:::note[Rationale]
With the ECSON escape convention, a Field named `$x` travels as `$$x`, and a Resource with a single Field `$meta` would read as a typed value. Metadata is carried by each Protocol (for example, HTTP headers and the MCP `_meta` object) and relationships use the ECSON `$rel` type, so Fields need no `$`. Many systems and libraries use `_` for their own Fields, so only the Fields explicitly defined by the specifications are reserved.
:::

### 3.1.3 Resource IDs

```yaml rule
code: ID_KEY
requirement: MUST
text: >
  The `_id` Field MUST hold the Resource ID, which uniquely identifies a
  Resource in its Collection, as specified in this section. The only
  exception is a composite key whose Fields are all at the top level of
  the Resource, which has no `_id` (`ID_COMP_KEY`).
```

```yaml rule
code: ID_STRING
requirement: MUST
since: 0.3.0
text: >
  A Resource ID that is not a composite key (a "simple Resource ID") MUST
  be a non-empty string without control characters (Unicode general
  category `Cc`: U+0000 to U+001F and U+007F to U+009F). Any other
  character is allowed, including spaces, `@` and letters outside ASCII.
```

```yaml rule
code: ID_SLUG
requirement: SHOULD
text: >
  A simple Resource ID SHOULD be a
  [Slug](02-terminology.md#26-general-terminology).
```

```yaml rule
code: ID_INVALID
requirement: MUST
since: 0.3.0
text: >
  A Resource ID that does not follow `ID_STRING` (empty, with a control
  character, or not a string), or a composite Resource ID that does not
  follow `ID_COMP_KEY_URLENCODED`, MUST make any operation that receives
  it, in the Subject, in a Resource or in a patch, fail with the
  `INVALID_INPUT` error. A valid Resource ID that the Server cannot give
  to a new Resource, such as a name in a Collection that only generates
  UUIDs, fails with the `NEGOTIATION` error (`RES_NO_IDS`); an operation
  that only looks Resources up by it finds none.
```

:::tip[Example]
Valid Resource IDs: `0190a5f2-7c3e-7b1a-9f4e-2d8c6b1e4a90` (a UUIDv7 in `uuid-hex`), `AZCl8nw-exqfTi2Max5KkA` (the same UUID in `uuid-base64url`), `pt-br` and `order_1042` (Slugs, recommended), and `São Paulo`, `order 1042` and `@home` (not Slugs, still valid). Invalid: `""` (empty), `"line\nbreak"` (a control character) and the number `1042` (not a string).
:::

:::note[Rationale]
Many Data sources key Resources by names, such as cities, product codes or e-mail addresses, so a Resource ID may be any text a person can read. Slugs are recommended because they need no encoding in URLs, file names or logs. Each Protocol defines how a Resource ID that is not a Slug is written, such as percent-encoding in HTTP URLs.
:::

```yaml rule
code: ID_UUID
requirement: SHOULD
text: >
  A Resource ID SHOULD be a UUID version 7
  ([RFC 9562, section 5.7](https://www.rfc-editor.org/rfc/rfc9562#section-5.7)),
  represented in the `uuid-hex` format.
```

```yaml rule
code: ID_UUID_BASE64URL
requirement: MAY
text: >
  A UUID Resource ID MAY be represented in the
  [`uuid-base64url`](02-terminology.md#26-general-terminology) format
  instead. Both UUID formats are Slugs (`ID_SLUG`). The Collection decides
  whether its Resource IDs are UUIDs and in which format it represents
  them; the same UUID in the other format, or in a Collection that keys
  Resources by any string, is a different Resource ID.
```

:::note[Rationale]
UUIDv7 starts with a millisecond timestamp, so IDs are ordered by creation time, which keeps database indexes compact; RFC 9562 itself recommends it over versions 1 and 6. The `uuid-hex` format keeps that order when IDs are compared as strings, which is how many data sources store them; `uuid-base64url` is shorter (22 characters instead of 36) but its alphabet does not follow ASCII order, so string order no longer matches creation order.
:::

```yaml rule
code: ID_COMP_KEY
requirement: MUST
since: 0.3.0
text: >
  A Resource ID made of several Fields (a "composite key") MUST be an
  ordered list of field paths, in the syntax of
  [UnQuery](https://github.com/lingodata/unquery) (`PATH_DOT_NOTATION`),
  each one the Field where the Data source keeps that part of the key: at
  the top level of the Resource (for example `country` and `city`, in a
  relational Data source) or inside an `_id` object (for example
  `_id.country` and `_id.city`, in MongoDB). A Resource has no `_id` only
  when every Field of its key is at the top level.
```

```yaml rule
code: ID_COMP_KEY_URLENCODED
requirement: MUST
text: >
  Wherever a composite Resource ID is written as text, such as in URLs or
  in the `ids` of references, it MUST be the
  [`application/x-www-form-urlencoded`](https://url.spec.whatwg.org/#application/x-www-form-urlencoded)
  serialization of the pairs of field path and value, in the order of the
  key, for example `country=BR&city=SP` or `_id.country=BR&_id.city=SP`.
  Each value MUST be written so that it reads back as the same value under
  the query string value forms of UnQuery (`QS_VALUE_ORDER`): numbers,
  booleans and ECSON values as JSON texts, and a string as itself, or as a
  JSON string when it would otherwise read as JSON or as a SQL predicate
  tail (for example `code="123"`).
```

```yaml rule
code: ID_COMP_KEY_TEXT
requirement: MUST
since: 0.3.0
text: >
  Whether a Resource ID written as text is simple or composite MUST be
  decided by the key of its Collection alone, never by the text. In a
  Collection with a simple key, a Resource ID such as `a=1&b=2` is a
  single string; in a Collection with a composite key, every Resource ID
  is read as the pairs of `ID_COMP_KEY_URLENCODED`, where `=`, `&` and
  `%` inside a value are percent-encoded. A simple Resource ID that
  contains `=` or `&` is therefore never ambiguous.
```

```yaml rule
code: ID_COMP_KEY_FIELDS
requirement: MUST
since: 0.3.0
text: >
  Where the specifications refer to the Resource ID of a Resource, such as
  in `PROJECTION_ID`, `SORTING_DEFAULT`, `RES_WITH_IDS` and `PATCH_NO_ID`,
  a composite key means the set of its Fields: every one of them is
  returned unless the Projection Parameter omits it explicitly, and
  sorting by Resource ID sorts by each of them, in the order of the key.
```

:::tip[Example]
An `orders` Collection keyed by `store` and `number` has the Resource `{ "store": 12, "number": 345, "total": 99.9 }`, with the Resource ID `store=12&number=345` and no `_id`. In MongoDB, the same key kept in an `_id` object gives `{ "_id": { "store": 12, "number": 345 }, "total": 99.9 }`, with the Resource ID `_id.store=12&_id.number=345`.
:::

### 3.1.4 Resource representation

```yaml rule
code: REPR_JSON
requirement: MUST
text: >
  A Resource Representation MUST be valid JSON
  ([RFC 8259](https://www.rfc-editor.org/rfc/rfc8259)). Servers SHOULD
  accept [JSON5](https://spec.json5.org/) input, as
  [recommended by ECSON](/ecson/conformance/#82-json5-input).
```

```yaml rule
code: REPR_ECSON
requirement: SHOULD
text: >
  Resources SHOULD be represented in
  [ECSON](https://github.com/lingodata/ecson)
  (`application/vnd.ecson+json`), to preserve types between Client and
  Server.
```

```yaml rule
code: REPR_ECSON_CUSTOM_TYPES
requirement: MAY
text: >
  Servers MAY use application-defined ECSON types, following the
  [ECSON tag namespace rules](/ecson/tag-ownership/).
```

Resources are made of values of the types defined by ECSON (dates, big integers, references and others). ECSON is how those values travel without loss; it is not how they are stored (ECSON section 5.2).

```yaml rule
code: REPR_PLAIN_JSON
requirement: MUST
text: >
  When the negotiated Resource Representation is plain JSON, the Server
  MUST send values in their plain JSON form (ECSON section 5.3) and MUST
  read request bodies as plain JSON (ECSON `PLAIN_FORM_READ`).
```

```yaml rule
code: REPR_NO_CONVERSION
requirement: MUST NOT
text: >
  The Server MUST NOT convert values read as plain JSON to other types,
  unless an extension defines the conversion (for example, the
  [Schema extension](/schema/schema/)).
```

```yaml rule
code: REPR_NATIVE_STORAGE
requirement: MUST
text: >
  Providers MUST store values in the native types of the Data source, and
  MUST NOT store their ECSON serialization. A write whose Resources exceed
  a limit of the Data source, such as the size of a Resource, its nesting
  depth or its number of Fields, MUST fail with the `UNSUPPORTED` error
  before anything is written. The Server's own depth limit is checked
  first and stays an `INVALID_INPUT` error (`REPR_DEPTH_LIMIT`), so a
  Resource over both limits fails as over the Server's. On a Data source
  with its own schema, a write naming a Field the Data source has no
  place for, or a value its place cannot hold exactly, MUST fail with the
  `UNSUPPORTED` error before anything is written. A write the Data source
  refuses by a constraint of its own, such as a required field, a check,
  a reference or a unique value, MUST fail with the `INVALID_INPUT`
  error, naming the Resource; a Resource ID that already exists stays a
  `CONFLICT` error (`RES_CONFLICT`).
```

:::tip[Example]
In a PostgreSQL table, a Resource with a Field that has no column, or the string `"ten"` for an `integer` column, fails with the `UNSUPPORTED` error: the Server cannot store it. A Resource without a value for a `NOT NULL` column, or with a value another row already holds in a unique column, fails with the `INVALID_INPUT` error: the Resource is not valid for that table.
:::

```yaml rule
code: REPR_DOWNGRADE
requirement: MUST
text: >
  When the Data source has no native type for a value, the Provider MUST
  store its plain JSON form, and the Server MUST report the
  `TYPE_DOWNGRADED` Warning, with the `field`. The native type is the one
  available at the position of the value: the type of a field, or the
  types a container, such as a JSON column, holds for its members. The
  plain JSON form is stored only where the Data source can hold any plain
  JSON value; a field of another type has no place for it, and the write
  fails as `REPR_NATIVE_STORAGE` says. When neither a native type nor the
  plain JSON form holds the value exactly, the write MUST fail with the
  `UNSUPPORTED` error before anything is written: a Provider never
  stores an approximation.
```

:::tip[Example]
A date is stored as a `Date` in MongoDB, a `timestamptz` in PostgreSQL, a `DATETIME` in MySQL and a date property in Notion or a date field in Airtable. Inside a PostgreSQL `jsonb` column, a date or a `$set` has no native type: it is stored in its plain JSON form, with the `TYPE_DOWNGRADED` Warning. A `$set` sent to a Notion number property, or to a PostgreSQL `integer` column, has no place there: the write fails with the `UNSUPPORTED` error. A `$bigint` above the int64 range of MongoDB has no native type there, and its plain JSON form, a JSON number, would be stored as a double that loses digits: the write fails with the `UNSUPPORTED` error.
:::

```yaml rule
code: REPR_NO_ENVELOPES
requirement: MUST
text: >
  Resources MUST NOT be wrapped in envelopes such as `data`, `result`, `response`, or similar constructs. Operation Inputs and Outputs MUST always directly reflect Resources, optional Parameters (as defined by the Protocol), or errors.
```

## 3.2 Search queries

### 3.2.1 Definition and representation

A "**Search Query**" is a filter that selects Resources in some operations, written in a format negotiated between Client and Server.

```yaml rule
code: SEARCH_QUERY_UNQUERY
requirement: SHOULD
text: >
  Servers SHOULD support Search Queries in the
  [UnQuery](https://github.com/lingodata/unquery) format, in both its
  JSON (`application/vnd.unquery+json`) and SQL
  (`text/vnd.unquery.sql`) syntaxes.
```

:::note[Text collation]
A condition on a text Field compares under a collation (UnQuery section 1.3.2): the one the condition names (`@collate`, `COLLATE 'name'`, the `~` prefix), else the one the Schema extension declares for the Field (Schema `SCHEMA_COLLATION_RESOLVE`), else `exact`, the same code points. So `?name=ana` matches `ana` only on a Collection without a declared collation, and `Ana` too on one whose schema declares `case-insensitive` for `name`; a Server whose Data source cannot honour the resolved collation fails with `UNSUPPORTED` (UnQuery `COLLATION_UNSUPPORTED_FAIL`) rather than compare loosely.
:::

```yaml rule
code: SEARCH_QUERY_FORMATS
requirement: MAY
text: >
  Servers MAY support other Search Query formats, such as the native query
  language of a Data source, identified by media types and negotiated as
  specified in section 3.4.1.
```

:::caution[Native query languages]
A Server that accepts the native query language of its Data source ties its Clients to that Data source and must protect it against injection itself. UnQuery avoids both by translating filters instead of passing text to the Data source.
:::

:::note[Rationale]
UnQuery is recommended, not required, so that Servers can adopt the Base Specification with other query formats.
:::

:::note
Saved queries (Views) are defined by the Views extension.
:::

## 3.3 Parameters

This section defines Parameters that apply to several operations. Parameters specific to one operation are defined in section 4. Each Protocol defines how Parameters are sent.

### 3.3.1 Field lists

Projection and sorting Parameters take a **field list**: an ordered list of field paths, each with a modifier (omit, for projection; descending, for sorting).

```yaml rule
code: FIELD_LIST_PATHS
requirement: MUST
text: >
  Each item of a field list MUST be a field path as defined by
  [UnQuery](https://github.com/lingodata/unquery) (`PATH_DOT_NOTATION`),
  so that nested Fields use dot notation and names with special
  characters are quoted.
```

```yaml rule
code: FIELD_LIST_NO_INDEX
requirement: MUST
text: >
  This specification defines array indexes (UnQuery `PATH_INDEX`) in
  field lists only for the Sorting Parameter (`SORTING_ARRAY_PATH`). The
  Server MUST fail with the `INVALID_INPUT` error for any other field
  list, such as a Projection Parameter, with an item that has an index.
```

```yaml rule
code: FIELD_LIST_TEXT
requirement: MUST
text: >
  When a field list is written as text, items MUST be separated by `,` and
  the modifier MUST be a `-` before the path; segments that contain `,` or
  start with `-` MUST be quoted. Protocols MAY use other forms, such as
  JSON arrays, with the same meaning: each element is one item, with the
  `-` modifier and the quoting of segments that start with `-`, and `,`
  needs no quoting inside an element.
```

:::tip[Example]
`name,-"Total.value",address.city` lists `name`, `Total.value` (with the modifier) and `city` inside `address`.
:::

### 3.3.2 Projection parameter

A "**Projection Parameter**" selects which Fields are returned in the Result.

```yaml rule
code: PROJECTION_FIELD_LIST
requirement: MUST
text: >
  A Projection Parameter MUST be a field list, where the `-` modifier
  omits a Field.
```

```yaml rule
code: PROJECTION_INCLUDE_DEFAULT
requirement: MUST
text: >
  When a Projection Parameter has no omitted Fields, only the listed
  Fields MUST be returned.
```

```yaml rule
code: PROJECTION_EXCLUDE
requirement: MUST
text: >
  When a Projection Parameter has only omitted Fields, every other Field
  MUST be returned.
```

```yaml rule
code: PROJECTION_HYPHEN_OMITS
requirement: MUST
text: >
  When a Projection Parameter has both listed and omitted Fields, the
  Server MUST first select the listed Fields and then remove the omitted
  ones.
```

```yaml rule
code: PROJECTION_ID
requirement: MUST
text: >
  The Resource ID MUST always be returned, unless the Projection Parameter
  omits it explicitly (for example `-_id`).
```

:::tip[Example]
| Projection | Returned Fields |
|---|---|
| `name,address` | `_id`, `name`, `address` |
| `-password` | every Field except `password` |
| `address,-address.zip` | `_id` and `address` without `zip` |
| `name,-_id` | `name` only |
:::

### 3.3.3 Custom parameters

A "**Custom Parameter**" is a Parameter defined by a Server and not by this specification.

:::note
Documenting the Custom Parameters of an API, and the operations they apply to, is the responsibility of whoever builds the API, outside this specification and its Protocols (for example, in an OpenAPI document). Servers do not declare them in their responses; a Parameter the Server does not recognize is reported by `PARAM_CUSTOM_UNKNOWN`.
:::

```yaml rule
code: PARAM_CUSTOM_UNKNOWN
requirement: MUST
text: >
  When a Client sends a Parameter that the Server does not recognize, the
  Server MUST ignore it and report the `PARAM_IGNORED` Warning. If the
  Client asked for Warnings to be treated as errors
  (`META_WARN_PREFERENCE`), the operation MUST fail.
```

:::note[Rationale]
Failing on every unknown Parameter would break Clients whenever a Server removes a Custom Parameter; ignoring them silently would hide typos. Reporting them as Warnings keeps operations working and lets strict Clients opt in to failures.
:::

## 3.4 Metadata

Operation "**Metadata**" is data exchanged between Client and Server about the operation itself: content negotiation, specification versions, counts, correlation and warnings. Each Protocol defines how Metadata is carried (for example, HTTP headers or the MCP `_meta` object).

### 3.4.1 Content negotiation

"**Content negotiation**" is the exchange of Metadata in which Client and Server agree on the formats of the Input and the Output: the Resource Representation and the Search Query format.

```yaml rule
code: META_RES_PREFERENCE
requirement: SHOULD
text: >
  The Client SHOULD declare the Resource Representations and Search Query
  formats it accepts. The Server MUST either use one of them or fail the
  operation with the `NEGOTIATION` error.
```

```yaml rule
code: META_RES_FALLBACK
requirement: MUST
text: >
  When the Client declares no Resource Representation, the Server MUST
  respond in ECSON if it supports ECSON, and in JSON otherwise. When the
  Client declares no Search Query format, the Server MUST interpret Search
  Queries as UnQuery if it supports UnQuery.
```

```yaml rule
code: META_RES_TIE
requirement: MUST
text: >
  When the Client accepts both ECSON and plain JSON with the same
  preference, including a declaration that accepts any format, the Server
  MUST respond in ECSON if it supports ECSON. The Server MUST respond in
  plain JSON only when the Client does not accept ECSON, or prefers plain
  JSON to ECSON.
```

:::note[Rationale]
ECSON is the default because it keeps every value exact, and it is still valid JSON: a Client that does not know ECSON can parse the response and sees typed values as small objects, such as `{ "$date": "..." }`. A Client that needs plain values says so explicitly, by not accepting ECSON or by preferring plain JSON.
:::

:::caution
The Resource Representation of the Output and that of the Input are chosen separately. Accepting ECSON in the Output does not make the Server read the Input as ECSON: each Protocol labels the Input format (for example, the HTTP `Content-Type` header field), and an Input labeled as plain JSON is read as plain JSON (`REPR_PLAIN_JSON`).
:::

```yaml rule
code: META_PREFER_REPRESENTATION
requirement: MAY
text: >
  The Client MAY declare a return preference: `representation`, to receive
  the Resources affected by the operation, or `minimal`, to receive only
  the operation status.
```

```yaml rule
code: META_RES_DEFAULT
requirement: MUST
text: >
  Without a return preference, the Server MUST behave as if the Client
  declared `representation`.
```

```yaml rule
code: META_PREFER_STATUS
requirement: MUST
text: >
  With the `minimal` return preference, the Server MUST NOT send Resources
  when the operation succeeds, and MUST send only the error data (section
  3.4.4) when it fails.
```

:::note
The return preference follows the `return` preference of the HTTP `Prefer` header ([RFC 7240](https://www.rfc-editor.org/rfc/rfc7240)), defined here independently of HTTP. ECSON output is valid JSON, so the fallback to ECSON is readable by JSON-only Clients.
:::

### 3.4.2 Specification versions

```yaml rule
code: META_CRUD_SPECS
requirement: MUST
text: >
  The Server MUST declare the specifications it implements, the Base
  Specification and each extension, with the versions it supports for
  each, as [Semantic Versioning](https://semver.org/) versions, for
  example `base@0.3.0, async@0.2.0`.
```

```yaml rule
code: META_CRUD_REQUIRE
requirement: MAY
text: >
  The Client MAY declare the specifications it requires, each with a
  version range in the syntax of
  [node-semver ranges](https://github.com/npm/node-semver#ranges), for
  example `base@^0.3.0, async@~0.2.0`.
```

```yaml rule
code: META_CRUD_RANGE_MATCH
requirement: MUST
text: >
  When the Client declares required specifications, the Server MUST
  select, for each one, the highest version it supports that satisfies the
  range, and MUST declare the selected versions in the Output. If any
  required specification is not supported, or no supported version
  satisfies its range, the operation MUST fail with the `NEGOTIATION`
  error, listing the supported versions. A range that is not valid
  node-semver syntax MUST fail with the `INVALID_INPUT` error instead.
```

:::tip[Example]
A Server supports `base@0.3.0`, `base@0.4.1` and `async@0.2.0`. A Client requiring `base@^0.3.0, async@^0.2.0` gets `base@0.3.0` and `async@0.2.0` (under node-semver, `^0.3.0` means `>=0.3.0 <0.4.0`). A Client requiring `relationships@^0.2.0` gets the `NEGOTIATION` error.
:::

:::note[Rationale]
Each specification has its own version, so the Server declares the specifications it supports, and Clients negotiate versions with ranges only when they need to.
:::

### 3.4.3 General metadata

```yaml rule
code: META_MATCHED_COUNT
requirement: SHOULD
text: >
  Operations that take a Search Query SHOULD include a "Matched Count"
  Metadata field with the total number of Resources matched by the Search
  Query, regardless of pagination.
```

```yaml rule
code: META_MODIFIED_COUNT
requirement: SHOULD
text: >
  Write operations SHOULD include a "Modified Count" Metadata field with
  the number of Resources modified by the operation.
```

```yaml rule
code: META_CORRELATION_ID
requirement: SHOULD
text: >
  The Client SHOULD send a "Correlation ID" Metadata field with a new
  UUIDv7 in `uuid-hex` format. If the Client sends one, the Server MUST
  return the same value; otherwise, the Server SHOULD generate one and
  return it.
```

:::note
The Correlation ID lets Clients, Servers and intermediaries relate logs and traces of the same operation.
:::

### 3.4.4 Error handling

When an operation fails, the Server reports one of the error codes below. Each Protocol specification maps these codes to its own (for example, HTTP status codes or JSON-RPC error codes), so that Clients handle errors the same way over any Protocol.

| Code | Condition |
|---|---|
| `INVALID_INPUT` | The Subject or a Parameter is malformed, such as an invalid Resource ID (`ID_INVALID`), Search Query or field list, or malformed or combined pagination Parameters |
| `INVALID_PATCH` | A patch is malformed or cannot be applied |
| `NOT_FOUND` | The Resource or Collection does not exist (extensions may add targets, such as `view` or `operation`) |
| `CONFLICT` | A Resource ID sent by the Client already exists |
| `EXPECT_MISMATCH` | The number of matched Resources differs from the expected count sent by the Client |
| `UPSERT_DENIED` | The Resource does not exist and the Client denied its creation |
| `NEGOTIATION` | The Server does not accept the requested format or specification version, or cannot use a valid Resource ID sent by the Client (`RES_NO_IDS`) |
| `UNSUPPORTED` | The Server does not implement the requested operation, operator or feature |
| `STRICT_WARNINGS` | The Client declared the strict preference and the operation produced Warnings |
| `ACCESS_DENIED` | The Client is not allowed to perform the operation |
| `INTERNAL` | The Server or the Data source failed |

```yaml rule
code: RES_ERROR_DATA
requirement: MUST
text: >
  When an operation fails, the Server MUST send error data in the
  negotiated representation, with at least the error code from the table
  above (or from an extension) and a human-readable message (the `detail`
  member, in a Problem Details object). For
  `NOT_FOUND`, the error data SHOULD also include a `target` with the kind
  of missing element: `resource` or `collection`, or a target defined by an
  extension.
```

```yaml rule
code: ERROR_PROBLEM_DETAILS
requirement: SHOULD
text: >
  Error data SHOULD be a Problem Details object
  ([RFC 9457](https://www.rfc-editor.org/rfc/rfc9457)), with the error
  code in a `code` member and, for `NOT_FOUND`, the target in a `target`
  member. The `status` member SHOULD be present only when the Protocol has
  numeric status codes, such as HTTP.
```

```yaml rule
code: ERROR_PROTOCOL_MAPPING
requirement: MUST
text: >
  Every Protocol specification MUST map each error code of this
  specification and of the extensions it supports to an error of the
  Protocol, and MUST carry the error code of this specification in the
  error data.
```

```yaml rule
code: ERROR_EXTENSION_CODES
requirement: MAY
text: >
  Extensions MAY define additional error codes, which MUST NOT reuse the
  codes of this specification.
```

```yaml rule
code: ERROR_CUSTOM_CODES
requirement: MAY
text: >
  Servers MAY define their own error codes, which MUST be prefixed with a
  namespace and a `.` (for example `acme.QUOTA_EXCEEDED`).
```

```yaml rule
code: RES_ERROR_MORE_DATA
requirement: MAY
text: >
  Error data MAY include additional Fields, such as documentation URLs or
  tracing information.
```

:::tip[Example]
Over HTTP, a missing Resource is reported with the status `404 Not Found` and the error data `{ "type": "about:blank", "title": "Not Found", "status": 404, "detail": "Order 0190a5f2-... not found", "code": "NOT_FOUND", "target": "resource" }`; over MCP, with a tool result whose `isError` is `true` and whose `structuredContent` carries the same object, without `status`.
:::

:::note[Rationale]
Protocols have their own error codes, but a generic CRUD Client, such as a user interface or an AI agent, needs the same codes regardless of the Protocol. The Base Specification defines the conditions and their codes; each Protocol specification maps them.
:::

### 3.4.5 Warnings

```yaml rule
code: META_WARN
requirement: MAY
text: >
  The Server MAY report Warnings: conditions that do not prevent the
  operation, such as deprecations, quotas, ignored Parameters or reduced
  limits. Each Warning MUST have a code and a human-readable message.
```

```yaml rule
code: META_WARN_PREFERENCE
requirement: MUST
text: >
  The Client MAY declare a strict preference. When it does, the Server
  MUST fail any operation that would produce Warnings with the
  `STRICT_WARNINGS` error, reporting the Warnings in the error data.
  Without it, Warnings MUST NOT make an operation fail.
```

```yaml rule
code: META_WARN_PREFERENCE_EXCEPT
requirement: MAY
text: >
  The strict preference MAY list Warning codes that remain Warnings. When
  it does, the Server MUST report Warnings with a listed code without
  failing, and MUST fail with the `STRICT_WARNINGS` error any operation
  that would produce a Warning with another code. A Server that does not
  support the list MUST apply the strict preference to every Warning.
```

:::tip[Example]
A Client that accepts reduced limits, but no other Warning, declares the strict preference with the list `LIMIT_REDUCED`: a `LIMIT_REDUCED` Warning is reported and the operation succeeds, while any other Warning, such as `SCHEMA_VIOLATION`, makes it fail.
:::

```yaml rule
code: WARN_DATA
requirement: MAY
text: >
  Besides the code and the message, a Warning MAY include the members
  `parameter` (the name of a Parameter), `field` (a field path),
  `id` (a Resource ID) and `error` (an error code), as specified for each
  Warning code, and other members, such as documentation URLs.
```

```yaml rule
code: WARN_MEMBER_NAMES
requirement: MUST
since: 0.3.0
text: >
  The names of the members of a Warning other than the code and the
  message MUST be made only of lowercase ASCII letters, digits, `_` and
  `-`, starting with a letter, and MUST be the same in every Protocol,
  without conversion. Servers and extensions MUST NOT produce members with
  other names. Clients MUST ignore members whose names do not follow this
  rule. The values of the members are not restricted.
```

:::note[Rationale]
These names are also keys of HTTP Structured Fields ([RFC 9651, section 3.1.2](https://www.rfc-editor.org/rfc/rfc9651#section-3.1.2)), so the `Warning` header field carries every member under the same name used by the other Protocols (for example `doc_url`, never `docUrl`).
:::

| Code | Condition | Members |
|---|---|---|
| `PARAM_IGNORED` | A Parameter the Server does not recognize was ignored (`PARAM_CUSTOM_UNKNOWN`) | `parameter` |
| `LIMIT_REDUCED` | The Server reduced the `limit` sent by the Client (`PAGINATION_LIMIT_MAX`) | `parameter` |
| `ORDER_NOT_PRESERVED` | The Result is not in the order of the Subject (`RES_DETERMINISTIC_WRITES`) | |
| `ID_IGNORED` | A Resource ID in a replacement Resource was ignored (`SUB_NO_ID`) | `id` |
| `FIELD_IGNORED` | A reserved Field of an extension the Server does not implement was ignored (`FIELDS_RESERVED_UNSUPPORTED`) | `field` |
| `WRITE_FAILED` | A Resource was not written in a partial write (`WRITE_PARTIAL`) | `error`, `id` when known |
| `TYPE_DOWNGRADED` | A value was stored in its plain JSON form (`REPR_DOWNGRADE`) | `field` |
| `DEPRECATED` | The operation used a Parameter, format or feature that the Server will remove | `parameter` when it applies |
| `SORT_ARRAY_PATH` | A field path of the Sorting Parameter crosses an array without an index, so it sorts as a missing value (`SORTING_ARRAY_PATH`) | `field` |

```yaml rule
code: WARN_STANDARD_CODES
requirement: MUST
text: >
  For the conditions in the table above, the Server MUST use the Warning
  codes and members of the table.
```

```yaml rule
code: WARN_EXTENSION_CODES
requirement: MAY
text: >
  Extensions and Protocol specifications MAY define additional Warning
  codes, and MUST NOT reuse the codes of this specification.
```

```yaml rule
code: WARN_CUSTOM_CODES
requirement: MAY
text: >
  Servers MAY define their own Warning codes, which MUST be prefixed with
  a namespace and a `.` (for example `acme.QUOTA_LOW`).
```

```yaml rule
code: WARN_UNKNOWN_CODES
requirement: MUST
text: >
  Clients MUST accept Warnings with codes they do not know, and treat them
  as generic Warnings.
```

:::note
Quotas and other conditions that depend on each Server use custom codes (`WARN_CUSTOM_CODES`). A Client may keep some Warning codes as Warnings while every other code fails (`META_WARN_PREFERENCE_EXCEPT`).
:::

:::note
The strict preference follows the `handling=strict` preference of the HTTP `Prefer` header ([RFC 7240](https://www.rfc-editor.org/rfc/rfc7240)).
:::
