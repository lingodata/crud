// D286: insert, replace and remove, with `@crud-api/memory`'s semantics where Notion allows them: one page per
// request, never atomic across Resources (the core writes several Resources one primitive call at a time,
// WRITE_PARTIAL). `insert` creates a page per Resource (Notion assigns the ID, D284); `replace` locates the page of
// the ID, skips the update when the stored Resource already equals the new one (an unchanged PATCH would move
// `last_edited_time`, P15), else updates every property; `remove` trashes the pages of the IDs it finds.

import { cloneValue, type Resource, type ResourceId } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { readProperties, type Catalog } from "./catalog.ts";
import { filterPropertiesQuery, NotionClient } from "./client.ts";
import { notFound, writeError } from "./errors.ts";
import { parseId } from "./ids.ts";
import { codeBlock, documentText, readDocument, systemProperties } from "./system.ts";
import { readRelations, resolvePayload, type RelationCache } from "./relations.ts";
import { decodePage, encodeResource, type PageObject, type PropertyPayload } from "./values.ts";

/** A Resource as the `properties` of its page (data Collections), or its document text (system Collections, D289). */
export interface Payload {
  /** replace: the target ID; insert: none (Notion assigns it). */
  readonly id?: ResourceId;
  readonly properties: Record<string, PropertyPayload>;
  /** D289: the document text of a system Resource. */
  readonly document?: string;
}

/** D282, D289: a Resource as the payload of its page write. Pure. */
export function encodePayload(resource: Resource, catalog: Catalog, codec: Codec, id?: ResourceId): Payload {
  if (catalog.system) {
    const text = documentText(resource, codec);
    return { ...(id === undefined ? {} : { id }), properties: systemProperties(catalog, String(resource._id)), document: text };
  }
  return { ...(id === undefined ? {} : { id }), properties: encodeResource(resource, catalog, codec) };
}

/** What the write executors need from the provider. */
export interface WriteDeps {
  readonly client: NotionClient;
  readonly codec: Codec;
  /** The `failWrites` hook (WRITE_PARTIAL simulation), applied to each Resource after its write (the write is undone when it throws). */
  readonly fail: (resource: Resource) => void;
  readonly progress?: (done: number, total: number) => void;
  readonly signal?: AbortSignal;
  /** D306: the operation's translations of referenced Resource IDs and page IDs. */
  readonly relations?: RelationCache;
}

/** The `filter_properties` of a read of `catalog`'s pages. */
export const readQuery = (catalog: Catalog): string => filterPropertiesQuery(readProperties(catalog).map((property) => property.id));

/** A page of `catalog` as a Resource: a system page's document (one more request), else its properties, relations translated (D306). */
export async function pageToResource(page: PageObject, catalog: Catalog, deps: Pick<WriteDeps, "client" | "codec" | "signal" | "relations">): Promise<Resource> {
  if (catalog.system) return readDocument(deps.client, page, catalog, deps.codec, deps.signal);
  return readRelations(decodePage(page, catalog, deps.codec), page, catalog, deps);
}

/** The ID condition of a lookup: by `unique_id` number, or by the system title (an exact check follows, P2). */
function lookupFilter(catalog: Catalog, id: ResourceId): Record<string, unknown> | undefined {
  if (catalog.system) return { property: catalog.title.id, title: { equals: id } };
  const parsed = parseId(id, catalog);
  if (parsed === undefined || !("number" in parsed)) return undefined;
  return { property: (catalog.uniqueId as { id: string }).id, unique_id: { equals: parsed.number } };
}

/**
 * D284: the page of the Resource `id` in `catalog`, or undefined: a `unique_id` number is queried, a page ID is
 * fetched and checked to belong to the data source and not to be in the trash, a system document is queried by title
 * and matched exactly.
 */
export async function locatePage(client: NotionClient, catalog: Catalog, id: ResourceId, signal?: AbortSignal): Promise<PageObject | undefined> {
  const parsed = catalog.system ? undefined : parseId(id, catalog);
  if (!catalog.system && parsed !== undefined && "pageId" in parsed) {
    let page: PageObject;
    try {
      page = await client.request<PageObject>("GET", `/pages/${parsed.pageId}`, undefined, signal);
    } catch (error) {
      if ((error as { status?: unknown }).status === 404) return undefined;
      throw error;
    }
    return page.in_trash === true || page.parent?.data_source_id !== catalog.dataSourceId ? undefined : page;
  }
  const filter = lookupFilter(catalog, id);
  if (filter === undefined) return undefined;
  for await (const page of client.listing<PageObject>("POST", `/data_sources/${catalog.dataSourceId}/query${readQuery(catalog)}`, { filter, page_size: 100 }, undefined, signal)) {
    if (!catalog.system) return page;
    const title = page.properties?.[catalog.title.name]?.title;
    const text = Array.isArray(title) ? title.map((item) => String((item as { plain_text?: unknown }).plain_text ?? "")).join("") : "";
    if (text === id) return page;
  }
  return undefined;
}

/**
 * D286: creates one page per payload, in order; a failed write stops the primitive (the core retries nothing). The
 * references of every payload are looked up first (D306), so a reference to a missing Resource writes nothing.
 */
export async function executeInsert(catalog: Catalog, payloads: readonly Payload[], deps: WriteDeps): Promise<Resource[]> {
  const resources: Resource[] = [];
  const properties: Record<string, unknown>[] = [];
  for (const payload of payloads) properties.push(catalog.system ? payload.properties : await resolvePayload(payload.properties, catalog, deps));
  for (const [i, payload] of payloads.entries()) {
    let page: PageObject;
    try {
      page = await deps.client.request<PageObject>(
        "POST",
        "/pages",
        { parent: { data_source_id: catalog.dataSourceId }, properties: properties[i], ...(payload.document === undefined ? {} : { children: [codeBlock(payload.document)] }) },
        deps.signal,
      );
    } catch (error) {
      throw writeError(error, catalog.slug, undefined);
    }
    let resource: Resource;
    try {
      resource = catalog.system ? await systemWritten(page, payload, catalog, deps) : await pageToResource(page, catalog, deps);
      deps.fail(cloneValue(resource));
    } catch (error) {
      // The simulated failure (or an unreadable page) undoes the write: the page goes to the trash.
      await deps.client.request("PATCH", `/pages/${page.id}`, { in_trash: true }, deps.signal).catch(() => undefined);
      throw error;
    }
    resources.push(resource);
    if (payloads.length > 1) deps.progress?.(i + 1, payloads.length); // ASYNC_PROGRESS (D167)
  }
  return resources;
}

/** D289: after creating a system page, records its code block's ID in the `block` property and returns the document. */
async function systemWritten(page: PageObject, payload: Payload, catalog: Catalog, deps: WriteDeps): Promise<Resource> {
  const children = await deps.client.request<{ results: { id: string; type?: string }[] }>("GET", `/blocks/${page.id}/children?page_size=10`, undefined, deps.signal);
  const block = children.results.find((child) => child.type === "code");
  if (block !== undefined) {
    const id = String((deps.codec.decode(JSON.parse(payload.document as string)) as Resource)._id);
    await deps.client.request("PATCH", `/pages/${page.id}`, { properties: systemProperties(catalog, id, block.id) }, deps.signal);
  }
  return deps.codec.decode(JSON.parse(payload.document as string)) as Resource;
}

const sameResource = (a: Resource, b: Resource, codec: Codec): boolean => JSON.stringify(codec.encode(a)) === JSON.stringify(codec.encode(b));

/** D286: replaces the Resource `id` with `payload`'s, or NOT_FOUND; an unchanged Resource is not written (P15). */
export async function executeReplace(catalog: Catalog, payload: Payload, resource: Resource, deps: WriteDeps): Promise<Resource> {
  const id = payload.id as ResourceId;
  const page = await locatePage(deps.client, catalog, id, deps.signal);
  if (page === undefined) throw notFound(id);
  const stored = await pageToResource(page, catalog, deps);
  if (sameResource(stored, resource, deps.codec)) {
    deps.fail(cloneValue(stored));
    return stored;
  }
  try {
    if (catalog.system) {
      const blockId = catalog.byName.get("block") === undefined ? undefined : systemBlockId(page, catalog);
      if (blockId !== undefined) await deps.client.request("PATCH", `/blocks/${blockId}`, codeBlockUpdate(payload.document as string), deps.signal);
      else await deps.client.request("PATCH", `/blocks/${page.id}/children`, { children: [codeBlock(payload.document as string)] }, deps.signal);
      await deps.client.request("PATCH", `/pages/${page.id}`, { properties: payload.properties }, deps.signal);
      const written = deps.codec.decode(JSON.parse(payload.document as string)) as Resource;
      deps.fail(cloneValue(written));
      return written;
    }
    const properties = await resolvePayload(payload.properties, catalog, deps);
    const updated = await deps.client.request<PageObject>("PATCH", `/pages/${page.id}`, { properties }, deps.signal);
    const written = await pageToResource(updated, catalog, deps);
    deps.fail(cloneValue(written));
    return written;
  } catch (error) {
    throw writeError(error, catalog.slug, id);
  }
}

/** The `code` update of a block holding `text`. */
function codeBlockUpdate(text: string): Record<string, unknown> {
  const block = codeBlock(text);
  return { code: block.code };
}

/** The block ID a system page records, if any. */
function systemBlockId(page: PageObject, catalog: Catalog): string | undefined {
  const block = catalog.byName.get("block");
  const value = block === undefined ? undefined : page.properties?.[block.name]?.rich_text;
  const text = Array.isArray(value) ? value.map((item) => String((item as { plain_text?: unknown }).plain_text ?? "")).join("") : "";
  return text === "" ? undefined : text;
}

/** D286: trashes the pages of `ids` that exist, counted; with `checks`, each removed Resource goes through `fail` first. */
export async function executeRemove(catalog: Catalog, ids: readonly ResourceId[], deps: WriteDeps & { readonly checks: boolean }): Promise<number> {
  let removed = 0;
  for (const id of ids) {
    const page = await locatePage(deps.client, catalog, id, deps.signal);
    if (page === undefined) continue;
    if (deps.checks) deps.fail(cloneValue(await pageToResource(page, catalog, deps)));
    try {
      await deps.client.request("PATCH", `/pages/${page.id}`, { in_trash: true }, deps.signal);
    } catch (error) {
      throw writeError(error, catalog.slug, id);
    }
    removed++;
    if (ids.length > 1) deps.progress?.(removed, ids.length); // ASYNC_PROGRESS (D167)
  }
  return removed;
}
