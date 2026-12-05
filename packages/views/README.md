# @crud-api/views

The [Views extension](https://lingodata.3gr.am/crud/views/) (`views 0.1.0`) of the CRUD API reference implementation: named, parameterized queries per Collection, served as the virtual Collection `<slug>/@views`.

ESM only, requires Node 24 or later (also runs on Bun and Deno). Apache-2.0.

This package is under construction: it currently holds the purpose-built Mustache renderer (`parseTemplate`, `renderText`, `renderSegments`) and the query encoders (`encodeJson`, `encodeSqlLiteral`, `exactTag`). The extension itself (`views()`) is added in the following releases of phase 10.
