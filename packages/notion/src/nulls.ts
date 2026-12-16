// D285 (ruling 5 of 2026-12-14; S115, S116): how Notion's empty values and the model's `null` and missing Fields meet.
// Notion cannot tell an empty text from `""`, an empty multi_select from `[]`, an unset checkbox from `false`, nor an
// unset status from its default option. The convention lives here only, so a later ruling changes one file.
//
// - Reads: every Field property of the data source is read (`absentReadsAsNull` in the kit); an empty value reads as
//   the empty value of its type below, `null` for the types that distinguish it (number, select, date, url, email,
//   phone_number).
// - Writes: `null` is accepted only where Notion stores it as such (number, select, date, url, email, phone_number); a
//   `null` text, multi_select, checkbox or status is UNSUPPORTED (it would read back as something else). A Field the
//   Resource leaves out clears its property, which then reads back as the empty value of its type (`""`, `[]`, `false`,
//   the default status option), as a PostgreSQL column left out reads `null` (D231): the nature of the Data source,
//   under the author's ruling for `null` (open question 2 records the alternative, refusing the write).

import type { Property } from "./catalog.ts";
import { emptyRelation } from "./relations.ts";

/** D285: the value an empty property of `property` reads as. */
export function emptyReadsAs(property: Property): unknown {
  switch (property.type) {
    case "title":
    case "rich_text":
      return "";
    case "multi_select":
      return [];
    case "checkbox":
      return false;
    case "status":
      return property.defaultOption;
    case "relation":
      return emptyRelation(property); // D306
    default:
      return null;
  }
}

/** D285: whether `null` is stored and read back as `null` on `property`. */
export function storesNull(property: Property): boolean {
  switch (property.type) {
    case "number":
    case "select":
    case "date":
    case "url":
    case "email":
    case "phone_number":
      return true;
    default:
      return false;
  }
}

/** D285: the payload that clears `property` (what a Resource that leaves the Field out writes). */
export function clearedPayload(property: Property): Record<string, unknown> {
  switch (property.type) {
    case "title":
    case "rich_text":
      return { [property.type]: [] };
    case "multi_select":
      return { multi_select: [] };
    case "checkbox":
      return { checkbox: false };
    case "status":
      return { status: null }; // P8: reset to the default option
    case "relation":
      return { relation: [] };
    default:
      return { [property.type]: null };
  }
}
