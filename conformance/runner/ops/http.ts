// End-to-end HTTP cases (op `http`, spec `@crud-api/http`, conformance README section 7): a Web Fetch `Request` built
// from the case's `input`, answered by `createFetchHandler` over a server prepared like an engine case
// (`prepareEngineCase`: `fixtures`, `options.provider`, `options.server`, `options.clock`, `options.ids`) on a fresh
// `@crud-api/memory` provider, then the `Response` compared with `expect`. Run only by the repository runner: the
// provider conformance kit runs engine and native storage cases, never Protocol cases.
import { ConformanceMismatch, ENGINE_STEPS, invalidWarningMembers, matchesJson, prepareEngineCase, providerConfigOf, warningsMatch } from "@crud-api/conformance";
import type { PreparedEngineCase, SequenceContext, SequenceStepRunner, VectorCase, VectorFile } from "@crud-api/conformance";
import { createFetchHandler } from "@crud-api/http";
import type { HttpCallbackOptions, HttpOptions } from "@crud-api/http";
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

/** One outgoing callback request the fake `fetch` received (D176): what `expect.callbacks` of a `settle` step compares. */
export interface RecordedCallback {
  readonly method: string;
  readonly url: string;
  /** Every header field, lowercase names. */
  readonly headers: Record<string, string>;
  readonly body: string;
}

/** An answer of the fake `fetch` (`options.http.callbacks.responses`, runner only): a status, with optional header fields. */
interface FakeAnswer {
  readonly status: number;
  readonly headers?: Record<string, string>;
}

/**
 * What the callbacks of one case's fetch handler did (D176): the requests the fake `fetch` received and the delays the
 * recording `sleep` was asked for, in order, plus the answers left to give (then `200`).
 */
export interface CallbackRecorder {
  readonly requests: RecordedCallback[];
  readonly delays: number[];
  readonly answers: FakeAnswer[];
}

/**
 * The byte every call of the deterministic `random` of the callbacks fills (D176, D177): the jitter factor of a retry
 * is then `0.8 + 0.4 * 0x40404040 / 2^32` (about 0.90039), so `retryDelays[n]` becomes `round(retryDelays[n] * factor)`.
 */
export const CALLBACK_RANDOM_BYTE = 0x40;

/** `options.http.callbacks.responses`: a list of statuses or `{ status, headers? }`. */
function answersOf(value: unknown): FakeAnswer[] {
  if (value === undefined) return [];
  const fail = (): never => {
    throw new Error("options.http.callbacks.responses must be a list of statuses or { status, headers? }");
  };
  if (!Array.isArray(value)) return fail();
  return value.map((entry): FakeAnswer => {
    if (typeof entry === "number" && Number.isInteger(entry)) return { status: entry };
    if (!isRecord(entry) || typeof entry.status !== "number" || !Number.isInteger(entry.status)) return fail();
    if (Object.keys(entry).some((k) => k !== "status" && k !== "headers")) return fail();
    if (entry.headers !== undefined && !(isRecord(entry.headers) && Object.values(entry.headers).every((v) => typeof v === "string"))) return fail();
    return entry.headers === undefined ? { status: entry.status } : { status: entry.status, headers: entry.headers as Record<string, string> };
  });
}

/** A fresh recorder for `options.http` (the answers of `callbacks.responses` queued). */
function recorderFor(testCase: Pick<VectorCase, "options">): CallbackRecorder {
  const http = testCase.options?.http;
  const callbacks = isRecord(http) && isRecord(http.callbacks) ? http.callbacks : {};
  return { requests: [], delays: [], answers: answersOf(callbacks.responses) };
}

/**
 * `options.http`: the `HttpOptions` of the fetch handler. `callbacks` takes the JSON options of `HttpCallbackOptions`
 * (`allowedHosts`, `secretKey`, `secret`, `maxBodyBytes`, `retryDelays`, `timeout`) and the runner-only `responses`; the
 * runner injects a `fetch` that records each request and answers with the next of `responses` (then `200`), a `sleep`
 * that records its delay and returns at once, the case clock and the deterministic `random` (D176).
 */
function httpOptionsOf(testCase: VectorCase, prepared?: PreparedEngineCase, recorder?: CallbackRecorder): HttpOptions {
  const value = testCase.options?.http;
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error("options.http must be an object");
  if (value.callbacks === undefined) return value as HttpOptions;
  if (!isRecord(value.callbacks)) throw new Error("options.http.callbacks must be an object");
  for (const name of ["fetch", "sleep", "clock", "random"]) {
    if (Object.hasOwn(value.callbacks, name)) throw new Error(`options.http.callbacks.${name} is injected by the runner`);
  }
  const { responses: _, ...json } = value.callbacks;
  const record = recorder ?? recorderFor(testCase);
  const callbacks: HttpCallbackOptions = {
    ...(json as unknown as HttpCallbackOptions),
    fetch: (async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, init);
      const headers: Record<string, string> = {};
      request.headers.forEach((v, name) => {
        headers[name] = v;
      });
      record.requests.push({ method: request.method, url: request.url, headers, body: await request.text() });
      const answer = record.answers.shift() ?? { status: 200 };
      return new Response(null, { status: answer.status, ...(answer.headers === undefined ? {} : { headers: answer.headers }) });
    }) as typeof fetch,
    sleep: async (ms: number): Promise<void> => {
      record.delays.push(ms);
    },
    random: (bytes: Uint8Array) => bytes.fill(CALLBACK_RANDOM_BYTE),
    ...(prepared === undefined ? {} : { clock: prepared.clock }),
  } as HttpCallbackOptions;
  return { ...(value as HttpOptions), callbacks };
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
  if (want.bodyText !== undefined) {
    // D176: the exact text, for bodies that are not JSON (Server-Sent Events, HTTP_ASYNC_SSE).
    if (typeof want.bodyText !== "string") throw new Error("http: expect.bodyText must be text");
    if (want.body !== undefined || want.noBody !== undefined) throw new Error("http: expect has bodyText with body or noBody");
    check(text === want.bodyText, `bodyText: expected ${JSON.stringify(want.bodyText)}\n   got ${JSON.stringify(text)}`);
    return;
  }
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

const EXPECT_SHAPE = "http: expect must be { status, headers?, body?, bodyText?, noBody?, warnings?, state?, ordered? }";

/** Sends `input` through `handle` and compares the response with `want` (the `http` case and the `http` step alike). */
async function exchange(handle: (request: Request) => Promise<Response>, input: unknown, want: unknown, prepared: PreparedEngineCase): Promise<void> {
  if (!isRecord(want) || typeof want.status !== "number") throw new Error(EXPECT_SHAPE);
  const request = requestOf(input);
  const response = await handle(request);
  const text = await response.text();
  const cause = prepared.internalErrors.length > 0 ? `; INTERNAL originals: ${prepared.internalErrors.map((e) => (e instanceof Error ? e.message : String(e))).join(" | ")}` : "";
  check(response.status === want.status, `status: expected ${want.status}, got ${response.status}: ${text}${cause}`);
  compareHeaders(response, want.headers, request.url);
  compareWarnings(response, want.warnings);
  compareBody(response, text, want);
  await prepared.compareState(want.state, want.ordered === true, "expect.state");
}

async function runHttpCase(testCase: VectorCase, file: VectorFile): Promise<void> {
  if (testCase.error !== undefined) throw new Error("http: protocol failures are responses; use expect, never error");
  const want = testCase.expect;
  if (!isRecord(want) || typeof want.status !== "number") throw new Error(EXPECT_SHAPE);
  requestOf(testCase.input); // an invalid input is an error of the case, found before anything is prepared
  const prepared = await prepareEngineCase(testCase, file, memoryProviderFor(providerConfigOf(testCase)), engineOptionsFor(testCase));
  await exchange(createFetchHandler(prepared.server, httpOptionsOf(testCase, prepared)), testCase.input, want, prepared);
}

export const httpOps: Record<string, OperationHandler> = { http: { runCase: runHttpCase } };

/** The callback recorder of a sequence case: one per case, shared by its `http` and `settle` steps. */
function recorderOf({ testCase, once }: SequenceContext): CallbackRecorder {
  return once("http:callbacks", () => recorderFor(testCase));
}

/**
 * The `http` step of a sequence (D176): the request through the case's one fetch handler (built on first use with
 * `options.http`, the recording callbacks and the case clock), compared as an `http` case.
 */
export const httpStep: SequenceStepRunner = async (step, context) => {
  if (step.error !== undefined) throw new Error("http: protocol failures are responses; use expect, never error");
  const { testCase, prepared, once } = context;
  const recorder = recorderOf(context);
  const handle = once("http", () => createFetchHandler(prepared.server, httpOptionsOf(testCase, prepared, recorder)));
  await exchange(handle, step.input, step.expect, prepared);
};

/**
 * One expected callback (`expect.callbacks` of a `settle` step): `method` and `url` exactly; `headers` a subset, names
 * case-insensitive, `null` for an absent field, values text (matchers allowed); `body` the payload parsed as JSON and
 * compared whole with matchers, except `data.headers`, a subset of members with presence (exact lowercase names, S91;
 * `null` for an absent field). Every body must be a JSON object (HTTP_ASYNC_CALLBACK_PAYLOAD).
 */
function compareCallback(actual: RecordedCallback, expected: unknown, where: string): void {
  if (!isRecord(expected)) throw new Error(`settle: ${where} must be an object { method?, url?, headers?, body? }`);
  for (const key of Object.keys(expected)) if (!["method", "url", "headers", "body"].includes(key)) throw new Error(`settle: ${where}.${key} is not compared`);
  if (expected.method !== undefined) check(actual.method === expected.method, `${where}.method: expected ${JSON.stringify(expected.method)}, got ${JSON.stringify(actual.method)}`);
  if (expected.url !== undefined) check(matchesJson(actual.url, expected.url), `${where}.url: expected ${JSON.stringify(expected.url)}, got ${JSON.stringify(actual.url)}`);
  if (expected.headers !== undefined) {
    if (!isRecord(expected.headers)) throw new Error(`settle: ${where}.headers must be an object`);
    for (const [raw, want] of Object.entries(expected.headers)) {
      const got = actual.headers[raw.toLowerCase()];
      if (want === null) check(got === undefined, `${where}.headers.${raw}: expected no field, got ${JSON.stringify(got)}`);
      else check(got !== undefined && matchesJson(got, want), `${where}.headers.${raw}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got ?? null)}`);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(actual.body);
  } catch {
    throw new ConformanceMismatch(`${where}.body is not JSON (HTTP_ASYNC_CALLBACK_PAYLOAD): ${JSON.stringify(actual.body)}`);
  }
  check(isRecord(parsed), `${where}.body: expected a JSON object, got ${actual.body}`);
  if (expected.body === undefined) return;
  const want = expected.body;
  const wantHeaders = isRecord(want) && isRecord(want.data) && Object.hasOwn(want.data, "headers") ? want.data.headers : undefined;
  if (wantHeaders === undefined) {
    check(matchesJson(parsed, want), `${where}.body: expected ${JSON.stringify(want)}\n   got ${actual.body}`);
    return;
  }
  if (!isRecord(wantHeaders)) throw new Error(`settle: ${where}.body.data.headers must be an object`);
  const data = parsed.data;
  check(isRecord(data) && isRecord(data.headers), `${where}.body.data.headers: expected an object, got ${actual.body}`);
  for (const [name, value] of Object.entries(wantHeaders)) {
    const has = Object.hasOwn(data.headers, name);
    if (value === null) check(!has, `${where}.body.data.headers.${name}: expected no member, got ${JSON.stringify(data.headers[name])}`);
    else check(has && matchesJson(data.headers[name], value), `${where}.body.data.headers.${name}: expected ${JSON.stringify(value)}, got ${JSON.stringify(has ? data.headers[name] : null)}`);
  }
  const { headers: _h, ...restData } = data;
  const { headers: _w, ...restWant } = (want as { data: Record<string, unknown> }).data;
  const { data: _d, ...restParsed } = parsed;
  const { data: _e, ...restTop } = want as Record<string, unknown>;
  check(matchesJson(restParsed, restTop) && matchesJson(restData, restWant), `${where}.body: expected ${JSON.stringify(want)}\n   got ${actual.body}`);
}

/**
 * The `settle` step of this runner (D176): the engine's settle (every task of the manual runner, so every callback
 * delivery and its retries, `sleep` returning at once), then `expect.callbacks`, the requests the fake `fetch` received
 * during this step, the same number in order, and `expect.delays`, the delays the recording `sleep` was asked for during
 * this step, exactly. Each is compared only when listed (`[]` for none).
 */
export const settleStep: SequenceStepRunner = async (step, context) => {
  const want = step.expect ?? {};
  if (!isRecord(want)) throw new Error("settle: expect must be an object");
  for (const key of Object.keys(want)) if (key !== "callbacks" && key !== "delays") throw new Error(`settle: expect.${key} is not compared (callbacks, delays)`);
  // Non-vacuous (final review, K3): only `options.http.callbacks` gives the handler the recording `fetch` and `sleep`;
  // without it nothing could ever be recorded, so an expectation of callbacks or delays, even `[]`, is a case error.
  const http = context.testCase.options?.http;
  if ((want.callbacks !== undefined || want.delays !== undefined) && !(isRecord(http) && http.callbacks !== undefined)) {
    throw new Error("settle: expect.callbacks and expect.delays need options.http.callbacks, which installs the recording fetch and sleep");
  }
  const recorder = recorderOf(context);
  const from = recorder.requests.length;
  const fromDelays = recorder.delays.length;
  await ENGINE_STEPS.settle({ op: "settle" }, context);
  if (want.callbacks !== undefined) {
    if (!Array.isArray(want.callbacks)) throw new Error("settle: expect.callbacks must be a list");
    const sent = recorder.requests.slice(from);
    check(sent.length === want.callbacks.length, `callbacks: expected ${want.callbacks.length} requests, got ${sent.length}: ${JSON.stringify(sent.map((r) => `${r.method} ${r.url}`))}`);
    want.callbacks.forEach((expected, i) => compareCallback(sent[i] as RecordedCallback, expected, `callbacks[${i}]`));
  }
  if (want.delays !== undefined) {
    const delays: unknown = want.delays;
    if (!Array.isArray(delays) || !delays.every((d) => typeof d === "number")) throw new Error("settle: expect.delays must be a list of numbers (ms)");
    const waited = recorder.delays.slice(fromDelays);
    check(waited.length === delays.length && waited.every((d, i) => d === delays[i]), `delays: expected ${JSON.stringify(delays)}, got ${JSON.stringify(waited)}`);
  }
};
