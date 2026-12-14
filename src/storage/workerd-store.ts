import { createHash } from "node:crypto";
import type pg from "pg";
import {
  WorkerdHttpError,
  type WorkerdClient,
  type WorkerdSqlStatement,
} from "../runtime/workerd-exec.ts";
import type { BotHost, BotStorage, SqlBatchResult, SqlBatchStatement, SqlRow, SqlValue } from "../types.ts";
import { isPreviewShard, WorkerdRequestError } from "../runtime/workerd-http.ts";
import { MigrationUnavailable, QuotaExceeded, SqlRefused, TurnExpired } from "./errors.ts";
import {
  decodeWorkerdSqlRow,
  encodeWorkerdSqlValue,
  exportLogicalSqlDump,
  reconstructLocalSqlite,
} from "./sqlite-codec.ts";

export { TurnExpired };

export interface StorageLimits {
  /** The database's size cap (enforced by BotShardDO). */
  maxBytes: number;
  /** How long one statement may run before interruption. */
  statementMs: number;
  /** The most rows, and bytes, one query may return. */
  maxRows: number;
  maxResultBytes: number;
  /** The largest change set one event may write. */
  maxEventBytes: number;
}

export const DEFAULT_LIMITS: StorageLimits = {
  maxBytes: 400 * 1024 * 1024,
  statementMs: 1_000,
  maxRows: 10_000,
  maxResultBytes: 4 * 1024 * 1024,
  maxEventBytes: 16 * 1024 * 1024,
};

/**
 * A page method call's record: `args` the hash of its op, name, args and caller; `result` the JSON it returned ("ok"),
 * that JSON's hash when it was too big to keep ("done"), or its error ("failed").
 */
export interface PageCallRecord {
  id: string;
  args: string;
  state: "started" | "ok" | "done" | "failed";
  result: string | null;
}

/** A bot id names shard keys, so it is kept plain. */
export const BOT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Preview generations route independently; server stores strip their `--g<guild>` suffix. */
export function storeGroup(store: string): string {
  return store.replace(/--g[0-9]+$/, "");
}

export { isPreviewShard };

const MAX_TRANSACTIONS = 16;
// BotShardDO owns this table's shape: with WORKERD_COMPACT_DELIVERIES it is WITHOUT ROWID and has no `at` index, so
// this side neither adds the index nor prunes by rowid (`id in (...)` works on both shapes).
const DELIVERIES_TABLE = "create table if not exists _camel_deliveries (id text primary key not null, at integer not null)";
const DELIVERIES_KEPT_MS = 7 * 24 * 3600_000;
const DELIVERIES_PRUNE = "delete from _camel_deliveries where id in (select id from _camel_deliveries where at < ? limit 250)";
const PAGE_CALLS_TABLE =
  "create table if not exists _camel_page_calls (id text primary key not null, args text not null, state text not null, result text, at integer not null)";
const PAGE_CALLS_INDEX = "create index if not exists _camel_page_calls_at on _camel_page_calls (at)";
const PAGE_CALLS_KEPT_MS = 24 * 3600_000;
const PAGE_CALLS_PRUNE = "delete from _camel_page_calls where rowid in (select rowid from _camel_page_calls where at < ? limit 250)";
const OUT_OF_ORDER =
  "ctx.sql: a transaction ended out of order (two ran side by side, or one wasn't awaited), so this event's writes are undone: run transactions one after another, each awaited";
const READ_ONLY_REFUSAL = "data handlers only read; do this in a method";

type BotSql = BotHost["sql"];

export type WorkerdClientSource = WorkerdClient | (() => Promise<WorkerdClient>);

/**
 * Per-shard database handle contract satisfied by `WorkerdBotDatabase`.
 */
export interface BotDatabaseLike extends BotStorage, BotSql {
  readonly bot: string;
  readonly sql: BotSql;
  readonly queued: number;
  readonly backlog: number;
  readonly pages: number;
  waitingIn(lane: "interactive" | "background" | "barrier", options?: { pages?: boolean }): number;
  beginEvent(
    lane?: "interactive" | "background" | "barrier",
    options?: { readOnly?: boolean; deadline?: number; page?: boolean },
  ): Promise<void>;
  commitEvent(options?: { delivery?: string; page?: PageCallRecord }): Promise<{ seq: number | null; wrote: boolean }>;
  abortEvent(): void;
  migrate(sqls?: string[], signal?: AbortSignal): Promise<void>;
  delivered(delivery: string): Promise<boolean>;
  pageCall(id: string): Promise<PageCallRecord | null>;
  recordSize?(bytes: number): void;
  exportTo(path: string): Promise<void>;
  exportSqlDump?(): Promise<Uint8Array>;
  close(): Promise<void>;
}

/**
 * Store contract satisfied by `WorkerdBotStore`.
 */
export interface BotStoreLike {
  open(bot: string): Promise<BotDatabaseLike>;
  release(bot: string): Promise<void>;
  destroy(bot: string): Promise<void>;
  close(): Promise<void>;
}

export interface WorkerdStorageStatus {
  backend: "workerd";
  shards: number;
}

interface StagedStatement {
  sql: string;
  params: unknown[];
  kind: "exec" | "query" | "batch";
}

interface ActiveWorkerdEvent {
  readOnly: boolean;
  stagedOps: StagedStatement[];
  savepoints: number[];
  broken?: Error;
  busy?: "statement" | "commit";
}

function translateWorkerdError(error: unknown): Error {
  if (error instanceof WorkerdHttpError) {
    const message = error.detail();
    if (error.status === 507 || message.startsWith("The database is full")) {
      return new QuotaExceeded(message);
    }
    if (
      error.status === 403 ||
      message === READ_ONLY_REFUSAL ||
      message.startsWith("Not allowed:") ||
      message.includes("Use ctx.sql.transaction()")
    ) {
      return new SqlRefused(message);
    }
    return new Error(message);
  }
  return error instanceof Error ? error : new Error(String(error));
}

function isCreateIfNotExists(sql: string): boolean {
  const stripped = sql.replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/, "").trim();
  return /^CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|VIEW|TRIGGER)\s+IF\s+NOT\s+EXISTS\b/i.test(stripped);
}

function isWriteSql(sql: string): boolean {
  const stripped = sql.replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/, "").trim();
  const first = stripped.split(/\s+/, 1)[0]?.toUpperCase() ?? "";
  if (first === "SELECT" || first === "VALUES" || first === "PRAGMA" || first === "EXPLAIN") return false;
  if (first === "WITH") {
    return /\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(stripped);
  }
  return true;
}

/**
 * Per-shard database adapter backed directly by a `workerd` `BotShardDO` Durable Object.
 *
 * - Primary event SQL runs natively inside `BotShardDO` via `WorkerdExec.scoped({ shard, nativeSql: true })`
 *   (zero WebSocket SQL round-trips; atomic commit/rollback inside `NativeSqlSession`).
 * - Direct SQL calls (`previewQuery`, `ctx.shared.sql`, host tables `_camel_deliveries` and
 *   `_camel_page_calls`, `migrate`, `exportTo`) run over `WorkerdClient` HTTP endpoints with exact
 *   staged-op + `dryRun` + savepoint + rollback semantics.
 */
export class WorkerdBotDatabase implements BotDatabaseLike {
  readonly bot: string;
  private readonly getClient: () => Promise<WorkerdClient>;
  private readonly maxStorageBytes?: number;
  private readonly onSize?: (bytes: number) => void;
  private readonly knownMigrations?: Map<string, { fingerprint: string; verifiedAt: number }>;
  private readonly migrationCacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly now: () => number;
  private event?: ActiveWorkerdEvent;
  private waiting: Array<{ lane: "interactive" | "background" | "barrier"; page: boolean; start: () => void }> = [];
  private endTurn?: () => void;
  private turns = 0;
  private closed = false;
  private lastMigrationFingerprint?: string;
  private hasDeliveriesTable = false;
  private hasPageCallsTable = false;

  constructor(
    bot: string,
    client: WorkerdClientSource,
    options: {
      maxStorageBytes?: number;
      onSize?: (bytes: number) => void;
      knownMigrations?: Map<string, { fingerprint: string; verifiedAt: number }>;
      migrationCacheTtlMs?: number;
      maxCacheEntries?: number;
      now?: () => number;
    } = {},
  ) {
    this.bot = bot;
    this.getClient = typeof client === "function" ? client : () => Promise.resolve(client);
    this.maxStorageBytes = options.maxStorageBytes;
    this.onSize = options.onSize;
    this.knownMigrations = options.knownMigrations;
    this.migrationCacheTtlMs = options.migrationCacheTtlMs ?? DEFAULT_KNOWN_SHARD_TTL_MS;
    this.maxCacheEntries = Math.max(1, options.maxCacheEntries ?? DEFAULT_WORKERD_CACHE_MAX_ENTRIES);
    this.now = options.now ?? Date.now;
  }

  recordSize(bytes: number): void {
    if (Number.isFinite(bytes) && bytes >= 0) this.onSize?.(bytes);
  }

  get sql(): BotSql { return this; }
  get queued(): number { return this.turns; }
  get backlog(): number { return Math.max(0, this.turns - 1); }

  get pages(): number {
    let count = 0;
    for (const turn of this.waiting) if (turn.page) count++;
    return count;
  }

  waitingIn(lane: "interactive" | "background" | "barrier", { pages = true } = {}): number {
    let count = 0;
    for (const turn of this.waiting) if (turn.lane === lane && (pages || !turn.page)) count++;
    return count;
  }

  resetCaches(): void {
    this.lastMigrationFingerprint = undefined;
    this.knownMigrations?.delete(this.bot);
    this.hasDeliveriesTable = false;
    this.hasPageCallsTable = false;
  }

  async beginEvent(
    lane: "interactive" | "background" | "barrier" = "barrier",
    options: { readOnly?: boolean; deadline?: number; page?: boolean } = {},
  ): Promise<void> {
    if (options.deadline !== undefined && options.deadline <= Date.now()) throw new TurnExpired();
    const previous = this.turns++;
    if (previous) {
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const turn = {
          lane,
          page: options.page === true,
          start: () => { clearTimeout(timer); resolve(); },
        };
        this.waiting.push(turn);
        if (options.deadline !== undefined) {
          timer = setTimeout(() => {
            const index = this.waiting.indexOf(turn);
            if (index < 0) return;
            this.waiting.splice(index, 1);
            this.turns--;
            reject(new TurnExpired());
          }, Math.max(0, options.deadline - Date.now()));
        }
      });
    }
    this.endTurn = () => {
      this.turns--;
      const barrier = this.waiting.findIndex((turn) => turn.lane === "barrier");
      const interactive = this.waiting.findIndex((turn, i) => turn.lane === "interactive" && (barrier < 0 || i < barrier));
      const next = this.waiting.splice(interactive < 0 ? 0 : interactive, 1)[0];
      next?.start();
    };
    try {
      if (options.deadline !== undefined && options.deadline <= Date.now()) throw new TurnExpired();
      if (this.closed) throw new Error(`Shard ${this.bot} is closed`);
      this.event = {
        readOnly: options.readOnly === true,
        stagedOps: [],
        savepoints: [],
      };
    } catch (error) {
      this.finish();
      throw error;
    }
  }

  async commitEvent(
    options: { delivery?: string; page?: PageCallRecord } = {},
  ): Promise<{ seq: number | null; wrote: boolean }> {
    const event = this.event;
    if (!event) throw new Error("No event is open");
    if (event.busy === "commit") throw new Error("The event cannot commit while it is already committing");
    const running = event.busy;
    event.busy = "commit";
    try {
      if (running) throw new Error("The event cannot commit while a statement runs");
      if (event.broken) throw event.broken;
      if (event.readOnly) throw new Error("A read-only event cannot commit");

      // Roll back any unclosed nested transactions.
      if (event.savepoints.length > 0) {
        event.stagedOps.length = event.savepoints[0]!;
        event.savepoints.length = 0;
      }

      const client = await this.getClient();
      const wrote = event.stagedOps.length > 0;
      let reportedSize: number | undefined;
      if (event.stagedOps.length > 0) {
        try {
          const resp = await client.shardSql(this.bot, event.stagedOps, false, {
            ...(this.maxStorageBytes !== undefined ? { maxStorageBytes: this.maxStorageBytes } : {}),
          });
          if (typeof resp.databaseSizeBytes === "number") reportedSize = resp.databaseSizeBytes;
        } catch (error) {
          throw translateWorkerdError(error);
        }
      }

      const hostOps: WorkerdSqlStatement[] = [];
      if (options.delivery !== undefined) {
        if (!this.hasDeliveriesTable) {
          hostOps.push({ sql: DELIVERIES_TABLE });
        }
        hostOps.push({
          sql: "insert into _camel_deliveries (id, at) values (?, ?) on conflict (id) do nothing",
          params: [options.delivery, Date.now()],
          kind: "exec",
        });
        hostOps.push({
          sql: DELIVERIES_PRUNE,
          params: [Date.now() - DELIVERIES_KEPT_MS],
          kind: "exec",
        });
      }
      if (options.page !== undefined) {
        if (!this.hasPageCallsTable) {
          hostOps.push({ sql: PAGE_CALLS_TABLE });
          hostOps.push({ sql: PAGE_CALLS_INDEX });
        }
        hostOps.push({
          sql: `insert into _camel_page_calls (id, args, state, result, at) values (?, ?, ?, ?, ?)
            on conflict (id) do update set state = excluded.state, result = excluded.result`,
          params: [options.page.id, options.page.args, options.page.state, options.page.result, Date.now()],
          kind: "exec",
        });
        hostOps.push({
          sql: PAGE_CALLS_PRUNE,
          params: [Date.now() - PAGE_CALLS_KEPT_MS],
          kind: "exec",
        });
      }

      if (hostOps.length > 0) {
        try {
          const resp = await client.shardSql(this.bot, hostOps, false, {
            trusted: true,
            ...(this.maxStorageBytes !== undefined ? { maxStorageBytes: this.maxStorageBytes } : {}),
          });
          if (typeof resp.databaseSizeBytes === "number") reportedSize = resp.databaseSizeBytes;
        } catch (error) {
          throw translateWorkerdError(error);
        }
        if (options.delivery !== undefined) this.hasDeliveriesTable = true;
        if (options.page !== undefined) this.hasPageCallsTable = true;
      }

      if (reportedSize !== undefined) this.recordSize(reportedSize);

      return { seq: null, wrote };
    } finally {
      this.finish();
    }
  }

  abortEvent(): void {
    if (!this.event || this.event.busy === "commit") return;
    this.finish();
  }

  private finish(): void {
    this.event = undefined;
    const endTurn = this.endTurn;
    this.endTurn = undefined;
    endTurn?.();
  }

  private current(): ActiveWorkerdEvent {
    if (!this.event) throw new Error("No event is open: SQL runs only inside a handler");
    if (this.event.broken) throw this.event.broken;
    if (this.event.busy) {
      throw new Error(
        `Another SQL call of this event is still running (${this.event.busy === "commit" ? "the event is committing" : "a statement"}): await each call before the next`,
      );
    }
    return this.event;
  }

  async migrate(sqls: string[] = [], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    // A preview can be wiped on another isolate without changing its ID. Always ask the shard.
    const cacheable = !isPreviewShard(this.bot);
    const fingerprint = cacheable ? createHash("sha256").update(JSON.stringify(sqls)).digest("hex") : undefined;
    if (fingerprint && this.knownMigrations) {
      const cached = this.knownMigrations.get(this.bot);
      if (cached && cached.fingerprint === fingerprint && this.now() - cached.verifiedAt < this.migrationCacheTtlMs) {
        return;
      }
      // The new list may commit even if its response times out. Retire the old prefix now.
      this.knownMigrations.delete(this.bot);
    } else if (fingerprint && this.lastMigrationFingerprint === fingerprint) {
      return;
    }
    this.lastMigrationFingerprint = undefined;
    try {
      const client = await this.getClient();
      signal?.throwIfAborted();
      const res = await client.shardMigrate(this.bot, sqls, {
        signal,
        ...(this.maxStorageBytes !== undefined ? { maxStorageBytes: this.maxStorageBytes } : {}),
      });
      signal?.throwIfAborted();
      if (fingerprint && this.knownMigrations) {
        if (this.knownMigrations.has(this.bot)) this.knownMigrations.delete(this.bot);
        else if (this.knownMigrations.size >= this.maxCacheEntries) {
          const oldest = this.knownMigrations.keys().next().value;
          if (oldest !== undefined) this.knownMigrations.delete(oldest);
        }
        this.knownMigrations.set(this.bot, { fingerprint, verifiedAt: this.now() });
      } else {
        this.lastMigrationFingerprint = fingerprint;
      }
      if (typeof res.databaseSizeBytes === "number") this.recordSize(res.databaseSizeBytes);
    } catch (error) {
      signal?.throwIfAborted();
      // Only the shard's SQL, history and size refusals implicate the migration. Never
      // inspect SQL error text for words like "timeout", or surface a gateway response.
      if (error instanceof WorkerdRequestError && [400, 409, 507].includes(error.status) && !error.isMigrationInterruption()) {
        throw new Error(`Storage migration failed: ${error.detail()}`, { cause: error });
      }
      const timedOut = error instanceof WorkerdRequestError ? error.status === 408 || error.status === 504
        : error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      const issue = timedOut ? "Bot storage timed out" : "Bot storage is temporarily unavailable";
      throw new MigrationUnavailable(`${issue}. Please try again shortly.`, { cause: error });
    }
  }

  async delivered(delivery: string): Promise<boolean> {
    const event = this.current();
    event.busy = "statement";
    try {
      const client = await this.getClient();
      // Query `_camel_deliveries` directly in a single RPC (returning false when the table hasn't been created yet)
      // instead of paying a separate `sqlite_schema` round-trip on every cold Worker invocation.
      const resp = await client.shardSql(
        this.bot,
        [{ sql: "select 1 as ok from _camel_deliveries where id = ?", params: [delivery], kind: "query" }],
        true,
      );
      this.hasDeliveriesTable = true;
      return Boolean(resp.results?.[0]?.rows?.length);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/no such table:\s*_camel_deliveries/i.test(msg)) return false;
      throw translateWorkerdError(error);
    } finally {
      event.busy = undefined;
    }
  }

  async pageCall(id: string): Promise<PageCallRecord | null> {
    const event = this.current();
    event.busy = "statement";
    try {
      const client = await this.getClient();
      if (!this.hasPageCallsTable) {
        const existsResp = await client.shardSql(
          this.bot,
          [{ sql: "select 1 as ok from sqlite_schema where type = 'table' and name = '_camel_page_calls'", kind: "query" }],
          true,
        );
        if (!existsResp.results?.[0]?.rows?.length) return null;
        this.hasPageCallsTable = true;
      }
      const resp = await client.shardSql(
        this.bot,
        [{ sql: "select id, args, state, result from _camel_page_calls where id = ?", params: [id], kind: "query" }],
        true,
      );
      const raw = resp.results?.[0]?.rows?.[0];
      if (!raw) return null;
      return {
        id: String(raw.id),
        args: String(raw.args),
        state: raw.state as PageCallRecord["state"],
        result: raw.result === null || raw.result === undefined ? null : String(raw.result),
      };
    } catch (error) {
      throw translateWorkerdError(error);
    } finally {
      event.busy = undefined;
    }
  }

  async exec(sql: string, params: SqlValue[] = []): Promise<{ changes: number; lastInsertRowid: number | null }> {
    const event = this.current();
    event.busy = "statement";
    try {
      const encoded = params.map(encodeWorkerdSqlValue);
      const stmt: StagedStatement = { sql, params: encoded, kind: "exec" };
      const write = isWriteSql(sql);
      if (event.readOnly && write && !isCreateIfNotExists(sql)) throw new SqlRefused(READ_ONLY_REFUSAL);
      const batch = [...event.stagedOps, stmt];
      const client = await this.getClient();
      const resp = await client.shardSql(this.bot, batch, event.readOnly, {
        dryRun: true,
        ...(this.maxStorageBytes !== undefined ? { maxStorageBytes: this.maxStorageBytes } : {}),
      });
      if (write && !event.readOnly) event.stagedOps.push(stmt);
      const last = resp.results?.[resp.results.length - 1];
      const changes = Number(last?.changes ?? 0);
      const rowid = last?.lastInsertRowid;
      return {
        changes,
        lastInsertRowid: changes > 0 && rowid !== null && rowid !== undefined ? Number(rowid) : null,
      };
    } catch (error) {
      throw translateWorkerdError(error);
    } finally {
      event.busy = undefined;
    }
  }

  async query(sql: string, params: SqlValue[] = []): Promise<SqlRow[]> {
    const event = this.current();
    event.busy = "statement";
    try {
      const encoded = params.map(encodeWorkerdSqlValue);
      const stmt: StagedStatement = { sql, params: encoded, kind: "query" };
      const write = isWriteSql(sql);
      if (event.readOnly && write && !isCreateIfNotExists(sql)) throw new SqlRefused(READ_ONLY_REFUSAL);
      const useDryRun = (write && !event.readOnly) || event.stagedOps.length > 0;
      const batch = useDryRun ? [...event.stagedOps, stmt] : [stmt];
      const client = await this.getClient();
      const resp = await client.shardSql(this.bot, batch, event.readOnly, {
        ...(useDryRun ? { dryRun: true } : {}),
        ...(this.maxStorageBytes !== undefined ? { maxStorageBytes: this.maxStorageBytes } : {}),
      });
      if (write && !event.readOnly) event.stagedOps.push(stmt);
      const last = resp.results?.[resp.results.length - 1];
      const rows = last?.rows ?? [];
      return rows.map(decodeWorkerdSqlRow);
    } catch (error) {
      throw translateWorkerdError(error);
    } finally {
      event.busy = undefined;
    }
  }

  async batch(statements: ReadonlyArray<SqlBatchStatement>): Promise<SqlBatchResult[]> {
    const event = this.current();
    if (!statements.length) return [];
    event.busy = "statement";
    try {
      const prepared: Array<{ stmt: StagedStatement; write: boolean }> = statements.map(item => {
        const write = isWriteSql(item.sql);
        if (event.readOnly && write && !isCreateIfNotExists(item.sql)) throw new SqlRefused(READ_ONLY_REFUSAL);
        return {
          stmt: { sql: item.sql, params: (item.params ?? []).map(encodeWorkerdSqlValue), kind: "batch" },
          write,
        };
      });
      const hasWrites = prepared.some(item => item.write && !event.readOnly);
      const useDryRun = hasWrites || event.stagedOps.length > 0;
      const offset = useDryRun ? event.stagedOps.length : 0;
      const payload = useDryRun
        ? [...event.stagedOps, ...prepared.map(item => item.stmt)]
        : prepared.map(item => item.stmt);
      const client = await this.getClient();
      const resp = await client.shardSql(this.bot, payload, event.readOnly, {
        ...(useDryRun ? { dryRun: true } : {}),
        ...(this.maxStorageBytes !== undefined ? { maxStorageBytes: this.maxStorageBytes } : {}),
      });
      for (const item of prepared) {
        if (item.write && !event.readOnly) event.stagedOps.push(item.stmt);
      }
      const slice = (resp.results ?? []).slice(offset);
      return prepared.map((_, index) => {
        const entry = slice[index];
        const changes = Number(entry?.changes ?? 0);
        const rowid = entry?.lastInsertRowid;
        return {
          rows: (entry?.rows ?? []).map(decodeWorkerdSqlRow),
          changes,
          lastInsertRowid: changes > 0 && rowid !== null && rowid !== undefined ? Number(rowid) : null,
        };
      });
    } catch (error) {
      throw translateWorkerdError(error);
    } finally {
      event.busy = undefined;
    }
  }

  async begin(): Promise<number> {
    const event = this.current();
    if (event.savepoints.length >= MAX_TRANSACTIONS) {
      throw new Error(`Transactions nest ${MAX_TRANSACTIONS} deep at most`);
    }
    event.savepoints.push(event.stagedOps.length);
    return event.savepoints.length;
  }

  async commit(depth?: number): Promise<void> {
    const event = this.current();
    if (!event.savepoints.length && depth === undefined) throw new Error("No transaction is open");
    if (depth !== undefined && (depth < 1 || depth !== event.savepoints.length)) {
      event.broken = new SqlRefused(OUT_OF_ORDER);
      throw event.broken;
    }
    event.savepoints.pop();
  }

  async rollback(depth?: number): Promise<void> {
    const event = this.current();
    if (!event.savepoints.length && depth === undefined) throw new Error("No transaction is open");
    const level = depth ?? event.savepoints.length;
    if (level < 1 || level > event.savepoints.length) {
      event.broken = new SqlRefused(OUT_OF_ORDER);
      throw event.broken;
    }
    event.stagedOps.length = event.savepoints[level - 1]!;
    event.savepoints.length = level - 1;
  }

  async exportTo(path: string): Promise<void> {
    if (this.closed) throw new Error("The database is closed");
    const client = await this.getClient();
    await reconstructLocalSqlite(path, client, this.bot);
  }

  async exportSqlDump(): Promise<Uint8Array> {
    if (this.closed) throw new Error("The database is closed");
    const client = await this.getClient();
    return exportLogicalSqlDump(client, this.bot);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.finish();
  }
}

export const DEFAULT_SIZE_REPORT_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_SIZE_REPORT_DELTA_BYTES = 64 * 1024;

export interface WorkerdBotStoreOptions {
  db: pg.Pool;
  /** `WorkerdClient` or lazy factory (e.g. `() => localWorkerdExec.client()`). */
  client: WorkerdClientSource;
  /** Optional storage cap forwarded to `BotShardDO`. */
  maxStorageBytes?: number;
  /** Minimum interval before re-writing an unchanged/small-delta shard size to `bot_snapshots` (default: 5 min). */
  sizeReportIntervalMs?: number;
  /** Immediate `bot_snapshots` write threshold when a shard's size changes by at least this many bytes (default: 64 KiB). */
  sizeReportDeltaBytes?: number;
  /** Clock override for testing size-report throttling. */
  now?: () => number;
  /** Optional plain-data TTL cache of shards already registered in `bot_shard_storage` (shared across requests in a Worker isolate). */
  knownShards?: Map<string, number>;
  /** Optional plain-data TTL cache of verified migration fingerprints per shard (shared across requests in a Worker isolate). */
  knownMigrations?: Map<string, { fingerprint: string; verifiedAt: number }>;
  /** TTL for `knownShards` and `knownMigrations` entries so cross-isolate destroy/recreate revalidates cleanly (default: 5 min). */
  knownShardTtlMs?: number;
  /** Optional plain-data size throttle cache (shared across requests in a Worker isolate). */
  lastRecordedSize?: Map<string, { bytes: number; recordedAt: number }>;
  /** Maximum entries retained in `knownShards`, `knownMigrations`, and `lastRecordedSize` (default: 4,096). */
  maxCacheEntries?: number;
}

const DEFAULT_WORKERD_CACHE_MAX_ENTRIES = 4_096;
const DEFAULT_KNOWN_SHARD_TTL_MS = 5 * 60_000;

/**
 * Sole bot SQLite storage implementation, backed directly by `workerd` `BotShardDO` Durable Objects.
 *
 * - Zero `bot_owners` Postgres leases, zero local SQLite files, zero S3 snapshot compactions.
 * - Tracks opened shards in `bot_shard_storage` so `destroy`, `serverDatabases`, `previewServers`,
 *   and `exportServerDatabase` can enumerate per-server and preview shards.
 * - Records throttled per-shard byte sizes into `bot_snapshots` so ops storage totals, watcher
 *   alerts, dashboard stats, and pre-flight export size checks reflect live workerd shard sizes.
 */
export class WorkerdBotStore implements BotStoreLike {
  private readonly db: pg.Pool;
  private readonly getClient: () => Promise<WorkerdClient>;
  private readonly maxStorageBytes?: number;
  private readonly sizeReportIntervalMs: number;
  private readonly sizeReportDeltaBytes: number;
  private readonly now: () => number;
  /** TTL cache of shards already recorded in `bot_shard_storage` (evicted on `destroy`). */
  private readonly knownShards: Map<string, number>;
  private readonly knownMigrations?: Map<string, { fingerprint: string; verifiedAt: number }>;
  private readonly knownShardTtlMs: number;
  private readonly workerdDbs = new Map<string, WorkerdBotDatabase>();
  private readonly lastRecordedSize: Map<string, { bytes: number; recordedAt: number }>;
  private readonly ownsKnownShards: boolean;
  private readonly ownsLastRecordedSize: boolean;
  private readonly maxCacheEntries: number;
  private readonly pendingSizeWrites = new Set<Promise<void>>();
  private closed = false;
  private clientPromise?: Promise<WorkerdClient>;

  constructor(options: WorkerdBotStoreOptions) {
    this.db = options.db;
    this.maxStorageBytes = options.maxStorageBytes;
    this.sizeReportIntervalMs = options.sizeReportIntervalMs ?? DEFAULT_SIZE_REPORT_INTERVAL_MS;
    this.sizeReportDeltaBytes = options.sizeReportDeltaBytes ?? DEFAULT_SIZE_REPORT_DELTA_BYTES;
    this.now = options.now ?? Date.now;
    this.knownShards = options.knownShards ?? new Map<string, number>();
    this.knownMigrations = options.knownMigrations;
    this.knownShardTtlMs = options.knownShardTtlMs ?? DEFAULT_KNOWN_SHARD_TTL_MS;
    this.lastRecordedSize = options.lastRecordedSize ?? new Map<string, { bytes: number; recordedAt: number }>();
    this.ownsKnownShards = !options.knownShards;
    this.ownsLastRecordedSize = !options.lastRecordedSize;
    this.maxCacheEntries = Math.max(1, options.maxCacheEntries ?? DEFAULT_WORKERD_CACHE_MAX_ENTRIES);
    const source = options.client;
    this.getClient = typeof source === "function"
      ? () => {
        if (!this.clientPromise) {
          this.clientPromise = source().catch((err) => {
            this.clientPromise = undefined;
            throw err;
          });
        }
        return this.clientPromise;
      }
      : () => Promise.resolve(source);
  }

  /**
   * Persist a shard's latest SQLite size to `bot_snapshots` (throttled per shard by time or byte delta).
   * Errors are logged and swallowed so metrics updates never fail live bot traffic.
   */
  recordSize(shardId: string, bytes: number): Promise<void> {
    if (this.closed || !Number.isFinite(bytes) || bytes < 0) return Promise.resolve();
    const rounded = Math.floor(bytes);
    const now = this.now();
    const prev = this.lastRecordedSize.get(shardId);
    if (
      prev
      && Math.abs(rounded - prev.bytes) < this.sizeReportDeltaBytes
      && now - prev.recordedAt < this.sizeReportIntervalMs
    ) {
      return Promise.resolve();
    }
    const entry = { bytes: rounded, recordedAt: now };
    if (this.lastRecordedSize.has(shardId)) this.lastRecordedSize.delete(shardId);
    else if (this.lastRecordedSize.size >= this.maxCacheEntries) {
      const oldest = this.lastRecordedSize.keys().next().value;
      if (oldest !== undefined) this.lastRecordedSize.delete(oldest);
    }
    this.lastRecordedSize.set(shardId, entry);
    const write = this.db.query(
      `insert into bot_snapshots (bot, seq, key, sha256, hash, bytes, created_at)
       values ($1, 0, 'workerd', '', '\\x'::bytea, $2, now())
       on conflict (bot) do update set bytes = excluded.bytes, created_at = now()`,
      [shardId, rounded],
    ).then(
      () => undefined,
      (error) => {
        if (this.lastRecordedSize.get(shardId) === entry) {
          if (prev) this.lastRecordedSize.set(shardId, prev);
          else this.lastRecordedSize.delete(shardId);
        }
        if (!this.closed) {
          console.error(JSON.stringify({ type: "workerd_size_record_failed", shard: shardId, error: (error as Error).message }));
        }
      },
    );
    this.pendingSizeWrites.add(write);
    void write.finally(() => { this.pendingSizeWrites.delete(write); });
    return write;
  }

  /** Wait for all in-flight `bot_snapshots` size writes to settle. */
  async flushSizes(): Promise<void> {
    while (this.pendingSizeWrites.size > 0) {
      await Promise.all([...this.pendingSizeWrites]);
    }
  }

  /** Open `bot` directly on `BotShardDO`. */
  async open(bot: string): Promise<WorkerdBotDatabase> {
    // Preview shards can be reset and recreated with the exact same ID on another isolate (`resetPreviewServer`),
    // so always register `--preview-` shards directly while caching live bot/server shards with a 5-min TTL.
    const cacheable = !isPreviewShard(bot);
    const now = this.now();
    const knownAt = cacheable ? this.knownShards.get(bot) : undefined;
    if (!cacheable || knownAt === undefined || now - knownAt >= this.knownShardTtlMs) {
      await this.db.query(
        `insert into bot_shard_storage (shard_id, storage_backend, migrated_at, updated_at)
         values ($1, 'workerd', now(), now())
         on conflict (shard_id) do nothing`,
        [bot],
      );
      if (cacheable) {
        if (this.knownShards.has(bot)) this.knownShards.delete(bot);
        else if (this.knownShards.size >= this.maxCacheEntries) {
          const oldest = this.knownShards.keys().next().value;
          if (oldest !== undefined) this.knownShards.delete(oldest);
        }
        this.knownShards.set(bot, now);
      }
    }
    return this.getOrCreateWorkerdDb(bot);
  }

  private getOrCreateWorkerdDb(shardId: string): WorkerdBotDatabase {
    let db = this.workerdDbs.get(shardId);
    if (!db) {
      db = new WorkerdBotDatabase(shardId, this.getClient, {
        ...(this.maxStorageBytes !== undefined ? { maxStorageBytes: this.maxStorageBytes } : {}),
        onSize: (bytes) => { void this.recordSize(shardId, bytes); },
        ...(this.knownMigrations ? { knownMigrations: this.knownMigrations, migrationCacheTtlMs: this.knownShardTtlMs, maxCacheEntries: this.maxCacheEntries, now: this.now } : {}),
      });
      this.workerdDbs.set(shardId, db);
    }
    return db;
  }

  /** Release cached local handle(s) for `bot`. */
  async release(bot: string): Promise<void> {
    const isRoot = storeGroup(bot) === bot;
    const targets: string[] = [];
    for (const key of this.workerdDbs.keys()) {
      if (key === bot || (isRoot && key.startsWith(`${bot}--g`))) {
        targets.push(key);
      }
    }
    for (const key of targets) {
      const db = this.workerdDbs.get(key);
      this.workerdDbs.delete(key);
      await db?.close();
    }
  }

  /**
   * Delete all `BotShardDO` storage and `bot_shard_storage` tracking rows for `bot`
   * (including `--g<guild>` and `--preview-*` child shards when `bot` is a root id).
   */
  async destroy(bot: string): Promise<void> {
    const isRoot = storeGroup(bot) === bot;

    const trackedQuery = isRoot
      ? await this.db.query<{ shard_id: string }>(
          `select shard_id from bot_shard_storage
           where shard_id = $1
              or starts_with(shard_id, $1 || '--g')
              or starts_with(shard_id, $1 || '--preview-')`,
          [bot],
        )
      : await this.db.query<{ shard_id: string }>(
          "select shard_id from bot_shard_storage where shard_id = $1",
          [bot],
        );

    const toWipe = new Set<string>(trackedQuery.rows.map((r) => r.shard_id));
    toWipe.add(bot);
    const matchesDestroyed = (key: string) =>
      key === bot || (isRoot && (key.startsWith(`${bot}--g`) || key.startsWith(`${bot}--preview-`)));
    for (const cached of this.workerdDbs.keys()) {
      if (matchesDestroyed(cached)) toWipe.add(cached);
    }
    for (const cached of this.knownShards.keys()) {
      if (matchesDestroyed(cached)) this.knownShards.delete(cached);
    }
    if (this.knownMigrations) {
      for (const cached of this.knownMigrations.keys()) {
        if (matchesDestroyed(cached)) this.knownMigrations.delete(cached);
      }
    }
    for (const cached of this.lastRecordedSize.keys()) {
      if (matchesDestroyed(cached)) this.lastRecordedSize.delete(cached);
    }

    const client = await this.getClient();
    for (const shardId of toWipe) {
      const handle = this.workerdDbs.get(shardId);
      this.workerdDbs.delete(shardId);
      this.knownShards.delete(shardId);
      this.knownMigrations?.delete(shardId);
      this.lastRecordedSize.delete(shardId);
      await handle?.close();
      await client.wipeShard(shardId);
    }

    if (toWipe.size > 0) {
      await this.flushSizes();
      await this.db.query(
        "delete from bot_shard_storage where shard_id = any($1::text[])",
        [[...toWipe]],
      );
      await this.db.query(
        "delete from bot_snapshots where bot = any($1::text[])",
        [[...toWipe]],
      );
    }
  }

  /** Lightweight ops status summary (`GET /ops/storage/status`). */
  async status(): Promise<WorkerdStorageStatus> {
    const { rows: [row] } = await this.db.query<{ count: number }>(
      "select count(*)::int as count from bot_shard_storage where storage_backend = 'workerd'",
    );
    return {
      backend: "workerd",
      shards: Number(row?.count ?? 0),
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    const handles = [...this.workerdDbs.values()];
    this.workerdDbs.clear();
    if (this.ownsKnownShards) this.knownShards.clear();
    if (this.ownsLastRecordedSize) this.lastRecordedSize.clear();
    await Promise.all([...handles.map((db) => db.close()), this.flushSizes()]);
  }
}
