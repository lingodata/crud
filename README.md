# CRUD API

Specifications of the **CRUD API**, part of the **LingoData** family of open specifications for data interoperability: a single protocol to create, read, update and delete data in any source, over HTTP and MCP, using [ECSON](https://github.com/lingodata/ecson) for values, [UnQuery](https://github.com/lingodata/unquery) for filters and [ESType](https://github.com/lingodata/estype) for types in schemas.

Site: https://lingodata.3gr.am

## Specs

Each spec lives in `specs/<name>/` (Markdown + YAML, one file per section in `sections/`, metadata in `spec.yaml`). It is the source of truth; the site is generated from here.

- `base/`: CRUD API Base, the data model, the operations and the general rules.
- Extensions:
  - `async/`: asynchronous operations.
  - `metadata/`: metadata of Collections and Resources.
  - `relationships/`: relationships between Resources.
  - `schema/`: Collection schemas (JSON Schema with the ESType vocabulary).
  - `views/`: Views, stored queries with parameters.
- Protocols:
  - `http/`: the CRUD API over HTTP.
  - `mcp/`: the CRUD API over the Model Context Protocol.

Rule format: ` ```yaml rule ` blocks with `code`, `requirement` (RFC 2119 and RFC 8174 keywords) and `text`.

## License

Apache 2.0. Copyright 2026 Gustavo Gondim. See [LICENSE](LICENSE).
