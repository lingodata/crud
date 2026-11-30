---
spec: schema
section: "2"
title: References
reviewed: 2026-11-30
---

# 2. References

## 2.1 Normative references

- [RFC 2119](https://www.rfc-editor.org/rfc/rfc2119) and [RFC 8174](https://www.rfc-editor.org/rfc/rfc8174): requirement level key words (BCP 14)
- [JSON Schema 2020-12: Core](https://json-schema.org/draft/2020-12/json-schema-core) (sections 6.5, extending JSON Schema; 8.1.2, `$vocabulary`; 12, output formatting) and [Validation](https://json-schema.org/draft/2020-12/json-schema-validation)
- [CRUD API Base Specification](/base/overview/) `^0.2.0` and [Resource Metadata Extension](/metadata/metadata/) `^0.1.0`
- [ECSON](https://github.com/lingodata/ecson) `^0.2.0`, including its References type set
- [ESType](https://github.com/lingodata/estype) `^0.1.0`: the `estype` keyword and schema compilation

## 2.2 Informative references

- [`draft-ietf-jsonschema-json-schema`](https://datatracker.ietf.org/doc/draft-ietf-jsonschema-json-schema/), the IETF work to publish JSON Schema as a standard
- [MongoDB schema validation](https://www.mongodb.com/docs/manual/core/schema-validation/) (`$jsonSchema`, `validationAction`), an example of optional validation per collection
- [OData CSDL JSON 4.01](https://docs.oasis-open.org/odata/odata-csdl-json/v4.01/odata-csdl-json-v4.01.html) (`$metadata`), [OpenAPI 3.2](https://spec.openapis.org/oas/v3.2.1.html), [PostgREST OpenAPI](https://docs.postgrest.org/en/stable/references/api/openapi.html), [Airtable base schema](https://airtable.com/developers/web/api/get-base-schema) and [Notion data sources](https://developers.notion.com/reference/retrieve-a-data-source): other ways APIs expose the schema of their data
