// D243 Native SQL Views (VIEW_QUERY, VIEW_TEMPLATE_ENCODING, VIEW_AGGREGATED): the View-only format `application/sql`
// (RFC 6922), one PostgreSQL SELECT written as a text template. `prepare` renders each value segment as a bound
// parameter (`$k`, never text), parses the result with PostgreSQL's own grammar (`libpg-query`, PostgreSQL 18), walks
// the whole tree against closed allow-lists (node types, functions, operators, cast types), qualifies relation names
// with the provider's schema and pins the clock values (`now()`, `current_timestamp`, ...) to one bound instant, then
// parses and checks the spliced text again. `execute` runs the View in a `REPEATABLE READ READ ONLY` transaction on the
// views pool, under `statement_timeout`: PostgreSQL first describes it (`LIMIT 0`), then the Client's filter, sort,
// count and page apply around it as around a table (`find.ts`), against the columns the View returns.
//
// Access control is PostgreSQL's (author ruling Q3 (b)): a View may read any relation the views pool's role may read
// (joins included), through that role's GRANTs and row-level security policies; one role per connection, not per API
// user, while the Server's `authorize` still checks the View's Collection per user. The Server's own system tables
// (`@schema`, `<slug>/@views`, ...) and PostgreSQL's catalogs are refused statically.

import { CrudError, tagOf, type ExecCtx, type PrimitiveResult, type Projection, type ProviderCapabilities, type RenderedQuery, type SortPath } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import type { ClientBase, Pool } from "pg";
import type { Column } from "./catalog.ts";
import type { ReadForm } from "./decode.ts";
import { sqlState } from "./errors.ts";
import { translateFilter } from "./filter.ts";
import { executeFind, pageOf, type FindPlan, type FindRequest } from "./find.ts";
import type { MetaTypes } from "./meta.ts";
import { crossingExpression, deepPaths, keyMode, nativeOrderItems } from "./sort.ts";
import { boundedStatement, inTransaction, Params, quoteIdentifier, RAW_TYPES, type Statement } from "./sql.ts";
import { columnKind, isSupported, metaKind, parseDbType, sqlTypeOf, type ColumnKind } from "./types.ts";
import { arrayLiteral, encodeValue } from "./values.ts";

/** The media type of the format (RFC 6922): one PostgreSQL SELECT, a View format only (D203). */
export const SQL_VIEW_FORMAT = "application/sql";

/** D243: default `statement_timeout` of a View's statements, in milliseconds (option `views.timeoutMs`). */
export const DEFAULT_VIEW_TIMEOUT_MS = 5_000;

/**
 * D243: the `pg_catalog` functions a View may call by default (option `views.functions` adds names): aggregates,
 * window functions, and string, math, date, `jsonb` and array functions that are immutable or stable, so every read of
 * one `find` sees the same items. `now()` and `transaction_timestamp()` are pinned instead (`PINNED_FUNCTIONS`).
 * Some are what the grammar writes for SQL syntax: `similar_to_escape` (SIMILAR TO), `timezone` (AT TIME ZONE),
 * `btrim` (TRIM), `extract`, `substring`, `position`; `age` takes two arguments only (`checkFunction`).
 */
export const VIEW_FUNCTIONS: ReadonlySet<string> = Object.freeze(
  new Set([
    // aggregates
    "count", "sum", "avg", "min", "max", "bool_and", "bool_or", "every", "array_agg", "string_agg", "json_agg",
    "jsonb_agg", "json_object_agg", "jsonb_object_agg", "stddev", "stddev_pop", "stddev_samp", "variance", "var_pop",
    "var_samp", "percentile_cont", "percentile_disc", "mode",
    // window functions
    "row_number", "rank", "dense_rank", "percent_rank", "cume_dist", "ntile", "lag", "lead", "first_value",
    "last_value", "nth_value",
    // strings
    "lower", "upper", "length", "char_length", "character_length", "octet_length", "substring", "substr", "btrim",
    "ltrim", "rtrim", "concat", "concat_ws", "replace", "split_part", "position", "strpos", "left", "right", "lpad",
    "rpad", "initcap", "reverse", "repeat", "starts_with", "translate", "similar_to_escape",
    // math
    "abs", "round", "floor", "ceil", "ceiling", "trunc", "mod", "power", "sqrt", "cbrt", "exp", "ln", "log", "log10",
    "sign", "div",
    // dates
    "date_trunc", "extract", "date_part", "date_bin", "make_date", "make_time", "make_timestamp", "make_timestamptz",
    "make_interval", "to_char", "to_date", "age", "timezone", "justify_days", "justify_hours",
    // jsonb
    "jsonb_extract_path", "jsonb_extract_path_text", "jsonb_array_length", "jsonb_typeof", "jsonb_build_object",
    "jsonb_build_array", "jsonb_array_elements", "jsonb_array_elements_text", "jsonb_each", "jsonb_each_text",
    "jsonb_object_keys", "jsonb_strip_nulls", "to_jsonb", "json_build_object", "json_build_array", "to_json",
    // arrays and sets
    "array_length", "cardinality", "unnest", "array_position", "array_to_string", "string_to_array", "array_append",
    "array_remove", "array_cat", "generate_series",
  ]),
);

/**
 * Functions refused whatever `views.functions` says (a `RangeError` when it lists one), with the reason and whether
 * they may change data or the state of the server (VIEW_QUERY_READ_ONLY, refused when the View is written): a View is
 * read-only and gives the same items to every read of one `find` (D209's reasoning for MongoDB).
 */
const REFUSED_FUNCTIONS: readonly (readonly [RegExp, string, boolean])[] = [
  [/^(random|random_normal|setseed|gen_random_uuid|uuidv4|uuidv7)$/, "gives random values, which differ between the reads of one list", false],
  [/^(clock_timestamp|statement_timestamp|timeofday)$/, "reads the clock at each call, so the reads of one list differ", false],
  [/^set_config$/, "changes the settings of the session", true],
  [/^current_setting$/, "reads the settings of the session", false],
  [/^pg_sleep/, "waits", false],
  [/^pg_(try_)?advisory/, "takes locks", true],
  [/^lo_/, "reads or writes large objects", true],
  [/^(pg_read_|pg_ls_|pg_stat_file)/, "reads files of the server", false],
  [/^dblink/, "connects to other servers", true],
  [/^(nextval|setval)$/, "changes sequences", true],
  [/^(currval|lastval)$/, "reads the state of sequences in the session", false],
  [/^(txid_|pg_current_xact|pg_xact|pg_snapshot)/, "reads the state of transactions", false],
  [/^pg_notify$/, "sends notifications", true],
  [/^pg_(cancel|terminate)_backend$/, "acts on other sessions", true],
];

/** Why `name` is refused whatever the allow-list says, if it is, and whether it may change data. */
function refusalOf(name: string): { readonly reason: string; readonly writes: boolean } | undefined {
  const found = REFUSED_FUNCTIONS.find(([pattern]) => pattern.test(name));
  return found === undefined ? undefined : { reason: found[1], writes: found[2] };
}

/** Why `name` is refused whatever the allow-list says, if it is. */
function refusal(name: string): string | undefined {
  return refusalOf(name)?.reason;
}

/** Functions pinned to the one instant of a `find` (D211 as D243 adapts it): one bound `timestamptz`. */
const PINNED_FUNCTIONS: ReadonlySet<string> = new Set(["now", "transaction_timestamp"]);

/**
 * D243: the allow-list of a provider, `VIEW_FUNCTIONS` and `extra` (option `views.functions`). `RangeError` for a name
 * that is not a plain lowercase identifier or that `REFUSED_FUNCTIONS` refuses.
 */
export function viewFunctions(extra: readonly string[] = []): ReadonlySet<string> {
  const names = new Set(VIEW_FUNCTIONS);
  for (const name of extra) {
    if (typeof name !== "string" || !/^[a-z_][a-z0-9_]*$/.test(name)) throw new RangeError(`views.functions: ${JSON.stringify(name)} is not a lowercase function name`);
    const reason = refusal(name);
    if (reason !== undefined || PINNED_FUNCTIONS.has(name)) throw new RangeError(`views.functions: ${name} cannot be allowed in a View${reason === undefined ? " (pinned to one instant per list)" : `: it ${reason}`}`);
    names.add(name);
  }
  return Object.freeze(names);
}

/** Operators of `A_Expr` a View may use: comparison, arithmetic, string, pattern, bit, array and `jsonb` operators. */
const OPERATORS: ReadonlySet<string> = new Set([
  "=", "<>", "<", ">", "<=", ">=",
  "+", "-", "*", "/", "%", "^", "|/", "||/", "@",
  "&", "|", "#", "~", "<<", ">>",
  "||", "~~", "!~~", "~~*", "!~~*", "!~", "~*", "!~*",
  "->", "->>", "#>", "#>>", "@>", "<@", "?", "?|", "?&", "&&", "@?", "@@", "#-",
]);

/** `A_Expr` kinds whose name is a keyword, not an operator. */
const KEYWORD_KINDS: ReadonlySet<string> = new Set(["AEXPR_BETWEEN", "AEXPR_NOT_BETWEEN", "AEXPR_BETWEEN_SYM", "AEXPR_NOT_BETWEEN_SYM"]);

/** Cast target types (`pg_catalog` names): the types of D230, and a few PostgreSQL computes with. */
const CAST_TYPES: ReadonlySet<string> = new Set([
  "bool", "int2", "int4", "int8", "float4", "float8", "numeric", "text", "varchar", "bpchar",
  "date", "time", "timetz", "timestamp", "timestamptz", "interval", "jsonb", "json", "bytea", "uuid",
]);

/**
 * The parse tree's node types a View may hold; anything else is refused (UNSUPPORTED, rule VIEW_QUERY, or rule
 * VIEW_QUERY_READ_ONLY for a statement other than SELECT, `INTO` and a locking clause, D260).
 */
const NODE_TYPES: ReadonlySet<string> = new Set([
  "SelectStmt", "ResTarget", "ColumnRef", "A_Star", "A_Const", "String", "Integer", "Float", "Boolean", "BitString", "List",
  "RangeVar", "Alias", "RangeSubselect", "RangeFunction", "JoinExpr", "FuncCall", "A_Expr", "BoolExpr", "TypeCast", "TypeName",
  "NullTest", "BooleanTest", "CaseExpr", "CaseWhen", "CoalesceExpr", "MinMaxExpr", "SubLink", "RowExpr", "A_ArrayExpr",
  "A_Indices", "A_Indirection", "CollateClause", "SortBy", "WindowDef", "CommonTableExpr", "WithClause", "ParamRef",
  "SQLValueFunction", "GroupingSet", "GroupingFunc", "CTESearchClause", "CTECycleClause",
]);

/** Refusals of node types with their own reason. */
const NODE_REASONS: Readonly<Record<string, string>> = {
  RangeTableSample: "TABLESAMPLE samples rows at random, which differ between the reads of one list",
  IntoClause: "SELECT INTO creates a table",
  LockingClause: "FOR UPDATE and FOR SHARE lock rows",
};

/**
 * `SQLValueFunction`s pinned to the instant of the `find` (D211 as D243 adapts it), as the cast after the bound
 * `timestamptz` that keeps their type; the session's time zone is UTC (`SESSION_SETTINGS`).
 */
const PINNED_VALUES: Readonly<Record<string, string>> = {
  SVFOP_CURRENT_DATE: "::date",
  SVFOP_CURRENT_TIME: "::timetz",
  SVFOP_CURRENT_TIME_N: "::timetz",
  SVFOP_CURRENT_TIMESTAMP: "",
  SVFOP_CURRENT_TIMESTAMP_N: "::timestamptz",
  SVFOP_LOCALTIME: "::time",
  SVFOP_LOCALTIME_N: "::time",
  SVFOP_LOCALTIMESTAMP: "::timestamp",
  SVFOP_LOCALTIMESTAMP_N: "::timestamp",
};

const invalid = (message: string): CrudError => new CrudError("INVALID_INPUT", `invalid SQL View: ${message}`, { rule: "VIEW_QUERY" });
const notReadOnly = (message: string): CrudError => new CrudError("UNSUPPORTED", `${message}: a View only reads`, { rule: "VIEW_QUERY_READ_ONLY" });
const unsupported = (message: string): CrudError => new CrudError("UNSUPPORTED", message, { rule: "VIEW_QUERY" });
const encodingError = (message: string): CrudError => new CrudError("INVALID_INPUT", message, { rule: "VIEW_TEMPLATE_ENCODING" });

// ---------------------------------------------------------------------------------------------------------------
// The parser

/** A token of `scanSync`: byte offsets in the UTF-8 text. */
interface Token {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** What the provider uses of `libpg-query`, loaded once by `loadSqlParser`. */
export interface SqlParser {
  /** The parse tree as JSON (protobuf names), locations in UTF-8 bytes; throws on a syntax error. */
  parse(text: string): unknown;
  scan(text: string): { readonly tokens: readonly Token[] };
}

let loading: Promise<SqlParser> | undefined;

/**
 * D228, D243: `libpg-query` (PostgreSQL 18's parser compiled to WebAssembly), loaded once per process by the
 * asynchronous `createPostgresProvider`, so that `prepare`, synchronous, can parse.
 */
export function loadSqlParser(): Promise<SqlParser> {
  loading ??= (async () => {
    const module = await import("libpg-query");
    await module.loadModule();
    return Object.freeze({ parse: (text: string) => module.parseSync(text) as unknown, scan: (text: string) => module.scanSync(text) });
  })().catch((error: unknown) => {
    loading = undefined; // a later creation tries again
    throw error;
  });
  return loading;
}

// ---------------------------------------------------------------------------------------------------------------
// Rendering: value segments as bound parameters

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytesOf = (text: string): number => encoder.encode(text).length;

/** The `dbType` (D242) a scalar host value binds as, by its model type. */
function scalarType(value: unknown, codec: Codec): string | undefined {
  switch (typeof value) {
    case "string":
      return "text";
    case "number":
      return "float8";
    case "bigint":
      return "int8";
    case "boolean":
      return "bool";
    case "object": {
      const tag = value === null ? undefined : tagOf(value, codec);
      const types: Record<string, string> = { $numberDecimal: "numeric", $bytes: "bytea", $date: "timestamptz", $plaindate: "date", $plaindatetime: "timestamp", $plaintime: "time" };
      return tag === undefined ? undefined : types[tag];
    }
    default:
      return undefined;
  }
}

/** The kind a bound value takes, by its model type; arrays of one type as `T[]`. */
function kindOf(dbType: string): ColumnKind {
  return parseDbType(dbType) as ColumnKind;
}

/**
 * VIEW_TEMPLATE_ENCODING: a value of the View's parameters as the text of a bound parameter and its cast, by model
 * type: `text`, `float8`, `int8`, `numeric`, `bool`, `timestamptz`, `date`, `timestamp`, `time`, `bytea`, and
 * one-dimensional arrays of one of them (`T[]`, `null` elements kept). Decision: `null`, and an array without a
 * non-null element, bind without a cast, so PostgreSQL infers the type from where they stand. An object, a list of
 * lists, a list mixing types and a value PostgreSQL cannot hold exactly (`encodeValue`) have no encoding:
 * INVALID_INPUT.
 */
export function bindValue(value: unknown, codec: Codec): { readonly text: string | null; readonly cast: string | null } {
  const encode = (input: unknown, kind: ColumnKind): string | null => {
    try {
      return encodeValue(input, kind, [], codec).text;
    } catch (error) {
      if (error instanceof CrudError) throw encodingError(`the value cannot be bound in a SQL View: ${error.message}`);
      throw error;
    }
  };
  if (value === null || value === undefined) return { text: null, cast: null };
  if (Array.isArray(value)) {
    let type: string | undefined;
    for (const element of value as unknown[]) {
      if (element === null) continue;
      const elementType = Array.isArray(element) ? undefined : scalarType(element, codec);
      if (elementType === undefined) throw encodingError("a list bound in a SQL View holds scalars of one type and nulls only");
      if (type !== undefined && type !== elementType) throw encodingError(`a list bound in a SQL View holds values of one type, not ${type} and ${elementType}`);
      type = elementType;
    }
    if (type === undefined) return { text: arrayLiteral(Array.from(value as unknown[], () => null)), cast: null };
    return { text: encode(value, kindOf(`${type}[]`)), cast: `${type}[]` };
  }
  const type = scalarType(value, codec);
  if (type === undefined) throw encodingError(`${typeof value === "object" ? "an object" : `a ${typeof value}`} cannot be bound in a SQL View: it has no SQL value`);
  return { text: encode(value, kindOf(type)), cast: type };
}

/** A value segment's placeholder: its parameter number and the byte offset of its `$`. */
interface Place {
  readonly number: number;
  readonly at: number;
}

interface Rendered {
  readonly text: string;
  readonly places: readonly Place[];
  readonly values: readonly (string | null)[];
}

/** The text with `($k::cast)` for the k-th value segment (`($k)` without a cast). */
function render(segments: readonly (string | { readonly value: unknown })[], codec: Codec): Rendered {
  let text = "";
  let bytes = 0;
  const places: Place[] = [];
  const values: (string | null)[] = [];
  for (const segment of segments) {
    if (typeof segment === "string") {
      text += segment;
      bytes += bytesOf(segment);
      continue;
    }
    const bound = bindValue(segment.value, codec);
    values.push(bound.text);
    const number = values.length;
    places.push({ number, at: bytes + 1 });
    const placeholder = `($${number}${bound.cast === null ? "" : `::${bound.cast}`})`;
    text += placeholder;
    bytes += placeholder.length; // ASCII
  }
  return { text, places, values };
}

// ---------------------------------------------------------------------------------------------------------------
// The walk

/** A replacement of the bytes `[start, end)` by `text`. */
interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface Walk {
  readonly schema: string;
  readonly functions: ReadonlySet<string>;
  /** The parameter number of the pinned instant (`now()`, ...). */
  readonly nowParam: number;
  readonly scan: () => readonly Token[];
  readonly edits: Edit[];
  readonly params: { readonly number: number; readonly at: number }[];
}

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);

/** The names of a list of `String` nodes (`funcname`, `names`). */
function names(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    const sval = isNode(item) && isNode(item.String) ? item.String.sval : undefined;
    if (typeof sval !== "string") throw invalid("a name of the parse tree is not a string");
    return sval;
  });
}

/** A name without the `pg_catalog` qualifier, or `undefined` when qualified with another schema. */
function catalogName(parts: readonly string[]): string | undefined {
  if (parts.length === 1) return parts[0];
  if (parts.length === 2 && parts[0] === "pg_catalog") return parts[1];
  return undefined;
}

/** The byte span of the call or keyword starting at `start` (`now()`, `pg_catalog.now ( )`, `current_time(3)`). */
function spanAt(walk: Walk, start: number, parenthesized: boolean): Edit["end"] {
  const tokens = walk.scan();
  let i = tokens.findIndex((token) => token.start === start);
  if (i < 0) throw invalid("the text of a clock function could not be located");
  if (!parenthesized) return (tokens[i] as Token).end;
  while (i < tokens.length && (tokens[i] as Token).text !== "(") i++;
  let depth = 0;
  for (; i < tokens.length; i++) {
    const text = (tokens[i] as Token).text;
    if (text === "(") depth++;
    else if (text === ")" && --depth === 0) return (tokens[i] as Token).end;
  }
  throw invalid("the text of a clock function could not be located");
}

function location(node: Node): number {
  return typeof node.location === "number" ? node.location : 0;
}

/** Walks any value of the tree: nodes (`{ Type: body }`), plain structs and lists. */
function walkValue(value: unknown, walk: Walk, ctes: ReadonlySet<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) walkValue(item, walk, ctes);
    return;
  }
  if (!isNode(value)) return;
  for (const [key, member] of Object.entries(value)) {
    if (/^[A-Z]/.test(key)) walkNode(key, member, walk, ctes);
    else walkField(key, member, walk, ctes);
  }
}

/** A field of a struct: the unwrapped ones that need a check (`typeName`, `intoClause`, `lockingClause`). */
function walkField(key: string, member: unknown, walk: Walk, ctes: ReadonlySet<string>): void {
  if (key === "intoClause" && member !== undefined) throw notReadOnly(NODE_REASONS.IntoClause as string);
  if (key === "lockingClause" && Array.isArray(member) && member.length > 0) throw notReadOnly(NODE_REASONS.LockingClause as string);
  if (key === "typeName" && isNode(member)) checkType(member);
  walkValue(member, walk, ctes);
}

function walkNode(type: string, body: unknown, walk: Walk, ctes: ReadonlySet<string>): void {
  if (!NODE_TYPES.has(type)) {
    // D260: what may change data is VIEW_QUERY_READ_ONLY, as when the View is written.
    if (type.endsWith("Stmt")) throw notReadOnly(`a statement other than SELECT (${type})`);
    if (type === "IntoClause" || type === "LockingClause") throw notReadOnly(NODE_REASONS[type] as string);
    throw unsupported(`${NODE_REASONS[type] ?? `the SQL construct ${type}`}: not allowed in a View`);
  }
  if (!isNode(body)) return;
  switch (type) {
    case "SelectStmt":
      return walkSelect(body, walk, ctes);
    case "RangeVar":
      checkRelation(body, walk, ctes);
      break;
    case "FuncCall":
      if (checkFunction(body, walk)) return; // pinned: replaced as a whole
      break;
    case "A_Expr":
      checkOperator(body);
      break;
    case "TypeName":
      checkType(body);
      break;
    case "ParamRef":
      walk.params.push({ number: typeof body.number === "number" ? body.number : 0, at: location(body) });
      break;
    case "SQLValueFunction":
      checkValueFunction(body, walk);
      break;
    case "WithClause":
    case "CommonTableExpr":
      // Only inside a SelectStmt (`walkSelect`), where their scope is known.
      throw invalid("a WITH clause outside a SELECT");
  }
  walkValue(body, walk, ctes);
}

/**
 * A SELECT: no `INTO`, no locking clause; its `WITH` queries are SELECTs (a writing CTE is refused), each seeing the
 * CTEs before it (all of them when `RECURSIVE`), and the rest of the statement sees them all. Set operations
 * (`larg`, `rarg`) and `VALUES` are SELECTs too.
 */
function walkSelect(body: Node, walk: Walk, outer: ReadonlySet<string>): void {
  let ctes = outer;
  const withClause = body.withClause;
  if (isNode(withClause)) {
    const list = Array.isArray(withClause.ctes) ? withClause.ctes : [];
    const defs = list.map((item) => (isNode(item) && isNode(item.CommonTableExpr) ? item.CommonTableExpr : undefined));
    if (defs.some((def) => def === undefined)) throw invalid("a WITH clause holds something other than queries");
    const cteNames = (defs as Node[]).map((def) => String(def.ctename));
    (defs as Node[]).forEach((def, i) => {
      const query = def.ctequery;
      const statement = isNode(query) ? Object.keys(query)[0] : undefined;
      if (statement !== "SelectStmt") throw notReadOnly(`a WITH query of a View is a SELECT, not ${statement ?? "this query"}, which writes`);
      const scope = new Set([...outer, ...(withClause.recursive === true ? cteNames : cteNames.slice(0, i))]);
      walkSelect((query as Node).SelectStmt as Node, walk, scope);
      const { ctequery: _query, ...rest } = def;
      walkValue(rest, walk, scope);
    });
    ctes = new Set([...outer, ...cteNames]);
  }
  for (const [key, member] of Object.entries(body)) {
    if (key === "withClause") continue;
    if ((key === "larg" || key === "rarg") && isNode(member)) walkSelect(member, walk, ctes);
    else walkField(key, member, walk, ctes);
  }
}

/** Schemas whose relations a View never reads: PostgreSQL's catalogs (`pg_*`) and `information_schema`. */
const isCatalogSchema = (schema: string): boolean => schema.startsWith("pg_") || schema === "information_schema";

/**
 * A relation: never a system table of the Server (a name starting with `@` or holding `/@`, in any schema), a
 * catalog relation or one of another database; an unqualified name that is not a CTE in scope is qualified with the
 * provider's schema (spliced in front of it), so PostgreSQL never resolves it through `pg_catalog`.
 */
function checkRelation(body: Node, walk: Walk, ctes: ReadonlySet<string>): void {
  const relname = String(body.relname ?? "");
  const schema = typeof body.schemaname === "string" ? body.schemaname : undefined;
  if (typeof body.catalogname === "string") throw unsupported(`the relation ${body.catalogname}.${schema}.${relname} names a database, which a View cannot read from`);
  if (relname.startsWith("@") || relname.includes("/@")) throw unsupported(`the system table ${JSON.stringify(relname)} cannot be read by a View`);
  if (schema !== undefined) {
    if (isCatalogSchema(schema)) throw unsupported(`the relations of the schema ${schema} cannot be read by a View`);
    return;
  }
  if (ctes.has(relname)) return;
  walk.edits.push({ start: location(body), end: location(body), text: `${quoteIdentifier(walk.schema)}.` });
}

/** A function call: in the allow-list, unqualified or `pg_catalog.`; `now()` is pinned (true: replaced as a whole). */
function checkFunction(body: Node, walk: Walk): boolean {
  const parts = names(body.funcname);
  const name = catalogName(parts);
  if (name === undefined) throw notReadOnly(`the function ${parts.join(".")} is not a built-in function of pg_catalog and may change data`);
  const args = Array.isArray(body.args) ? body.args : [];
  if (PINNED_FUNCTIONS.has(name)) {
    if (args.length > 0 || body.over !== undefined || body.agg_star === true) throw invalid(`${name}() takes no arguments`);
    walk.edits.push({ start: location(body), end: spanAt(walk, location(body), true), text: `($${walk.nowParam}::timestamptz)` });
    return true;
  }
  const refused = refusalOf(name);
  if (refused?.writes === true) throw notReadOnly(`the function ${name} ${refused.reason}`);
  if (refused !== undefined) throw unsupported(`the function ${name} ${refused.reason} and is not allowed in a View`);
  if (!walk.functions.has(name)) throw notReadOnly(`the function ${name} is not in the allow-list of View functions, so it is not known to be read-only (option views.functions adds names)`);
  if (name === "age" && args.length !== 2) throw unsupported("age() with one argument reads the current date: write age(a, b), with current_date if needed");
  return false;
}

function checkOperator(body: Node): void {
  const kind = String(body.kind ?? "");
  if (KEYWORD_KINDS.has(kind)) return;
  const parts = names(body.name);
  const name = catalogName(parts);
  if (parts.length > 1 && parts[0] !== "pg_catalog") throw notReadOnly(`the operator ${parts.join(".")} is not a built-in one and may change data`);
  if (name === undefined || !OPERATORS.has(name)) throw unsupported(`the operator ${parts.join(".")} is not allowed in a View`);
}

function checkType(body: Node): void {
  const parts = names(body.names);
  const name = catalogName(parts);
  if (parts.length > 1 && parts[0] !== "pg_catalog") throw notReadOnly(`the type ${parts.join(".")} is not a built-in one: a cast to it may run code that changes data`);
  if (body.pct_type === true || body.setof === true || name === undefined || !CAST_TYPES.has(name)) {
    throw unsupported(`the type ${parts.join(".")} is not allowed in a View (casts to the types of pg_catalog it stores and computes with only)`);
  }
}

/** `current_date`, `current_timestamp`, `localtimestamp`, ...: pinned to the instant of the `find`, type kept. */
function checkValueFunction(body: Node, walk: Walk): void {
  const op = String(body.op ?? "");
  if (!Object.hasOwn(PINNED_VALUES, op)) return; // current_user, current_schema, ...: stable within a session
  const precision = op.endsWith("_N") && typeof body.typmod === "number" ? `(${body.typmod})` : "";
  const cast = `${PINNED_VALUES[op] as string}${precision}`;
  walk.edits.push({ start: location(body), end: spanAt(walk, location(body), precision !== ""), text: `($${walk.nowParam}::timestamptz${cast})` });
}

// ---------------------------------------------------------------------------------------------------------------
// prepare

/** A View prepared (D243): its SQL, checked and spliced, and the texts of its bound parameters. Pure and frozen. */
export interface PreparedView {
  /** One SELECT, relations qualified, clock values pinned to `$<nowParam>`. */
  readonly sql: string;
  /** The parameter texts of `$1..$k`, the View's value segments in order. */
  readonly values: readonly (string | null)[];
  /** The parameter number of the instant `execute` binds, when the View reads the clock; else null. */
  readonly nowParam: number | null;
}

/** What `prepareView` needs: the parser, the provider's schema and the function allow-list. */
export interface ViewDeps {
  readonly parser: SqlParser;
  readonly schema: string;
  readonly functions: ReadonlySet<string>;
}

/**
 * One parse: the one SelectStmt, or INVALID_INPUT (a syntax error, several statements) / UNSUPPORTED (another
 * statement). D260: the read-only walk of `checkViewReadOnly` runs first, over every statement, so that what may
 * change data is refused with rule VIEW_QUERY_READ_ONLY when the View runs as when it is written.
 */
function parseOne(parser: SqlParser, text: string, functions: ReadonlySet<string>): { select: Node; start: number; length: number } {
  let tree: unknown;
  try {
    tree = parser.parse(text);
  } catch (error) {
    throw invalid((error as Error).message);
  }
  const stmts = isNode(tree) && Array.isArray(tree.stmts) ? tree.stmts : [];
  for (const raw of stmts) assertReadOnly(isNode(raw) ? raw.stmt : undefined, functions);
  if (stmts.length !== 1) throw invalid(`a View is exactly one SQL statement, not ${stmts.length}`);
  const raw = stmts[0] as Node;
  const stmt = isNode(raw.stmt) ? raw.stmt : {};
  const type = Object.keys(stmt)[0];
  if (type !== "SelectStmt") throw notReadOnly(`a View is one SELECT, not ${type ?? "this statement"}`);
  return { select: stmt.SelectStmt as Node, start: typeof raw.stmt_location === "number" ? raw.stmt_location : 0, length: typeof raw.stmt_len === "number" ? raw.stmt_len : 0 };
}

function walkTree(select: Node, text: string, deps: ViewDeps, nowParam: number): Walk {
  let tokens: readonly Token[] | undefined;
  const walk: Walk = {
    schema: deps.schema,
    functions: deps.functions,
    nowParam,
    scan: () => (tokens ??= deps.parser.scan(text).tokens),
    edits: [],
    params: [],
  };
  walkSelect(select, walk, new Set());
  return walk;
}

/** `text` with `edits` applied (byte offsets, never overlapping). */
function splice(text: string, edits: readonly Edit[]): string {
  const bytes = encoder.encode(text);
  let out = "";
  let at = 0;
  for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
    if (edit.start < at) throw invalid("two parts of the View to rewrite overlap");
    out += decoder.decode(bytes.subarray(at, edit.start)) + edit.text;
    at = edit.end;
  }
  return out + decoder.decode(bytes.subarray(at));
}

const PLACE = "a value of the View's parameters stands where SQL takes a value: not inside a string literal, a quoted identifier, a comment or a dollar-quoted string";

/**
 * D243: a rendered View query as one checked SELECT, in `prepare` (pure). The text template's value segments become
 * `$1..$k` (`bindValue`); the text is parsed by PostgreSQL's grammar and must be exactly one SELECT (set operations
 * and `VALUES` included) whose tree holds only allowed node types, functions, operators and cast types, no `INTO`,
 * no locking clause, no writing CTE, no catalog or system relation; each `$k` must be a parameter of the tree at the
 * place of its value segment, and the tree holds no other parameter (a value inside a literal, a comment, a dollar
 * quote or an identifier, or a `$n` written by the author: INVALID_INPUT, rule VIEW_TEMPLATE_ENCODING). Unqualified
 * relations get the provider's schema and clock values become `$<k+1>::timestamptz` (cast back to their type), spliced
 * at the parser's locations; the spliced text is parsed and checked again. UNSUPPORTED, rule VIEW_QUERY_READ_ONLY, for
 * what may change data, the refusals of `checkViewReadOnly` (D260), checked first; UNSUPPORTED, rule VIEW_QUERY, for
 * anything else a View may not do; INVALID_INPUT, rule VIEW_QUERY, for a malformed query.
 *
 * Decision (VIEW_TEMPLATE_ENCODING, S101): an object query (`json`) is refused, UNSUPPORTED: SQL is text, and a value
 * replacing a tag in an object would have no place in it.
 */
export function prepareView(query: FindRequest["view"] & object, codec: Codec, deps: ViewDeps): PreparedView {
  if (query.format !== SQL_VIEW_FORMAT) throw new CrudError("UNSUPPORTED", `the view query format ${query.format} is not supported`, { rule: "VIEW_QUERY_FORMAT" });
  const rendered = query.query;
  if (rendered.kind !== "text") {
    throw new CrudError("UNSUPPORTED", `an object query in ${SQL_VIEW_FORMAT} has no SQL text: write the View as a string template`, { rule: "VIEW_TEMPLATE_ENCODING" });
  }
  const { text, places, values } = render(rendered.segments, codec);
  const nowParam = values.length + 1;
  const first = parseOne(deps.parser, text, deps.functions);
  const walk = walkTree(first.select, text, deps, nowParam);
  // VIEW_TEMPLATE_ENCODING: every placeholder is one parameter of the tree, at its place; no other parameter exists.
  for (const place of places) {
    if (!walk.params.some((param) => param.at === place.at && param.number === place.number)) throw encodingError(PLACE);
  }
  if (walk.params.length !== places.length) throw encodingError("a View cannot write its own parameters ($1, $2, ...): use template tags");
  const pinned = walk.edits.some((edit) => edit.text.startsWith(`($${nowParam}::`));
  const spliced = splice(text, walk.edits);
  // The spliced text, parsed and checked again: nothing left to rewrite, parameters $1..$k once each, plus the instant.
  const second = parseOne(deps.parser, spliced, deps.functions);
  const again = walkTree(second.select, spliced, deps, nowParam);
  if (again.edits.length > 0) throw invalid("the rewritten View does not check as written");
  for (let number = 1; number <= values.length; number++) {
    if (again.params.filter((param) => param.number === number).length !== 1) throw invalid("the rewritten View does not check as written");
  }
  if (again.params.some((param) => param.number < 1 || param.number > (pinned ? nowParam : values.length))) throw invalid("the rewritten View does not check as written");
  const bytes = encoder.encode(spliced);
  const sql = decoder.decode(bytes.subarray(second.start, second.length === 0 ? undefined : second.start + second.length));
  return Object.freeze({ sql, values: Object.freeze([...values]), nowParam: pinned ? nowParam : null });
}

// ---------------------------------------------------------------------------------------------------------------
// When the View is written (VIEW_QUERY_READ_ONLY)

/** A name of a `names` list, or undefined when the tree does not hold strings there (left to `prepareView`). */
function looseNames(list: unknown): string[] | undefined {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const item of list) {
    const sval = isNode(item) && isNode(item.String) ? item.String.sval : undefined;
    if (typeof sval !== "string") return undefined;
    out.push(sval);
  }
  return out;
}

/**
 * The read-only walk: every node of the tree, refusing what may change data. A function call outside the allow-list
 * (pinned clock functions apart) is not known to be read-only, since `pg_catalog` holds functions that write; one the
 * provider refuses for another reason (random, clock, sleep, files, ...) is left to `prepareView`. Operators and cast
 * types are built-ins, read-only, unless qualified with a schema other than `pg_catalog`, where user code may write.
 */
function assertReadOnly(value: unknown, functions: ReadonlySet<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) assertReadOnly(item, functions);
    return;
  }
  if (!isNode(value)) return;
  for (const [key, member] of Object.entries(value)) {
    if (key.endsWith("Stmt") && key !== "SelectStmt") throw notReadOnly(`${key === "InsertStmt" || key === "UpdateStmt" || key === "DeleteStmt" || key === "MergeStmt" ? "a writing statement" : "a statement other than SELECT"} (${key})`);
    if (key === "intoClause" && member !== undefined && member !== null) throw notReadOnly(NODE_REASONS.IntoClause as string);
    if (key === "lockingClause" && Array.isArray(member) && member.length > 0) throw notReadOnly(NODE_REASONS.LockingClause as string);
    if (key === "FuncCall" && isNode(member)) checkCallReadOnly(member, functions);
    if (key === "A_Expr" && isNode(member)) {
      const parts = looseNames(member.name);
      if (parts !== undefined && parts.length > 1 && parts[0] !== "pg_catalog") throw notReadOnly(`the operator ${parts.join(".")} is not a built-in one and may change data`);
    }
    if ((key === "TypeName" || key === "typeName") && isNode(member)) {
      const parts = looseNames(member.names);
      if (parts !== undefined && parts.length > 1 && parts[0] !== "pg_catalog") throw notReadOnly(`the type ${parts.join(".")} is not a built-in one: a cast to it may run code that changes data`);
    }
    assertReadOnly(member, functions);
  }
}

function checkCallReadOnly(body: Node, functions: ReadonlySet<string>): void {
  const parts = looseNames(body.funcname);
  if (parts === undefined) return;
  const name = catalogName(parts);
  if (name === undefined) throw notReadOnly(`the function ${parts.join(".")} is not a built-in function of pg_catalog and may change data`);
  if (PINNED_FUNCTIONS.has(name)) return;
  const refused = refusalOf(name);
  if (refused !== undefined) {
    if (refused.writes) throw notReadOnly(`the function ${name} ${refused.reason}`);
    return; // refused when the View runs, for another reason
  }
  if (!functions.has(name)) throw notReadOnly(`the function ${name} is not in the allow-list of View functions, so it is not known to be read-only (option views.functions adds names)`);
}

/**
 * VIEW_QUERY_READ_ONLY (S110), `Provider.checkViewQuery` for `application/sql`, when a View is written (pure): the
 * text template rendered with its placeholders (each `$k`, as `prepareView` binds them) is parsed by PostgreSQL's
 * grammar, and UNSUPPORTED, rule VIEW_QUERY_READ_ONLY, refuses a statement other than SELECT (alone or among several,
 * or as a WITH query: INSERT, UPDATE, DELETE, MERGE, DDL, ...), `SELECT INTO`, a locking clause (`FOR UPDATE`, `FOR
 * SHARE`, ...), a function the provider does not know to be read-only (outside `pg_catalog`, outside the allow-list, or
 * refused because it writes: `nextval`, `setval`, `set_config`, advisory locks, large objects, `dblink`, `pg_notify`,
 * backend control), and an operator or cast type qualified with another schema. `prepareView` runs the same walk first
 * when the View runs (D260), so a View stored before this check is refused with the same rule. Everything else is left
 * to `prepareView` when the View runs, which keeps all its checks and rule codes: a text that does not parse (also because
 * of a placeholder), several SELECTs, catalog and system relations, TABLESAMPLE, functions refused for determinism
 * (`random`, `clock_timestamp`, ...), node types, operators and types outside the allow-lists, misplaced values. An
 * object query has no SQL text and is left to `prepareView` too (VIEW_TEMPLATE_ENCODING).
 */
export function checkViewReadOnly(query: RenderedQuery, codec: Codec, deps: ViewDeps): void {
  if (query.kind !== "text") return;
  let tree: unknown;
  try {
    tree = deps.parser.parse(render(query.segments, codec).text);
  } catch {
    return; // a value with no SQL form or a text that does not parse: reported when the View runs
  }
  const stmts = isNode(tree) && Array.isArray(tree.stmts) ? tree.stmts : [];
  for (const raw of stmts) assertReadOnly(isNode(raw) ? raw.stmt : undefined, deps.functions);
}

// ---------------------------------------------------------------------------------------------------------------
// find with a View

/** A `find` with a View, prepared: the View and the Client's page; the rest is built once PostgreSQL describes it. */
export interface ViewFindPlan {
  readonly request: FindRequest;
  readonly view: PreparedView;
  readonly offset: number;
  readonly limit: number | null;
  readonly count: boolean;
  readonly projection: Projection | null;
  readonly sortInMemoryLimit: number;
  readonly read: ReadForm;
  readonly timeoutMs: number;
}

/** What `prepareViewFind` needs of the provider. */
export interface ViewFindDeps extends ViewDeps {
  readonly capabilities: ProviderCapabilities;
  readonly sortInMemoryLimit: number;
  readonly timeoutMs: number;
  readonly meta?: MetaTypes;
}

/** D243: the `find` of a request with a View (`request.view`), pure. */
export function prepareViewFind(request: FindRequest, codec: Codec, deps: ViewFindDeps): ViewFindPlan {
  const { capabilities } = deps;
  if (request.native !== undefined) {
    throw new CrudError("UNSUPPORTED", `the Search Query format ${request.native.format} is not supported (${SQL_VIEW_FORMAT} is a View format only)`, { rule: "SEARCH_QUERY_FORMATS" });
  }
  const view = prepareView(request.view as NonNullable<FindRequest["view"]>, codec, deps);
  const { offset, limit } = pageOf(request, capabilities);
  return Object.freeze({
    request,
    view,
    offset,
    limit,
    count: request.count && capabilities.count,
    projection: capabilities.projection ? request.projection : null,
    sortInMemoryLimit: deps.sortInMemoryLimit,
    read: deps.meta === undefined ? {} : { metaOid: deps.meta.oid },
    timeoutMs: deps.timeoutMs,
  });
}

/** The name of the row number that keeps the View's own order (a View's column never starts with `$`). */
const ROW = quoteIdentifier("$row");

/** A column as the View's RowDescription reports it. */
interface DescribedField {
  readonly name: string;
  readonly dataTypeID: number;
  readonly dataTypeModifier: number;
}

/**
 * The columns of the View, from its RowDescription: names unique and not starting with `$` (a Field name), types D230
 * reads (or the `_meta` member, D235); INVALID_INPUT, rule VIEW_QUERY, otherwise. Decision: a computed column has no
 * known collation, so it is taken as deterministic (a nondeterministic one compares loosely: README).
 */
function columnsOf(fields: readonly DescribedField[], meta: MetaTypes | undefined): Column[] {
  const seen = new Set<string>();
  return fields.map((field, i) => {
    if (field.name.startsWith("$")) throw invalid(`the column ${JSON.stringify(field.name)} of the View starts with $, which a Field name cannot`);
    if (seen.has(field.name)) throw invalid(`the View has two columns named ${JSON.stringify(field.name)}`);
    seen.add(field.name);
    const kind = meta !== undefined && field.dataTypeID === meta.oid && field.name === "_meta" ? metaKind(meta.cast) : columnKind(field.dataTypeID, field.dataTypeModifier, true);
    if (!isSupported(kind)) throw invalid(`the column ${JSON.stringify(field.name)} of the View has a type this provider cannot read (${kind.unsupported}): cast it`);
    return Object.freeze({ name: field.name, attnum: i + 1, typeOid: field.dataTypeID, typmod: field.dataTypeModifier, typeName: sqlTypeOf(kind), notNull: false, writable: false, kind });
  });
}

/**
 * The plan of `find.ts` over the View's rows, once described: the View in a subquery numbering its rows in its own
 * order (`$row`), the Client's filter (translated against the View's columns, `v` the subquery), sort keys (natively
 * where D238 says, else in memory) and then `$row`, so ties keep the View's order (VIEW_COMBO_SORT), count and page.
 */
function describedPlan(plan: ViewFindPlan, columns: readonly Column[], viewValues: readonly (string | null)[], operators: ProviderCapabilities["operators"], name: string, codec: Codec): FindPlan {
  const { request, offset, limit } = plan;
  const target = { columns, byName: new Map(columns.map((column) => [column.name, column])) };
  const source = `(SELECT v.*, row_number() OVER () AS ${ROW} FROM (\n${plan.view.sql}\n) AS v) AS v`;
  const filter = request.filter === null ? null : translateFilter(request.filter, target, codec, operators, viewValues.length + 1, { implementation: name, tableAlias: "v", ...(request.collation === undefined ? {} : { collation: request.collation }) });
  const where = filter === null ? "" : ` WHERE ${filter.text}`;
  const first = viewValues.length + (filter?.values.length ?? 0) + 1;
  const statement = (text: string, params: Params): Statement => boundedStatement({ text, values: [...viewValues, ...(filter?.values ?? []), ...params.values] }); // D266

  const keys = request.sort;
  const modes = keys.map((key) => keyMode(target, key.path));
  const memory = modes.includes("memory");
  const statsParams = new Params(first);
  const crossing: SortPath[] = [];
  const crossings: string[] = [];
  for (const path of deepPaths(keys)) {
    const expression = crossingExpression(target, path, statsParams);
    if (expression === null) continue;
    crossing.push(path);
    crossings.push(`bool_or(${expression})`);
  }
  const statistics = plan.count || memory || crossing.length > 0 ? statement(`SELECT ${["count(*)", ...crossings].join(", ")} FROM ${source}${where}`, statsParams) : null;

  const pageParams = new Params(first);
  const order = [...(memory ? [] : keys.flatMap((key, i) => (modes[i] === "native" ? nativeOrderItems(target, key.path, key.direction) : []))), `${ROW} ASC`];
  let text = `SELECT ${columns.map((column) => quoteIdentifier(column.name)).join(", ")} FROM ${source}${where} ORDER BY ${order.join(", ")}`;
  if (!memory) {
    if (offset > 0) text += ` OFFSET ${pageParams.add(String(offset), "int8")}`;
    if (limit !== null) text += ` LIMIT ${pageParams.add(String(limit + 1), "int8")}`;
  }
  return Object.freeze({
    request,
    offset,
    limit,
    count: plan.count,
    modes: Object.freeze(modes),
    memory,
    statistics,
    crossing: Object.freeze(crossing),
    page: statement(text, pageParams),
    projection: plan.projection,
    sortInMemoryLimit: plan.sortInMemoryLimit,
    read: plan.read,
  });
}

/**
 * D243: a PostgreSQL error of a View as the contract's. Decision: `42501` (insufficient_privilege: the views role may
 * not read a relation or column the View names, GRANTs and row-level security being the access control, author ruling
 * Q3 (b)) is ACCESS_DENIED, rule VIEW_QUERY; `25006` (read_only_sql_transaction: the View tried to write, through a
 * function the host added to `views.functions`) is UNSUPPORTED, rule VIEW_QUERY_READ_ONLY (D260), nothing written since
 * the View runs in a `READ ONLY` transaction; `57014` (the View ran past `views.timeoutMs`) is UNSUPPORTED, rule
 * VIEW_QUERY, a limit of the Data source on volume, as D238's in-memory sort bound (author ruling Q4); while PostgreSQL
 * describes the View, any other server error is the View's (INVALID_INPUT, rule VIEW_QUERY, with the server's message,
 * as D212); later, other errors (the data, the Client's filter) stay as they are (INTERNAL).
 */
export function viewError(error: unknown, describing: boolean, timeoutMs: number): unknown {
  const state = sqlState(error);
  if (state === undefined) return error;
  const message = (error as Error).message;
  if (state === "42501") return new CrudError("ACCESS_DENIED", `the View reads what its database role may not: ${message}`, { rule: "VIEW_QUERY", cause: error });
  if (state === "25006") return new CrudError("UNSUPPORTED", `the View tried to change data, and a View only reads: ${message}`, { rule: "VIEW_QUERY_READ_ONLY", cause: error });
  if (state === "57014") return new CrudError("UNSUPPORTED", `the View ran longer than ${timeoutMs} ms (views.timeoutMs)`, { rule: "VIEW_QUERY", data: { timeoutMs }, cause: error });
  if (describing) return new CrudError("INVALID_INPUT", `invalid SQL View: ${message}`, { rule: "VIEW_QUERY", cause: error });
  return error;
}

/** What `executeViewFind` needs of the provider. */
export interface ViewExecDeps {
  /** The views pool (D243): its role reads what the host exposes. */
  readonly pool: Pool;
  readonly operators: ProviderCapabilities["operators"];
  readonly name: string;
  readonly meta?: MetaTypes;
}

/**
 * D243: runs a `find` with a View on a client of the views pool, in its own `REPEATABLE READ READ ONLY` transaction
 * (one snapshot for every read), `search_path` reduced to `pg_catalog` (every relation is qualified, D243) and
 * `statement_timeout` set. PostgreSQL first describes the View (`SELECT * FROM (<view>) AS v LIMIT 0`, nothing read),
 * then `executeFind` runs the statistics and the page over it.
 *
 * Decision: a View never runs inside a caller's transaction (`transaction(fn)`, D240), whose connection belongs to the
 * provider's pool and may write: it runs on the views pool in its own snapshot, as MongoDB runs `explain` outside the
 * session (D212); it does not see the transaction's uncommitted writes, and waits (up to `views.timeoutMs`) on a table
 * the transaction locked by DDL.
 */
export async function executeViewFind(plan: ViewFindPlan, ctx: ExecCtx, codec: Codec, deps: ViewExecDeps): Promise<PrimitiveResult> {
  // D211 as D243 adapts it: one instant for every read of this find, bound where the View reads the clock.
  const viewValues = plan.view.nowParam === null ? plan.view.values : [...plan.view.values, new Date().toISOString()];
  let describing = false;
  try {
    return await inTransaction(deps.pool, undefined, "snapshot", async (client: ClientBase) => {
      await client.query(`SET LOCAL search_path = pg_catalog, pg_temp; SET LOCAL statement_timeout = ${plan.timeoutMs}`);
      describing = true;
      const described = await client.query({ text: `SELECT * FROM (\n${plan.view.sql}\n) AS v LIMIT 0`, values: [...viewValues], rowMode: "array", types: RAW_TYPES });
      describing = false;
      const columns = columnsOf(described.fields as readonly DescribedField[], deps.meta);
      return executeFind(client, describedPlan(plan, columns, viewValues, deps.operators, deps.name, codec), ctx, codec);
    });
  } catch (error) {
    throw viewError(error, describing, plan.timeoutMs);
  }
}

/**
 * D243: at creation, the views pool's role must not be a superuser nor bypass row-level security (unless
 * `allowSuperuser`), since its GRANTs and policies are the Views' access control; and it must reach the provider's
 * database. RangeError otherwise.
 */
export async function checkViewsRole(pool: Pool, database: string, allowSuperuser: boolean): Promise<void> {
  const { rows } = await pool.query<{ rolsuper: boolean; rolbypassrls: boolean; db: string; who: string }>(
    "SELECT r.rolsuper, r.rolbypassrls, current_database() AS db, current_user AS who FROM pg_catalog.pg_roles r WHERE r.rolname = current_user",
  );
  const row = rows[0];
  if (row === undefined) throw new RangeError("views.pool: the role of the connection was not found");
  if (row.db !== database) throw new RangeError(`views.pool connects to the database ${row.db}, the provider's pool to ${database}`);
  if ((row.rolsuper || row.rolbypassrls) && !allowSuperuser) {
    throw new RangeError(
      `views: the role ${row.who} is ${row.rolsuper ? "a superuser" : "allowed to bypass row-level security"}, so a View could read every table: give views.pool a role with SELECT on what Views may read (crud-api-postgres setup <table>... --views-role <role> creates one; see the README), or set views: false (views.allowSuperuser for tests only)`,
    );
  }
}
