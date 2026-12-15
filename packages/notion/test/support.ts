// The live tests' environment: the integration token (`NOTION_TOKEN`) and the shared test database
// (`NOTION_TEST_DATABASE_ID`, the database "crud-api tests" the author shared with the integration). Every run creates
// one row page in it, creates its databases inside that page and trashes the page at the end (D293); `sweep` trashes
// run pages older than a day left by crashed runs. The token is never printed.

import { NotionClient } from "../src/client.ts";
import { textObject } from "../src/text.ts";

/** The environment of the live tests, if set. */
export function notionEnv(): { readonly token: string; readonly databaseId: string } | undefined {
  const token = process.env.NOTION_TOKEN;
  const databaseId = process.env.NOTION_TEST_DATABASE_ID;
  if (token === undefined || token === "" || databaseId === undefined || databaseId === "") return undefined;
  return { token, databaseId };
}

/** Why the live tests are skipped: set when the token or the database is not given. */
export const skipReason: string | undefined = notionEnv() === undefined ? "NOTION_TOKEN not set" : undefined;

/** Requests per second of the live tests: below the limit, which the author's workspace shares (D293). */
export const LIVE_RATE = 2.5;

let shared: NotionClient | undefined;

/** The client shared by the live tests of the process. */
export function client(): NotionClient {
  const env = notionEnv();
  if (env === undefined) throw new Error(skipReason);
  shared ??= new NotionClient({ token: env.token, requestsPerSecond: LIVE_RATE });
  return shared;
}

/** A run page: a row of the shared test database, the parent of everything a test creates. */
export interface RunPage {
  readonly id: string;
  /** Trashes the page (and everything under it). */
  trash(): Promise<void>;
}

const RUN_PREFIX = "run-";

/** The data source and title property of the shared test database. */
async function testDataSource(on: NotionClient): Promise<{ dataSourceId: string; titleName: string }> {
  const env = notionEnv();
  if (env === undefined) throw new Error(skipReason);
  const database = await on.request<{ data_sources: { id: string }[] }>("GET", `/databases/${env.databaseId}`);
  const dataSourceId = database.data_sources[0]?.id as string;
  const source = await on.request<{ properties: Record<string, { type: string }> }>("GET", `/data_sources/${dataSourceId}`);
  const titleName = Object.entries(source.properties).find(([, property]) => property.type === "title")?.[0] as string;
  return { dataSourceId, titleName };
}

/** Creates a run page named after `name` (a test file), registered to be trashed by `cleanup`. */
export async function runPage(on: NotionClient, name: string): Promise<RunPage> {
  const { dataSourceId, titleName } = await testDataSource(on);
  const title = `${RUN_PREFIX}${new Date().toISOString()}-${name}-${Math.random().toString(36).slice(2, 8)}`;
  const page = await on.request<{ id: string }>("POST", "/pages", { parent: { data_source_id: dataSourceId }, properties: { [titleName]: { title: [textObject(title)] } } });
  const registered: RunPage = {
    id: page.id,
    async trash() {
      await on.request("PATCH", `/pages/${page.id}`, { in_trash: true });
      pages.delete(registered);
    },
  };
  pages.add(registered);
  return registered;
}

const pages = new Set<RunPage>();

/** End of a test file: trashes every run page still registered; failures are rethrown after all settled. */
export async function cleanup(): Promise<void> {
  const results = await Promise.allSettled([...pages].map((page) => page.trash()));
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
  if (errors.length > 0) throw new AggregateError(errors, `could not trash ${errors.length} run page(s)`);
}

/** Trashes the run pages of the shared test database older than `maxAgeMs` (default one day): what crashed runs left. */
export async function sweep(on: NotionClient, maxAgeMs = 24 * 60 * 60_000): Promise<number> {
  const { dataSourceId, titleName } = await testDataSource(on);
  let trashed = 0;
  const cutoff = Date.now() - maxAgeMs;
  for await (const page of on.listing<{ id: string; properties: Record<string, { title?: { plain_text: string }[] }> }>("POST", `/data_sources/${dataSourceId}/query?filter_properties=${encodeURIComponent(titleName)}`, { page_size: 100 })) {
    const title = page.properties[titleName]?.title?.map((item) => item.plain_text).join("") ?? "";
    if (!title.startsWith(RUN_PREFIX)) continue;
    const started = Date.parse(title.slice(RUN_PREFIX.length, RUN_PREFIX.length + 24));
    if (Number.isNaN(started) || started > cutoff) continue;
    await on.request("PATCH", `/pages/${page.id}`, { in_trash: true });
    trashed++;
  }
  return trashed;
}
