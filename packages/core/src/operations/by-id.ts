// Writes on one Resource by ID: `patchById`, `replaceById`, `deleteById` (Base 4.4.1, 4.5.1, 4.6.1; design 6.7).
import { CrudError } from "../errors.ts";
import { idOf } from "../ids.ts";
import { assertKeyUnchanged } from "../patch.ts";
import { assertClientId, assertNoStrayId, checkFieldNames, dropReservedChanges } from "../subject.ts";
import type { Resource, ResourceId } from "../types.ts";
import { atomicity, decideWriteMode, type WriteMode } from "../write-policy.ts";
import {
  applyPatch,
  checkStrict,
  executeWrites,
  inWriteScope,
  notFound,
  readOne,
  unit,
  hookCtx,
  precondition,
  previousOf,
  warnOf,
  withCodec,
  type OpContext,
  type PatchInput,
  type WriteUnit,
} from "./context.ts";

/** Runs one single-Resource write: policy, then (in a transaction when available) read, change, prepare, write. */
async function single(ctx: OpContext, body: (mode: WriteMode) => Promise<Resource[]>): Promise<Resource[]> {
  ctx.counters.modifiedCount = 0;
  const atom = atomicity(ctx.provider, ctx.caps, ctx.info, false);
  const mode = decideWriteMode({ strict: ctx.strict, several: false, atomicity: atom, lateWarnings: ctx.caps.lateWarnings === true });
  return inWriteScope(ctx, atom, () => body(mode));
}

async function write(ctx: OpContext, units: readonly WriteUnit[], mode: WriteMode) {
  checkStrict(ctx); // step 11, before the write
  const outcomes = await executeWrites(ctx, units, mode);
  checkStrict(ctx); // late Warnings: undone inside a transaction (WRITE_STRICT_LATE_WARNINGS)
  return outcomes;
}

function stored(result: unknown): Resource[] {
  const r = result as { kind?: string; resource?: Resource; resources?: Resource[] } | undefined;
  if (r?.kind === "replace" && r.resource !== undefined) return [r.resource];
  if (r?.kind === "insert" && r.resources !== undefined) return r.resources;
  return [];
}

/**
 * `patchById`: reads the Resource (RES_MATCHING_REQUIRED), applies the patch in memory (SUB_JSON_PATCH,
 * SUB_MERGE_PATCH), checks that the Resource ID did not change (PATCH_NO_ID) and that the Field names are valid
 * (D54), drops reserved Fields of extensions not enabled (FIELDS_RESERVED_UNSUPPORTED), runs the hooks and replaces
 * the Resource by ID.
 */
export async function patchById(ctx: OpContext, id: ResourceId, patch: PatchInput): Promise<Resource[]> {
  const key = ctx.info.key;
  return single(ctx, async (mode) => {
    const current = await readOne(ctx, id);
    await precondition(ctx, current); // D116: before NOT_FOUND (Metadata META_DOC_CONDITIONAL)
    if (current === null) throw notFound(id);
    let next = applyPatch(ctx, current, patch);
    assertKeyUnchanged(current, next, key);
    checkFieldNames(next, "INVALID_PATCH", [], ctx.owned); // owned values skipped (D138)
    assertNoStrayId(next, key, "INVALID_PATCH"); // FIELDS_RESERVED: a patch cannot give `_id` a meaning either
    next = dropReservedChanges(current, next, ctx.server.extensions.handledFields, warnOf(ctx)); // FIELDS_RESERVED_UNSUPPORTED
    next = await ctx.server.extensions.beforeWrite({ params: ctx.params.extension, patch, operation: "patchById", collection: ctx.info.slug, previous: previousOf(ctx, current), next }, hookCtx(ctx));
    const target = idOf(current, key, withCodec(ctx)) ?? id;
    const outcomes = await write(ctx, [unit(ctx, { kind: "replace", collection: ctx.info.slug, key, id: target, resource: next }, [target])], mode);
    return stored(outcomes[0]?.result); // RES_RESOURCES_WRITTEN
  });
}

/**
 * `replaceById`: the replacement already carries the Resource ID (SUB_ID_REPLACE, checked in step 7). An existing
 * Resource is replaced; a missing one is created (META_UPSERTED) unless the Client denied upserts
 * (RES_UPSERT_PREVENTED). The created Resource uses a Client ID, so it is checked as in `create` (RES_NO_IDS, D56).
 */
export async function replaceById(ctx: OpContext, id: ResourceId, replacement: Resource): Promise<Resource[]> {
  const key = ctx.info.key;
  ctx.counters.upserted = false; // META_UPSERTED: always present for replaceById (D57)
  return single(ctx, async (mode) => {
    const current = await readOne(ctx, id);
    await precondition(ctx, current); // D116: before UPSERT_DENIED and the upsert
    let units: WriteUnit[];
    if (current !== null) {
      const next = await ctx.server.extensions.beforeWrite(
        { params: ctx.params.extension, operation: "replaceById", collection: ctx.info.slug, previous: previousOf(ctx, current), next: replacement },
        hookCtx(ctx),
      );
      const target = idOf(current, key, withCodec(ctx)) ?? id;
      units = [unit(ctx, { kind: "replace", collection: ctx.info.slug, key, id: target, resource: next }, [target])];
    } else {
      if (ctx.params.denyUpsert) {
        throw new CrudError("UPSERT_DENIED", `Resource ${id} does not exist and the Client denied its creation`, { rule: "RES_UPSERT_PREVENTED" });
      }
      assertClientId(key.kind === "id" ? replacement._id : id, ctx.info, ctx.caps);
      const next = await ctx.server.extensions.beforeWrite(
        { params: ctx.params.extension, operation: "replaceById", collection: ctx.info.slug, previous: null, next: replacement },
        hookCtx(ctx),
      );
      units = [unit(ctx, { kind: "insert", collection: ctx.info.slug, key, resources: [next] }, [id])];
    }
    const outcomes = await write(ctx, units, mode);
    if (current === null) ctx.counters.upserted = true;
    return stored(outcomes[0]?.result);
  });
}

/** `deleteById`: reads the Resource (RES_MATCHING_REQUIRED, and for the `representation` preference, RES_EMPTY), removes it. */
export async function deleteById(ctx: OpContext, id: ResourceId): Promise<Resource[]> {
  const key = ctx.info.key;
  return single(ctx, async (mode) => {
    const current = await readOne(ctx, id);
    await precondition(ctx, current); // D116
    if (current === null) throw notFound(id);
    const target = idOf(current, key, withCodec(ctx)) ?? id;
    const outcomes = await write(ctx, [unit(ctx, { kind: "remove", collection: ctx.info.slug, key, ids: [target] }, [target])], mode);
    // RES_MATCHING_REQUIRED: without a transaction the Resource may disappear between the read and the remove; the
    // Result follows what was removed, so nothing removed is NOT_FOUND.
    const result = outcomes[0]?.result;
    if (result?.kind === "remove" && result.removed === 0) throw notFound(id);
    return [current];
  });
}
