// D289 (design 6.10, D6, D198): the system Collections the Schema, Views and Async extensions keep their documents
// in, as databases of the same name under the parent page (`@schema`, `<slug>/@views`, `@operations`; P10: Notion
// accepts the titles), created on the first write and read as empty before. A system document is a page whose title
// holds the document's `_id` (its own: a Collection Slug, a View name, an operation ID) and whose body holds the
// canonical ECSON JSON of the whole document in one code block (system documents are long JSON: NOTION2); a
// `block` property keeps the block's ID so that a replace updates the block in place. Lookups by ID query the title
// (Notion's `equals` ignores case and trailing spaces, P2) and keep the exact match only.
//
// Decision (D289): no filter or sort runs on a system Collection beyond lookups by ID and whole listings; the
// extensions' other queries wait for the mapping of their documents' members onto properties (Task 10).

import { CrudError, type CollectionInfo, type Resource } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { catalogOf, type Catalog } from "./catalog.ts";
import { NotionClient } from "./client.ts";
import { unreadable, unsupported } from "./errors.ts";
import { ID_KEY } from "./ids.ts";
import { isSystemCollection } from "./names.ts";
import { fromRichText, RICH_TEXT_LIMIT, TEXT_OBJECT_LIMIT, toRichText, type RichTextObject } from "./text.ts";
import type { PageObject } from "./values.ts";

/** The system Collections D289 gives a shape. */
export type SystemKind = "schema" | "views" | "operations";

/** The kind of a system Collection name, or `undefined` for a data name or a system name without a shape. */
export function systemKind(slug: string): SystemKind | undefined {
  if (slug === "@schema") return "schema";
  if (slug === "@operations") return "operations";
  const at = slug.indexOf("/@");
  // `<slug>/@views`: Slugs never contain `@` or `/` (COLLECTION_SLUG).
  if (at > 0 && slug.slice(at) === "/@views" && !/[@/]/.test(slug.slice(0, at))) return "views";
  return undefined;
}

/** The properties of a system database: the title holding the document ID, the block ID. */
export const SYSTEM_PROPERTIES: Record<string, unknown> = Object.freeze({ _id: { type: "title", title: {} }, block: { type: "rich_text", rich_text: {} } });

/** D289: the catalog of a system Collection, with placeholder IDs until its database exists (`execute` loads the real one). */
export function systemCatalog(slug: string): Catalog {
  if (systemKind(slug) === undefined) throw new CrudError("UNSUPPORTED", `the system Collection ${slug} has no shape here (D289: @schema, <slug>/@views, @operations)`, { rule: "REPR_NATIVE_STORAGE" });
  // Notion takes property names as well as IDs in writes, reads and `filter_properties`: the placeholders are the names.
  return catalogOf(slug, { id: "", properties: { _id: { id: "title", type: "title" }, block: { id: "block", type: "rich_text" } } }, true);
}

/** The CollectionInfo of a system Collection: it always exists, keyed by `_id` (as `@crud-api/memory`), writes on several Resources not atomic. */
export function systemInfo(slug: string): CollectionInfo {
  return Object.freeze({ slug, key: ID_KEY, atomic: false });
}

/** Whether `slug` is served as a system database under the options (`systemCollections`). */
export const isSystemDatabase = (slug: string, systemCollections: boolean): boolean => systemCollections && isSystemCollection(slug);

/** The largest document text one code block holds (100 text objects of 2000 characters). */
export const DOCUMENT_LIMIT = RICH_TEXT_LIMIT * TEXT_OBJECT_LIMIT;

/** D289: the canonical ECSON JSON text of a system document (pure), or UNSUPPORTED when it does not fit one block. */
export function documentText(resource: Resource, codec: Codec): string {
  const text = JSON.stringify(codec.encode(resource));
  if (text.length > DOCUMENT_LIMIT) throw unsupported([], `the system document ${String(resource._id)} is ${text.length} characters, more than the ${DOCUMENT_LIMIT} one code block holds (D289)`);
  return text;
}

/** The code block holding `text`. */
export function codeBlock(text: string): Record<string, unknown> {
  return { object: "block", type: "code", code: { rich_text: toRichText(text, ["document"]), language: "json" } };
}

/** The `properties` of a system page: the title (`_id`) and, once known, the block ID. */
export function systemProperties(catalog: Catalog, id: string, blockId?: string): Record<string, Record<string, unknown>> {
  return {
    [catalog.title.name]: { title: toRichText(id, ["_id"]) },
    ...(blockId === undefined ? {} : { block: { rich_text: toRichText(blockId, ["block"]) } }),
  };
}

/** The document ID and block ID a system page holds. */
export function systemPageIdentity(page: PageObject, catalog: Catalog): { readonly id: string; readonly blockId: string | undefined } {
  const title = page.properties?.[catalog.title.name];
  const id = fromRichText(Array.isArray(title?.title) ? (title.title as RichTextObject[]) : [], ["_id"], page.id);
  const blockValue = page.properties?.block;
  const blockId = fromRichText(Array.isArray(blockValue?.rich_text) ? (blockValue.rich_text as RichTextObject[]) : [], ["block"], page.id);
  return { id, blockId: blockId === "" ? undefined : blockId };
}

/** A code block as Notion returns it, the members the reader uses. */
interface CodeBlockObject {
  readonly id: string;
  readonly type?: string;
  readonly code?: { readonly rich_text?: readonly RichTextObject[] };
  readonly in_trash?: boolean;
}

/** D289: the document of a system page: its block's text, decoded by the codec. One request per document. */
export async function readDocument(client: NotionClient, page: PageObject, catalog: Catalog, codec: Codec, signal?: AbortSignal): Promise<Resource> {
  const { id, blockId } = systemPageIdentity(page, catalog);
  let block: CodeBlockObject | undefined;
  if (blockId !== undefined) {
    try {
      block = await client.request<CodeBlockObject>("GET", `/blocks/${blockId}`, undefined, signal);
    } catch (error) {
      if ((error as { status?: unknown }).status !== 404) throw error;
    }
  }
  if (block === undefined || block.in_trash === true) {
    // The block ID is missing or stale: the first code block of the page body.
    for await (const child of client.listing<CodeBlockObject>("GET", `/blocks/${page.id}/children?page_size=100`, undefined, undefined, signal)) {
      if (child.type === "code" && child.in_trash !== true) {
        block = child;
        break;
      }
    }
  }
  if (block === undefined) throw unreadable(id, ["document"], "the system page has no code block holding the document (D289)");
  const text = fromRichText(block.code?.rich_text ?? [], ["document"], id);
  let resource: unknown;
  try {
    resource = codec.decode(JSON.parse(text));
  } catch (error) {
    throw unreadable(id, ["document"], `holds text that is not the ECSON JSON this provider wrote (${(error as Error).message})`);
  }
  if (typeof resource !== "object" || resource === null || Array.isArray(resource)) throw unreadable(id, ["document"], "holds a document that is not an object");
  return resource as Resource;
}
