// D288 (META_FIELD; S109, S113; ruling 3 of 2026-12-14): the Metadata member `_meta` in properties the provider
// owns, named `_meta.<member>`: `_meta.version` (number), `_meta.hash` (rich_text), `_meta.events` (rich_text, the
// canonical ECSON JSON of the events, without the timestamps and authors of `created` and `updated`), and for the
// optional features `_meta.status`, `_meta.ancestor` and `_meta.origin` (rich_text; the references as ECSON JSON).
// The `created` and `updated` events come from Notion's own created and last edited times and users (found by type,
// whatever their names): at minute precision, the author being the Notion user or integration that wrote the page
// (README). A Collection missing a required column cannot store `_meta`: UNSUPPORTED naming every missing column and
// the setup command (D296), never a silent change of the user's database.
//
// Decision: `_meta` is a control member, not a Field: a page whose `_meta.version` is empty has no `_meta` (a page
// written while Metadata was off, or by hand), and an empty optional member is absent, as PostgreSQL's D235.

import { isPlainObject, tagOf } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import type { Catalog } from "./catalog.ts";
import { unreadable, unsupported } from "./errors.ts";
import { missingColumns, setupHint } from "./setup.ts";
import { fromRichText, toRichText, type RichTextObject } from "./text.ts";
import type { PageObject, PropertyPayload, PropertyValue } from "./values.ts";

/** The Metadata member (META_FIELD). */
export const META_FIELD = "_meta";

/** The members of `_meta` the extension writes (Metadata section 1). */
export const META_MEMBERS = ["version", "hash", "status", "events", "ancestor", "origin"] as const;
/** The members of an event besides the two Notion keeps natively. */
const EVENT_MEMBERS = ["timestamp", "author", "reason", "comments"] as const;
/** The events whose timestamp and author come from Notion (D288). */
const NATIVE_EVENTS = ["created", "updated"] as const;

const path = (...members: string[]): string[] => [META_FIELD, ...members];

/** The members of a plain object, refusing any outside `allowed` and any `null` (it would read back absent). */
function membersOf(value: Record<string, unknown>, allowed: readonly string[], at: readonly string[]): void {
  for (const name of Object.keys(value)) {
    if (!allowed.includes(name)) throw unsupported([...at, name], `${at.join(".")} has no member ${JSON.stringify(name)} here (D288: ${allowed.join(", ")})`);
    if (value[name] === null) throw unsupported([...at, name], "a null member has no stored form: an empty property reads as an absent member (D288)");
  }
}

/** A text member (`hash`, `status`) as a rich_text payload. */
function textPayload(value: unknown, at: readonly string[]): PropertyPayload {
  if (typeof value !== "string") throw unsupported(at, "must be a string (D288)");
  return { rich_text: toRichText(value, at) };
}

/** A reference member (`ancestor`, `origin`): a `$rel` as its ECSON JSON text. */
function referencePayload(value: unknown, at: readonly string[], codec: Codec): PropertyPayload {
  if (tagOf(value, codec) !== "$rel") throw unsupported(at, "must be a reference ($rel) (D288, D124)");
  return { rich_text: toRichText(JSON.stringify(codec.encode(value)), at) };
}

/** The events as stored: every event's `reason` and `comments`; `timestamp` and `author` only for events Notion does not keep (D288). */
function eventsPayload(value: unknown, at: readonly string[], codec: Codec): PropertyPayload {
  if (!isPlainObject(value)) throw unsupported(at, "must be an object of events (D288)");
  const stored: Record<string, unknown> = {};
  for (const name of Object.keys(value)) {
    const event = value[name];
    const where = [...at, name];
    if (!isPlainObject(event)) throw unsupported(where, "an event must be an object (D288)");
    membersOf(event, EVENT_MEMBERS, where);
    const copy: Record<string, unknown> = {};
    for (const member of EVENT_MEMBERS) {
      const given = event[member];
      if (given === undefined) continue;
      if ((member === "timestamp" || member === "author") && (NATIVE_EVENTS as readonly string[]).includes(name)) continue; // Notion's own
      if (member === "timestamp" && tagOf(given, codec) !== "$date") throw unsupported([...where, member], "an event timestamp must be a $date (D288, D124)");
      if (member !== "timestamp" && typeof given !== "string") throw unsupported([...where, member], "must be a string (D288)");
      copy[member] = member === "timestamp" ? codec.encode(given) : given;
    }
    stored[name] = copy;
  }
  return { rich_text: toRichText(JSON.stringify(stored), at) };
}

/**
 * D288: a `_meta` value as the payloads of the `_meta.*` properties (by property ID), or UNSUPPORTED: a Collection
 * without the columns Metadata needs (naming them and the setup command, D296), a member outside the shape, a value
 * of another type. Pure.
 */
export function encodeMeta(value: unknown, catalog: Catalog, codec: Codec): Record<string, PropertyPayload> {
  if (!isPlainObject(value)) throw unsupported(path(), "must be an object (D288)");
  membersOf(value, META_MEMBERS, path());
  const features = ["metadata" as const, ...(value.status === undefined ? [] : ["metadataStatus" as const]), ...(value.ancestor === undefined && value.origin === undefined ? [] : ["metadataProvenance" as const])];
  const missing = missingColumns(catalog, features);
  if (missing.length > 0) {
    throw unsupported(path(), `the data source of ${catalog.slug} lacks the columns Metadata needs: ${missing.map((column) => `${JSON.stringify(column.name)} (${column.type})`).join(", ")}; ${setupHint(catalog, features)} (D288, D296)`);
  }
  const property = (member: string): string => (catalog.meta.get(member) as { id: string }).id;
  const payloads: Record<string, PropertyPayload> = {};
  if (typeof value.version !== "number" || !Number.isSafeInteger(value.version) || value.version < 1) throw unsupported(path("version"), "must be a positive integer (META_DOC_VERSION)");
  payloads[property("version")] = { number: value.version };
  payloads[property("hash")] = textPayload(value.hash, path("hash"));
  payloads[property("events")] = eventsPayload(value.events ?? {}, path("events"), codec);
  if (value.status !== undefined) payloads[property("status")] = textPayload(value.status, path("status"));
  if (value.ancestor !== undefined) payloads[property("ancestor")] = referencePayload(value.ancestor, path("ancestor"), codec);
  if (value.origin !== undefined) payloads[property("origin")] = referencePayload(value.origin, path("origin"), codec);
  // A Collection with the optional columns: clear the members the value does not carry (a status removed).
  for (const member of ["status", "ancestor", "origin"]) {
    const column = catalog.meta.get(member);
    if (column !== undefined && value[member] === undefined) payloads[column.id] = { rich_text: [] };
  }
  return payloads;
}

/** The text of a `_meta.*` rich_text property, `undefined` when empty. */
function textOf(values: ReadonlyMap<string, PropertyValue>, catalog: Catalog, member: string, id: string): string | undefined {
  const property = catalog.meta.get(member);
  if (property === undefined) return undefined;
  const value = values.get(property.id)?.rich_text;
  const text = fromRichText(Array.isArray(value) ? (value as RichTextObject[]) : [], path(member), id);
  return text === "" ? undefined : text;
}

function parseJson(text: string, at: readonly string[], id: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw unreadable(id, at, `holds text that is not the JSON this provider wrote (${(error as Error).message})`);
  }
}

/** A `$date` at minute precision from Notion's own time text (`2026-12-14T16:29:00.000Z`). */
function nativeDate(text: unknown): Date | undefined {
  if (typeof text !== "string") return undefined;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * D288: the `_meta` of a page, or `undefined` when the Collection keeps none or the page has none (`_meta.version`
 * empty). `created` and `updated` come from the page's own times and users; the other events and the members from
 * the `_meta.*` properties. A stored text this provider did not write fails naming the Resource.
 */
export function decodeMeta(page: PageObject, catalog: Catalog, values: ReadonlyMap<string, PropertyValue>, codec: Codec, id: string): Record<string, unknown> | undefined {
  const versionProperty = catalog.meta.get("version");
  if (versionProperty === undefined || catalog.meta.get("hash") === undefined || catalog.meta.get("events") === undefined) return undefined;
  const version = values.get(versionProperty.id)?.number;
  if (version === null || version === undefined) return undefined;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) throw unreadable(id, path("version"), "holds a value that is not a version number");
  const meta: Record<string, unknown> = { version };
  const hash = textOf(values, catalog, "hash", id);
  if (hash !== undefined) meta.hash = hash;
  const status = textOf(values, catalog, "status", id);
  if (status !== undefined) meta.status = status;
  const storedEvents = textOf(values, catalog, "events", id);
  const parsed = storedEvents === undefined ? {} : parseJson(storedEvents, path("events"), id);
  if (!isPlainObject(parsed)) throw unreadable(id, path("events"), "holds text that is not an object of events");
  const events: Record<string, unknown> = {};
  for (const name of Object.keys(parsed)) {
    const stored = parsed[name];
    if (!isPlainObject(stored)) throw unreadable(id, path("events", name), "holds text that is not an event");
    const event: Record<string, unknown> = {};
    if (stored.timestamp !== undefined) {
      try {
        event.timestamp = codec.decode(stored.timestamp as never);
      } catch (error) {
        throw unreadable(id, path("events", name, "timestamp"), `holds text that is not a $date (${(error as Error).message})`);
      }
    }
    for (const member of ["author", "reason", "comments"]) if (typeof stored[member] === "string") event[member] = stored[member];
    Object.defineProperty(events, name, { value: event, writable: true, enumerable: true, configurable: true });
  }
  const natives: [string, Date | undefined, string | undefined][] = [
    ["created", nativeDate(page.created_time), page.created_by?.id],
    ["updated", nativeDate(page.last_edited_time), page.last_edited_by?.id],
  ];
  for (const [name, timestamp, author] of natives) {
    if (timestamp === undefined) continue;
    const event = Object.hasOwn(events, name) && isPlainObject(events[name]) ? (events[name] as Record<string, unknown>) : {};
    const rebuilt: Record<string, unknown> = { timestamp };
    if (typeof author === "string") rebuilt.author = author;
    for (const member of ["reason", "comments"]) if (event[member] !== undefined) rebuilt[member] = event[member];
    Object.defineProperty(events, name, { value: rebuilt, writable: true, enumerable: true, configurable: true });
  }
  meta.events = events;
  for (const member of ["ancestor", "origin"]) {
    const text = textOf(values, catalog, member, id);
    if (text === undefined) continue;
    try {
      meta[member] = codec.decode(parseJson(text, path(member), id) as never);
    } catch (error) {
      throw unreadable(id, path(member), `holds text that is not a reference (${(error as Error).message})`);
    }
  }
  return meta;
}
