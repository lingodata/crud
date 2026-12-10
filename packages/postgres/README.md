# @crud-api/postgres

The PostgreSQL provider of the [CRUD API](https://lingodata.3gr.am/crud/) reference implementation, in progress: it stores each Collection in a table of one PostgreSQL schema and each Field in a real typed column of the same name, never in a document column, and fails with `UNSUPPORTED` whatever a column cannot hold exactly. Usage, options, the value table and the conformance results come with the provider; until then this package only declares its conformance target (`conformance`).
