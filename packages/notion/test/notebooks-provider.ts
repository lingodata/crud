import { createCodec } from "@ecson/core";
import { createNotionProvider, type NotionProvider } from "../src/index.ts";
import { LIVE_RATE, client, notionEnv, runPage } from "./support.ts";

export interface NotionReferenceStorage {
  readonly provider: NotionProvider;
  /** The run page (a row of the shared test database) the provider creates its databases under. */
  readonly pageId: string;
  /**
   * Called with every request before the Server handles it: a POST of Resources into a data Collection that does not
   * exist yet provisions its database first (D294), typed from the Resources.
   */
  beforeRequest(request: Request): Promise<void>;
  /** Trashes the run page, and every database the run created with it. */
  release(): Promise<void>;
}

const codec = createCodec();

/**
 * Creates a provider for the HTTP notebooks over a fresh run page of the shared test database (D293), and trashes the
 * page at the end. The notebooks seed their fixtures through POST into Collections the Server creates implicitly
 * (D281), which would be databases with the ID and Metadata columns and no Field (D271, D272): `beforeRequest`
 * provisions such a database from the first POST's Resources instead (the testing harness's `provision`, D294), as
 * the kit's factory does; the test plays the role of the user's database design. A database no property set can hold
 * exactly (a ProvisionSkip) is left to the implicit creation. Needs `NOTION_TOKEN` and `NOTION_TEST_DATABASE_ID`;
 * fails with how to set them when missing.
 */
export async function startNotionProvider(): Promise<NotionReferenceStorage> {
  const env = notionEnv();
  if (env === undefined) throw new Error("notebooks-server: the notion provider needs NOTION_TOKEN and NOTION_TEST_DATABASE_ID (the integration token and the shared test database, see packages/notion/README.md)");
  const page = await runPage(client(), "notebooks");
  try {
    const provider = await createNotionProvider({ token: env.token, parent: page.id, implicitCollections: true, requestsPerSecond: LIVE_RATE, testing: true });
    return { provider, pageId: page.id, beforeRequest: (request) => provisionFor(provider, request), release: () => page.trash() };
  } catch (error) {
    await page.trash().catch(() => {}); // the creation error is the one to report
    throw error;
  }
}

/** Provisions the database of a data Collection a POST of Resources is about to create implicitly. */
export async function provisionFor(provider: NotionProvider, request: Request): Promise<void> {
  if (request.method !== "POST") return;
  const segments = new URL(request.url).pathname.split("/").filter((segment) => segment !== "");
  if (segments.length !== 1) return;
  const slug = decodeURIComponent(segments[0] as string);
  if (slug.startsWith("@") || slug.includes(":")) return; // system Collections and operations
  let body: unknown;
  try {
    body = codec.decode(JSON.parse(await request.clone().text()));
  } catch {
    return; // not ECSON: the Server answers it
  }
  const resources = (Array.isArray(body) ? body : [body]).filter((resource) => typeof resource === "object" && resource !== null && !Array.isArray(resource));
  if (resources.length === 0) return;
  if ((await provider.collection(slug, {})) !== null) return;
  await provider.testing!.provision(slug, resources as Record<string, unknown>[]);
}
