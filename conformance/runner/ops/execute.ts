// Engine operation: `execute` (conformance README, sections 3, 4, 6 and 7), run by `runEngineCase` of
// `@crud-api/conformance` against a fresh `@crud-api/memory` provider built from the case's `options.provider`.
import { providerConfigOf, runEngineCase } from "@crud-api/conformance";
import { memoryProviderFor } from "../memory-config.ts";
import type { OperationHandler } from "../registry.ts";

const executeOp: OperationHandler = {
  runCase: (testCase, file) => runEngineCase(testCase, file, memoryProviderFor(providerConfigOf(testCase))),
};

export const executeOps: Record<string, OperationHandler> = { execute: executeOp };
