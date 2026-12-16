import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError } from "@crud-api/core";
import { createCodec, Rel } from "@ecson/core";
import { catalogOf, type DataSourceObject } from "../src/catalog.ts";
import { decodeDate, encodeDate } from "../src/dates.ts";
import { idOfPage, parseId } from "../src/ids.ts";
import { decodeMeta, encodeMeta } from "../src/meta.ts";
import { fromRichText, toRichText } from "../src/text.ts";
import { decodePage, encodeField, encodeResource, NOTION_NATIVE_TAGS } from "../src/values.ts";
import { missingColumns, setupHint } from "../src/setup.ts";

const { test } = harness(import.meta.url);
const codec = createCodec();

/** A data source object with the properties of every Field type, plus the ID and the Metadata columns. */
const object: DataSourceObject = {
  id: "ds-1",
  title: [{ plain_text: "items" }],
  parent: { database_id: "db-1" },
  properties: {
    Name: { id: "title", type: "title", name: "Name" },
    text: { id: "p-text", type: "rich_text", name: "text" },
    n: { id: "p-n", type: "number", name: "n" },
    done: { id: "p-done", type: "checkbox", name: "done" },
    kind: { id: "p-kind", type: "select", name: "kind", select: { options: [{ name: "a" }, { name: "B" }] } },
    tags: { id: "p-tags", type: "multi_select", name: "tags", multi_select: { options: [{ name: "x" }, { name: "y" }] } },
    state: { id: "p-state", type: "status", name: "state", status: { options: [{ id: "o1", name: "Not started" }, { id: "o2", name: "Done" }], groups: [{ option_ids: ["o1"] }, { option_ids: ["o2"] }] } },
    when: { id: "p-when", type: "date", name: "when" },
    site: { id: "p-site", type: "url", name: "site" },
    mail: { id: "p-mail", type: "email", name: "mail" },
    phone: { id: "p-phone", type: "phone_number", name: "phone" },
    people: { id: "p-people", type: "people", name: "people" },
    ID: { id: "p-id", type: "unique_id", name: "ID", unique_id: { prefix: null } },
    "Created time": { id: "p-ct", type: "created_time", name: "Created time" },
    "Created by": { id: "p-cb", type: "created_by", name: "Created by" },
    "Last edited time": { id: "p-lt", type: "last_edited_time", name: "Last edited time" },
    "Last edited by": { id: "p-lb", type: "last_edited_by", name: "Last edited by" },
    "_meta.version": { id: "p-mv", type: "number", name: "_meta.version" },
    "_meta.hash": { id: "p-mh", type: "rich_text", name: "_meta.hash" },
    "_meta.events": { id: "p-me", type: "rich_text", name: "_meta.events" },
    "_meta.status": { id: "p-ms", type: "rich_text", name: "_meta.status" },
  },
};
const catalog = catalogOf("items", object);
const prop = (name: string) => catalog.byName.get(name)!;

const unsupportedField = (fn: () => unknown, field: string, pattern?: RegExp): void => {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof CrudError, String(error));
    assert.equal(error.code, "UNSUPPORTED");
    assert.equal(error.rule, "REPR_NATIVE_STORAGE");
    assert.equal(error.data?.field, field);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
};

test("catalog: roles, options, the ID column, the natives and the _meta columns (D281, D288)", () => {
  assert.deepEqual(
    catalog.properties.map((p) => [p.name, p.role]),
    [
      ["Created by", "created_by"],
      ["Created time", "created_time"],
      ["done", "field"],
      ["ID", "id"],
      ["kind", "field"],
      ["Last edited by", "last_edited_by"],
      ["Last edited time", "last_edited_time"],
      ["mail", "field"],
      ["_meta.events", "meta"],
      ["_meta.hash", "meta"],
      ["_meta.status", "meta"],
      ["_meta.version", "meta"],
      ["n", "field"],
      ["people", "unsupported"],
      ["phone", "field"],
      ["site", "field"],
      ["state", "field"],
      ["tags", "field"],
      ["text", "field"],
      ["when", "field"],
      ["Name", "field"],
    ],
  );
  assert.equal(catalog.uniqueId?.id, "p-id");
  assert.equal(catalog.native.created_time?.id, "p-ct");
  assert.deepEqual([...catalog.meta.keys()].sort(), ["events", "hash", "status", "version"]);
  assert.equal(prop("state").defaultOption, "Not started");
  assert.deepEqual(prop("kind").options, ["a", "B"]);
  // A `_meta.<member>` of the wrong type and a property named `_id` are reserved, never Fields.
  const odd = catalogOf("odd", { id: "ds-2", properties: { Name: { id: "t", type: "title" }, "_meta.version": { id: "v", type: "rich_text" }, _id: { id: "i", type: "number" } } });
  assert.deepEqual(odd.properties.map((p) => [p.name, p.role]), [["_id", "reserved"], ["Name", "field"], ["_meta.version", "reserved"]]);
  assert.equal(odd.meta.size, 0);
});

test("text: chunks of 2000 code units never split a surrogate pair; dropped characters and 100 chunks refused (D283)", () => {
  assert.deepEqual(toRichText("", ["t"]), []);
  const emoji = `a${"😀".repeat(1000)}`; // 2001 code units: the cut at 2000 lands inside a pair
  const chunks = toRichText(emoji, ["t"]);
  assert.deepEqual(chunks.map((c) => c.text.content.length), [1999, 2]);
  assert.equal(chunks.map((c) => c.text.content).join(""), emoji);
  assert.equal(fromRichText(chunks.map((c) => ({ ...c, text: { ...c.text, link: null } })), ["t"], "x"), emoji);
  for (const bad of ["a\rb", "a\u0000b", "a\u0001b", "a\u2028b", "a\ud800b"]) unsupportedField(() => toRichText(bad, ["t"]), "t");
  assert.equal(toRichText("a\tb\nc", ["t"]).length, 1);
  unsupportedField(() => toRichText("a".repeat(200_001), ["t"]), "t", /page blocks/);
  // Reads: formatted text, links and mentions fail naming the Resource.
  assert.throws(() => fromRichText([{ type: "text", text: { content: "b", link: null }, annotations: { bold: true } }], ["t"], "r1"), /the Resource r1: t: holds text formatted/);
  assert.throws(() => fromRichText([{ type: "mention", plain_text: "@x" }], ["t"], "r1"), /mention/);
  assert.throws(() => fromRichText([{ type: "text", text: { content: "b", link: { url: "https://x" } } }], ["t"], "r1"), /link/);
});

test("dates: a $plaindate and a whole-minute $date are stored; seconds, ranges and time zones are not (D282, P6)", () => {
  assert.deepEqual(encodeDate(codec.decode({ $plaindate: "2026-12-14" }), ["d"], codec), { start: "2026-12-14", end: null, time_zone: null });
  assert.deepEqual(encodeDate(new Date("2026-12-14T10:11:00.000Z"), ["d"], codec), { start: "2026-12-14T10:11:00.000Z", end: null, time_zone: null });
  unsupportedField(() => encodeDate(new Date("2026-12-14T10:11:12.345Z"), ["d"], codec), "d", /minute/);
  unsupportedField(() => encodeDate(new Date(Number.NaN), ["d"], codec), "d");
  unsupportedField(() => encodeDate("2026-12-14", ["d"], codec), "d");
  assert.deepEqual(decodeDate({ start: "2026-12-14T10:11:00.000-03:00", end: null, time_zone: null }, ["d"], codec, "r"), new Date("2026-12-14T13:11:00.000Z"));
  assert.deepEqual(codec.encode(decodeDate({ start: "2026-12-14", end: null, time_zone: null }, ["d"], codec, "r")), { $plaindate: "2026-12-14" });
  assert.throws(() => decodeDate({ start: "2026-12-14", end: "2026-12-15", time_zone: null }, ["d"], codec, "r"), /range/);
  assert.throws(() => decodeDate({ start: "2026-12-14T10:11:00", end: null, time_zone: "America/Sao_Paulo" }, ["d"], codec, "r"), /time zone/);
});

test("encodeField: every Field type takes its model type only; empties per D285; options spelled exactly (D282, P5, P7, P12)", () => {
  assert.deepEqual(encodeField("x", prop("text"), ["text"], codec), { rich_text: [{ type: "text", text: { content: "x" } }] });
  assert.deepEqual(encodeField("", prop("Name"), ["Name"], codec), { title: [] });
  unsupportedField(() => encodeField(null, prop("text"), ["text"], codec), "text", /read back as ""/);
  unsupportedField(() => encodeField(1, prop("text"), ["text"], codec), "text");
  assert.deepEqual(encodeField(1.5, prop("n"), ["n"], codec), { number: 1.5 });
  assert.deepEqual(encodeField(null, prop("n"), ["n"], codec), { number: null });
  unsupportedField(() => encodeField(-0, prop("n"), ["n"], codec), "n", /-0/);
  unsupportedField(() => encodeField(Number.NaN, prop("n"), ["n"], codec), "n");
  unsupportedField(() => encodeField(5n, prop("n"), ["n"], codec), "n");
  unsupportedField(() => encodeField("1", prop("n"), ["n"], codec), "n");
  assert.deepEqual(encodeField(true, prop("done"), ["done"], codec), { checkbox: true });
  unsupportedField(() => encodeField(null, prop("done"), ["done"], codec), "done", /read back as false/);
  assert.deepEqual(encodeField("B", prop("kind"), ["kind"], codec), { select: { name: "B" } });
  unsupportedField(() => encodeField("b", prop("kind"), ["kind"], codec), "kind", /not an option/);
  assert.deepEqual(encodeField(null, prop("kind"), ["kind"], codec), { select: null });
  assert.deepEqual(encodeField(["y", "x"], prop("tags"), ["tags"], codec), { multi_select: [{ name: "y" }, { name: "x" }] });
  unsupportedField(() => encodeField(["x", "x"], prop("tags"), ["tags"], codec), "tags", /repeat/);
  unsupportedField(() => encodeField(["z"], prop("tags"), ["tags"], codec), "tags.0");
  unsupportedField(() => encodeField(null, prop("tags"), ["tags"], codec), "tags", /read back as \[\]/);
  assert.deepEqual(encodeField("Done", prop("state"), ["state"], codec), { status: { name: "Done" } });
  unsupportedField(() => encodeField(null, prop("state"), ["state"], codec), "state", /Not started/);
  assert.deepEqual(encodeField("https://x", prop("site"), ["site"], codec), { url: "https://x" });
  unsupportedField(() => encodeField("", prop("site"), ["site"], codec), "site", /refuses/);
  unsupportedField(() => encodeField("a".repeat(201), prop("mail"), ["mail"], codec), "mail", /200/);
  assert.deepEqual(encodeField(null, prop("phone"), ["phone"], codec), { phone_number: null });
  unsupportedField(() => encodeField({ a: 1 }, prop("text"), ["text"], codec), "text");
  unsupportedField(() => encodeField([1], prop("n"), ["n"], codec), "n");
  assert.deepEqual([...NOTION_NATIVE_TAGS].sort(), ["$date", "$plaindate", "$rel"]);
});

test("encodeResource and decodePage round-trip a Resource; missing Fields clear or are refused (D285)", () => {
  const resource = { _id: "7", Name: "x", text: "", n: 2, done: false, kind: "a", tags: [], state: "Done", when: new Date("2026-01-01T00:00:00.000Z"), site: null, mail: null, phone: null };
  const properties = encodeResource(resource, catalog, codec);
  assert.deepEqual(Object.keys(properties).sort(), ["p-done", "p-kind", "p-mail", "p-n", "p-phone", "p-site", "p-state", "p-tags", "p-text", "p-when", "title"]);
  // A page as Notion would return it for those properties.
  const page = {
    id: "f0000000-0000-4000-8000-000000000001",
    created_time: "2026-12-14T16:29:00.000Z",
    last_edited_time: "2026-12-14T16:30:00.000Z",
    created_by: { id: "u1" },
    last_edited_by: { id: "u2" },
    properties: {
      Name: { id: "title", type: "title", title: [{ type: "text", text: { content: "x", link: null }, annotations: { bold: false, color: "default" } }] },
      text: { id: "p-text", type: "rich_text", rich_text: [] },
      n: { id: "p-n", type: "number", number: 2 },
      done: { id: "p-done", type: "checkbox", checkbox: false },
      kind: { id: "p-kind", type: "select", select: { name: "a" } },
      tags: { id: "p-tags", type: "multi_select", multi_select: [] },
      state: { id: "p-state", type: "status", status: { name: "Done" } },
      when: { id: "p-when", type: "date", date: { start: "2026-01-01T00:00:00.000+00:00", end: null, time_zone: null } },
      site: { id: "p-site", type: "url", url: null },
      mail: { id: "p-mail", type: "email", email: null },
      phone: { id: "p-phone", type: "phone_number", phone_number: null },
      people: { id: "p-people", type: "people", people: [] },
      ID: { id: "p-id", type: "unique_id", unique_id: { prefix: null, number: 7 } },
      "_meta.version": { id: "p-mv", type: "number", number: null },
    },
  };
  assert.deepEqual(decodePage(page, catalog, codec), resource);
  // Field without a property, read-only and reserved properties, a value in an unsupported property.
  unsupportedField(() => encodeResource({ ...resource, extra: 1 }, catalog, codec), "extra", /no property/);
  unsupportedField(() => encodeResource({ ...resource, ID: "9" }, catalog, codec), "ID", /ID column/);
  unsupportedField(() => encodeResource({ ...resource, "Created time": new Date() }, catalog, codec), "Created time", /computed/);
  unsupportedField(() => encodeResource({ ...resource, "_meta.version": 1 }, catalog, codec), '"_meta.version"', /reserved/);
  unsupportedField(() => encodeResource({ ...resource, people: [] }, catalog, codec), "people", /does not write/);
  assert.throws(() => decodePage({ ...page, properties: { ...page.properties, people: { id: "p-people", type: "people", people: [{ id: "u" }] } } }, catalog, codec), /the Resource 7: people: holds a people value/);
  // Missing: every property is cleared and reads back as the empty value of its type (D285).
  const { n: _n, text: _t, done: _d, state: _s, tags: _g, ...without } = resource;
  const cleared = encodeResource(without, catalog, codec);
  assert.deepEqual([cleared["p-n"], cleared["p-text"], cleared["p-done"], cleared["p-state"], cleared["p-tags"]], [{ number: null }, { rich_text: [] }, { checkbox: false }, { status: null }, { multi_select: [] }]);
  // D298: a title named `_id` is reserved and left empty, never a Field.
  const reservedTitle = catalogOf("r", { id: "ds", properties: { _id: { id: "t", type: "title" }, n: { id: "p-n", type: "number" } } });
  assert.deepEqual(encodeResource({ n: 1 }, reservedTitle, codec), { "p-n": { number: 1 }, t: { title: [] } });
  assert.deepEqual(decodePage({ id: "f0000000-0000-4000-8000-000000000002", properties: { _id: { id: "t", type: "title", title: [] }, n: { id: "p-n", type: "number", number: 1 } } }, reservedTitle, codec), { _id: "f0000000-0000-4000-8000-000000000002", n: 1 });
});

test("ids: the unique_id text, with and without prefix, and page IDs (D284)", () => {
  const page = { id: "F0000000-0000-4000-8000-000000000001", properties: { ID: { id: "p-id", unique_id: { prefix: null, number: 42 } } } };
  assert.equal(idOfPage(page, catalog), "42");
  assert.deepEqual(parseId("42", catalog), { number: 42 });
  assert.equal(parseId("042", catalog), undefined);
  assert.equal(parseId("x", catalog), undefined);
  const prefixed = catalogOf("p", { id: "ds", properties: { Name: { id: "t", type: "title" }, ID: { id: "i", type: "unique_id", unique_id: { prefix: "TS" } } } });
  assert.equal(idOfPage({ id: "x", properties: { ID: { id: "i", unique_id: { prefix: "TS", number: 3 } } } }, prefixed), "TS-3");
  assert.deepEqual(parseId("TS-3", prefixed), { number: 3 });
  assert.equal(parseId("3", prefixed), undefined);
  const plain = catalogOf("q", { id: "ds", properties: { Name: { id: "t", type: "title" } } });
  assert.equal(idOfPage(page, plain), "f0000000-0000-4000-8000-000000000001");
  assert.deepEqual(parseId("F0000000000040008000000000000001", plain), { pageId: "f0000000-0000-4000-8000-000000000001" });
  assert.equal(parseId("42", plain), undefined);
  assert.throws(() => idOfPage({ id: "x", properties: { ID: { id: "p-id", unique_id: { prefix: null, number: null } } } }, catalog), /no ID number yet/);
});

test("_meta: stored in _meta.* properties, created and updated from Notion's own times; missing columns named (D288, D296)", () => {
  const meta = {
    version: 3,
    hash: "abcd",
    status: "published",
    events: {
      created: { timestamp: new Date("2026-12-14T16:29:12.345Z"), author: "ana@example.com", comments: "first" },
      updated: { timestamp: new Date("2026-12-14T16:30:00.000Z"), author: "bia@example.com" },
      published: { timestamp: new Date("2026-12-14T16:30:00.000Z"), author: "bia@example.com", reason: "ok" },
    },
  };
  const payloads = encodeMeta(meta, catalog, codec);
  assert.deepEqual(payloads["p-mv"], { number: 3 });
  assert.deepEqual(payloads["p-mh"], { rich_text: [{ type: "text", text: { content: "abcd" } }] });
  const events = JSON.parse((payloads["p-me"] as { rich_text: { text: { content: string } }[] }).rich_text[0]!.text.content);
  assert.deepEqual(events, { created: { comments: "first" }, updated: {}, published: { timestamp: { $date: "2026-12-14T16:30:00.000Z" }, author: "bia@example.com", reason: "ok" } });
  const values = new Map<string, { id: string; [member: string]: unknown }>(
    Object.entries(payloads).map(([id, payload]) => [id, { id, ...(payload.rich_text === undefined ? payload : { rich_text: (payload.rich_text as { text: { content: string } }[]).map((t) => ({ type: "text", text: { ...t.text, link: null }, annotations: {} })) }) }]),
  );
  const page = { id: "x", created_time: "2026-12-14T16:29:00.000Z", last_edited_time: "2026-12-14T16:31:00.000Z", created_by: { id: "bot-1" }, last_edited_by: { id: "bot-1" }, properties: {} };
  assert.deepEqual(decodeMeta(page, catalog, values, codec, "7"), {
    version: 3,
    hash: "abcd",
    status: "published",
    events: {
      created: { timestamp: new Date("2026-12-14T16:29:00.000Z"), author: "bot-1", comments: "first" },
      updated: { timestamp: new Date("2026-12-14T16:31:00.000Z"), author: "bot-1" },
      published: { timestamp: new Date("2026-12-14T16:30:00.000Z"), author: "bia@example.com", reason: "ok" },
    },
  });
  // A page without a version has no `_meta`; a tampered events text fails naming the Resource.
  assert.equal(decodeMeta(page, catalog, new Map(), codec, "7"), undefined);
  values.set("p-me", { id: "p-me", rich_text: [{ type: "text", text: { content: "{", link: null }, annotations: {} }] });
  assert.throws(() => decodeMeta(page, catalog, values, codec, "7"), /the Resource 7: _meta\.events: holds text that is not the JSON/);
  // Members outside the shape, a null member, a wrong type.
  unsupportedField(() => encodeMeta({ ...meta, extra: 1 }, catalog, codec), "_meta.extra");
  unsupportedField(() => encodeMeta({ ...meta, hash: null }, catalog, codec), "_meta.hash");
  unsupportedField(() => encodeMeta({ ...meta, version: "3" }, catalog, codec), "_meta.version");
  // Provenance needs its columns; the message names them and the setup command.
  unsupportedField(() => encodeMeta({ ...meta, ancestor: new Rel({ collection: "items", id: "1" }) }, catalog, codec), "_meta", /"_meta.ancestor" \(rich_text\).*crud-api-notion setup db-1 --metadata --status --provenance/);
  const bare = catalogOf("bare", { id: "ds-3", properties: { Name: { id: "t", type: "title" } } });
  assert.deepEqual(missingColumns(bare, ["id", "metadata"]).map((c) => c.name), ["ID", "Created time", "Created by", "Last edited time", "Last edited by", "_meta.version", "_meta.hash", "_meta.events"]);
  assert.deepEqual(missingColumns(catalog, ["id", "metadata", "metadataStatus", "metadataProvenance"]).map((c) => c.name), ["_meta.ancestor", "_meta.origin"]);
  assert.match(setupHint(bare, ["metadata"]), /crud-api-notion setup ds-3 --metadata/);
  unsupportedField(() => encodeMeta({ version: 1, hash: "h", events: {} }, bare, codec), "_meta", /lacks the columns Metadata needs: "Created time" \(created_time\)/);
});
