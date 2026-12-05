// End-to-end HTTP cases (op `http`, spec `@crud-api/http`, conformance README section 7): a Web Fetch `Request` built
// from the case's `input`, answered by `createFetchHandler` over a server prepared like an engine case
// (`prepareEngineCase`: `fixtures`, `options.provider`, `options.server`, `options.clock`, `options.ids`) on a fresh
// `@crud-api/memory` provider, then the `Response` compared with `expect`. Run only by the repository runner: the
// provider conformance kit runs engine and native storage cases, never Protocol cases.
import { ConformanceMismatch, invalidWarningMembers, matchesJson, prepareEngineCase, providerConfigOf, warningsMatch } from "@crud-api/conformance";
import type { VectorCase, VectorFile } from "@crud-api/conformance";
import { createFetchHandler } from "@crud-api/http";
import type { HttpOptions } from "@crud-api/http";
import { decodeSpecs, decodeWarnings, parseLinks } from "@crud-api/http/headers";
import { DisplayString, parseList } from "structured-headers";
import { engineOptionsFor, memoryProviderFor } from "../memory-config.ts";
import type { OperationHandler } from "../registry.ts";
import { isRecord } from "./util.ts";

/** The origin of every request: `Location`, `Content-Location` and `Link` URLs are absolute on it (D98). */
export const ORIGIN = "http://crud.test";

const PROBLEM_JSON = "application/problem+json";

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ConformanceMismatch(message);
}

/** `input`: `{ method, target, headers?, body?, bodyText? }` (`body` serialized with `JSON.stringify`, never both). */
export function requestOf(input: unknown): Request {
  if (!isRecord(input) || typeof input.method !== "string" || typeof input.target !== "string") {
    throw new Error("http: input must be { method, target, headers?, body?, bodyText? }");
  }
  if (!input.target.startsWith("/")) throw new Error("http: input.target must be a path (starting with /) plus query string");
  if (input.body !== undefined && input.bodyText !== undefined) throw new Error("http: input has both body and bodyText");
  if (input.bodyText !== undefined && typeof input.bodyText !== "string") throw new Error("http: input.bodyText must be text");
  const headers = new Headers();
  if (input.headers !== undefined) {
    if (!isRecord(input.headers)) throw new Error("http: input.headers must be an object");
    for (const [name, value] of Object.entries(input.headers)) {
      // A list is several field lines of the same field.
      const lines = Array.isArray(value) ? value : [value];
      if (!lines.every((line) => typeof line === "string")) throw new Error(`http: input.headers.${name} must be text or a list of texts`);
      for (const line of lines as string[]) headers.append(name, line);
    }
  }
  const text = input.body !== undefined ? JSON.stringify(input.body) : (input.bodyText as string | undefined);
  // Bytes, not a string: Fetch labels a string body `text/plain;charset=UTF-8` when the case gives no Content-Type, so
  // an omitted Content-Type would never reach the adapter as absent. A Uint8Array body gets no implicit type.
  const body = text === undefined ? undefined : new TextEncoder().encode(text);
  return new Request(`${ORIGIN}${input.target}`, { method: input.method, headers, ...(body === undefined ? {} : { body }) });
}

/** `options.http`: the `HttpOptions` of the fetch handler. */
function httpOptionsOf(testCase: VectorCase): HttpOptions {
  const value = testCase.options?.http;
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error("options.http must be an object");
  return value as HttpOptions;
}

/** The SF List `Accept-Query` as the list of its members (Tokens or Strings) as text. */
function acceptQueryOf(text: string): string[] {
  return parseList(text).map(([item]) => String(item));
}

/**
 * How a header field is compared: the Structured Fields `CRUD-Specs` (SF Dictionary, as an object), `Accept-Query`
 * (SF List, as a list of media types) and `Link` (RFC 8288, as an object from relation type to URL, targets resolved
 * against the request URL) after parsing; every other field as its text. An expected value written as text is parsed the same way, so both forms work.
 */
const PARSED: Readonly<Record<string, (text: string) => unknown>> = {
  "crud-specs": decodeSpecs,
  "accept-query": acceptQueryOf,
  link: parseLinks,
};

/**
 * The links of a `Link` field with each target resolved against `base`, the request URL (RFC 8288 section 3.2: a
 * relative reference and its absolute form name the same target, so HTTP_VIEW_DESCRIBEDBY's relative example and an
 * absolute URL both match). A target that does not resolve stays as written.
 */
function resolvedLinks(links: unknown, base: string): unknown {
  if (!isRecord(links)) return links;
  const out: Record<string, unknown> = {};
  for (const [relation, target] of Object.entries(links)) {
    let value = target;
    if (typeof target === "string") {
      try {
        value = new URL(target, base).href;
      } catch {
        value = target;
      }
    }
    out[relation] = value;
  }
  return out;
}

/** `expect.headers` against `response`; `base` is the request URL, which `Link` targets are resolved against. */
export function compareHeaders(response: Response, expected: unknown, base: string): void {
  if (expected === undefined) return;
  if (!isRecord(expected)) throw new Error("http: expect.headers must be an object");
  for (const [rawName, want] of Object.entries(expected)) {
    const name = rawName.toLowerCase();
    if (name === "warning") throw new Error("http: compare the Warning field with expect.warnings, not expect.headers");
    const got = response.headers.get(name);
    // `null` means the field must be absent.
    if (want === null) {
      check(got === null, `header ${rawName}: expected no field, got ${JSON.stringify(got)}`);
      continue;
    }
    check(got !== null, `header ${rawName}: expected ${JSON.stringify(want)}, got no field`);
    const parse = PARSED[name];
    let actual: unknown = got;
    let wanted: unknown = want;
    if (parse !== undefined) {
      try {
        actual = parse(got);
      } catch (error) {
        throw new ConformanceMismatch(`header ${rawName}: cannot parse ${JSON.stringify(got)}: ${String(error)}`);
      }
      if (typeof want === "string") wanted = parse(want);
      if (name === "link") {
        actual = resolvedLinks(actual, base);
        wanted = resolvedLinks(wanted, base);
      }
    }
    check(matchesJson(actual, wanted), `header ${rawName}: expected ${JSON.stringify(wanted)}, got ${JSON.stringify(actual)}`);
  }
}

/** `expect.warnings`: the decoded `Warning` field, compared like `meta.warnings` (D15); omitted means no field. */
function compareWarnings(response: Response, expected: unknown): void {
  const field = response.headers.get("warning");
  if (expected === undefined) {
    check(field === null, `expected no Warning field, got ${JSON.stringify(field)}`);
    return;
  }
  if (!Array.isArray(expected)) throw new Error("http: expect.warnings must be a list");
  check(field !== null, `expected the Warning field with ${JSON.stringify(expected)}, got none`);
  // HTTP_WARNING, HTTP_WARNING_DATA: an SF List of Strings, each with a String `message` parameter and String members
  // (a Display String for text outside printable ASCII) named as Base WARN_MEMBER_NAMES says. `decodeWarnings` is
  // lenient (Tokens, other types) and ignores other names (D114), so the syntax is checked here first.
  let items;
  try {
    items = parseList(field);
  } catch (error) {
    throw new ConformanceMismatch(`the Warning field is not a Structured Field List: ${JSON.stringify(field)} (${String(error)})`);
  }
  for (const [code, params] of items) {
    check(typeof code === "string", `Warning member ${JSON.stringify(String(code))} is not a String: ${field}`);
    check(typeof params.get("message") === "string" || params.get("message") instanceof DisplayString, `Warning ${code} has no String message parameter: ${field}`);
    for (const [name, value] of params) {
      check(typeof value === "string" || value instanceof DisplayString, `Warning ${code}: parameter ${name} is not a String: ${field}`);
    }
    const invalid = invalidWarningMembers([Object.fromEntries(params)]);
    check(invalid.length === 0, `Warning ${code}: parameter names WARN_MEMBER_NAMES forbids: ${JSON.stringify(invalid)}: ${field}`);
  }
  const reported = decodeWarnings([field]);
  check(warningsMatch(reported, expected), `warnings: expected ${JSON.stringify(expected)}\n   got ${JSON.stringify(reported)}`);
}

/**
 * The body: every non-empty body must be valid JSON (REPR_JSON, also for ECSON and Problem Details); `noBody` means
 * an empty body; `body` is compared with `matchesJson` for success bodies (ECSON typed values appear as their `$tag`
 * JSON) and as a subset of members for `application/problem+json` (`warnings` as a multiset; every Warning must carry a
 * string `message`, whose text is not compared).
 */
export function compareBody(response: Response, text: string, want: Record<string, unknown>): void {
  if (want.noBody === true) {
    check(text === "", `expected no body, got ${JSON.stringify(text)}`);
    if (want.body !== undefined) throw new Error("http: expect has both noBody and body");
    return;
  }
  let parsed: unknown;
  if (text !== "") {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ConformanceMismatch(`the body is not valid JSON (REPR_JSON): ${JSON.stringify(text)}`);
    }
  }
  if (want.body === undefined) return;
  check(text !== "", `expected the body ${JSON.stringify(want.body)}, got an empty body`);
  const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== PROBLEM_JSON) {
    check(matchesJson(parsed, want.body), `body: expected ${JSON.stringify(want.body)}\n   got ${text}`);
    return;
  }
  if (!isRecord(want.body)) throw new Error("http: expect.body of a Problem Details response must be an object of members");
  check(isRecord(parsed), `body: expected a Problem Details object, got ${text}`);
  for (const [key, member] of Object.entries(want.body)) {
    // A listed member must be present: a matcher (`any`) would otherwise match an absent member.
    check(Object.hasOwn(parsed, key), `body.${key}: expected ${JSON.stringify(member)}, got no member`);
    if (key === "warnings") {
      check(Array.isArray(parsed.warnings), `body.warnings: expected a list, got ${JSON.stringify(parsed.warnings)}`);
      const reported = parsed.warnings as unknown[];
      // HTTP_STRICT_WARNINGS: each Warning object carries its `message` (Base WARN_DATA), which warningsMatch ignores.
      for (const warning of reported) {
        check(isRecord(warning) && typeof warning.code === "string" && typeof warning.message === "string", `body.warnings: a Warning without a string code and message: ${JSON.stringify(warning)}`);
      }
      const invalid = invalidWarningMembers(reported);
      check(invalid.length === 0, `body.warnings: member names WARN_MEMBER_NAMES forbids: ${JSON.stringify(invalid)}`);
      check(Array.isArray(member) && warningsMatch(reported, member), `body.warnings: expected ${JSON.stringify(member)}\n   got ${JSON.stringify(parsed.warnings)}`);
      continue;
    }
    check(matchesJson(parsed[key], member), `body.${key}: expected ${JSON.stringify(member)}, got ${JSON.stringify(parsed[key])}`);
  }
}

async function runHttpCase(testCase: VectorCase, file: VectorFile): Promise<void> {
  if (testCase.error !== undefined) throw new Error("http: protocol failures are responses; use expect, never error");
  const want = testCase.expect;
  if (!isRecord(want) || typeof want.status !== "number") throw new Error("http: expect must be { status, headers?, body?, noBody?, warnings?, state?, ordered? }");
  const request = requestOf(testCase.input);
  const prepared = await prepareEngineCase(testCase, file, memoryProviderFor(providerConfigOf(testCase)), engineOptionsFor(testCase));
  const handle = createFetchHandler(prepared.server, httpOptionsOf(testCase));
  const response = await handle(request);
  const text = await response.text();
  const cause = prepared.internalErrors.length > 0 ? `; INTERNAL originals: ${prepared.internalErrors.map((e) => (e instanceof Error ? e.message : String(e))).join(" | ")}` : "";
  check(response.status === want.status, `status: expected ${want.status}, got ${response.status}: ${text}${cause}`);
  compareHeaders(response, want.headers, request.url);
  compareWarnings(response, want.warnings);
  compareBody(response, text, want);
  prepared.compareState(want.state, want.ordered === true, "expect.state");
}

export const httpOps: Record<string, OperationHandler> = { http: { runCase: runHttpCase } };
