// Derives packages/postgres/test/notebooks.sql, the tables the HTTP notebooks (conformance/http/*.http) write, from the
// notebooks themselves (D245): implicit creation is off for PostgreSQL (D237), so the reference Server starts on tables
// a user's DDL would have made, and the fixture is the checked-in DDL that plays that role.
//
//   node --conditions=@crud-api/source packages/postgres/test/notebooks-sql.ts           writes notebooks.sql
//   node --conditions=@crud-api/source packages/postgres/test/notebooks-sql.ts --check   exits 1 when it is stale
//
// One table per Collection a case seeds (its fixtures), named as the notebook runtime names it under the fixed prefix
// of `notebookPrefix` (`nb-<notebook>-<case number>-<Collection>`); the runner gives each notebook that prefix and its
// own httpyac process, so the case numbers restart at 1 per notebook and the names below are stable. Columns: `_id`
// (`text COLLATE "C"`, the key of implicit and system tables, D236), one column per top-level Field the case's
// fixtures, request bodies and expected states hold, typed as D230 stores the values (the rules of `testing.provision`,
// D244), and `_meta crud_meta` (D235). System Collections (`@schema`, `<slug>/@views`) are the provider's own (D241).

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const NOTEBOOKS_DIR = join(here, "..", "..", "..", "conformance", "http");
export const NOTEBOOKS_SQL = join(here, "notebooks.sql");

/** The Collection name prefix the runner gives `notebook` (`base.http`: `nb-base`), so its case tables have fixed names. */
export const notebookPrefix = (notebook: string): string => `nb-${notebook.replace(/\.http$/, "")}`;

/** The notebook runtime's marker Field for fixtures with a `_meta.version` above 1 (crud-conformance.cjs, `seed`). */
const SEED_FIELD = "crudConformanceSeed";

/** D230: the column type of an ECSON tag stored natively; a tag without one (`$regexp`...) is held by `jsonb` only. */
const TAG_TYPES: Readonly<Record<string, string>> = {
  $date: "timestamptz(3)",
  $bigint: "int8",
  $bytes: "bytea",
  $numberDecimal: "numeric",
  $plaindate: "date",
  $plaindatetime: "timestamp",
  $plaintime: "time",
};

interface Case {
  readonly id: string;
  readonly title: string;
  readonly fixtures: Record<string, unknown[]>;
  readonly writes: { collection: string; contentType: string; body: unknown }[];
  readonly states: Record<string, unknown>[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The ECSON tag of a value in its JSON form (`{ "$date": ... }`), if it is one. */
function tagOf(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  return keys.length === 1 && /^\$[a-z]/i.test(keys[0] as string) ? keys[0] : undefined;
}

/** A matcher or a description of the notebook runtime (`{ "type": "match", ... }`): no stored value to type. */
const isMatcher = (value: unknown): boolean => isRecord(value) && value.type === "match";

/** The cases of a notebook, in order: the pre-request region of each case and the requests it makes. */
function casesOf(text: string): Case[] {
  const cases: Case[] = [];
  let current: Case | undefined;
  for (const region of text.split(/^###$/m).slice(1)) {
    const begin = /crud\.begin\(\{[^}]*\}, (\{[\s\S]*?\})\);\n\}\}/.exec(region);
    if (begin !== null) {
      const spec = JSON.parse(begin[1] as string) as { id: string; fixtures?: Record<string, unknown[]> };
      const title = /^# Case: (.*(?:\n# (?!Rules:).*)*)/m.exec(region)?.[1]?.replace(/\n# /g, " ") ?? "";
      current = { id: spec.id, title, fixtures: spec.fixtures ?? {}, writes: [], states: [] };
      cases.push(current);
    }
    const request = /^(GET|POST|PUT|PATCH|DELETE|HEAD|QUERY|OPTIONS) (\S+)[^\n]*\n([\s\S]*?)\{\{\n {2}await crud\.verify\(\{[^}]*\}, (\{[\s\S]*?\})\);\n\}\}/m.exec(region);
    if (request === null || current === undefined) continue;
    const [, method, url, rest, expect] = request as unknown as [string, string, string, string, string];
    const cut = rest.indexOf("\n\n");
    const headers = cut < 0 ? rest : rest.slice(0, cut);
    const body = cut < 0 ? "" : rest.slice(cut).trim();
    const collection = /\{\{c\.([A-Za-z0-9_-]+)\}\}/.exec(url)?.[1];
    if (collection !== undefined && body !== "" && ["POST", "PUT", "PATCH"].includes(method)) {
      const contentType = (/^content-type: *([^;\n]+)/im.exec(headers)?.[1] ?? "").trim().toLowerCase();
      try {
        current.writes.push({ collection, contentType, body: JSON.parse(body) });
      } catch {
        // not JSON (text/plain bodies of negotiation cases): no Field to type
      }
    }
    const state = (JSON.parse(expect) as { state?: Record<string, unknown> }).state;
    if (state !== undefined) current.states.push(state);
  }
  return cases;
}

/** The column type of one value (D230, as `testing.provision`), or `undefined` for `null` and matchers. */
function typeOf(value: unknown): string | undefined {
  if (value === null || isMatcher(value)) return undefined;
  switch (typeof value) {
    case "string":
      return "text";
    case "number":
      return "float8";
    case "boolean":
      return "boolean";
  }
  const tag = tagOf(value);
  if (tag !== undefined) return TAG_TYPES[tag] ?? "jsonb";
  if (Array.isArray(value)) {
    const types = new Set(value.filter((e) => e !== null).map(typeOf));
    const [only] = types;
    if (types.size === 1 && only !== undefined && only !== "jsonb" && !only.endsWith("[]")) return `${only}[]`;
  }
  return "jsonb";
}

/** The type of a column from its values' types: one type, else `jsonb` (which holds any plain JSON form, D233). */
function columnType(types: ReadonlySet<string>): string {
  if (types.size === 0) return "jsonb"; // only null: any column holds NULL
  if (types.size === 1) return [...types][0] as string;
  return "jsonb";
}

/** The tables of a case: Collection name to its columns (in order of appearance) and the types each column's values need. */
function tablesOf(c: Case): Map<string, Map<string, Set<string>>> {
  const tables = new Map<string, Map<string, Set<string>>>();
  const isData = (name: string): boolean => !name.includes("@");
  for (const name of Object.keys(c.fixtures)) if (isData(name)) tables.set(name, new Map());
  const add = (name: string, resource: unknown): void => {
    const columns = tables.get(name);
    if (columns === undefined || !isRecord(resource)) return;
    for (const [field, value] of Object.entries(resource)) {
      if (field === "_id" || field === "_meta") continue;
      if (!columns.has(field)) columns.set(field, new Set());
      const type = typeOf(value);
      if (type !== undefined) columns.get(field)?.add(type);
    }
  };
  for (const [name, list] of Object.entries(c.fixtures)) {
    for (const resource of list) {
      add(name, resource);
      if (isRecord(resource) && isRecord(resource._meta) && typeof resource._meta.version === "number" && resource._meta.version > 1) add(name, { [SEED_FIELD]: 1 });
    }
  }
  for (const { collection, contentType, body } of c.writes) {
    if (contentType === "application/json-patch+json") {
      for (const op of Array.isArray(body) ? body : []) {
        const field = isRecord(op) && typeof op.path === "string" ? /^\/([^/]+)/.exec(op.path)?.[1] : undefined;
        if (field !== undefined && ["add", "replace"].includes(String(op.op))) add(collection, { [field.replace(/~1/g, "/").replace(/~0/g, "~")]: op.path === `/${field}` ? op.value : {} });
      }
    } else if (contentType.endsWith("json")) {
      for (const resource of Array.isArray(body) ? body : [body]) add(collection, resource);
    }
  }
  for (const state of c.states) for (const [name, list] of Object.entries(state)) if (Array.isArray(list)) for (const resource of list) add(name, resource);
  return tables;
}

const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** The text of notebooks.sql for the notebooks of `dir`. */
export function notebooksSql(dir = NOTEBOOKS_DIR): string {
  const lines = [
    "-- Tables of the HTTP notebooks (conformance/http/*.http) for the reference Server on @crud-api/postgres (D245).",
    "-- Generated by packages/postgres/test/notebooks-sql.ts from the notebooks. Do not edit: run",
    "-- `node --conditions=@crud-api/source packages/postgres/test/notebooks-sql.ts`.",
    "--",
    "-- notebooks-provider.ts runs it in a fresh schema (search_path set to it) after createPostgresProvider created the",
    "-- crud_meta types there (D235). One table per Collection a case seeds, named as the notebook runtime names it under",
    "-- the runner's prefix nb-<notebook> (nb-<notebook>-<case number>-<Collection>); columns: _id, one per top-level",
    "-- Field of the case's fixtures, request bodies and expected states, typed as D230 stores the values (number:",
    "-- float8, string: text, $date: timestamptz(3), $bigint: int8, one-type arrays: T[], objects, references, mixed",
    "-- values and tags without a column type: jsonb), and _meta. System Collections are the provider's own (D241).",
  ];
  for (const notebook of readdirSync(dir).filter((f) => f.endsWith(".http")).sort()) {
    const cases = casesOf(readFileSync(join(dir, notebook), "utf8"));
    lines.push("", `-- ${notebook} (${cases.length} cases) ${"-".repeat(Math.max(0, 100 - notebook.length))}`);
    for (const [i, c] of cases.entries()) {
      const tables = tablesOf(c);
      if (tables.size === 0) continue;
      lines.push("", `-- ${c.id}: ${c.title}`);
      for (const [name, columns] of tables) {
        const defs = ['"_id" text COLLATE "C" PRIMARY KEY', ...[...columns].map(([field, types]) => `${quote(field)} ${columnType(types)}`), '"_meta" crud_meta'];
        lines.push(`CREATE TABLE ${quote(`${notebookPrefix(notebook)}-${i + 1}-${name}`)} (${defs.join(", ")});`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

const isEntry = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  const text = notebooksSql();
  if (process.argv.includes("--check")) {
    const fresh = readFileSync(NOTEBOOKS_SQL, "utf8") === text;
    if (!fresh) console.error("notebooks.sql is stale: run `node --conditions=@crud-api/source packages/postgres/test/notebooks-sql.ts`");
    process.exit(fresh ? 0 : 1);
  }
  writeFileSync(NOTEBOOKS_SQL, text);
}
