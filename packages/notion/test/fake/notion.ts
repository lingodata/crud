// A fake of the Notion endpoints the provider uses (D293), behaving as the probe suite recorded Notion behaving
// (`packages/notion/probes/results/latest.json`): text that drops control characters and `\r`, numbers that are
// doubles (`-0` read as `0`), select names matched case-insensitively and trimmed, a `null` status reset to the
// default option, dates truncated to the minute, `unique_id` numbers assigned in order, text filters that ignore case
// and trailing spaces, negative conditions matching empty values, empties last in every sort, two filter levels and
// 100 items per compound, the 10,000-result cap (`resultCap`, smaller in tests). Injected through the provider's
// `fetch` option; conformance and notebooks run against real Notion only.

import type { Fetch } from "../../src/client.ts";

type Json = Record<string, unknown>;

interface Option {
  readonly id: string;
  readonly name: string;
}

export interface FakeProperty {
  readonly id: string;
  name: string;
  type: string;
  options: Option[];
  /** unique_id: the prefix, or null. */
  prefix: string | null;
  /** relation: the related data source and the most pages a value holds (`limit`, read-only in Notion; null = no limit). */
  relation?: { readonly dataSourceId: string; readonly limit: number | null };
}

/** A relation value as Notion returns it within a page: at most this many related pages, then `has_more`. */
const RELATION_READ_LIMIT = 25;

interface DataSource {
  readonly id: string;
  readonly databaseId: string;
  title: string;
  /** By property ID. */
  readonly properties: Map<string, FakeProperty>;
  nextUniqueId: number;
  in_trash: boolean;
}

interface Database {
  readonly id: string;
  readonly parentPageId: string | null;
  title: string;
  readonly dataSourceIds: string[];
  in_trash: boolean;
}

interface FakePage {
  readonly id: string;
  readonly parent: { data_source_id: string } | { page_id: string };
  /** By property ID: the stored value in Notion's own shape (`{ rich_text: [...] }`). */
  readonly properties: Map<string, unknown>;
  created_time: string;
  last_edited_time: string;
  in_trash: boolean;
  readonly children: string[];
}

interface Block {
  readonly id: string;
  readonly parentId: string;
  type: string;
  value: Json;
  in_trash: boolean;
}

/** What `throttle` tells the fake to answer instead of the request number `n` (1-based). */
export interface Throttle {
  readonly status: 429 | 529;
  readonly retryAfter?: number;
  readonly reason?: string;
}

export interface FakeOptions {
  /** Results per query above which `request_status.type` is `incomplete`; default 10 000 (Notion's cap). */
  readonly resultCap?: number;
  /** Injects throttled answers: called with each request's number. */
  readonly throttle?: (n: number) => Throttle | undefined;
  /** The clock of created and last edited times; default `Date.now`. */
  readonly now?: () => number;
}

export const BOT_USER = { object: "user", id: "00000000-0000-4000-8000-00000000b0b0" };

class FakeError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const validation = (message: string): FakeError => new FakeError(400, "validation_error", message);
const notFound = (what: string): FakeError => new FakeError(404, "object_not_found", `Could not find ${what}.`);

let counter = 0;
const uuid = (): string => {
  counter++;
  const hex = counter.toString(16).padStart(12, "0");
  return `f0000000-0000-4000-8000-${hex}`;
};
const shortId = (): string => `p${(++counter).toString(36)}`;

const minute = (ms: number): string => `${new Date(Math.floor(ms / 60_000) * 60_000).toISOString().slice(0, 19)}.000Z`;

/** The probe results of P4: `\r\n` becomes `\n`; `\r`, C0 controls other than `\t` and `\n`, U+2028 and lone surrogates are dropped. */
function normalizeText(text: string): string {
  return text
    .replaceAll("\r\n", "\n")
    .replace(/[\r\u0000-\u0008\u000b-\u001f\u2028]/g, "")
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "");
}

const DEFAULT_ANNOTATIONS = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" };

function storeRichText(value: unknown, where: string): Json[] {
  if (!Array.isArray(value)) throw validation(`body.properties.${where} should be an array`);
  if (value.length > 100) throw validation(`body.properties.${where}.length should be ≤ \`100\``);
  return value.map((item: Json, i) => {
    const text = (item.text as Json | undefined)?.content;
    if (typeof text !== "string") throw validation(`body.properties.${where}[${i}].text.content should be a string`);
    if (text.length > 2000) throw validation(`body.properties.${where}[${i}].text.content.length should be ≤ \`2000\`, instead was \`${text.length}\`.`);
    const content = normalizeText(text);
    return { type: "text", text: { content, link: null }, annotations: { ...DEFAULT_ANNOTATIONS, ...((item.annotations as Json) ?? {}) }, plain_text: content, href: null };
  });
}

function findOption(property: FakeProperty, name: string): Option | undefined {
  const wanted = name.trim().toLowerCase();
  return property.options.find((option) => option.name.toLowerCase() === wanted);
}

export class FakeNotion {
  readonly databases = new Map<string, Database>();
  readonly dataSources = new Map<string, DataSource>();
  readonly pages = new Map<string, FakePage>();
  readonly blocks = new Map<string, Block>();
  /** Every request received: method, path and parsed body. */
  readonly log: { method: string; path: string; body: unknown }[] = [];
  readonly #options: FakeOptions;
  readonly fetch: Fetch;

  constructor(options: FakeOptions = {}) {
    this.#options = options;
    this.fetch = (input, init) => this.#handle(input, init);
  }

  /** A page that is not in a data source (the `parent` of databases), as the shared test page. */
  createRootPage(): string {
    const id = uuid();
    const now = minute(this.#now());
    this.pages.set(id, { id, parent: { page_id: "workspace" }, properties: new Map(), created_time: now, last_edited_time: now, in_trash: false, children: [] });
    return id;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  async #handle(input: string, init: RequestInit): Promise<Response> {
    const url = new URL(input);
    const path = url.pathname.replace(/^\/v1/, "");
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" && init.body !== "" ? (JSON.parse(init.body) as Json) : undefined;
    this.log.push({ method, path, body });
    const n = this.log.length;
    const throttle = this.#options.throttle?.(n);
    if (throttle !== undefined) {
      const payload = { object: "error", status: throttle.status, code: throttle.status === 429 ? "rate_limited" : "service_overload", message: "throttled", additional_data: { rate_limit_reason: throttle.reason ?? "public_api_request_rate_limit", ...(throttle.retryAfter === undefined ? {} : { retry_after: String(throttle.retryAfter) }) } };
      return new Response(JSON.stringify(payload), { status: throttle.status, headers: throttle.retryAfter === undefined ? {} : { "retry-after": String(throttle.retryAfter) } });
    }
    const auth = (init.headers as Record<string, string>).Authorization;
    if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return new Response(JSON.stringify({ object: "error", status: 401, code: "unauthorized", message: "API token is invalid." }), { status: 401 });
    try {
      const result = this.#route(method, path, url.searchParams, body ?? {});
      return new Response(JSON.stringify(result), { status: 200, headers: { "content-type": "application/json" } });
    } catch (error) {
      if (error instanceof FakeError) return new Response(JSON.stringify({ object: "error", status: error.status, code: error.code, message: error.message }), { status: error.status });
      throw error;
    }
  }

  #route(method: string, path: string, params: URLSearchParams, body: Json): unknown {
    let m: RegExpExecArray | null;
    if (method === "GET" && (m = /^\/databases\/([^/]+)$/.exec(path))) return this.#database(m[1] as string);
    if (method === "POST" && path === "/databases") return this.#createDatabase(body);
    if (method === "GET" && (m = /^\/data_sources\/([^/]+)$/.exec(path))) return this.#dataSource(m[1] as string);
    if (method === "PATCH" && (m = /^\/data_sources\/([^/]+)$/.exec(path))) return this.#updateDataSource(m[1] as string, body);
    if (method === "POST" && (m = /^\/data_sources\/([^/]+)\/query$/.exec(path))) return this.#query(m[1] as string, params.getAll("filter_properties"), body);
    if (method === "POST" && path === "/pages") return this.#createPage(body);
    if (method === "GET" && (m = /^\/pages\/([^/]+)$/.exec(path))) return this.#page(this.#findPage(m[1] as string));
    if (method === "PATCH" && (m = /^\/pages\/([^/]+)$/.exec(path))) return this.#updatePage(m[1] as string, body);
    if (method === "GET" && (m = /^\/pages\/([^/]+)\/properties\/([^/]+)$/.exec(path))) return this.#propertyItems(m[1] as string, decodeURIComponent(m[2] as string), params);
    if (method === "GET" && (m = /^\/blocks\/([^/]+)\/children$/.exec(path))) return this.#children(m[1] as string, params);
    if (method === "PATCH" && (m = /^\/blocks\/([^/]+)\/children$/.exec(path))) return this.#appendChildren(m[1] as string, body);
    if (method === "PATCH" && (m = /^\/blocks\/([^/]+)$/.exec(path))) return this.#updateBlock(m[1] as string, body);
    if (method === "DELETE" && (m = /^\/blocks\/([^/]+)$/.exec(path))) return this.#deleteBlock(m[1] as string);
    throw new FakeError(404, "object_not_found", `no route ${method} ${path}`);
  }

  // ---- databases and data sources ----

  #database(id: string): Json {
    const database = this.databases.get(id);
    if (database === undefined || database.in_trash) throw notFound(`database with ID: ${id}`);
    return {
      object: "database",
      id,
      title: [{ type: "text", text: { content: database.title }, plain_text: database.title }],
      parent: database.parentPageId === null ? { type: "workspace", workspace: true } : { type: "page_id", page_id: database.parentPageId },
      data_sources: database.dataSourceIds.map((dsId) => ({ id: dsId, name: this.dataSources.get(dsId)?.title ?? "" })),
      in_trash: database.in_trash,
      is_archived: false,
    };
  }

  #createDatabase(body: Json): Json {
    const parent = body.parent as Json | undefined;
    const parentPageId = parent?.type === "page_id" ? String(parent.page_id) : null;
    if (parentPageId !== null) this.#findPage(parentPageId);
    const title = plainText(body.title);
    const id = uuid();
    const dsId = uuid();
    const dataSource: DataSource = { id: dsId, databaseId: id, title, properties: new Map(), nextUniqueId: 1, in_trash: false };
    const initial = (body.initial_data_source as Json | undefined)?.properties as Json | undefined;
    if (initial !== undefined) for (const [name, config] of Object.entries(initial)) this.#addProperty(dataSource, name, config as Json);
    if (![...dataSource.properties.values()].some((p) => p.type === "title")) this.#addProperty(dataSource, "Name", { type: "title", title: {} });
    this.dataSources.set(dsId, dataSource);
    this.databases.set(id, { id, parentPageId, title, dataSourceIds: [dsId], in_trash: false });
    if (parentPageId !== null) {
      const block: Block = { id, parentId: parentPageId, type: "child_database", value: { title }, in_trash: false };
      this.blocks.set(id, block);
      this.#findPage(parentPageId).children.push(id);
    }
    return this.#database(id);
  }

  #addProperty(dataSource: DataSource, name: string, config: Json): FakeProperty {
    const type = typeof config.type === "string" ? config.type : (Object.keys(config).find((key) => key !== "name" && key !== "description") ?? "");
    if ([...dataSource.properties.values()].some((p) => p.name === name)) throw validation(`a property named ${name} exists`);
    if (type === "unique_id" && [...dataSource.properties.values()].some((p) => p.type === "unique_id")) throw validation("A data source can only contain a single unique ID property.");
    if (type === "title" && [...dataSource.properties.values()].some((p) => p.type === "title")) throw validation("Other properties cannot become `title`.");
    const settings = (config[type] as Json | undefined) ?? {};
    const property: FakeProperty = { id: shortId(), name, type, options: [], prefix: null };
    if (type === "select" || type === "multi_select") for (const option of (settings.options as Json[] | undefined) ?? []) property.options.push({ id: uuid(), name: String(option.name) });
    if (type === "status") for (const option of (settings.options as Json[] | undefined) ?? [{ name: "Not started" }, { name: "In progress" }, { name: "Done" }]) property.options.push({ id: uuid(), name: String(option.name) });
    if (type === "relation") {
      const target = this.dataSources.get(String(settings.data_source_id));
      if (target === undefined) throw validation(`${name}.relation.data_source_id should be the ID of a data source`);
      property.relation = { dataSourceId: target.id, limit: typeof settings.limit === "number" ? settings.limit : null };
    }
    if (type === "unique_id") {
      const prefix = settings.prefix;
      if (prefix !== undefined && prefix !== null && !/^[A-Za-z][A-Za-z0-9-]{1,9}$/.test(String(prefix))) throw validation(`Unique ID prefix "${String(prefix)}" is invalid.`);
      property.prefix = prefix === undefined || prefix === null ? null : String(prefix);
    }
    dataSource.properties.set(property.id, property);
    return property;
  }

  #propertySchema(property: FakeProperty): Json {
    const base: Json = { id: property.id, name: property.name, type: property.type, description: null };
    switch (property.type) {
      case "select":
      case "multi_select":
        return { ...base, [property.type]: { options: property.options.map((o) => ({ id: o.id, name: o.name, color: "default", description: null })) } };
      case "status":
        return { ...base, status: { options: property.options.map((o) => ({ id: o.id, name: o.name, color: "default", description: null })), groups: [] } };
      case "unique_id":
        return { ...base, unique_id: { prefix: property.prefix } };
      case "relation": {
        const relation = property.relation as NonNullable<FakeProperty["relation"]>;
        return { ...base, relation: { data_source_id: relation.dataSourceId, database_id: this.dataSources.get(relation.dataSourceId)?.databaseId, type: "single_property", single_property: {}, limit: relation.limit } };
      }
      default:
        return { ...base, [property.type]: {} };
    }
  }

  #dataSource(id: string): Json {
    const dataSource = this.dataSources.get(id);
    if (dataSource === undefined || dataSource.in_trash) throw notFound(`data source with ID: ${id}`);
    const properties: Json = {};
    for (const property of dataSource.properties.values()) properties[property.name] = this.#propertySchema(property);
    return { object: "data_source", id, title: [{ type: "text", text: { content: dataSource.title }, plain_text: dataSource.title }], parent: { type: "database_id", database_id: dataSource.databaseId }, properties, in_trash: false };
  }

  #updateDataSource(id: string, body: Json): Json {
    const dataSource = this.dataSources.get(id);
    if (dataSource === undefined) throw notFound(`data source with ID: ${id}`);
    if (body.in_trash === true) {
      dataSource.in_trash = true;
      return this.#dataSource(id);
    }
    const properties = body.properties as Json | undefined;
    for (const [key, config] of Object.entries(properties ?? {})) {
      const existing = [...dataSource.properties.values()].find((p) => p.id === key || p.name === key);
      if (config === null) {
        if (existing === undefined) throw validation(`${key} is not a property that exists.`);
        if (existing.type === "title") throw validation("The Name property (`title`) cannot be removed or converted.");
        dataSource.properties.delete(existing.id);
        continue;
      }
      const c = config as Json;
      if (existing === undefined) {
        this.#addProperty(dataSource, key, c);
        continue;
      }
      if (typeof c.name === "string" && Object.keys(c).length === 1) {
        existing.name = c.name;
        continue;
      }
      const type = typeof c.type === "string" ? c.type : (Object.keys(c).find((k) => k !== "name") ?? existing.type);
      if (type !== existing.type) {
        if (existing.type === "title" || type === "title") throw validation("The Name property (`title`) cannot be removed or converted.");
        // P11: Notion converts the stored values; the fake keeps numbers as text, drops the rest.
        for (const page of this.pages.values()) {
          const value = page.properties.get(existing.id) as Json | undefined;
          if (value === undefined) continue;
          if (type === "rich_text" && existing.type === "number") page.properties.set(existing.id, { rich_text: value.number === null ? [] : storeRichText([{ text: { content: String(value.number) } }], existing.name) });
          else page.properties.delete(existing.id);
        }
        existing.type = type;
        existing.options = [];
      }
      if (typeof c.name === "string") existing.name = c.name;
    }
    return this.#dataSource(id);
  }

  // ---- pages ----

  #findPage(id: string): FakePage {
    const page = this.pages.get(id.toLowerCase());
    if (page === undefined) throw notFound(`page with ID: ${id}`);
    return page;
  }

  #dataSourceOf(page: FakePage): DataSource | undefined {
    return "data_source_id" in page.parent ? this.dataSources.get(page.parent.data_source_id) : undefined;
  }

  /** A property value as stored, from a request's value (P4 to P8, P12), or throws the 400 Notion gives. */
  #storeValue(property: FakeProperty, value: Json | null, dataSource: DataSource): unknown {
    const where = property.name;
    const inner = value === null ? null : (value[property.type] as unknown);
    if (value !== null && !(property.type in value)) throw validation(`${where} is expected to be ${property.type}.`);
    switch (property.type) {
      case "title":
      case "rich_text":
        return { [property.type]: storeRichText(inner ?? [], `${where}.${property.type}`) };
      case "number": {
        if (inner !== null && (typeof inner !== "number" || !Number.isFinite(inner))) throw validation(`${where} should be a number or null`);
        return { number: inner === null ? null : inner + 0 };
      }
      case "checkbox":
        if (typeof inner !== "boolean") throw validation(`${where}.checkbox should be a boolean`);
        return { checkbox: inner };
      case "url":
      case "email":
      case "phone_number": {
        if (inner === "") throw validation(`body.properties.${where}.${property.type} should be a non-empty string`);
        if (inner !== null && typeof inner !== "string") throw validation(`${where} should be a string or null`);
        return { [property.type]: inner };
      }
      case "select": {
        if (inner === null) return { select: null };
        const name = String((inner as Json).name ?? "");
        if (name.includes(",")) throw validation(`Invalid select option, commas not allowed: ${name}`);
        let option = findOption(property, name);
        if (option === undefined) {
          option = { id: uuid(), name: name.trim() };
          property.options.push(option);
        }
        return { select: { id: option.id, name: option.name, color: "default" } };
      }
      case "multi_select": {
        const items = (inner as Json[] | null) ?? [];
        const chosen: Option[] = [];
        for (const item of items) {
          const name = String(item.name ?? "");
          if (name.includes(",")) throw validation(`Invalid select option, commas not allowed: ${name}`);
          let option = findOption(property, name);
          if (option === undefined) {
            option = { id: uuid(), name: name.trim() };
            property.options.push(option);
          }
          if (!chosen.includes(option)) chosen.push(option);
        }
        if (chosen.length > 100) throw validation(`body.properties.${where}.multi_select.length should be ≤ \`100\``);
        return { multi_select: chosen.map((o) => ({ id: o.id, name: o.name, color: "default" })) };
      }
      case "status": {
        const option = inner === null ? property.options[0] : property.options.find((o) => o.name === String((inner as Json).name));
        if (option === undefined) throw validation(`Invalid status option. Status option "${String((inner as Json).name)}" does not exist".`);
        return { status: { id: option.id, name: option.name, color: "default" } };
      }
      case "relation": {
        const relation = property.relation as NonNullable<FakeProperty["relation"]>;
        if (!Array.isArray(inner)) throw validation(`${where}.relation should be an array`);
        if (inner.length > 100) throw validation(`body.properties.${where}.relation.length should be ≤ \`100\``);
        const ids: string[] = [];
        for (const item of inner as Json[]) {
          const related = this.pages.get(String(item.id).toLowerCase());
          if (related === undefined || related.in_trash || !("data_source_id" in related.parent) || related.parent.data_source_id !== relation.dataSourceId) throw validation(`Could not find page with ID: ${String(item.id)}`);
          if (!ids.includes(related.id)) ids.push(related.id);
        }
        if (relation.limit !== null && ids.length > relation.limit) throw validation(`${where} can only relate to ${relation.limit} page(s)`);
        return { relation: ids };
      }
      case "date": {
        if (inner === null) return { date: null };
        const date = inner as Json;
        const start = truncateMinute(String(date.start));
        if (start === undefined) throw validation(`${where}.date.start should be a valid ISO 8601 date`);
        const end = date.end === undefined || date.end === null ? null : truncateMinute(String(date.end));
        return { date: { start, end: end ?? null, time_zone: null } };
      }
      default:
        if (property.type === "unique_id" || property.type.startsWith("created_") || property.type.startsWith("last_edited_") || property.type === "formula") throw validation(`${where} is a read-only property`);
        throw validation(`the fake does not store ${property.type}`);
    }
    void dataSource;
  }

  #createPage(body: Json): Json {
    const parent = body.parent as Json;
    const now = minute(this.#now());
    const id = uuid();
    if (typeof parent.data_source_id === "string") {
      const dataSource = this.dataSources.get(parent.data_source_id);
      if (dataSource === undefined) throw notFound(`data source with ID: ${parent.data_source_id}`);
      const page: FakePage = { id, parent: { data_source_id: dataSource.id }, properties: new Map(), created_time: now, last_edited_time: now, in_trash: false, children: [] };
      this.#applyProperties(page, dataSource, (body.properties as Json) ?? {});
      const uniqueId = [...dataSource.properties.values()].find((p) => p.type === "unique_id");
      if (uniqueId !== undefined) page.properties.set(uniqueId.id, { unique_id: { prefix: uniqueId.prefix, number: dataSource.nextUniqueId++ } });
      this.pages.set(id, page);
      if (Array.isArray(body.children)) this.#appendChildren(id, { children: body.children });
      return this.#page(page);
    }
    if (typeof parent.page_id === "string") {
      this.#findPage(parent.page_id);
      const page: FakePage = { id, parent: { page_id: parent.page_id }, properties: new Map(), created_time: now, last_edited_time: now, in_trash: false, children: [] };
      this.pages.set(id, page);
      this.#findPage(parent.page_id).children.push(id);
      if (Array.isArray(body.children)) this.#appendChildren(id, { children: body.children });
      return this.#page(page);
    }
    throw validation("body.parent should be a data_source_id or page_id parent");
  }

  #applyProperties(page: FakePage, dataSource: DataSource, properties: Json): void {
    for (const [key, value] of Object.entries(properties)) {
      const property = [...dataSource.properties.values()].find((p) => p.id === key || p.name === key);
      if (property === undefined) throw validation(`${key} is not a property that exists.`);
      page.properties.set(property.id, this.#storeValue(property, value as Json | null, dataSource));
    }
  }

  #updatePage(id: string, body: Json): Json {
    const page = this.#findPage(id);
    if (typeof body.in_trash === "boolean") page.in_trash = body.in_trash;
    const dataSource = this.#dataSourceOf(page);
    if (body.properties !== undefined) {
      if (dataSource === undefined) throw validation("properties can only be updated on a page in a data source");
      this.#applyProperties(page, dataSource, body.properties as Json);
    }
    if (body.erase_content === true) page.children.length = 0;
    page.last_edited_time = minute(this.#now()); // P15: any PATCH moves it
    return this.#page(page);
  }

  /** A page object as Notion returns it; `only` restricts the properties (a query's `filter_properties`). */
  #page(page: FakePage, only?: ReadonlySet<string>): Json {
    const dataSource = this.#dataSourceOf(page);
    const properties: Json = {};
    if (dataSource !== undefined) {
      for (const property of dataSource.properties.values()) {
        if (only !== undefined && !only.has(property.id)) continue;
        properties[property.name] = { id: property.id, type: property.type, ...this.#readValue(page, property) };
      }
    }
    return {
      object: "page",
      id: page.id,
      created_time: page.created_time,
      last_edited_time: page.last_edited_time,
      created_by: BOT_USER,
      last_edited_by: BOT_USER,
      parent: "data_source_id" in page.parent ? { type: "data_source_id", data_source_id: page.parent.data_source_id, database_id: dataSource?.databaseId } : { type: "page_id", page_id: page.parent.page_id },
      in_trash: page.in_trash,
      is_archived: false,
      properties,
      url: `https://www.notion.so/${page.id.replaceAll("-", "")}`,
    };
  }

  /** The value of `property` as read: the stored one, or the empty value of its type (P7, P8, P13). */
  #readValue(page: FakePage, property: FakeProperty): Json {
    const stored = page.properties.get(property.id) as Json | undefined;
    switch (property.type) {
      case "title":
      case "rich_text":
        return stored ?? { [property.type]: [] };
      case "multi_select":
        return stored ?? { multi_select: [] };
      case "checkbox":
        return stored ?? { checkbox: false };
      case "status": {
        const option = property.options[0];
        return stored ?? { status: option === undefined ? null : { id: option.id, name: option.name, color: "default" } };
      }
      case "created_time":
        return { created_time: page.created_time };
      case "last_edited_time":
        return { last_edited_time: page.last_edited_time };
      case "created_by":
        return { created_by: BOT_USER };
      case "last_edited_by":
        return { last_edited_by: BOT_USER };
      case "unique_id":
        return stored ?? { unique_id: { prefix: property.prefix, number: null } };
      case "relation": {
        const ids = ((stored as { relation?: string[] } | undefined)?.relation ?? []).filter((id) => this.pages.get(id)?.in_trash === false);
        return { relation: ids.slice(0, RELATION_READ_LIMIT).map((id) => ({ id })), has_more: ids.length > RELATION_READ_LIMIT };
      }
      default:
        return stored ?? { [property.type]: null };
    }
  }

  /** `GET /pages/{id}/properties/{property}`: a relation's related pages, paginated (`page_size`, `start_cursor`). */
  #propertyItems(pageId: string, key: string, params: URLSearchParams): Json {
    const page = this.#findPage(pageId);
    const property = [...(this.#dataSourceOf(page)?.properties.values() ?? [])].find((p) => p.id === key || p.name === key);
    if (property === undefined) throw notFound(`property with ID: ${key}`);
    if (property.type !== "relation") throw validation("the fake paginates relation properties only");
    const ids = ((page.properties.get(property.id) as { relation?: string[] } | undefined)?.relation ?? []).filter((id) => this.pages.get(id)?.in_trash === false);
    const pageSize = params.has("page_size") ? Number(params.get("page_size")) : 25;
    const start = params.has("start_cursor") ? Number(String(params.get("start_cursor")).replace(/^c/, "")) : 0;
    const hasMore = start + pageSize < ids.length;
    return {
      object: "list",
      results: ids.slice(start, start + pageSize).map((id) => ({ object: "property_item", id: property.id, type: "relation", relation: { id } })),
      next_cursor: hasMore ? `c${start + pageSize}` : null,
      has_more: hasMore,
      type: "property_item",
      property_item: { id: property.id, next_url: null, type: "relation", relation: {} },
    };
  }

  // ---- queries ----

  #query(dataSourceId: string, filterProperties: readonly string[], body: Json): Json {
    const dataSource = this.dataSources.get(dataSourceId);
    if (dataSource === undefined) throw notFound(`data source with ID: ${dataSourceId}`);
    for (const key of Object.keys(body)) if (!["filter", "sorts", "start_cursor", "page_size", "archive_status", "is_archived", "result_type"].includes(key)) throw validation(`body.${key} should be not present`);
    const properties = [...dataSource.properties.values()];
    const only = new Set<string>();
    if (filterProperties.length === 0) for (const p of properties) if (p.type === "title") only.add(p.id);
    for (const key of filterProperties) {
      const property = properties.find((p) => p.id === key || p.name === key);
      if (property === undefined) throw validation(`Could not find property with name or id: ${key}`);
      only.add(property.id);
    }
    const status = typeof body.archive_status === "string" ? body.archive_status : "active";
    let pages = [...this.pages.values()].filter((page) => "data_source_id" in page.parent && page.parent.data_source_id === dataSourceId && (status === "all" || (status === "active") !== page.in_trash));
    if (body.filter !== undefined) {
      const predicate = this.#predicate(body.filter as Json, properties, 1);
      pages = pages.filter(predicate);
    }
    if (Array.isArray(body.sorts)) pages = this.#sorted(pages, body.sorts as Json[], properties);
    const cap = this.#options.resultCap ?? 10_000;
    const capped = pages.length > cap;
    if (capped) pages = pages.slice(0, cap);
    const pageSize = typeof body.page_size === "number" ? body.page_size : 100;
    if (!(Number.isInteger(pageSize) && pageSize >= 1 && pageSize <= 100)) throw validation("body.page_size should be between 1 and 100");
    const start = typeof body.start_cursor === "string" ? Number(body.start_cursor.replace(/^c/, "")) : 0;
    const slice = pages.slice(start, start + pageSize);
    const hasMore = start + pageSize < pages.length;
    return {
      object: "list",
      results: slice.map((page) => this.#page(page, only)),
      next_cursor: hasMore ? `c${start + pageSize}` : null,
      has_more: hasMore,
      type: "page_or_data_source",
      page_or_data_source: {},
      request_status: { type: capped ? "incomplete" : "complete", ...(capped ? { incomplete_reason: "query_result_limit_reached" } : {}) },
    };
  }

  #predicate(filter: Json, properties: FakeProperty[], depth: number): (page: FakePage) => boolean {
    const compound = (filter.and ?? filter.or) as Json[] | undefined;
    if (compound !== undefined) {
      if (depth > 2) throw validation("body.filter.and[0].or[0].title should be defined (nesting is supported up to two levels deep)");
      if (compound.length > 100) throw validation(`body.filter.or.length should be ≤ \`100\`, instead was \`${compound.length}\`.`);
      const children = compound.map((child) => this.#predicate(child, properties, depth + 1));
      return filter.and !== undefined ? (page) => children.every((c) => c(page)) : (page) => children.some((c) => c(page));
    }
    if (typeof filter.timestamp === "string") {
      const kind = filter.timestamp as "created_time" | "last_edited_time";
      const condition = filter[kind] as Json;
      return (page) => dateCondition(condition, page[kind], kind);
    }
    const key = String(filter.property);
    const property = properties.find((p) => p.id === key || p.name === key);
    if (property === undefined) throw validation(`Could not find property with name or id: ${key}`);
    const condition = filter[property.type] as Json | undefined;
    if (condition === undefined || Object.keys(condition).length !== 1) throw validation(`body.filter.${property.type} should be defined with exactly one condition`);
    const [op, operand] = Object.entries(condition)[0] as [string, unknown];
    if ((op === "is_empty" || op === "is_not_empty") && operand !== true) throw validation(`body.filter.${property.type}.${op} should be true`);
    const read = (page: FakePage): Json => this.#readValue(page, property);
    switch (property.type) {
      case "title":
      case "rich_text":
      case "url":
      case "email":
      case "phone_number": {
        const text = (page: FakePage): string => {
          const value = read(page)[property.type];
          return Array.isArray(value) ? value.map((t: Json) => t.plain_text).join("") : ((value as string | null) ?? "");
        };
        const fold = (s: string): string => s.normalize("NFC").toLowerCase().trimEnd();
        const needle = fold(String(operand));
        switch (op) {
          case "is_empty":
            return (page) => text(page) === "";
          case "is_not_empty":
            return (page) => text(page) !== "";
          case "equals":
            return (page) => needle === "" || fold(text(page)) === needle;
          case "does_not_equal":
            return (page) => needle !== "" && fold(text(page)) !== needle;
          case "contains":
            return (page) => fold(text(page)).includes(needle);
          case "does_not_contain":
            return (page) => !fold(text(page)).includes(needle);
          case "starts_with":
            return (page) => fold(text(page)).startsWith(needle);
          case "ends_with":
            return (page) => fold(text(page)).endsWith(needle);
        }
        break;
      }
      case "number": {
        const number = (page: FakePage): number | null => read(page).number as number | null;
        switch (op) {
          case "is_empty":
            return (page) => number(page) === null;
          case "is_not_empty":
            return (page) => number(page) !== null;
          case "equals":
            return (page) => number(page) === operand;
          case "does_not_equal":
            return (page) => number(page) !== operand;
          case "greater_than":
            return (page) => number(page) !== null && (number(page) as number) > (operand as number);
          case "greater_than_or_equal_to":
            return (page) => number(page) !== null && (number(page) as number) >= (operand as number);
          case "less_than":
            return (page) => number(page) !== null && (number(page) as number) < (operand as number);
          case "less_than_or_equal_to":
            return (page) => number(page) !== null && (number(page) as number) <= (operand as number);
        }
        break;
      }
      case "checkbox":
        if (op === "equals") return (page) => read(page).checkbox === operand;
        if (op === "does_not_equal") return (page) => read(page).checkbox !== operand;
        break;
      case "select":
      case "status": {
        const name = (page: FakePage): string | null => ((read(page)[property.type] as Json | null)?.name as string | undefined) ?? null;
        const names = Array.isArray(operand) ? operand.map(String) : [String(operand)];
        if (property.type === "select" && (op === "equals" || op === "does_not_equal")) {
          for (const n of names) if (!property.options.some((o) => o.name === n)) throw validation(`select option "${n}" not found for property "${property.name}". Available options: ${property.options.map((o) => `"${o.name}"`).join(", ")}.`);
        }
        switch (op) {
          case "is_empty":
            return (page) => name(page) === null;
          case "is_not_empty":
            return (page) => name(page) !== null;
          case "equals":
            return (page) => names.includes(name(page) as string);
          case "does_not_equal":
            return (page) => !names.includes(name(page) as string);
        }
        break;
      }
      case "multi_select": {
        const names = (page: FakePage): string[] => (read(page).multi_select as Json[]).map((o) => String(o.name));
        const wanted = Array.isArray(operand) ? operand.map(String) : [String(operand)];
        switch (op) {
          case "is_empty":
            return (page) => names(page).length === 0;
          case "is_not_empty":
            return (page) => names(page).length > 0;
          case "contains":
            return (page) => wanted.some((w) => names(page).includes(w));
          case "does_not_contain":
            return (page) => !wanted.some((w) => names(page).includes(w));
        }
        break;
      }
      case "date": {
        const start = (page: FakePage): string | null => ((read(page).date as Json | null)?.start as string | undefined) ?? null;
        if (op === "is_empty") return (page) => start(page) === null;
        if (op === "is_not_empty") return (page) => start(page) !== null;
        return (page) => start(page) !== null && dateCondition(condition, start(page) as string, "date");
      }
      case "unique_id": {
        const number = (page: FakePage): number | null => ((read(page).unique_id as Json).number as number | null) ?? null;
        switch (op) {
          case "equals":
            return (page) => number(page) === operand;
          case "does_not_equal":
            return (page) => number(page) !== operand;
          case "greater_than":
            return (page) => number(page) !== null && (number(page) as number) > (operand as number);
          case "greater_than_or_equal_to":
            return (page) => number(page) !== null && (number(page) as number) >= (operand as number);
          case "less_than":
            return (page) => number(page) !== null && (number(page) as number) < (operand as number);
          case "less_than_or_equal_to":
            return (page) => number(page) !== null && (number(page) as number) <= (operand as number);
        }
        break;
      }
    }
    throw validation(`body.filter.${property.type}.${op} is not a condition of ${property.type}`);
  }

  /** P17: Notion's native order: empties last in both directions, numbers numerically, text by a collation, select by option order. */
  #sorted(pages: FakePage[], sorts: Json[], properties: FakeProperty[]): FakePage[] {
    const keys = sorts.map((sort) => {
      const direction = sort.direction === "descending" ? -1 : 1;
      if (typeof sort.timestamp === "string") {
        const kind = sort.timestamp as "created_time" | "last_edited_time";
        return { direction, value: (page: FakePage): number | string | null => Date.parse(page[kind]), text: false, order: undefined as string[] | undefined };
      }
      const key = String(sort.property);
      const property = properties.find((p) => p.id === key || p.name === key);
      if (property === undefined) throw validation(`Could not find property with name or id: ${key}`);
      const read = (page: FakePage): Json => this.#readValue(page, property);
      switch (property.type) {
        case "number":
          return { direction, value: (page: FakePage) => read(page).number as number | null, text: false, order: undefined };
        case "unique_id":
          return { direction, value: (page: FakePage) => ((read(page).unique_id as Json).number as number | null) ?? null, text: false, order: undefined };
        case "checkbox":
          return { direction, value: (page: FakePage) => (read(page).checkbox ? 1 : 0), text: false, order: undefined };
        case "date":
          return { direction, value: (page: FakePage) => ((read(page).date as Json | null)?.start === undefined ? null : Date.parse(String((read(page).date as Json).start))), text: false, order: undefined };
        case "select":
        case "status":
          return { direction, value: (page: FakePage) => ((read(page)[property.type] as Json | null)?.name as string | undefined) ?? null, text: false, order: property.options.map((o) => o.name) };
        default:
          return {
            direction,
            value: (page: FakePage) => {
              const value = read(page)[property.type];
              const text = Array.isArray(value) ? value.map((t: Json) => t.plain_text).join("") : ((value as string | null) ?? "");
              return text === "" ? null : text;
            },
            text: true,
            order: undefined,
          };
      }
    });
    const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
    return [...pages].sort((a, b) => {
      for (const key of keys) {
        const va = key.value(a);
        const vb = key.value(b);
        if (va === null && vb === null) continue;
        if (va === null) return 1; // empties last, whatever the direction
        if (vb === null) return -1;
        let c: number;
        if (key.order !== undefined) c = key.order.indexOf(String(va)) - key.order.indexOf(String(vb));
        else if (key.text) c = collator.compare(String(va), String(vb));
        else c = (va as number) - (vb as number);
        if (c !== 0) return c * key.direction;
      }
      return 0;
    });
  }

  // ---- blocks ----

  #children(id: string, params: URLSearchParams): Json {
    const page = this.pages.get(id);
    if (page === undefined) throw notFound(`block with ID: ${id}`);
    const start = Number(params.get("start_cursor")?.replace(/^c/, "") ?? "0");
    const size = Number(params.get("page_size") ?? "100");
    const ids = page.children.filter((childId) => !(this.blocks.get(childId)?.in_trash ?? this.pages.get(childId)?.in_trash ?? false));
    const slice = ids.slice(start, start + size);
    const hasMore = start + size < ids.length;
    return { object: "list", results: slice.map((childId) => this.#block(childId)), next_cursor: hasMore ? `c${start + size}` : null, has_more: hasMore, type: "block", block: {} };
  }

  #block(id: string): Json {
    const block = this.blocks.get(id);
    if (block !== undefined) return { object: "block", id: block.id, type: block.type, has_children: false, in_trash: block.in_trash, [block.type]: block.value };
    const page = this.pages.get(id);
    if (page !== undefined) return { object: "block", id, type: "child_page", has_children: true, in_trash: page.in_trash, child_page: { title: "" } };
    throw notFound(`block with ID: ${id}`);
  }

  #appendChildren(id: string, body: Json): Json {
    const page = this.#findPage(id);
    const children = body.children as Json[];
    if (!Array.isArray(children) || children.length > 100) throw validation("body.children should be an array of at most 100 blocks");
    const results: Json[] = [];
    for (const child of children) {
      const type = String(child.type ?? Object.keys(child).find((k) => k !== "object"));
      const value = child[type] as Json;
      if (type === "code") {
        const richText = storeRichText(value.rich_text, "children.code.rich_text");
        const block: Block = { id: uuid(), parentId: id, type, value: { rich_text: richText, language: value.language ?? "plain text", caption: [] }, in_trash: false };
        this.blocks.set(block.id, block);
        page.children.push(block.id);
        results.push(this.#block(block.id));
      } else {
        const block: Block = { id: uuid(), parentId: id, type, value, in_trash: false };
        this.blocks.set(block.id, block);
        page.children.push(block.id);
        results.push(this.#block(block.id));
      }
    }
    return { object: "list", results, next_cursor: null, has_more: false, type: "block", block: {} };
  }

  #updateBlock(id: string, body: Json): Json {
    const block = this.blocks.get(id);
    if (block === undefined || block.in_trash) throw notFound(`block with ID: ${id}`);
    const value = body[block.type] as Json | undefined;
    if (value !== undefined && block.type === "code") block.value = { ...block.value, rich_text: storeRichText(value.rich_text, "code.rich_text") };
    if (body.in_trash === true) block.in_trash = true;
    return this.#block(id);
  }

  #deleteBlock(id: string): Json {
    const block = this.blocks.get(id);
    if (block !== undefined) {
      block.in_trash = true;
      if (block.type === "child_database") {
        const database = this.databases.get(id);
        if (database !== undefined) database.in_trash = true;
      }
      return this.#block(id);
    }
    const page = this.pages.get(id);
    if (page !== undefined) {
      page.in_trash = true;
      return this.#block(id);
    }
    throw notFound(`block with ID: ${id}`);
  }
}

function plainText(richText: unknown): string {
  return Array.isArray(richText) ? richText.map((item: Json) => String((item.text as Json | undefined)?.content ?? "")).join("") : "";
}

/** P6: a date-only value stays; a datetime is truncated to the minute, its offset kept (`Z` as `+00:00`). */
function truncateMinute(start: string): string | undefined {
  if (/^\d{4}-\d{2}-\d{2}$/.test(start)) return start;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(start);
  if (match === null) return undefined;
  const offset = match[4] === undefined || match[4] === "Z" ? "+00:00" : match[4];
  return `${match[1]}T${match[2]}:${match[3]}:00.000${offset}`;
}

/** A date condition on `value` (an ISO string), with the semantics of P18 for the operators the provider may send. */
function dateCondition(condition: Json, value: string, kind: string): boolean {
  const [op, operand] = Object.entries(condition)[0] as [string, unknown];
  const dateOnly = (s: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(s);
  const at = Date.parse(value);
  const bound = String(operand);
  const boundMs = Date.parse(dateOnly(bound) ? `${bound}T00:00:00Z` : bound);
  const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
  void kind;
  switch (op) {
    case "equals":
      if (dateOnly(bound)) return dayOf(at) === bound;
      if (dateOnly(value)) return at === boundMs;
      return at === boundMs;
    case "before":
      return at < boundMs;
    case "after":
      return dateOnly(bound) ? at >= boundMs + 86_400_000 : at > boundMs;
    case "on_or_before":
      return dateOnly(bound) ? at < boundMs + 86_400_000 : at <= boundMs;
    case "on_or_after":
      return at >= boundMs;
    default:
      throw validation(`body.filter.${kind}.${op} is not supported by the fake`);
  }
}
