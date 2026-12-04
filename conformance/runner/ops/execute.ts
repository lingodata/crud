// Engine operations: `execute` (conformance README, sections 3, 4, 6 and 7) and `inspectNative` (native storage,
// REPR_NATIVE_STORAGE, D91), run by `runEngineCase` and `runInspectNativeCase` of `@crud-api/conformance` against a
// fresh `@crud-api/memory` provider built from the case's `options.provider`.
import { providerConfigOf, runEngineCase, runInspectNativeCase } from "@crud-api/conformance";
import { engineOptionsFor, memoryProviderFor } from "../memory-config.ts";
import type { OperationHandler } from "../registry.ts";

const executeOp: OperationHandler = {
  runCase: (testCase, file) => runEngineCase(testCase, file, memoryProviderFor(providerConfigOf(testCase)), engineOptionsFor(testCase)),
};

const inspectNativeOp: OperationHandler = {
  runCase: (testCase, file) => runInspectNativeCase(testCase, file, memoryProviderFor(providerConfigOf(testCase)), engineOptionsFor(testCase)),
};

export const executeOps: Record<string, OperationHandler> = { execute: executeOp, inspectNative: inspectNativeOp };
