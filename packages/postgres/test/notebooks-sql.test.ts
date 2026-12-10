import { readFileSync } from "node:fs";
import { assert, harness } from "../../../test-support/harness.ts";
import { NOTEBOOKS_SQL, notebookPrefix, notebooksSql } from "./notebooks-sql.ts";

const { test } = harness(import.meta.url);

// D245: notebooks.sql is derived from the notebooks, so a vector change that adds a Field or a case shows up here,
// without a PostgreSQL server, instead of in the notebooks:postgres run only.
test("notebooks.sql is fresh (run `node --conditions=@crud-api/source packages/postgres/test/notebooks-sql.ts`)", () => {
  assert.equal(readFileSync(NOTEBOOKS_SQL, "utf8"), notebooksSql());
});

test("notebooks.sql names a case's table as the runtime names its Collection under the notebook's prefix", () => {
  assert.equal(notebookPrefix("base.http"), "nb-base");
  const sql = notebooksSql();
  assert.match(sql, /^-- base_001: GET \/:collection\/:id is get\nCREATE TABLE "nb-base-1-orders" \("_id" text COLLATE "C" PRIMARY KEY, "status" text, "total" float8, "_meta" crud_meta\);$/m);
  // Typed values of the fixtures get their D230 column; system Collections are the provider's (D241).
  assert.match(sql, /"at" timestamptz\(3\), "pattern" jsonb, "big" int8/);
  assert.doesNotMatch(sql, /CREATE TABLE "[^"]*@/);
});
