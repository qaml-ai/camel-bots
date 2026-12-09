// The ops MCP's `sql` tool (src/ops/sql.ts, src/ops/mcp.ts) on Postgres: there only with sqlDb, team-only, audited on
// the main pool before anything runs, one reading statement in a read-only transaction, row and size caps, redaction.
// The read-only login is a second pool on the same disposable database: the READ ONLY transaction stands in for its
// missing write grants. Every id here is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { OAuth } from "../src/api/oauth.ts";
import { OPS_TOOL_NAMES, createOpsMcp, opsTools } from "../src/ops/mcp.ts";
import { statementProblem } from "../src/ops/sql.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
const sqlDb = pool();
const OPERATOR = "770000000000000011", OUTSIDER = "300000000000000099";

let who = OPERATOR;
const oauth = {
  authenticate: async (header: string | null, resource: string) => header === "Bearer ops-oauth" && resource === "ops" ? { owner: who } : undefined,
  opsUser: () => true, reached: () => "https://bots.example",
} as unknown as OAuth;
const config = { db, oauth, team: [OPERATOR], sqlDb, node: "sql-test" };
const handle = createOpsMcp(config);
const rpc = async (method: string, params: object, handler = handle) => {
  const response = await handler(new Request("https://bots.example/ops/mcp", { method: "POST", headers: { authorization: "Bearer ops-oauth" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }));
  return (await response.json()).result;
};
const sql = (args: object) => rpc("tools/call", { name: "sql", arguments: { reason: "test investigation", ...args } });
const audits = async () => (await db.query("select subject, detail from ops_events where kind = 'ops_sql' order by id")).rows;

await db.query("create table sql_probe (id int primary key, name text, access_token text, note text, payload jsonb, big bigint, at timestamptz, raw bytea)");
for (let id = 1; id <= 5; id++) {
  await db.query("insert into sql_probe values ($1, $2, $3, $4, $5, $6, $7, $8)", [id, `row ${id}`, `tok-${id}-value`, id === 1 ? "call with Bearer abcdefghijklmnop0123 for someone@example.com" : "plain note",
    { refresh_token: "r-secret", kept: "visible" }, "9007199254740993", new Date(Date.UTC(2026, 0, id)), Buffer.from([0xde, 0xad])]);
}

test("only with sqlDb, only on /ops/mcp, annotated read-only", async () => {
  const tool = (await rpc("tools/list", {})).tools.find((entry: any) => entry.name === "sql");
  assert.ok(tool);
  assert.deepEqual(tool.annotations, { title: "Read-only SQL", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.deepEqual(tool.inputSchema.required.sort(), ["query", "reason"]);
  assert.equal((await rpc("tools/list", {}, createOpsMcp({ ...config, sqlDb: undefined }))).tools.some((entry: any) => entry.name === "sql"), false);
  assert.equal((OPS_TOOL_NAMES as readonly string[]).includes("sql"), false);
  assert.equal(opsTools(db, [OPERATOR]).some(entry => entry.name === "sql"), false);
});

test("outside the team: refused before any audit or query", async () => {
  const before = (await audits()).length;
  // On the endpoint the OAuth gate (opsUser) stops outsiders first; here it lets them through to reach the tool's check.
  who = OUTSIDER;
  try {
    const refused = await sql({ query: "select 1" });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /team membership/);
  } finally { who = OPERATOR; }
  assert.equal((await audits()).length, before);
  // A missing or too short reason is refused by the schema: no audit either.
  assert.equal((await rpc("tools/call", { name: "sql", arguments: { query: "select 1" } })).isError, true);
  assert.equal((await sql({ query: "select 1", reason: "x" })).isError, true);
  assert.equal((await audits()).length, before);
});

test("a select answers rows, capped at max_rows, with values made plain and secrets redacted; audited first, then ok", async () => {
  const done = await sql({ query: "-- the probe\nselect id, name, access_token, note, payload, big, at, raw, id from sql_probe order by id", max_rows: 3 });
  assert.equal(done.isError, undefined, JSON.stringify(done));
  const result = done.structuredContent;
  assert.deepEqual(result.columns, ["id", "name", "access_token", "note", "payload", "big", "at", "raw", "id_2"]);
  assert.deepEqual([result.row_count_returned, result.truncated, result.redacted_columns], [3, true, ["access_token"]]);
  const [first] = result.rows;
  assert.equal(first.access_token, "[redacted]");
  assert.doesNotMatch(first.note, /abcdefghijklmnop/);
  assert.match(first.note, /someone@example\.com/);
  assert.match(first.note, /Bearer \[removed\]/);
  assert.deepEqual(first.payload, { refresh_token: "[redacted]", kept: "visible" });
  assert.deepEqual([first.big, first.at, first.raw, first.id_2], ["9007199254740993", "2026-01-01T00:00:00.000Z", "\\xdead", 1]);
  assert.ok(Number.isInteger(result.ms));

  const all = (await sql({ query: "select id from sql_probe order by id;" })).structuredContent;
  assert.deepEqual([all.row_count_returned, all.truncated], [5, false]);
  const exact = (await sql({ query: "table sql_probe", max_rows: 5 })).structuredContent;
  assert.deepEqual([exact.row_count_returned, exact.truncated], [5, false]);

  const audit = (await audits()).at(-3)!;
  assert.equal(audit.subject, OPERATOR);
  assert.deepEqual([audit.detail.by, audit.detail.via, audit.detail.reason, audit.detail.outcome, audit.detail.rows, audit.detail.truncated],
    [OPERATOR, "mcp", "test investigation", "ok", 3, true]);
  assert.match(audit.detail.query, /select id, name, access_token/);
  assert.equal(typeof audit.detail.ms, "number");
});

test("a column renamed in the query is still redacted by the table column it reads, as is a session's id", async () => {
  const aliased = (await sql({ query: "select p.access_token as t, p.name as n, q.access_token from sql_probe p join sql_probe q using (id) order by id", max_rows: 2 })).structuredContent;
  assert.deepEqual(aliased.columns, ["t", "n", "access_token"]);
  assert.deepEqual(aliased.redacted_columns, ["t", "access_token"]);
  assert.deepEqual(aliased.rows[0], { t: "[redacted]", n: "row 1", access_token: "[redacted]" });
  // A subquery's alias keeps the source too.
  const nested = (await sql({ query: "select x from (select access_token as x from sql_probe) s order by x limit 1" })).structuredContent;
  assert.deepEqual([nested.redacted_columns, nested.rows[0].x], [["x"], "[redacted]"]);
  // A session row's id is its cookie, whatever the column is called in the answer.
  const sessions = (await sql({ query: "select id as plain_id, expires_at from sessions" })).structuredContent;
  assert.deepEqual(sessions.redacted_columns, ["plain_id"]);
  // Computed values have no source column and are not redacted here: harmless ones stay readable.
  const computed = (await sql({ query: "select count(*)::int as n, max(name) as top from sql_probe" })).structuredContent;
  assert.deepEqual([computed.redacted_columns, computed.rows[0]], [[], { n: 5, top: "row 5" }]);
});

test("the answer stops at about 256 KB", async () => {
  const big = (await sql({ query: "select repeat('x', 15000) as filler from generate_series(1, 100)", max_rows: 100 })).structuredContent;
  assert.equal(big.truncated, true);
  assert.ok(big.row_count_returned > 0 && big.row_count_returned < 20, String(big.row_count_returned));
  assert.ok(JSON.stringify(big).length < 270_000);
});

test("writes and more than one statement are refused, and audited as failed; nothing changes", async () => {
  for (const query of [
    "insert into sql_probe (id) values (99)", "update sql_probe set name = 'x'", "delete from sql_probe", "create table nope (id int)",
    "select 1; delete from sql_probe", "/* a comment */ drop table sql_probe",
  ]) {
    const refused = await sql({ query });
    assert.equal(refused.isError, true, query);
    assert.equal((await audits()).at(-1)!.detail.outcome, "failed", query);
  }
  // Past the guardrail, Postgres itself: a data-modifying CTE or a sequence bump in the read-only transaction.
  for (const query of ["with gone as (delete from sql_probe returning id) select * from gone", "select nextval(pg_get_serial_sequence('ops_events', 'id'))"]) {
    const refused = await sql({ query });
    assert.equal(refused.isError, true, query);
    assert.match(refused.content[0].text, /read-only transaction/, query);
    assert.match((await audits()).at(-1)!.detail.error, /read-only transaction/, query);
  }
  // A Postgres error leaves the client usable: the next call on the same two-connection pool works.
  assert.equal((await sql({ query: "select * from no_such_table" })).isError, true);
  assert.equal((await sql({ query: "select count(*)::int as n from sql_probe" })).structuredContent.rows[0].n, 5);
});

test("the guardrail: one reading statement, quotes and comments understood", () => {
  for (const ok of ["select 1", "  SELECT 1;  -- done", "with a as (select 1) select * from a", "explain select 1", "values (1)", "show statement_timeout",
    "select ';' as semi", "select $$;$$, $tag$ ; drop $tag$", "select \"a;b\" from (select 1 as \"a;b\") t", "/* x /* nested */ */ select E'it\\'s;'"]) {
    assert.equal(statementProblem(ok), undefined, ok);
  }
  for (const bad of ["", "-- only a comment", "delete from t", "select 1; select 2", "select 1;;", "copy t to stdout", "begin", "select 'open", "(select 1)"]) {
    assert.ok(statementProblem(bad), bad);
  }
});
