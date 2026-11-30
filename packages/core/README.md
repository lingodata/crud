# @crud-api/core

Core of the **CRUD API** reference implementation: the data model, the `createCrudServer` engine, the provider contract, field lists, projection, sorting, pagination, patch engines, negotiation and the conformance declaration. It knows no data source and does no I/O; providers (such as `@crud-api/memory`) and protocol adapters plug into it. This package is a skeleton: the modules arrive in the next tasks, and for now it only exports the conformance declaration.

ESM only, requires Node 24 or later (also runs on Bun and Deno). Apache-2.0.
