// Probe suite (Task 0, D293): records how real Notion behaves where its documentation is silent (P1 to P18 of the
// plan). It asserts nothing; it writes observations to `results/latest.json`, and `--check` compares them with the
// committed file, so a semantic Notion changes silently fails the scheduled run. Everything it creates lives under
// one row page of the shared test database, trashed at the end.
//
//   set -a; . ~/.config/lingodata/notion.env; set +a; bun packages/notion/probes/run.ts [--check]
import { readFileSync, writeFileSync } from "node:fs";
import { attempt, createDatabase, createRunPage, notion, notionRaw, observedRetryAfter, queryAll, requestCount, text, trash } from "./lib.ts";

type Obs = Record<string, unknown>;
const results: Record<string, Obs> = {};
const record = (probe: string, key: string, value: unknown) => ((results[probe] ??= {})[key] = value);
const brief = (r: { ok: boolean; status?: number; code?: string; message?: string }) =>
  r.ok ? "ok" : `${r.status} ${r.code}: ${(r.message ?? "").slice(0, 160)}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const databaseId = process.env.NOTION_TEST_DATABASE_ID;
if (databaseId === undefined || databaseId === "") {
  console.log("NOTION_TEST_DATABASE_ID not set: probes skipped");
  process.exit(0);
}

const VALUE_PROPERTIES = {
  Name: { type: "title", title: {} },
  Text: { type: "rich_text", rich_text: {} },
  Num: { type: "number", number: {} },
  Chk: { type: "checkbox", checkbox: {} },
  Sel: { type: "select", select: { options: [{ name: "a" }, { name: "B" }] } },
  Multi: { type: "multi_select", multi_select: { options: [{ name: "x" }, { name: "y" }, { name: "z" }] } },
  Stat: { type: "status", status: {} },
  Date: { type: "date", date: {} },
  Url: { type: "url", url: {} },
  Email: { type: "email", email: {} },
  Phone: { type: "phone_number", phone_number: {} },
  ID: { type: "unique_id", unique_id: { prefix: null } },
  CT: { type: "created_time", created_time: {} },
  CB: { type: "created_by", created_by: {} },
  LT: { type: "last_edited_time", last_edited_time: {} },
  LB: { type: "last_edited_by", last_edited_by: {} },
};
const ALL = Object.keys(VALUE_PROPERTIES);

const run = await createRunPage(databaseId, `probes-${new Date().toISOString()}-${Math.random().toString(36).slice(2, 8)}`);
try {
  // P13 layout: a database inside a row page of the shared database.
  const values = await createDatabase(run, "probe-values", VALUE_PROPERTIES);
  const schema = await notion("GET", `/data_sources/${values.dataSourceId}`);
  record("P13", "databaseInsideRowPage", "ok");
  const status = (Object.values(schema.properties) as any[]).find((p) => p.type === "status").status;
  record("P8", "statusOptionsOnCreate", status.options.map((o: any) => o.name));

  // Writes a page with one property set and returns the page as Notion reads it back.
  const pages: Record<string, string> = {};
  async function write(label: string, properties: Record<string, unknown>) {
    const r = await attempt(() =>
      notion("POST", "/pages", { parent: { data_source_id: values.dataSourceId }, properties: { Name: { title: [text(label)] }, ...properties } }),
    );
    if (r.ok) pages[label] = (r.value as any).id;
    return r;
  }

  // P4 text round trip (rich_text), P12 empty strings on url/email/phone, P5 numbers, P6 dates, P7 select, P8 status.
  const textCases: Record<string, unknown[]> = {
    spaces: [text("  lead and trail  ")],
    crlf: [text("a\r\nb")],
    tab: [text("a\tb")],
    nul: [text("a\u0000b")],
    loneSurrogate: [text("a\ud800b")],
    emoji: [text("😀")],
    nfd: [text("é")],
    split: [text("ab"), text("cd")],
    empty: [text("")],
    emptyArray: [],
    u16_2000: [text("a".repeat(2000))],
    u16_2001: [text("a".repeat(2001))],
    emoji_1000: [text("😀".repeat(1000))],
    emoji_1001: [text("😀".repeat(1001))],
    annotated: [{ type: "text", text: { content: "bold" }, annotations: { bold: true } }],
    cr: [text("a\rb")],
    c0: [text("a\u0001b\u000bc")],
    del: [text("a\u007fb")],
    lineSeparator: [text("a\u2028b")],
    nonCharacter: [text("a\ufffeb")],
    bom: [text("\ufeffa")],
  };
  for (const [label, richText] of Object.entries(textCases)) {
    const r = await write(`text:${label}`, { Text: { rich_text: richText } });
    record("P4", `write:${label}`, brief(r));
  }
  record("P12", "url:empty", brief(await write("url:empty", { Url: { url: "" } })));
  record("P12", "email:empty", brief(await write("email:empty", { Email: { email: "" } })));
  record("P12", "phone:empty", brief(await write("phone:empty", { Phone: { phone_number: "" } })));
  record("P12", "url:value", brief(await write("url:value", { Url: { url: "HTTPS://Example.com/A" } })));
  record("P12", "email:value", brief(await write("email:value", { Email: { email: "A@Example.com" } })));

  // Numbers go as raw JSON text so every digit reaches Notion.
  const numberCases: Record<string, string> = {
    negZero: "-0",
    beyond2p53: "9007199254740993",
    max: "1e308",
    minSubnormal: "5e-324",
    pointThree: "0.30000000000000004",
    manyDigits: "123456789.123456789",
    integer: "1",
    exp: "1.5e3",
  };
  for (const [label, raw] of Object.entries(numberCases)) {
    const body = `{"parent":{"data_source_id":"${values.dataSourceId}"},"properties":{"Name":{"title":[{"type":"text","text":{"content":"num:${label}"}}]},"Num":{"number":${raw}}}}`;
    const r = await attempt(() => notionRaw("POST", "/pages", body));
    if (r.ok) {
      const match = /"Num":\{"id":"[^"]*","type":"number","number":([^}]*)\}/.exec(r.value);
      record("P5", `createResponse:${label}`, match?.[1] ?? "not found");
      pages[`num:${label}`] = JSON.parse(r.value).id;
    } else record("P5", `createResponse:${label}`, brief(r));
  }

  const dateCases: Record<string, unknown> = {
    millis: { start: "2026-12-14T10:11:12.345Z" },
    seconds: { start: "2026-12-14T10:11:12Z" },
    offset: { start: "2026-12-14T10:11:12.345-03:00" },
    dateOnly: { start: "2026-12-14" },
    timeZone: { start: "2026-12-14T10:11:12", time_zone: "America/Sao_Paulo" },
    range: { start: "2026-12-14", end: "2026-12-15" },
    year1: { start: "0001-01-01" },
    beforeEpoch: { start: "1900-01-01T00:00:00.000Z" },
  };
  for (const [label, date] of Object.entries(dateCases)) record("P6", `write:${label}`, brief(await write(`date:${label}`, { Date: { date } })));

  record("P7", "select:existingOtherCase", brief(await write("sel:b", { Sel: { select: { name: "b" } } })));
  record("P7", "select:spaces", brief(await write("sel:spaces", { Sel: { select: { name: " a " } } })));
  record("P7", "select:comma", brief(await write("sel:comma", { Sel: { select: { name: "a,b" } } })));
  record("P7", "multi:orderAndDuplicates", brief(await write("multi:zxx", { Multi: { multi_select: [{ name: "z" }, { name: "x" }, { name: "x" }] } })));
  record("P7", "multi:order", brief(await write("multi:zx", { Multi: { multi_select: [{ name: "z" }, { name: "x" }] } })));
  record("P7", "multi:empty", brief(await write("multi:empty", { Multi: { multi_select: [] } })));
  record("P8", "status:null", brief(await write("stat:null", { Stat: { status: null } })));
  record("P8", "status:unknown", brief(await write("stat:unknown", { Stat: { status: { name: "nope" } } })));
  record("P8", "status:done", brief(await write("stat:done", { Stat: { status: { name: "Done" } } })));
  record("P13", "checkboxUnset", "see read:blank");
  await write("blank", {});

  // P1 read after write: the pages just written are all visible to an immediate query.
  const read = await queryAll(values.dataSourceId, {}, ALL);
  record("P1", "afterCreate", `${read.length} of ${Object.keys(pages).length} visible`);
  const byLabel = new Map(read.map((page: any) => [page.properties.Name.title.map((t: any) => t.plain_text).join(""), page.properties]));
  for (const label of Object.keys(textCases)) {
    const p = byLabel.get(`text:${label}`);
    if (p === undefined) continue;
    const rt = p.Text.rich_text;
    const joined = rt.map((t: any) => t.text.content).join("");
    const sent = (textCases[label] as any[]).map((t) => t.text.content).join("");
    record("P4", `read:${label}`, { objects: rt.length, same: joined === sent, length: joined.length, sample: JSON.stringify(joined.slice(0, 24)) });
  }
  record("P4", "read:annotations", byLabel.get("text:annotated")?.Text.rich_text[0]?.annotations);
  for (const label of ["url:empty", "email:empty", "phone:empty", "url:value", "email:value"]) {
    const p = byLabel.get(label);
    if (p !== undefined) record("P12", `read:${label}`, { url: p.Url.url, email: p.Email.email, phone: p.Phone.phone_number });
  }
  for (const label of Object.keys(dateCases)) {
    const p = byLabel.get(`date:${label}`);
    if (p !== undefined) record("P6", `read:${label}`, p.Date.date);
  }
  for (const label of ["sel:b", "sel:spaces", "multi:zxx", "multi:zx", "multi:empty", "stat:null", "stat:done", "blank"]) {
    const p = byLabel.get(label);
    if (p !== undefined)
      record(label.startsWith("stat") || label === "blank" ? "P8" : "P7", `read:${label}`, {
        select: p.Sel.select?.name ?? null,
        multi: p.Multi.multi_select.map((o: any) => o.name),
        status: p.Stat.status?.name ?? null,
      });
  }
  const blank = byLabel.get("blank");
  if (blank !== undefined)
    record("P13", "read:blank", {
      text: blank.Text.rich_text,
      num: blank.Num.number,
      chk: blank.Chk.checkbox,
      date: blank.Date.date,
      url: blank.Url.url,
      id: blank.ID.unique_id,
      createdTimeWholeMinute: /:00\.000Z$/.test(blank.CT.created_time),
      createdBy: blank.CB.created_by?.object,
    });
  const after = await notion("GET", `/data_sources/${values.dataSourceId}`);
  record("P7", "selectOptionsAfterWrites", (Object.values(after.properties).find((p: any) => p.type === "select") as any).select.options.map((o: any) => o.name));
  // Numbers as a query reads them (raw text).
  const rawQuery = await notionRaw("POST", `/data_sources/${values.dataSourceId}/query?filter_properties=Name&filter_properties=Num`, JSON.stringify({ page_size: 100 }));
  for (const label of Object.keys(numberCases)) {
    const at = rawQuery.indexOf(`num:${label}"`);
    const tail = rawQuery.slice(at);
    const match = /"Num":\{"id":"[^"]*","type":"number","number":([^}]*)\}/.exec(tail);
    record("P5", `queryRead:${label}`, match?.[1] ?? "not found");
  }

  // P2 case and normalization, P3 negatives on empty values, P18 equality: filters over the pages above.
  async function count(filter: unknown): Promise<string | number> {
    const r = await attempt(() => queryAll(values.dataSourceId, { filter }, ["Name"]));
    return r.ok ? (r.value as any[]).map((p) => p.properties.Name.title.map((t: any) => t.plain_text).join("")).sort().join(" | ") || 0 : brief(r);
  }
  await write("case:ABC", { Text: { rich_text: [text("ABC")] }, Url: { url: "HTTPS://Example.com/A" } });
  await write("case:café", { Text: { rich_text: [text("café")] } });
  const f = (property: string, type: string, condition: Record<string, unknown>) => ({ property, [type]: condition });
  const filterCases: Record<string, [string, unknown]> = {
    "text.equals.lower": ["P2", f("Text", "rich_text", { equals: "abc" })],
    "text.equals.exact": ["P2", f("Text", "rich_text", { equals: "ABC" })],
    "text.contains.lower": ["P2", f("Text", "rich_text", { contains: "b" })],
    "text.starts_with.lower": ["P2", f("Text", "rich_text", { starts_with: "ab" })],
    "text.ends_with.lower": ["P2", f("Text", "rich_text", { ends_with: "bc" })],
    "text.equals.nfd": ["P2", f("Text", "rich_text", { equals: "café" })],
    "text.equals.trailingSpace": ["P2", f("Text", "rich_text", { equals: "ABC " })],
    "text.equals.empty": ["P3", f("Text", "rich_text", { equals: "" })],
    "text.does_not_equal.ABC": ["P3", f("Text", "rich_text", { does_not_equal: "ABC" })],
    "text.does_not_contain.a": ["P3", f("Text", "rich_text", { does_not_contain: "a" })],
    "title.equals.lower": ["P2", f("Name", "title", { equals: "case:abc" })],
    "url.equals.lower": ["P2", f("Url", "url", { equals: "https://example.com/a" })],
    "select.equals.lower": ["P2", f("Sel", "select", { equals: "b" })],
    "select.equals.unknown": ["P18", f("Sel", "select", { equals: "nope" })],
    "select.does_not_equal.a": ["P3", f("Sel", "select", { does_not_equal: "a" })],
    "multi.contains.x": ["P18", f("Multi", "multi_select", { contains: "x" })],
    "multi.does_not_contain.x": ["P3", f("Multi", "multi_select", { does_not_contain: "x" })],
    "num.equals.0": ["P18", f("Num", "number", { equals: 0 })],
    "num.does_not_equal.1": ["P3", f("Num", "number", { does_not_equal: 1 })],
    "num.equals.pointThree": ["P18", f("Num", "number", { equals: 0.30000000000000004 })],
    "num.equals.0.3": ["P18", f("Num", "number", { equals: 0.3 })],
    "num.greater_than.1e307": ["P18", f("Num", "number", { greater_than: 1e307 })],
    "num.less_than.1e307": ["P18", f("Num", "number", { less_than: 1e307 })],
    "date.equals.midnightUtc": ["P18", f("Date", "date", { equals: "2026-12-14T00:00:00Z" })],
    "date.equals.minuteUtc": ["P18", f("Date", "date", { equals: "2026-12-14T10:11:00Z" })],
    "date.after.dateOnly": ["P18", f("Date", "date", { after: "2026-12-14" })],
    "date.before.dateOnly": ["P18", f("Date", "date", { before: "2026-12-14" })],
    "text.is_empty": ["P3", f("Text", "rich_text", { is_empty: true })],
    "text.is_not_empty": ["P3", f("Text", "rich_text", { is_not_empty: true })],
    "chk.does_not_equal.true": ["P3", f("Chk", "checkbox", { does_not_equal: true })],
    "date.equals.dateOnly": ["P18", f("Date", "date", { equals: "2026-12-14" })],
    "date.equals.millis": ["P18", f("Date", "date", { equals: "2026-12-14T10:11:12.345Z" })],
    "date.before.millis": ["P18", f("Date", "date", { before: "2026-12-14T10:11:12.345Z" })],
    "date.on_or_after.dateOnly15": ["P18", f("Date", "date", { on_or_after: "2026-12-15" })],
    "status.equals.default": ["P18", f("Stat", "status", { equals: "Not started" })],
    "status.is_empty": ["P8", f("Stat", "status", { is_empty: true })],
    "id.equals.1": ["P14", f("ID", "unique_id", { equals: 1 })],
    "phone.is_empty": ["P3", f("Phone", "phone_number", { is_empty: true })],
  };
  for (const [label, [probe, filter]] of Object.entries(filterCases)) record(probe, `filter:${label}`, await count(filter));

  // P9 nesting and compound size.
  const leaf = f("Num", "number", { equals: 1 });
  record("P9", "twoLevels", brief(await attempt(() => notion("POST", `/data_sources/${values.dataSourceId}/query`, { filter: { and: [{ or: [leaf, leaf] }] }, page_size: 1 }))));
  record("P9", "threeLevels", brief(await attempt(() => notion("POST", `/data_sources/${values.dataSourceId}/query`, { filter: { and: [{ or: [{ and: [leaf, leaf] }] }] }, page_size: 1 }))));
  record("P9", "items100", brief(await attempt(() => notion("POST", `/data_sources/${values.dataSourceId}/query`, { filter: { or: Array(100).fill(leaf) }, page_size: 1 }))));
  record("P9", "items101", brief(await attempt(() => notion("POST", `/data_sources/${values.dataSourceId}/query`, { filter: { or: Array(101).fill(leaf) }, page_size: 1 }))));
  record("P9", "isEmptyFalse", brief(await attempt(() => notion("POST", `/data_sources/${values.dataSourceId}/query`, { filter: f("Num", "number", { is_empty: false }), page_size: 1 }))));

  // P17 native sort order.
  const sort = await createDatabase(run, "probe-sort", {
    Name: { type: "title", title: {} },
    S: { type: "rich_text", rich_text: {} },
    N: { type: "number", number: {} },
    D: { type: "date", date: {} },
    C: { type: "checkbox", checkbox: {} },
    Sel: { type: "select", select: { options: [{ name: "zeta" }, { name: "Alpha" }, { name: "beta" }] } },
    ID: { type: "unique_id", unique_id: { prefix: "TS" } },
  });
  const sortRows: Array<[string, string | null, number | null, string | null, boolean, string | null]> = [
    ["r1", "b", 2, "2026-01-02", true, "zeta"],
    ["r2", "B", -1, "2026-01-01T12:00:00.000Z", false, "Alpha"],
    ["r3", "a", 0, null, false, null],
    ["r4", "A", null, "2026-01-01", true, "beta"],
    ["r5", "é", 10, "2025-12-31", false, "zeta"],
    ["r6", "e", 9, "2026-01-01T00:00:00.000Z", false, null],
    ["r7", "", 1.5, null, false, "beta"],
    ["r8", "10", -0, "2026-01-03", false, null],
    ["r9", "9", null, null, false, null],
    ["r10", "Z", 3, null, false, null],
    ["r11", "ä", 3, null, false, null],
  ];
  for (const [name, s, n, d, c, sel] of sortRows)
    await notion("POST", "/pages", {
      parent: { data_source_id: sort.dataSourceId },
      properties: {
        Name: { title: [text(name)] },
        S: { rich_text: s === null ? [] : [text(s)] },
        N: { number: n },
        D: { date: d === null ? null : { start: d } },
        C: { checkbox: c },
        Sel: { select: sel === null ? null : { name: sel } },
      },
    });
  const order = async (sorts: unknown) => {
    const r = await attempt(() => queryAll(sort.dataSourceId, { sorts }, ["Name"]));
    return r.ok ? (r.value as any[]).map((p) => p.properties.Name.title[0].plain_text).join(",") : brief(r);
  };
  for (const property of ["S", "N", "D", "C", "Sel", "ID", "Name"])
    for (const direction of ["ascending", "descending"]) record("P17", `${property}:${direction}`, await order([{ property, direction }]));
  record("P17", "created_time:ascending", await order([{ timestamp: "created_time", direction: "ascending" }]));
  record("P17", "noSort", await order(undefined));
  record("P17", "rows", Object.fromEntries(sortRows.map(([name, s, n, d, c, sel]) => [name, { s, n, d, c, sel }])));

  // P14 unique_id added to a database with pages; P11 retyped property; P1 schema change visible; P10 names.
  const late = await createDatabase(run, "probe-late-id", { Name: { type: "title", title: {} }, Num: { type: "number", number: {} } });
  const latePage = await notion("POST", "/pages", { parent: { data_source_id: late.dataSourceId }, properties: { Name: { title: [text("before")] }, Num: { number: 1 } } });
  record("P14", "addToExisting", brief(await attempt(() => notion("PATCH", `/data_sources/${late.dataSourceId}`, { properties: { ID: { type: "unique_id", unique_id: { prefix: null } } } }))));
  const lateRead = await queryAll(late.dataSourceId, {}, ["Name", "ID"]);
  record("P14", "existingPageAfterAdd", lateRead.map((p: any) => p.properties.ID?.unique_id ?? null));
  record("P1", "schemaAddVisible", "addToExisting then immediate query with filter_properties=ID: see P14.existingPageAfterAdd");
  record("P14", "secondUniqueId", brief(await attempt(() => notion("PATCH", `/data_sources/${late.dataSourceId}`, { properties: { ID2: { type: "unique_id", unique_id: {} } } }))));
  record("P11", "retype", brief(await attempt(() => notion("PATCH", `/data_sources/${late.dataSourceId}`, { properties: { Num: { type: "rich_text", rich_text: {} } } }))));
  record("P11", "writeOldType", brief(await attempt(() => notion("PATCH", `/pages/${latePage.id}`, { properties: { Num: { number: 2 } } }))));
  record("P11", "valueAfterRetype", (await notion("GET", `/pages/${latePage.id}`)).properties.Num);
  record("P11", "writeRemovedProperty", brief(await attempt(() => notion("PATCH", `/pages/${latePage.id}`, { properties: { Gone: { number: 2 } } }))));
  for (const name of ["_meta.version", "a.b", "$x", "@y", "c/d", "name", "x".repeat(200)])
    record("P10", `property:${name.length > 20 ? `x*${name.length}` : name}`, brief(await attempt(() => notion("PATCH", `/data_sources/${late.dataSourceId}`, { properties: { [name]: { type: "number", number: {} } } }))));
  const named = await notion("GET", `/data_sources/${late.dataSourceId}`);
  record("P10", "namesAfter", Object.keys(named.properties).map((n) => (n.length > 20 ? `x*${n.length}` : n)).sort());
  for (const title of ["@schema", "items/@views", "items/@views"]) {
    const r = await attempt(() => createDatabase(run, title, { Name: { type: "title", title: {} } }));
    record("P10", `database:${title}:${Object.keys(results.P10 ?? {}).length}`, brief(r));
  }

  // P1 update and trash visibility, P13 trashed page by ID.
  const target = pages["blank"]!;
  await notion("PATCH", `/pages/${target}`, { properties: { Num: { number: 4242 } } });
  record("P1", "afterUpdate", await count(f("Num", "number", { equals: 4242 })));
  await trash(target);
  record("P1", "afterTrash", await count(f("Num", "number", { equals: 4242 })));
  const trashed = await notion("GET", `/pages/${target}`);
  record("P13", "getTrashed", { in_trash: trashed.in_trash, is_archived: trashed.is_archived });

  // P15 an unchanged PATCH and last_edited_time: wait for the next minute, then write the same value.
  const p15 = pages["num:integer"]!;
  const before = (await notion("GET", `/pages/${p15}`)).last_edited_time;
  await sleep(61_000 - (Date.now() % 60_000));
  await notion("PATCH", `/pages/${p15}`, { properties: { Num: { number: 1 } } });
  const afterSame = (await notion("GET", `/pages/${p15}`)).last_edited_time;
  record("P15", "unchangedPatchMovesLastEditedTime", before !== afterSame);
  record("P15", "lastEditedTimeWholeMinute", /:00\.000Z$/.test(afterSame));
} finally {
  await trash(run);
  record("P13", "runPageTrashed", "ok");
  record("P16", "retryAfterObserved", observedRetryAfter);
  record("meta", "requests", requestCount);
}

const file = new URL("./results/latest.json", import.meta.url);
const sortedResults = Object.fromEntries(Object.entries(results).sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true })));
if (process.argv.includes("--check")) {
  const committed = JSON.parse(readFileSync(file, "utf8"));
  const stable = (o: Record<string, Obs>) =>
    JSON.stringify({ ...o, meta: undefined, P16: undefined, P17: { ...(o.P17 as Obs), noSort: undefined } }, null, 1);
  if (stable(committed) !== stable(sortedResults)) {
    console.log("probe results differ from the committed ones: Notion changed a semantic the provider relies on");
    process.exit(1);
  }
  console.log("probe results unchanged");
} else {
  writeFileSync(file, `${JSON.stringify(sortedResults, null, 2)}\n`);
  console.log(`wrote results (${requestCount} requests)`);
}
