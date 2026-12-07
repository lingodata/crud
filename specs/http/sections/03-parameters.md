---
spec: http
section: "3"
title: Query string
reviewed: 2026-11-30
---

# 3. Query string

The query string carries the Search Query and the Parameters of an operation. It follows the query string mapping of [UnQuery](https://github.com/lingodata/unquery) (UnQuery section 4): keys starting with `@` are control parameters, and other keys are conditions on Fields.

## 3.1 Control parameters

```yaml rule
code: HTTP_CONTROL_PARAMS
requirement: MUST
text: >
  Servers MUST accept the Parameters they support with the control
  parameter names and values in the table below.
```

| Parameter | Value | Implements |
|---|---|---|
| `@q` | a complete UnQuery filter, in JSON or SQL syntax | Base `SEARCH_QUERY_UNQUERY` |
| `@fields` | a field list (Base section 3.3.1) | Base `PROJECTION_FIELD_LIST` |
| `@sort` | a field list | Base `SORTING_FIELD_LIST` |
| `@page`, `@limit` | integers, `@page` from 1 and `@limit` from 1 | Base `PAGINATION_PAGE` |
| `@offset` | integer from 0 | Base `PAGINATION_OFFSET` |
| `@cursor` | the opaque cursor of the next page | Base `PAGINATION_CURSOR` |
| `@expand` | a field list of relationship Fields | Relationships `REL_EXPAND` (requires the Relationships extension) |
| `@derive` | `true` or `false` | Schema `SCHEMA_DERIVE` (requires the Schema extension, section 7) |

```yaml rule
code: HTTP_PARAM_VALUES
requirement: MUST
text: >
  Integers MUST be written in decimal and booleans as `true` or `false`.
  An invalid value MUST fail with the `INVALID_INPUT` error. A control
  parameter or Custom Parameter given more than once MUST fail with the
  `INVALID_INPUT` error, except `@q`, whose values are combined with
  `and`, as conditions are.
```

Preconditions, such as the expected match count and the denial of upserts, are header fields (section 4.8).

:::tip[Example]
`GET /orders?status=paid&total=>100&@sort=-createdAt&@fields=_id,total&@page=2&@limit=20`
:::

## 3.2 Custom parameters

```yaml rule
code: HTTP_CUSTOM_PARAMS
requirement: MUST
text: >
  Custom Parameters (Base section 3.3.3) MUST be written as `@` followed by
  their name, and their names MUST NOT be equal to the control parameters
  of this specification.
```

```yaml rule
code: HTTP_UNKNOWN_CONTROL
requirement: MUST
text: >
  A key starting with `@` that is neither a control parameter nor a
  Custom Parameter of the Server MUST be ignored and reported as a
  `PARAM_IGNORED` Warning (Base `PARAM_CUSTOM_UNKNOWN`); with the strict
  preference, the operation fails.
```

:::note
This is the handling that UnQuery `QS_CONTROL_UNKNOWN` leaves to the protocol. Custom Parameters keep the `@` prefix so that Servers can tell unknown ones apart from conditions and report them.
:::

## 3.3 View parameters

:::caution[Requires the Views extension]
This section applies only to Servers that support the [Views extension](/views/views/) (`views ^0.1.0`).
:::

```yaml rule
code: HTTP_VIEW_PARAMS
requirement: MUST
text: >
  In [`listByView`](/views/views/#14-execution-operation-listbyview), keys equal to a parameter declared by the View (Views
  `VIEW_PARAMS`) MUST be interpreted as View parameters, without a prefix,
  and excluded from filtering (UnQuery `QS_IGNORE_LIST`). Every other key
  follows section 3.1 and UnQuery.
```

```yaml rule
code: HTTP_VIEW_PARAM_VALUES
requirement: MUST
text: >
  View parameter values MUST be read from the query string as UnQuery
  values (UnQuery section 4) and then converted with the `params` schema
  of the View (Views `VIEW_PARAMS_CONVERT`). A View parameter given more
  than once in the query string MUST fail with `400` and the
  `INVALID_INPUT` error, as a repeated control parameter does
  (`HTTP_PARAM_VALUES`).
```

:::tip[Example]
`GET /orders/sales-by-month?year=2026&month=11&status=paid` runs the View `sales-by-month` with the parameters `year` and `month`, filtered by `status`.
:::

:::note
A declared View parameter takes precedence over a Field with the same name, as a View name takes precedence over a Resource ID (section 2.1). To filter by such a Field, use `@q`, for example `@q={"year":2025}`.
:::

## 3.4 Conditions on operations without a Search Query

```yaml rule
code: HTTP_CONDITIONS_BY_ID
requirement: MUST
text: >
  Conditions in the query string of operations without a Search Query
  (the endpoints on a single Resource, `/:collection/:id`, and `create`
  and `clone`) MUST be ignored and reported as a `CONDITION_IGNORED`
  Warning, with the key in `parameter`, and `@q` MUST be ignored and
  reported as a `PARAM_IGNORED` Warning; with the strict preference, the
  operation fails.
```

:::note
`CONDITION_IGNORED` is a Warning code of this specification (Base `WARN_EXTENSION_CODES`). It differs from `PARAM_IGNORED`: the ignored key is a condition on a Field, such as a tracking parameter, not an unknown control parameter.
:::

:::note[Rationale]
Single-Resource operations, `create` and `clone` have no Search Query, so conditions there are usually unrelated keys, such as tracking parameters (`utm_source`). Ignoring them keeps links working; the Warning lets Clients notice mistakes.
:::
