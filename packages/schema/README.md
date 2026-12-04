# @crud-api/schema

The [Schema extension](https://lingodata.3gr.am/crud/schema/schema/) (`schema 0.1.0`) of the CRUD API reference implementation: a JSON Schema per Collection, with the ESType vocabulary and the `refCollection` and `dbType` keywords of the CRUD Schema vocabulary.

Work in progress: this version has the validator layer (`SchemaValidator`, `ajvValidator()`, the vocabulary meta-schema). The extension itself (`schema()`) is not published yet.

ESM only, requires Node 24 or later (also runs on Bun and Deno). Apache-2.0.
