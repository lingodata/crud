---
spec: views
section: "1"
title: Views
reviewed: 2026-11-30
---

# 1. Views

The **Views** extension defines Views (also called saved queries): named queries stored on the Server and executed by Clients. It is optional: Servers that do not implement it are not required to follow any rule in this document.

This extension requires the Base Specification `^0.4.0` and the Schema extension `^0.4.0` (and, through it, the Metadata extension `^0.2.0`).

A View is a "CRUD inside the CRUD": it has an identifier (its name), content (its definition) and a lifecycle of its own (created, modified and deleted). Views are managed with the operations of the Base Specification, as Resources of a reserved Collection, and executed with the `listByView` operation.

## 1.1 The `@views` Collections

```yaml rule
code: VIEW_COLLECTION
requirement: MUST
text: >
  For each Collection, the Server MUST expose its Views as Resources of a
  reserved Collection named `@views`, attached to that Collection, whose
  Resource IDs are the View names. Every operation of the Base
  Specification that the Server supports on Views MUST apply to `@views`,
  as specified in this document. `listByView` on a name that is not a
  Collection that can have Views, such as a reserved or system Collection
  (`orders/@views`, `@schema`), MUST fail with the `NOT_FOUND` error, with
  the `collection` target.
```

:::note
Each Protocol defines how the `@views` Collection of a Collection is addressed, for example `/orders/@views` in HTTP. Slugs never contain `@` (Base `COLLECTION_SLUG`), so `@views` cannot be the name of another Collection.
:::

```yaml rule
code: VIEW_SLUG
requirement: MUST
text: >
  Views of the same Collection MUST be uniquely identified by
  [Slugs](/base/terminology/#26-general-terminology).
```

```yaml rule
code: VIEW_ID_CONFLICT
requirement: MUST
text: >
  A View name MUST NOT be equal to a Resource ID of the same Collection.
  The Server MUST fail with the `CONFLICT` error when creating a View whose
  name is an existing Resource ID, or a Resource whose Resource ID is an
  existing View name.
```

:::note[Rationale]
Protocols may address Views and Resources with the same path pattern (for example, HTTP `GET /users/active`, where `active` is a View). Forbidding equal names keeps every Resource reachable. With UUIDv7 Resource IDs, collisions are practically impossible.
:::

```yaml rule
code: VIEW_READ
requirement: MUST
text: >
  The Server MUST support `get` and `list` on `@views`.
```

:::note
As for `@schema` (Schema section 1.1), a Server that filters `@views` in its own process may support fewer UnQuery operators there, and should leave out `regex` when it evaluates it with a backtracking engine; a Search Query with an operator it does not support fails as UnQuery `OPS_UNSUPPORTED_FAIL` says.
:::

```yaml rule
code: VIEW_WRITE_UNSUPPORTED
requirement: MUST
text: >
  A write operation on `@views` that the Server cannot perform, for
  example on a View defined in its configuration, MUST fail with the
  `UNSUPPORTED` error.
```

:::note
A Provider may store Views in the Data source itself, when the Data source has views of its own: for example a PostgreSQL view (`CREATE VIEW`) or a MongoDB view (`db.createView`) for a View without parameters.
:::

## 1.2 View Resources

:::tip[Example]
```json
{
  "_id": "sales-by-month",
  "description": "Paid orders per month of a year, optionally of one month",
  "queryFormat": "application/sql",
  "query": "SELECT date_trunc('month', created_at) AS month, count(*) AS orders, sum(total) AS total FROM orders WHERE status = 'paid' AND extract(year FROM created_at) = {{year}}{{#month}} AND extract(month FROM created_at) = {{month}}{{/month}} GROUP BY 1",
  "sort": "month",
  "params": {
    "type": "object",
    "properties": {
      "year": { "type": "integer" },
      "month": { "type": "integer", "minimum": 1, "maximum": 12 }
    },
    "required": ["year"]
  },
  "schema": {
    "type": "object",
    "properties": {
      "month": { "type": "string", "format": "date-time", "estype": "date" },
      "orders": { "type": "integer" },
      "total": { "type": "number" }
    }
  },
  "_meta": { "version": 2 }
}
```
:::

```yaml rule
code: VIEW_RESOURCE_FIELDS
requirement: MUST
text: >
  A View Resource MUST have the Field `_id`, with the View name, and MAY
  have the Fields `description`, `query`, `queryFormat`, `sort`, `fields`,
  `params` and `schema`, as specified in this section, besides `_meta`
  (Metadata extension).
```

```yaml rule
code: VIEW_QUERY
requirement: MUST
text: >
  `query` MUST be a Search Query in a format that `list` accepts (Base
  `SEARCH_QUERY_UNQUERY` and `SEARCH_QUERY_FORMATS`), including the native
  query language of the Data source, or a query in a native format the
  Server supports for Views only (`VIEW_QUERY_FORMAT`), written as a
  template (section 1.3). `query` MUST be a string or an object; a View
  written with another value, an array included, MUST fail with the
  `INVALID_INPUT` error. A View without `query` matches every Resource of
  the Collection, as `list` without a Search Query.
```

:::note
A native query whose JSON form is an array, such as a MongoDB aggregation pipeline, is written as a string template, with `queryFormat`.
:::

```yaml rule
code: VIEW_QUERY_FORMAT
requirement: MUST
text: >
  `queryFormat` MUST be the media type of the format of `query`. It MUST be
  present when `query` is a string, and defaults to the UnQuery JSON syntax
  (`application/vnd.unquery+json`) when `query` is an object. It MUST NOT
  be present without `query`: the Server MUST fail with the
  `INVALID_INPUT` error when a View is written with it. The Server MUST
  fail with the `NEGOTIATION` error when it does not support the format.
  A Server MAY support native formats for Views only, such as a query
  language that reshapes or aggregates rows, which a Search Query, a
  filter over Resources, cannot express. Such a format is not a Search
  Query format: a Search Query in it fails as in a format the Server
  does not support, and Protocols do not list it among the Search Query
  formats they advertise (HTTP `HTTP_ACCEPT_QUERY`).
```

:::note
A query in a native format runs with the Server's access to the Data source, so whoever can write a View reads what that access reads. A Server should support native formats only when configured to, with access limited to what Views may expose.
:::

```yaml rule
code: VIEW_QUERY_READ_ONLY
requirement: MUST NOT
since: 0.2.0
text: >
  A View query in a native format MUST NOT change data. The Server MUST
  refuse with the `UNSUPPORTED` error, when the View is written, a query
  it cannot guarantee to be read-only.
```

:::note
What a native View reads beyond the Resources of its Collection, such as other tables joined by a SQL query, is governed by the access control of the Data source, such as the grants of the database role that runs Views; the Server still authorizes each Client on the Collection of the View.
:::

```yaml rule
code: VIEW_SORT_FIELDS
requirement: MUST
text: >
  `sort` and `fields` MUST be field lists (Base section 3.3.1), applied as
  the Sorting and Projection Parameters of `list`. A Server that cannot
  apply `sort` to the items of the query of the View, such as a native
  query, MUST fail the execution with the `UNSUPPORTED` error. Without
  `sort` and without Sorting Parameter sent by the Client, the order of
  the native query is kept.
```

```yaml rule
code: VIEW_PARAMS
requirement: MUST
text: >
  `params` MUST be a JSON Schema of type `object`, in the format of the
  Schema extension (Schema `SCHEMA_DIALECT` and section 1.4), with one
  property per parameter. Parameter names MUST be
  [Slugs](/base/terminology/#26-general-terminology). `required` lists the required
  parameters, and `default` gives the value of an omitted parameter.
```

```yaml rule
code: VIEW_SCHEMA
requirement: MAY
text: >
  `schema` MAY describe each item of the Result of the View, as a JSON
  Schema in the format of the Schema extension. It is a hint for Clients:
  the Server MUST NOT fail an execution because an item does not conform
  to it.
```

:::note[Rationale]
A View may return items with other Fields than the Resources of its Collection, such as totals, so it has its own schema. The schema of the Collection (Schema extension) describes its Resources, not the Result of its Views.
:::

```yaml rule
code: VIEW_DEFINITION_VALIDATE
requirement: MUST
text: >
  When a View is written, the Server MUST validate `params` and `schema`
  against the meta-schema of their dialect and the vocabulary of the
  Schema extension (Schema `SCHEMA_META_SCHEMA`), and MUST fail with the
  `INVALID_INPUT` error when they are invalid.
```

:::note
A Server that refuses schemas whose recursion branches (Schema `SCHEMA_RECURSION_BRANCHING`) refuses them in `params` and `schema` as well, with the `INVALID_INPUT` error of this rule, since it validates the parameter values against `params`.
:::

## 1.3 Templates

A View is executed with the values of its parameters, which the Server inserts into `query` before running it. Templates follow [Mustache](https://github.com/mustache/spec), as specified by the Mustache specification, with one difference: values are encoded for the query format instead of being escaped as HTML.

```yaml rule
code: VIEW_TEMPLATE
requirement: MUST
text: >
  When `query` is a string, it MUST be a Mustache template, which the
  Server MUST render with the parameter values as data before executing
  the query. As the Mustache specification defines, a missing or `null`
  value interpolates nothing: the encoding of `VIEW_TEMPLATE_ENCODING`
  applies to the values that are inserted. A template that needs the
  value MUST guard it with a section. A Server MAY limit the nesting of sections and the size of a rendering
  (the text produced and the work done to produce it); it MUST then
  refuse a template over the nesting limit when the View is written, and
  fail `listByView` with the `INVALID_INPUT` error, before any query
  runs, when a rendering is over the limits.
```

:::note[Rationale]
A section over a list repeats its content for each item, and sections nested over the same list multiply the output, so a short template and a short list can render a query of unbounded size. For example, four nested sections over a list of 60 items insert 60 x 60 x 60 x 60 values.
:::

```yaml rule
code: VIEW_TEMPLATE_ENCODING
requirement: MUST
text: >
  Every interpolation tag, including the unescaped forms `{{{name}}}` and
  `{{&name}}`, MUST insert the value encoded for `queryFormat` instead of
  HTML-escaped: as a JSON value for the UnQuery JSON syntax, as a literal
  for the UnQuery SQL syntax, and as a parameter bound by the Data source
  when it supports bound parameters. The Server MUST NOT insert a value as
  raw text. A value that has no encoding for the query format MUST fail
  the execution with the `INVALID_INPUT` error before the query runs. In
  JSON formats (the UnQuery JSON syntax and native JSON formats), every
  plain object is such a value, also inside a list, since the format
  would read it as part of the query; typed values, such as a date, stay
  values. In the UnQuery SQL syntax, a non-empty list of scalars MUST be
  inserted as a parenthesized list of literals, but only where the
  grammar accepts a list: as the whole operand right after `IN` or
  `NOT IN`. A list in any other place, an empty list, a list that has a
  list or another value that is not a scalar as an item have no encoding.
  The definition of a native format MAY state that its object queries
  (`VIEW_TEMPLATE_OBJECT`) are not supported, for example because strings
  in it can be code, such as field paths, that a value inserted in place
  of a tag could not be told apart from. The execution of a View with an
  object query in such a format MUST fail with the `UNSUPPORTED` error
  before the query runs; its Views are written as string templates.
```

:::tip[Example]
In the UnQuery SQL syntax, with `statuses: ["paid", "sent"]`, the query `status IN {{statuses}}` renders `status IN ('paid', 'sent')`, while `status = {{statuses}}` and `status IN ({{statuses}})` fail with the `INVALID_INPUT` error.
:::

:::caution[Injection]
Parameter values come from Clients. Encoding them for the query format, or binding them as parameters of the Data source, is what prevents them from changing the query. Mustache libraries let implementations replace the HTML escape function for non-HTML formats.
:::

```yaml rule
code: VIEW_TEMPLATE_OBJECT
requirement: MUST
text: >
  When `query` is an object, in the UnQuery JSON syntax or a native JSON
  format whose definition does not exclude object queries
  (`VIEW_TEMPLATE_ENCODING`), each string that is exactly an interpolation
  tag, such as `"{{year}}"`, MUST be replaced by the parameter value with its
  type, which the Data source receives as a value. A tag whose parameter
  has no value MUST fail the execution with the `INVALID_INPUT` error,
  and the error data MAY include `parameter`; a `null` value is inserted
  as JSON `null`. Other strings MUST NOT be treated as templates.
```

:::tip[Example]
| `query` | With `year: 2026` and without `month` |
|---|---|
| `{ "year": "{{year}}", "status": "paid" }` | `{ "year": 2026, "status": "paid" }` |
| `"year = {{year}}{{#month}} AND month = {{month}}{{/month}}"` (UnQuery SQL) | `year = 2026` |
:::

:::note
Sections (`{{#name}}...{{/name}}`) include their content only when the parameter is set and not false, and repeat it for each item of a list. The false values are the missing parameter, `null`, `false` and the empty list, whatever the host language; `0` and `""` are set, so they render the section; inverted sections (`{{^name}}...{{/name}}`) include their content only when the parameter is missing or false. Partials have no source in a View: as the Mustache specification defines, a missing partial renders as an empty string.
:::

## 1.4 Execution: operation `listByView`

`listByView` is an operation of the `list` verb whose Subject is a View name.

```yaml rule
code: SUB_VIEW
requirement: MUST
text: >
  The Subject MUST include a View name as specified in section 1.1.
```

```yaml rule
code: SUB_SEARCH_QUERY_COMBO
requirement: MAY
text: >
  The Subject MAY also include a Search Query, combined with the View as
  specified in `VIEW_COMBO_QUERY`, and the values of the View parameters.
```

```yaml rule
code: RES_VIEW_NOT_FOUND
requirement: MUST
text: >
  If the View does not exist, the Server MUST fail the operation with the
  `NOT_FOUND` error, with the `view` target.
```

```yaml rule
code: VIEW_PARAMS_VALIDATE
requirement: MUST
text: >
  The Server MUST validate the parameter values against `params`, after
  applying the `default` values, and MUST fail with the `INVALID_INPUT`
  error when the Client supplies a parameter the View does not declare,
  omits a required parameter, or supplies an invalid value.
```

```yaml rule
code: VIEW_PARAMS_CONVERT
requirement: MUST
text: >
  Parameter values MUST be converted as specified by Schema
  `SCHEMA_VALUE_CONVERSION` and `SCHEMA_VALUE_NO_ESTYPE`, using the
  `params` schema.
```

The Result follows the Base rules for `list` (`RES_RESOURCES_FOUND`, `RES_NO_RESULTS`), and accepts every Parameter of `list`: the pagination, projection, sorting and custom Parameters, and those that extensions add to `list`. The Matched Count counts the items after the combination (after the Search Query sent by the Client and before pagination, aggregated rows included). The Search Query, Projection and Sorting Parameter are combined with the View as follows.

```yaml rule
code: VIEW_COMBO_QUERY
requirement: MAY
text: >
  A View MAY be combined with a Search Query. When combined, the Server
  MUST apply the Search Query to the items that the View returns, so that
  it only narrows the Result of the View. The Search Query sees only the
  Fields of those items: a path that the `fields` of the View do not keep
  MUST fail with the `UNSUPPORTED` error before reading (see
  `VIEW_COMBO_UNSUPPORTED`).
```

```yaml rule
code: VIEW_COMBO_FIELDS
requirement: MUST
text: >
  A Projection Parameter sent by the Client MUST only narrow the `fields`
  of the View: the Result has the Fields present in both.
```

```yaml rule
code: VIEW_COMBO_SORT
requirement: MUST
text: >
  A Sorting Parameter sent by the Client MUST be applied after the `sort`
  of the View, to order items that the View considers equal. It sees only
  the Fields of the items of the View: a path that the `fields` of the
  View do not keep MUST fail with the `UNSUPPORTED` error before reading
  (see `VIEW_COMBO_UNSUPPORTED`).
```

```yaml rule
code: VIEW_COMBO_UNSUPPORTED
requirement: MUST
text: >
  A Server that cannot combine a Search Query, a Projection or a Sorting
  Parameter with a View MUST fail with the `UNSUPPORTED` error. This
  includes a Search Query or Sorting Parameter on a path that the
  `fields` of the View do not keep: an include list that names neither
  the path nor an ancestor of it, or an exclude list that names the path,
  an ancestor or a descendant of it.
```

:::note
Pagination applies to the items after the combination. When the query of the View aggregates, a Search Query sent by the Client filters the aggregated items, as `HAVING` does in SQL. The filter and the sort of the View itself may use any Field.
:::

## 1.5 Aggregated results

```yaml rule
code: VIEW_AGGREGATED
requirement: MAY
text: >
  The query of a View MAY aggregate, when its format allows it, and return
  items computed from Resources, such as totals grouped by month, which
  are not Resources. Rules that apply to Resources and Resource IDs (such
  as `RES_WITH_IDS`) do not apply to items without a Resource ID.
```

:::tip[Example]
The View `sales-by-month` of section 1.2, with the parameter `year: 2026`, returns items such as `{ "month": { "$date": "2026-11-01T00:00:00.000Z" }, "orders": 412, "total": 15230.0 }`, ready to feed a chart.
:::

:::note[Rationale]
This extension defines no aggregation model: aggregation is written in the query itself, in the language of the Data source, such as `GROUP BY` with `date_trunc` in PostgreSQL or `$group` with `$dateTrunc` in MongoDB. This keeps Views independent of the Data source without imposing a new format. UnQuery only filters, so aggregated Views use a native query format.
:::

## 1.6 Errors

This extension adds the `view` target to the `NOT_FOUND` error code of the Base Specification, and reports invalid View definitions and parameters with its `INVALID_INPUT` error code.

:::note[Rationale]
Views are a CRUD inside the CRUD, with their own identity, content and lifecycle, which not every Server needs, so they are an extension.
:::

## 1.7 Out of scope

Materialized Views (stored results) and the presentation of Views (table, board, calendar, chart and other types of user interface) are left to future versions or extensions, such as a future `@ui` extension.
