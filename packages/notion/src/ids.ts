// D284 (ruling 1 of 2026-12-14; ID_KEY, RES_NO_IDS): the Resource ID is always Notion's. A data source with a
// `unique_id` property keys by it: `_id` is its number in decimal (`"42"`), or `PREFIX-42` with a prefix; otherwise
// `_id` is the page ID in Notion's lowercase dashed form. The ID is never a property of its own, the Client never
// chooses one (`capabilities.ids.clientIds` false: the core answers NEGOTIATION), and composite keys are not offered.

import { CrudError, type KeySpec } from "@crud-api/core";
import type { Catalog } from "./catalog.ts";

export const ID_KEY: KeySpec = Object.freeze({ kind: "id" });

/** A page ID as Notion returns it (lowercase, dashed), also accepted without dashes. */
const PAGE_ID = /^([0-9a-f]{8})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{12})$/;

/** The canonical page ID text (dashed, lowercase), or undefined for a text that is no page ID. */
export function canonicalPageId(id: string): string | undefined {
  const match = PAGE_ID.exec(id.toLowerCase());
  return match === null ? undefined : `${match[1]}-${match[2]}-${match[3]}-${match[4]}-${match[5]}`;
}

/** D284: the key a request uses must be the ID key: Notion keys are its own, never composite. */
export function assertKey(requested: KeySpec, catalog: Catalog): KeySpec {
  if (requested.kind !== "id") throw new CrudError("UNSUPPORTED", `${catalog.slug}: the Resource ID of a Notion Collection is Notion's own (its ID column or page ID); composite keys cannot be kept (D284)`, { rule: "ID_COMP_KEY" });
  return ID_KEY;
}

/** What Notion returns for a page, the members the ID reads. */
export interface PageIdentity {
  readonly id: string;
  readonly properties?: Readonly<Record<string, { readonly id?: string; readonly type?: string; readonly unique_id?: { readonly prefix?: string | null; readonly number?: number | null } }>>;
}

/** D284: the Resource ID of a page of `catalog`: the `unique_id` text, or the page ID. */
export function idOfPage(page: PageIdentity, catalog: Catalog): string {
  const property = catalog.uniqueId;
  if (property === undefined) return page.id.toLowerCase();
  const value = Object.values(page.properties ?? {}).find((candidate) => candidate.id === property.id)?.unique_id;
  const number = value?.number;
  if (typeof number !== "number" || !Number.isSafeInteger(number)) throw new Error(`notion provider: the page ${page.id} of ${catalog.slug} has no ID number yet (the ID column is being filled by Notion); read it again later`);
  const prefix = value?.prefix ?? property.prefix;
  return prefix === null || prefix === undefined || prefix === "" ? String(number) : `${prefix}-${number}`;
}

/** D284: what a Resource ID names in `catalog`: a `unique_id` number, a page ID, or nothing (no stored Resource has it). */
export function parseId(id: string, catalog: Catalog): { readonly number: number } | { readonly pageId: string } | undefined {
  const property = catalog.uniqueId;
  if (property === undefined) {
    const pageId = canonicalPageId(id);
    return pageId === undefined ? undefined : { pageId };
  }
  const prefix = property.prefix;
  const text = prefix === null ? id : id.startsWith(`${prefix}-`) ? id.slice(prefix.length + 1) : undefined;
  if (text === undefined || !/^(0|[1-9][0-9]*)$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isSafeInteger(number) ? { number } : undefined;
}
