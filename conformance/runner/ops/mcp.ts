// End-to-end MCP cases (op `mcp`, spec `@crud-api/mcp`, conformance README section 7): the case's `input` is one
// JSON-RPC message, answered by `createMcpTools(server, options.mcp).handle` over a server prepared like an engine case
// (`prepareEngineCase`: `fixtures`, `options.provider`, `options.server`, `options.clock`, `options.ids`) on a fresh
// `@crud-api/memory` provider; the response, as it travels (`JSON.stringify`, then `JSON.parse`), is compared with
// `expect.response`. Run only by the repository runner: the provider conformance kit never runs Protocol cases (D106).
import { ConformanceMismatch, invalidWarningMembers, matches, matchesJson, prepareEngineCase, providerConfigOf, toDescription, warningsMatch } from "@crud-api/conformance";
import type { PreparedEngineCase, SequenceStepRunner, VectorCase, VectorFile } from "@crud-api/conformance";
import { createMcpTools } from "@crud-api/mcp";
import type { McpTools, McpToolsOptions } from "@crud-api/mcp";
import type { JsonValue } from "@ecson/core";
import { engineOptionsFor, memoryProviderFor } from "../memory-config.ts";
import type { OperationHandler } from "../registry.ts";
import { isRecord } from "./util.ts";

const WARNINGS = "dev.lingodata/crud.warnings";

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ConformanceMismatch(message);
}

const show = (value: unknown): string => JSON.stringify(value);

/** `options.mcp`: `McpToolsOptions` of the tool layer. */
function mcpOptionsOf(testCase: VectorCase): McpToolsOptions {
  const value = testCase.options?.mcp;
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error("options.mcp must be an object");
  return value as McpToolsOptions;
}

/** Plain JSON equality (members in any order, items in order); expected values are data here, never matchers. */
function jsonEquals(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => jsonEquals(item, b[i]));
  if (isRecord(a)) {
    if (!isRecord(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && jsonEquals(a[key], b[key]));
  }
  return Object.is(a, b);
}

/**
 * Listed members of `expected` (an object of members) must be present in `actual` (so a matcher never matches an absent
 * member) and match (`matchesJson`); unlisted members are not compared. `special` compares a member itself.
 */
function compareSubset(actual: unknown, expected: unknown, where: string, special: Record<string, (actual: unknown, expected: unknown) => void> = {}, absentWhenNull = false): void {
  if (!isRecord(expected)) throw new Error(`mcp: expect ${where} must be an object of members`);
  check(isRecord(actual), `${where}: expected an object, got ${show(actual)}`);
  for (const [key, want] of Object.entries(expected)) {
    // Members of a JSON-RPC error and of a tool are never null, so a member listed with `null` there must be absent.
    if (absentWhenNull && want === null) {
      check(!Object.hasOwn(actual, key), `${where}.${key}: expected no member, got ${show(actual[key])}`);
      continue;
    }
    check(Object.hasOwn(actual, key), `${where}.${key}: expected ${show(want)}, got no member`);
    const compare = special[key];
    if (compare !== undefined) compare(actual[key], want);
    else check(matchesJson(actual[key], want), `${where}.${key}: expected ${show(want)}, got ${show(actual[key])}`);
  }
}

/**
 * A list of Warnings compared like `meta.warnings` (D15); each must carry a string `code` and `message` (WARN_DATA)
 * and no member WARN_MEMBER_NAMES forbids.
 */
function compareWarnings(actual: unknown, expected: readonly unknown[], where: string): void {
  check(Array.isArray(actual), `${where}: expected a list of Warnings, got ${show(actual)}`);
  for (const warning of actual) {
    check(isRecord(warning) && typeof warning.code === "string" && typeof warning.message === "string", `${where}: a Warning without string code and message: ${show(warning)}`);
  }
  const invalid = invalidWarningMembers(actual);
  check(invalid.length === 0, `${where}: member names WARN_MEMBER_NAMES forbids: ${JSON.stringify(invalid)}`);
  check(warningsMatch(actual, expected), `${where}: expected ${show(expected)}\n   got ${show(actual)}`);
}

/**
 * Result `_meta`: listed keys as a subset with presence, a key listed with `null` must be absent (no key of MCP section 3
 * nor `traceparent` is ever null), `dev.lingodata/crud.warnings` like `meta.warnings` (omitted means none). D106.
 */
export function compareMeta(actual: unknown, expected: unknown): void {
  const meta = actual === undefined ? {} : actual;
  check(isRecord(meta), `result._meta: expected an object, got ${show(actual)}`);
  if (expected !== undefined) {
    check(actual !== undefined, `result._meta: expected ${show(expected)}, got no member`);
    if (!isRecord(expected)) throw new Error("mcp: expect result._meta must be an object of keys");
    const present: Record<string, unknown> = {};
    for (const [key, want] of Object.entries(expected)) {
      if (key === WARNINGS) continue;
      if (want === null) check(!Object.hasOwn(meta, key), `result._meta.${key}: expected no key, got ${show(meta[key])}`);
      else present[key] = want;
    }
    compareSubset(meta, present, "result._meta");
  }
  const wanted = isRecord(expected) && Object.hasOwn(expected, WARNINGS) ? expected[WARNINGS] : [];
  if (!Array.isArray(wanted)) throw new Error(`mcp: expect result._meta.${WARNINGS} must be a list`);
  if (!Object.hasOwn(meta, WARNINGS)) {
    check(wanted.length === 0, `result._meta.${WARNINGS}: expected ${show(wanted)}, got no member`);
    return;
  }
  compareWarnings(meta[WARNINGS], wanted, `result._meta.${WARNINGS}`);
}

/**
 * `content` (tool results) and `contents` (`resources/read`): same number of items; listed item members with presence,
 * `text` compared after `JSON.parse`.
 */
function contentComparer(member: "content" | "contents"): (actual: unknown, expected: unknown) => void {
  return (actual, expected) => {
    if (!Array.isArray(expected)) throw new Error(`mcp: expect result.${member} must be a list`);
    check(Array.isArray(actual) && actual.length === expected.length, `result.${member}: expected ${expected.length} items, got ${show(actual)}`);
    expected.forEach((item, i) => {
      compareSubset(actual[i], item, `result.${member}[${i}]`, {
        text: (text, want) => {
          check(typeof text === "string", `result.${member}[${i}].text: expected a string, got ${show(text)}`);
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            throw new ConformanceMismatch(`result.${member}[${i}].text is not JSON (REPR_JSON): ${text}`);
          }
          check(matchesJson(parsed, want), `result.${member}[${i}].text: expected ${show(want)}\n   got ${text}`);
        },
      });
    });
  };
}

/**
 * `tools`, `resources` and `resourceTemplates` of a list result: the same items in the same order; each item's listed
 * members with presence (`matchesJson`), `null` for a member that must be absent.
 */
function itemListComparer(member: string, singular: string): (actual: unknown, expected: unknown) => void {
  return (actual, expected) => {
    if (!Array.isArray(expected)) throw new Error(`mcp: expect result.${member} must be a list`);
    const names = Array.isArray(actual) ? actual.map((item) => (isRecord(item) ? (item.name ?? item.uri ?? item.uriTemplate) : item)) : actual;
    check(Array.isArray(actual) && actual.length === expected.length, `result.${member}: expected ${expected.length} ${singular}s, got ${show(names)}`);
    expected.forEach((item, i) => compareSubset(actual[i], item, `result.${member}[${i}]`, {}, true));
  };
}

/**
 * Invariants of every tool result (MCP_RESULT_STRUCTURED, MCP_ERROR_TOOL_RESULT): a boolean `isError`, one text item
 * holding the same JSON value as `structuredContent`, and for an error the Problem Details object, with a string `code`
 * and without `status`.
 */
export function checkToolResult(result: Record<string, unknown>): void {
  check(typeof result.isError === "boolean", `result.isError: expected a boolean, got ${show(result.isError)}`);
  const content = result.content;
  check(Array.isArray(content) && content.length === 1 && isRecord(content[0]) && content[0].type === "text" && typeof content[0].text === "string", `result.content: expected one text item, got ${show(content)}`);
  const text = (content[0] as { text: string }).text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ConformanceMismatch(`result.content[0].text is not JSON (REPR_JSON): ${text}`);
  }
  check(Object.hasOwn(result, "structuredContent") && jsonEquals(parsed, result.structuredContent), `result.content[0].text does not hold structuredContent: ${text} vs ${show(result.structuredContent)}`);
  if (result.isError) {
    const problem = result.structuredContent;
    check(isRecord(problem) && typeof problem.code === "string", `result.structuredContent: expected Problem Details with a string code, got ${show(problem)}`);
    check(!Object.hasOwn(problem, "status"), `result.structuredContent: Problem Details over MCP has no status member (MCP_ERROR_TOOL_RESULT), got ${show(problem)}`);
  }
}

/** `structuredContent`: a described host value after ECSON decoding for a success, Problem Details members for an error. */
function compareStructured(actual: unknown, expected: unknown, isError: boolean, prepared: PreparedEngineCase): void {
  if (isError) {
    compareSubset(actual, expected, "result.structuredContent", {
      warnings: (warnings, want) => {
        if (!Array.isArray(want)) throw new Error("mcp: expect result.structuredContent.warnings must be a list");
        compareWarnings(warnings, want, "result.structuredContent.warnings");
      },
    });
    return;
  }
  let host: unknown;
  try {
    host = prepared.server.codec.decode(actual as JsonValue);
  } catch (error) {
    throw new ConformanceMismatch(`result.structuredContent is not ECSON: ${show(actual)} (${String(error)})`);
  }
  check(matches(host, expected, prepared.descriptionOptions), `result.structuredContent: expected ${show(expected)}\n   got ${show(toDescription(host, prepared.descriptionOptions))}`);
}

const RESPONSE_MEMBERS = new Set(["jsonrpc", "id", "result", "error"]);

function compareResponse(actual: unknown, expected: unknown, method: unknown, prepared: PreparedEngineCase): void {
  if (expected === null) {
    check(actual === null, `expected no response (a notification), got ${show(actual)}`);
    return;
  }
  if (!isRecord(expected) || !Object.hasOwn(expected, "id")) throw new Error("mcp: expect.response must be null or { jsonrpc?, id, result | error }");
  for (const key of Object.keys(expected)) if (!RESPONSE_MEMBERS.has(key)) throw new Error(`mcp: expect.response has an unknown member ${key}`);
  if (Object.hasOwn(expected, "result") === Object.hasOwn(expected, "error")) throw new Error("mcp: expect.response needs exactly one of result and error");
  check(isRecord(actual), `expected a response, got ${show(actual)}`);
  check(actual.jsonrpc === "2.0" && (!Object.hasOwn(expected, "jsonrpc") || matchesJson(actual.jsonrpc, expected.jsonrpc)), `jsonrpc: expected ${show(expected.jsonrpc ?? "2.0")}, got ${show(actual.jsonrpc)}`);
  check(Object.hasOwn(actual, "id") && matchesJson(actual.id, expected.id), `id: expected ${show(expected.id)}, got ${show(actual.id)}`);
  check(Object.hasOwn(actual, "result") !== Object.hasOwn(actual, "error"), `a response has exactly one of result and error: ${show(actual)}`);

  if (Object.hasOwn(expected, "error")) {
    check(Object.hasOwn(actual, "error"), `expected an error, got ${show(actual)}`);
    const error = actual.error;
    check(isRecord(error) && Number.isInteger(error.code) && typeof error.message === "string", `error: expected { code, message }, got ${show(error)}`);
    compareSubset(error, expected.error, "error", {}, true);
    return;
  }

  check(Object.hasOwn(actual, "result"), `expected a result, got ${show(actual)}`);
  const result = actual.result;
  check(isRecord(result) && typeof result.resultType === "string", `result: expected an object with a string resultType, got ${show(result)}`);
  const want = expected.result;
  if (!isRecord(want)) throw new Error("mcp: expect.response.result must be an object of members");
  // A `tools/call` answered with a task (MCP_ASYNC_CREATE_TASK, `resultType: "task"`) is no tool result; the tool
  // result of a completed task is the `result` of `tasks/get` (MCP_ASYNC_RESULT), checked and compared as one.
  const toolResult = method === "tools/call" && result.resultType !== "task";
  compareResult(result, want, toolResult, prepared, "result", method === "tasks/get");
}

/**
 * A result object against its expectation (`where` names it in messages): the tool result invariants for a tool result,
 * listed members as a subset, `_meta` and `structuredContent` as section 7 says. With `taskResult`, a listed `result`
 * member is the tool result of a completed task (MCP_ASYNC_RESULT), compared the same way (`null`: no member).
 */
function compareResult(result: Record<string, unknown>, want: Record<string, unknown>, toolResult: boolean, prepared: PreparedEngineCase, where: string, taskResult = false): void {
  if (toolResult) checkToolResult(result);
  const { structuredContent, _meta, ...rest } = want;
  const special: Record<string, (actual: unknown, expected: unknown) => void> = { content: contentComparer("content"), contents: contentComparer("contents"), tools: itemListComparer("tools", "tool"), resources: itemListComparer("resources", "resource"), resourceTemplates: itemListComparer("resourceTemplates", "template") };
  if (taskResult || result.resultType === "task") {
    // A task (MCP Tasks `Task`): a member listed with `null` must be absent (`statusMessage` without progress, `result`
    // while working), except `ttlMs`, whose `null` is a value (a state without `expiresAt`).
    for (const [key, value] of Object.entries(rest)) {
      if (value !== null || key === "ttlMs") continue;
      check(!Object.hasOwn(result, key), `${where}.${key}: expected no member, got ${show(result[key])}`);
      delete rest[key];
    }
  }
  if (taskResult) {
    // The tool result of a completed task is checked like any tool result, listed or not (MCP_ASYNC_RESULT).
    if (rest.result === undefined && Object.hasOwn(result, "result")) {
      check(isRecord(result.result), `${where}.result: expected a tool result, got ${show(result.result)}`);
      checkToolResult(result.result);
    }
    if (rest.result !== undefined) {
      special.result = (inner, expected) => {
        if (!isRecord(expected)) throw new Error(`mcp: expect ${where}.result must be an object of members`);
        check(isRecord(inner) && typeof inner.resultType === "string", `${where}.result: expected a tool result with a string resultType, got ${show(inner)}`);
        compareResult(inner, expected, true, prepared, `${where}.result`);
      };
    }
  }
  compareSubset(result, rest, where, special);
  compareMeta(result._meta, _meta);
  if (Object.hasOwn(want, "structuredContent")) {
    check(Object.hasOwn(result, "structuredContent"), `${where}.structuredContent: expected ${show(structuredContent)}, got no member`);
    compareStructured(result.structuredContent, structuredContent, result.isError === true, prepared);
  }
}

/** Passes `input` to `mcp.handle` and compares the response with `want` (the `mcp` case and the `mcp` step alike). */
async function exchange(mcp: McpTools, input: unknown, want: unknown, prepared: PreparedEngineCase): Promise<void> {
  if (!isRecord(want) || !Object.hasOwn(want, "response")) throw new Error("mcp: expect must be { response, state?, ordered? }");
  const answer = await mcp.handle(structuredClone(input));
  let text: string;
  try {
    text = JSON.stringify(answer);
  } catch (error) {
    throw new ConformanceMismatch(`the response cannot be serialized as JSON: ${String(error)}`);
  }
  const response: unknown = text === undefined ? undefined : JSON.parse(text);
  const cause = prepared.internalErrors.length > 0 ? `; INTERNAL originals: ${prepared.internalErrors.map((e) => (e instanceof Error ? e.message : String(e))).join(" | ")}` : "";
  try {
    compareResponse(response, want.response, isRecord(input) ? input.method : undefined, prepared);
  } catch (error) {
    if (error instanceof ConformanceMismatch && cause !== "") throw new ConformanceMismatch(`${error.message}${cause}`);
    throw error;
  }
  await prepared.compareState(want.state, want.ordered === true, "expect.state");
}

async function runMcpCase(testCase: VectorCase, file: VectorFile): Promise<void> {
  if (testCase.error !== undefined) throw new Error("mcp: JSON-RPC errors and tool execution errors are responses; use expect, never error");
  const want = testCase.expect;
  if (!isRecord(want) || !Object.hasOwn(want, "response")) throw new Error("mcp: expect must be { response, state?, ordered? }");
  const prepared = await prepareEngineCase(testCase, file, memoryProviderFor(providerConfigOf(testCase)), engineOptionsFor(testCase));
  await exchange(createMcpTools(prepared.server, mcpOptionsOf(testCase)), testCase.input, want, prepared);
}

export const mcpOps: Record<string, OperationHandler> = { mcp: { runCase: runMcpCase } };

/** The `mcp` step of a sequence (D176): the message through the case's one tool layer (built on first use with `options.mcp`), compared as an `mcp` case. */
export const mcpStep: SequenceStepRunner = async (step, { testCase, prepared, once }) => {
  if (step.error !== undefined) throw new Error("mcp: JSON-RPC errors and tool execution errors are responses; use expect, never error");
  const mcp = once("mcp", () => createMcpTools(prepared.server, mcpOptionsOf(testCase)));
  await exchange(mcp, step.input, step.expect, prepared);
};
