# Only for tests, examples and prototypes: no persistence

`@crud-api/memory` is the in-memory provider of the CRUD API reference implementation. It keeps every Resource in the process memory and loses all data when the process ends: use it for tests, examples and prototypes, never to keep real data. It implements the whole provider contract of `@crud-api/core`, so it also serves as the reference the other providers are compared against. This package is a skeleton: the provider arrives in the next tasks, and for now it only exports the conformance declaration.

ESM only, requires Node 24 or later (also runs on Bun and Deno). Apache-2.0.
