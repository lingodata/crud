// The table of operations the repository runner knows. The comparisons live in `@crud-api/conformance`.
import type { VectorCase, VectorFile } from "@crud-api/conformance";
import { ops } from "./ops/index.ts";

/**
 * Runs the operation `testCase.op` for one case, in one of two ways:
 * - `run` returns the actual output (compared by the runner with `compare`, default `compareExpect` of
 *   `@crud-api/conformance`), or throws the failure (compared with `compareError`);
 * - `runCase` runs and compares the whole case itself (engine cases, `runEngineCase`), resolving when it passes.
 */
export interface OperationHandler {
  run?(input: unknown, options: Record<string, unknown> | undefined, testCase: VectorCase, file: VectorFile): unknown | Promise<unknown>;
  /**
   * Optional: how the output of `run` is compared with `testCase.expect` (default: `compareExpect`, the described
   * value).
   */
  compare?(actual: unknown, expected: unknown, testCase: VectorCase, file: VectorFile): void | Promise<void>;
  runCase?(testCase: VectorCase, file: VectorFile): Promise<void>;
}

/** Registered operations by `op` name; the files of `ops/` fill it. */
export const operations: Record<string, OperationHandler> = { ...ops };
