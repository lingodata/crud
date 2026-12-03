// Writes (Relationships sections 1.1, 1.2 and 1.4, D131, D137): references are stored without `data`, and the internal
// references a write introduces are checked.
import { CrudError, isIdString, isSlug, KNOWN_RESERVED_FIELDS, type BeforeWriteInput, type HookCtx, type Resource } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { collectionObjects, fieldText, forEachRel, hasData, idsOf, mapRels, type CollectionObject, type FieldPath } from "./references.ts";

/** REL_WRITE_REFERENCE: a copy of the Resource whose references carry no `data` (ECSON REF_COLLECTION_DATA). */
export function withoutData(resource: Resource): Resource {
  return mapRels(resource, (rel) => (hasData(rel) ? rel.withoutData() : rel));
}

/** The identity of one reference to one Resource: its Collection and the canonical ECSON of its ID (D137). */
const identity = (collection: string, id: unknown, codec: Codec): string => JSON.stringify([collection, codec.stringify(id, { canonical: true })]);

/**
 * The references of a Resource with their field paths, leaving out the reserved Fields of other extensions (`_meta`):
 * their owners check them, and may ignore them (D137).
 */
function referencesOf(resource: Resource, visit: (item: CollectionObject, path: FieldPath) => void): void {
  for (const key of Object.keys(resource)) {
    if (Object.hasOwn(KNOWN_RESERVED_FIELDS, key)) continue;
    forEachRel(resource[key], (rel, path) => {
      for (const item of collectionObjects(rel)) visit(item, [key, ...path]);
    }, []);
  }
}

/** The references of the stored states a write starts from (previous state, clone source), by identity. */
function knownReferences(states: readonly (Resource | null | undefined)[], codec: Codec): Set<string> {
  const known = new Set<string>();
  for (const state of states) {
    if (state === null || state === undefined) continue;
    referencesOf(state, (item) => {
      for (const id of idsOf(item)) known.add(identity(item.collection, id, codec));
    });
  }
  return known;
}

interface Introduced {
  readonly collection: string;
  readonly id: unknown;
  readonly path: FieldPath;
}

/**
 * D131, D137: the Resource to write without `data` in its references; the references to one Resource the write
 * introduces (a Collection and ID not in the previous state nor in the clone source) must name a Collection Slug and a
 * string Resource ID (REL_INTERNAL, Base ID_STRING), and, with `validate`, an existing Resource (REL_VALIDATE).
 * External references are never resolved nor checked (REL_EXTERNAL_NO_RESOLVE), and neither are references under the
 * reserved Fields of other extensions. A failure is INVALID_PATCH when a patch produced the Resource, INVALID_INPUT
 * otherwise.
 */
export async function beforeWrite(input: BeforeWriteInput, ctx: HookCtx, validate: boolean): Promise<Resource> {
  const next = withoutData(input.next);
  const code = input.patch !== undefined ? "INVALID_PATCH" : "INVALID_INPUT";
  const known = knownReferences([input.previous, input.source?.resource], ctx.codec);
  const introduced: Introduced[] = [];
  referencesOf(next, (item, path) => {
    for (const id of idsOf(item)) if (!known.has(identity(item.collection, id, ctx.codec))) introduced.push({ collection: item.collection, id, path });
  });
  for (const { collection, id, path } of introduced) {
    const field = fieldText(path);
    if (!isSlug(collection)) {
      throw new CrudError(code, `the reference in ${field} names ${JSON.stringify(collection)}, which is not a Collection Slug`, {
        rule: "REL_INTERNAL",
        data: { field },
      });
    }
    if (!isIdString(id)) {
      throw new CrudError(code, `the reference in ${field} has an ID that is not a valid Resource ID`, { rule: "REL_INTERNAL", data: { field } });
    }
  }
  if (validate) await checkExist(introduced, ctx, code);
  return next;
}

/** REL_VALIDATE: every introduced internal reference refers to an existing Resource, read in one call per Collection. */
async function checkExist(introduced: readonly Introduced[], ctx: HookCtx, code: string): Promise<void> {
  const byCollection = new Map<string, Set<string>>();
  for (const { collection, id } of introduced) {
    const ids = byCollection.get(collection) ?? new Set<string>();
    ids.add(id as string);
    byCollection.set(collection, ids);
  }
  const found = new Map<string, Set<string>>();
  for (const [collection, set] of byCollection) {
    const ids = [...set];
    const resources = await ctx.read(collection, ids);
    found.set(collection, new Set(ids.filter((_, i) => resources !== null && resources[i] !== null && resources[i] !== undefined)));
  }
  for (const { collection, id, path } of introduced) {
    if (found.get(collection)?.has(id as string) === true) continue;
    const field = fieldText(path);
    throw new CrudError(code, `the reference in ${field} refers to ${collection} ${String(id)}, which does not exist`, {
      rule: "REL_VALIDATE",
      data: { field, id: id as string },
    });
  }
}
