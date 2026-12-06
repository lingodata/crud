// Sequence cases (op `sequence`, D176, conformance README section 4): steps run in order on one prepared case by
// `runSequenceCase` of `@crud-api/conformance`, against a fresh `@crud-api/memory` provider built from the case's
// `options.provider`. The kit runs the engine steps (`execute`, `lookup`, `settle`, `clock`); the Protocol steps
// (`http`, `mcp`) are runner-only and join `protocolSteps`, sharing the prepared case (`SequenceContext.once` builds the
// HTTP handler and the MCP layer once per case).
import { providerConfigOf, runSequenceCase } from "@crud-api/conformance";
import type { SequenceStepRunner } from "@crud-api/conformance";
import { engineOptionsFor, memoryProviderFor } from "../memory-config.ts";
import type { OperationHandler } from "../registry.ts";
import { httpStep, settleStep } from "./http.ts";
import { mcpStep } from "./mcp.ts";

/**
 * The step runners the repository runner adds to the engine ones, by `op`: `http` and `mcp`, and a `settle` that wraps
 * the engine's to compare the recorded callbacks (`expect.callbacks`, `expect.delays`).
 */
export const protocolSteps: Record<string, SequenceStepRunner> = { http: httpStep, mcp: mcpStep, settle: settleStep };

const sequenceOp: OperationHandler = {
  runCase: (testCase, file) => runSequenceCase(testCase, file, memoryProviderFor(providerConfigOf(testCase)), { ...engineOptionsFor(testCase), steps: protocolSteps }),
};

export const sequenceOps: Record<string, OperationHandler> = { sequence: sequenceOp };
