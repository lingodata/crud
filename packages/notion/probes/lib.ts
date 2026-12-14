// Minimal Notion client for the probe suite (Task 0). Never logs request headers: the token stays in the environment.
export const NOTION_VERSION = "2026-12-01";
const BASE = "https://api.notion.com/v1";
const MIN_INTERVAL_MS = 500; // 2 requests per second: the rate limit is shared with the author's workspace

let last = 0;
export let requestCount = 0;

export class NotionHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: { code?: string; message?: string },
  ) {
    super(`Notion ${status} ${body.code ?? ""}: ${body.message ?? ""}`);
  }
}

function token(): string {
  const value = process.env.NOTION_TOKEN;
  if (value === undefined || value === "") throw new Error("NOTION_TOKEN not set");
  return value;
}

export async function notion<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const text = await notionRaw(method, path, body === undefined ? undefined : JSON.stringify(body));
  return (text === "" ? {} : JSON.parse(text)) as T;
}

/** Sends `body` as raw JSON text and returns the raw response text, so numbers keep every digit. */
export async function notionRaw(method: string, path: string, body?: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const wait = last + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    last = Date.now();
    requestCount++;
    const response = await fetch(`${BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token()}`, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body }),
    });
    const text = await response.text();
    if ((response.status === 429 || response.status === 529) && attempt < 5) {
      const seconds = Number(response.headers.get("retry-after") ?? "1");
      observedRetryAfter.push(seconds);
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, seconds) * 1000));
      continue;
    }
    if (!response.ok) throw new NotionHttpError(response.status, text === "" ? {} : JSON.parse(text));
    return text;
  }
}

export const observedRetryAfter: number[] = [];

/** Runs `fn` and returns `{ ok, value }` or `{ ok: false, status, code, message }`, never throwing a Notion error. */
export async function attempt<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; status: number; code?: string; message?: string }> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    if (error instanceof NotionHttpError) return { ok: false, status: error.status, code: error.body.code, message: error.body.message };
    throw error;
  }
}

export const text = (content: string) => ({ type: "text", text: { content } });

export async function createRunPage(databaseId: string, title: string): Promise<string> {
  const db = await notion("GET", `/databases/${databaseId}`);
  const dataSourceId: string = db.data_sources[0].id;
  const titleName = Object.entries((await notion("GET", `/data_sources/${dataSourceId}`)).properties as Record<string, { type: string }>).find(
    ([, p]) => p.type === "title",
  )![0];
  const page = await notion("POST", "/pages", { parent: { data_source_id: dataSourceId }, properties: { [titleName]: { title: [text(title)] } } });
  return page.id;
}

export async function createDatabase(parentPageId: string, title: string, properties: Record<string, unknown>) {
  const db = await notion("POST", "/databases", {
    parent: { type: "page_id", page_id: parentPageId },
    title: [text(title)],
    initial_data_source: { properties },
  });
  return { databaseId: db.id as string, dataSourceId: db.data_sources[0].id as string };
}

export async function trash(pageId: string): Promise<void> {
  await notion("PATCH", `/pages/${pageId}`, { in_trash: true });
}

export async function queryAll(dataSourceId: string, body: Record<string, unknown> = {}, properties: string[] = []): Promise<any[]> {
  const qs = properties.map((p) => `filter_properties=${encodeURIComponent(p)}`).join("&");
  const results: any[] = [];
  let cursor: string | undefined;
  do {
    const r = await notion("POST", `/data_sources/${dataSourceId}/query${qs === "" ? "" : `?${qs}`}`, {
      ...body,
      page_size: 100,
      ...(cursor === undefined ? {} : { start_cursor: cursor }),
    });
    results.push(...r.results);
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor !== undefined);
  return results;
}
