# Changelog

- 2026-11-30: CRUD API specs (Base, Async, Metadata, Relationships, Schema, Views, HTTP and MCP) published in the LingoData family repository, reviewed and approved by the author, under Apache 2.0.
- 2026-11-30: README translated from Portuguese to English; the specs were already in English.
- 2026-11-30: design of the reference implementation and conformance kit ([session summary](docs/changelog/2026-11-30-reference-implementation-design.md)).
- 2026-11-30: spec gaps that existing rules or principles already answered written into the specs: Schema in the HTTP and MCP supported ranges, HTTP success status codes and Upserted metadata (`HTTP_SUCCESS_STATUS`, `HTTP_UPSERTED`, MCP `upserted` key), MCP error metadata (`MCP_ERROR_META`), strict writes (`WRITE_ATOMIC_STRICT`, `WRITE_STRICT_LATE_WARNINGS`), `If-Match` on a missing Resource (`HTTP_IF_MATCH_MISSING`), non-atomic schema changes (`SCHEMA_SOURCE_APPLY`), MCP Custom Parameters (`MCP_ARGS_CUSTOM`) and a total sort order between types aligned with UnQuery (`SORTING_TYPES`, `SORTING_SAME_TYPE`).
