/**
 * The ops MCP's `sql` tool (src/ops/mcp.ts): one read-only statement against production Postgres, for the team's
 * operators instead of database URLs on their laptops.
 *
 * Three layers keep it read-only, and only the first is the security boundary:
 * 1. the pool is a separate login granted only pg_read_all_data and pg_read_all_stats (Hyperdrive OPS_SQL_HYPERDRIVE,
 *    cloudflare-worker/src/worker-node.ts): it cannot write, whatever the text says;
 * 2. the statement runs in `BEGIN READ ONLY` with statement, lock and idle timeouts, always rolled back, through the
 *    extended protocol, so Postgres itself refuses a second statement;
 * 3. `statementProblem` refuses, before anything is sent, all but a single statement starting with a reading keyword.
 *    It is a guardrail for honest mistakes (a pasted migration, a stray `delete`), not a parser: never rely on it alone.
 *
 * Rows are fetched through a portal capped at max_rows + 1, so a `select *` of a big table never loads into memory, and
 * the answer is cut at ~256 KB. Secret-looking columns are redacted whole, by the output name and by the table column a
 * result column is read from (so `select token as t` is redacted too); every other string goes through `redactSecrets`.
 * A value computed from a secret column (`token || ''`) has no source column: only the login's grants can stop that. The audit (ops_events `ops_sql`) is the caller's, on the main read-write pool: this login can't write it.
 */

import pg from "pg";
import type { Db } from "../db.ts";
import { ApiError } from "../api/http.ts";
import { redactSecrets } from "./events.ts";

/** What a statement may start with (after comments and whitespace). */
const READING = new Set(["select", "with", "explain", "table", "values", "show"]);
/** Column (and JSON key) names whose values are never shown. */
export const SECRET_COLUMN = /(token|secret|password|passwd|api_?key|private|cipher|encrypted|session|cookie|credential|refresh|access_key|signature|hash)/i;
/** Table columns whose values are secret although their names aren't (`table.column`): a session row's id is its cookie. */
export const SECRET_SOURCE_COLUMNS: ReadonlySet<string> = new Set(["sessions.id"]);
/** The answer's cap, in JSON characters: trailing rows past it are dropped (truncated). */
export const SQL_RESULT_CHARS = 256 * 1024;
/** One value's cap, so a single huge text or bytea can't take the whole answer. */
const VALUE_CHARS = 16_000;

/**
 * Why a query isn't one reading statement, or undefined. Skips comments (nested block comments too), quoted strings
 * (with E'' backslash escapes), quoted identifiers and dollar quotes, so a `;` inside them is fine; one trailing `;`
 * is allowed. Guardrail only (see the top of this file).
 */
export function statementProblem(query: string): string | undefined {
  const n = query.length;
  let first: string | undefined;
  let ended = false;
  let i = 0;
  while (i < n) {
    const c = query[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === "-" && query[i + 1] === "-") { const end = query.indexOf("\n", i); i = end < 0 ? n : end + 1; continue; }
    if (c === "/" && query[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth) {
        if (query.startsWith("/*", i)) { depth++; i += 2; } else if (query.startsWith("*/", i)) { depth--; i += 2; } else i++;
      }
      if (depth) return "An unterminated comment";
      continue;
    }
    if (ended) return "Only one statement: remove everything after the first `;`";
    if (c === ";") { ended = true; i++; continue; }
    if (first === undefined) {
      first = (/^[a-z_]+/i.exec(query.slice(i, i + 20))?.[0] ?? "").toLowerCase();
      if (!READING.has(first)) return `Only reading statements (${[...READING].join(", ")}); this one starts with ${JSON.stringify(query.slice(i, i + 20).split(/\s/)[0])}`;
    }
    if (c === "'") {
      const escapes = /[eE]/.test(query[i - 1] ?? "") && !/[a-zA-Z0-9_$]/.test(query[i - 2] ?? "");
      i++;
      while (i < n) {
        if (escapes && query[i] === "\\") { i += 2; continue; }
        if (query[i] === "'") { if (query[i + 1] === "'") { i += 2; continue; } break; }
        i++;
      }
      if (i >= n) return "An unterminated string";
      i++;
      continue;
    }
    if (c === "\"") {
      i++;
      while (i < n && !(query[i] === "\"" && query[i + 1] !== "\"")) i += query[i] === "\"" ? 2 : 1;
      if (i >= n) return "An unterminated quoted name";
      i++;
      continue;
    }
    if (c === "$" && !/[a-zA-Z0-9_]/.test(query[i - 1] ?? "")) {
      const tag = /^\$(?:[a-zA-Z_][a-zA-Z0-9_]*)?\$/.exec(query.slice(i, i + 70))?.[0];
      if (tag) {
        const end = query.indexOf(tag, i + tag.length);
        if (end < 0) return "An unterminated dollar quote";
        i = end + tag.length;
        continue;
      }
    }
    i++;
  }
  return first === undefined ? "An empty statement" : undefined;
}

/** A value as JSON can carry it, secrets in strings removed and object keys that name secrets redacted. */
function plain(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const text = redactSecrets(value.length > VALUE_CHARS + 512 ? value.slice(0, VALUE_CHARS + 512) : value, { keepEmails: true });
    return value.length > VALUE_CHARS ? `${text.slice(0, VALUE_CHARS)}…[cut: ${value.length} chars]` : text;
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "boolean") return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "invalid date" : value.toISOString();
  if (value instanceof Uint8Array) {
    const hex = Array.from(value.subarray(0, VALUE_CHARS / 2), byte => byte.toString(16).padStart(2, "0")).join("");
    return value.length > VALUE_CHARS / 2 ? `\\x${hex}…[cut: ${value.length} bytes]` : `\\x${hex}`;
  }
  if (depth >= 8) return "[nested too deep]";
  if (Array.isArray(value)) return value.map(entry => plain(entry, depth + 1));
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, SECRET_COLUMN.test(key) && entry !== null ? "[redacted]" : plain(entry, depth + 1)]));
  }
  return String(value);
}

/**
 * A query whose portal stops at `rows` rows: where pg's own Query would ask for the next page on PortalSuspended, this
 * one notes that more rows were there and ends with Sync (the transaction stays open; ROLLBACK closes the portal).
 * A row cap means pg sends no Sync up front, so on the server's error this one sends it, as pg-cursor does: otherwise
 * Postgres would ignore everything (the ROLLBACK too) until one came.
 */
class CappedQuery extends pg.Query {
  suspended = false;
  private ready = false;
  handlePortalSuspended(connection: { sync(): void }) {
    this.suspended = true;
    connection.sync();
  }
  handleReadyForQuery(connection: unknown) {
    this.ready = true;
    (pg.Query.prototype as unknown as { handleReadyForQuery(connection: unknown): void }).handleReadyForQuery.call(this, connection);
  }
  handleError(error: Error, connection: { sync(): void }) {
    // Not for a row pg couldn't parse, which it reports at ReadyForQuery: a Sync then would answer the next query's.
    if (!this.ready) connection.sync();
    (pg.Query.prototype as unknown as { handleError(error: Error, connection: unknown): void }).handleError.call(this, error, connection);
  }
}

/**
 * The table column each result field is read from, by the field's table and column OIDs (undefined for a computed
 * one). Looked up in the same read-only transaction, after the rows: an alias can rename a column, not change these.
 */
async function sourceColumns(client: pg.PoolClient, fields: readonly pg.FieldDef[]): Promise<Array<{ table: string; column: string } | undefined>> {
  const read = fields.map(field => field.tableID > 0 && field.columnID > 0);
  if (!read.some(Boolean)) return fields.map(() => undefined);
  const tables = fields.map(field => field.tableID), columns = fields.map(field => field.columnID);
  const { rows } = await client.query<{ t: string; c: number; relname: string; attname: string }>(
    `select a.attrelid::int8::text as t, a.attnum::int as c, r.relname, a.attname
       from pg_catalog.pg_attribute a join pg_catalog.pg_class r on r.oid = a.attrelid
       join unnest($1::int8[], $2::int4[]) as f(t, c) on a.attrelid = f.t::oid and a.attnum = f.c`, [tables, columns]);
  const named = new Map(rows.map(row => [`${row.t}:${row.c}`, { table: row.relname, column: row.attname }]));
  return fields.map((field, index) => read[index] ? named.get(`${field.tableID}:${field.columnID}`) : undefined);
}

export interface SqlResult extends Record<string, unknown> {
  columns: string[];
  rows: Record<string, unknown>[];
  row_count_returned: number;
  truncated: boolean;
  redacted_columns: string[];
  ms: number;
}

/**
 * Run one reading statement on `db` (the read-only login's pool), as the top of this file says. Throws ApiError 400
 * for a statement the guardrail refuses (before connecting), and Postgres's error for one it refuses.
 */
export async function runReadOnlySql(db: Db, query: string, maxRows: number): Promise<SqlResult> {
  const problem = statementProblem(query);
  if (problem) throw new ApiError(400, "invalid_request", problem);
  const client = await db.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = '20s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '30s'");
    const started = Date.now();
    // Extended protocol (a row cap implies it): Postgres refuses more than one statement in it.
    let capped!: CappedQuery;
    const result = await new Promise<pg.QueryArrayResult | undefined>((resolve, reject) => {
      capped = new CappedQuery({ text: query, values: [], rowMode: "array", rows: maxRows + 1 } as pg.QueryConfig,
        (error, res) => error ? reject(error) : resolve(res as unknown as pg.QueryArrayResult | undefined));
      client.query(capped);
    });
    const ms = Date.now() - started;
    const fields = result?.fields ?? [];
    const seen = new Map<string, number>();
    const columns = fields.map(field => {
      const times = (seen.get(field.name) ?? 0) + 1;
      seen.set(field.name, times);
      return times === 1 ? field.name : `${field.name}_${times}`;
    });
    const sources = await sourceColumns(client, fields);
    const secret = fields.map((field, index) => {
      if (SECRET_COLUMN.test(field.name)) return true;
      const source = sources[index];
      return source !== undefined && (SECRET_COLUMN.test(source.column) || SECRET_SOURCE_COLUMNS.has(`${source.table}.${source.column}`));
    });
    const rows: Record<string, unknown>[] = [];
    let truncated = capped.suspended || (result?.rows?.length ?? 0) > maxRows;
    let chars = JSON.stringify(columns).length + 200;
    for (const raw of (result?.rows ?? []).slice(0, maxRows)) {
      const row = Object.fromEntries(columns.map((column, index) => [column, secret[index] && raw[index] !== null ? "[redacted]" : plain(raw[index])]));
      chars += JSON.stringify(row).length + 1;
      if (chars > SQL_RESULT_CHARS) { truncated = true; break; }
      rows.push(row);
    }
    return { columns, rows, row_count_returned: rows.length, truncated, redacted_columns: columns.filter((_, index) => secret[index]), ms };
  } finally {
    // Always rolled back, whatever happened; a client that can't roll back is dropped, not reused.
    await client.query("ROLLBACK").catch((error: Error) => { broken = error; });
    client.release(broken ?? false);
  }
}
