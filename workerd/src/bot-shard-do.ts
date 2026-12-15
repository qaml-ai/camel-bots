// SQLite-backed BotShardDO Durable Object for camel-bots on workerd.
//
// Features:
// - WebSocket `/v1/exec` upgrades running QuickJS-NG WASM (`attachExecWebSocket`)
// - Native SQLite mode (`?nativeSql=1`): intercepts `sql_exec`, `sql_query`, `sql_begin`,
//   `sql_commit`, `sql_rollback` directly against `this.ctx.storage.sql`, forwarding all other
//   tools (`discord_*`, `ai`, `fetch`, `files_*`, etc.) over the WebSocket to the trusted host
// - Event-scoped atomic staging + `storage.transactionSync()` dry-run validation & single atomic
//   commit (avoids `workerd`'s `storage.transaction()` output-gate deadlock on WebSocket tool RPCs
//   and 30-second `blockConcurrencyWhile` DO reset timeout while preserving 100% event-level
//   rollback, nested `ctx.sql.transaction()` savepoints, and read-your-own-writes consistency)
// - Per-shard JS async turn queue serializing write events and admin mutations cleanly
// - Enforces 400 MiB storage cap via `this.ctx.storage.sql.databaseSize` (matching LocalDatabase)
// - Full SQL guard parity with `native/sqlite-guard/guard.c` & `src/storage/sql-text.ts`
// - Handles `$bytes` (base64 <-> ArrayBuffer/Uint8Array) and exact 64-bit `$bigint` encoding
// - Trusted HTTP management endpoints:
//   GET    /v1/shards/:id
//   DELETE /v1/shards/:id
//   POST   /v1/shards/:id/sql
//   POST   /v1/shards/:id/migrate
//   POST   /v1/shards/:id/export
//   POST   /v1/shards/:id/import

import { DurableObject } from "cloudflare:workers";
import { checkStorageCeiling, DEFAULT_MAX_STORAGE_BYTES, parsePositiveInt, ShardQuotaTracker, SQLITE_CAP_ENFORCEMENT, type QuotaCheckOptions } from "./shard-quota.ts";
import { attachExecWebSocket, type ExecuteResult } from "./quickjs-engine.ts";

export interface BotShardEnv {
  BOT_SHARD_DO: DurableObjectNamespace<BotShardDO>;
  WORKERD_AUTH_TOKEN?: string;
  BOT_EVENTS_AE?: AnalyticsEngineDataset;
  /** Optional Cloudflare R2 bucket holding gzipped dormant shard archives (`shard-archive/<shardId>.json.gz`) for lazy on-demand hydration. */
  SHARD_ARCHIVE_R2?: R2Bucket;
  /** When "1", execute bare writes directly (1x) instead of O(N^2) runDry replays; explicit ctx.sql.transaction() still stages & rolls back. */
  WORKERD_DIRECT_WRITES?: string;
  /**
   * When "1", delivery receipts live in a WITHOUT ROWID `_camel_deliveries` with no `at` index (1 row written per
   * receipt instead of 3); a shard's rowid table is converted the first time it records one. Turn it on only after
   * the control plane runs the shape-agnostic prune (`id in (...)`), since an older one prunes by `rowid`.
   */
  WORKERD_COMPACT_DELIVERIES?: string;
  /** Optional hard per-shard daily SQLite rowsWritten cap (0 or unset = unlimited). */
  WORKERD_DAILY_MAX_ROWS_WRITTEN?: string;
  /** Optional hard per-shard daily SQLite rowsRead cap (0 or unset = unlimited). */
  WORKERD_DAILY_MAX_ROWS_READ?: string;
  /** Optional per-event SQLite rowsRead guard (0 or unset = unlimited). */
  WORKERD_EVENT_MAX_ROWS_READ?: string;
}

export { DEFAULT_MAX_STORAGE_BYTES };
const MAX_TRANSACTIONS = 16;
const MAX_ROWS = 10_000;
const MAX_RESULT_BYTES = 4 * 1024 * 1024;
const SLOW_TURN_MS = 10_000;
const READ_ONLY_REFUSAL = "data handlers only read; do this in a method";
const OUT_OF_ORDER =
  "ctx.sql: a transaction ended out of order (two ran side by side, or one wasn't awaited), so this event's writes are undone: run transactions one after another, each awaited";

const TEXT_ENCODER = new TextEncoder();

// ============================================================================
// Pure-JS incremental SHA-256 (FIPS 180-4) — O(1) memory & synchronous for transactionSync
// ============================================================================
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

class Sha256 {
  private readonly h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private readonly buf = new Uint8Array(64);
  private readonly w = new Uint32Array(64);
  private bufLen = 0;
  private totalBytes = 0;

  update(data: Uint8Array | string): this {
    const bytes = typeof data === "string" ? TEXT_ENCODER.encode(data) : data;
    this.totalBytes += bytes.length;
    let offset = 0;
    if (this.bufLen > 0) {
      const need = Math.min(64 - this.bufLen, bytes.length);
      this.buf.set(bytes.subarray(0, need), this.bufLen);
      this.bufLen += need;
      offset += need;
      if (this.bufLen === 64) {
        this.compress(this.buf, 0);
        this.bufLen = 0;
      }
    }
    while (offset + 64 <= bytes.length) {
      this.compress(bytes, offset);
      offset += 64;
    }
    if (offset < bytes.length) {
      this.buf.set(bytes.subarray(offset), 0);
      this.bufLen = bytes.length - offset;
    }
    return this;
  }

  private compress(block: Uint8Array, off: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] = ((block[j]! << 24) | (block[j + 1]! << 16) | (block[j + 2]! << 8) | block[j + 3]!) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
      const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = this.h[0]!;
    let b = this.h[1]!;
    let c = this.h[2]!;
    let d = this.h[3]!;
    let e = this.h[4]!;
    let f = this.h[5]!;
    let g = this.h[6]!;
    let hh = this.h[7]!;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    this.h[0] = (this.h[0]! + a) >>> 0;
    this.h[1] = (this.h[1]! + b) >>> 0;
    this.h[2] = (this.h[2]! + c) >>> 0;
    this.h[3] = (this.h[3]! + d) >>> 0;
    this.h[4] = (this.h[4]! + e) >>> 0;
    this.h[5] = (this.h[5]! + f) >>> 0;
    this.h[6] = (this.h[6]! + g) >>> 0;
    this.h[7] = (this.h[7]! + hh) >>> 0;
  }

  digestHex(): string {
    const bitLenHi = Math.floor(this.totalBytes / 0x20000000) >>> 0;
    const bitLenLo = (this.totalBytes * 8) >>> 0;
    this.buf[this.bufLen++] = 0x80;
    if (this.bufLen > 56) {
      this.buf.fill(0, this.bufLen, 64);
      this.compress(this.buf, 0);
      this.bufLen = 0;
    }
    this.buf.fill(0, this.bufLen, 56);
    this.buf[56] = (bitLenHi >>> 24) & 0xff;
    this.buf[57] = (bitLenHi >>> 16) & 0xff;
    this.buf[58] = (bitLenHi >>> 8) & 0xff;
    this.buf[59] = bitLenHi & 0xff;
    this.buf[60] = (bitLenLo >>> 24) & 0xff;
    this.buf[61] = (bitLenLo >>> 16) & 0xff;
    this.buf[62] = (bitLenLo >>> 8) & 0xff;
    this.buf[63] = bitLenLo & 0xff;
    this.compress(this.buf, 0);
    let hex = "";
    for (let i = 0; i < 8; i++) {
      hex += this.h[i]!.toString(16).padStart(8, "0");
    }
    return hex;
  }
}

function sha256Hex(text: string): string {
  return new Sha256().update(text).digestHex();
}

// ============================================================================
// Base64 helpers (zero Node.js Buffer dependency)
// ============================================================================
const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < 64; i++) B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i;

export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const len = bytes.length;
  for (let start = 0; start < len; start += 3072) {
    const end = Math.min(start + 3072, len);
    const chunk: string[] = [];
    for (let i = start; i < end; i += 3) {
      const b0 = bytes[i]!;
      const has1 = i + 1 < end;
      const has2 = i + 2 < end;
      const b1 = has1 ? bytes[i + 1]! : 0;
      const b2 = has2 ? bytes[i + 2]! : 0;
      const n = (b0 << 16) | (b1 << 8) | b2;
      chunk.push(
        B64_CHARS[(n >> 18) & 63]!,
        B64_CHARS[(n >> 12) & 63]!,
        has1 ? B64_CHARS[(n >> 6) & 63]! : "=",
        has2 ? B64_CHARS[n & 63]! : "=",
      );
    }
    parts.push(chunk.join(""));
  }
  return parts.join("");
}

export function base64ToBytes(str: string): Uint8Array {
  const clean = str.replace(/[\t\n\f\r ]+/g, "");
  if (clean.length === 0) return new Uint8Array(0);
  let pad = 0;
  let body = clean;
  if (body.endsWith("==")) {
    pad = 2;
    body = body.slice(0, -2);
  } else if (body.endsWith("=")) {
    pad = 1;
    body = body.slice(0, -1);
  } else if (body.length % 4 === 2) {
    pad = 2;
  } else if (body.length % 4 === 3) {
    pad = 1;
  } else if (body.length % 4 === 1) {
    throw new TypeError("Invalid base64 string");
  }
  const outLen = ((body.length + pad) / 4) * 3 - pad;
  const out = new Uint8Array(outLen);
  let o = 0;
  for (let i = 0; i < body.length; i += 4) {
    const c0 = body.charCodeAt(i);
    const c1 = body.charCodeAt(i + 1);
    const v0 = c0 < 128 ? B64_LOOKUP[c0]! : -1;
    const v1 = c1 < 128 ? B64_LOOKUP[c1]! : -1;
    const has2 = i + 2 < body.length;
    const has3 = i + 3 < body.length;
    const v2 = has2 ? (body.charCodeAt(i + 2) < 128 ? B64_LOOKUP[body.charCodeAt(i + 2)]! : -1) : 0;
    const v3 = has3 ? (body.charCodeAt(i + 3) < 128 ? B64_LOOKUP[body.charCodeAt(i + 3)]! : -1) : 0;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) throw new TypeError("Invalid base64 character");
    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (o < outLen) out[o++] = (n >> 16) & 255;
    if (o < outLen) out[o++] = (n >> 8) & 255;
    if (o < outLen) out[o++] = n & 255;
  }
  return out;
}

// ============================================================================
// SQL statement tokenizer, splitter & full guard (parity with guard.c + sql-text.ts)
// ============================================================================
interface SqlToken {
  kind: "word" | "ident" | "string" | "punct";
  raw: string;
  upper: string;
  start: number;
  end: number;
}

function tokenizeSql(sql: string): SqlToken[] {
  const out: SqlToken[] = [];
  let index = 0;
  while (index < sql.length) {
    const char = sql[index]!;
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    if (char === "-" && sql[index + 1] === "-") {
      const end = sql.indexOf("\n", index);
      index = end < 0 ? sql.length : end + 1;
      continue;
    }
    if (char === "/" && sql[index + 1] === "*") {
      const end = sql.indexOf("*/", index + 2);
      index = end < 0 ? sql.length : end + 2;
      continue;
    }
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      const start = index;
      const close = char === "[" ? "]" : char;
      let end = index + 1;
      let inner = "";
      for (;;) {
        const next = sql.indexOf(close, end);
        if (next < 0) {
          inner += sql.slice(end);
          end = sql.length;
          break;
        }
        inner += sql.slice(end, next);
        if (close !== "]" && sql[next + 1] === close) {
          inner += close;
          end = next + 2;
          continue;
        }
        end = next + 1;
        break;
      }
      if (char === "'") {
        out.push({ kind: "string", raw: inner, upper: inner.toUpperCase(), start, end });
      } else {
        out.push({ kind: "ident", raw: inner, upper: inner.toUpperCase(), start, end });
      }
      index = end;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(char)) {
      const start = index;
      let end = index + 1;
      while (end < sql.length && /[A-Za-z0-9_$]/.test(sql[end]!)) end++;
      const raw = sql.slice(start, end);
      out.push({ kind: "word", raw, upper: raw.toUpperCase(), start, end });
      index = end;
      continue;
    }
    out.push({ kind: "punct", raw: char, upper: char, start: index, end: index + 1 });
    index++;
  }
  return out;
}

/**
 * Splits a multi-statement SQL migration script into individual statements, preserving
 * trigger bodies (`BEGIN ... END`) and `CASE ... END` expressions without splitting on inner `;`.
 */
export function splitSqlStatements(script: string): string[] {
  const tokens = tokenizeSql(script);
  const statements: string[] = [];
  let startOffset = 0;
  let depth = 0;
  let hasContent = false;

  for (const tok of tokens) {
    if (tok.kind === "word" && (tok.upper === "BEGIN" || tok.upper === "CASE")) {
      depth++;
      hasContent = true;
    } else if (tok.kind === "word" && tok.upper === "END") {
      depth = Math.max(0, depth - 1);
      hasContent = true;
    } else if (tok.kind === "punct" && tok.raw === ";" && depth === 0) {
      if (hasContent) {
        const stmt = script.slice(startOffset, tok.start).trim();
        if (stmt) statements.push(stmt);
      }
      startOffset = tok.end;
      hasContent = false;
    } else {
      hasContent = true;
    }
  }
  if (hasContent) {
    const tail = script.slice(startOffset).trim();
    if (tail) statements.push(tail);
  }
  return statements;
}

const HOST_TABLES = new Set([
  "_camel_deliveries",
  "_camel_page_calls",
  "_camel_migrations",
  "_camel_quota",
]);

// Exact read-only PRAGMA allowlist from native/sqlite-guard/guard.c
const PRAGMAS_WITH_ARGUMENT = new Set([
  "table_info",
  "table_xinfo",
  "table_list",
  "index_list",
  "index_info",
  "index_xinfo",
  "foreign_key_list",
  "foreign_key_check",
  "integrity_check",
  "quick_check",
]);

const PRAGMAS_WITHOUT_ARGUMENT = new Set([
  "page_count",
  "page_size",
  "max_page_count",
  "freelist_count",
  "user_version",
  "schema_version",
  "data_version",
  "collation_list",
  "function_list",
  "pragma_list",
]);

const FORBIDDEN_KEYWORDS = new Set([
  "ATTACH",
  "DETACH",
  "VACUUM",
  "ANALYZE",
  "REINDEX",
]);

const WRITE_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "CREATE",
  "DROP",
  "ALTER",
  "VACUUM",
  "REINDEX",
  "ATTACH",
  "DETACH",
  "PRAGMA",
  "BEGIN",
  "COMMIT",
  "END",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
]);

const TX_CONTROL_KEYWORDS = new Set([
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
  "END",
]);

function isNameToken(t: SqlToken | undefined): t is SqlToken {
  return !!t && (t.kind === "word" || t.kind === "ident");
}

// SQLite accepts single-quoted string literals in table/schema/object-name positions
// (e.g. `DELETE FROM '_camel_deliveries'`, `CREATE TABLE 'temp'.t ...`), so qualified-name
// checks MUST unquote and inspect `string` tokens too.
function isObjectNameToken(t: SqlToken | undefined): t is SqlToken {
  return !!t && (t.kind === "word" || t.kind === "ident" || t.kind === "string");
}

function readQualifiedName(
  tokens: SqlToken[],
  idx: number,
): { schema: string | null; name: string; nextIdx: number } | null {
  const first = tokens[idx];
  if (!isObjectNameToken(first)) return null;
  if (tokens[idx + 1]?.kind === "punct" && tokens[idx + 1]?.raw === "." && isObjectNameToken(tokens[idx + 2])) {
    return { schema: first.raw, name: tokens[idx + 2]!.raw, nextIdx: idx + 3 };
  }
  return { schema: null, name: first.raw, nextIdx: idx + 1 };
}

/**
 * Old module cleanup can reach a server that never had that module's tables. Only a plain DELETE,
 * optionally filtered by one column = literal, can be empty work there. Other SQL must still fail:
 * a missing input to a subquery, function or trigger is not an absent cleanup target.
 */
function missingMigrationCleanupTarget(statement: string, error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error);
  const missing = /^no such table: (.+?)(?:: SQLITE_ERROR)?$/i.exec(message);
  if (!missing) return null;
  const tokens = tokenizeSql(statement);
  if (tokens[0]?.kind !== "word" || tokens[0].upper !== "DELETE"
    || tokens[1]?.kind !== "word" || tokens[1].upper !== "FROM") return null;
  const target = readQualifiedName(tokens, 2);
  if (!target || (target.schema !== null && target.schema.toLowerCase() !== "main")) return null;
  const named = target.schema ? `${target.schema}.${target.name}` : target.name;
  if (missing[1]!.toLowerCase() !== named.toLowerCase()) return null;
  const rest = tokens.slice(target.nextIdx);
  if (rest.length) {
    if (rest[0]?.kind !== "word" || rest[0].upper !== "WHERE" || !isNameToken(rest[1])
      || rest[2]?.raw !== "=" || rest.length !== 4) return null;
    const value = rest[3]!;
    if (value.kind !== "string" && !(value.kind === "word" && /^(?:[0-9]+|NULL|TRUE|FALSE)$/i.test(value.raw))) return null;
  }
  return target.name;
}

function assertNotHostTable(name: string): void {
  const lower = name.toLowerCase();
  if (HOST_TABLES.has(lower) || lower.startsWith("_camel_")) {
    throw new Error(`Not allowed: cannot modify host table ${name}`);
  }
}

function assertNotTempSchema(schema: string | null): void {
  if (schema && (schema.toLowerCase() === "temp" || schema.toLowerCase() === "temporary")) {
    throw new Error("Not allowed: temporary objects are not permitted");
  }
}

function checkPragmaTokens(tokens: SqlToken[], startIdx: number): void {
  const q = readQualifiedName(tokens, startIdx + 1);
  if (!q) {
    throw new Error("Not allowed: invalid PRAGMA statement");
  }
  if (q.schema && q.schema.toLowerCase() !== "main") {
    throw new Error(`Not allowed: PRAGMA on schema ${q.schema} is not permitted`);
  }
  const pragmaName = q.name.toLowerCase();
  const rest = tokens.slice(q.nextIdx);
  // Any `=` assignment is always forbidden (read-only PRAGMAs only).
  if (rest.some((t) => t.kind === "punct" && t.raw === "=")) {
    throw new Error(`Not allowed: PRAGMA ${q.name} cannot be assigned`);
  }
  const hasArg = rest.length > 0;
  if (PRAGMAS_WITH_ARGUMENT.has(pragmaName)) {
    return;
  }
  if (PRAGMAS_WITHOUT_ARGUMENT.has(pragmaName)) {
    if (hasArg) {
      throw new Error(`Not allowed: PRAGMA ${q.name} does not accept arguments`);
    }
    return;
  }
  throw new Error(`Not allowed: PRAGMA ${q.name} is not permitted`);
}

function effectiveStatementHeadIdx(tokens: SqlToken[], startIdx: number): number {
  let idx = startIdx;
  if (tokens[idx]?.kind === "word" && tokens[idx]!.upper === "EXPLAIN") {
    idx +=
      tokens[idx + 1]?.kind === "word" &&
      tokens[idx + 1]!.upper === "QUERY" &&
      tokens[idx + 2]?.kind === "word" &&
      tokens[idx + 2]!.upper === "PLAN"
        ? 3
        : 1;
  }
  return idx;
}

function assertNotForbiddenStatementStart(tokens: SqlToken[], startIdx: number): void {
  const head = tokens[effectiveStatementHeadIdx(tokens, startIdx)];
  if (head?.kind === "word" && FORBIDDEN_KEYWORDS.has(head.upper)) {
    throw new Error(`Not allowed: ${head.upper} is not permitted`);
  }
}

function checkUntrustedRestrictions(tokens: SqlToken[]): void {
  // 1. Block load_extension(...) function calls anywhere in the statement.
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (
      isNameToken(tok) &&
      tok.upper === "LOAD_EXTENSION" &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.raw === "("
    ) {
      throw new Error("Not allowed: load_extension is not permitted");
    }
  }

  // Locate effective statement start (skipping EXPLAIN [QUERY PLAN]) and block forbidden
  // statement-leading commands (ATTACH, DETACH, VACUUM, ANALYZE, REINDEX) without false-positiving
  // on ordinary column/table/alias identifiers like `attach` or `analyze`.
  const headIdx = effectiveStatementHeadIdx(tokens, 0);
  const head = tokens[headIdx];
  assertNotForbiddenStatementStart(tokens, 0);

  // 2. PRAGMA allowlist
  if (head?.kind === "word" && head.upper === "PRAGMA") {
    checkPragmaTokens(tokens, headIdx);
    return;
  }

  // 3. CREATE restrictions: TEMP/TEMPORARY, VIRTUAL TABLE, CREATE TABLE ... AS SELECT,
  //    and forbidden commands at statement starts inside CREATE TRIGGER ... BEGIN ... END bodies.
  if (head?.kind === "word" && head.upper === "CREATE") {
    const second = tokens[headIdx + 1];
    if (second?.kind === "word" && (second.upper === "TEMP" || second.upper === "TEMPORARY")) {
      throw new Error("Not allowed: temporary objects are not permitted");
    }
    if (second?.kind === "word" && second.upper === "VIRTUAL") {
      throw new Error("Not allowed: CREATE VIRTUAL TABLE is not permitted");
    }
    const isCreateTable =
      (second?.kind === "word" && second.upper === "TABLE") ||
      (tokens[headIdx + 2]?.kind === "word" && tokens[headIdx + 2]!.upper === "TABLE");
    if (isCreateTable) {
      let paren = 0;
      for (let i = headIdx; i < tokens.length; i++) {
        const t = tokens[i]!;
        if (t.kind === "punct" && t.raw === "(") paren++;
        else if (t.kind === "punct" && t.raw === ")") paren--;
        else if (t.kind === "word" && t.upper === "AS" && paren === 0) {
          throw new Error(
            "CREATE TABLE ... AS SELECT is not supported: create the table, then INSERT ... SELECT into it",
          );
        }
      }
    }
    const isCreateTrigger =
      (second?.kind === "word" && second.upper === "TRIGGER") ||
      (tokens[headIdx + 2]?.kind === "word" && tokens[headIdx + 2]!.upper === "TRIGGER");
    if (isCreateTrigger) {
      let inBody = false;
      let caseDepth = 0;
      for (let i = headIdx + 1; i < tokens.length; i++) {
        const t = tokens[i]!;
        if (!inBody) {
          if (t.kind === "word" && t.upper === "BEGIN") {
            inBody = true;
            assertNotForbiddenStatementStart(tokens, i + 1);
          }
          continue;
        }
        if (t.kind === "word" && t.upper === "CASE") {
          caseDepth++;
        } else if (t.kind === "word" && t.upper === "END") {
          if (caseDepth > 0) caseDepth--;
          else inBody = false;
        } else if (t.kind === "punct" && t.raw === ";" && caseDepth === 0) {
          const next = tokens[i + 1];
          if (next && !(next.kind === "word" && next.upper === "END")) {
            assertNotForbiddenStatementStart(tokens, i + 1);
          }
        }
      }
    }
  }

  // 4. Host table write/DDL protection & temp schema qualifier check across entire token stream
  //    (covers top-level DML/DDL, WITH ... DML, and trigger bodies!).
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== "word") continue;

    // INSERT [OR <conflict>] INTO [schema.]<table>
    if (tok.upper === "INSERT") {
      let j = i + 1;
      if (tokens[j]?.kind === "word" && tokens[j]!.upper === "OR") j += 2;
      if (tokens[j]?.kind === "word" && tokens[j]!.upper === "INTO") {
        const q = readQualifiedName(tokens, j + 1);
        if (q) {
          assertNotTempSchema(q.schema);
          assertNotHostTable(q.name);
        }
      }
      continue;
    }

    // REPLACE INTO [schema.]<table>
    if (tok.upper === "REPLACE" && tokens[i + 1]?.kind === "word" && tokens[i + 1]!.upper === "INTO") {
      const q = readQualifiedName(tokens, i + 2);
      if (q) {
        assertNotTempSchema(q.schema);
        assertNotHostTable(q.name);
      }
      continue;
    }

    // UPDATE [OR <conflict>] [schema.]<table> (skip `ON CONFLICT ... DO UPDATE SET` where UPDATE is followed by SET)
    if (tok.upper === "UPDATE") {
      let j = i + 1;
      if (tokens[j]?.kind === "word" && tokens[j]!.upper === "OR") j += 2;
      if (tokens[j]?.kind === "word" && tokens[j]!.upper === "SET") continue;
      // Skip `BEFORE/AFTER/INSTEAD OF UPDATE OF/ON` in trigger headers (handled by CREATE TRIGGER below)
      if (
        tokens[j]?.kind === "word" &&
        (tokens[j]!.upper === "ON" || tokens[j]!.upper === "OF")
      ) {
        continue;
      }
      const q = readQualifiedName(tokens, j);
      if (q) {
        assertNotTempSchema(q.schema);
        assertNotHostTable(q.name);
      }
      continue;
    }

    // DELETE FROM [schema.]<table>
    if (tok.upper === "DELETE" && tokens[i + 1]?.kind === "word" && tokens[i + 1]!.upper === "FROM") {
      const q = readQualifiedName(tokens, i + 2);
      if (q) {
        assertNotTempSchema(q.schema);
        assertNotHostTable(q.name);
      }
      continue;
    }

    // DROP TABLE|VIEW|INDEX|TRIGGER [IF EXISTS] [schema.]<name>
    if (tok.upper === "DROP") {
      let j = i + 1;
      if (
        tokens[j]?.kind === "word" &&
        (tokens[j]!.upper === "TABLE" ||
          tokens[j]!.upper === "VIEW" ||
          tokens[j]!.upper === "INDEX" ||
          tokens[j]!.upper === "TRIGGER")
      ) {
        j++;
        if (
          tokens[j]?.kind === "word" &&
          tokens[j]!.upper === "IF" &&
          tokens[j + 1]?.kind === "word" &&
          tokens[j + 1]!.upper === "EXISTS"
        ) {
          j += 2;
        }
        const q = readQualifiedName(tokens, j);
        if (q) {
          assertNotTempSchema(q.schema);
          assertNotHostTable(q.name);
        }
      }
      continue;
    }

    // ALTER TABLE [schema.]<table> ... [RENAME TO <newname>]
    if (tok.upper === "ALTER" && tokens[i + 1]?.kind === "word" && tokens[i + 1]!.upper === "TABLE") {
      const q = readQualifiedName(tokens, i + 2);
      if (q) {
        assertNotTempSchema(q.schema);
        assertNotHostTable(q.name);
        // Also check RENAME TO <newname>
        for (let k = q.nextIdx; k < tokens.length; k++) {
          if (
            tokens[k]?.kind === "word" &&
            tokens[k]!.upper === "RENAME" &&
            tokens[k + 1]?.kind === "word" &&
            tokens[k + 1]!.upper === "TO"
          ) {
            const target = readQualifiedName(tokens, k + 2);
            if (target) {
              assertNotTempSchema(target.schema);
              assertNotHostTable(target.name);
            }
          }
        }
      }
      continue;
    }

    // CREATE [UNIQUE] TABLE|VIEW|INDEX|TRIGGER [IF NOT EXISTS] [schema.]<name> [ON <table>]
    if (tok.upper === "CREATE") {
      let j = i + 1;
      if (tokens[j]?.kind === "word" && tokens[j]!.upper === "UNIQUE") j++;
      const kindTok = tokens[j];
      if (
        kindTok?.kind === "word" &&
        (kindTok.upper === "TABLE" ||
          kindTok.upper === "VIEW" ||
          kindTok.upper === "INDEX" ||
          kindTok.upper === "TRIGGER")
      ) {
        j++;
        if (
          tokens[j]?.kind === "word" &&
          tokens[j]!.upper === "IF" &&
          tokens[j + 1]?.kind === "word" &&
          tokens[j + 1]!.upper === "NOT" &&
          tokens[j + 2]?.kind === "word" &&
          tokens[j + 2]!.upper === "EXISTS"
        ) {
          j += 3;
        }
        const q = readQualifiedName(tokens, j);
        if (q) {
          assertNotTempSchema(q.schema);
          assertNotHostTable(q.name);
          if (kindTok.upper === "INDEX") {
            if (tokens[q.nextIdx]?.kind === "word" && tokens[q.nextIdx]!.upper === "ON") {
              const tbl = readQualifiedName(tokens, q.nextIdx + 1);
              if (tbl) {
                assertNotTempSchema(tbl.schema);
                assertNotHostTable(tbl.name);
              }
            }
          } else if (kindTok.upper === "TRIGGER") {
            // Find `ON <table>` before `BEGIN`
            for (let k = q.nextIdx; k < tokens.length; k++) {
              if (tokens[k]?.kind === "word" && tokens[k]!.upper === "BEGIN") break;
              if (tokens[k]?.kind === "word" && tokens[k]!.upper === "ON") {
                const tbl = readQualifiedName(tokens, k + 1);
                if (tbl) {
                  assertNotTempSchema(tbl.schema);
                  assertNotHostTable(tbl.name);
                }
                break;
              }
            }
          }
        }
      }
      continue;
    }

    // Foreign key REFERENCES <table> inside CREATE TABLE / ALTER TABLE
    if (tok.upper === "REFERENCES") {
      const q = readQualifiedName(tokens, i + 1);
      if (q) {
        assertNotHostTable(q.name);
      }
      continue;
    }
  }
}

export function checkSqlStatement(
  sql: string,
  readOnly: boolean,
  opts: { trusted?: boolean; objectExists?: (type: string, name: string) => boolean } = {},
): { isWrite: boolean; isQuery: boolean; readOnlyNoop?: boolean } {
  if (typeof sql !== "string") throw new Error("SQL must be a string");
  const tokens = tokenizeSql(sql);
  while (tokens.at(-1)?.kind === "punct" && tokens.at(-1)?.raw === ";") tokens.pop();
  if (tokens.length === 0) throw new Error("Empty SQL");

  // Refuse multiple statements in one call.
  // Only `CREATE [TEMP|TEMPORARY] TRIGGER` (optionally prefixed with `EXPLAIN [QUERY PLAN]`)
  // can legally contain inner `;` tokens inside its single top-level `BEGIN ... END` body.
  const headIdx = effectiveStatementHeadIdx(tokens, 0);
  const isCreateTrigger =
    tokens[headIdx]?.kind === "word" &&
    tokens[headIdx]!.upper === "CREATE" &&
    ((tokens[headIdx + 1]?.kind === "word" && tokens[headIdx + 1]!.upper === "TRIGGER") ||
      (tokens[headIdx + 1]?.kind === "word" &&
        (tokens[headIdx + 1]!.upper === "TEMP" || tokens[headIdx + 1]!.upper === "TEMPORARY") &&
        tokens[headIdx + 2]?.kind === "word" &&
        tokens[headIdx + 2]!.upper === "TRIGGER"));
  if (!isCreateTrigger) {
    for (const tok of tokens) {
      if (tok.kind === "punct" && tok.raw === ";") {
        throw new Error("Run one statement per call");
      }
    }
  } else {
    let inTriggerBody = false;
    let triggerBodyClosed = false;
    let caseDepth = 0;
    let parenDepth = 0;
    for (const tok of tokens) {
      if (!inTriggerBody) {
        if (tok.kind === "punct" && tok.raw === "(") parenDepth++;
        else if (tok.kind === "punct" && tok.raw === ")") parenDepth = Math.max(0, parenDepth - 1);
        else if (!triggerBodyClosed && parenDepth === 0 && tok.kind === "word" && tok.upper === "BEGIN") {
          inTriggerBody = true;
        } else if (tok.kind === "punct" && tok.raw === ";") {
          throw new Error("Run one statement per call");
        }
      } else {
        if (tok.kind === "word" && tok.upper === "CASE") {
          caseDepth++;
        } else if (tok.kind === "word" && tok.upper === "END") {
          if (caseDepth > 0) caseDepth--;
          else {
            inTriggerBody = false;
            triggerBodyClosed = true;
          }
        } else if (tok.kind === "punct" && tok.raw === ";" && caseDepth > 0) {
          throw new Error("Run one statement per call");
        }
      }
    }
  }

  const first = tokens[0]!;
  if (first.kind === "word" && TX_CONTROL_KEYWORDS.has(first.upper)) {
    throw new Error("Use ctx.sql.transaction() instead of raw SQL transaction statements");
  }

  const trusted = opts.trusted === true;
  if (!trusted) {
    checkUntrustedRestrictions(tokens);
  }

  // Classify read vs write and query vs exec.
  let isWrite = false;
  let isQuery = false;
  const firstUpper = first.kind === "word" ? first.upper : "";
  const hasReturning = tokens.some((t) => t.kind === "word" && t.upper === "RETURNING");

  if (firstUpper === "SELECT" || firstUpper === "VALUES") {
    isWrite = false;
    isQuery = true;
  } else if (firstUpper === "PRAGMA") {
    if (!trusted) {
      // Already validated against read-only allowlist above.
      isWrite = false;
      isQuery = true;
    } else {
      const hasAssignment = tokens.some((t) => t.kind === "punct" && t.raw === "=");
      isWrite = hasAssignment;
      isQuery = !hasAssignment;
    }
  } else if (firstUpper === "WITH") {
    let paren = 0;
    for (const tok of tokens) {
      if (tok.kind === "punct" && tok.raw === "(") paren++;
      else if (tok.kind === "punct" && tok.raw === ")") paren = Math.max(0, paren - 1);
      else if (
        paren === 0 &&
        tok.kind === "word" &&
        (tok.upper === "INSERT" ||
          tok.upper === "UPDATE" ||
          tok.upper === "DELETE" ||
          tok.upper === "REPLACE")
      ) {
        isWrite = true;
        break;
      }
    }
    isQuery = !isWrite || hasReturning;
  } else if (firstUpper === "EXPLAIN") {
    const restStart =
      tokens[1]?.kind === "word" &&
      tokens[1].upper === "QUERY" &&
      tokens[2]?.kind === "word" &&
      tokens[2].upper === "PLAN"
        ? 3
        : 1;
    const restFirst = tokens[restStart]?.kind === "word" ? tokens[restStart]!.upper : "";
    isWrite =
      restStart >= tokens.length ||
      (restFirst !== "SELECT" && restFirst !== "VALUES" && restFirst !== "PRAGMA");
    isQuery = true;
  } else {
    isWrite = true;
    isQuery = hasReturning;
  }

  if (readOnly && isWrite) {
    // Match SQLite's `PRAGMA query_only = on`: `CREATE [UNIQUE] TABLE|INDEX|VIEW|TRIGGER IF NOT EXISTS <name>`
    // is a no-op when the object already exists (so shared ensureTables() helpers work in page data handlers).
    if (firstUpper === "CREATE" && opts.objectExists) {
      let j = 1;
      if (tokens[j]?.kind === "word" && tokens[j]!.upper === "UNIQUE") j++;
      const kindTok = tokens[j];
      if (
        kindTok?.kind === "word" &&
        (kindTok.upper === "TABLE" ||
          kindTok.upper === "INDEX" ||
          kindTok.upper === "VIEW" ||
          kindTok.upper === "TRIGGER") &&
        tokens[j + 1]?.kind === "word" &&
        tokens[j + 1]!.upper === "IF" &&
        tokens[j + 2]?.kind === "word" &&
        tokens[j + 2]!.upper === "NOT" &&
        tokens[j + 3]?.kind === "word" &&
        tokens[j + 3]!.upper === "EXISTS"
      ) {
        const q = readQualifiedName(tokens, j + 4);
        if (q && (!q.schema || q.schema.toLowerCase() === "main") && opts.objectExists(kindTok.upper.toLowerCase(), q.name)) {
          return { isWrite: false, isQuery: false, readOnlyNoop: true };
        }
      }
    }
    throw new Error(READ_ONLY_REFUSAL);
  }
  return { isWrite, isQuery };
}

// ============================================================================
// SQL parameter decoding ($bytes / $bigint) & row encoding matching prelude.js
// ============================================================================
type SqlParamValue = string | number | null | ArrayBuffer | Uint8Array | bigint;

function decodeSqlParam(value: unknown): SqlParamValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "bigint") return value;
  if (typeof value === "object" && !Array.isArray(value)) {
    const tagged = value as Record<string, unknown>;
    if (typeof tagged.$bigint === "string" && /^-?\d{1,20}$/.test(tagged.$bigint)) {
      const bi = BigInt(tagged.$bigint);
      if (bi >= BigInt(Number.MIN_SAFE_INTEGER) && bi <= BigInt(Number.MAX_SAFE_INTEGER)) {
        return Number(bi);
      }
      return bi;
    }
    if (typeof tagged.$bytes === "string") {
      const bytes = base64ToBytes(tagged.$bytes);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return copy.buffer;
    }
  }
  throw new TypeError("SQL parameters are strings, numbers, booleans, bigints, Uint8Arrays or null");
}

function decodeSqlParams(raw: unknown): SqlParamValue[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new TypeError("params must be an array");
  return raw.map(decodeSqlParam);
}

function encodeSqlValue(value: unknown): unknown {
  if (typeof value === "bigint") return { $bigint: String(value) };
  if (value instanceof ArrayBuffer) return { $bytes: bytesToBase64(new Uint8Array(value)) };
  if (ArrayBuffer.isView(value)) {
    return {
      $bytes: bytesToBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)),
    };
  }
  return value;
}

function encodeSqlRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = encodeSqlValue(v);
  }
  return out;
}

function collectRows(
  cursor: SqlStorageCursor<Record<string, SqlStorageValue>>,
): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  let bytes = 0;
  try {
    for (const row of cursor) {
      if (rows.length >= MAX_ROWS) {
        throw new Error(`The query returned more than ${MAX_ROWS} rows`);
      }
      for (const value of Object.values(row)) {
        bytes +=
          typeof value === "string"
            ? value.length
            : value instanceof ArrayBuffer
              ? value.byteLength
              : ArrayBuffer.isView(value)
                ? value.byteLength
                : 8;
      }
      if (bytes > MAX_RESULT_BYTES) {
        throw new Error(`The query returned more than ${MAX_RESULT_BYTES} bytes`);
      }
      rows.push(encodeSqlRow(row as Record<string, unknown>));
    }
  } catch (error) {
    // Leaving workerd's iterator early can block later DDL with SQLITE_LOCKED.
    // The pinned workerd has close() but our workers-types predates it. Never
    // drain a potentially unbounded query just to release its statement.
    if ("close" in cursor && typeof cursor.close === "function") cursor.close();
    throw error;
  }
  return rows;
}

const MAX_WORKERD_SQL_PARAMS = 100;
const MAX_KEPT_BOUND_PARAMS = 90;
const LARGE_PARAM_INLINE_THRESHOLD = 4096;

function bytesToHex(bytes: Uint8Array): string {
  const parts = new Array<string>(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    parts[i] = bytes[i]!.toString(16).padStart(2, "0");
  }
  return parts.join("");
}

function sqlParamToLiteral(value: SqlParamValue): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "bigint") {
    if (value === -9223372036854775808n) return "(-9223372036854775807-1)";
    return value < 0n ? `(${value.toString()})` : value.toString();
  }
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NULL";
    if (value === Infinity) return "9e999";
    if (value === -Infinity) return "(-9e999)";
    if (Object.is(value, -0)) return "0.0";
    return value < 0 ? `(${String(value)})` : String(value);
  }
  if (typeof value === "string") {
    if (!value.includes("\0")) {
      return `'${value.replace(/'/g, "''")}'`;
    }
    return `CAST(X'${bytesToHex(TEXT_ENCODER.encode(value))}' AS TEXT)`;
  }
  if (value instanceof ArrayBuffer) {
    return `X'${bytesToHex(new Uint8Array(value))}'`;
  }
  if (ArrayBuffer.isView(value)) {
    return `X'${bytesToHex(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))}'`;
  }
  return "NULL";
}

function shouldPreferBinding(value: SqlParamValue): boolean {
  if (typeof value === "string") {
    return value.length > LARGE_PARAM_INLINE_THRESHOLD || value.includes("\0");
  }
  if (value instanceof ArrayBuffer) {
    return value.byteLength > LARGE_PARAM_INLINE_THRESHOLD;
  }
  if (ArrayBuffer.isView(value)) {
    return value.byteLength > LARGE_PARAM_INLINE_THRESHOLD;
  }
  return false;
}

/**
 * Workerd DO SQLite enforces `SQLITE_MAX_VARIABLE_NUMBER = 100` (vs 32,766 in Node SQLite).
 * For queries with <= 100 params, binds directly with zero overhead.
 * For queries with > 100 params (e.g. bulk `INSERT ... VALUES (?,?,?,?,...), ...` or
 * `missingColumnsSql`), safely rewrites syntactic `?` / `?NNN` placeholders (after
 * `checkSqlStatement`) into exact SQLite scalar literals while keeping large blobs/strings
 * and NUL-bearing strings bound (up to 90 bound slots).
 */
export function prepareSqlWithParamOverflow(
  sql: string,
  params: SqlParamValue[],
): { sql: string; bindParams: SqlStorageValue[] } {
  if (params.length <= MAX_WORKERD_SQL_PARAMS) {
    return { sql, bindParams: bindableParams(params) };
  }

  const out: string[] = [];
  const kept: SqlParamValue[] = [];
  let i = 0;
  let lastFlushed = 0;
  let nextAutoIdx = 0;

  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i + 2);
      i = end < 0 ? sql.length : end + 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      const close = ch === "[" ? "]" : ch;
      let end = i + 1;
      for (;;) {
        const next = sql.indexOf(close, end);
        if (next < 0) {
          end = sql.length;
          break;
        }
        if (close !== "]" && sql[next + 1] === close) {
          end = next + 2;
          continue;
        }
        end = next + 1;
        break;
      }
      i = end;
      continue;
    }
    if (ch === "?") {
      const start = i;
      let end = i + 1;
      while (end < sql.length && sql[end]! >= "0" && sql[end]! <= "9") end++;
      let paramIdx: number;
      if (end > start + 1) {
        const n = Number(sql.slice(start + 1, end));
        if (!Number.isInteger(n) || n < 1) {
          i = end;
          continue;
        }
        paramIdx = n - 1;
        nextAutoIdx = n;
      } else {
        paramIdx = nextAutoIdx++;
      }

      if (paramIdx >= params.length) {
        throw new Error(`SQL parameter ?${paramIdx + 1} out of range (got ${params.length})`);
      }

      const value = params[paramIdx]!;
      out.push(sql.slice(lastFlushed, start));

      if (shouldPreferBinding(value) && kept.length < MAX_KEPT_BOUND_PARAMS) {
        kept.push(value);
        out.push("?");
      } else {
        const lit = sqlParamToLiteral(value);
        const prevChar = start > 0 ? sql[start - 1]! : "";
        const nextChar = end < sql.length ? sql[end]! : "";
        const padLeft = /[A-Za-z0-9_$]/.test(prevChar) ? " " : "";
        const padRight = /[A-Za-z0-9_$]/.test(nextChar) ? " " : "";
        out.push(`${padLeft}${lit}${padRight}`);
      }
      lastFlushed = end;
      i = end;
      continue;
    }
    i++;
  }

  out.push(sql.slice(lastFlushed));
  return { sql: out.join(""), bindParams: bindableParams(kept) };
}

function bindableParams(params: SqlParamValue[]): SqlStorageValue[] {
  // workerd SqlStorageValue accepts string | number | null | ArrayBuffer (BigInt throws TypeError).
  // For bigints outside safe integer range, pass exact decimal string so INTEGER-affinity columns
  // store exact 64-bit SQLite integers.
  return params.map((p) => (typeof p === "bigint" ? p.toString() : (p as SqlStorageValue)));
}

// ============================================================================
// Event-Scoped Native SQL Session (Staged Ops + transactionSync Dry-Run & Atomic Commit)
// ============================================================================
// Empirical workerd finding (Stage 2.0):
// `this.ctx.storage.transaction(async () => ...)` acquires both the DO input gate (hardcoded 30s
// `blockConcurrencyWhile` timeout -> DO reset!) and output gate (buffering ALL outgoing WebSocket
// frames until the closure returns -> 100% deadlock on any `ctx.ai`/`ctx.fetch`/`ctx.reply` tool
// call inside the transaction!), while raw `BEGIN`/`SAVEPOINT` SQL is rejected by workerd.
//
// Staging write ops in memory and executing dry-runs inside `storage.transactionSync()` (rolling
// back via `DRY_RUN_SENTINEL` in <0.1ms) gives:
// - 100% event-scoped atomic commit/rollback across arbitrary async tool waits (5–120s+)
// - 100% nested `ctx.sql.transaction()` savepoints (up to depth 16, O(1) rollback)
// - 100% read-your-own-writes consistency for queries mid-event
// - ZERO output-gate deadlocks, ZERO 30s DO resets, ZERO leaked writes on throw/timeout/disconnect!
const DRY_RUN_SENTINEL = Symbol("NativeSqlDryRunRollback");
const DELIVERIES_TABLE_SQL =
  "create table if not exists _camel_deliveries (id text primary key not null, at integer not null)";
const DELIVERIES_INDEX_SQL =
  "create index if not exists _camel_deliveries_at on _camel_deliveries (at)";
// Event inbox retries expire after 14 minutes and agent turns stop retrying after 24 hours;
// 48 hours keeps 2x safety margin over the longest retry window while keeping the table compact.
const DELIVERIES_KEPT_MS = 48 * 3600_000;
const DELIVERIES_PRUNE_INTERVAL_MS = 15 * 60_000;
const DELIVERIES_PRUNE_EVERY_WRITES = 250;
// Works on both table shapes (the rowid table with `_camel_deliveries_at`, and the compact WITHOUT ROWID one).
const DELIVERIES_PRUNE_SQL =
  "delete from _camel_deliveries where id in (select id from _camel_deliveries where at < ? limit 250)";
// Compact receipts (WORKERD_COMPACT_DELIVERIES=1): a WITHOUT ROWID table keyed by id and no `at` index, so a receipt
// costs 1 row written instead of 3 (table row + primary key index + `at` index), and pruning it 1. Pruning scans the
// table instead of the index: rows read cost a thousandth of rows written, and the table holds 48 hours of receipts.
const DELIVERIES_COMPACT_TABLE_SQL =
  "create table if not exists _camel_deliveries (id text primary key not null, at integer not null) without rowid";
const DELIVERIES_COMPACT_STAGING = "_camel_deliveries_compact";

interface StagedOp {
  sql: string;
  params: SqlParamValue[];
  rowsWritten: number;
}

export class NativeSqlSession {
  private readonly storage: DurableObjectStorage;
  private readonly readOnly: boolean;
  private readonly trusted: boolean;
  private readonly maxStorageBytes: number;
  private readonly directWrites: boolean;
  private readonly compactDeliveries: boolean;
  private readonly quota: ShardQuotaTracker | undefined;
  private readonly quotaLimits?: QuotaCheckOptions;
  private readonly pendingOps: StagedOp[] = [];
  private readonly savepoints: number[] = [];
  private brokenError: Error | null = null;
  private directWrote = false;
  private stmts = 0;
  private rowsRead = 0;
  private rowsWritten = 0;
  private stagedRowsWritten = 0;
  private dryRowsWritten = 0;
  private deliveryRowsWritten = 0;

  constructor(
    storage: DurableObjectStorage,
    opts: {
      readOnly?: boolean;
      trusted?: boolean;
      maxStorageBytes?: number;
      directWrites?: boolean;
      /** Store delivery receipts in the compact WITHOUT ROWID table (DELIVERIES_COMPACT_TABLE_SQL). */
      compactDeliveries?: boolean;
      quota?: ShardQuotaTracker;
      quotaLimits?: QuotaCheckOptions;
    } = {},
  ) {
    this.storage = storage;
    this.readOnly = opts.readOnly === true;
    this.trusted = opts.trusted === true;
    this.maxStorageBytes = Math.min(opts.maxStorageBytes ?? DEFAULT_MAX_STORAGE_BYTES, DEFAULT_MAX_STORAGE_BYTES);
    this.directWrites = opts.directWrites === true;
    this.compactDeliveries = opts.compactDeliveries === true;
    this.quota = opts.quota;
    this.quotaLimits = opts.quotaLimits;
  }

  stats(): {
    stmts: number;
    rowsRead: number;
    rowsWritten: number;
    dryRowsWritten: number;
    deliveryRowsWritten: number;
  } {
    return {
      stmts: this.stmts,
      rowsRead: this.rowsRead,
      rowsWritten: this.rowsWritten,
      dryRowsWritten: this.dryRowsWritten,
      deliveryRowsWritten: this.deliveryRowsWritten,
    };
  }

  private recordCursor(
    cursor: SqlStorageCursor<Record<string, SqlStorageValue>>,
    writeBucket: "committed" | "dry" | "delivery",
    checkReadQuota = false,
  ): void {
    const read = cursor.rowsRead;
    const written = cursor.rowsWritten;
    if (Number.isFinite(written) && written > 0) {
      if (writeBucket === "committed") {
        this.rowsWritten += written;
        this.quota?.checkAfterWrite(this.rowsWritten, this.quotaLimits);
      } else if (writeBucket === "dry") this.dryRowsWritten += written;
      else this.deliveryRowsWritten += written;
    }
    if (Number.isFinite(read) && read > 0) {
      this.rowsRead += read;
      if (checkReadQuota) this.quota?.checkAfterRead(this.rowsRead, this.quotaLimits);
    }
  }

  private recomputeStagedRowsWritten(): void {
    let total = 0;
    for (const op of this.pendingOps) total += op.rowsWritten;
    this.stagedRowsWritten = total;
  }

  private checkStorageCap(afterWrite = false): void {
    const bytes = this.storage.sql.databaseSize;
    const tieredStorage = Boolean(
      this.quota &&
      this.quotaLimits &&
      (this.quotaLimits.capacityLabel !== undefined || this.quotaLimits.enforceCaps !== undefined),
    );
    const hardLimit = tieredStorage ? DEFAULT_MAX_STORAGE_BYTES : this.maxStorageBytes;
    // At Scale a write may finish exactly at the hard ceiling. Its final size is reported after commit.
    if (this.maxStorageBytes < DEFAULT_MAX_STORAGE_BYTES || bytes > DEFAULT_MAX_STORAGE_BYTES
      || (!afterWrite && bytes === DEFAULT_MAX_STORAGE_BYTES)) {
      this.quota?.checkStorageBytes(bytes, this.maxStorageBytes, this.quotaLimits);
    }
    checkStorageCeiling(bytes, hardLimit, afterWrite, this.quotaLimits);
  }

  private execStatementInternal(
    sql: string,
    params: SqlParamValue[],
  ): SqlStorageCursor<Record<string, SqlStorageValue>> {
    const prepared = prepareSqlWithParamOverflow(sql, params);
    return this.storage.sql.exec(prepared.sql, ...prepared.bindParams);
  }

  private replayPending(): void {
    for (const op of this.pendingOps) {
      const cursor = this.execStatementInternal(op.sql, op.params);
      try {
        cursor.toArray();
      } finally {
        this.recordCursor(cursor, "dry");
      }
    }
  }

  private runDry<T>(fn: () => T): T {
    let result!: T;
    let hasResult = false;
    try {
      this.storage.transactionSync(() => {
        result = fn();
        hasResult = true;
        throw DRY_RUN_SENTINEL;
      });
    } catch (err) {
      if (err !== DRY_RUN_SENTINEL) throw err;
    }
    if (!hasResult) throw new Error("SQL transaction dry-run did not complete");
    return result;
  }

  private objectExists(type: string, name: string): boolean {
    const cursor = this.storage.sql.exec(
      "SELECT 1 FROM sqlite_schema WHERE type = ? AND lower(name) = lower(?) LIMIT 1",
      type,
      name,
    );
    try {
      return cursor.toArray().length > 0;
    } finally {
      this.recordCursor(cursor, "dry");
    }
  }

  async exec(
    sql: string,
    rawParams: unknown[] = [],
  ): Promise<{ changes: number; lastInsertRowid: number | null }> {
    if (this.brokenError) throw this.brokenError;
    const { isWrite, readOnlyNoop } = checkSqlStatement(sql, this.readOnly, {
      trusted: this.trusted,
      objectExists: (type, name) => this.objectExists(type, name),
    });
    if (readOnlyNoop) return { changes: 0, lastInsertRowid: null };
    const params = decodeSqlParams(rawParams);
    this.stmts++;

    if (!isWrite) {
      if (this.pendingOps.length === 0) {
        const cursor = this.execStatementInternal(sql, params);
        try {
          cursor.toArray();
        } finally {
          this.recordCursor(cursor, "dry", true);
        }
        return { changes: 0, lastInsertRowid: null };
      }
      this.runDry(() => {
        this.replayPending();
        const cursor = this.execStatementInternal(sql, params);
        try {
          cursor.toArray();
        } finally {
          this.recordCursor(cursor, "dry", true);
        }
        return null;
      });
      return { changes: 0, lastInsertRowid: null };
    }

    this.quota?.checkBeforeWrite(this.rowsWritten + this.stagedRowsWritten, this.quotaLimits);

    // Direct-write fast path (used on Cloudflare DOs when outside an explicit ctx.sql.transaction()):
    // executes 1x directly against DO SQLite with zero O(N^2) runDry() replay amplification.
    if (this.directWrites && this.savepoints.length === 0 && this.pendingOps.length === 0) {
      let wroteInTx = false;
      const res = this.storage.transactionSync(() => {
        this.checkStorageCap();
        const cursor = this.execStatementInternal(sql, params);
        try {
          cursor.toArray();
        } finally {
          this.recordCursor(cursor, "committed", true);
        }
        this.checkStorageCap(true);
        if (cursor.rowsWritten > 0) wroteInTx = true;
        const metaCursor = this.storage.sql.exec(
          "SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid",
        );
        let meta: { changes?: number; lastInsertRowid?: number } | undefined;
        try {
          meta = metaCursor.toArray()[0] as { changes?: number; lastInsertRowid?: number } | undefined;
        } finally {
          this.recordCursor(metaCursor, "committed");
        }
        const changes = Number(meta?.changes ?? cursor.rowsWritten ?? 0);
        const lastInsertRowid = changes > 0 ? Number(meta?.lastInsertRowid ?? 0) : null;
        return { changes, lastInsertRowid };
      });
      if (wroteInTx) this.directWrote = true;
      return res;
    }

    let stagedWritten = 0;
    const res = this.runDry(() => {
      this.replayPending();
      this.checkStorageCap();
      const cursor = this.execStatementInternal(sql, params);
      try {
        cursor.toArray();
      } finally {
        this.recordCursor(cursor, "dry", true);
        if (Number.isFinite(cursor.rowsWritten) && cursor.rowsWritten > 0) {
          stagedWritten = cursor.rowsWritten;
        }
      }
      this.checkStorageCap(true);
      const metaCursor = this.storage.sql.exec(
        "SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid",
      );
      let meta: { changes?: number; lastInsertRowid?: number } | undefined;
      try {
        meta = metaCursor.toArray()[0] as { changes?: number; lastInsertRowid?: number } | undefined;
      } finally {
        this.recordCursor(metaCursor, "dry");
      }
      const changes = Number(meta?.changes ?? cursor.rowsWritten ?? 0);
      const lastInsertRowid = changes > 0 ? Number(meta?.lastInsertRowid ?? 0) : null;
      return { changes, lastInsertRowid };
    });

    this.pendingOps.push({ sql, params, rowsWritten: stagedWritten });
    this.stagedRowsWritten += stagedWritten;
    return res;
  }

  async query(sql: string, rawParams: unknown[] = []): Promise<Record<string, unknown>[]> {
    if (this.brokenError) throw this.brokenError;
    const { isWrite, readOnlyNoop } = checkSqlStatement(sql, this.readOnly, {
      trusted: this.trusted,
      objectExists: (type, name) => this.objectExists(type, name),
    });
    if (readOnlyNoop) return [];
    const params = decodeSqlParams(rawParams);
    this.stmts++;

    if (!isWrite && this.pendingOps.length === 0) {
      const cursor = this.execStatementInternal(sql, params);
      try {
        return collectRows(cursor);
      } finally {
        this.recordCursor(cursor, "dry", true);
      }
    }

    if (isWrite) {
      this.quota?.checkBeforeWrite(this.rowsWritten + this.stagedRowsWritten, this.quotaLimits);
      if (this.directWrites && this.savepoints.length === 0 && this.pendingOps.length === 0) {
        let wroteInTx = false;
        const res = this.storage.transactionSync(() => {
          this.checkStorageCap();
          const cursor = this.execStatementInternal(sql, params);
          let collected: Record<string, unknown>[];
          try {
            collected = collectRows(cursor);
          } finally {
            this.recordCursor(cursor, "committed", true);
          }
          this.checkStorageCap(true);
          if (cursor.rowsWritten > 0) wroteInTx = true;
          return collected;
        });
        if (wroteInTx) this.directWrote = true;
        return res;
      }
    }

    let stagedWritten = 0;
    const rows = this.runDry(() => {
      this.replayPending();
      if (isWrite) this.checkStorageCap();
      const cursor = this.execStatementInternal(sql, params);
      let collected: Record<string, unknown>[];
      try {
        collected = collectRows(cursor);
      } finally {
        this.recordCursor(cursor, "dry", true);
        if (isWrite && Number.isFinite(cursor.rowsWritten) && cursor.rowsWritten > 0) {
          stagedWritten = cursor.rowsWritten;
        }
      }
      if (isWrite) this.checkStorageCap(true);
      return collected;
    });

    if (isWrite) {
      this.pendingOps.push({ sql, params, rowsWritten: stagedWritten });
      this.stagedRowsWritten += stagedWritten;
    }
    return rows;
  }

  async batch(
    statements: ReadonlyArray<{ sql: string; params?: unknown[] }>,
  ): Promise<Array<{ rows: Record<string, unknown>[]; changes: number; lastInsertRowid: number | null }>> {
    if (this.brokenError) throw this.brokenError;
    if (statements.length === 0) return [];
    if (statements.length > 500) {
      throw new Error("ctx.sql.batch takes at most 500 statements per call");
    }

    // Direct atomic batch path (1x execution inside a single transactionSync, zero runDry replays).
    if (this.directWrites && this.savepoints.length === 0 && this.pendingOps.length === 0) {
      let wroteInTx = false;
      const res = this.storage.transactionSync(() => {
        const out: Array<{ rows: Record<string, unknown>[]; changes: number; lastInsertRowid: number | null }> = [];
        for (const item of statements) {
          const { isWrite, readOnlyNoop } = checkSqlStatement(item.sql, this.readOnly, {
            trusted: this.trusted,
            objectExists: (type, name) => this.objectExists(type, name),
          });
          if (readOnlyNoop) {
            out.push({ rows: [], changes: 0, lastInsertRowid: null });
            continue;
          }
          const params = decodeSqlParams(item.params ?? []);
          this.stmts++;
          if (isWrite) {
            this.quota?.checkBeforeWrite(this.rowsWritten, this.quotaLimits);
            this.checkStorageCap();
          }
          const cursor = this.execStatementInternal(item.sql, params);
          let rows: Record<string, unknown>[];
          try {
            rows = collectRows(cursor);
          } finally {
            this.recordCursor(cursor, isWrite ? "committed" : "dry", true);
          }
          if (isWrite) {
            this.checkStorageCap(true);
            if (cursor.rowsWritten > 0) wroteInTx = true;
            const metaCursor = this.storage.sql.exec(
              "SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid",
            );
            let meta: { changes?: number; lastInsertRowid?: number } | undefined;
            try {
              meta = metaCursor.toArray()[0] as { changes?: number; lastInsertRowid?: number } | undefined;
            } finally {
              this.recordCursor(metaCursor, "committed");
            }
            const changes = Number(meta?.changes ?? cursor.rowsWritten ?? 0);
            const lastInsertRowid = changes > 0 ? Number(meta?.lastInsertRowid ?? 0) : null;
            out.push({ rows, changes, lastInsertRowid });
          } else {
            out.push({ rows, changes: 0, lastInsertRowid: null });
          }
        }
        return out;
      });
      if (wroteInTx) this.directWrote = true;
      return res;
    }

    const runAll = (): {
      out: Array<{ rows: Record<string, unknown>[]; changes: number; lastInsertRowid: number | null }>;
      newWrites: StagedOp[];
    } => {
      const out: Array<{ rows: Record<string, unknown>[]; changes: number; lastInsertRowid: number | null }> = [];
      const newWrites: StagedOp[] = [];
      let batchStagedWrites = 0;
      for (const item of statements) {
        const { isWrite, readOnlyNoop } = checkSqlStatement(item.sql, this.readOnly, {
          trusted: this.trusted,
          objectExists: (type, name) => this.objectExists(type, name),
        });
        if (readOnlyNoop) {
          out.push({ rows: [], changes: 0, lastInsertRowid: null });
          continue;
        }
        const params = decodeSqlParams(item.params ?? []);
        this.stmts++;
        if (isWrite) {
          this.quota?.checkBeforeWrite(this.rowsWritten + this.stagedRowsWritten + batchStagedWrites, this.quotaLimits);
          this.checkStorageCap();
        }
        const cursor = this.execStatementInternal(item.sql, params);
        let rows: Record<string, unknown>[];
        try {
          rows = collectRows(cursor);
        } finally {
          this.recordCursor(cursor, "dry", true);
        }
        if (isWrite) {
          this.checkStorageCap(true);
          const opRowsWritten =
            Number.isFinite(cursor.rowsWritten) && cursor.rowsWritten > 0 ? cursor.rowsWritten : 0;
          batchStagedWrites += opRowsWritten;
          const metaCursor = this.storage.sql.exec(
            "SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid",
          );
          let meta: { changes?: number; lastInsertRowid?: number } | undefined;
          try {
            meta = metaCursor.toArray()[0] as { changes?: number; lastInsertRowid?: number } | undefined;
          } finally {
            this.recordCursor(metaCursor, "dry");
          }
          const changes = Number(meta?.changes ?? cursor.rowsWritten ?? 0);
          const lastInsertRowid = changes > 0 ? Number(meta?.lastInsertRowid ?? 0) : null;
          newWrites.push({ sql: item.sql, params, rowsWritten: opRowsWritten });
          out.push({ rows, changes, lastInsertRowid });
        } else {
          out.push({ rows, changes: 0, lastInsertRowid: null });
        }
      }
      return { out, newWrites };
    };

    const { out, newWrites } = this.runDry(() => {
      this.replayPending();
      return runAll();
    });
    for (const op of newWrites) {
      this.pendingOps.push(op);
      this.stagedRowsWritten += op.rowsWritten;
    }
    return out;
  }

  async begin(): Promise<number> {
    if (this.brokenError) throw this.brokenError;
    if (this.savepoints.length >= MAX_TRANSACTIONS) {
      throw new Error(`Transactions nest ${MAX_TRANSACTIONS} deep at most`);
    }
    this.savepoints.push(this.pendingOps.length);
    return this.savepoints.length;
  }

  async commit(depth?: number): Promise<null> {
    if (this.brokenError) throw this.brokenError;
    if (this.savepoints.length === 0 && depth === undefined) {
      throw new Error("No transaction is open");
    }
    if (depth !== undefined && (depth < 1 || depth !== this.savepoints.length)) {
      this.brokenError = new Error(OUT_OF_ORDER);
      throw this.brokenError;
    }
    this.savepoints.pop();
    // In directWrites mode, flush the outermost explicit transaction immediately so subsequent
    // statements execute 1x directly without replaying committed transaction ops.
    if (this.directWrites && this.savepoints.length === 0 && this.pendingOps.length > 0) {
      let wroteInTx = false;
      try {
        this.storage.transactionSync(() => {
          this.checkStorageCap();
          for (const op of this.pendingOps) {
            this.quota?.checkBeforeWrite(this.rowsWritten, this.quotaLimits);
            const cursor = this.execStatementInternal(op.sql, op.params);
            try {
              cursor.toArray();
            } finally {
              this.recordCursor(cursor, "committed", true);
            }
            if (cursor.rowsWritten > 0) wroteInTx = true;
          }
          this.checkStorageCap(true);
        });
        if (wroteInTx) this.directWrote = true;
      } finally {
        this.pendingOps.length = 0;
        this.stagedRowsWritten = 0;
      }
    }
    return null;
  }

  async rollback(depth?: number): Promise<null> {
    if (this.brokenError) throw this.brokenError;
    if (this.savepoints.length === 0 && depth === undefined) {
      throw new Error("No transaction is open");
    }
    const level = depth ?? this.savepoints.length;
    if (level < 1 || level > this.savepoints.length) {
      this.brokenError = new Error(OUT_OF_ORDER);
      throw this.brokenError;
    }
    this.pendingOps.length = this.savepoints[level - 1]!;
    this.savepoints.length = level - 1;
    this.recomputeStagedRowsWritten();
    return null;
  }

  private execDelivery(sql: string, ...params: SqlParamValue[]): Record<string, unknown>[] {
    const cursor = this.storage.sql.exec(sql, ...params);
    try {
      return cursor.toArray();
    } finally {
      this.recordCursor(cursor, "delivery");
    }
  }

  /**
   * Makes `_camel_deliveries` the compact WITHOUT ROWID table (see DELIVERIES_COMPACT_TABLE_SQL), inside the caller's
   * transaction. A shard that still has the rowid table gets its unexpired receipts copied into a new table, which
   * then takes the old one's name; dropping the old table drops its `at` index. Receipts are kept as they were, so
   * deduplication is the same before and after.
   */
  private ensureCompactDeliveries(now: number): void {
    const existing = this.execDelivery(
      "select sql from sqlite_schema where type = 'table' and name = '_camel_deliveries'",
    )[0] as { sql?: unknown } | undefined;
    if (!existing) {
      this.execDelivery(DELIVERIES_COMPACT_TABLE_SQL);
      return;
    }
    if (/\bwithout\s+rowid\b/i.test(String(existing.sql ?? ""))) {
      // A control-plane writer from before compact receipts may have added the index back.
      this.execDelivery("drop index if exists _camel_deliveries_at");
      return;
    }
    this.execDelivery(`drop table if exists ${DELIVERIES_COMPACT_STAGING}`);
    this.execDelivery(
      `create table ${DELIVERIES_COMPACT_STAGING} (id text primary key not null, at integer not null) without rowid`,
    );
    this.execDelivery(
      `insert into ${DELIVERIES_COMPACT_STAGING} (id, at) select id, at from _camel_deliveries where at >= ?`,
      now - DELIVERIES_KEPT_MS,
    );
    this.execDelivery("drop table _camel_deliveries");
    this.execDelivery(`alter table ${DELIVERIES_COMPACT_STAGING} rename to _camel_deliveries`);
  }

  private persistDeliveryInTx(
    delivery: string,
    options?: {
      deliveriesReady?: boolean;
      pruneDeliveries?: boolean;
    },
  ): { initializedDeliveries: boolean; prunedDeliveriesAt: number | null } {
    const now = Date.now();
    let initializedDeliveries = false;
    let prunedDeliveriesAt: number | null = null;
    if (!options?.deliveriesReady) {
      if (this.compactDeliveries) {
        this.ensureCompactDeliveries(now);
      } else {
        this.execDelivery(DELIVERIES_TABLE_SQL);
        this.execDelivery(DELIVERIES_INDEX_SQL);
      }
      initializedDeliveries = true;
    }
    this.execDelivery("insert into _camel_deliveries (id, at) values (?, ?) on conflict (id) do nothing", delivery, now);
    if (options?.pruneDeliveries !== false) {
      this.execDelivery(DELIVERIES_PRUNE_SQL, now - DELIVERIES_KEPT_MS);
      prunedDeliveriesAt = now;
    }
    return { initializedDeliveries, prunedDeliveriesAt };
  }

  /**
   * Atomically commits all staged writes (and optional delivery key into `_camel_deliveries`) for this event
   * in a single synchronous SQLite transaction.
   * Any nested `ctx.sql.transaction()` left open by the handler is rolled back first (matching LocalDatabase).
   * `wrote` is true iff at least one committed handler statement actually wrote rows/schema (`cursor.rowsWritten > 0`).
   */
  commitEvent(options?: {
    delivery?: string;
    deliveriesReady?: boolean;
    onDeliveriesReady?: () => void;
    pruneDeliveries?: boolean;
    onDeliveriesPruned?: (now: number) => void;
  }): { wrote: boolean; deliveryRecorded: boolean } {
    if (this.brokenError) {
      const err = this.brokenError;
      this.abortAll();
      throw err;
    }
    if (this.readOnly) {
      this.abortAll();
      return { wrote: false, deliveryRecorded: false };
    }
    if (this.savepoints.length > 0) {
      this.pendingOps.length = this.savepoints[0]!;
      this.savepoints.length = 0;
      this.recomputeStagedRowsWritten();
    }
    const delivery = options?.delivery;
    let wrote = this.directWrote;
    const persistDeliveryToSql = Boolean(delivery && (!this.directWrites || wrote || this.pendingOps.length > 0));
    if (this.pendingOps.length === 0 && !persistDeliveryToSql) {
      return { wrote, deliveryRecorded: Boolean(delivery) };
    }

    let deliveryRecorded = Boolean(delivery && !persistDeliveryToSql);
    let initializedDeliveries = false;
    let prunedDeliveriesAt: number | null = null;
    try {
      this.storage.transactionSync(() => {
        if (this.pendingOps.length > 0) {
          this.checkStorageCap();
          for (const op of this.pendingOps) {
            this.quota?.checkBeforeWrite(this.rowsWritten, this.quotaLimits);
            const cursor = this.execStatementInternal(op.sql, op.params);
            try {
              cursor.toArray();
            } finally {
              this.recordCursor(cursor, "committed", true);
            }
            if (cursor.rowsWritten > 0) wrote = true;
          }
          this.checkStorageCap(true);
        }
        if (delivery && (!this.directWrites || wrote)) {
          const res = this.persistDeliveryInTx(delivery, options);
          if (res.initializedDeliveries) initializedDeliveries = true;
          if (res.prunedDeliveriesAt !== null) prunedDeliveriesAt = res.prunedDeliveriesAt;
          // Delivery bookkeeping protects already-committed writes from being replayed.
          checkStorageCeiling(this.storage.sql.databaseSize, DEFAULT_MAX_STORAGE_BYTES, true, this.quotaLimits);
          deliveryRecorded = true;
        } else if (delivery) {
          deliveryRecorded = true;
        }
      });
      if (initializedDeliveries) {
        options?.onDeliveriesReady?.();
      }
      if (prunedDeliveriesAt !== null) {
        options?.onDeliveriesPruned?.(prunedDeliveriesAt);
      }
    } finally {
      this.pendingOps.length = 0;
      this.savepoints.length = 0;
      this.stagedRowsWritten = 0;
    }
    return { wrote, deliveryRecorded };
  }

  /** Whether any write has already committed directly to DO SQLite during this event and cannot be rolled back by `abortAll()`. */
  hasCommittedWrites(): boolean {
    return this.directWrote;
  }

  /**
   * Persists a delivery receipt into `_camel_deliveries` without committing any staged writes.
   * Used when an event fails after direct writes already committed so queued replays cannot repeat them.
   */
  recordDelivery(options: {
    delivery: string;
    deliveriesReady?: boolean;
    onDeliveriesReady?: () => void;
    pruneDeliveries?: boolean;
    onDeliveriesPruned?: (now: number) => void;
  }): boolean {
    if (this.readOnly) return false;
    let initializedDeliveries = false;
    let prunedDeliveriesAt: number | null = null;
    this.storage.transactionSync(() => {
      const res = this.persistDeliveryInTx(options.delivery, options);
      if (res.initializedDeliveries) initializedDeliveries = true;
      if (res.prunedDeliveriesAt !== null) prunedDeliveriesAt = res.prunedDeliveriesAt;
    });
    if (initializedDeliveries) {
      options.onDeliveriesReady?.();
    }
    if (prunedDeliveriesAt !== null) {
      options.onDeliveriesPruned?.(prunedDeliveriesAt);
    }
    return true;
  }

  /** Discards all staged uncommitted writes and open savepoints. */
  abortAll(): void {
    this.pendingOps.length = 0;
    this.savepoints.length = 0;
    this.stagedRowsWritten = 0;
  }
}

// ============================================================================
// Logical Export / Import & Deterministic Checksums
// ============================================================================
interface ShardSchemaDump {
  tables: Array<{ name: string; sql: string }>;
  indexes: Array<{ name: string; tableName: string; sql: string }>;
  triggers: Array<{ name: string; tableName: string; sql: string }>;
  views: Array<{ name: string; sql: string }>;
  sequences: Array<{ name: string; seq: number }>;
}

interface ExportCursor {
  tableIndex: number;
  afterRowid?: number;
  offset?: number;
}

interface ExportChunk {
  table: string;
  columns: string[];
  rows: unknown[][];
}

interface ShardStats {
  tables: Record<string, { rowCount: number; sha256: string }>;
  totalRows: number;
  schemaSha256: string;
  databaseSizeBytes: number;
}

interface TableMeta {
  name: string;
  columns: string[];
  pkColumns: string[];
  withoutRowid: boolean;
  rowidExpr: string | null;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function isInternalSchemaName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith("sqlite_") || lower.startsWith("_cf_");
}

function readShardSchema(sql: SqlStorage): ShardSchemaDump {
  const tableRows = sql
    .exec(
      "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND sql IS NOT NULL ORDER BY name ASC",
    )
    .toArray() as Array<{ name: string; sql: string }>;
  const tables = tableRows
    .filter((r) => !isInternalSchemaName(r.name))
    .map((r) => ({ name: r.name, sql: r.sql }));

  const indexRows = sql
    .exec(
      "SELECT name, tbl_name AS tableName, sql FROM sqlite_schema WHERE type = 'index' AND sql IS NOT NULL ORDER BY name ASC",
    )
    .toArray() as Array<{ name: string; tableName: string; sql: string }>;
  const indexes = indexRows
    .filter((r) => !isInternalSchemaName(r.name) && !isInternalSchemaName(r.tableName))
    .map((r) => ({ name: r.name, tableName: r.tableName, sql: r.sql }));

  const triggerRows = sql
    .exec(
      "SELECT name, tbl_name AS tableName, sql FROM sqlite_schema WHERE type = 'trigger' AND sql IS NOT NULL ORDER BY name ASC",
    )
    .toArray() as Array<{ name: string; tableName: string; sql: string }>;
  const triggers = triggerRows
    .filter((r) => !isInternalSchemaName(r.name) && !isInternalSchemaName(r.tableName))
    .map((r) => ({ name: r.name, tableName: r.tableName, sql: r.sql }));

  const viewRows = sql
    .exec(
      "SELECT name, sql FROM sqlite_schema WHERE type = 'view' AND sql IS NOT NULL ORDER BY name ASC",
    )
    .toArray() as Array<{ name: string; sql: string }>;
  const views = viewRows
    .filter((r) => !isInternalSchemaName(r.name))
    .map((r) => ({ name: r.name, sql: r.sql }));

  const hasSeq =
    sql
      .exec("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sqlite_sequence'")
      .toArray().length > 0;
  let sequences: Array<{ name: string; seq: number }> = [];
  if (hasSeq) {
    const seqRows = sql
      .exec("SELECT name, seq FROM sqlite_sequence ORDER BY name ASC")
      .toArray() as Array<{ name: string; seq: number }>;
    sequences = seqRows
      .filter((r) => !isInternalSchemaName(r.name))
      .map((r) => ({ name: r.name, seq: Number(r.seq) }));
  }

  return { tables, indexes, triggers, views, sequences };
}

function getTableMeta(sql: SqlStorage, tableName: string, wrMap: Map<string, boolean>): TableMeta {
  const info = sql
    .exec(`PRAGMA table_info(${quoteIdent(tableName)})`)
    .toArray() as Array<{ cid: number; name: string; pk: number }>;
  info.sort((a, b) => Number(a.cid) - Number(b.cid));
  const columns = info.map((c) => c.name);
  const pkColumns = info
    .filter((c) => Number(c.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((c) => c.name);
  const withoutRowid = wrMap.get(tableName) === true;
  let rowidExpr: string | null = null;
  if (!withoutRowid) {
    const lowerCols = new Set(columns.map((c) => c.toLowerCase()));
    if (!lowerCols.has("_rowid_")) rowidExpr = "_rowid_";
    else if (!lowerCols.has("rowid")) rowidExpr = "rowid";
    else if (!lowerCols.has("oid")) rowidExpr = "oid";
  }
  return { name: tableName, columns, pkColumns, withoutRowid, rowidExpr };
}

function readWithoutRowidMap(sql: SqlStorage): Map<string, boolean> {
  const map = new Map<string, boolean>();
  const list = sql.exec("PRAGMA table_list").toArray() as Array<{
    schema?: string;
    name?: string;
    type?: string;
    wr?: number;
  }>;
  for (const row of list) {
    if (row.schema === "main" && row.type === "table" && typeof row.name === "string") {
      map.set(row.name, Number(row.wr) === 1);
    }
  }
  return map;
}

/**
 * Builds a SELECT projection that preserves exact 64-bit SQLite integers (> Number.MAX_SAFE_INTEGER)
 * via a single packed JSON array column (`__bi`) so wide tables (50–98 columns) never exceed
 * workerd SQLite's 100-column result-set limit (`SQLITE_MAX_COLUMN`).
 */
function buildExactSelectProjection(columns: string[], includeRowidExpr?: string | null): string {
  const parts: string[] = [];
  if (includeRowidExpr) {
    parts.push(`${includeRowidExpr} AS "__rid"`);
  }
  const bigExprs: string[] = [];
  for (let i = 0; i < columns.length; i++) {
    const q = quoteIdent(columns[i]!);
    parts.push(`${q} AS "__c${i}"`);
    bigExprs.push(
      `CASE WHEN typeof(${q}) = 'integer' AND (${q} > 9007199254740991 OR ${q} < -9007199254740991) THEN CAST(${q} AS TEXT) ELSE NULL END`,
    );
  }
  if (bigExprs.length > 0) {
    parts.push(`json_array(${bigExprs.join(", ")}) AS "__bi"`);
  }
  return parts.join(", ");
}

function decodeExactRow(raw: Record<string, SqlStorageValue>, colCount: number): unknown[] {
  const out = new Array<unknown>(colCount);
  const biRaw = raw["__bi"];
  const bigArr =
    typeof biRaw === "string" && biRaw.includes('"')
      ? (JSON.parse(biRaw) as Array<string | null>)
      : null;
  for (let i = 0; i < colCount; i++) {
    const bigText = bigArr ? bigArr[i] : null;
    if (typeof bigText === "string") {
      out[i] = { $bigint: bigText };
    } else {
      out[i] = encodeSqlValue(raw[`__c${i}`]);
    }
  }
  return out;
}

function computeShardStats(sql: SqlStorage, preloadedSchema?: ShardSchemaDump): ShardStats {
  const schema = preloadedSchema ?? readShardSchema(sql);
  const wrMap = readWithoutRowidMap(sql);
  const tablesStats: Record<string, { rowCount: number; sha256: string }> = {};
  let totalRows = 0;

  for (const tbl of schema.tables) {
    const meta = getTableMeta(sql, tbl.name, wrMap);
    const hasher = new Sha256();
    let rowCount = 0;

    if (meta.columns.length > 0) {
      const proj = buildExactSelectProjection(meta.columns, null);
      const orderCols = (meta.pkColumns.length > 0 ? meta.pkColumns : meta.columns)
        .map((c) => `${quoteIdent(c)} ASC`)
        .join(", ");
      // One ordered pass, consumed row by row: LIMIT/OFFSET pages re-read every skipped row, so a table of N rows
      // cost about N²/1000 rows read (a billion for a million-row table) for the same rows in the same order.
      const cursor = sql.exec(`SELECT ${proj} FROM ${quoteIdent(meta.name)} ORDER BY ${orderCols}`);
      for (const rawRow of cursor) {
        const encoded = decodeExactRow(rawRow, meta.columns.length);
        hasher.update(JSON.stringify(encoded));
        hasher.update("\n");
        rowCount++;
      }
    }

    tablesStats[tbl.name] = { rowCount, sha256: hasher.digestHex() };
    totalRows += rowCount;
  }

  const canonicalSchema = {
    tables: schema.tables.map((t) => ({ name: t.name, sql: t.sql.trim() })),
    indexes: schema.indexes.map((i) => ({ name: i.name, tableName: i.tableName, sql: i.sql.trim() })),
    triggers: schema.triggers.map((t) => ({ name: t.name, tableName: t.tableName, sql: t.sql.trim() })),
    views: schema.views.map((v) => ({ name: v.name, sql: v.sql.trim() })),
    sequences: schema.sequences,
  };

  return {
    tables: tablesStats,
    totalRows,
    schemaSha256: sha256Hex(JSON.stringify(canonicalSchema)),
    databaseSizeBytes: sql.databaseSize,
  };
}

function shouldRollbackFromResult(result: ExecuteResult): boolean {
  if (!result.returned?.json || result.returned.index === undefined) return false;
  const raw = result.output[result.returned.index];
  if (typeof raw !== "string") return false;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed !== null && typeof parsed === "object" && (parsed as { ok?: unknown }).ok === false) {
      return true;
    }
  } catch {
    // Non-JSON or truncated return payload -> do not treat as ok:false
  }
  return false;
}

// ============================================================================
// BotShardDO Durable Object Class
// ============================================================================
export class BotShardDO extends DurableObject<BotShardEnv> {
  // Lightweight in-DO per-shard async turn lock (serializes write events and admin mutations
  // WITHOUT holding workerd's blockConcurrencyWhile input/output gates).
  private turnTail: Promise<void> = Promise.resolve();
  private turnDepth = 0;
  // Includes queued admin work. A schema check must never pass an earlier migration, wipe or import.
  private adminTurns = 0;
  // Cached per DO lifetime: avoids re-running CREATE TABLE/INDEX IF NOT EXISTS on every delivery commit.
  private deliveriesReady = false;
  // Throttle expired _camel_deliveries pruning to cold start + once per 15m or 250 delivery writes.
  private lastDeliveryPruneAt = 0;
  private deliveryWritesSincePrune = 0;
  // Lazy R2 archive hydration state (checked once per DO lifetime if empty).
  private r2HydratedChecked = false;
  private r2HydrationPromise: Promise<void> | null = null;
  // Bounded in-memory delivery dedup LRU (2,000 entries) so read-only / noop ticks skip SQLite delivery writes in directWrites mode.
  private readonly recentDeliveries = new Set<string>();
  private readonly quota: ShardQuotaTracker;

  constructor(ctx: DurableObjectState, env: BotShardEnv) {
    super(ctx, env);
    this.quota = new ShardQuotaTracker(ctx.storage, {
      maxDailyRowsWritten: parsePositiveInt(env.WORKERD_DAILY_MAX_ROWS_WRITTEN),
      maxDailyRowsRead: parsePositiveInt(env.WORKERD_DAILY_MAX_ROWS_READ),
      maxEventRowsRead: parsePositiveInt(env.WORKERD_EVENT_MAX_ROWS_READ),
    });
  }

  private rememberDelivery(delivery: string): void {
    this.recentDeliveries.delete(delivery);
    this.recentDeliveries.add(delivery);
    if (this.recentDeliveries.size > 2_000) {
      const oldest = this.recentDeliveries.values().next().value;
      if (oldest !== undefined) this.recentDeliveries.delete(oldest);
    }
  }

  /**
   * Authoritative delivery check called INSIDE the acquired DO write turn lock (`onBeforeExecute`) so replays
   * whose lock-free pre-check saw no receipt while an earlier run was still in flight never execute user code twice.
   * Checks both the in-memory `recentDeliveries` LRU (which covers `directWrites` no-SQL-write turns) and SQLite's
   * `_camel_deliveries` table.
   */
  private hasDelivery(delivery: string): boolean {
    if (this.recentDeliveries.has(delivery)) return true;
    if (!this.deliveriesReady) {
      const exists =
        this.ctx.storage.sql
          .exec("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '_camel_deliveries' LIMIT 1")
          .toArray().length > 0;
      if (!exists) return false;
    }
    const found =
      this.ctx.storage.sql
        .exec("SELECT 1 FROM _camel_deliveries WHERE id = ? LIMIT 1", delivery)
        .toArray().length > 0;
    if (found) this.rememberDelivery(delivery);
    return found;
  }

  private acquireTurn(operation?: "exec" | "migrate" | "hydrate", shardId?: string) {
    const ahead = this.turnDepth++;
    const queuedAt = operation && ahead ? Date.now() : 0;
    let resolveNext!: () => void;
    const next = new Promise<void>((r) => {
      resolveNext = r;
    });
    const grant = () => {
      const acquiredAt = operation ? Date.now() : 0;
      const queueWaitMs = ahead ? Math.max(0, acquiredAt - queuedAt) : 0;
      let done = false;
      const release = () => {
        if (done) return;
        done = true;
        this.turnDepth = Math.max(0, this.turnDepth - 1);
        resolveNext();
        // The HTTP caller may already have timed out. Keep the wait visible on the shard
        // and separate from elapsed time holding the lock (including any I/O).
        if (!operation) return;
        const heldMs = Math.max(0, Date.now() - acquiredAt);
        if ((operation === "migrate" && ahead > 0) || queueWaitMs >= SLOW_TURN_MS || heldMs >= SLOW_TURN_MS) {
          console.log(JSON.stringify({ type: "workerd_shard_turn", operation, shardId, ahead, queueWaitMs, heldMs }));
        }
      };
      return { release, queueWaitMs };
    };
    const prev = this.turnTail;
    this.turnTail = prev.then(
      () => next,
      () => next,
    );
    return prev.then(grant, grant);
  }

  private async withTurn<T>(
    fn: (queueWaitMs: number) => Promise<T> | T,
    operation?: "migrate" | "hydrate",
    shardId?: string,
  ): Promise<T> {
    this.adminTurns++;
    const { release, queueWaitMs } = await this.acquireTurn(operation, shardId);
    try {
      return await fn(queueWaitMs);
    } finally {
      this.adminTurns--;
      release();
    }
  }

  private r2ArchiveKey(shardId: string): string {
    return `shard-archive/${encodeURIComponent(shardId)}.json.gz`;
  }

  /**
   * Lazy on-demand hydration from Cloudflare R2 (`SHARD_ARCHIVE_R2`):
   * if this DO has zero user/camel tables, check `shard-archive/<shardId>.json.gz` once and import
   * it atomically into DO SQLite before serving the request. Zero overhead once checked.
   */
  private async ensureHydratedFromR2(shardId: string | null | undefined): Promise<void> {
    if (this.r2HydratedChecked || !this.env.SHARD_ARCHIVE_R2 || !shardId) return;
    if (this.r2HydrationPromise) return this.r2HydrationPromise;

    const bucket = this.env.SHARD_ARCHIVE_R2;
    const work = this.withTurn(async () => {
      if (this.r2HydratedChecked) return;
      const existing = this.ctx.storage.sql
        .exec(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' LIMIT 1",
        )
        .toArray();
      if (existing.length > 0) {
        this.r2HydratedChecked = true;
        return;
      }

      const key = this.r2ArchiveKey(shardId);
      const obj = await bucket.get(key);
      if (!obj || !obj.body) {
        this.r2HydratedChecked = true;
        return;
      }

      const decompressed = obj.body.pipeThrough(new DecompressionStream("gzip"));
      const archive = (await new Response(decompressed).json()) as {
        schema?: ShardSchemaDump;
        chunks?: ExportChunk[];
      };
      const schema = archive?.schema;
      const chunks = Array.isArray(archive?.chunks) ? archive.chunks : [];
      if (!schema || !Array.isArray(schema.tables)) {
        this.r2HydratedChecked = true;
        return;
      }

      let rowsImported = 0;
      this.ctx.storage.sql.exec("PRAGMA foreign_keys = OFF");
      try {
        this.ctx.storage.transactionSync(() => {
          for (const tbl of schema.tables) {
            if (!tbl || typeof tbl.name !== "string" || typeof tbl.sql !== "string") continue;
            if (isInternalSchemaName(tbl.name)) continue;
            this.ctx.storage.sql.exec(tbl.sql).toArray();
          }
          for (const chunk of chunks) {
            if (!chunk || typeof chunk.table !== "string" || !Array.isArray(chunk.columns) || !chunk.columns.length || !Array.isArray(chunk.rows)) continue;
            if (isInternalSchemaName(chunk.table)) continue;
            const quotedTable = quoteIdent(chunk.table);
            const colList = chunk.columns.map(quoteIdent).join(", ");
            const defaultPlaceholders = chunk.columns.map(() => "?").join(", ");
            const defaultStmt = `INSERT OR REPLACE INTO ${quotedTable} (${colList}) VALUES (${defaultPlaceholders})`;
            for (const row of chunk.rows) {
              if (!Array.isArray(row) || row.length !== chunk.columns.length) continue;
              let hasUnsafeBigInt = false;
              const decoded: SqlParamValue[] = new Array(row.length);
              for (let i = 0; i < row.length; i++) {
                const val = decodeSqlParam(row[i]);
                if (typeof val === "bigint") hasUnsafeBigInt = true;
                decoded[i] = val;
              }
              if (!hasUnsafeBigInt) {
                this.ctx.storage.sql.exec(defaultStmt, ...(decoded as SqlStorageValue[])).toArray();
              } else {
                const placeholders = decoded
                  .map((v) => (typeof v === "bigint" ? "CAST(? AS INTEGER)" : "?"))
                  .join(", ");
                const stmt = `INSERT OR REPLACE INTO ${quotedTable} (${colList}) VALUES (${placeholders})`;
                this.ctx.storage.sql.exec(stmt, ...bindableParams(decoded)).toArray();
              }
              rowsImported++;
            }
          }
          for (const idx of schema.indexes ?? []) {
            if (idx?.sql && !isInternalSchemaName(idx.name)) {
              this.ctx.storage.sql.exec(idx.sql).toArray();
            }
          }
          for (const view of schema.views ?? []) {
            if (view?.sql && !isInternalSchemaName(view.name)) {
              this.ctx.storage.sql.exec(view.sql).toArray();
            }
          }
          for (const trg of schema.triggers ?? []) {
            if (trg?.sql && !isInternalSchemaName(trg.name)) {
              this.ctx.storage.sql.exec(trg.sql).toArray();
            }
          }
          if (Array.isArray(schema.sequences) && schema.sequences.length > 0) {
            const hasSeq =
              this.ctx.storage.sql
                .exec("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sqlite_sequence'")
                .toArray().length > 0;
            if (hasSeq) {
              this.ctx.storage.sql.exec(
                "DELETE FROM sqlite_sequence WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
              );
              for (const s of schema.sequences) {
                if (!isInternalSchemaName(s.name)) {
                  this.ctx.storage.sql.exec(
                    "INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)",
                    s.name,
                    Number(s.seq),
                  );
                }
              }
            }
          }
        });
      } finally {
        this.ctx.storage.sql.exec("PRAGMA foreign_keys = ON");
      }

      this.r2HydratedChecked = true;
      console.log(
        JSON.stringify({
          type: "do_r2_hydrated",
          shardId,
          tables: schema.tables.length,
          rows: rowsImported,
          dbBytes: this.ctx.storage.sql.databaseSize,
        }),
      );
    }, "hydrate", shardId).finally(() => {
      this.r2HydrationPromise = null;
    });

    this.r2HydrationPromise = work;
    return work;
  }

  private recordDeliveryUnderLock(sqlSession: NativeSqlSession, delivery: string): boolean {
    const now = Date.now();
    const shouldPrune =
      this.lastDeliveryPruneAt === 0 ||
      this.deliveryWritesSincePrune >= DELIVERIES_PRUNE_EVERY_WRITES ||
      now - this.lastDeliveryPruneAt >= DELIVERIES_PRUNE_INTERVAL_MS;
    const recorded = sqlSession.recordDelivery({
      delivery,
      deliveriesReady: this.deliveriesReady,
      onDeliveriesReady: () => {
        this.deliveriesReady = true;
      },
      pruneDeliveries: shouldPrune,
      onDeliveriesPruned: (prunedAt) => {
        this.lastDeliveryPruneAt = prunedAt;
        this.deliveryWritesSincePrune = 0;
      },
    });
    if (recorded) {
      this.rememberDelivery(delivery);
      if (!shouldPrune) this.deliveryWritesSincePrune++;
    }
    return recorded;
  }

  /**
   * Builds the per-event execution hooks (`onBeforeExecute`, `onAfterExecute`, `interceptTool`, `onCleanup`)
   * passed to `attachExecWebSocket`. Extracted so unit tests can exercise the real DO turn lock and SQL
   * session lifecycle directly under Node without mocking Cloudflare's `WebSocketPair`.
   */
  createExecSession(opts: {
    shardId?: string;
    nativeSql: boolean;
    readOnly: boolean;
    maxStorageBytes: number;
    delivery?: string;
    directWrites: boolean;
    memoryLimitBytes?: number;
    quotaLimits?: QuotaCheckOptions;
  }): Parameters<typeof attachExecWebSocket>[1] {
    const { nativeSql, readOnly, maxStorageBytes, delivery, directWrites, memoryLimitBytes, quotaLimits } = opts;
    const sqlSession = nativeSql
      ? new NativeSqlSession(this.ctx.storage, {
          readOnly,
          maxStorageBytes,
          directWrites,
          compactDeliveries: this.env.WORKERD_COMPACT_DELIVERIES === "1",
          quota: this.quota.enabledFor(quotaLimits) ? this.quota : undefined,
          quotaLimits,
        })
      : null;

    let releaseTurn: (() => void) | null = null;
    const needsWriteTurn = Boolean(sqlSession && !readOnly);

    return {
      memoryLimitBytes,
      onBeforeExecute: needsWriteTurn
        ? async (signal, notifyQueued) => {
            if (this.turnDepth > 0) notifyQueued();
            releaseTurn = (await this.acquireTurn("exec", opts.shardId)).release;
            if (signal.aborted) return;
            if (delivery && this.hasDelivery(delivery)) {
              // Include a legacy-compatible no-op prelude result alongside `alreadyDelivered: true` so older
              // control-plane callers during a rolling deploy (which ignore `alreadyDelivered` and parse
              // `output[returned.index]`) treat the short-circuit as a clean no-op with `deliveryRecorded: true`
              // instead of throwing "The sandbox returned no result".
              return {
                output: [JSON.stringify({ ok: true, handled: false })],
                truncated: false,
                returned: { index: 0, json: true, truncated: false },
                cpuMs: 0,
                deliveryRecorded: true,
                alreadyDelivered: true,
              };
            }
          }
        : undefined,
      onAfterExecute: sqlSession
        ? (outcome) => {
            try {
              if (!outcome.ok || readOnly || shouldRollbackFromResult(outcome.result)) {
                sqlSession.abortAll();
                // In directWrites mode, SQL writes executed outside an open transaction already committed to DO SQLite
                // and cannot be rolled back by `abortAll()`. Record the delivery receipt atomically under the same DO
                // lock BEFORE releasing the turn so a queued duplicate cannot acquire the lock and repeat the mutation.
                if (!readOnly && delivery && sqlSession.hasCommittedWrites()) {
                  try {
                    const recorded = this.recordDeliveryUnderLock(sqlSession, delivery);
                    if (recorded && outcome.ok) outcome.result.deliveryRecorded = true;
                  } catch {
                    // Keep original failure outcome intact; caller's fallback delivery path will still run.
                  }
                }
              } else {
                const now = Date.now();
                const shouldPrune =
                  this.lastDeliveryPruneAt === 0 ||
                  this.deliveryWritesSincePrune >= DELIVERIES_PRUNE_EVERY_WRITES ||
                  now - this.lastDeliveryPruneAt >= DELIVERIES_PRUNE_INTERVAL_MS;
                let wrote = false;
                let deliveryRecorded = false;
                try {
                  ({ wrote, deliveryRecorded } = sqlSession.commitEvent(
                    delivery
                      ? {
                          delivery,
                          deliveriesReady: this.deliveriesReady,
                          onDeliveriesReady: () => {
                            this.deliveriesReady = true;
                          },
                          pruneDeliveries: shouldPrune,
                          onDeliveriesPruned: (prunedAt) => {
                            this.lastDeliveryPruneAt = prunedAt;
                            this.deliveryWritesSincePrune = 0;
                          },
                        }
                      : undefined,
                  ));
                } catch (commitErr) {
                  if (delivery && sqlSession.hasCommittedWrites()) {
                    try {
                      this.recordDeliveryUnderLock(sqlSession, delivery);
                    } catch {
                      // Best-effort under lock before propagating the commit failure.
                    }
                  }
                  throw commitErr;
                }
                if (delivery && deliveryRecorded) {
                  this.rememberDelivery(delivery);
                  if (!shouldPrune && wrote) this.deliveryWritesSincePrune++;
                }
                if (wrote) outcome.result.sqlWrote = true;
                if (deliveryRecorded) outcome.result.deliveryRecorded = true;
              }
            } finally {
              const stats = sqlSession.stats();
              if (this.quota.enabledFor(quotaLimits)) {
                this.quota.recordEvent(
                  stats.rowsWritten + stats.dryRowsWritten + stats.deliveryRowsWritten,
                  stats.rowsRead,
                  quotaLimits,
                );
              }
              const bytes = this.ctx.storage.sql.databaseSize;
              if (this.quota.enabledFor(quotaLimits)) {
                if (quotaLimits) {
                  this.quota.checkStorageBytes(bytes, maxStorageBytes, { ...quotaLimits, enforceCaps: false });
                }
                const report = outcome.ok ? outcome.result : outcome.extras;
                const caps = this.quota.drainObservations(quotaLimits);
                const warnings = this.quota.drainWarnings(quotaLimits);
                if (caps.length) report.capsObserved = caps;
                if (warnings.length) report.warningObserved = warnings;
              }
              if (outcome.ok) {
                outcome.result.databaseSizeBytes = bytes;
                outcome.result.sqlStats = stats;
              }
            }
          }
        : undefined,
      interceptTool: sqlSession
        ? (name, rawArgs) => {
            const args = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<
              string,
              unknown
            >;
            if (args.shared !== true) {
              if (name === "sql_exec") {
                return sqlSession.exec(
                  String(args.sql ?? ""),
                  Array.isArray(args.params) ? args.params : [],
                );
              }
              if (name === "sql_query") {
                return sqlSession.query(
                  String(args.sql ?? ""),
                  Array.isArray(args.params) ? args.params : [],
                );
              }
              if (name === "sql_batch") {
                const stmts = Array.isArray(args.statements) ? args.statements : [];
                return sqlSession.batch(
                  stmts.map((s) => {
                    const item = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
                    return {
                      sql: String(item.sql ?? ""),
                      params: Array.isArray(item.params) ? item.params : [],
                    };
                  }),
                );
              }
              if (name === "sql_begin") {
                return sqlSession.begin();
              }
              if (name === "sql_commit") {
                const depth = typeof args.depth === "number" ? args.depth : undefined;
                return sqlSession.commit(depth);
              }
              if (name === "sql_rollback") {
                const depth = typeof args.depth === "number" ? args.depth : undefined;
                return sqlSession.rollback(depth);
              }
            }
            return undefined;
          }
        : undefined,
      onCleanup: () => {
        sqlSession?.abortAll();
        if (releaseTurn) {
          const fn = releaseTurn;
          releaseTurn = null;
          fn();
        }
      },
    };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // 1. WebSocket execution endpoint: GET /v1/exec
    if (url.pathname === "/v1/exec") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return Response.json({ ok: false, error: "Expected WebSocket upgrade" }, { status: 426 });
      }
      const nativeSql = url.searchParams.get("nativeSql") === "1";
      const shardParam = url.searchParams.get("shard");
      if (nativeSql && shardParam) {
        await this.ensureHydratedFromR2(shardParam);
      }
      const readOnly = url.searchParams.get("readOnly") === "1";
      const limitParam = (key: string) => parsePositiveInt(url.searchParams.get(key) ?? undefined);
      const maxStorageBytes = Math.min(limitParam("maxStorageBytes") || DEFAULT_MAX_STORAGE_BYTES, DEFAULT_MAX_STORAGE_BYTES);
      const enforceParam = url.searchParams.get("enforceCaps");
      const enforceCaps = enforceParam === "1" ? true : enforceParam === "0" ? false : SQLITE_CAP_ENFORCEMENT;
      const quotaLimits: QuotaCheckOptions = {
        maxDailyRowsWritten: limitParam("maxDailyRowsWritten"),
        maxDailyRowsRead: limitParam("maxDailyRowsRead"),
        maxEventRowsRead: limitParam("maxEventRowsRead"),
        maxStorageBytes,
        ...(enforceParam !== null ? { enforceCaps } : {}),
        ...(url.searchParams.has("enforceStorage") ? { enforceStorage: url.searchParams.get("enforceStorage") === "1" } : {}),
        capacityLabel: url.searchParams.get("capacityLabel") || undefined,
        observations: { limits: [], warnings: [] },
      };
      const memParam = Number(url.searchParams.get("memoryLimitBytes") ?? "");
      const memoryLimitBytes =
        Number.isFinite(memParam) && memParam > 0 ? Math.floor(memParam) : undefined;
      const deliveryParam = url.searchParams.get("delivery");
      const delivery = nativeSql && !readOnly && deliveryParam ? deliveryParam : undefined;
      const directWritesParam = url.searchParams.get("directWrites");
      const directWrites =
        directWritesParam === "1"
          ? true
          : directWritesParam === "0"
            ? false
            : this.env.WORKERD_DIRECT_WRITES === "1";

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];

      attachExecWebSocket(
        server,
        this.createExecSession({
          shardId: shardParam ?? undefined,
          nativeSql,
          readOnly,
          maxStorageBytes,
          delivery,
          directWrites,
          memoryLimitBytes,
          quotaLimits,
        }),
      );

      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. Shard info: GET /v1/shards/:shardId
    const shardMatch = url.pathname.match(/^\/v1\/shards\/([^/]+)$/);
    if (shardMatch && request.method === "GET") {
      const shardId = decodeURIComponent(shardMatch[1]!);
      await this.ensureHydratedFromR2(shardId);
      const alarmAt = await this.ctx.storage.getAlarm();
      return Response.json({
        shardId,
        databaseSizeBytes: this.ctx.storage.sql.databaseSize,
        maxDatabaseSizeBytes: DEFAULT_MAX_STORAGE_BYTES,
        alarmAt,
        ...(this.quota.enabled ? { quota: this.quota.snapshot() } : {}),
      });
    }

    // 3. Shard wipe: DELETE /v1/shards/:shardId
    if (shardMatch && request.method === "DELETE") {
      const shardId = decodeURIComponent(shardMatch[1]!);
      return await this.withTurn(async () => {
        this.deliveriesReady = false;
        this.lastDeliveryPruneAt = 0;
        this.deliveryWritesSincePrune = 0;
        this.r2HydratedChecked = true;
        this.recentDeliveries.clear();
        this.quota.resetCache();
        await this.env.SHARD_ARCHIVE_R2?.delete(this.r2ArchiveKey(shardId)).catch(() => {});
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
        return Response.json({ ok: true, shardId, wiped: true });
      });
    }

    // 4. Direct SQL execution: POST /v1/shards/:shardId/sql
    const sqlMatch = url.pathname.match(/^\/v1\/shards\/([^/]+)\/sql$/);
    if (sqlMatch && request.method === "POST") {
      const shardId = decodeURIComponent(sqlMatch[1]!);
      await this.ensureHydratedFromR2(shardId);
      let body: {
        statements?: Array<string | { sql: string; params?: unknown[]; kind?: "exec" | "query" | "batch" }>;
        readOnly?: boolean;
        trusted?: boolean;
        dryRun?: boolean;
        maxStorageBytes?: number;
      };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
      }
      if (!Array.isArray(body.statements)) {
        return Response.json(
          { ok: false, error: "Body must include a `statements` array" },
          { status: 400 },
        );
      }
      const readOnly = body.readOnly === true;
      const trusted = body.trusted === true;
      const dryRun = body.dryRun === true;
      const maxStorageBytes =
        typeof body.maxStorageBytes === "number" && body.maxStorageBytes > 0
          ? Math.min(Math.floor(body.maxStorageBytes), DEFAULT_MAX_STORAGE_BYTES)
          : DEFAULT_MAX_STORAGE_BYTES;

      const quota = !trusted && this.quota.enabled ? this.quota : undefined;

      const executeSql = () => {
        let rowsRead = 0;
        let rowsWritten = 0;
        const recordCursor = (
          cursor: SqlStorageCursor<Record<string, SqlStorageValue>>,
          checkReadQuota = false,
        ): void => {
          if (!quota) return;
          const read = cursor.rowsRead;
          const written = cursor.rowsWritten;
          if (Number.isFinite(read) && read > 0) {
            rowsRead += read;
            if (checkReadQuota) quota.checkAfterRead(rowsRead);
          }
          if (Number.isFinite(written) && written > 0) {
            rowsWritten += written;
          }
        };

        try {
          const runStatements = (): unknown[] => {
            const out: unknown[] = [];
            for (const item of body.statements!) {
              const sql = typeof item === "string" ? item : item.sql;
              const rawParams = typeof item === "string" ? [] : (item.params ?? []);
              const checked = checkSqlStatement(sql, readOnly, {
                trusted,
                objectExists: (type, name) => {
                  const existsCursor = this.ctx.storage.sql.exec(
                    "SELECT 1 FROM sqlite_schema WHERE type = ? AND lower(name) = lower(?) LIMIT 1",
                    type,
                    name,
                  );
                  try {
                    return existsCursor.toArray().length > 0;
                  } finally {
                    recordCursor(existsCursor);
                  }
                },
              });
              if (checked.readOnlyNoop) {
                const kind = typeof item !== "string" ? item.kind : undefined;
                if (kind === "batch") out.push({ rows: [], changes: 0, lastInsertRowid: null });
                else out.push(kind === "query" ? { rows: [] } : { changes: 0, lastInsertRowid: null });
                continue;
              }
              const params = decodeSqlParams(rawParams);
              if (checked.isWrite) {
                quota?.checkBeforeWrite(rowsWritten);
                if (this.ctx.storage.sql.databaseSize >= maxStorageBytes) {
                  throw new Error(`The database is full (${maxStorageBytes} bytes at most)`);
                }
              }
              const kind = typeof item !== "string" ? item.kind : undefined;
              const isBatch = kind === "batch";
              const isQuery = kind ? kind === "query" : checked.isQuery;
              const prepared = prepareSqlWithParamOverflow(sql, params);
              const cursor = this.ctx.storage.sql.exec(prepared.sql, ...prepared.bindParams);
              if (isBatch || isQuery) {
                let rows: Record<string, unknown>[];
                try {
                  rows = collectRows(cursor);
                } finally {
                  recordCursor(cursor, true);
                }
                if (checked.isWrite && this.ctx.storage.sql.databaseSize > maxStorageBytes) {
                  throw new Error(`The database is full (${maxStorageBytes} bytes at most)`);
                }
                if (isBatch) {
                  if (!checked.isWrite) {
                    out.push({ rows, changes: 0, lastInsertRowid: null });
                  } else {
                    const metaCursor = this.ctx.storage.sql.exec(
                      "SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid",
                    );
                    let meta: { changes?: number; lastInsertRowid?: number } | undefined;
                    try {
                      meta = metaCursor.toArray()[0] as { changes?: number; lastInsertRowid?: number } | undefined;
                    } finally {
                      recordCursor(metaCursor);
                    }
                    const changes = Number(meta?.changes ?? cursor.rowsWritten ?? 0);
                    const lastInsertRowid = changes > 0 ? Number(meta?.lastInsertRowid ?? 0) : null;
                    out.push({ rows, changes, lastInsertRowid });
                  }
                } else {
                  out.push({ rows });
                }
              } else {
                try {
                  cursor.toArray();
                } finally {
                  recordCursor(cursor, true);
                }
                if (!checked.isWrite) {
                  out.push({ changes: 0, lastInsertRowid: null });
                } else {
                  if (this.ctx.storage.sql.databaseSize > maxStorageBytes) {
                    throw new Error(`The database is full (${maxStorageBytes} bytes at most)`);
                  }
                  const metaCursor = this.ctx.storage.sql.exec(
                    "SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid",
                  );
                  let meta: { changes?: number; lastInsertRowid?: number } | undefined;
                  try {
                    meta = metaCursor.toArray()[0] as { changes?: number; lastInsertRowid?: number } | undefined;
                  } finally {
                    recordCursor(metaCursor);
                  }
                  const changes = Number(meta?.changes ?? cursor.rowsWritten ?? 0);
                  const lastInsertRowid = changes > 0 ? Number(meta?.lastInsertRowid ?? 0) : null;
                  out.push({ changes, lastInsertRowid });
                }
              }
            }
            return out;
          };
          let results!: unknown[];
          try {
            if (dryRun) {
              try {
                this.ctx.storage.transactionSync(() => {
                  results = runStatements();
                  throw DRY_RUN_SENTINEL;
                });
              } catch (err) {
                if (err !== DRY_RUN_SENTINEL) throw err;
              }
            } else {
              results = this.ctx.storage.transactionSync(runStatements);
            }
          } finally {
            quota?.recordEvent(rowsWritten, rowsRead);
          }
          const capsObserved = quota ? quota.drainObservations() : [];
          return Response.json({
            ok: true,
            results,
            databaseSizeBytes: this.ctx.storage.sql.databaseSize,
            ...(capsObserved.length > 0 ? { capsObserved } : {}),
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const status =
            message === READ_ONLY_REFUSAL
              ? 403
              : message.startsWith("The database is full")
                ? 507
                : message.startsWith("SQLite ") && message.includes("limit reached")
                  ? 429
                  : 400;
          return Response.json({ ok: false, error: message }, { status });
        }
      };

      // Pure read-only queries read committed SQLite state directly without queuing behind a long-running
      // `/v1/exec` write turn (NativeSqlSession only mutates SQLite inside synchronous `transactionSync()` on commit).
      return readOnly && !dryRun ? executeSql() : await this.withTurn(executeSql);
    }

    // 5. Append-only SHA-256 verified migrations: POST /v1/shards/:shardId/migrate
    const migrateMatch = url.pathname.match(/^\/v1\/shards\/([^/]+)\/migrate$/);
    if (migrateMatch && request.method === "POST") {
      const shardId = decodeURIComponent(migrateMatch[1]!);
      await this.ensureHydratedFromR2(shardId);
      let text: string;
      try {
        text = await request.text();
      } catch {
        return Response.json({ ok: false, error: "Failed to read migration request" }, { status: 503 });
      }
      let body: { sqls?: unknown; maxStorageBytes?: number };
      try {
        body = JSON.parse(text);
      } catch {
        return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
      }
      if (!Array.isArray(body?.sqls) || !body.sqls.every((s) => typeof s === "string")) {
        return Response.json(
          { ok: false, error: "Body must include a `sqls` array of SQL strings" },
          { status: 400 },
        );
      }
      const sqls = body.sqls as string[];
      const maxStorageBytes =
        typeof body.maxStorageBytes === "number" && body.maxStorageBytes > 0
          ? Math.min(Math.floor(body.maxStorageBytes), DEFAULT_MAX_STORAGE_BYTES)
          : DEFAULT_MAX_STORAGE_BYTES;

      const hashes = sqls.map((s) => sha256Hex(s));

      const verifiedPrefixLength = () => {
        const exists =
          this.ctx.storage.sql
            .exec("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '_camel_migrations'")
            .toArray().length > 0;
        const existing = exists
          ? (this.ctx.storage.sql
              .exec("SELECT id, checksum FROM _camel_migrations ORDER BY id ASC")
              .toArray() as Array<{ id: number; checksum: string }>)
          : [];
        if (existing.length > sqls.length) {
          throw new Error("Migrations are append-only: an applied migration was removed");
        }
        for (let i = 0; i < existing.length; i++) {
          if (Number(existing[i]!.id) !== i || existing[i]!.checksum !== hashes[i]) {
            throw new Error(`Migration ${i + 1} changed after it was applied`);
          }
        }
        return existing.length;
      };

      // A handler can hold the turn across tool calls longer than the HTTP migration timeout.
      // Only handlers may be ahead of us here, and their SQL cannot change _camel_migrations.
      // Verify synchronously against committed rows. Anything else is re-read under the lock.
      if (this.turnDepth > 0 && this.adminTurns === 0) {
        try {
          if (verifiedPrefixLength() === hashes.length) {
            return Response.json({
              ok: true, shardId, queueWaitMs: 0, applied: 0, total: sqls.length, databaseSizeBytes: this.ctx.storage.sql.databaseSize,
            });
          }
        } catch {
          // Preserve the migration endpoint's normal conflict and error responses below.
        }
      }

      return await this.withTurn((queueWaitMs) => {
        try {
          const summary = this.ctx.storage.transactionSync(() => {
            const applied = verifiedPrefixLength();
            if (applied === sqls.length) {
              return { applied: 0, total: sqls.length };
            }
            this.ctx.storage.sql.exec(
              "CREATE TABLE IF NOT EXISTS _camel_migrations (id INTEGER PRIMARY KEY, checksum TEXT NOT NULL)",
            );
            for (let i = applied; i < sqls.length; i++) {
              const statements = splitSqlStatements(sqls[i]!);
              for (const stmt of statements) {
                const { isWrite } = checkSqlStatement(stmt, false, { trusted: false });
                if (isWrite && this.ctx.storage.sql.databaseSize >= maxStorageBytes) {
                  throw new Error(`The database is full (${maxStorageBytes} bytes at most)`);
                }
                try {
                  this.ctx.storage.sql.exec(stmt).toArray();
                } catch (error) {
                  // Keep the original migration text/checksum. Creating obsolete template tables or changing
                  // an applied prefix would break other servers that already completed this same cleanup.
                  const target = missingMigrationCleanupTarget(stmt, error);
                  if (target === null || this.ctx.storage.sql.exec(
                    "SELECT 1 FROM sqlite_schema WHERE type IN ('table', 'view') AND name = ? COLLATE NOCASE",
                    target,
                  ).toArray().length) throw error;
                }
                if (isWrite && this.ctx.storage.sql.databaseSize > maxStorageBytes) {
                  throw new Error(`The database is full (${maxStorageBytes} bytes at most)`);
                }
              }
              this.ctx.storage.sql.exec(
                "INSERT INTO _camel_migrations (id, checksum) VALUES (?, ?)",
                i,
                hashes[i]!,
              );
            }
            return { applied: sqls.length - applied, total: sqls.length };
          });
          return Response.json({
            ok: true,
            shardId,
            queueWaitMs,
            applied: summary.applied,
            total: summary.total,
            databaseSizeBytes: this.ctx.storage.sql.databaseSize,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const status = message.startsWith("The database is full")
            ? 507
            : message.includes("append-only") || message.includes("changed after it was applied")
              ? 409
              : 400;
          // A trigger can RAISE arbitrary text, including a platform reset message.
          const sqlError = /: SQLITE_/.test(message) || (err as { code?: string })?.code === "ERR_SQLITE_ERROR";
          return Response.json({ ok: false, error: message, queueWaitMs, sqlError }, { status });
        }
      }, "migrate", shardId);
    }

    // 6. Paginated logical export with deterministic SHA-256 checksums: POST /v1/shards/:shardId/export
    const exportMatch = url.pathname.match(/^\/v1\/shards\/([^/]+)\/export$/);
    if (exportMatch && request.method === "POST") {
      const shardId = decodeURIComponent(exportMatch[1]!);
      if (!url.searchParams.get("noHydrate")) {
        await this.ensureHydratedFromR2(shardId);
      }
      let body: {
        cursor?: ExportCursor | null;
        maxRowsPerPage?: number;
        maxBytesPerPage?: number;
        includeSchema?: boolean;
        includeChecksums?: boolean;
        statsOnly?: boolean;
      } = {};
      try {
        const text = await request.text();
        if (text.trim()) body = JSON.parse(text) as typeof body;
      } catch {
        return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
      }

      const maxRowsPerPage = Math.max(
        1,
        Math.min(5000, Math.floor(Number(body.maxRowsPerPage ?? 1000) || 1000)),
      );
      const maxBytesPerPage = Math.max(
        64 * 1024,
        Math.min(8 * 1024 * 1024, Math.floor(Number(body.maxBytesPerPage ?? 2 * 1024 * 1024) || 2 * 1024 * 1024)),
      );

      return await this.withTurn(() => {
        try {
          const schema = readShardSchema(this.ctx.storage.sql);
          if (body.statsOnly === true) {
            const stats = computeShardStats(this.ctx.storage.sql, schema);
            return Response.json({
              ok: true,
              shardId,
              ...(body.includeSchema ? { schema } : {}),
              chunks: [],
              nextCursor: null,
              done: true,
              stats,
            });
          }

          const wrMap = readWithoutRowidMap(this.ctx.storage.sql);
          const startCursor = body.cursor ?? null;
          let tableIndex = startCursor ? Math.max(0, Math.floor(startCursor.tableIndex)) : 0;
          let afterRowid = startCursor?.afterRowid;
          let offset = startCursor?.offset ?? 0;

          const chunks: ExportChunk[] = [];
          let totalRowsSent = 0;
          let totalBytesSent = 0;
          let nextCursor: ExportCursor | null = null;

          while (tableIndex < schema.tables.length) {
            const tbl = schema.tables[tableIndex]!;
            const meta = getTableMeta(this.ctx.storage.sql, tbl.name, wrMap);
            if (meta.columns.length === 0) {
              tableIndex++;
              afterRowid = undefined;
              offset = 0;
              continue;
            }

            const remainingRows = maxRowsPerPage - totalRowsSent;
            if (remainingRows <= 0) {
              nextCursor = {
                tableIndex,
                ...(afterRowid !== undefined ? { afterRowid } : {}),
                ...(meta.rowidExpr === null ? { offset } : {}),
              };
              break;
            }

            const proj = buildExactSelectProjection(meta.columns, meta.rowidExpr);
            // Fetch up to remainingRows + 1 so we know whether more rows remain in this table.
            const fetchLimit = remainingRows + 1;
            let rawRows: Record<string, SqlStorageValue>[];
            if (meta.rowidExpr !== null) {
              if (afterRowid !== undefined) {
                rawRows = this.ctx.storage.sql
                  .exec(
                    `SELECT ${proj} FROM ${quoteIdent(meta.name)} WHERE ${meta.rowidExpr} > ? ORDER BY ${meta.rowidExpr} ASC LIMIT ?`,
                    afterRowid,
                    fetchLimit,
                  )
                  .toArray();
              } else {
                rawRows = this.ctx.storage.sql
                  .exec(
                    `SELECT ${proj} FROM ${quoteIdent(meta.name)} ORDER BY ${meta.rowidExpr} ASC LIMIT ?`,
                    fetchLimit,
                  )
                  .toArray();
              }
            } else {
              const orderCols = (meta.pkColumns.length > 0 ? meta.pkColumns : meta.columns)
                .map((c) => `${quoteIdent(c)} ASC`)
                .join(", ");
              rawRows = this.ctx.storage.sql
                .exec(
                  `SELECT ${proj} FROM ${quoteIdent(meta.name)} ORDER BY ${orderCols} LIMIT ? OFFSET ?`,
                  fetchLimit,
                  offset,
                )
                .toArray();
            }

            const hasMoreInTable = rawRows.length > remainingRows;
            const candidateCount = Math.min(rawRows.length, remainingRows);
            const rowsOut: unknown[][] = [];
            let stoppedEarlyByBytes = false;
            let lastRowid: number | undefined = afterRowid;
            let consumed = 0;

            for (let r = 0; r < candidateCount; r++) {
              const rawRow = rawRows[r]!;
              const encoded = decodeExactRow(rawRow, meta.columns.length);
              const rowBytes = JSON.stringify(encoded).length;
              if (totalRowsSent > 0 && totalBytesSent + rowBytes > maxBytesPerPage) {
                stoppedEarlyByBytes = true;
                break;
              }
              rowsOut.push(encoded);
              totalRowsSent++;
              totalBytesSent += rowBytes;
              consumed++;
              if (meta.rowidExpr !== null) {
                lastRowid = Number(rawRow.__rid);
              }
            }

            if (rowsOut.length > 0) {
              chunks.push({ table: meta.name, columns: meta.columns, rows: rowsOut });
            }

            if (stoppedEarlyByBytes || hasMoreInTable) {
              if (meta.rowidExpr !== null) {
                nextCursor = {
                  tableIndex,
                  ...(lastRowid !== undefined ? { afterRowid: lastRowid } : {}),
                };
              } else {
                nextCursor = { tableIndex, offset: offset + consumed };
              }
              break;
            }

            // Finished this table cleanly; advance to next table.
            tableIndex++;
            afterRowid = undefined;
            offset = 0;
          }

          const done = nextCursor === null;
          const includeSchema = body.includeSchema ?? startCursor === null;
          const includeChecksums = body.includeChecksums ?? done;

          return Response.json({
            ok: true,
            shardId,
            ...(includeSchema ? { schema } : {}),
            chunks,
            nextCursor,
            done,
            ...(includeChecksums ? { stats: computeShardStats(this.ctx.storage.sql, schema) } : {}),
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return Response.json({ ok: false, error: message }, { status: 400 });
        }
      });
    }

    // 7. Idempotent chunked import: POST /v1/shards/:shardId/import
    const importMatch = url.pathname.match(/^\/v1\/shards\/([^/]+)\/import$/);
    if (importMatch && request.method === "POST") {
      const shardId = decodeURIComponent(importMatch[1]!);
      let body: {
        mode?: "reset" | "append" | "finalize";
        schema?: Partial<ShardSchemaDump>;
        chunks?: ExportChunk[];
        replace?: boolean;
        maxStorageBytes?: number;
      };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
      }

      const mode = body.mode;
      if (mode !== "reset" && mode !== "append" && mode !== "finalize") {
        return Response.json(
          { ok: false, error: 'mode must be "reset", "append", or "finalize"' },
          { status: 400 },
        );
      }
      const maxStorageBytes =
        typeof body.maxStorageBytes === "number" && body.maxStorageBytes > 0
          ? Math.min(Math.floor(body.maxStorageBytes), DEFAULT_MAX_STORAGE_BYTES)
          : DEFAULT_MAX_STORAGE_BYTES;

      return await this.withTurn(() => {
        try {
          if (mode === "reset") {
            this.deliveriesReady = false;
            this.lastDeliveryPruneAt = 0;
            this.deliveryWritesSincePrune = 0;
            this.r2HydratedChecked = true;
            this.recentDeliveries.clear();
            this.quota.resetCache();
            const tables = body.schema?.tables;
            if (!Array.isArray(tables)) {
              return Response.json(
                { ok: false, error: 'mode "reset" requires schema.tables array' },
                { status: 400 },
              );
            }
            this.ctx.storage.sql.exec("PRAGMA foreign_keys = OFF");
            try {
              this.ctx.storage.transactionSync(() => {
                // Drop existing views, triggers, indexes, tables (excluding sqlite_* and _cf_*)
                const existing = this.ctx.storage.sql
                  .exec(
                    "SELECT type, name, sql FROM sqlite_schema WHERE type IN ('view', 'trigger', 'index', 'table')",
                  )
                  .toArray() as Array<{ type: string; name: string; sql: string | null }>;
                for (const obj of existing) {
                  if (obj.type === "view" && !isInternalSchemaName(obj.name)) {
                    this.ctx.storage.sql.exec(`DROP VIEW IF EXISTS ${quoteIdent(obj.name)}`);
                  }
                }
                for (const obj of existing) {
                  if (obj.type === "trigger" && !isInternalSchemaName(obj.name)) {
                    this.ctx.storage.sql.exec(`DROP TRIGGER IF EXISTS ${quoteIdent(obj.name)}`);
                  }
                }
                for (const obj of existing) {
                  if (obj.type === "index" && obj.sql !== null && !isInternalSchemaName(obj.name)) {
                    this.ctx.storage.sql.exec(`DROP INDEX IF EXISTS ${quoteIdent(obj.name)}`);
                  }
                }
                for (const obj of existing) {
                  if (obj.type === "table" && !isInternalSchemaName(obj.name)) {
                    this.ctx.storage.sql.exec(`DROP TABLE IF EXISTS ${quoteIdent(obj.name)}`);
                  }
                }
                const hasSeq =
                  this.ctx.storage.sql
                    .exec("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sqlite_sequence'")
                    .toArray().length > 0;
                if (hasSeq) {
                  this.ctx.storage.sql.exec(
                    "DELETE FROM sqlite_sequence WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
                  );
                }

                // Create base tables (without indexes/triggers/views yet so bulk append runs cleanly)
                for (const tbl of tables) {
                  if (!tbl || typeof tbl.name !== "string" || typeof tbl.sql !== "string") {
                    throw new Error("Each schema.tables entry must have string name and sql");
                  }
                  if (isInternalSchemaName(tbl.name)) continue;
                  this.ctx.storage.sql.exec(tbl.sql).toArray();
                }

                if (this.ctx.storage.sql.databaseSize > maxStorageBytes) {
                  throw new Error(`The database is full (${maxStorageBytes} bytes at most)`);
                }
              });
            } finally {
              this.ctx.storage.sql.exec("PRAGMA foreign_keys = ON");
            }
            return Response.json({
              ok: true,
              shardId,
              mode: "reset",
              tablesCreated: tables.filter((t) => !isInternalSchemaName(t.name)).length,
              databaseSizeBytes: this.ctx.storage.sql.databaseSize,
            });
          }

          if (mode === "append") {
            const chunks = body.chunks;
            if (!Array.isArray(chunks)) {
              return Response.json(
                { ok: false, error: 'mode "append" requires a `chunks` array' },
                { status: 400 },
              );
            }
            const verb = body.replace === false ? "INSERT" : "INSERT OR REPLACE";
            let rowsInserted = 0;

            this.ctx.storage.sql.exec("PRAGMA foreign_keys = OFF");
            try {
              this.ctx.storage.transactionSync(() => {
                if (this.ctx.storage.sql.databaseSize >= maxStorageBytes) {
                  throw new Error(`The database is full (${maxStorageBytes} bytes at most)`);
                }
                for (const chunk of chunks) {
                  if (
                    !chunk ||
                    typeof chunk.table !== "string" ||
                    !Array.isArray(chunk.columns) ||
                    chunk.columns.length === 0 ||
                    !Array.isArray(chunk.rows)
                  ) {
                    throw new Error("Invalid import chunk");
                  }
                  if (isInternalSchemaName(chunk.table)) {
                    throw new Error(`Cannot import into internal table ${chunk.table}`);
                  }
                  const quotedTable = quoteIdent(chunk.table);
                  const colList = chunk.columns.map(quoteIdent).join(", ");
                  const defaultPlaceholders = chunk.columns.map(() => "?").join(", ");
                  const defaultStmt = `${verb} INTO ${quotedTable} (${colList}) VALUES (${defaultPlaceholders})`;

                  for (const row of chunk.rows) {
                    if (!Array.isArray(row) || row.length !== chunk.columns.length) {
                      throw new Error(`Row length mismatch for table ${chunk.table}`);
                    }
                    let hasUnsafeBigInt = false;
                    const decoded: SqlParamValue[] = new Array(row.length);
                    for (let i = 0; i < row.length; i++) {
                      const val = decodeSqlParam(row[i]);
                      if (typeof val === "bigint") hasUnsafeBigInt = true;
                      decoded[i] = val;
                    }
                    if (!hasUnsafeBigInt) {
                      this.ctx.storage.sql.exec(defaultStmt, ...(decoded as SqlStorageValue[])).toArray();
                    } else {
                      // Use CAST(? AS INTEGER) for 64-bit BigInts outside safe JS number range so
                      // SQLite stores exact 64-bit INTEGER even in untyped / ANY columns!
                      const placeholders = decoded
                        .map((v) => (typeof v === "bigint" ? "CAST(? AS INTEGER)" : "?"))
                        .join(", ");
                      const stmt = `${verb} INTO ${quotedTable} (${colList}) VALUES (${placeholders})`;
                      this.ctx.storage.sql.exec(stmt, ...bindableParams(decoded)).toArray();
                    }
                    rowsInserted++;
                  }
                }
                if (this.ctx.storage.sql.databaseSize > maxStorageBytes) {
                  throw new Error(`The database is full (${maxStorageBytes} bytes at most)`);
                }
              });
            } finally {
              this.ctx.storage.sql.exec("PRAGMA foreign_keys = ON");
            }
            return Response.json({
              ok: true,
              shardId,
              mode: "append",
              rowsInserted,
              databaseSizeBytes: this.ctx.storage.sql.databaseSize,
            });
          }

          // mode === "finalize"
          const stats = this.ctx.storage.transactionSync(() => {
            const existingMap = new Map<string, string>();
            const existingRows = this.ctx.storage.sql
              .exec("SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL")
              .toArray() as Array<{ type: string; name: string; sql: string }>;
            for (const r of existingRows) {
              existingMap.set(`${r.type}:${r.name}`, r.sql.trim());
            }

            const applyIfMissing = (
              type: "index" | "view" | "trigger",
              items?: Array<{ name: string; sql: string }>,
            ) => {
              if (!Array.isArray(items)) return;
              for (const item of items) {
                if (!item || typeof item.name !== "string" || typeof item.sql !== "string") {
                  throw new Error(`Invalid schema.${type} entry`);
                }
                if (isInternalSchemaName(item.name)) continue;
                const key = `${type}:${item.name}`;
                if (existingMap.has(key)) {
                  if (existingMap.get(key) === item.sql.trim()) continue;
                  this.ctx.storage.sql.exec(`DROP ${type.toUpperCase()} IF EXISTS ${quoteIdent(item.name)}`);
                }
                this.ctx.storage.sql.exec(item.sql).toArray();
                existingMap.set(key, item.sql.trim());
              }
            };

            applyIfMissing("index", body.schema?.indexes);
            applyIfMissing("view", body.schema?.views);
            applyIfMissing("trigger", body.schema?.triggers);

            if (Array.isArray(body.schema?.sequences) && body.schema.sequences.length > 0) {
              const hasSeq =
                this.ctx.storage.sql
                  .exec("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sqlite_sequence'")
                  .toArray().length > 0;
              if (hasSeq) {
                this.ctx.storage.sql.exec(
                  "DELETE FROM sqlite_sequence WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
                );
                for (const s of body.schema.sequences) {
                  if (isInternalSchemaName(s.name)) continue;
                  this.ctx.storage.sql.exec(
                    "INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)",
                    s.name,
                    Number(s.seq),
                  );
                }
              }
            }

            if (this.ctx.storage.sql.databaseSize > maxStorageBytes) {
              throw new Error(`The database is full (${maxStorageBytes} bytes at most)`);
            }
            return computeShardStats(this.ctx.storage.sql);
          });

          return Response.json({
            ok: true,
            shardId,
            mode: "finalize",
            databaseSizeBytes: this.ctx.storage.sql.databaseSize,
            stats,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const status = message.startsWith("The database is full") ? 507 : 400;
          return Response.json({ ok: false, error: message }, { status });
        }
      });
    }

    return Response.json({ ok: false, error: "Not found" }, { status: 404 });
  }
}
