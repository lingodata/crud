// Pure operations of the Metadata extension: `metaHash` (META_DOC_HASH, D119).
import { metaHash } from "@crud-api/metadata";
import type { Resource } from "@crud-api/core";
import { createCodec } from "@ecson/core";
import { fromDescription } from "@crud-api/conformance";
import type { OperationHandler } from "../registry.ts";
import { compareJson, inputOf } from "./util.ts";

const codec = createCodec();

/** `metaHash`: input `{ resource }` (description language); expect the hash text (`_id` and `_meta` left out). */
const metaHashOp: OperationHandler = {
  run(input) {
    const i = inputOf(input, "metaHash");
    return metaHash(fromDescription(i.resource, { codec }) as Resource, codec);
  },
  compare: compareJson,
};

export const metadataOps: Record<string, OperationHandler> = { metaHash: metaHashOp };
