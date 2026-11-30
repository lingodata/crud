import type { OperationHandler } from "../registry.ts";

/**
 * Operation handlers contributed by the files of this directory (one file per group of
 * operations). Later tasks add `import { ... } from "./pure.ts"` and spread them here.
 */
export const ops: Record<string, OperationHandler> = {};
