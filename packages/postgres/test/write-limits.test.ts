// D266: a row always fits the bound parameters of one statement; the check in `encodeRow` holds anyway.
import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError, ID_KEY, type Warning } from "@crud-api/core";
import { createCodec } from "@ecson/core";
import { catalogOf, type Column } from "../src/catalog.ts";
import { MAX_PARAMETERS } from "../src/sql.ts";
import { columnKind } from "../src/types.ts";
import { batchRows, encodeRow } from "../src/write.ts";

const { test } = harness(import.meta.url);
const codec = createCodec();

const text = (name: string, attnum: number): Column => Object.freeze({ name, attnum, typeOid: 25, typmod: -1, typeName: "text", notNull: false, writable: true, kind: Object.freeze(columnKind(25, -1, true)) });

test("D266: a row binding more parameters than one statement takes is UNSUPPORTED before any write; batches split between rows only", () => {
  const columns = [text("_id", 1), ...Array.from({ length: MAX_PARAMETERS }, (_, i) => text(`c${i}`, i + 2))];
  const catalog = catalogOf("s", "wide", columns, ["_id"], "wide_pkey", "f");
  const resource = Object.fromEntries([["_id", "a"], ...columns.slice(1).map((column) => [column.name, "v"])]);
  const warnings: Warning[] = [];
  assert.throws(
    () => encodeRow(resource, catalog, ID_KEY, new Set(), codec, warnings),
    (error: unknown) => error instanceof CrudError && error.code === "UNSUPPORTED" && error.rule === "REPR_NATIVE_STORAGE" && (error.data as { id?: string }).id === "a",
  );
  // One column fewer: the row fits, alone in its statement.
  const fits = encodeRow({ ...resource, [`c${MAX_PARAMETERS - 1}`]: null }, catalog, ID_KEY, new Set(), codec, warnings);
  assert.deepEqual(batchRows([fits, fits]).map((batch) => batch.length), [1, 1]);
});
