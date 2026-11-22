// SQLite-backed BotShardDO Durable Object for camel-bots on workerd.
//
// Features:
// - WebSocket `/v1/exec` upgrades running QuickJS-NG WASM (`attachExecWebSocket`)
// - Native SQLite mode (`?nativeSql=1`): intercepts `sql_exec`, `sql_query`, `sql_begin`,
//   `sql_commit`, `sql_rollback` directly against `this.ctx.storage.sql`, forwarding all other
//   tools (`discord_*`, `ai`, `fetch`, `files_*`, etc.) over the WebSocket to the trusted host
// - Maps imperative `sql_begin`/`sql_commit`/`sql_rollback` (including nested transactions /
//   savepoints!) onto `workerd`'s native `this.ctx.storage.transaction(async () => ...)` via a
//   lexically-contained command loop
// - Enforces 100 MiB storage cap via `this.ctx.storage.sql.databaseSize`
// - Enforces `readOnly` SQL statement guard (`?readOnly=1`)
// - Handles `$bytes` (base64 <-> ArrayBuffer/Uint8Array) and `$bigint` parameter/row encoding
// - HTTP management endpoints: GET /v1/shards/:id, POST /v1/shards/:id/sql, DELETE /v1/shards/:id
// - Native DO `alarm()` hook for scheduled runs

import { DurableObject } from "cloudflare:workers";
import { attachExecWebSocket } from "./quickjs-engine.ts";
import { encodePng } from "./png.ts";
import { renderSvg } from "./svg.ts";

export interface BotShardEnv {
  BOT_SHARD_DO: DurableObjectNamespace<BotShardDO>;
  WORKERD_AUTH_TOKEN?: string;
}

export const DEFAULT_MAX_STORAGE_BYTES = 100 * 1024 * 1024; // 100 MiB
const MAX_TRANSACTIONS = 16;
const MAX_ROWS = 10_000;
const MAX_RESULT_BYTES = 4 * 1024 * 1024;
const READ_ONLY_REFUSAL = "data handlers only read; do this in a method";
const OUT_OF_ORDER =
  "ctx.sql: a transaction ended out of order (two ran side by side, or one wasn't awaited), so this event's writes are undone: run transactions one after another, each awaited";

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
// SQL statement tokenizer & readOnly / safety guard (ported from src/storage/sql-text.ts)
// ============================================================================
function sqlWords(sql: string): string[] {
  const out: string[] = [];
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
      const close = char === "[" ? "]" : char;
      let end = index + 1;
      for (;;) {
        end = sql.indexOf(close, end);
        if (end < 0) {
          end = sql.length;
          break;
        }
        if (close !== "]" && sql[end + 1] === close) {
          end += 2;
          continue;
        }
        end++;
        break;
      }
      out.push(char === "'" ? "'" : '"');
      index = end;
      continue;
    }
    if (char === "(" || char === ")" || char === ";" || char === ",") {
      out.push(char);
      index++;
      continue;
    }
    let end = index + 1;
    while (end < sql.length && /[A-Za-z0-9_$]/.test(char) && /[A-Za-z0-9_$]/.test(sql[end]!)) end++;
    out.push(sql.slice(index, end).toUpperCase());
    index = end;
  }
  return out;
}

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
]);

function checkSqlStatement(sql: string, readOnly: boolean): { isWrite: boolean } {
  if (typeof sql !== "string") throw new Error("SQL must be a string");
  const words = sqlWords(sql);
  while (words.at(-1) === ";") words.pop();
  if (words.length === 0) throw new Error("Empty SQL");

  // Refuse multiple statements in one call (allowing BEGIN...END inside triggers / CASE...END).
  let depth = 0;
  for (const w of words) {
    if (w === "BEGIN" || w === "CASE") depth++;
    else if (w === "END") depth = Math.max(0, depth - 1);
    else if (w === ";" && depth === 0) throw new Error("Run one statement per call");
  }

  const first = words[0]!;
  if (TX_CONTROL_KEYWORDS.has(first)) {
    throw new Error("Use ctx.sql.transaction() instead of raw SQL transaction statements");
  }

  // Detect write statements even inside CTEs (`WITH ... INSERT/UPDATE/DELETE`) or EXPLAIN.
  let isWrite = false;
  if (first === "SELECT" || first === "VALUES") {
    isWrite = false;
  } else if (first === "WITH") {
    let paren = 0;
    for (const w of words) {
      if (w === "(") paren++;
      else if (w === ")") paren = Math.max(0, paren - 1);
      else if (paren === 0 && WRITE_KEYWORDS.has(w)) {
        isWrite = true;
        break;
      }
    }
  } else if (first === "EXPLAIN") {
    const rest = words[1] === "QUERY" && words[2] === "PLAN" ? words.slice(3) : words.slice(1);
    isWrite = rest.length === 0 || (rest[0] !== "SELECT" && rest[0] !== "VALUES");
  } else {
    isWrite = true;
  }

  if (readOnly && isWrite) {
    throw new Error(READ_ONLY_REFUSAL);
  }
  return { isWrite };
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
      // Use exact JS number when within safe integer range (workerd SqlStorageValue accepts number | string | null | ArrayBuffer);
      // if outside safe integer range, pass string or bigint depending on runtime support (handled in execWithParams).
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

// ============================================================================
// Lexically-Contained Native Transaction Session over workerd storage.transaction()
// ============================================================================
const ROLLBACK_SENTINEL = Symbol("NativeSqlRollback");

interface TxCommand {
  kind: "exec" | "query" | "begin" | "commit" | "rollback";
  sql?: string;
  params?: unknown[];
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

interface TxFrame {
  depth: number;
  push: (cmd: TxCommand) => void;
}

export class NativeSqlSession {
  private readonly storage: DurableObjectStorage;
  private readonly readOnly: boolean;
  private readonly maxStorageBytes: number;
  private readonly txStack: TxFrame[] = [];
  private serialChain: Promise<void> = Promise.resolve();
  private brokenError: Error | null = null;

  constructor(
    storage: DurableObjectStorage,
    opts: { readOnly?: boolean; maxStorageBytes?: number } = {},
  ) {
    this.storage = storage;
    this.readOnly = opts.readOnly === true;
    this.maxStorageBytes = opts.maxStorageBytes ?? DEFAULT_MAX_STORAGE_BYTES;
  }

  private checkStorageCap(): void {
    const currentBytes = this.storage.sql.databaseSize;
    if (currentBytes >= this.maxStorageBytes) {
      throw new Error(`The database is full (${this.maxStorageBytes} bytes at most)`);
    }
  }

  private runStatementRaw(sql: string, rawParams: unknown[]): SqlStorageCursor<Record<string, SqlStorageValue>> {
    const params = decodeSqlParams(rawParams);
    // Workerd SqlStorageValue accepts string | number | null | ArrayBuffer.
    // For bigints outside safe integer range, fall back cleanly if workerd rejects bigint bindings.
    const hasBigInt = params.some((p) => typeof p === "bigint");
    if (!hasBigInt) {
      return this.storage.sql.exec(sql, ...(params as SqlStorageValue[]));
    }
    try {
      return this.storage.sql.exec(sql, ...(params as unknown as SqlStorageValue[]));
    } catch {
      // Fallback: inline bigints via CAST(? AS INTEGER) or string representation if runtime doesn't accept JS BigInt
      const coerced = params.map((p) => (typeof p === "bigint" ? p.toString() : p));
      return this.storage.sql.exec(sql, ...(coerced as SqlStorageValue[]));
    }
  }

  private execRaw(sql: string, rawParams: unknown[]): { changes: number; lastInsertRowid: number | null } {
    const { isWrite } = checkSqlStatement(sql, this.readOnly);
    if (isWrite) this.checkStorageCap();
    const cursor = this.runStatementRaw(sql, rawParams);
    // Drain cursor so SQLite executes the statement completely.
    cursor.toArray();
    if (!isWrite) {
      return { changes: 0, lastInsertRowid: null };
    }
    // Check storage cap again after write in case this single statement pushed DB past cap.
    if (this.storage.sql.databaseSize > this.maxStorageBytes) {
      throw new Error(`The database is full (${this.maxStorageBytes} bytes at most)`);
    }
    const meta = this.storage.sql
      .exec("SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid")
      .toArray()[0] as { changes?: number; lastInsertRowid?: number } | undefined;
    const changes = Number(meta?.changes ?? cursor.rowsWritten ?? 0);
    const lastInsertRowid = changes > 0 ? Number(meta?.lastInsertRowid ?? 0) : null;
    return { changes, lastInsertRowid };
  }

  private queryRaw(sql: string, rawParams: unknown[]): Record<string, unknown>[] {
    const { isWrite } = checkSqlStatement(sql, this.readOnly);
    if (isWrite) this.checkStorageCap();
    const cursor = this.runStatementRaw(sql, rawParams);
    const rows: Record<string, unknown>[] = [];
    let bytes = 0;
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
    return rows;
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.serialChain.then(fn, fn);
    this.serialChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private sendToTop(cmd: Omit<TxCommand, "resolve" | "reject">): Promise<unknown> {
    const top = this.txStack[this.txStack.length - 1];
    if (!top) return Promise.reject(new Error("No transaction is open"));
    return new Promise((resolve, reject) => {
      top.push({ ...cmd, resolve, reject });
    });
  }

  /**
   * Opens one lexical `this.storage.transaction(async () => ...)` level at `depth`.
   * Commands targeting this transaction (or nested child `begin` commands) execute lexically
   * INSIDE the `storage.transaction` closure. Commit returns cleanly; rollback throws
   * `ROLLBACK_SENTINEL` so `workerd` rolls back the SQLite savepoint/transaction atomically.
   */
  private runTxLevel(depth: number, onEntered: () => void): Promise<void> {
    let postTxResolve: (() => void) | null = null;
    let entered = false;

    const txPromise = this.storage.transaction(async () => {
      const queue: TxCommand[] = [];
      let notify: (() => void) | null = null;
      const push = (cmd: TxCommand) => {
        queue.push(cmd);
        if (notify) {
          const fn = notify;
          notify = null;
          fn();
        }
      };

      this.txStack.push({ depth, push });
      entered = true;
      onEntered();

      try {
        while (true) {
          while (queue.length === 0) {
            await new Promise<void>((r) => {
              notify = r;
            });
          }
          const cmd = queue.shift()!;
          if (cmd.kind === "exec") {
            try {
              cmd.resolve(this.execRaw(cmd.sql!, cmd.params!));
            } catch (err) {
              cmd.reject(err);
            }
          } else if (cmd.kind === "query") {
            try {
              cmd.resolve(this.queryRaw(cmd.sql!, cmd.params!));
            } catch (err) {
              cmd.reject(err);
            }
          } else if (cmd.kind === "begin") {
            const childDepth = depth + 1;
            if (childDepth > MAX_TRANSACTIONS) {
              cmd.reject(new Error(`Transactions nest ${MAX_TRANSACTIONS} deep at most`));
              continue;
            }
            // Start nested `storage.transaction` lexically inside THIS parent transaction!
            // Parent awaits child completion (while incoming commands route to txStack[top] = child).
            try {
              await this.runTxLevel(childDepth, () => {
                cmd.resolve(childDepth);
              });
            } catch (err) {
              if (err !== ROLLBACK_SENTINEL) {
                throw err;
              }
              // Child rolled back its own savepoint cleanly; parent continues!
            }
          } else if (cmd.kind === "commit") {
            this.txStack.pop();
            postTxResolve = () => cmd.resolve(null);
            return;
          } else if (cmd.kind === "rollback") {
            this.txStack.pop();
            postTxResolve = () => cmd.resolve(null);
            throw ROLLBACK_SENTINEL;
          }
        }
      } finally {
        if (this.txStack.length > 0 && this.txStack[this.txStack.length - 1]!.depth === depth) {
          this.txStack.pop();
        }
      }
    });

    return txPromise.then(
      () => {
        postTxResolve?.();
      },
      (err) => {
        if (err === ROLLBACK_SENTINEL) {
          postTxResolve?.();
          throw ROLLBACK_SENTINEL;
        }
        if (!entered) throw err;
        postTxResolve?.();
        throw err;
      },
    );
  }

  exec(sql: string, params: unknown[] = []): Promise<{ changes: number; lastInsertRowid: number | null }> {
    return this.serialize(async () => {
      if (this.brokenError) throw this.brokenError;
      if (this.txStack.length === 0) {
        return this.execRaw(sql, params);
      }
      return (await this.sendToTop({ kind: "exec", sql, params })) as {
        changes: number;
        lastInsertRowid: number | null;
      };
    });
  }

  query(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
    return this.serialize(async () => {
      if (this.brokenError) throw this.brokenError;
      if (this.txStack.length === 0) {
        return this.queryRaw(sql, params);
      }
      return (await this.sendToTop({ kind: "query", sql, params })) as Record<string, unknown>[];
    });
  }

  begin(): Promise<number> {
    return this.serialize(async () => {
      if (this.brokenError) throw this.brokenError;
      if (this.txStack.length >= MAX_TRANSACTIONS) {
        throw new Error(`Transactions nest ${MAX_TRANSACTIONS} deep at most`);
      }
      if (this.txStack.length === 0) {
        return await new Promise<number>((resolve, reject) => {
          let settled = false;
          this.runTxLevel(1, () => {
            if (!settled) {
              settled = true;
              resolve(1);
            }
          }).catch((err) => {
            if (err === ROLLBACK_SENTINEL) return;
            if (!settled) {
              settled = true;
              reject(err);
            }
          });
        });
      }
      return (await this.sendToTop({ kind: "begin" })) as number;
    });
  }

  commit(depth?: number): Promise<null> {
    return this.serialize(async () => {
      if (this.brokenError) throw this.brokenError;
      if (this.txStack.length === 0 && depth === undefined) {
        throw new Error("No transaction is open");
      }
      if (depth !== undefined && (depth < 1 || depth !== this.txStack.length)) {
        this.brokenError = new Error(OUT_OF_ORDER);
        throw this.brokenError;
      }
      await this.sendToTop({ kind: "commit" });
      return null;
    });
  }

  rollback(depth?: number): Promise<null> {
    return this.serialize(async () => {
      if (this.brokenError) throw this.brokenError;
      if (this.txStack.length === 0 && depth === undefined) {
        throw new Error("No transaction is open");
      }
      const level = depth ?? this.txStack.length;
      if (level < 1 || level > this.txStack.length) {
        this.brokenError = new Error(OUT_OF_ORDER);
        throw this.brokenError;
      }
      while (this.txStack.length >= level) {
        await this.sendToTop({ kind: "rollback" });
      }
      return null;
    });
  }

  /** Roll back any transactions still open when an execution finishes, throws, or disconnects. */
  async abortAll(): Promise<void> {
    await this.serialize(async () => {
      while (this.txStack.length > 0) {
        try {
          await this.sendToTop({ kind: "rollback" });
        } catch {
          break;
        }
      }
    });
  }
}

// ============================================================================
// BotShardDO Durable Object Class
// ============================================================================
export class BotShardDO extends DurableObject<BotShardEnv> {
  async alarm(): Promise<void> {
    // Native DO alarm hook for scheduled runs.
    // Records last alarm invocation in internal metadata table if present; ready for Phase 2/3 dispatch.
    try {
      const hasTable =
        this.ctx.storage.sql
          .exec("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '_camel_do_alarms'")
          .toArray().length > 0;
      if (!hasTable) return;
      const now = Date.now();
      this.ctx.storage.sql.exec(
        "UPDATE _camel_do_alarms SET fired_at = ? WHERE fire_at <= ? AND fired_at IS NULL",
        now,
        now + 50,
      );
      const next = this.ctx.storage.sql
        .exec("SELECT MIN(fire_at) AS next_at FROM _camel_do_alarms WHERE fired_at IS NULL")
        .toArray()[0] as { next_at?: number | null } | undefined;
      if (next?.next_at !== null && next?.next_at !== undefined) {
        await this.ctx.storage.setAlarm(Number(next.next_at));
      }
    } catch {
      // Never crash DO on alarm bookkeeping failure
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // 1. WebSocket execution endpoint: GET /v1/exec
    if (url.pathname === "/v1/exec") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return Response.json({ ok: false, error: "Expected WebSocket upgrade" }, { status: 426 });
      }
      const nativeSql = url.searchParams.get("nativeSql") === "1";
      const nativeImages = url.searchParams.get("nativeImages") === "1";
      const readOnly = url.searchParams.get("readOnly") === "1";
      const maxStorageParam = Number(url.searchParams.get("maxStorageBytes") ?? "");
      const maxStorageBytes =
        Number.isFinite(maxStorageParam) && maxStorageParam > 0
          ? Math.floor(maxStorageParam)
          : DEFAULT_MAX_STORAGE_BYTES;
      const memParam = Number(url.searchParams.get("memoryLimitBytes") ?? "");
      const memoryLimitBytes =
        Number.isFinite(memParam) && memParam > 0 ? Math.floor(memParam) : undefined;

      const sqlSession = nativeSql
        ? new NativeSqlSession(this.ctx.storage, { readOnly, maxStorageBytes })
        : null;

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];

      attachExecWebSocket(server, {
        memoryLimitBytes,
        interceptTool:
          sqlSession || nativeImages
            ? (name, rawArgs) => {
                const args = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<
                  string,
                  unknown
                >;
                if (sqlSession) {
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
                if (nativeImages) {
                  if (name === "images_render_svg" && typeof args.svg === "string") {
                    const opts = (args.options ?? {}) as {
                      width?: number;
                      height?: number;
                      background?: string;
                    };
                    return renderSvg(args.svg, opts).then((res) => ({
                      dataBase64: bytesToBase64(res.data),
                      width: res.width,
                      height: res.height,
                      size: res.data.byteLength,
                      contentType: "image/png",
                    }));
                  }
                  if (name === "images_encode_png" && typeof args.rgbaBase64 === "string") {
                    return encodePng(
                      base64ToBytes(args.rgbaBase64),
                      args.width,
                      args.height,
                    ).then((res) => ({
                      dataBase64: bytesToBase64(res.data),
                      width: res.width,
                      height: res.height,
                      size: res.data.byteLength,
                      contentType: "image/png",
                    }));
                  }
                }
                return undefined;
              }
            : undefined,
        onCleanup: sqlSession ? () => sqlSession.abortAll() : undefined,
      });

      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. Shard info: GET /v1/shards/:shardId
    const shardMatch = url.pathname.match(/^\/v1\/shards\/([^/]+)$/);
    if (shardMatch && request.method === "GET") {
      const shardId = decodeURIComponent(shardMatch[1]!);
      const alarmAt = await this.ctx.storage.getAlarm();
      return Response.json({
        shardId,
        databaseSizeBytes: this.ctx.storage.sql.databaseSize,
        maxDatabaseSizeBytes: DEFAULT_MAX_STORAGE_BYTES,
        alarmAt,
      });
    }

    // 3. Shard wipe: DELETE /v1/shards/:shardId
    if (shardMatch && request.method === "DELETE") {
      const shardId = decodeURIComponent(shardMatch[1]!);
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return Response.json({ ok: true, shardId, wiped: true });
    }

    // 4. Direct SQL / migration execution: POST /v1/shards/:shardId/sql
    const sqlMatch = url.pathname.match(/^\/v1\/shards\/([^/]+)\/sql$/);
    if (sqlMatch && request.method === "POST") {
      let body: {
        statements?: Array<string | { sql: string; params?: unknown[]; kind?: "exec" | "query" }>;
        readOnly?: boolean;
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
      const maxStorageBytes =
        typeof body.maxStorageBytes === "number" && body.maxStorageBytes > 0
          ? Math.floor(body.maxStorageBytes)
          : DEFAULT_MAX_STORAGE_BYTES;

      const session = new NativeSqlSession(this.ctx.storage, { readOnly, maxStorageBytes });
      try {
        const results = await this.ctx.storage.transaction(async () => {
          const out: unknown[] = [];
          for (const item of body.statements!) {
            const sql = typeof item === "string" ? item : item.sql;
            const params = typeof item === "string" ? [] : (item.params ?? []);
            const words = sqlWords(sql);
            const first = words[0] ?? "";
            const isQuery =
              typeof item !== "string" && item.kind
                ? item.kind === "query"
                : first === "SELECT" || first === "WITH" || first === "VALUES" || first === "EXPLAIN";
            if (isQuery) {
              out.push({ rows: await session.query(sql, params) });
            } else {
              out.push(await session.exec(sql, params));
            }
          }
          return out;
        });
        return Response.json({
          ok: true,
          results,
          databaseSizeBytes: this.ctx.storage.sql.databaseSize,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const status =
          message === READ_ONLY_REFUSAL
            ? 403
            : message.startsWith("The database is full")
              ? 507
              : 400;
        return Response.json({ ok: false, error: message }, { status });
      }
    }

    // 5. Alarm scheduling helper: POST /v1/shards/:shardId/alarm
    const alarmMatch = url.pathname.match(/^\/v1\/shards\/([^/]+)\/alarm$/);
    if (alarmMatch && request.method === "POST") {
      const body = (await request.json()) as { name?: string; fireAtMs?: number; data?: unknown };
      const name = String(body.name ?? "default");
      const fireAtMs = Number(body.fireAtMs ?? Date.now() + 500);
      this.ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS _camel_do_alarms (name TEXT PRIMARY KEY, fire_at INTEGER NOT NULL, data TEXT NOT NULL, fired_at INTEGER)",
      );
      this.ctx.storage.sql.exec(
        "INSERT INTO _camel_do_alarms (name, fire_at, data, fired_at) VALUES (?, ?, ?, NULL) ON CONFLICT(name) DO UPDATE SET fire_at = excluded.fire_at, data = excluded.data, fired_at = NULL",
        name,
        fireAtMs,
        JSON.stringify(body.data ?? null),
      );
      await this.ctx.storage.setAlarm(fireAtMs);
      return Response.json({ ok: true, name, fireAtMs });
    }

    return Response.json({ ok: false, error: "Not found" }, { status: 404 });
  }
}
