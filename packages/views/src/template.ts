// D158: a purpose-built Mustache renderer (VIEW_TEMPLATE, VIEW_TEMPLATE_ENCODING). A general Mustache library inserts the
// value of `{{{x}}}` and `{{&x}}` as raw text; here every interpolation is handed to an encoder (`renderText`) or kept as a
// bound value (`renderSegments`), so no value ever becomes raw text of a query. Supported: variables, dotted names, the
// implicit iterator, sections, inverted sections, comments, partials, set delimiters and the standalone-line rules.
// Not supported: lambdas (a function never reaches a template, it is missing) and inheritance.

/** A parse error (or a partial nested too deep) of a template: `offset` is the index of the offending tag in the text. */
export class TemplateError extends Error {
  readonly offset: number;

  constructor(message: string, offset: number) {
    super(message);
    this.name = "TemplateError";
    this.offset = offset;
  }
}

type Path = readonly string[] | ".";

type Node =
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "var"; readonly path: Path; readonly raw: boolean }
  | { readonly type: "section"; readonly path: Path; readonly inverted: boolean; readonly children: readonly Node[] }
  | { readonly type: "partial"; readonly name: string; readonly indent: string; readonly offset: number };

/** A parsed template (opaque: build it with `parseTemplate`). */
export interface Template {
  readonly nodes: readonly Node[];
}

type Token =
  | { type: "text"; value: string }
  | { type: "var"; path: Path; raw: boolean; offset: number }
  | { type: "open"; path: Path; inverted: boolean; offset: number }
  | { type: "close"; path: Path; offset: number }
  | { type: "comment"; offset: number }
  | { type: "delimiters"; offset: number }
  | { type: "partial"; name: string; offset: number; indent: string };

const SPACES = /^[ \t]*$/;
/** S86: sections nest at most this deep in one template (checked at parse), partials at most this deep (at render). */
export const MAX_DEPTH = 64;
/** S86: the rendered text of one template, in UTF-16 code units (1 MiB), encoded values included. */
export const MAX_RENDER_TEXT = 1024 * 1024;
/** S86: the nodes one rendering visits (text, values, each item of a section, partials): bounds bound segments and empty loops. */
export const MAX_RENDER_NODES = 1024 * 1024;

/**
 * S86: the size a value adds to a rendering, in text units: the characters of strings and keys, the length of byte
 * arrays, one for every other scalar, array element or member. Counting stops as soon as it exceeds `limit`, so a huge
 * value costs at most the budget it is checked against.
 */
export function valueSize(value: unknown, limit: number): number {
  let size = 0;
  const pending: unknown[] = [value];
  while (pending.length > 0 && size <= limit) {
    const item = pending.pop();
    if (typeof item === "string") size += item.length;
    else if (ArrayBuffer.isView(item)) size += item.byteLength;
    else if (Array.isArray(item)) {
      size += 1;
      for (let i = item.length - 1; i >= 0 && size + pending.length <= limit; i--) pending.push(item[i]);
    } else if (item !== null && typeof item === "object" && (Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null)) {
      size += 1;
      for (const key of Object.keys(item)) {
        if (size > limit) break;
        size += key.length;
        pending.push((item as Record<string, unknown>)[key]);
      }
    } else size += 1;
  }
  return size;
}

/** S86: a rendering exceeded its budget (`MAX_RENDER_TEXT` or `MAX_RENDER_NODES`). */
export class RenderLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RenderLimitError";
  }
}

function parsePath(name: string, offset: number): Path {
  if (name === "") throw new TemplateError("empty tag name", offset);
  if (name === ".") return ".";
  return name.split(".");
}

/** Splits the text into text tokens (each ends at most at a line break) and tag tokens, following the delimiter changes. */
function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let open = "{{";
  let close = "}}";
  let i = 0;
  const pushText = (value: string): void => {
    let start = 0;
    for (;;) {
      const newline = value.indexOf("\n", start);
      if (newline === -1) break;
      tokens.push({ type: "text", value: value.slice(start, newline + 1) });
      start = newline + 1;
    }
    if (start < value.length) tokens.push({ type: "text", value: value.slice(start) });
  };
  while (i < text.length) {
    const tagStart = text.indexOf(open, i);
    if (tagStart === -1) {
      pushText(text.slice(i));
      break;
    }
    pushText(text.slice(i, tagStart));
    let cursor = tagStart + open.length;
    const kind = text[cursor];
    if (kind === "!") {
      const end = text.indexOf(close, cursor + 1);
      if (end === -1) throw new TemplateError("unclosed tag", tagStart);
      tokens.push({ type: "comment", offset: tagStart });
      i = end + close.length;
    } else if (kind === "=") {
      const end = text.indexOf("=" + close, cursor + 1);
      if (end === -1) throw new TemplateError("unclosed tag", tagStart);
      const parts = text.slice(cursor + 1, end).trim().split(/\s+/);
      if (parts.length !== 2 || parts[0] === "" || parts[1] === "" || parts.some((part) => part.includes("="))) {
        throw new TemplateError("bad delimiter change: expected two delimiters without spaces or =", tagStart);
      }
      i = end + 1 + close.length; // the closing delimiter in force when the tag was opened
      open = parts[0] as string;
      close = parts[1] as string;
      tokens.push({ type: "delimiters", offset: tagStart });
    } else if (kind === "{") {
      const end = text.indexOf("}" + close, cursor + 1);
      if (end === -1) throw new TemplateError("unclosed tag", tagStart);
      const path = parsePath(text.slice(cursor + 1, end).trim(), tagStart);
      tokens.push({ type: "var", path, raw: true, offset: tagStart });
      i = end + 1 + close.length;
    } else {
      const end = text.indexOf(close, cursor);
      if (end === -1) throw new TemplateError("unclosed tag", tagStart);
      let marker = "";
      if (kind !== undefined && "#^/>&".includes(kind)) {
        marker = kind;
        cursor++;
      }
      const name = text.slice(cursor, end).trim();
      i = end + close.length;
      if (marker === "#" || marker === "^") tokens.push({ type: "open", path: parsePath(name, tagStart), inverted: marker === "^", offset: tagStart });
      else if (marker === "/") tokens.push({ type: "close", path: parsePath(name, tagStart), offset: tagStart });
      else if (marker === ">") tokens.push({ type: "partial", name, offset: tagStart, indent: "" });
      else tokens.push({ type: "var", path: parsePath(name, tagStart), raw: marker === "&", offset: tagStart });
    }
  }
  return tokens;
}

/** Standalone lines: a line with one tag of a standalone kind and only spaces and tabs besides loses its whitespace and line break. */
function stripStandalone(tokens: Token[]): Token[] {
  const result: Token[] = [];
  let line: Token[] = [];
  const flush = (): void => {
    const tags = line.filter((token) => token.type !== "text");
    const standalone =
      tags.length === 1 &&
      (tags[0] as Token).type !== "var" &&
      line.every((token) => token.type !== "text" || SPACES.test(token.value.replace(/\r?\n$/, "")));
    if (standalone) {
      const tag = tags[0] as Token;
      const first = line[0] as Token;
      if (tag.type === "partial" && first !== tag && first.type === "text") tag.indent = first.value;
      result.push(tag);
    } else {
      result.push(...line);
    }
    line = [];
  };
  for (const token of tokens) {
    line.push(token);
    if (token.type === "text" && token.value.endsWith("\n")) flush();
  }
  if (line.length > 0) flush();
  return result;
}

/**
 * Parses a template. Throws `TemplateError` for an unclosed or mismatched section, a bad delimiter change, an unclosed
 * tag, or sections nested deeper than `MAX_DEPTH` (S86).
 */
export function parseTemplate(text: string): Template {
  const root: Node[] = [];
  const stack: { path: Path; inverted: boolean; offset: number; children: Node[] }[] = [];
  let current = root;
  for (const token of stripStandalone(tokenize(text))) {
    switch (token.type) {
      case "text": {
        const last = current[current.length - 1];
        if (last?.type === "text") current[current.length - 1] = { type: "text", value: last.value + token.value };
        else current.push({ type: "text", value: token.value });
        break;
      }
      case "var":
        current.push({ type: "var", path: token.path, raw: token.raw });
        break;
      case "partial":
        current.push({ type: "partial", name: token.name, indent: token.indent, offset: token.offset });
        break;
      case "open": {
        if (stack.length >= MAX_DEPTH) throw new TemplateError(`sections nested deeper than ${MAX_DEPTH}`, token.offset);
        const frame = { path: token.path, inverted: token.inverted, offset: token.offset, children: [] as Node[] };
        stack.push(frame);
        current = frame.children;
        break;
      }
      case "close": {
        const frame = stack.pop();
        if (frame === undefined) throw new TemplateError(`unexpected closing tag {{/${pathName(token.path)}}}`, token.offset);
        if (pathName(frame.path) !== pathName(token.path)) {
          throw new TemplateError(`mismatched closing tag: {{/${pathName(token.path)}}} closes {{${frame.inverted ? "^" : "#"}${pathName(frame.path)}}}`, token.offset);
        }
        current = stack.length === 0 ? root : (stack[stack.length - 1] as { children: Node[] }).children;
        current.push({ type: "section", path: frame.path, inverted: frame.inverted, children: frame.children });
        break;
      }
      default:
        break; // comments and delimiter changes leave no node
    }
  }
  const unclosed = stack[stack.length - 1];
  if (unclosed !== undefined) throw new TemplateError(`unclosed section {{${unclosed.inverted ? "^" : "#"}${pathName(unclosed.path)}}}`, unclosed.offset);
  return { nodes: root };
}

function pathName(path: Path): string {
  return path === "." ? "." : path.join(".");
}

// ---- rendering ----------------------------------------------------------------------------------------------------

/** A member of a context: an own, defined, non-function member of a plain object or class instance (never of an array). */
function member(context: unknown, key: string): { found: true; value: unknown } | { found: false } {
  if (context === null || typeof context !== "object" || Array.isArray(context)) return { found: false };
  if (!Object.hasOwn(context, key)) return { found: false };
  const value = (context as Record<string, unknown>)[key];
  if (value === undefined || typeof value === "function") return { found: false };
  return { found: true, value };
}

/** Context stack lookup: the first component is searched from the top, the rest are members of the value found (D158). */
function lookup(stack: readonly unknown[], path: Path): unknown {
  if (path === ".") {
    const top = stack[stack.length - 1];
    return typeof top === "function" ? undefined : top;
  }
  let value: unknown;
  let found = false;
  for (let i = stack.length - 1; i >= 0; i--) {
    const hit = member(stack[i], path[0] as string);
    if (hit.found) {
      value = hit.value;
      found = true;
      break;
    }
  }
  if (!found) return undefined;
  for (let i = 1; i < path.length; i++) {
    const hit = member(value, path[i] as string);
    if (!hit.found) return undefined;
    value = hit.value;
  }
  return value;
}

/** Section truthiness (S78): missing, null, false and the empty list are not set; 0 and "" are. */
function isSet(value: unknown): boolean {
  return !(value === undefined || value === null || value === false || (Array.isArray(value) && value.length === 0));
}

function indented(text: string, indent: string): string {
  if (indent === "") return text;
  return text.replace(/^(?=[^\r\n])/gm, indent);
}

type Emit = (item: { text: string } | { value: unknown; raw: boolean }) => void;

/** S86: what one rendering may still spend. */
interface Budget {
  nodes: number;
}

function spend(budget: Budget): void {
  if (--budget.nodes < 0) throw new RenderLimitError(`the template renders more than ${MAX_RENDER_NODES} nodes`);
}

function renderNodes(
  nodes: readonly Node[],
  stack: unknown[],
  partials: Readonly<Record<string, string>> | undefined,
  cache: Map<string, Template>,
  depth: number,
  emit: Emit,
  budget: Budget,
): void {
  for (const node of nodes) {
    spend(budget);
    switch (node.type) {
      case "text":
        emit({ text: node.value });
        break;
      case "var": {
        const value = lookup(stack, node.path);
        if (value !== undefined && value !== null) emit({ value, raw: node.raw });
        break;
      }
      case "section": {
        const value = lookup(stack, node.path);
        if (node.inverted) {
          if (!isSet(value)) renderNodes(node.children, stack, partials, cache, depth, emit, budget);
        } else if (isSet(value)) {
          for (const item of Array.isArray(value) ? value : [value]) {
            spend(budget);
            stack.push(item);
            renderNodes(node.children, stack, partials, cache, depth, emit, budget);
            stack.pop();
          }
        }
        break;
      }
      case "partial": {
        if (partials === undefined || !Object.hasOwn(partials, node.name)) break;
        if (depth >= MAX_DEPTH) throw new TemplateError("partials nested too deep", node.offset);
        const key = `${node.indent}\u0000${node.name}`;
        let template = cache.get(key);
        if (template === undefined) {
          template = parseTemplate(indented(partials[node.name] as string, node.indent));
          cache.set(key, template);
        }
        renderNodes(template.nodes, stack, partials, cache, depth + 1, emit, budget);
        break;
      }
    }
  }
}

function run(template: Template, data: unknown, partials: Readonly<Record<string, string>> | undefined, emit: Emit): void {
  renderNodes(template.nodes, [data], partials, new Map(), 0, emit, { nodes: MAX_RENDER_NODES });
}

const tooLong = (): RenderLimitError => new RenderLimitError(`the template renders more than ${MAX_RENDER_TEXT} characters`);

const TAIL_LENGTH = 64;
const isBlank = (code: number): boolean => code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a;

/**
 * The last `TAIL_LENGTH` characters of the output so far, with a run of whitespace at its end collapsed to one space (S84:
 * the SQL grammar reads any run of whitespace as one separator). The tail is complete, not cut, when it is shorter than
 * `TAIL_LENGTH`. Costs time in the size of the new text only, never of the whole output.
 */
function nextTail(tail: string, text: string): string {
  if (text === "") return tail;
  const joined = tail + text;
  let end = joined.length;
  while (end > 0 && isBlank(joined.charCodeAt(end - 1))) end--;
  if (end === joined.length) return joined.slice(-TAIL_LENGTH);
  return joined.slice(Math.max(0, end - (TAIL_LENGTH - 1)), end) + " ";
}

/**
 * Renders a template to text. Every interpolation that has a value (not missing, not `null`, S73) goes through `encode`,
 * with the tag kind (`escaped` for `{{x}}`, `raw` for `{{{x}}}` and `{{&x}}`) and the tail of the text rendered before the
 * tag (`nextTail`, S84); the result is inserted as is. The caller decides the encoding, so no value is ever inserted as raw
 * text (VIEW_TEMPLATE_ENCODING). `partials` maps a partial name to its template text; a missing partial renders empty. Past
 * `MAX_RENDER_TEXT` characters or `MAX_RENDER_NODES` nodes visited it throws `RenderLimitError` (S86).
 */
export function renderText(
  template: Template,
  data: unknown,
  encode: (value: unknown, tag: "escaped" | "raw", tail: string) => string,
  partials?: Readonly<Record<string, string>>,
): string {
  let output = "";
  let tail = "";
  run(template, data, partials, (item) => {
    const text = "text" in item ? item.text : encode(item.value, item.raw ? "raw" : "escaped", tail);
    if (output.length + text.length > MAX_RENDER_TEXT) throw tooLong();
    output += text;
    tail = nextTail(tail, text);
  });
  return output;
}

/**
 * VIEW_QUERY_READ_ONLY (S110): the template rendered without data, every interpolation a placeholder `{ value: null }`,
 * for the provider's write-time check of a native query (`Provider.checkViewQuery`). `minimal`: no section taken and
 * every inverted section rendered (what an empty data object gives, with a value at each tag); `maximal`: every
 * section rendered once in the current context and no inverted section. Partials render empty, as in `renderQuery`,
 * which passes none. Adjacent text is merged; the budget is the template's own size, so no limit applies.
 */
export function placeholderSegments(template: Template, mode: "minimal" | "maximal"): (string | { value: null })[] {
  const segments: (string | { value: null })[] = [];
  const visit = (nodes: readonly Node[]): void => {
    for (const node of nodes) {
      switch (node.type) {
        case "text": {
          if (node.value === "") break;
          const last = segments[segments.length - 1];
          if (typeof last === "string") segments[segments.length - 1] = last + node.value;
          else segments.push(node.value);
          break;
        }
        case "var":
          segments.push({ value: null });
          break;
        case "section":
          if (node.inverted === (mode === "minimal")) visit(node.children);
          break;
        case "partial":
          break;
      }
    }
  };
  visit(template.nodes);
  return segments;
}

/**
 * Renders a template to text segments and bound values (for the native formats): the value of an interpolation stays a
 * value. Adjacent text is merged. The same budget as `renderText` applies to the text and to the nodes visited; a bound
 * value is one node and counts its `valueSize` against the text budget (S86).
 */
export function renderSegments(template: Template, data: unknown, partials?: Readonly<Record<string, string>>): (string | { value: unknown })[] {
  const segments: (string | { value: unknown })[] = [];
  let length = 0;
  run(template, data, partials, (item) => {
    if ("value" in item) {
      length += valueSize(item.value, MAX_RENDER_TEXT - length);
      if (length > MAX_RENDER_TEXT) throw tooLong();
      segments.push({ value: item.value });
      return;
    }
    if (item.text === "") return;
    length += item.text.length;
    if (length > MAX_RENDER_TEXT) throw tooLong();
    const last = segments[segments.length - 1];
    if (typeof last === "string") segments[segments.length - 1] = last + item.text;
    else segments.push(item.text);
  });
  return segments;
}
