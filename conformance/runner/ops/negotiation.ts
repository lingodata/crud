// Pure operations: content negotiation and specification versions (Base 3.4.1, 3.4.2).
import { formatSpecList, negotiateQueryFormat, negotiateRepresentation, negotiateSpecs, parseSpecList, UNQUERY_JSON, UNQUERY_SQL } from "@crud-api/core";
import type { Accepted, Representation } from "@crud-api/core";
import type { OperationHandler } from "../registry.ts";
import { inputOf, jsonOp } from "./util.ts";

/**
 * `negotiateRepresentation`: input `{ accept: [{ value, q }, ...] | null, supported? }` (`value` is `ecson`, `json` or
 * `*`; `supported` defaults to `["ecson", "json"]`); expect `"ecson"` or `"json"`. Error: `NEGOTIATION` with
 * `data.supported`.
 */
const negotiateRepresentationOp: OperationHandler = {
  run(input) {
    const i = inputOf(input, "negotiateRepresentation");
    const accepted = i.accept === null || i.accept === undefined ? undefined : (i.accept as Accepted[]);
    const supported = (i.supported ?? ["ecson", "json"]) as Representation[];
    return negotiateRepresentation(accepted, supported);
  },
};

/**
 * `negotiateQueryFormat`: input `{ declared: <media type> | null, supported? }` (`supported` defaults to the UnQuery JSON
 * and SQL media types); expect the media type of the chosen format. Error: `NEGOTIATION` with `data.supported`.
 */
const negotiateQueryFormatOp: OperationHandler = {
  run(input) {
    const i = inputOf(input, "negotiateQueryFormat");
    const declared = i.declared === null || i.declared === undefined ? undefined : String(i.declared);
    return negotiateQueryFormat(declared, (i.supported ?? [UNQUERY_JSON, UNQUERY_SQL]) as string[]);
  },
};

/**
 * `negotiateSpecs`: input `{ supported: { "<spec>": ["<version>", ...] }, require: <text> | null }` (`require` is the text
 * the Client sends, such as `base@^0.2.0, async@~0.1.0`); expect (JSON) the selected versions `{ "<spec>": "<version>" }`.
 * Errors: `NEGOTIATION` with `data.supported` (the supported versions of every spec) and `data.unsatisfied`;
 * `INVALID_INPUT` for a malformed `require`.
 */
const negotiateSpecsOp: OperationHandler = jsonOp((input) => {
  const i = inputOf(input, "negotiateSpecs");
  const required = i.require === null || i.require === undefined ? undefined : parseSpecList(String(i.require));
  return negotiateSpecs(i.supported as Record<string, string[]>, required);
});

/**
 * `formatSpecList`: input `{ specs: { "<spec>": "<version>" | ["<version>", ...] } }`; expect the text a Server declares
 * (`base@0.2.0, async@0.1.0`).
 */
const formatSpecListOp: OperationHandler = {
  run(input) {
    return formatSpecList(inputOf(input, "formatSpecList").specs as Record<string, string | string[]>);
  },
};

export const negotiationOps: Record<string, OperationHandler> = {
  negotiateRepresentation: negotiateRepresentationOp,
  negotiateQueryFormat: negotiateQueryFormatOp,
  negotiateSpecs: negotiateSpecsOp,
  formatSpecList: formatSpecListOp,
};
