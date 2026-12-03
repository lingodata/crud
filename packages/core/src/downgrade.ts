// REPR_NATIVE_STORAGE, REPR_DOWNGRADE (design 6.6): values are stored as host values; a value whose ECSON tag is not
// among the provider's declared native types is stored in its plain JSON form, and the Field is reported with
// TYPE_DOWNGRADED. Moved from `@crud-api/memory` so that providers and extensions share one definition of the stored
// form (D128): the Metadata hash describes the Resource as stored.

import { cloneValue, isPlainObject } from "./patch.ts";
import type { Resource } from "./types.ts";
import { createCodec, isTypedValue, UnknownTag, type Codec } from "@ecson/core";
import { formatPath } from "@unquery/core";

const DEFAULT_CODEC: Codec = createCodec();

/**
 * The ECSON tag of a value, or `undefined` for JSON values (and for values outside the ECSON model). `codec` is the
 * Server's (design 6.4), so the types of enabled extensions (`$rel`) have their tag; default the default codec of `@ecson/core`.
 */
export function tagOf(value: unknown, codec: Codec = DEFAULT_CODEC): string | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") return undefined;
  // A finite number other than -0 is a JSON number; NaN, the infinities and -0 are `$number` (ECSON).
  if (typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0)) return undefined;
  if (value instanceof UnknownTag) return value.tag;
  try {
    const tree = codec.encode(value);
    return isTypedValue(tree) ? Object.keys(tree)[0] : undefined;
  } catch {
    // Decision: a value the ECSON codec cannot write (a function, a class instance) has no tag; it is copied as it is.
    return undefined;
  }
}

/** A Resource prepared for storage: the converted copy and the Fields whose values were downgraded, formatted. */
export interface Downgraded {
  readonly resource: Resource;
  readonly fields: readonly string[];
}

/**
 * REPR_DOWNGRADE: a copy of `resource` where every value whose tag is not in `native` is replaced by its plain JSON
 * form (`toPlain`). Plain objects and arrays are JSON containers and are traversed; the elements of a native `$set`
 * or `$map` are traversed too, and reported with the path of the Field holding them (field paths have no indexes).
 * Pure: never mutates `resource`.
 */
export function downgrade(resource: Resource, native: ReadonlySet<string> | "all", codec: Codec = DEFAULT_CODEC): Downgraded {
  if (native === "all") return { resource: cloneValue(resource), fields: [] };
  const fields: string[] = [];
  const report = (path: readonly string[]): void => {
    const field = formatPath(path);
    if (!fields.includes(field)) fields.push(field);
  };
  const walk = (value: unknown, path: readonly string[]): unknown => {
    if (isPlainObject(value)) {
      const copy: Record<string, unknown> = {};
      for (const name of Object.keys(value)) {
        // Own data property, so that a `__proto__` Field never reaches the prototype setter.
        Object.defineProperty(copy, name, { value: walk(value[name], [...path, name]), writable: true, enumerable: true, configurable: true });
      }
      return copy;
    }
    if (Array.isArray(value)) return value.map((element) => walk(element, path));
    const tag = tagOf(value, codec);
    if (tag === undefined) return cloneValue(value);
    if (!native.has(tag)) {
      report(path);
      return codec.toPlain(value);
    }
    if (value instanceof Set) return new Set([...value].map((element) => walk(element, path)));
    if (value instanceof Map) return new Map([...value].map(([k, v]) => [walk(k, path), walk(v, path)]));
    return cloneValue(value);
  };
  return { resource: walk(resource, []) as Resource, fields };
}
