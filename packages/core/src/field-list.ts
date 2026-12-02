// Field lists (Base section 3.3.1): the common form of the Projection and Sorting Parameters.
import { formatPath, parsePath, UnQueryError } from "@unquery/core";
import { CrudError } from "./errors.ts";
import type { Path, SortPath } from "./types.ts";

/**
 * One item of a field list: a field path and whether it carries the `-` modifier (omit, or descending). The path is a
 * `SortPath`, with indexes, only for the Sorting Parameter (FIELD_LIST_NO_INDEX, SORTING_ARRAY_PATH).
 */
export interface FieldListItem<P extends SortPath = Path> {
  readonly path: P;
  readonly modifier: boolean;
}

export interface FieldListOptions {
  /** `target` of the `INVALID_INPUT` error, such as the name of the parameter (`fields`, `sort`). */
  readonly target?: string;
  /**
   * Accepts array indexes (UnQuery PATH_INDEX), as numbers in the path. Only the Sorting Parameter has them
   * (FIELD_LIST_NO_INDEX, SORTING_ARRAY_PATH); default false: an index fails.
   */
  readonly indexes?: boolean;
}

const COMMA = ",";
const DQUOTE = '"';
const DOT = ".";
const HYPHEN = "-";

function invalid(rule: string, message: string, options: FieldListOptions, extra?: { cause?: unknown; unqueryCode?: string }): CrudError {
  return new CrudError("INVALID_INPUT", message, {
    rule,
    ...(options.target !== undefined ? { target: options.target } : {}),
    ...(extra?.unqueryCode !== undefined ? { data: { unqueryCode: extra.unqueryCode } } : {}),
    ...(extra?.cause !== undefined ? { cause: extra.cause } : {}),
  });
}

// FIELD_LIST_TEXT: items are separated by `,` outside double-quoted segments. A `""` inside a quoted
// segment toggles the state twice, so it needs no special case; the path grammar checks the rest.
function splitItems(text: string): string[] {
  const items: string[] = [];
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === DQUOTE) quoted = !quoted;
    else if (c === COMMA && !quoted) {
      items.push(text.slice(start, i));
      start = i + 1;
    }
  }
  items.push(text.slice(start));
  return items;
}

// FIELD_LIST_TEXT: a segment that starts with `-` must be quoted, so that the modifier is never
// ambiguous (`--a` and `a.-b` are rejected; `-"-a"` and `a."-b"` are accepted).
function hasUnquotedHyphenSegment(pathText: string): boolean {
  let quoted = false;
  let segmentStart = true;
  for (const c of pathText) {
    if (segmentStart && !quoted && c === HYPHEN) return true;
    segmentStart = false;
    if (c === DQUOTE) quoted = !quoted;
    else if (c === DOT && !quoted) segmentStart = true;
  }
  return false;
}

function parseItem(text: unknown, options: FieldListOptions): FieldListItem<SortPath> {
  if (typeof text !== "string") throw invalid("FIELD_LIST_PATHS", "a field list item must be a string", options);
  // Decision: no trimming. FIELDS_NAMES allows spaces anywhere in a name, so `a, b` lists `a` and ` b`;
  // the modifier is only a `-` in the first position (` -a` names the Field ` -a`).
  const modifier = text.startsWith(HYPHEN);
  const pathText = modifier ? text.slice(1) : text;
  if (pathText === "") throw invalid("FIELD_LIST_PATHS", "a field list item must not be empty", options);
  if (hasUnquotedHyphenSegment(pathText)) {
    throw invalid("FIELD_LIST_PATHS", `a segment that starts with "-" must be quoted: ${JSON.stringify(text)}`, options);
  }
  let elements: ReturnType<typeof parsePath>;
  try {
    elements = parsePath(pathText); // FIELD_LIST_PATHS: UnQuery PATH_DOT_NOTATION (quoting, PATH_RESERVED_START)
  } catch (error) {
    if (!(error instanceof UnQueryError)) throw error;
    throw invalid("FIELD_LIST_PATHS", `invalid field path ${JSON.stringify(pathText)}: ${error.message}`, options, {
      cause: error,
      unqueryCode: error.code,
    });
  }
  // FIELD_LIST_NO_INDEX: array indexes (UnQuery PATH_INDEX) are not defined in field lists. A segment made
  // of digits (`items.0`) is a field name (PATH_NUMERIC_SEGMENT), not an index.
  // FIELD_LIST_NO_INDEX: indexes only in the Sorting Parameter (SORTING_ARRAY_PATH).
  if (options.indexes !== true && elements.some((element) => typeof element === "number")) {
    throw invalid("FIELD_LIST_NO_INDEX", `field list items must not have array indexes: ${JSON.stringify(pathText)}`, options);
  }
  return { path: elements, modifier };
}

/**
 * Reads a field list: text (FIELD_LIST_TEXT) or an array with one item per element (the JSON array form that
 * Protocols MAY use, with the same `-` convention; an unquoted `,` is allowed there since nothing is split).
 * `""` and `[]` are the empty list. Duplicate paths are kept as given. Failures are `INVALID_INPUT` errors with
 * rule FIELD_LIST_NO_INDEX (an index, unless `options.indexes`) or FIELD_LIST_PATHS (anything else, such as an
 * empty item in `a,,b`).
 */
export function parseFieldList(input: string | readonly string[], options: FieldListOptions & { readonly indexes: true }): FieldListItem<SortPath>[];
export function parseFieldList(input: string | readonly string[], options?: FieldListOptions & { readonly indexes?: false }): FieldListItem[];
export function parseFieldList(input: string | readonly string[], options?: FieldListOptions): FieldListItem<SortPath>[];
export function parseFieldList(input: string | readonly string[], options: FieldListOptions = {}): FieldListItem<SortPath>[] {
  if (typeof input === "string") return input === "" ? [] : splitItems(input).map((item) => parseItem(item, options));
  if (!Array.isArray(input)) throw invalid("FIELD_LIST_PATHS", "a field list must be text or an array of strings", options);
  return input.map((item) => parseItem(item, options));
}

// FIELD_LIST_TEXT: quote a segment when the path grammar needs it (`.`, `"`, `[`, `]`) or when it contains
// `,` or starts with `-`.
function formatSegment(segment: string): string {
  const needsQuotes = /[.,"[\]]/.test(segment) || segment.startsWith(HYPHEN);
  return needsQuotes ? DQUOTE + segment.replaceAll(DQUOTE, DQUOTE + DQUOTE) + DQUOTE : segment;
}

/**
 * Writes one field path as an item of a field list (FIELD_LIST_TEXT), without modifier; indexes as `[n]` (UnQuery
 * PATH_INDEX). Throws UnQueryError for a path UnQuery rejects (PATH_DOT_NOTATION).
 */
export function formatFieldPath(path: SortPath): string {
  formatPath(path); // validates the path (PATH_DOT_NOTATION, PATH_INDEX); throws UnQueryError otherwise
  let text = "";
  for (const element of path) {
    if (typeof element === "number") text += `[${element}]`;
    else text += (text === "" ? "" : DOT) + formatSegment(element);
  }
  return text;
}

/**
 * Writes a field list as text (FIELD_LIST_TEXT); `parseFieldList` reads it back to the same items (with
 * `{ indexes: true }` when a path has indexes).
 */
export function formatFieldList(items: readonly FieldListItem<SortPath>[]): string {
  return items.map((item) => (item.modifier ? HYPHEN : "") + formatFieldPath(item.path)).join(COMMA);
}
