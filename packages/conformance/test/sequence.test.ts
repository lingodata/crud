import { assert, harness } from "../../../test-support/harness.ts";
import { ConformanceMismatch, ENGINE_STEPS, engineOnlySequence, prepareEngineCase, runEngineCase, runSequenceCase, toDescription } from "@crud-api/conformance";
import type { SequenceStepRunner, VectorCase, VectorFile } from "@crud-api/conformance";
import type { Extension, OperationState } from "@crud-api/core";
import { createMemoryProvider } from "@crud-api/memory";

const { describe, test } = harness(import.meta.url);

const file: VectorFile = { format: 1, spec: "@crud-api/async", specVersion: "0.1.0", title: "sequence tests", cases: [] };

const item = (id: string, extra: Record<string, unknown> = {}) => ({ type: "object", value: { _id: id, ...extra } });
const NOW = "2026-12-05T12:00:00.000Z";
const DAY_LATER = "2026-12-06T12:00:00.000Z";
const OP_ID = "01a24613-4e00-7000-8000-000000000001";

function caseOf(partial: Partial<VectorCase>): VectorCase {
  return {
    name: "case",
    rule: "ASYNC_POLL_SUCCESS",
    op: "sequence",
    input: [],
    fixtures: { items: [item("a", { n: 1 })] },
    options: { clock: NOW, server: { extensions: [{ extension: "async", options: { operationIds: [OP_ID] } }] } },
    expect: {},
    ...partial,
  };
}

const listAsync = { operation: "list", collection: "items", meta: { async: "prefer", correlationId: "c1" } };
const accept = { op: "execute", input: listAsync, expect: { accepted: { status: "pending", expiresAt: DAY_LATER, id: OP_ID }, meta: { correlationId: "c1" } } };
const listResult = { result: [item("a", { n: 1 })], meta: { matchedCount: 1, correlationId: "c1" } };
const anyOf = (...names: string[]) => Object.fromEntries(names.map((name) => [name, { type: "match", kind: "any" }]));
const mismatch = (pattern: RegExp) => (e: unknown) => e instanceof ConformanceMismatch && pattern.test(e.message);

describe("the async extension in the kit (D176)", () => {
  test("async is built by name with a manual runner: an accepted execute case passes and nothing runs until settled", async () => {
    const testCase: VectorCase = {
      ...caseOf({}),
      op: "execute",
      options: { clock: NOW, server: { extensions: ["async"] } },
      input: listAsync,
      expect: { accepted: { status: "pending", expiresAt: DAY_LATER }, meta: { correlationId: "c1" } },
    };
    await runEngineCase(testCase, file, createMemoryProvider());
    const prepared = await prepareEngineCase(testCase, file, createMemoryProvider());
    const result = await prepared.server.execute({ operation: "list", collection: "items", meta: { async: "prefer" } });
    assert.ok(result.ok && result.accepted !== undefined);
    assert.equal(prepared.runner.size, 1);
    await prepared.runner.settle();
    assert.equal(prepared.runner.size, 0);
  });

  test("an accepted result against a synchronous expectation, and the reverse, are mismatches", async () => {
    const base: VectorCase = { ...caseOf({}), op: "execute", input: listAsync, expect: listResult };
    await assert.rejects(runEngineCase(base, file, createMemoryProvider()), mismatch(/expected a synchronous result, got an operation accepted/));
    const sync: VectorCase = { ...base, input: { operation: "list", collection: "items" }, expect: { accepted: { status: "pending" } } };
    await assert.rejects(runEngineCase(sync, file, createMemoryProvider()), mismatch(/expected the operation to be accepted/));
    const wrongExpiry: VectorCase = { ...base, expect: { accepted: { status: "pending", expiresAt: NOW }, meta: {} } };
    await assert.rejects(runEngineCase(wrongExpiry, file, createMemoryProvider()), mismatch(/accepted\.expiresAt: expected "2026-12-05T12:00:00.000Z", got "2026-12-06T12:00:00.000Z"/));
    const wrongId: VectorCase = { ...base, expect: { accepted: { status: "pending", id: "01a24613-4e00-7000-8000-000000000009" }, meta: {} } };
    await assert.rejects(runEngineCase(wrongId, file, createMemoryProvider()), mismatch(/accepted\.id/));
    const unknownMember: VectorCase = { ...base, expect: { accepted: { status: "pending", progress: null }, meta: {} } };
    await assert.rejects(runEngineCase(unknownMember, file, createMemoryProvider()), /only status, expiresAt and id are compared/);
  });

  test("an Operation ID that is not a UUIDv7 in uuid-hex fails whatever the case lists (ASYNC_OPERATION_ID)", async () => {
    const state = (id: string): OperationState => ({ id, status: "pending", operation: "list", collection: "items", createdAt: 0, updatedAt: 0 });
    const fake = (id: string): Extension => ({
      name: "fake",
      spec: "@test/fake",
      versions: ["0.1.0"],
      execution: { support: () => "both", accept: async () => state(id), get: async () => state(id), watch: () => () => {} },
    });
    const testCase = (id: string): VectorCase => ({ ...caseOf({}), op: "execute", input: listAsync, options: {}, expect: { accepted: { status: "pending" }, meta: {} } });
    await runEngineCase(testCase(OP_ID), file, createMemoryProvider(), { extensions: [fake(OP_ID)] });
    await assert.rejects(runEngineCase(testCase("x"), file, createMemoryProvider(), { extensions: [fake("01A24613-4E00-7000-8000-000000000001")] }), mismatch(/is not a UUIDv7 in uuid-hex/));
  });

  test("options: operationIds in order (running out is a bug of the case), owner: true, unknown options refused", async () => {
    const twice: VectorCase = caseOf({ input: [accept, { ...accept, expect: { accepted: { status: "pending" }, meta: {} } }] });
    // With `prefer`, the failed accept falls back to a synchronous run (D167 item 4); the reported cause still names the bug.
    await assert.rejects(runSequenceCase(twice, file, createMemoryProvider()), mismatch(/step 2 \(execute\): expected the operation to be accepted.*reported: .*operationIds: the case accepts more operations than it lists IDs/));
    const required = { ...accept, input: { ...listAsync, meta: { ...listAsync.meta, async: "require" } } };
    const twiceRequired: VectorCase = caseOf({ input: [required, { ...required, expect: { accepted: { status: "pending" }, meta: {} } }] });
    await assert.rejects(runSequenceCase(twiceRequired, file, createMemoryProvider()), mismatch(/step 2 \(execute\): expected success, got INTERNAL.*operationIds: the case accepts more operations than it lists IDs/));
    const owned = caseOf({
      options: { clock: NOW, server: { extensions: [{ extension: "async", options: { operationIds: [OP_ID], owner: true } }] } },
      input: [
        { ...accept, input: { ...listAsync, meta: { ...listAsync.meta, principal: "ana" } } },
        { op: "lookup", input: { id: OP_ID, meta: { principal: "bob" } }, error: { rule: "ASYNC_PROTOCOL_LOOKUP", code: "NOT_FOUND", target: "operation" } },
        { op: "lookup", input: { id: OP_ID, meta: { principal: "ana" } }, expect: { state: { status: "pending" } } },
      ],
    });
    await runSequenceCase(owned, file, createMemoryProvider());
    const withOption = (options: Record<string, unknown>) => caseOf({ options: { server: { extensions: [{ extension: "async", options }] } }, input: [accept] });
    await assert.rejects(runSequenceCase(withOption({ wat: 1 }), file, createMemoryProvider()), /async has no option "wat"/);
    await assert.rejects(runSequenceCase(withOption({ owner: "ana" }), file, createMemoryProvider()), /async owner must be true/);
    await assert.rejects(runSequenceCase(withOption({ operationIds: "x" }), file, createMemoryProvider()), /operationIds must be a list of UUIDs/);
    await assert.rejects(runSequenceCase(withOption({ retention: 0 }), file, createMemoryProvider()), /retention must be a positive integer/);
  });

  test("a kit-given async instance is not reused: every case builds its own with its manual runner", async () => {
    const testCase: VectorCase = { ...caseOf({}), op: "execute", options: { clock: NOW, server: { extensions: ["async"] } }, input: listAsync, expect: { accepted: { status: "pending" }, meta: {} } };
    const given: Extension = { name: "async", spec: "async", versions: ["0.1.0"] };
    await runEngineCase(testCase, file, createMemoryProvider(), { extensions: [given] });
  });
});

describe("runSequenceCase (D176)", () => {
  test("accept, lookup pending, settle, lookup with the synchronous result, clock past expiresAt, lookup NOT_FOUND; then expect.state", async () => {
    const testCase = caseOf({
      input: [
        accept,
        { op: "lookup", input: { id: OP_ID }, expect: { state: { status: "pending", expiresAt: DAY_LATER, result: null, progress: null } } },
        { op: "settle" },
        { op: "lookup", input: { id: OP_ID }, expect: { state: { status: "succeeded", createdAt: NOW, completedAt: NOW, expiresAt: DAY_LATER, result: listResult } } },
        { op: "clock", input: DAY_LATER },
        { op: "lookup", input: { id: OP_ID }, error: { rule: "ASYNC_RETENTION", code: "NOT_FOUND", target: "operation" } },
      ],
      expect: { state: { items: [item("a", { n: 1 })] } },
    });
    await runSequenceCase(testCase, file, createMemoryProvider());
  });

  test("a failed operation's state carries the error a synchronous run returns (lookup result { error })", async () => {
    const testCase = caseOf({
      input: [
        { op: "execute", input: { operation: "create", collection: "items", resources: [item("a", { n: 2 })], meta: { async: "require" } }, expect: { accepted: { status: "pending" }, meta: {} } },
        { op: "settle", expect: {} },
        { op: "lookup", input: { id: OP_ID }, expect: { state: { status: "failed", result: { error: { rule: "RES_CONFLICT", code: "CONFLICT" } } } } },
      ],
      expect: { state: { items: [item("a", { n: 1 })] } },
    });
    await runSequenceCase(testCase, file, createMemoryProvider());
    const wrong = caseOf({ input: [...(testCase.input as unknown[]).slice(0, 2), { op: "lookup", input: { id: OP_ID }, expect: { state: { status: "failed", result: listResult } } }] });
    await assert.rejects(runSequenceCase(wrong, file, createMemoryProvider()), mismatch(/^step 3 \(lookup\): state\.result: expected success, got CONFLICT/));
  });

  test("mismatches name the step; the case's expect.state is compared after the last step", async () => {
    const pending = caseOf({ input: [accept, { op: "lookup", input: { id: OP_ID }, expect: { state: { status: "succeeded" } } }] });
    await assert.rejects(runSequenceCase(pending, file, createMemoryProvider()), mismatch(/^step 2 \(lookup\): state\.status: expected "succeeded", got "pending"/));
    const unknownId = caseOf({ input: [{ op: "lookup", input: { id: OP_ID }, expect: { state: { status: "pending" } } }] });
    await assert.rejects(runSequenceCase(unknownId, file, createMemoryProvider()), mismatch(/^step 1 \(lookup\): expected a state, got NOT_FOUND \(rule ASYNC_PROTOCOL_LOOKUP, target operation\)/));
    const notFound = caseOf({ input: [accept, { op: "lookup", input: { id: OP_ID }, error: { rule: "ASYNC_PROTOCOL_LOOKUP", code: "NOT_FOUND" } }] });
    await assert.rejects(runSequenceCase(notFound, file, createMemoryProvider()), mismatch(/^step 2 \(lookup\): expected error NOT_FOUND, got the state/));
    const state = caseOf({ input: [accept], expect: { state: { items: [] } } });
    await assert.rejects(runSequenceCase(state, file, createMemoryProvider()), mismatch(/^expect\.state\.items: expected \[\]/));
  });

  test("invalid cases and steps are errors, not mismatches", async () => {
    const rejects = (partial: Partial<VectorCase>, pattern: RegExp) => assert.rejects(runSequenceCase(caseOf(partial), file, createMemoryProvider()), (e: unknown) => !(e instanceof ConformanceMismatch) && e instanceof Error && pattern.test(e.message));
    await rejects({ input: [] }, /non-empty list of steps/);
    await rejects({ input: [{ op: "http", input: {}, expect: {} }] }, /step 1 has the op "http", which this runner does not run/);
    await rejects({ input: [accept], expect: { result: [] } }, /holds only state/);
    await rejects({ input: [{ op: "clock", input: "later" }] }, /^step 1 \(clock\): clock must be an ISO 8601 instant/);
    await rejects({ input: [{ op: "clock", input: 1 }] }, /^step 1 \(clock\): clock: input must be an ISO 8601 instant/);
    await rejects({ input: [{ op: "lookup", input: { id: 1 } }] }, /lookup: input must be \{ id, meta\? \}/);
    await rejects({ input: [accept, { op: "lookup", input: { id: OP_ID }, expect: { state: { status: "pending", owner: "x" } } }] }, /expect\.state\.owner is not compared/);
    await rejects({ input: [accept, { op: "settle", expect: { callbacks: [] } }] }, /^step 2 \(settle\): settle: expect\.callbacks need the Protocol steps of the repository runner/);
    await rejects({ options: { clock: NOW }, input: [{ op: "lookup", input: { id: OP_ID }, expect: { state: { status: "pending" } } }] }, /the server has no execution hook/);
  });

  test("the clock step moves the Server's clock: a later accept has a later expiresAt", async () => {
    const second = "01a24613-4e00-7000-8000-000000000002";
    const testCase = caseOf({
      options: { clock: NOW, server: { extensions: [{ extension: "async", options: { operationIds: [OP_ID, second], retention: 60_000 } }] } },
      input: [
        { op: "clock", input: "2026-12-05T13:00:00Z" },
        { ...accept, expect: { accepted: { status: "pending", expiresAt: "2026-12-05T13:01:00.000Z", id: OP_ID }, meta: {} } },
      ],
    });
    await runSequenceCase(testCase, file, createMemoryProvider());
    const prepared = await prepareEngineCase(testCase, file, createMemoryProvider());
    assert.equal(prepared.clock(), Date.parse(NOW));
    prepared.setClock("2026-12-05T13:00:00Z");
    assert.equal(prepared.clock(), Date.parse("2026-12-05T13:00:00Z"));
    prepared.setClock(5);
    assert.equal(prepared.clock(), 5);
    assert.throws(() => prepared.setClock("later"), /clock must be an ISO 8601 instant/);
  });

  test("system: separate keeps @operations in the system storage; fixtures and state named @operations go there", async () => {
    const system = createMemoryProvider();
    const data = createMemoryProvider();
    const testCase = caseOf({
      options: { clock: NOW, server: { system: "separate", extensions: [{ extension: "async", options: { operationIds: [OP_ID] } }] } },
      input: [accept, { op: "settle" }, { op: "lookup", input: { id: OP_ID }, expect: { state: { status: "succeeded", result: listResult } } }],
      expect: { state: { items: [item("a", { n: 1 })], "@operations": [{ type: "object", value: { _id: OP_ID, status: "succeeded", operation: "list", collection: "items", ...anyOf("createdAt", "updatedAt", "completedAt", "expiresAt", "pollInterval", "output") } }] } },
    });
    await runSequenceCase(testCase, file, data, { system });
    assert.equal(data.testing.snapshot("@operations")?.length ?? 0, 0);
    assert.equal(system.testing.snapshot("@operations")?.length, 1);
  });

  test("options.steps adds step runners sharing the prepared case; once builds one value per case and key", async () => {
    const seen: unknown[] = [];
    const probe: SequenceStepRunner = async (step, context) => {
      const handler = context.once("handler", () => ({ server: context.prepared.server, calls: 0 }));
      handler.calls++;
      seen.push([step.input, context.index, handler.calls, context.testCase.name, context.file.title]);
    };
    const testCase = caseOf({ input: [{ op: "probe", input: 1 }, accept, { op: "probe", input: 2 }] });
    await runSequenceCase(testCase, file, createMemoryProvider(), { steps: { probe } });
    assert.deepEqual(seen, [
      [1, 0, 1, "case", "sequence tests"],
      [2, 2, 2, "case", "sequence tests"],
    ]);
    // An engine step can be wrapped (the repository runner compares the HTTP callbacks of settle this way).
    const settled: number[] = [];
    const settle: SequenceStepRunner = async (step, context) => {
      settled.push(context.prepared.runner.size);
      await ENGINE_STEPS.settle({ op: "settle" }, context);
      settled.push(context.prepared.runner.size);
    };
    await runSequenceCase(caseOf({ input: [accept, { op: "settle", expect: { callbacks: [] } }] }), file, createMemoryProvider(), { steps: { settle } });
    assert.deepEqual(settled, [1, 0]);
  });

  test("engineOnlySequence: only execute, lookup, settle and clock steps (the provider kit runs those)", () => {
    assert.equal(engineOnlySequence({ input: [accept, { op: "settle" }, { op: "clock", input: NOW }, { op: "lookup", input: { id: OP_ID } }] }), true);
    assert.equal(engineOnlySequence({ input: [accept, { op: "http", input: {} }] }), false);
    assert.equal(engineOnlySequence({ input: [{ op: "mcp" }] }), false);
    assert.equal(engineOnlySequence({ input: "invalid" }), true, "an invalid case is run, so that it fails with its reason");
  });

  test("a seeded @operations state is read like a stored one (the documented shape, D169)", async () => {
    const seeded = { _id: OP_ID, status: "pending", operation: "remove", collection: "items", progress: { done: 2, total: 5 }, createdAt: Date.parse(NOW), updatedAt: Date.parse(NOW), expiresAt: Date.parse(DAY_LATER), pollInterval: 1000 };
    const testCase = caseOf({
      fixtures: { items: [], "@operations": [toDescription(seeded)] },
      input: [{ op: "lookup", input: { id: OP_ID }, expect: { state: { status: "pending", progress: { done: 2, total: 5 }, expiresAt: DAY_LATER } } }],
    });
    await runSequenceCase(testCase, file, createMemoryProvider());
  });
});
