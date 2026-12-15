// D282 (P6): date properties. A date property holds either a date-only value (`$plaindate`) or a datetime Notion
// keeps to the minute, with its offset (`$date` written in UTC at a whole minute). A value with seconds or
// milliseconds would come back truncated, so it is refused; `time_zone` is dropped by Notion and never written; a
// range (`end`) is never written and fails on read. One property may hold both kinds, so a value reads as the kind it
// is stored as.

import { tagOf } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { unsupported, unreadable } from "./errors.ts";

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/;

/** The ISO text of a Temporal value of `tag` (native Temporal or OpaqueTemporal, through the codec), or undefined. */
function temporalText(value: unknown, tag: string, codec: Codec): string | undefined {
  if (tagOf(value, codec) !== tag) return undefined;
  const tree = (codec.encode(value) as Record<string, unknown>)[tag];
  return typeof tree === "string" ? tree : undefined;
}

/** The `date` value of a `$date` or `$plaindate` (D282), or UNSUPPORTED for any other value or precision. */
export function encodeDate(value: unknown, path: readonly string[], codec: Codec): { start: string; end: null; time_zone: null } {
  const plain = temporalText(value, "$plaindate", codec);
  if (plain !== undefined) {
    const match = DATE_ONLY.exec(plain);
    if (match === null) throw unsupported(path, `the date ${plain} has no Notion form (years 0001 to 9999, ISO calendar only)`);
    return { start: plain, end: null, time_zone: null };
  }
  if (tagOf(value, codec) === "$date" && value instanceof Date) {
    const ms = value.getTime();
    if (Number.isNaN(ms)) throw unsupported(path, "an invalid date cannot be stored");
    if (ms % 60_000 !== 0) throw unsupported(path, "Notion keeps datetimes to the minute: a $date with seconds or milliseconds would read back truncated");
    const year = value.getUTCFullYear();
    if (year < 1 || year > 9999) throw unsupported(path, "Notion holds years 0001 to 9999 only");
    return { start: value.toISOString(), end: null, time_zone: null };
  }
  throw unsupported(path, "a date property holds a $plaindate or a $date at a whole minute (D282)");
}

/** What Notion returns for a date property value. */
export interface DateValue {
  readonly start: string;
  readonly end?: string | null;
  readonly time_zone?: string | null;
}

/** A stored date value as `$plaindate` or `$date` (D282); a range or a time zone fails the read naming the Resource. */
export function decodeDate(value: DateValue, path: readonly string[], codec: Codec, id?: string): unknown {
  if (value.end !== null && value.end !== undefined) throw unreadable(id, path, "holds a date range, which this provider does not read");
  if (value.time_zone !== null && value.time_zone !== undefined) throw unreadable(id, path, "holds a date with a time zone, which this provider does not read");
  if (DATE_ONLY.test(value.start)) {
    try {
      return codec.decode({ $plaindate: value.start });
    } catch (error) {
      throw unreadable(id, path, `holds the date ${value.start}, which has no host value (${(error as Error).message})`);
    }
  }
  if (!DATE_TIME.test(value.start)) throw unreadable(id, path, `holds the date ${value.start}, which this provider does not read`);
  const date = new Date(value.start);
  if (Number.isNaN(date.getTime())) throw unreadable(id, path, `holds the date ${value.start}, which has no host value`);
  return date;
}
