import type { OperationHandler } from "../registry.ts";
import { errorWarningOps } from "./errors-warnings.ts";
import { executeOps } from "./execute.ts";
import { fieldListOps } from "./field-lists.ts";
import { httpHeaderOps } from "./http-headers.ts";
import { httpOps } from "./http.ts";
import { idOps } from "./ids.ts";
import { mcpOps } from "./mcp.ts";
import { metadataOps } from "./metadata.ts";
import { negotiationOps } from "./negotiation.ts";
import { paginationOps } from "./pagination.ts";
import { patchOps } from "./patch.ts";
import { searchQueryOps } from "./search-query.ts";
import { sequenceOps } from "./sequence.ts";
import { sortingOps } from "./sorting.ts";

/**
 * Operation handlers contributed by the files of this directory (one file per group of
 * operations). Later tasks add `import { ... } from "./<file>.ts"` and spread them here.
 */
export const ops: Record<string, OperationHandler> = {
  ...fieldListOps,
  ...sortingOps,
  ...negotiationOps,
  ...errorWarningOps,
  ...patchOps,
  ...idOps,
  ...paginationOps,
  ...searchQueryOps,
  ...executeOps,
  ...httpHeaderOps,
  ...httpOps,
  ...mcpOps,
  ...metadataOps,
  ...sequenceOps,
};
