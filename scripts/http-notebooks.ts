// Generates the HTTP conformance notebooks (conformance/http/*.http, httpyac) from the HTTP vectors
// (conformance/vectors/http/*.json): one notebook per CRUD spec, each request a vector case run black box against a
// live Server (D188). The vectors stay the source of truth; the notebooks are compared byte for byte by --check.
//
//   node --conditions=@crud-api/source scripts/http-notebooks.ts           writes the notebooks and REPORT.md
//   node --conditions=@crud-api/source scripts/http-notebooks.ts --check   exits 1 when one of them is stale
//
// Every file is written twice: under conformance/http/ (the repository's copy) and under packages/conformance/http/
// (what @crud-api/conformance ships, with the runtime conformance/http/crud-conformance.cjs and the bin).
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createCodec } from "@ecson/core";
import type { JsonValue } from "@ecson/core";
import { fromDescription } from "@crud-api/conformance";
import type { Resource } from "@crud-api/core";
import { metaHash } from "@crud-api/metadata";
import type { VectorCase } from "@crud-api/conformance";
import { loadRules } from "../conformance/runner/rules.ts";
import type { Rule } from "../conformance/runner/rules.ts";
import { citedRules, loadVectorFiles, repoRoot } from "../conformance/runner/vectors.ts";
import type { LoadedVectorFile } from "../conformance/runner/vectors.ts";

/** The notebooks, in the order of the CRUD specs (a spec without black-box cases gets no file). */
export const NOTEBOOKS = ["base", "metadata", "relationships", "schema", "views", "async"] as const;
export type Notebook = (typeof NOTEBOOKS)[number];

const TITLES: Record<Notebook, string> = {
  base: "Base and the HTTP Protocol",
  metadata: "Metadata extension",
  relationships: "Relationships extension",
  schema: "Schema extension",
  views: "Views extension",
  async: "Asynchronous Operations extension",
};

/** Extensions, most dependent first: the notebook of a case citing several is the first one here (D188). */
const PRIORITY: readonly Notebook[] = ["async", "views", "schema", "relationships", "metadata"];

/** The clock of a case without `options.clock` (conformance/README.md section 6). */
const DEFAULT_CLOCK = "2025-12-01T00:00:00.000Z";

/** Runtime file shipped next to the notebooks. */
export const RUNTIME = "crud-conformance.cjs";

/** The default codec: References and Error type sets, as the reference Server (D82, D111). */
const codec = createCodec();

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether `pred` holds for `value` or any value inside it. */
const some = (value: unknown, pred: (v: unknown) => boolean): boolean =>
  pred(value) || (Array.isArray(value) ? value.some((v) => some(v, pred)) : isRecord(value) ? Object.values(value).some((v) => some(v, pred)) : false);

// ---------------------------------------------------------------------------------------------------------------
// Classification

export type Classification = { blackBox: true } | { blackBox: false; reason: string };

interface Step {
  op: string;
  input?: unknown;
  expect?: Record<string, unknown>;
}

/** The steps of a case: a `sequence`'s list, or the one `http` exchange of an `http` case. */
export function stepsOf(testCase: VectorCase): Step[] {
  if (testCase.op === "sequence") return testCase.input as Step[];
  return [{ op: "http", input: testCase.input, expect: testCase.expect as Record<string, unknown> }];
}

const extensionName = (e: unknown): string => (typeof e === "string" ? e : isRecord(e) ? String(e.extension) : String(e));

/** The extensions a case enables, by name (`options.server.extensions`). */
export function extensionsOf(testCase: VectorCase): string[] {
  const server = testCase.options?.server;
  const list = isRecord(server) && Array.isArray(server.extensions) ? server.extensions : [];
  return list.map(extensionName);
}

/**
 * Whether a case can run against a live Server through its HTTP endpoints alone, or why it cannot (the first reason
 * that applies; D188 lists them). The reasons are the vector's in-process means: injected configuration, a recording
 * `fetch`, server-managed metadata in fixtures, a runner that holds accepted operations until `settle`.
 */
export function classify(testCase: VectorCase): Classification {
  const no = (reason: string): Classification => ({ blackBox: false, reason });
  if (testCase.op !== "http" && testCase.op !== "sequence") return no(`pure operation \`${testCase.op}\` (no HTTP exchange)`);
  const steps = stepsOf(testCase);
  const other = steps.find((s) => !["http", "settle", "clock"].includes(s.op));
  if (other !== undefined) return no(`sequence step \`${other.op}\` (engine-level)`);
  const options = testCase.options ?? {};
  for (const [key, value] of Object.entries(options)) {
    if (key === "clock" || key === "ids") continue;
    if (key === "provider" && isRecord(value)) {
      const extra = Object.keys(value).filter((k) => k !== "nativeTypesIncluding");
      if (extra.length > 0) return no(`provider configuration \`options.provider.${extra[0]}\``);
      continue;
    }
    if (key === "server" && isRecord(value)) {
      const extra = Object.keys(value).filter((k) => k !== "extensions" && k !== "system");
      if (extra.length > 0) return no(`server configuration \`options.server.${extra[0]}\``);
      for (const e of Array.isArray(value.extensions) ? value.extensions : []) {
        if (!isRecord(e) || !isRecord(e.options)) continue;
        const configured = Object.keys(e.options).filter((k) => !(e.extension === "async" && k === "operationIds"));
        if (configured.length > 0) return no(`extension configuration \`${String(e.extension)}.${configured[0]}\``);
      }
      continue;
    }
    if (key === "http" && isRecord(value)) {
      const first = Object.keys(value)[0];
      return no(first === "callbacks" ? "callbacks recorded by an injected `fetch` (`options.http.callbacks`)" : `adapter configuration \`options.http.${first}\``);
    }
    return no(`option \`${key}\``);
  }
  const fixtures = isRecord(testCase.fixtures) ? testCase.fixtures : {};
  if (some(fixtures, (v) => isRecord(v) && isRecord(v.value) && Object.hasOwn(v.value, "_meta") && !replayable(v))) {
    return no("fixtures with server-managed `_meta` that writes cannot reproduce (a status, other events, a version without its update, or a hash that is not the content's)");
  }
  if (Object.hasOwn(fixtures, "@operations")) return no("fixtures of `@operations`");
  for (const s of steps) {
    if (s.op !== "http" || !isRecord(s.input)) continue;
    try {
      decodeURI(String(s.input.target));
    } catch {
      // httpyac's HTTP client (got) refuses to send a URL it cannot decode.
      return no("a malformed percent escape in the target, which httpyac's HTTP client refuses to send");
    }
  }
  const injected = [...injectedOf(testCase).keys()];
  for (const s of steps) {
    const text = s.op === "http" && typeof s.expect?.bodyText === "string" ? s.expect.bodyText : undefined;
    if (text !== undefined && (injected.some((id) => text.includes(id)) || INSTANT_IN_TEXT.test(text) || HTTP_DATE_IN_TEXT.test(text))) {
      return no("an exact body text holding injected IDs or instants of the injected clock");
    }
  }
  let accepted = false;
  for (const s of steps) {
    if (s.op === "settle") accepted = false;
    else if (s.op === "clock" && accepted) return no("the clock moves while an accepted operation waits for `settle`");
    else if (s.op === "http") {
      if (accepted) return no("a request while an accepted operation waits for `settle`");
      if (s.expect?.status === 202) accepted = true;
    }
  }
  return { blackBox: true };
}

/**
 * Whether writes through the API reproduce the `_meta` of a fixture Resource (a description; Metadata extension,
 * D188): a version, the content hash (META_DOC_HASH, as the Server computes it) and the `created` event, plus the `updated` event exactly when the version is above 1 (a create, then one update
 * per version, META_DOC_VERSION). Timestamps cannot be reproduced; expectations check their form only.
 */
export function replayable(resource: Record<string, unknown>): boolean {
  const meta = isRecord(resource.value) ? resource.value._meta : undefined;
  if (!isRecord(meta) || meta.type !== "object" || !isRecord(meta.value)) return false;
  const { version, events, hash, ...rest } = meta.value;
  if (Object.keys(rest).length > 0) return false;
  if (hash !== undefined && hash !== metaHash(fromDescription(resource, { codec }) as Resource, codec)) return false;
  if (version !== undefined && !(typeof version === "number" && Number.isInteger(version) && version >= 1)) return false;
  const list = isRecord(events) && events.type === "object" && isRecord(events.value) ? events.value : events === undefined ? {} : undefined;
  if (list === undefined || Object.keys(list).some((k) => k !== "created" && k !== "updated")) return false;
  for (const event of Object.values(list)) if (!(isRecord(event) && isRecord(event.value) && Object.keys(event.value).every((k) => k === "timestamp"))) return false;
  return Object.hasOwn(list, "updated") === (typeof version === "number" && version > 1);
}

/** `value` without the `_meta` members of its Resources (their instants are the Server's, never written by a case). */
function withoutMeta(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutMeta);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "_meta").map(([k, v]) => [k, withoutMeta(v)]));
}

// ---------------------------------------------------------------------------------------------------------------
// Grouping

/** The CRUD spec a rule belongs to: its spec directory, HTTP rules mapped to the extension their section serves. */
export function specOfRule(rule: Pick<Rule, "code" | "spec" | "file">): Notebook | "base" {
  if (rule.spec === "http") {
    if (rule.file.startsWith("06-")) return "async";
    if (rule.file.startsWith("07-")) return "schema";
    if (rule.code.startsWith("HTTP_META_")) return "metadata";
    if (rule.code.startsWith("HTTP_VIEW")) return "views";
    return "base";
  }
  return (NOTEBOOKS as readonly string[]).includes(rule.spec) ? (rule.spec as Notebook) : "base";
}

/**
 * The notebook of a case: the extension among the specs of the rules it cites (first in PRIORITY); with Base and
 * HTTP rules only, the extension it enables (first in PRIORITY); else `base`.
 */
export function notebookOf(testCase: VectorCase, rules: ReadonlyMap<string, Pick<Rule, "code" | "spec" | "file">>): Notebook {
  const specs = new Set(citedRules(testCase).map((code) => rules.get(code)).map((r) => (r === undefined ? "base" : specOfRule(r))));
  const cited = PRIORITY.find((s) => specs.has(s));
  if (cited !== undefined) return cited;
  const enabled = new Set(extensionsOf(testCase));
  return PRIORITY.find((s) => enabled.has(s)) ?? "base";
}

// ---------------------------------------------------------------------------------------------------------------
// Values

/** A fixture or state description (conformance/README.md section 4) as ECSON JSON, keeping matchers. */
export function ecsonOf(description: unknown): unknown {
  if (Array.isArray(description)) return description.map(ecsonOf);
  if (isRecord(description)) {
    if (description.type === "match") return description;
    if (description.type === "object" && isRecord(description.value) && description.entries === undefined) {
      return Object.fromEntries(Object.entries(description.value).map(([k, v]) => [k, ecsonOf(v)]));
    }
    if (description.type === "date" && typeof description.value === "string") return { $date: description.value };
  }
  return codec.encode(fromDescription(description, { codec }) as never) as JsonValue;
}

const INSTANT_IN_TEXT = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
const HTTP_DATE_IN_TEXT = /(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const HTTP_DATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** Every string inside `value`, and the ISO form of every instant among them (to compare dates in both forms). */
function stringsOf(value: unknown, into = new Set<string>()): Set<string> {
  if (typeof value === "string") {
    into.add(value);
    if (HTTP_DATE.test(value) || INSTANT.test(value)) into.add(new Date(value).toISOString());
  } else if (Array.isArray(value)) for (const v of value) stringsOf(v, into);
  else if (isRecord(value)) for (const v of Object.values(value)) stringsOf(v, into);
  return into;
}

/**
 * Rewrites an expectation for a live Server (D188): an instant the case did not write (in its fixtures or requests)
 * comes from the reference runner's injected clock, so it is checked for form only (`instant`, `http-date`, bound
 * under `instant:<ISO>` for clock steps); an injected ID (`options.ids`, async `operationIds`) is bound to the
 * actual value the first time (`bind`), or inside a longer text (`template`).
 */
export function rewriteExpected(value: unknown, written: ReadonlySet<string>, injected: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") {
    const name = injected.get(value);
    if (name !== undefined) return { type: "match", kind: "bind", name, ...formatOf(value, name) };
    if (INSTANT.test(value) && !written.has(new Date(value).toISOString())) return { type: "match", kind: "instant", bind: `instant:${new Date(value).toISOString()}` };
    if (HTTP_DATE.test(value) && !written.has(new Date(value).toISOString())) return { type: "match", kind: "http-date", bind: `instant:${new Date(value).toISOString()}` };
    const parts = splitInjected(value, injected);
    return parts.length === 1 && typeof parts[0] === "string" ? value : { type: "match", kind: "template", parts };
  }
  if (Array.isArray(value)) return value.map((v) => rewriteExpected(v, written, injected));
  if (isRecord(value)) {
    if (value.type === "match") return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewriteExpected(v, written, injected)]));
  }
  return value;
}

/** `text` split around the injected values it holds between delimiters (start, end, or not a letter or digit). */
/**
 * The form an injected value must keep on a live Server: an Operation ID is a UUIDv7 (ASYNC_OPERATION_ID), so its
 * binding also checks the form; injected Resource IDs (`options.ids`) are the Server's choice.
 */
const formatOf = (literal: string, name: string): { format?: "uuidv7" } => (name.startsWith("op") && UUIDV7.test(literal) ? { format: "uuidv7" } : {});

const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function splitInjected(text: string, injected: ReadonlyMap<string, string>): (string | { bind: string; format?: "uuidv7" })[] {
  for (const [literal, name] of injected) {
    const re = new RegExp(`(?<![A-Za-z0-9])${literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`);
    const m = re.exec(text);
    if (m === null) continue;
    const before = text.slice(0, m.index);
    const after = text.slice(m.index + literal.length);
    return [...(before === "" ? [] : splitInjected(before, injected)), { bind: name, ...formatOf(literal, name) }, ...(after === "" ? [] : splitInjected(after, injected))];
  }
  return [text];
}

/** The injected values of a case and their notebook variable names: `id1`, ... (`options.ids`), `op1`, ... */
export function injectedOf(testCase: VectorCase): Map<string, string> {
  const out = new Map<string, string>();
  const ids = testCase.options?.ids;
  if (Array.isArray(ids)) ids.forEach((id, i) => typeof id === "string" && out.set(id, `id${i + 1}`));
  const server = testCase.options?.server;
  for (const e of isRecord(server) && Array.isArray(server.extensions) ? server.extensions : []) {
    if (isRecord(e) && e.extension === "async" && isRecord(e.options) && Array.isArray(e.options.operationIds)) {
      e.options.operationIds.forEach((id, i) => typeof id === "string" && out.set(id, `op${i + 1}`));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Collections

/** The Collection a request target names (`/:collection...`, `/@schema/:collection`), decoded, or undefined. */
export function collectionOfTarget(target: string): string | undefined {
  const [path] = target.split("?") as [string];
  const segments = path.split("/");
  const first = segments[1];
  if (first === undefined || first === "") return undefined;
  if (first === "@schema") return segments[2] === undefined || segments[2] === "" ? undefined : safeDecode(segments[2]);
  if (first.startsWith("@")) return undefined;
  return safeDecode(first);
}

const safeDecode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

const SLUG = /^[a-zA-Z0-9_-]+$/;

/** Every Collection a case touches, by its vector name: fixtures, state, request targets and `$rel` targets. */
export function collectionsOf(testCase: VectorCase): string[] {
  const names = new Set<string>();
  const add = (name: string): void => {
    const base = name.includes("/") ? name.slice(0, name.indexOf("/")) : name;
    if (!base.startsWith("@") && SLUG.test(base)) names.add(base);
  };
  const fixtures = isRecord(testCase.fixtures) ? testCase.fixtures : {};
  for (const name of Object.keys(fixtures)) add(name);
  for (const step of stepsOf(testCase)) {
    if (step.op !== "http" || !isRecord(step.input)) continue;
    const target = collectionOfTarget(String(step.input.target));
    if (target !== undefined) add(target);
    if (isRecord(step.expect?.state)) for (const name of Object.keys(step.expect.state)) add(name);
  }
  if (isRecord(testCase.expect) && isRecord(testCase.expect.state)) for (const name of Object.keys(testCase.expect.state)) add(name);
  const rels = (v: unknown): void => {
    if (isRecord(v) && v.type === "unknown" && v.tag === "$rel" && isRecord(v.value) && typeof v.value.collection === "string") add(v.value.collection);
    if (isRecord(v) && isRecord(v.$rel) && typeof v.$rel.collection === "string") add(v.$rel.collection);
    if (Array.isArray(v)) v.forEach(rels);
    else if (isRecord(v)) Object.values(v).forEach(rels);
  };
  rels(fixtures);
  for (const step of stepsOf(testCase)) rels(step.input);
  return [...names];
}

/**
 * The Collections whose Server Collection a case needs (collection mode, D188): those its requests target, its
 * states list, and the `$rel` values of its requests and of the fixtures of those Collections reference.
 */
export function usedCollectionsOf(testCase: VectorCase): string[] {
  const used = new Set<string>();
  const base = (name: string): string => (name.includes("/") ? name.slice(0, name.indexOf("/")) : name);
  const add = (name: string): void => {
    const b = base(name);
    if (!b.startsWith("@") && SLUG.test(b)) used.add(b);
  };
  const steps = stepsOf(testCase).filter((s) => s.op === "http" && isRecord(s.input));
  for (const step of steps) {
    const input = step.input as Record<string, unknown>;
    const target = collectionOfTarget(String(input.target));
    if (target !== undefined) add(target);
    if (isRecord(step.expect?.state)) for (const name of Object.keys(step.expect.state)) add(name);
    relsOf(input, add);
  }
  if (isRecord(testCase.expect) && isRecord(testCase.expect.state)) for (const name of Object.keys(testCase.expect.state)) add(name);
  const fixtures = isRecord(testCase.fixtures) ? testCase.fixtures : {};
  for (let size = -1; size !== used.size; ) {
    size = used.size;
    for (const [name, list] of Object.entries(fixtures)) if (used.has(base(name))) relsOf(list, add);
  }
  return [...used].sort();
}

/** Whether a case reads a list that spans every Collection of the Server (`GET /@schema` and its variants). */
export function listsAll(testCase: VectorCase): boolean {
  return stepsOf(testCase).some((s) => s.op === "http" && isRecord(s.input) && /^\/(@|%40)schema(\?|$)/.test(String(s.input.target)));
}

/** Calls `add` with the Collection of every `$rel` in `value` (a description or ECSON JSON). */
function relsOf(value: unknown, add: (name: string) => void): void {
  if (isRecord(value) && value.type === "unknown" && value.tag === "$rel" && isRecord(value.value) && typeof value.value.collection === "string") add(value.value.collection);
  if (isRecord(value) && isRecord(value.$rel) && typeof value.$rel.collection === "string") add(value.$rel.collection);
  if (Array.isArray(value)) for (const v of value) relsOf(v, add);
  else if (isRecord(value)) for (const v of Object.values(value)) relsOf(v, add);
}

/**
 * Extensions whose absence a case checks (D188): a case that does not enable an extension but uses its surface
 * (paths, parameters, header fields) tests how a Server without it answers, so it is skipped on a Server that has it.
 */
export function absentOf(testCase: VectorCase): string[] {
  const enabled = new Set(extensionsOf(testCase));
  const absent = new Set<string>();
  for (const step of stepsOf(testCase)) {
    if (step.op !== "http" || !isRecord(step.input)) continue;
    const target = String(step.input.target);
    const headers = isRecord(step.input.headers) ? Object.fromEntries(Object.entries(step.input.headers).map(([k, v]) => [k.toLowerCase(), String(v)])) : {};
    const text = JSON.stringify(step.input);
    if (/\/@schema(\/|\?|$)/.test(target)) absent.add("schema");
    if (/\/@views(\/|\?|$)/.test(target)) absent.add("views");
    if (/^\/@operations(\/|\?|$)/.test(target) || /respond-async/i.test(headers.prefer ?? "") || /202-accepted/i.test(headers.expect ?? "")) absent.add("async");
    if (/[?&](@|%40)derive=/i.test(target)) absent.add("schema");
    if (/[?&](@|%40)expand=/i.test(target) || text.includes('"$rel"') || text.includes('"tag":"$rel"')) absent.add("relationships");
    // CRUD-Require of an extension (HTTP_CRUD_REQUIRE): the case is about a Server with or without it.
    for (const e of ["schema", "views", "relationships", "metadata", "async"]) if (new RegExp(`(^|[\\s,])${e}\\s*=`).test(headers["crud-require"] ?? "")) absent.add(e);
    if (text.includes("_meta") || (headers["if-match"] !== undefined && headers["if-match"].trim() !== "*") || headers["if-none-match"] !== undefined) absent.add("metadata");
  }
  return [...absent].filter((e) => !enabled.has(e)).sort();
}

// ---------------------------------------------------------------------------------------------------------------
// Rendering

export interface GeneratedCase {
  readonly file: string;
  readonly index: number;
  readonly testCase: VectorCase;
  readonly notebook: Notebook;
}

export interface ExcludedCase {
  readonly file: string;
  readonly index: number;
  readonly name: string;
  readonly reason: string;
}

const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48)
    .replace(/_+$/, "");

/** A JSON value on one line, for scripts (a script line is never `}}` alone, which would end the script). */
const json = (value: unknown): string => JSON.stringify(value);

/** A JSON object with one member per line, values on one line. */
function members(value: Record<string, unknown>, indent: string): string {
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return "{}";
  return `{\n${entries.map(([k, v]) => `${indent}  ${json(k)}: ${json(v)}`).join(",\n")}\n${indent}}`;
}

/**
 * Comment lines: `text` wrapped at 116 columns, a `#` before each line. httpyac reads a comment line whose text
 * starts with `@` as metadata (`# @name`), so no line starts with `@`: `label` starts the first one, and a line is
 * never broken before a word that starts with `@`.
 */
function comment(label: string, text: string): string {
  const words = `${label} ${text}`.split(/\s+/).filter((w) => w !== "");
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (line !== "" && line.length + 1 + word.length > 116 && !word.startsWith("@")) {
      lines.push(line);
      line = word;
    } else line = line === "" ? word : `${line} ${word}`;
  }
  if (line !== "") lines.push(line);
  return lines.map((l) => `# ${l}`).join("\n");
}

const hasBraces = (text: string): boolean => text.includes("{{") || text.includes("}}");

/** The request target with each Collection segment written as `{{c.<name>}}` and injected IDs as variables. */
function targetOf(target: string, injected: ReadonlyMap<string, string>, bound: ReadonlySet<string>): string {
  const q = target.indexOf("?");
  const path = q < 0 ? target : target.slice(0, q);
  const query = q < 0 ? "" : target.slice(q);
  const segments = path.split("/");
  const at = segments[1] === "@schema" ? 2 : segments[1]?.startsWith("@") ? -1 : 1;
  const out = segments.map((segment, i) => {
    if (i === at && segment !== "" && SLUG.test(safeDecode(segment))) return `{{c.${safeDecode(segment)}}}`;
    const name = injected.get(safeDecode(segment));
    if (name !== undefined && bound.has(name)) return `{{${name}}}`;
    return segment;
  });
  return out.join("/") + query;
}

/** A request body value with `$rel` targets (and the IDs of `@schema` documents) written as `{{c.<name>}}`. */
function bodyOf(value: unknown, schemaDocs: boolean): unknown {
  const walk = (v: unknown, top: boolean): unknown => {
    if (Array.isArray(v)) return v.map((x) => walk(x, top));
    if (!isRecord(v)) return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === "$rel" && isRecord(x) && typeof x.collection === "string" && SLUG.test(x.collection)) out[k] = { ...x, collection: `{{c.${x.collection}}}` };
      else if (top && schemaDocs && k === "_id" && typeof x === "string" && SLUG.test(x)) out[k] = `{{c.${x}}}`;
      else out[k] = walk(x, false);
    }
    return out;
  };
  return walk(value, true);
}

interface RenderedStep {
  readonly lines: string[];
}

const STANDARD_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/**
 * One request: the request line, header lines and body, or, when httpyac would read part of it as syntax (`{{`,
 * a method it cannot write, a raw body), a `{{@request}}` script that sets it after variable replacement.
 */
function renderRequest(input: Record<string, unknown>, injected: ReadonlyMap<string, string>, bound: ReadonlySet<string>): string[] {
  const method = String(input.method);
  const target = String(input.target);
  const headers = isRecord(input.headers) ? input.headers : {};
  const headerLines: [string, string][] = [];
  for (const [name, value] of Object.entries(headers)) for (const line of Array.isArray(value) ? value : [value]) headerLines.push([name, String(line)]);
  const schemaDocs = /^\/@schema(\/|\?|$)/.test(target);
  const body = input.body === undefined ? undefined : JSON.stringify(bodyOf(input.body, schemaDocs), null, 2);
  const rawBody = typeof input.bodyText === "string" ? input.bodyText : undefined;
  const bracedHeaders = headerLines.filter(([, v]) => hasBraces(v));
  const bracedBody = input.body !== undefined && hasBraces(JSON.stringify(input.body));
  const viaScript: string[] = [];
  if (!STANDARD_METHODS.has(method)) viaScript.push(`  request.method = ${json(method)};`);
  for (const [name, value] of bracedHeaders) viaScript.push(`  request.headers[${json(name)}] = ${json(value)};`);
  if (rawBody !== undefined) viaScript.push(`  request.body = ${json(rawBody)};`);
  if (bracedBody) viaScript.push(`  request.body = crud.body($global, ${json(input.body)}${schemaDocs ? ", true" : ""});`);
  const lines: string[] = [];
  if (viaScript.length > 0) {
    lines.push("# httpyac would read part of this request as its own syntax, so the script below sets it as is.", "{{@request", ...viaScript, "}}");
  }
  const lineMethod = STANDARD_METHODS.has(method) ? method : "GET";
  if (hasBraces(target)) throw new Error(`http-notebooks: target with {{ or }}: ${target}`);
  lines.push(`${lineMethod} {{baseUrl}}${targetOf(target, injected, bound)}`);
  for (const [name, value] of headerLines) if (!hasBraces(value)) lines.push(`${name}: ${value}`);
  if (body !== undefined && !bracedBody) lines.push("", body);
  return lines;
}

/** The pre-request script of a case's first request: what `crud.begin` needs (see the runtime). */
function caseSpec(testCase: VectorCase, id: string, clocked: boolean): Record<string, unknown> {
  const fixtures = isRecord(testCase.fixtures) ? testCase.fixtures : {};
  return {
    id,
    extensions: extensionsOf(testCase),
    absent: absentOf(testCase),
    collections: collectionsOf(testCase),
    used: usedCollectionsOf(testCase),
    listsAll: listsAll(testCase),
    clock: clocked,
    clockOrigin: typeof testCase.options?.clock === "string" ? new Date(testCase.options.clock).toISOString() : typeof testCase.options?.clock === "number" ? new Date(testCase.options.clock).toISOString() : DEFAULT_CLOCK,
    fixtures: Object.fromEntries(Object.entries(fixtures).map(([name, list]) => [name, ecsonOf(list)])),
  };
}

/** The expectation `crud.verify` compares, from an `http` step's `expect` (and the case's state for the last one). */
function expectationOf(expect: Record<string, unknown>, extra: Record<string, unknown>, written: ReadonlySet<string>, injected: ReadonlyMap<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = { status: expect.status };
  if (expect.headers !== undefined) out.headers = rewriteExpected(expect.headers, written, injected);
  if (expect.warnings !== undefined) out.warnings = rewriteExpected(expect.warnings, written, injected);
  if (expect.body !== undefined) out.body = rewriteExpected(expect.body, written, injected);
  if (expect.bodyText !== undefined) out.bodyText = expect.bodyText;
  if (expect.noBody === true) out.noBody = true;
  if (isRecord(expect.body) && typeof expect.body.code === "string") out.code = expect.body.code;
  const state = extra.state ?? expect.state;
  if (state !== undefined) {
    out.state = rewriteExpected(Object.fromEntries(Object.entries(state as Record<string, unknown>).map(([n, l]) => [n, l === null ? null : ecsonOf(l)])), written, injected);
    if ((extra.state !== undefined ? extra.ordered : expect.ordered) === true) out.ordered = true;
  }
  if (extra.stateSettled === true) out.stateSettled = true;
  if (extra.first === true) out.first = true;
  if (extra.creates === true) out.creates = true;
  if (extra.last === true) out.last = true;
  return out;
}

/** The regions of one case: one per `http` step, `settle` and `clock` steps folded into the next request. */
function renderCase(generated: GeneratedCase, number: number): string {
  const { testCase, file, index, notebook } = generated;
  const id = `${notebook}_${String(number).padStart(3, "0")}`;
  const steps = stepsOf(testCase);
  const injected = injectedOf(testCase);
  const written = stringsOf([withoutMeta(testCase.fixtures), steps.map((s) => s.input)]);
  const clocked = steps.some((s) => s.op === "clock");
  const httpSteps = steps.map((s, i) => ({ s, i })).filter(({ s }) => s.op === "http");
  const lastHttp = httpSteps[httpSteps.length - 1]!.i;
  const trailingSettle = steps.slice(lastHttp + 1).some((s) => s.op === "settle");
  const caseState = testCase.op === "sequence" && isRecord(testCase.expect) ? testCase.expect : undefined;
  const rules = citedRules(testCase);
  const regions: string[] = [];
  const bound = new Set<string>();
  let pending: { settle: boolean; clock?: string } = { settle: false };
  let k = 0;
  for (const [i, s] of steps.entries()) {
    if (s.op === "settle") {
      pending.settle = true;
      continue;
    }
    if (s.op === "clock") {
      pending.clock = new Date(String(s.input)).toISOString();
      continue;
    }
    const input = s.input as Record<string, unknown>;
    const first = k === 0;
    const name = httpSteps.length === 1 ? `${id}_${slug(testCase.name)}` : `${id}_s${k + 1}_${slug(testCase.name)}`.slice(0, 64);
    const lines: string[] = ["###"];
    if (first) {
      lines.push(comment("Case:", testCase.name));
      lines.push(comment("Rules:", rules.join(", ")));
      lines.push(`# Vector: ${file}, case ${index}`);
      if (testCase.note !== undefined) lines.push(comment("Note:", testCase.note));
    } else {
      const when = `${pending.settle ? ", after the accepted operations completed" : ""}${pending.clock !== undefined ? `, once the clock reached ${pending.clock}` : ""}`;
      lines.push(comment(`Step ${k + 1} of ${httpSteps.length}${when}:`, testCase.name));
    }
    lines.push(`# @name ${name}`);
    lines.push("{{");
    if (first) lines.push(`  await crud.begin({ exports, $global, httpRegion }, ${members(caseSpec(testCase, id, clocked), "  ")});`);
    else lines.push(`  await crud.step({ exports, $global, httpRegion }, ${json({ settle: pending.settle, ...(pending.clock === undefined ? {} : { clock: pending.clock }) })});`);
    lines.push("}}");
    lines.push(...renderRequest(input, injected, bound));
    const last = i === lastHttp;
    const extra: Record<string, unknown> = first ? { first: true } : {};
    // A create on a Collection the case does not seed relies on implicit creation (COLLECTION_CREATE_IMPLICIT, MAY).
    const target = collectionOfTarget(String(input.target));
    if (first && input.method === "POST" && target !== undefined && !Object.keys(isRecord(testCase.fixtures) ? testCase.fixtures : {}).some((f) => f === target || f.startsWith(`${target}/`))) extra.creates = true;
    if (last) {
      extra.last = true;
      if (caseState !== undefined && caseState.state !== undefined) {
        extra.state = { ...(isRecord(s.expect?.state) ? s.expect.state : {}), ...(caseState.state as Record<string, unknown>) };
        extra.ordered = caseState.ordered;
        extra.stateSettled = trailingSettle;
      }
    }
    lines.push("", "{{", `  await crud.verify({ request, response, exports, $global, httpRegion }, ${members(expectationOf(s.expect ?? {}, extra, written, injected), "  ")});`, "}}");
    for (const name of injected.values()) bound.add(name);
    regions.push(lines.join("\n"));
    pending = { settle: false };
    k++;
  }
  return regions.join("\n\n");
}

const HEADER = (notebook: Notebook, count: number): string => `# CRUD API conformance: ${TITLES[notebook]} (${count} cases)
#
# Generated by scripts/http-notebooks.ts from conformance/vectors/http/*.json. Do not edit: run \`bun run notebooks\`.
# Each request below is one vector case, run black box against a live Server (D188, conformance/README.md section 10).
#
# THE SUITE CREATES, CHANGES AND DELETES DATA. Run it only against a test Server:
#
#   npx httpyac send ${notebook}.http --all --var baseUrl=http://localhost:3000 --var confirmWrites=true
#
# Variables: baseUrl (required), confirmWrites=true (required), collection (one existing Collection for Servers that
# do not create Collections implicitly), clockTests=true (cases that wait for the Server's clock), maxClockWait (ms,
# default 60000), settleTimeout (ms, default 30000), prefix (Collection name prefix, default unique per run),
# absentReadsAsNull=true (a Data source that reads every column of a table, a missing value as null).
#
# {{c.orders}} is the vector's Collection \`orders\`, renamed for each case (crud-conformance-test-<run>-<case>-orders,
# such as crud-conformance-test-20261207t213045-k3f9-12-orders) so cases never share data and anyone looking at the
# Data source sees what made it. Runs leave empty Collections behind (Base cannot delete a Collection): on a test
# Server used often, give a fixed Collection with collection=<slug>, which the suite empties and reuses.
# crud.begin seeds the case's fixtures through POST and skips the case when the Server lacks what it needs;
# crud.verify compares the response with the vector's expectation; both live in ${RUNTIME}.

{{
  const crud = require('./${RUNTIME}');
  exports.crud = crud;
  await crud.init({ exports, $global, $context, httpRegion });
}}
`;

/** The notebook of one spec. */
export function renderNotebook(notebook: Notebook, cases: readonly GeneratedCase[]): string {
  return `${HEADER(notebook, cases.length)}\n${cases.map((c, i) => renderCase(c, i + 1)).join("\n\n")}\n`;
}

/** REPORT.md: how many cases each notebook got and every case left out, with its reason. */
export function renderReport(generated: readonly GeneratedCase[], excluded: readonly ExcludedCase[], requests: ReadonlyMap<Notebook, number>): string {
  const lines = [
    "# HTTP notebooks: generation report",
    "",
    "Generated by `scripts/http-notebooks.ts` (`bun run notebooks`). Do not edit.",
    "",
    `HTTP vector cases: ${generated.length + excluded.length}. Generated: ${generated.length} (${[...requests.values()].reduce((a, b) => a + b, 0)} requests). Left out: ${excluded.length}.`,
    "",
    "## Notebooks",
    "",
  ];
  for (const notebook of NOTEBOOKS) {
    const count = generated.filter((g) => g.notebook === notebook).length;
    if (count > 0) lines.push(`- \`${notebook}.http\`: ${count} cases, ${requests.get(notebook) ?? 0} requests`);
  }
  lines.push("", "## Left out (in-process only)", "", "A case is left out when only the reference runner can reproduce it (D188). By reason:", "");
  const byReason = new Map<string, ExcludedCase[]>();
  for (const e of excluded) byReason.set(e.reason, [...(byReason.get(e.reason) ?? []), e]);
  for (const [reason, list] of [...byReason].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))) lines.push(`- ${reason}: ${list.length}`);
  lines.push("", "### Cases", "");
  for (const e of excluded) lines.push(`- \`${e.file}\` case ${e.index}, ${e.name}: ${e.reason}`);
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// Files

export interface Generation {
  readonly files: ReadonlyMap<string, string>;
  readonly generated: readonly GeneratedCase[];
  readonly excluded: readonly ExcludedCase[];
}

/** Every generated file, by path relative to the notebooks directory, for the vectors and specs under `root`. */
export function generate(root: string = repoRoot, files: readonly LoadedVectorFile[] = loadVectorFiles(root)): Generation {
  const rules = new Map(loadRules(root).map((r) => [r.code, r]));
  const generated: GeneratedCase[] = [];
  const excluded: ExcludedCase[] = [];
  const sorted = [...files].filter((f) => f.file.startsWith("vectors/http/")).sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  for (const file of sorted) {
    const name = file.file.replace(/^vectors\//, "");
    file.cases.forEach((testCase, index) => {
      const c = classify(testCase);
      if (c.blackBox) generated.push({ file: name, index, testCase, notebook: notebookOf(testCase, rules) });
      else excluded.push({ file: name, index, name: testCase.name, reason: c.reason });
    });
  }
  const out = new Map<string, string>();
  const requests = new Map<Notebook, number>();
  for (const notebook of NOTEBOOKS) {
    const cases = generated.filter((g) => g.notebook === notebook);
    if (cases.length === 0) continue;
    requests.set(notebook, cases.reduce((n, g) => n + stepsOf(g.testCase).filter((s) => s.op === "http").length, 0));
    out.set(`${notebook}.http`, renderNotebook(notebook, cases));
  }
  out.set("REPORT.md", renderReport(generated, excluded, requests));
  return { files: out, generated, excluded };
}

/** The directories the files go to: the repository's copy and the package's. */
export const outputDirs = (root: string = repoRoot): string[] => [join(root, "conformance", "http"), join(root, "packages", "conformance", "http")];

/** The content each output directory must hold: the generated files, plus the runtime copied into the package. */
function expectedFiles(root: string): Map<string, Map<string, string>> {
  const { files } = generate(root);
  const [repo, pkg] = outputDirs(root) as [string, string];
  const runtime = readFileSync(join(repo, RUNTIME), "utf8");
  return new Map([
    [repo, new Map(files)],
    [pkg, new Map([...files, [RUNTIME, runtime]])],
  ]);
}

/** Files of a directory the generator owns (`.http`, REPORT.md and, in the package, the runtime). */
const owned = (dir: string, withRuntime: boolean): string[] =>
  existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".http") || f === "REPORT.md" || (withRuntime && f === RUNTIME)) : [];

export function writeNotebooks(root: string = repoRoot): void {
  const [repo] = outputDirs(root);
  for (const [dir, files] of expectedFiles(root)) {
    mkdirSync(dir, { recursive: true });
    for (const stale of owned(dir, dir !== repo)) if (!files.has(stale)) rmSync(join(dir, stale));
    for (const [file, content] of files) writeFileSync(join(dir, file), content);
  }
}

/** The stale files (missing, different or left over), as paths relative to `root`; empty when all are fresh. */
export function staleNotebooks(root: string = repoRoot): string[] {
  const [repo] = outputDirs(root);
  const stale: string[] = [];
  for (const [dir, files] of expectedFiles(root)) {
    for (const [file, content] of files) {
      const path = join(dir, file);
      if (!existsSync(path) || readFileSync(path, "utf8") !== content) stale.push(path);
    }
    for (const extra of owned(dir, dir !== repo)) if (!files.has(extra)) stale.push(join(dir, extra));
  }
  return stale.map((p) => p.slice(root.length + 1));
}

/** Command line entry. `--root <dir>` works on another repository layout (tests). Returns the exit code. */
export function main(argv: readonly string[]): number {
  const at = argv.indexOf("--root");
  const root = at >= 0 && argv[at + 1] !== undefined ? (argv[at + 1] as string) : repoRoot;
  if (argv.includes("--check")) {
    const stale = staleNotebooks(root);
    if (stale.length > 0) {
      console.error(`HTTP notebooks are stale (${stale.join(", ")}): run \`bun run notebooks\` and commit the result.`);
      return 1;
    }
    console.log("HTTP notebooks are up to date.");
    return 0;
  }
  writeNotebooks(root);
  const { generated, excluded } = generate(root);
  console.log(`Generated ${generated.length} HTTP cases into conformance/http/ and packages/conformance/http/ (${excluded.length} left out, see REPORT.md).`);
  return 0;
}

// See scripts/bundle-vectors.ts: `import.meta.main` does not exist before Node 24.2.
const isEntry = import.meta.main ?? (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isEntry) process.exit(main(process.argv.slice(2)));
