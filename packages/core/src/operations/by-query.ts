// Writes by Search Query: `patchByQuery`, `replaceByQuery`, `deleteByQuery` (Base 4.4.2, 4.5.2, 4.6.2, 4.7; design
// 6.7, 6.8). One logical `find` collects the exact matched set; each matched Resource is then changed and written
// by ID, never by re-running the filter (principle 5).
import { CrudError } from "../errors.ts";
import { idOf, setKey } from "../ids.ts";
import { assertKeyUnchanged, cloneValue } from "../patch.ts";
import { assertNoStrayId, checkFieldNames, dropReservedChanges } from "../subject.ts";
import type { Resource, ResourceId } from "../types.ts";
import { atomicity, decideWriteMode } from "../write-policy.ts";
import {
  applyPatch,
  checkStrict,
  executeWrites,
  findAll,
  inWriteScope,
  unit,
  hookCtx,
  precondition,
  previousOf,
  warnOf,
  withCodec,
  type OpContext,
  type PatchInput,
  type ParsedQuery,
  type WriteUnit,
} from "./context.ts";

type Change =
  | { readonly kind: "patch"; readonly patch: PatchInput }
  | { readonly kind: "replace"; readonly replacement: Resource }
  | { readonly kind: "delete" };

async function byQuery(ctx: OpContext, change: Change): Promise<Resource[]> {
  ctx.counters.modifiedCount = 0;
  const key = ctx.info.key;
  const operation = ctx.operation;
  // D49: a Collection declared atomic writes atomically only in one primitive call (`remove` with every ID).
  const atom = atomicity(ctx.provider, ctx.caps, ctx.info, change.kind === "delete");
  return inWriteScope(ctx, atom, async () => {
    const matched = await findAll(ctx, ctx.query as ParsedQuery);
    ctx.counters.matchedCount = matched.length; // META_MATCHED_COUNT: the exact set that will be written
    const expected = ctx.params.expectMatch;
    if (expected !== undefined && expected !== matched.length) {
      // PARAM_EXPECT_MATCH: checked before writing anything.
      throw new CrudError("EXPECT_MISMATCH", `the Search Query matched ${matched.length} Resource(s), ${expected} expected`, {
        rule: "PARAM_EXPECT_MATCH",
        data: { matchedCount: matched.length, expectMatch: expected },
      });
    }
    for (const current of matched) await precondition(ctx, current); // D116: e.g. Metadata META_DOC_CONDITIONAL
    const mode = decideWriteMode({ strict: ctx.strict, several: matched.length > 1, atomicity: atom, lateWarnings: ctx.caps.lateWarnings === true });
    if (matched.length === 0) {
      checkStrict(ctx);
      return []; // RES_NO_RESULTS: nothing modified, Modified Count 0
    }
    const ids = matched.map((r) => idOf(r, key, withCodec(ctx)) as ResourceId);

    let units: WriteUnit[];
    if (change.kind === "delete") {
      const remove = (batch: readonly ResourceId[]) => ({ kind: "remove" as const, collection: ctx.info.slug, key, ids: batch });
      units = mode === "partial" ? ids.map((id) => unit(ctx, remove([id]), [id])) : [unit(ctx, remove(ids), ids)];
    } else {
      // Every new version is computed before the first write: a patch that cannot be applied to one matched
      // Resource fails the whole operation with nothing written (D58).
      const next: Resource[] = [];
      const reported = new Set<string>();
      for (const [i, current] of matched.entries()) {
        let resource: Resource;
        if (change.kind === "patch") {
          resource = applyPatch(ctx, current, change.patch);
          assertKeyUnchanged(current, resource, key); // PATCH_NO_ID
          checkFieldNames(resource, "INVALID_PATCH", [], ctx.owned); // owned values skipped (D138)
          assertNoStrayId(resource, key, "INVALID_PATCH"); // FIELDS_RESERVED
          // FIELDS_RESERVED_UNSUPPORTED: each Field reported once for the operation, not per matched Resource
          resource = dropReservedChanges(current, resource, ctx.server.extensions.handledFields, warnOf(ctx), reported);
        } else {
          resource = setKey(cloneValue(change.replacement), key, ids[i] as ResourceId, withCodec(ctx)); // REPLACE_QUERY_EACH: keeps each ID
        }
        resource = await ctx.server.extensions.beforeWrite({ params: ctx.params.extension, ...(change.kind === "patch" ? { patch: change.patch } : {}), operation, collection: ctx.info.slug, previous: previousOf(ctx, current), next: resource }, hookCtx(ctx));
        next.push(resource);
      }
      units = next.map((resource, i) => unit(ctx, { kind: "replace", collection: ctx.info.slug, key, id: ids[i] as ResourceId, resource }, [ids[i]]));
    }
    checkStrict(ctx); // step 11
    const outcomes = await executeWrites(ctx, units, mode);
    checkStrict(ctx); // late Warnings (WRITE_STRICT_LATE_WARNINGS)
    if (change.kind === "delete") {
      // RES_EMPTY: the returned Resources follow what was removed. Without a transaction a matched Resource may
      // disappear before its `remove`: a unit that removed nothing returns none, one that removed every ID returns
      // them all. A batch that removed some cannot tell which without re-reading (principle 5): it returns its matched
      // Resources (none of them exists any more) while the Modified Count counts only this operation's removals.
      const removed = new Set(outcomes.flatMap((o) => (o.result?.kind === "remove" && o.result.removed > 0 ? o.unit.ids : [])));
      return matched.filter((_, i) => removed.has(ids[i]));
    }
    return outcomes.flatMap((o) => (o.result?.kind === "replace" ? [o.result.resource] : [])); // RES_RESOURCES_WRITTEN
  });
}

export function patchByQuery(ctx: OpContext, patch: PatchInput): Promise<Resource[]> {
  return byQuery(ctx, { kind: "patch", patch });
}

/** The replacement has no Resource ID any more (SUB_NO_ID, removed with ID_IGNORED in step 7). */
export function replaceByQuery(ctx: OpContext, replacement: Resource): Promise<Resource[]> {
  return byQuery(ctx, { kind: "replace", replacement });
}

export function deleteByQuery(ctx: OpContext): Promise<Resource[]> {
  return byQuery(ctx, { kind: "delete" });
}
