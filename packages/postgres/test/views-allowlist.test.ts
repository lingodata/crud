// D243: native SQL Views checked in `prepare`, without a server: rendering with bound parameters, the allow-lists, the
// splices (schema-qualified relations, the pinned clock) and the refusals.
import { assert, harness } from "../../../test-support/harness.ts";
import { CrudError, type RenderedQuery } from "@crud-api/core";
import { createCodec, OpaqueTemporal, type Codec } from "@ecson/core";
import { bindValue, checkViewReadOnly, loadSqlParser, prepareView, SQL_VIEW_FORMAT, VIEW_FUNCTIONS, viewError, viewFunctions, type PreparedView, type ViewDeps } from "../src/views.ts";

const { test } = harness(import.meta.url);

const codec: Codec = createCodec();
const parser = await loadSqlParser();
const deps: ViewDeps = { parser, schema: "shop", functions: viewFunctions() };

type Segment = string | { value: unknown };
const view = (query: RenderedQuery, format = SQL_VIEW_FORMAT) => ({ format, query });
const text = (...segments: Segment[]): RenderedQuery => ({ kind: "text", segments });
const prepare = (...segments: Segment[]): PreparedView => prepareView(view(text(...segments)), codec, deps);

function refused(code: string, rule: string, pattern?: RegExp): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof CrudError, String(error));
    assert.equal(error.code, code, error.message);
    assert.equal(error.rule, rule, error.message);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  };
}
const notAllowed = (pattern?: RegExp) => refused("UNSUPPORTED", "VIEW_QUERY", pattern);
const malformed = refused("INVALID_INPUT", "VIEW_QUERY");
// D260: what may change data is VIEW_QUERY_READ_ONLY when the View runs, as when it is written.
const readOnly = (pattern?: RegExp) => refused("UNSUPPORTED", "VIEW_QUERY_READ_ONLY", pattern);
const encoding = refused("INVALID_INPUT", "VIEW_TEMPLATE_ENCODING");

test("a value segment is a bound parameter cast by its model type; relations get the provider's schema", () => {
  const prepared = prepare("SELECT * FROM orders WHERE status = ", { value: "paid" }, " AND total > ", { value: 10 }, " AND n = ", { value: 3n });
  assert.equal(prepared.sql, 'SELECT * FROM "shop".orders WHERE status = ($1::text) AND total > ($2::float8) AND n = ($3::int8)');
  assert.deepEqual(prepared.values, ["paid", "10", "3"]);
  assert.equal(prepared.nowParam, null);
  assert.ok(Object.isFrozen(prepared) && Object.isFrozen(prepared.values));
  // A string holding SQL stays one value.
  assert.deepEqual(prepare("SELECT * FROM orders WHERE status = ", { value: "x' OR '1'='1" }).values, ["x' OR '1'='1"]);
  // Quoted, mixed-case and multibyte names: the splice lands at the parser's byte offsets.
  assert.equal(prepare('SELECT \'é\' AS "ç", n FROM "Pedidos" p JOIN itens i ON i.p = p.id WHERE s = ', { value: "ü" }).sql, 'SELECT \'é\' AS "ç", n FROM "shop"."Pedidos" p JOIN "shop".itens i ON i.p = p.id WHERE s = ($1::text)');
  // Another schema is PostgreSQL's to grant or refuse (author ruling Q3 (b)).
  assert.equal(prepare("SELECT * FROM other_schema.t").sql, "SELECT * FROM other_schema.t");
  // The trailing semicolon and comment are left out, so the View nests in a subquery.
  assert.equal(prepare("SELECT 1 AS one; -- done").sql, "SELECT 1 AS one");
});

test("accepted: WITH of selects (CTE names stay unqualified in their scope), GROUP BY, window functions, sections, set operations, VALUES", () => {
  assert.equal(
    prepare("WITH paid AS (SELECT * FROM orders WHERE status = 'paid'), totals AS (SELECT status, sum(total) AS total FROM paid GROUP BY status) SELECT * FROM totals").sql,
    "WITH paid AS (SELECT * FROM \"shop\".orders WHERE status = 'paid'), totals AS (SELECT status, sum(total) AS total FROM paid GROUP BY status) SELECT * FROM totals",
  );
  // A CTE is visible only in its scope: the same name outside it is a relation of the schema, never pg_catalog's.
  assert.equal(prepare("SELECT * FROM (WITH pg_class AS (SELECT 1) SELECT * FROM pg_class) a, pg_class").sql, 'SELECT * FROM (WITH pg_class AS (SELECT 1) SELECT * FROM pg_class) a, "shop".pg_class');
  // Non-recursive: a CTE sees only the ones before it; recursive: all of them.
  assert.equal(prepare("WITH a AS (SELECT * FROM b), b AS (SELECT 1) SELECT * FROM a").sql, 'WITH a AS (SELECT * FROM "shop".b), b AS (SELECT 1) SELECT * FROM a');
  assert.equal(prepare("WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT * FROM r").sql, "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT * FROM r");
  prepare("SELECT status, count(*)::int4 AS n, avg(total) FROM orders GROUP BY status HAVING count(*) > 1 ORDER BY n DESC");
  prepare("SELECT _id, row_number() OVER (PARTITION BY status ORDER BY at), lag(total) OVER w FROM orders WINDOW w AS (ORDER BY at)");
  // A section `{{#month}} AND month = {{month}}{{/month}}`, rendered and not rendered.
  assert.deepEqual(prepare("SELECT * FROM orders WHERE true", " AND month = ", { value: 3 }, "").values, ["3"]);
  assert.deepEqual(prepare("SELECT * FROM orders WHERE true", "").values, []);
  prepare("SELECT status FROM orders UNION SELECT status FROM archive EXCEPT SELECT 'void'");
  assert.equal(prepare("VALUES (1, 'a'), (2, 'b')").sql, "VALUES (1, 'a'), (2, 'b')");
  prepare("TABLE orders");
  prepare("SELECT date_trunc('month', at) AS month, extract(year FROM at), at AT TIME ZONE 'UTC', substring(s FROM 1 FOR 2), trim(both FROM s), coalesce(a, b), greatest(a, b), nullif(a, b) FROM orders");
  prepare("SELECT j ->> 'k', j @> '{}'::jsonb, s LIKE 'x%', s ~ '^a', a BETWEEN 1 AND 2, a IN (1, 2), a IS DISTINCT FROM b, a = ANY(ARRAY[1, 2]), s SIMILAR TO 'a%' FROM orders");
  prepare("SELECT jsonb_build_object('n', count(*)) FROM orders WHERE EXISTS (SELECT 1 FROM items i WHERE i.o = orders._id)");
  prepare("SELECT * FROM generate_series(1, 10) AS g(n)");
  prepare("SELECT age(at, ", { value: new Date(0) }, ") FROM orders");
});

test("refused: two statements, statements other than SELECT, writing CTEs, SELECT INTO, locking clauses", () => {
  assert.throws(() => prepare("SELECT 1; SELECT 2"), malformed);
  assert.throws(() => prepare(""), malformed);
  assert.throws(() => prepare("SELEC 1"), malformed);
  assert.throws(() => prepare("DELETE FROM orders"), readOnly(/DeleteStmt/));
  assert.throws(() => prepare("EXPLAIN SELECT 1"), readOnly(/ExplainStmt/));
  // D260: a writing statement among several is refused for writing, before the count of statements.
  assert.throws(() => prepare("SELECT 1; DELETE FROM orders"), readOnly(/DeleteStmt/));
  assert.throws(() => prepare("WITH x AS (DELETE FROM orders RETURNING *) SELECT * FROM x"), readOnly(/DeleteStmt/));
  assert.throws(() => prepare("WITH x AS (UPDATE orders SET s = 'x' RETURNING *) SELECT * FROM x"), readOnly(/UpdateStmt/));
  assert.throws(() => prepare("SELECT * FROM (WITH x AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM x) y"), readOnly(/InsertStmt/));
  assert.throws(() => prepare("SELECT * INTO stolen FROM orders"), readOnly(/SELECT INTO/));
  assert.throws(() => prepare("SELECT * FROM orders FOR UPDATE"), readOnly(/FOR UPDATE/));
  assert.throws(() => prepare("SELECT * FROM (SELECT * FROM orders FOR SHARE) x"), readOnly(/FOR UPDATE/));
  assert.throws(() => prepare("SELECT 1 UNION SELECT * FROM orders FOR UPDATE"), readOnly());
});

test("refused: functions outside the allow-list, at any depth, and those no option allows", () => {
  // Refused for another reason than writing: rule VIEW_QUERY.
  for (const call of ["current_setting('is_superuser')", "pg_sleep(1)", "pg_sleep_for('1 s')", "random()", "clock_timestamp()", "statement_timestamp()", "timeofday()", "pg_read_file('/etc/passwd')", "pg_ls_dir('.')", "txid_current()", "gen_random_uuid()"]) {
    assert.throws(() => prepare(`SELECT ${call}`), notAllowed(/not allowed in a View/), call);
  }
  // D260: refused because they may change data: rule VIEW_QUERY_READ_ONLY.
  for (const call of ["set_config('search_path', 'x', true)", "pg_advisory_lock(1)", "lo_import('/etc/passwd')", "dblink('x', 'y')", "nextval('s')", "pg_catalog.setval('s', 1)", "pg_notify('c', 'p')", "pg_terminate_backend(1)"]) {
    assert.throws(() => prepare(`SELECT ${call}`), readOnly(/a View only reads/), call);
  }
  // Not built-in, or outside the list: not known to be read-only.
  assert.throws(() => prepare("SELECT public.f(1)"), readOnly(/pg_catalog/));
  assert.throws(() => prepare("SELECT version()"), readOnly(/allow-list/));
  assert.throws(() => prepare("SELECT * FROM pg_catalog.pg_ls_dir('.')"), notAllowed());
  assert.throws(() => prepare("SELECT * FROM orders WHERE total > (SELECT max(x) FROM (SELECT random() AS x) r)"), notAllowed(/random/));
  assert.throws(() => prepare("SELECT age(at) FROM orders"), notAllowed(/age/));
  assert.ok(VIEW_FUNCTIONS.has("count") && !VIEW_FUNCTIONS.has("random"));
  // `views.functions` widens the list, never with a refused or pinned function.
  prepareView(view(text("SELECT md5(s) FROM orders")), codec, { ...deps, functions: viewFunctions(["md5"]) });
  assert.throws(() => prepare("SELECT md5(s) FROM orders"), readOnly(/md5/));
  for (const name of ["pg_sleep", "random", "set_config", "now", "Upper", "a.b"]) assert.throws(() => viewFunctions([name]), RangeError, name);
});

test("refused: operators and casts outside the allow-lists, TABLESAMPLE, catalogs and system tables", () => {
  // D260: an operator or a type of another schema runs user code, which may change data.
  assert.throws(() => prepare("SELECT 1 OPERATOR(public.===) 1"), readOnly(/operator/));
  assert.throws(() => prepare("SELECT 1 OPERATOR(pg_catalog.!!) 1"), notAllowed(/operator/));
  assert.throws(() => prepare("SELECT 'pg_authid'::regclass"), notAllowed(/regclass/));
  assert.throws(() => prepare("SELECT CAST(x AS public.secret) FROM orders"), readOnly(/type/));
  assert.throws(() => prepare("SELECT * FROM orders TABLESAMPLE SYSTEM (10)"), notAllowed(/TABLESAMPLE/));
  assert.throws(() => prepare("SELECT * FROM pg_catalog.pg_authid"), notAllowed(/pg_catalog/));
  assert.throws(() => prepare("SELECT * FROM information_schema.tables"), notAllowed(/information_schema/));
  assert.throws(() => prepare("SELECT * FROM pg_toast.pg_toast_1"), notAllowed(/pg_toast/));
  assert.throws(() => prepare("SELECT * FROM crud.shop.orders"), notAllowed(/database/));
  assert.throws(() => prepare('SELECT * FROM "@schema"'), notAllowed(/system table/));
  assert.throws(() => prepare('SELECT * FROM shop."orders/@views"'), notAllowed(/system table/));
  assert.throws(() => prepare('SELECT * FROM orders WHERE _id IN (SELECT _id FROM "@operations")'), notAllowed(/system table/));
  assert.throws(() => prepare("SELECT XMLELEMENT(name a)"), notAllowed(/XmlExpr/));
});

test("VIEW_TEMPLATE_ENCODING: a value inside a literal, comment, dollar quote or identifier, or a $n written by the author, fails", () => {
  for (const [before, after] of [
    ["SELECT * FROM orders WHERE s = '", "'"],
    ["SELECT * FROM orders WHERE s = E'", "'"],
    ["SELECT * FROM orders /* ", " */"],
    ["SELECT * FROM orders -- ", "\n"],
    ["SELECT * FROM orders WHERE s = $$ ", " $$"],
    ["SELECT * FROM orders WHERE s = $q$", "$q$"],
    ['SELECT "', '" FROM orders'],
  ] as const) {
    assert.throws(() => prepare(before, { value: "x" }, after), encoding, before);
  }
  assert.throws(() => prepare("SELECT * FROM orders WHERE s = $1"), encoding);
  assert.throws(() => prepare("SELECT * FROM orders WHERE s = ", { value: "x" }, " OR s = $1"), encoding);
  assert.throws(() => prepare("SELECT * FROM orders WHERE s = '", { value: "x" }, "' OR s = $1"), encoding);
  // Values without an SQL form.
  assert.throws(() => prepare("SELECT ", { value: { a: 1 } }), encoding);
  assert.throws(() => prepare("SELECT ", { value: [1, "a"] }), encoding);
  assert.throws(() => prepare("SELECT ", { value: [[1]] }), encoding);
  assert.throws(() => prepare("SELECT ", { value: "a\u0000b" }), encoding);
  // An object query has no SQL text.
  assert.throws(() => prepareView(view({ kind: "json", value: { select: 1 } }), codec, deps), refused("UNSUPPORTED", "VIEW_TEMPLATE_ENCODING"));
  assert.throws(() => prepareView(view(text("SELECT 1"), "application/vnd.other"), codec, deps), refused("UNSUPPORTED", "VIEW_QUERY_FORMAT"));
});

test("values bind by model type; null and lists without a typed element bind without a cast", () => {
  assert.deepEqual(bindValue(true, codec), { text: "true", cast: "bool" });
  assert.deepEqual(bindValue(-0, codec), { text: "-0", cast: "float8" });
  assert.deepEqual(bindValue(new Date("2026-12-01T10:00:00.5Z"), codec), { text: "2026-12-01 10:00:00.500+00", cast: "timestamptz" });
  assert.deepEqual(bindValue(new OpaqueTemporal("PlainDate", "2026-12-01"), codec), { text: "2026-12-01", cast: "date" });
  assert.deepEqual(bindValue(new Uint8Array([1, 255]), codec), { text: "\\x01ff", cast: "bytea" });
  assert.deepEqual(bindValue(["a", null, 'b"c'], codec), { text: '{"a",NULL,"b\\"c"}', cast: "text[]" });
  assert.deepEqual(bindValue([], codec), { text: "{}", cast: null });
  assert.deepEqual(bindValue(null, codec), { text: null, cast: null });
  assert.equal(prepare("SELECT * FROM orders WHERE tags && ", { value: ["a"] }, " OR s = ", { value: null }).sql, 'SELECT * FROM "shop".orders WHERE tags && ($1::text[]) OR s = ($2)');
});

test("now() and the SQL clock values are pinned to one bound instant, their types kept, and the result checks again", () => {
  const prepared = prepare("SELECT now(), pg_catalog.now ( ), transaction_timestamp(), current_timestamp, current_timestamp(3), current_date, localtimestamp, localtime(2), current_time, current_user FROM orders WHERE s = ", { value: "x" });
  assert.equal(
    prepared.sql,
    'SELECT ($2::timestamptz), ($2::timestamptz), ($2::timestamptz), ($2::timestamptz), ($2::timestamptz::timestamptz(3)), ($2::timestamptz::date), ($2::timestamptz::timestamp), ($2::timestamptz::time(2)), ($2::timestamptz::timetz), current_user FROM "shop".orders WHERE s = ($1::text)',
  );
  assert.equal(prepared.nowParam, 2);
  assert.deepEqual(prepared.values, ["x"]);
  assert.equal(prepare("SELECT 1").nowParam, null);
  assert.throws(() => prepare("SELECT now(1)"), malformed);
});

// ---------------------------------------------------------------------------------------------------------------
// VIEW_QUERY_READ_ONLY (S110): `checkViewReadOnly`, the write-time check, on renderings whose values are placeholders

const HOLE = { value: null };
const check = (...segments: Segment[]): void => checkViewReadOnly(text(...segments), codec, deps);

test("refused when written: statements other than SELECT, alone, among several or as WITH queries", () => {
  assert.throws(() => check("INSERT INTO orders VALUES (", HOLE, ")"), readOnly(/writing statement/));
  assert.throws(() => check("UPDATE orders SET s = 'x'"), readOnly(/UpdateStmt/));
  assert.throws(() => check("DELETE FROM orders"), readOnly(/DeleteStmt/));
  assert.throws(() => check("MERGE INTO orders o USING items i ON o._id = i.o WHEN MATCHED THEN DELETE"), readOnly(/MergeStmt/));
  assert.throws(() => check("TRUNCATE orders"), readOnly(/statement other than SELECT/));
  assert.throws(() => check("CREATE TABLE stolen AS SELECT * FROM orders"), readOnly());
  assert.throws(() => check("COPY orders TO '/tmp/x'"), readOnly());
  assert.throws(() => check("SELECT 1; DELETE FROM orders"), readOnly(/DeleteStmt/));
  assert.throws(() => check("WITH x AS (DELETE FROM orders RETURNING *) SELECT * FROM x"), readOnly(/DeleteStmt/));
  assert.throws(() => check("SELECT * FROM (WITH x AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM x) y"), readOnly(/InsertStmt/));
});

test("refused when written: SELECT INTO, locking clauses and functions that change data or are not known to be read-only", () => {
  assert.throws(() => check("SELECT * INTO stolen FROM orders"), readOnly(/SELECT INTO/));
  assert.throws(() => check("SELECT * FROM orders FOR UPDATE"), readOnly(/FOR UPDATE/));
  assert.throws(() => check("SELECT * FROM orders WHERE s = ", HOLE, " FOR NO KEY UPDATE SKIP LOCKED"), readOnly(/FOR UPDATE/));
  assert.throws(() => check("SELECT * FROM (SELECT * FROM orders FOR SHARE) x"), readOnly(/FOR UPDATE/));
  for (const call of ["nextval('s')", "setval('s', 1)", "pg_catalog.nextval('s')", "set_config('statement_timeout', '0', true)", "pg_advisory_lock(1)", "pg_try_advisory_xact_lock(1)", "lo_unlink(1)", "dblink_exec('x', 'DELETE FROM t')", "pg_notify('c', 'p')", "pg_terminate_backend(1)"]) {
    assert.throws(() => check(`SELECT ${call}`), readOnly(/a View only reads/), call);
  }
  // Not built-in, or outside the allow-list: not known to be read-only (pg_catalog holds functions that write).
  assert.throws(() => check("SELECT * FROM orders WHERE public.audit(_id)"), readOnly(/pg_catalog/));
  assert.throws(() => check("SELECT pg_reload_conf()"), readOnly(/allow-list/));
  assert.throws(() => check("SELECT md5(s) FROM orders"), readOnly(/allow-list/));
  checkViewReadOnly(text("SELECT md5(s) FROM orders"), codec, { ...deps, functions: viewFunctions(["md5"]) });
  // Operators and cast types of another schema run user code.
  assert.throws(() => check("SELECT 1 OPERATOR(public.===) 1"), readOnly(/operator/));
  assert.throws(() => check("SELECT CAST(x AS public.secret) FROM orders"), readOnly(/type/));
});

test("D260: every query refused when written is refused with the same rule when it runs", () => {
  for (const sql of [
    "UPDATE orders SET s = 'x'",
    "TRUNCATE orders",
    "COPY orders TO '/tmp/x'",
    "SELECT 1; DELETE FROM orders",
    "SELECT * FROM orders FOR NO KEY UPDATE SKIP LOCKED",
    "SELECT nextval('s')",
    "SELECT pg_reload_conf()",
    "SELECT * FROM orders WHERE public.audit(_id)",
  ]) {
    assert.throws(() => check(sql), readOnly(), sql);
    assert.throws(() => prepare(sql), readOnly(), sql);
  }
});

test("D260: a write PostgreSQL refuses in the View's READ ONLY transaction is VIEW_QUERY_READ_ONLY", () => {
  const server = (code: string) => Object.assign(new Error("cannot execute nextval() in a read-only transaction"), { code });
  for (const describing of [true, false]) assert.throws(() => { throw viewError(server("25006"), describing, 1000); }, readOnly(/only reads/));
  assert.throws(() => { throw viewError(server("42601"), true, 1000); }, malformed);
});

test("a writing statement hidden in a section is refused in the rendering that takes it", () => {
  // `SELECT * FROM orders WHERE s = {{s}}{{#lock}} FOR UPDATE{{/lock}}`: no section, then every section.
  check("SELECT * FROM orders WHERE s = ", HOLE);
  assert.throws(() => check("SELECT * FROM orders WHERE s = ", HOLE, " FOR UPDATE"), readOnly(/FOR UPDATE/));
});

test("accepted when written: read-only queries, and everything the execution refuses for another reason or with real values", () => {
  check("SELECT _id, status, total FROM orders WHERE status = ", HOLE, " AND total > ", HOLE, " ORDER BY total LIMIT ", HOLE);
  check("WITH paid AS (SELECT * FROM orders WHERE status = 'paid') SELECT status, count(*), now(), current_date FROM paid GROUP BY status");
  check("SELECT j ->> 'k', s LIKE 'x%', a = ANY(ARRAY[1, 2]), 'x'::text, 1::pg_catalog.int4 FROM orders");
  check("VALUES (1), (2)");
  // Left to prepareView: malformed, several SELECTs, determinism, catalogs, system tables, TABLESAMPLE, built-in types
  // and operators outside the lists, values in literals, author parameters, placeholders the grammar refuses.
  for (const segments of [
    ["SELEC 1"],
    [""],
    ["SELECT 1; SELECT 2"],
    ["SELECT random(), clock_timestamp(), pg_sleep(1), current_setting('x'), currval('s'), pg_read_file('/etc/passwd'), txid_current(), age(at) FROM orders"],
    ["SELECT * FROM pg_catalog.pg_authid"],
    ['SELECT * FROM "@schema"'],
    ["SELECT * FROM orders TABLESAMPLE SYSTEM (10)"],
    ["SELECT 'pg_authid'::regclass, XMLELEMENT(name a)"],
    ["SELECT * FROM orders WHERE s = '", HOLE, "'"],
    ["SELECT * FROM orders WHERE s = $1"],
    ["SELECT * FROM ", HOLE],
  ] as Segment[][]) {
    check(...segments);
  }
  // An object query has no SQL text: prepareView refuses it (VIEW_TEMPLATE_ENCODING).
  checkViewReadOnly({ kind: "json", value: { sql: "DELETE FROM orders" } }, codec, deps);
});

