// Writes (Relationships sections 1.1, 1.2 and 1.4, D131): references are stored without `data`, and the internal
// references a write introduces are checked.
import { CrudError, isIdString, isSlug, type BeforeWriteInput, type HookCtx, type Resource } from "@crud-api/core";
import { Rel, type Codec } from "@ecson/core";
import { collectionObjects, fieldText, forEachRel, hasData, idsOf, mapRels, type CollectionObject, type FieldPath } from "./references.ts";

/** REL_WRITE_REFERENCE: a copy of the Resource whose references carry no `data` (ECSON REF_COLLECTION_DATA). */
export function withoutData(resource: Resource): Resource {
  return mapRels(resource, (rel) => (hasData(rel) ? rel.withoutData() : rel));
}

/** The canonical ECSON of one collection object without `data`, the identity of a reference (D131). */
function identity(item: CollectionObject, codec: Codec): string {
  return codec.stringify(new Rel(item).withoutData(), { canonical: true });
}

/** The references of the stored states a write starts from (previous state, clone source), by identity. */
function knownReferences(states: readonly (Resource | null | undefined)[], codec: Codec): Set<string> {
  const known = new Set<string>();
  for (const state of states) {
    if (state === null || state === undefined) continue;
    forEachRel(state, (rel) => {
      for (const item of collectionObjects(rel)) known.add(identity(item, codec));
    });
  }
  return known;
}

/**
 * D131: the Resource to write without `data` in its references; the collection objects the write introduces (not in
 * the previous state nor in the clone source) must name a Collection Slug and hold string Resource IDs (REL_INTERNAL,
 * Base ID_STRING), and, with `validate`, refer to existing Resources (REL_VALIDATE). External references are never
 * resolved nor checked (REL_EXTERNAL_NO_RESOLVE). A failure is INVALID_PATCH when a patch produced the Resource,
 * INVALID_INPUT otherwise.
 */
export async function beforeWrite(input: BeforeWriteInput, ctx: HookCtx, validate: boolean): Promise<Resource> {
  const next = withoutData(input.next);
  const code = input.patch !== undefined ? "INVALID_PATCH" : "INVALID_INPUT";
  const known = knownReferences([input.previous, input.source?.resource], ctx.codec);
  const introduced: { item: CollectionObject; path: FieldPath }[] = [];
  forEachRel(next, (rel, path) => {
    for (const item of collectionObjects(rel)) if (!known.has(identity(item, ctx.codec))) introduced.push({ item, path });
  });
  for (const { item, path } of introduced) {
    const field = fieldText(path);
    if (!isSlug(item.collection)) {
      throw new CrudError(code, `the reference in ${field} names ${JSON.stringify(item.collection)}, which is not a Collection Slug`, {
        rule: "REL_INTERNAL",
        data: { field },
      });
    }
    for (const id of idsOf(item)) {
      if (!isIdString(id)) {
        throw new CrudError(code, `the reference in ${field} has an ID that is not a valid Resource ID`, { rule: "REL_INTERNAL", data: { field } });
      }
    }
  }
  if (validate) await checkExist(introduced, ctx, code);
  return next;
}

/** REL_VALIDATE: every introduced internal reference refers to an existing Resource, read in one call per Collection. */
async function checkExist(introduced: readonly { item: CollectionObject; path: FieldPath }[], ctx: HookCtx, code: string): Promise<void> {
  const byCollection = new Map<string, string[]>();
  for (const { item } of introduced) {
    const ids = byCollection.get(item.collection) ?? [];
    for (const id of idsOf(item)) if (!ids.includes(id as string)) ids.push(id as string);
    byCollection.set(item.collection, ids);
  }
  const found = new Map<string, Set<string>>();
  for (const [collection, ids] of byCollection) {
    const resources = ids.length === 0 ? [] : await ctx.read(collection, ids);
    found.set(collection, new Set(ids.filter((_, i) => resources !== null && resources[i] !== null && resources[i] !== undefined)));
  }
  for (const { item, path } of introduced) {
    for (const id of idsOf(item)) {
      if (found.get(item.collection)?.has(id as string) === true) continue;
      const field = fieldText(path);
      throw new CrudError(code, `the reference in ${field} refers to ${item.collection} ${String(id)}, which does not exist`, {
        rule: "REL_VALIDATE",
        data: { field, id: id as string },
      });
    }
  }
}
