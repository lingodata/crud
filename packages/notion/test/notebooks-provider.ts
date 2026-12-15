import { createNotionProvider, type NotionProvider } from "../src/index.ts";
import { LIVE_RATE, client, notionEnv, runPage } from "./support.ts";

export interface NotionReferenceStorage {
  readonly provider: NotionProvider;
  /** The run page (a row of the shared test database) the provider creates its databases under. */
  readonly pageId: string;
  /** Trashes the run page, and every database the run created with it. */
  release(): Promise<void>;
}

/**
 * Creates a provider for the HTTP notebooks over a fresh run page of the shared test database (D293): Collections
 * are created implicitly under it (D281), with the ID and Metadata columns and no Field, and the page is trashed at
 * the end. Needs `NOTION_TOKEN` and `NOTION_TEST_DATABASE_ID`; fails with how to set them when missing.
 */
export async function startNotionProvider(): Promise<NotionReferenceStorage> {
  const env = notionEnv();
  if (env === undefined) throw new Error("notebooks-server: the notion provider needs NOTION_TOKEN and NOTION_TEST_DATABASE_ID (the integration token and the shared test database, see packages/notion/README.md)");
  const page = await runPage(client(), "notebooks");
  try {
    const provider = await createNotionProvider({ token: env.token, parent: page.id, implicitCollections: true, requestsPerSecond: LIVE_RATE });
    return { provider, pageId: page.id, release: () => page.trash() };
  } catch (error) {
    await page.trash().catch(() => {}); // the creation error is the one to report
    throw error;
  }
}
