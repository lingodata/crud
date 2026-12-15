// Sequence cases (op `sequence`, D176, conformance README section 4): a list of steps run in order on one prepared case
// (one provider, one Server, one manual runner, one mutable clock), each compared as its op is, then the case's
// `expect.state`. The kit knows the engine steps (`execute`, `lookup`, `settle`, `clock`); the repository runner adds
// the Protocol steps (`http`, `mcp`) through `steps`, sharing the same prepared case.
import type { OperationLookupMeta, OperationState, Provider } from "@crud-api/core";
import { mergedMap, restoreResult } from "./assigned.ts";
import { check, compareError, ConformanceMismatch, show } from "./compare.ts";
import { compareExecution, executeRequest, prepareEngineCase } from "./engine.ts";
import type { EngineCaseOptions, PreparedEngineCase } from "./engine.ts";
import { matchesJson } from "./describe.ts";
import type { VectorCase, VectorError, VectorFile } from "./vectors.ts";

/** One step of a sequence case: `{ op, input?, expect?, error? }` (D176). */
export interface SequenceStep {
  readonly op: string;
  readonly input?: unknown;
  readonly expect?: unknown;
  readonly error?: VectorError;
}

/** What a step runner gets: the case, its file and the prepared case every step of the sequence shares. */
export interface SequenceContext {
  readonly testCase: VectorCase;
  readonly file: VectorFile;
  readonly prepared: PreparedEngineCase;
  /** Zero-based position of the step in the sequence. */
  readonly index: number;
  /**
   * One value per case and key, built on first use and shared by the later steps (the HTTP handler and the MCP layer
   * of the repository runner, with what they record, such as the outgoing callbacks).
   */
  once<T>(key: string, build: () => T): T;
}

/** Runs and compares one step; throws `ConformanceMismatch` when it does not match, an `Error` when the step is invalid. */
export type SequenceStepRunner = (step: SequenceStep, context: SequenceContext) => Promise<void>;

/** Options of `runSequenceCase`: the engine options plus the step runners besides (or instead of) the engine ones. */
export interface SequenceCaseOptions extends EngineCaseOptions {
  /** Step runners by `op`, merged over `ENGINE_STEPS` (the repository runner adds `http` and `mcp`). */
  readonly steps?: Readonly<Record<string, SequenceStepRunner>>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A Unix ms instant as ISO text (what a vector writes); anything else as it is. */
const isoOf = (value: unknown): unknown => (typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : value);

/** The members of `expect.state` a `lookup` step compares (D176); the others of the state are implementation-defined. */
const STATE_INSTANTS = ["expiresAt", "createdAt", "updatedAt", "completedAt"] as const;
const STATE_MEMBERS: ReadonlySet<string> = new Set(["status", "progress", "result", ...STATE_INSTANTS]);

/**
 * `expect.state` of a `lookup` step (D176), the protocol-neutral state as JSON: `status` always; `progress` (`{ done,
 * total? }`), the instants (`expiresAt`, `createdAt`, `updatedAt`, `completedAt`, ISO) and `result` when listed, `null`
 * meaning absent. `result` is an `execute` expectation: `{ result, meta }` for a success (ASYNC_POLL_SUCCESS), `{ error }`
 * for a failure (ASYNC_POLL_FAILURE).
 */
async function compareState(state: OperationState, expected: unknown, prepared: PreparedEngineCase): Promise<void> {
  if (!isRecord(expected) || typeof expected.status !== "string") throw new Error("lookup: expect.state must be an object with status");
  for (const key of Object.keys(expected)) {
    if (!STATE_MEMBERS.has(key)) throw new Error(`lookup: expect.state.${key} is not compared (one of ${[...STATE_MEMBERS].join(", ")})`);
  }
  check(state.status === expected.status, `state.status: expected ${JSON.stringify(expected.status)}, got ${JSON.stringify(state.status)}`);
  if (expected.progress !== undefined) {
    const got = state.progress ?? null;
    check(matchesJson(got, expected.progress), `state.progress: expected ${JSON.stringify(expected.progress)}, got ${JSON.stringify(got)}`);
  }
  for (const name of STATE_INSTANTS) {
    if (expected[name] === undefined) continue;
    const got = state[name] === undefined ? null : isoOf(state[name]);
    check(got === expected[name], `state.${name}: expected ${JSON.stringify(expected[name])}, got ${JSON.stringify(got)}`);
  }
  if (expected.result === undefined) return;
  if (expected.result === null) {
    check(state.result === undefined, `state.result: expected none, got ${show(state.result, prepared.descriptionOptions)}`);
    return;
  }
  const want = expected.result;
  if (!isRecord(want) || ("error" in want ? Object.keys(want).length !== 1 : !("result" in want)) || "state" in want || "accepted" in want) {
    throw new Error("lookup: expect.state.result must be { result, meta } or { error }");
  }
  check(state.result !== undefined, `state.result: expected ${JSON.stringify(want)}, got none (status ${state.status})`);
  try {
    const result = prepared.assignedIds === undefined ? state.result : restoreResult(state.result, mergedMap(prepared.assignedIds));
    await compareExecution(result, "error" in want ? { error: want.error as VectorError } : { expect: want }, prepared);
  } catch (mismatch) {
    if (!(mismatch instanceof ConformanceMismatch)) throw mismatch;
    throw new ConformanceMismatch(`state.result: ${mismatch.message}`);
  }
}

/** The lookup meta of a `lookup` step: `input.meta` with `principal` and `correlationId`, as JSON. */
function lookupMetaOf(value: unknown): OperationLookupMeta {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error("lookup: input.meta must be an object { principal?, correlationId? }");
  return value as OperationLookupMeta;
}

/**
 * The engine steps (D176): `execute` (input, `expect` and `error` as an `execute` case; `expect.accepted` for an operation
 * accepted to run asynchronously), `lookup` (`{ id, meta? }` through `server.operations.get`, compared with `expect.state`
 * or `error`), `settle` (runs the tasks the manual runner holds; nothing to compare on the engine side) and `clock`
 * (`input` an ISO 8601 instant: the case clock from then on).
 */
export const ENGINE_STEPS: Readonly<Record<"execute" | "lookup" | "settle" | "clock", SequenceStepRunner>> = Object.freeze({
  async execute(step: SequenceStep, { prepared }: SequenceContext): Promise<void> {
    const result = await executeRequest(prepared, step.input);
    await compareExecution(result, step, prepared);
  },

  async lookup(step: SequenceStep, { prepared }: SequenceContext): Promise<void> {
    const input = step.input;
    if (!isRecord(input) || typeof input.id !== "string") throw new Error("lookup: input must be { id, meta? }");
    const operations = prepared.server.operations;
    if (operations === null) throw new Error("lookup: the server has no execution hook (enable the async extension)");
    const outcome = await operations.get(input.id, lookupMetaOf(input.meta));
    if (!outcome.ok) {
      const failure = outcome.error;
      check(step.error !== undefined, `expected a state, got ${failure.code} (rule ${String(failure.rule)}, target ${String(failure.target)}): ${failure.message}`);
      compareError(failure, step.error);
      return;
    }
    check(step.error === undefined, `expected error ${step.error?.code}, got the state ${show({ ...outcome.state, result: undefined }, prepared.descriptionOptions)}`);
    const want = isRecord(step.expect) ? step.expect : {};
    await compareState(outcome.state, want.state, prepared);
  },

  async settle(step: SequenceStep, { prepared }: SequenceContext): Promise<void> {
    if (step.expect !== undefined) {
      if (!isRecord(step.expect)) throw new Error("settle: expect must be an object");
      const keys = Object.keys(step.expect);
      if (keys.length > 0) throw new Error(`settle: expect.${keys.join(", expect.")} need the Protocol steps of the repository runner`);
    }
    await prepared.runner.settle();
  },

  async clock(step: SequenceStep, { prepared }: SequenceContext): Promise<void> {
    if (typeof step.input !== "string") throw new Error("clock: input must be an ISO 8601 instant");
    prepared.setClock(step.input);
  },
});

/** The steps of a sequence case (`input`), checked for shape; throws an `Error` for an invalid case. */
export function sequenceSteps(testCase: Pick<VectorCase, "input">): SequenceStep[] {
  const steps = testCase.input;
  if (!Array.isArray(steps) || steps.length === 0) throw new Error("sequence: input must be a non-empty list of steps");
  for (const [i, step] of steps.entries()) {
    if (!isRecord(step) || typeof step.op !== "string") throw new Error(`sequence: step ${i + 1} must be an object with op`);
  }
  return steps as SequenceStep[];
}

/** Whether every step of a sequence case is an engine step (the provider kit runs only those, D176). */
export function engineOnlySequence(testCase: Pick<VectorCase, "input">): boolean {
  try {
    return sequenceSteps(testCase).every((step) => Object.hasOwn(ENGINE_STEPS, step.op));
  } catch {
    return true; // an invalid case is run, so that it fails with its reason
  }
}

/**
 * Runs a sequence case (D176): the case is prepared once (`prepareEngineCase`: fixtures, `options.provider`,
 * `options.server`, `options.clock`, `options.ids`, the manual runner), its steps run in order, each compared as its op
 * is, then `expect.state` (the Collections, as in an `execute` case; `@...` in the system storage with `system:
 * "separate"`). Resolves when the case passes; throws `ConformanceMismatch` (prefixed with the step) when it does not,
 * an `Error` when the case is invalid.
 */
export async function runSequenceCase(testCase: VectorCase, file: VectorFile, provider: Provider, options: SequenceCaseOptions = {}): Promise<void> {
  const steps = sequenceSteps(testCase);
  const runners: Readonly<Record<string, SequenceStepRunner>> = { ...ENGINE_STEPS, ...options.steps };
  for (const [i, step] of steps.entries()) {
    if (!Object.hasOwn(runners, step.op)) throw new Error(`sequence: step ${i + 1} has the op ${JSON.stringify(step.op)}, which this runner does not run`);
  }
  if (testCase.error !== undefined) throw new Error("sequence: a case has expect (with state only); errors belong to its steps");
  const want = isRecord(testCase.expect) ? testCase.expect : {};
  for (const key of Object.keys(want)) if (key !== "state" && key !== "ordered") throw new Error(`sequence: expect.${key}: the case's expect holds only state (and ordered)`);

  const prepared = await prepareEngineCase(testCase, file, provider, options);
  const memo = new Map<string, unknown>();
  const once = <T>(key: string, build: () => T): T => {
    if (!memo.has(key)) memo.set(key, build());
    return memo.get(key) as T;
  };
  for (const [index, step] of steps.entries()) {
    try {
      await (runners[step.op] as SequenceStepRunner)(step, { testCase, file, prepared, index, once });
    } catch (error) {
      const where = `step ${index + 1} (${step.op})`;
      if (error instanceof ConformanceMismatch) throw new ConformanceMismatch(`${where}: ${error.message}`);
      if (error instanceof Error) error.message = `${where}: ${error.message}`;
      throw error;
    }
  }
  await prepared.compareState(want.state, want.ordered === true, "expect.state");
}
