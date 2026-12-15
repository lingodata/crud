// D283 (NOTION2, ruling 5; P4): strings in title and rich_text properties. A string is written as plain text objects
// without annotations or links, split every 2000 UTF-16 code units (never inside a surrogate pair), at most 100
// objects; `""` is written as no object and read back as `""`. Notion drops `\r`, C0 controls other than `\t` and
// `\n`, U+2028 and lone surrogates silently, so strings holding them are refused before writing. Reads join the text
// objects only when every one is plain text with default annotations and no link: text formatted in Notion fails the
// read instead of losing its formatting.

import { unsupported, unreadable } from "./errors.ts";

/** Notion's limits: characters (UTF-16 code units) per text object, text objects per rich text array. */
export const TEXT_OBJECT_LIMIT = 2000;
export const RICH_TEXT_LIMIT = 100;

/** The characters Notion drops or rewrites (P4): `\r` (also in `\r\n`), C0 controls other than `\t` and `\n`, U+2028, U+2029. */
const DROPPED = /[\r\u0000-\u0008\u000b-\u001f\u2028\u2029]/u;

/** Whether a string reaches Notion unchanged (P4). */
export function checkText(text: string, path: readonly string[], what = "a string"): void {
  if (!text.isWellFormed()) throw unsupported(path, `${what} that is not well formed (lone surrogate) is dropped by Notion`);
  const dropped = DROPPED.exec(text);
  if (dropped !== null) throw unsupported(path, `${what} holding U+${(dropped[0].codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0")} would lose it in Notion (only \\t and \\n are kept)`);
}

/** A text object of `content`. */
export const textObject = (content: string): { type: "text"; text: { content: string } } => ({ type: "text", text: { content } });

/**
 * D283: the rich text array of `text`: chunks of at most 2000 code units, a surrogate pair never split; `""` gives `[]`.
 * UNSUPPORTED (REPR_NATIVE_STORAGE) for characters Notion drops and for more than 100 chunks.
 */
export function toRichText(text: string, path: readonly string[]): { type: "text"; text: { content: string } }[] {
  checkText(text, path);
  const chunks: string[] = [];
  let at = 0;
  while (at < text.length) {
    let end = Math.min(at + TEXT_OBJECT_LIMIT, text.length);
    // A high surrogate at the cut belongs to the next unit (the text is well formed, so a pair follows).
    if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1] as string)) end--;
    chunks.push(text.slice(at, end));
    at = end;
  }
  if (chunks.length > RICH_TEXT_LIMIT) {
    throw unsupported(path, `a string of ${text.length} characters needs ${chunks.length} text objects, more than the ${RICH_TEXT_LIMIT} a property holds (${TEXT_OBJECT_LIMIT} characters each); long text belongs in page blocks (NOTION2)`);
  }
  return chunks.map(textObject);
}

/** A rich text object as Notion returns it, the members the reader checks. */
export interface RichTextObject {
  readonly type?: string;
  readonly text?: { readonly content?: unknown; readonly link?: unknown };
  readonly annotations?: Readonly<Record<string, unknown>>;
  readonly plain_text?: unknown;
}

const DEFAULT_ANNOTATIONS: Readonly<Record<string, unknown>> = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" };

/**
 * D283: the string a rich text array holds, when every object is plain text with default annotations and no link
 * (what the provider writes); otherwise UNSUPPORTED naming the Resource, since reading `plain_text` would drop
 * formatting, mentions or equations.
 */
export function fromRichText(objects: readonly RichTextObject[], path: readonly string[], id?: string): string {
  let text = "";
  for (const object of objects) {
    if (object.type !== "text" || typeof object.text?.content !== "string") throw unreadable(id, path, `holds ${object.type ?? "an unknown"} rich text, which this provider does not read (only plain text)`);
    if (object.text.link !== null && object.text.link !== undefined) throw unreadable(id, path, "holds a link, which this provider does not read");
    const annotations = object.annotations ?? {};
    for (const [name, value] of Object.entries(DEFAULT_ANNOTATIONS)) {
      if (Object.hasOwn(annotations, name) && annotations[name] !== value) throw unreadable(id, path, `holds text formatted in Notion (${name}), which this provider does not read`);
    }
    text += object.text.content;
  }
  return text;
}
