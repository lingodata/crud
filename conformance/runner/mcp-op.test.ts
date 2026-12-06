import { ConformanceMismatch } from "@crud-api/conformance";
import type { VectorCase, VectorFile } from "@crud-api/conformance";
import { assert, harness } from "../../test-support/harness.ts";
import { checkToolResult, compareMeta, mcpOps } from "./ops/mcp.ts";
import { sequenceOps } from "./ops/sequence.ts";

const { describe, test } = harness(import.meta.url);

const file: VectorFile = { format: 1, spec: "@crud-api/mcp", specVersion: "0.2.0", title: "t", cases: [] };
const fixtures = { orders: [{ type: "object", value: { _id: "a", n: 1, at: { type: "date", value: "2026-11-06T12:00:00.000Z" } } }] };
/** Runs a case whose `expect` is `{ response }`, unless `extra` gives its own `expect`. */
const run = (input: unknown, response: unknown, extra: Partial<VectorCase> = {}): Promise<void> =>
  (mcpOps.mcp!.runCase as (c: VectorCase, f: VectorFile) => Promise<void>)({ name: "c", rule: "R", op: "mcp", input, fixtures, expect: { response }, ...extra } as VectorCase, file);

const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
const call = (name: string, args: unknown, meta: Record<string, unknown> = {}, id: number | string = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: { ...META, ...meta } } });
const getA = call("crud.get", { collection: "orders", id: "a" });
const getZ = call("crud.get", { collection: "orders", id: "zz" });
const any = { type: "match", kind: "any" };
const okResult = (structuredContent: unknown, more: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id: 1, result: { resultType: "complete", isError: false, structuredContent, ...more } });
const described = { type: "object", value: { _id: "a", n: 1, at: { type: "date", value: "2026-11-06T12:00:00.000Z" } } };

async function mismatch(promise: Promise<void>, pattern: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof ConformanceMismatch && pattern.test(error.message));
}

describe("mcp op", () => {
  test("a matching case passes", async () => {
    await run(getA, okResult(described, { _meta: { "dev.lingodata/crud.specs": { base: "0.2.0" } } }));
  });

  test("structuredContent of a success is compared as a described host value after ECSON decoding", async () => {
    await mismatch(run(getA, okResult({ type: "object", value: { _id: "a", n: 1, at: "2026-11-06T12:00:00.000Z" } })), /structuredContent/);
    await mismatch(run(getA, okResult({ type: "object", value: { _id: "a", n: 1 } })), /structuredContent/);
  });

  test("the id and jsonrpc", async () => {
    await mismatch(run(getA, { ...okResult(described), id: 2 }), /id/);
    await mismatch(run(getA, { ...okResult(described), jsonrpc: "1.0" }), /jsonrpc/);
  });

  test("result members are a subset, but every listed one must be present, even with a matcher", async () => {
    await run(getA, { jsonrpc: "2.0", id: 1, result: { isError: false } });
    await mismatch(run(getA, { jsonrpc: "2.0", id: 1, result: { isError: false, ttlMs: any } }), /result.ttlMs: .*no member/);
    await mismatch(run(getA, { jsonrpc: "2.0", id: 1, result: { isError: true } }), /result.isError/);
  });

  test("an error response where a result is expected, and the reverse", async () => {
    await mismatch(run(call("crud.nope", {}), okResult(null)), /expected a result/);
    await mismatch(run(getA, { jsonrpc: "2.0", id: 1, error: { code: -32602 } }), /expected an error/);
  });

  test("error members are a subset with presence", async () => {
    await run(call("crud.nope", {}), { jsonrpc: "2.0", id: 1, error: { code: -32602 } });
    await mismatch(run(call("crud.nope", {}), { jsonrpc: "2.0", id: 1, error: { code: -32601 } }), /error.code/);
    await mismatch(run(call("crud.nope", {}), { jsonrpc: "2.0", id: 1, error: { code: -32602, data: any } }), /error.data: .*no member/);
  });

  test("an error tool result: Problem Details members as a subset with presence, never a status member", async () => {
    const want = (structuredContent: unknown) => ({ jsonrpc: "2.0", id: 1, result: { isError: true, structuredContent } });
    await run(getZ, want({ code: "NOT_FOUND", type: "about:blank" }));
    await mismatch(run(getZ, want({ code: "INVALID_INPUT" })), /structuredContent.code/);
    await mismatch(run(getZ, want({ code: "NOT_FOUND", nope: any })), /structuredContent.nope: .*no member/);
  });

  test("content text items are compared after JSON.parse", async () => {
    await run(getA, okResult(described, { content: [{ type: "text", text: { _id: "a", n: 1, at: { $date: "2026-11-06T12:00:00.000Z" } } }] }));
    await mismatch(run(getA, okResult(described, { content: [{ type: "text", text: { _id: "a", n: 1, at: "2026-11-06T12:00:00.000Z" } }] })), /content\[0\].text/);
    await mismatch(run(getA, okResult(described, { content: [] })), /content/);
  });

  test("_meta keys are a subset with presence", async () => {
    await mismatch(run(getA, okResult(described, { _meta: { "dev.lingodata/crud.matchedCount": any } })), /_meta.dev.lingodata\/crud.matchedCount: .*no member/);
    await mismatch(run(getA, okResult(described, { _meta: { "dev.lingodata/crud.specs": { base: "0.1.0" } } })), /_meta.dev.lingodata\/crud.specs/);
  });

  test("a _meta key expected null must be absent", async () => {
    await run(getA, okResult(described, { _meta: { "dev.lingodata/crud.upserted": null, "dev.lingodata/crud.nextCursor": null } }));
    await mismatch(run(getA, okResult(described, { _meta: { "dev.lingodata/crud.specs": null } })), /_meta.dev.lingodata\/crud.specs: expected no key/);
  });

  test("_meta warnings: compared like meta.warnings, omitted means none", async () => {
    const unknown = call("crud.get", { collection: "orders", id: "a", bogus: 1 });
    await run(unknown, okResult(described, { _meta: { "dev.lingodata/crud.warnings": [{ code: "PARAM_IGNORED", parameter: "bogus" }] } }));
    await mismatch(run(unknown, okResult(described)), /warnings/);
    await mismatch(run(unknown, okResult(described, { _meta: { "dev.lingodata/crud.warnings": [{ code: "PARAM_IGNORED", parameter: "x" }] } })), /warnings/);
    await mismatch(run(getA, okResult(described, { _meta: { "dev.lingodata/crud.warnings": [{ code: "PARAM_IGNORED" }] } })), /warnings/);
  });

  test("tools are compared in order, each as a subset of members with presence", async () => {
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } };
    const tools = ["get", "list", "create", "clone", "patch", "replace", "delete"].map((s) => ({ name: `crud.${s}` }));
    await run(list, { jsonrpc: "2.0", id: 1, result: { tools } });
    await mismatch(run(list, { jsonrpc: "2.0", id: 1, result: { tools: tools.slice(1) } }), /result.tools/);
    await mismatch(run(list, { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "crud.get", annotations: { readOnlyHint: false } }, ...tools.slice(1)] } }), /result.tools\[0\].annotations/);
    await mismatch(run(list, { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "crud.get", outputSchema: any }, ...tools.slice(1)] } }), /result.tools\[0\].outputSchema: .*no member/);
  });

  test("a tool member listed with null must be absent (no outputSchema)", async () => {
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } };
    const tools = ["get", "list", "create", "clone", "patch", "replace", "delete"].map((s) => ({ name: `crud.${s}`, outputSchema: null }));
    await run(list, { jsonrpc: "2.0", id: 1, result: { tools } });
    await mismatch(run(list, { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "crud.get", annotations: null }, ...tools.slice(1)] } }), /result.tools\[0\].annotations: expected no member/);
  });

  test("resources/*: contents texts are compared after JSON.parse, an error member listed with null must be absent", async () => {
    const options = { server: { extensions: ["schema", "metadata"] }, provider: { nativeTypesIncluding: ["$date", "$rel"] } };
    const read = (uri: string) => ({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { _meta: META, uri } });
    const schemaFixtures = { orders: [], "@schema": [{ type: "object", value: { _id: "orders", validation: "lenient", schema: { type: "object", value: { type: "object" } } } }] };
    const extra = { options, fixtures: schemaFixtures } as Partial<VectorCase>;
    const contents = (text: unknown) => [{ uri: "lingodata-crud://schema/orders", mimeType: "application/json", text }];
    const ok = (text: unknown) => ({ jsonrpc: "2.0", id: 1, result: { contents: contents(text), ttlMs: 0, cacheScope: "private" } });
    await run(read("lingodata-crud://schema/orders"), ok({ _id: "orders", validation: "lenient", schema: { type: "object" } }), extra);
    await mismatch(run(read("lingodata-crud://schema/orders"), ok({ _id: "orders" }), extra), /result.contents\[0\].text/);
    await mismatch(run(read("lingodata-crud://schema/orders"), { jsonrpc: "2.0", id: 1, result: { contents: [] } }, extra), /result.contents: expected 0 items/);
    // `resources` and `resourceTemplates` are compared like `tools`: same items in order, listed members with presence.
    const listed = (method: string) => ({ jsonrpc: "2.0", id: 1, method, params: { _meta: META } });
    await run(listed("resources/list"), { jsonrpc: "2.0", id: 1, result: { resources: [{ uri: "lingodata-crud://schema/orders", mimeType: "application/json", name: any, annotations: null }] } }, extra);
    await mismatch(run(listed("resources/list"), { jsonrpc: "2.0", id: 1, result: { resources: [] } }, extra), /result.resources: expected 0 resources/);
    await mismatch(run(listed("resources/list"), { jsonrpc: "2.0", id: 1, result: { resources: [{ uri: "lingodata-crud://schema/orders", title: null }] } }, extra), /result.resources\[0\].title: expected no member/);
    await run(listed("resources/templates/list"), { jsonrpc: "2.0", id: 1, result: { resourceTemplates: [{ uriTemplate: "lingodata-crud://schema/{collection}", mimeType: "application/json" }] } }, extra);
    await mismatch(run(listed("resources/templates/list"), { jsonrpc: "2.0", id: 1, result: { resourceTemplates: [{ uriTemplate: "x" }] } }, extra), /result.resourceTemplates\[0\].uriTemplate/);
    // A missing resource carries data.uri; a malformed URI carries no data.
    await run(read("lingodata-crud://schema/nope"), { jsonrpc: "2.0", id: 1, error: { code: -32602, data: { uri: "lingodata-crud://schema/nope" } } }, extra);
    await run(read("https://example.com/x"), { jsonrpc: "2.0", id: 1, error: { code: -32602, data: null } }, extra);
    await mismatch(run(read("lingodata-crud://schema/nope"), { jsonrpc: "2.0", id: 1, error: { code: -32602, data: null } }, extra), /error.data: expected no member/);
  });

  test("a notification: response null means no response", async () => {
    const note = { jsonrpc: "2.0", method: "tools/call", params: { _meta: META, name: "crud.delete", arguments: { collection: "orders", id: "a" } } };
    await run(note, null);
    await run(note, null, { expect: { response: null, state: fixtures } } as Partial<VectorCase>);
    await mismatch(run(getA, null), /expected no response/);
    await mismatch(run(note, okResult(null)), /expected a response/);
  });

  test("options.mcp reaches createMcpTools", async () => {
    const tool = call("orders.get", { id: "a" });
    await run(tool, okResult(described), { options: { mcp: { collectionTools: ["orders"] } } });
    await mismatch(run(tool, okResult(described)), /expected a result/);
  });

  test("state", async () => {
    const del = call("crud.delete", { collection: "orders", id: "a" });
    await run(del, null, { expect: { response: okResult(null), state: { orders: [] } } } as Partial<VectorCase>);
    await mismatch(run(del, null, { expect: { response: okResult(null), state: fixtures } } as Partial<VectorCase>), /expect.state/);
  });

  test("tool result invariants: one text item holding structuredContent, Problem Details without status", () => {
    const text = (value: unknown) => [{ type: "text", text: JSON.stringify(value) }];
    checkToolResult({ isError: false, structuredContent: { a: 1 }, content: text({ a: 1 }) });
    const fails = (result: Record<string, unknown>, pattern: RegExp) => assert.throws(() => checkToolResult(result), (error: unknown) => error instanceof ConformanceMismatch && pattern.test(error.message));
    fails({ isError: false, structuredContent: { a: 1 }, content: text({ a: 2 }) }, /does not hold structuredContent/);
    fails({ isError: false, content: text(null) }, /does not hold structuredContent/);
    fails({ isError: false, structuredContent: 1, content: [...text(1), ...text(1)] }, /one text item/);
    fails({ isError: false, structuredContent: 1, content: [{ type: "text", text: "{" }] }, /not JSON/);
    fails({ isError: "no", structuredContent: 1, content: text(1) }, /isError/);
    fails({ isError: true, structuredContent: { code: "NOT_FOUND", status: 404 }, content: text({ code: "NOT_FOUND", status: 404 }) }, /no status member/);
    fails({ isError: true, structuredContent: { title: "x" }, content: text({ title: "x" }) }, /string code/);
  });

  test("every Warning in _meta carries a string message", () => {
    const meta = (warning: unknown) => ({ "dev.lingodata/crud.warnings": [warning] });
    compareMeta(meta({ code: "PARAM_IGNORED", message: "m" }), meta({ code: "PARAM_IGNORED" }));
    assert.throws(() => compareMeta(meta({ code: "PARAM_IGNORED" }), meta({ code: "PARAM_IGNORED" })), (error: unknown) => error instanceof ConformanceMismatch && /without string code and message/.test(error.message));
    compareMeta({ "dev.lingodata/crud.warnings": [] }, undefined);
  });

  test("an invalid case is an Error, not a pass", async () => {
    await assert.rejects(run(getA, null, { expect: { state: {} } } as Partial<VectorCase>), /expect must be/);
    await assert.rejects(run(getA, undefined, { expect: undefined, error: { rule: "R", code: "X" } } as Partial<VectorCase>), /never error/);
    await assert.rejects(run(getZ, { jsonrpc: "2.0", id: 1, result: { isError: true, structuredContent: "NOT_FOUND" } }), /object of members/);
    await assert.rejects(run(getA, { jsonrpc: "2.0", id: 1, result: {}, extra: 1 }), /unknown member/);
  });
});

describe("mcp steps of a sequence (D176): tasks", () => {
  const ID = "0190a5f2-9a00-7c00-8000-00000000abcd";
  const TASKS = { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } };
  const options = { server: { extensions: [{ extension: "async", options: { operationIds: [ID] } }] }, clock: "2026-12-05T12:00:00.000Z" };
  const seq = (steps: unknown[]): Promise<void> =>
    (sequenceOps.sequence!.runCase as (c: VectorCase, f: VectorFile) => Promise<void>)({ name: "s", rule: "R", op: "sequence", input: steps, fixtures, options, expect: {} } as VectorCase, file);
  const accept = { op: "mcp", input: call("crud.delete", { collection: "orders", id: "a" }, { ...TASKS, "dev.lingodata/crud.async": "prefer" }), expect: { response: { jsonrpc: "2.0", id: 1, result: { resultType: "task", taskId: ID, status: "working" } } } };
  const get = (result: unknown) => ({ op: "mcp", input: { jsonrpc: "2.0", id: 2, method: "tasks/get", params: { _meta: { ...META, ...TASKS }, taskId: ID } }, expect: { response: { jsonrpc: "2.0", id: 2, result } } });

  test("a CreateTaskResult is no tool result; a member of a task listed with null must be absent", async () => {
    await seq([accept, get({ resultType: "complete", status: "working", statusMessage: null, result: null })]);
    await mismatch(seq([{ ...accept, expect: { response: { jsonrpc: "2.0", id: 1, result: { resultType: "task", ttlMs: null } } } }]), /result.ttlMs/);
    await mismatch(seq([accept, get({ resultType: "complete", status: "working", statusMessage: "x" })]), /statusMessage: expected "x", got no member/);
  });
  test("the result of a completed task is compared as a tool result", async () => {
    await seq([accept, { op: "settle" }, get({ resultType: "complete", status: "completed", result: { resultType: "complete", isError: false, structuredContent: null } })]);
    await mismatch(seq([accept, { op: "settle" }, get({ resultType: "complete", result: { resultType: "complete", isError: true } })]), /result.result.isError/);
    await mismatch(seq([accept, { op: "settle" }, get({ resultType: "complete", result: null })]), /result.result: expected no member/);
  });
});
