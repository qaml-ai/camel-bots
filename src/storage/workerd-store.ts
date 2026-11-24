import { createHash } from "node:crypto";
import type pg from "pg";
import {
  WorkerdHttpError,
  type WorkerdClient,
  type WorkerdSqlStatement,
  type WorkerdStorageMode,
} from "../runtime/workerd-exec.ts";
import type { BotHost, BotStorage, SqlRow, SqlValue } from "../types.ts";
import { TurnExpired, type PageCallRecord } from "./bot-database.ts";
import { QuotaExceeded, SqlRefused } from "./errors.ts";
import { NotOwner, type Ownership, type Route } from "./ownership.ts";
import {
  ShardMigrator,
  decodeWorkerdSqlRow,
  encodeWorkerdSqlValue,
  reconstructLocalSqlite,
  type ShardMigrationResult,
  type StorageMigrationStatus,
  type SweepLegacyOptions,
  type SweepLegacyResult,
} from "./shard-migrator.ts";
import { storeGroup, type BotStore } from "./store.ts";

const MAX_TRANSACTIONS = 16;
const DELIVERIES_TABLE = "create table if not exists _camel_deliveries (id text primary key not null, at integer not null)";
const DELIVERIES_KEPT_MS = 30 * 24 * 3600_000;
const PAGE_CALLS_TABLE =
  "create table if not exists _camel_page_calls (id text primary key not null, args text not null, state text not null, result text, at integer not null)";
const PAGE_CALLS_KEPT_MS = 24 * 3600_000;
const OUT_OF_ORDER =
  "ctx.sql: a transaction ended out of order (two ran side by side, or one wasn't awaited), so this event's writes are undone: run transactions one after another, each awaited";
const READ_ONLY_REFUSAL = "data handlers only read; do this in a method";

type BotSql = BotHost["sql"];

/** Whether `id` identifies a preview shard (`<bot>--preview-<gen>[--g<guild>]` or `preview:<bot>:<id>`). */
export function isPreviewShard(id: string): boolean {
  return id.includes("--preview-") || id.startsWith("preview:");
}

/**
 * Common database handle contract satisfied by both legacy `BotDatabase` and `WorkerdBotDatabase`.
 */
export interface BotDatabaseLike extends BotStorage, BotSql {
  readonly bot: string;
  readonly sql: BotSql;
  readonly isWorkerd?: boolean;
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
  migrate(sqls?: string[]): Promise<void>;
  delivered(delivery: string): Promise<boolean>;
  pageCall(id: string): Promise<PageCallRecord | null>;
  exportTo(path: string): Promise<void>;
  close(): Promise<void>;
  /** Mark that `runEvent` executed `ctx.sql` natively inside `BotShardDO` (`nativeSql: true`). */
  markNativeSql?(): void;
}

/**
 * Common store contract satisfied by both legacy `BotStore` and `WorkerdBotStore`.
 */
export interface BotStoreLike {
  route(bot: string): Promise<Route>;
  open(bot: string): Promise<BotDatabaseLike>;
  release(bot: string, options?: { compact?: boolean }): Promise<void>;
  destroy(bot: string): Promise<void>;
  close(): Promise<void>;
}

interface StagedStatement {
  sql: string;
  params: unknown[];
  kind: "exec" | "query";
}

interface ActiveWorkerdEvent {
  readOnly: boolean;
  nativeSql: boolean;
  stagedOps: StagedStatement[];
  savepoints: number[];
  broken?: Error;
  busy?: "statement" | "commit";
}

function translateWorkerdError(error: unknown): Error {
  if (error instanceof WorkerdHttpError) {
    let message = error.message;
    try {
      const parsed = JSON.parse(error.body) as { error?: unknown };
      if (typeof parsed.error === "string" && parsed.error) message = parsed.error;
    } catch {}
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
 *   staged-op + `dryRun` + savepoint + rollback semantics matching `BotDatabase`.
 */
export class WorkerdBotDatabase implements BotDatabaseLike {
  readonly bot: string;
  readonly isWorkerd = true;
  private readonly client: WorkerdClient;
  private readonly maxStorageBytes?: number;
  private event?: ActiveWorkerdEvent;
  private waiting: Array<{ lane: "interactive" | "background" | "barrier"; page: boolean; start: () => void }> = [];
  private endTurn?: () => void;
  private turns = 0;
  private closed = false;
  private lastMigrationFingerprint?: string;
  private hasDeliveriesTable = false;
  private hasPageCallsTable = false;

  constructor(bot: string, client: WorkerdClient, options: { maxStorageBytes?: number } = {}) {
    this.bot = bot;
    this.client = client;
    this.maxStorageBytes = options.maxStorageBytes;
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

  markNativeSql(): void {
    if (this.event) this.event.nativeSql = true;
  }

  resetCaches(): void {
    this.lastMigrationFingerprint = undefined;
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
        nativeSql: false,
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

      // Roll back any unclosed nested transactions, matching LocalDatabase.prepareCommit.
      if (event.savepoints.length > 0) {
        event.stagedOps.length = event.savepoints[0]!;
        event.savepoints.length = 0;
      }

      const wrote = event.stagedOps.length > 0;
      if (event.stagedOps.length > 0) {
        try {
          await this.client.shardSql(this.bot, event.stagedOps, false, {
            ...(this.maxStorageBytes !== undefined ? { maxStorageBytes: this.maxStorageBytes } : {}),
          });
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
          sql: "delete from _camel_deliveries where at < ?",
          params: [Date.now() - DELIVERIES_KEPT_MS],
          kind: "exec",
        });
      }
      if (options.page !== undefined) {
        if (!this.hasPageCallsTable) {
          hostOps.push({ sql: PAGE_CALLS_TABLE });
        }
        hostOps.push({
          sql: `insert into _camel_page_calls (id, args, state, result, at) values (?, ?, ?, ?, ?)
            on conflict (id) do update set state = excluded.state, result = excluded.result`,
          params: [options.page.id, options.page.args, options.page.state, options.page.result, Date.now()],
          kind: "exec",
        });
        hostOps.push({
          sql: "delete from _camel_page_calls where at < ?",
          params: [Date.now() - PAGE_CALLS_KEPT_MS],
          kind: "exec",
        });
      }

      if (hostOps.length > 0) {
        try {
          await this.client.shardSql(this.bot, hostOps, false, {
            trusted: true,
            ...(this.maxStorageBytes !== undefined ? { maxStorageBytes: this.maxStorageBytes } : {}),
          });
        } catch (error) {
          throw translateWorkerdError(error);
        }
        if (options.delivery !== undefined) this.hasDeliveriesTable = true;
        if (options.page !== undefined) this.hasPageCallsTable = true;
      }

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

  async migrate(sqls: string[] = []): Promise<void> {
    const fingerprint = createHash("sha256").update(JSON.stringify(sqls)).digest("hex");
    if (this.lastMigrationFingerprint === fingerprint) return;
    try {
      await this.client.shardMigrate(this.bot, sqls, {
        ...(this.maxStorageBytes !== undefined ? { maxStorageBytes: this.maxStorageBytes } : {}),
      });
      this.lastMigrationFingerprint = fingerprint;
    } catch (error) {
      const translated = translateWorkerdError(error);
      throw new Error(`Storage migration failed: ${translated.message}`);
    }
  }

  async delivered(delivery: string): Promise<boolean> {
    const event = this.current();
    event.busy = "statement";
    try {
      if (!this.hasDeliveriesTable) {
        const existsResp = await this.client.shardSql(
          this.bot,
          [{ sql: "select 1 as ok from sqlite_schema where type = 'table' and name = '_camel_deliveries'", kind: "query" }],
          true,
        );
        if (!existsResp.results?.[0]?.rows?.length) return false;
        this.hasDeliveriesTable = true;
      }
      const resp = await this.client.shardSql(
        this.bot,
        [{ sql: "select 1 as ok from _camel_deliveries where id = ?", params: [delivery], kind: "query" }],
        true,
      );
      return Boolean(resp.results?.[0]?.rows?.length);
    } catch (error) {
      throw translateWorkerdError(error);
    } finally {
      event.busy = undefined;
    }
  }

  async pageCall(id: string): Promise<PageCallRecord | null> {
    const event = this.current();
    event.busy = "statement";
    try {
      if (!this.hasPageCallsTable) {
        const existsResp = await this.client.shardSql(
          this.bot,
          [{ sql: "select 1 as ok from sqlite_schema where type = 'table' and name = '_camel_page_calls'", kind: "query" }],
          true,
        );
        if (!existsResp.results?.[0]?.rows?.length) return null;
        this.hasPageCallsTable = true;
      }
      const resp = await this.client.shardSql(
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
      if (event.readOnly && write) throw new SqlRefused(READ_ONLY_REFUSAL);
      const batch = [...event.stagedOps, stmt];
      const resp = await this.client.shardSql(this.bot, batch, event.readOnly, {
        dryRun: true,
        ...(this.maxStorageBytes !== undefined ? { maxStorageBytes: this.maxStorageBytes } : {}),
      });
      if (write) event.stagedOps.push(stmt);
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
      if (event.readOnly && write) throw new SqlRefused(READ_ONLY_REFUSAL);
      const useDryRun = write || event.stagedOps.length > 0;
      const batch = useDryRun ? [...event.stagedOps, stmt] : [stmt];
      const resp = await this.client.shardSql(this.bot, batch, event.readOnly, {
        ...(useDryRun ? { dryRun: true } : {}),
        ...(this.maxStorageBytes !== undefined ? { maxStorageBytes: this.maxStorageBytes } : {}),
      });
      if (write) event.stagedOps.push(stmt);
      const last = resp.results?.[resp.results.length - 1];
      const rows = last?.rows ?? [];
      return rows.map(decodeWorkerdSqlRow);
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
    await reconstructLocalSqlite(path, this.client, this.bot);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.finish();
  }
}

export interface WorkerdBotStoreOptions {
  legacy: BotStore;
  db: pg.Pool;
  ownership: Ownership;
  client: WorkerdClient;
  mode: WorkerdStorageMode;
  /**
   * When true (default in `dual_lazy`), if lazy migration fails for a non-`NotOwner` reason
   * (e.g. transient workerd outage or checksum mismatch), fall back to legacy `BotStore`
   * so live bots experience zero downtime and zero data loss.
   */
  fallbackToLegacyOnMigrationError?: boolean;
  /** Optional storage cap forwarded to `BotShardDO`. */
  maxStorageBytes?: number;
  /** Optional pre-constructed `ShardMigrator` (e.g. for custom chunk sizes in tests). */
  migrator?: ShardMigrator;
}

/**
 * Feature-flagged storage adapter (`WORKERD_STORAGE_MODE`) bridging legacy `BotStore`
 * and `workerd` `BotShardDO`:
 *
 * - `"legacy"`: 100% current `BotStore` behavior.
 * - `"preview_only"`: all preview shards run natively on `BotShardDO` with zero `bot_owners`
 *   leases / local SQLite files / S3 snapshots; live shards stay on legacy `BotStore`.
 * - `"dual_lazy"`: previews on `BotShardDO`; live shards lazily & atomically migrate on first
 *   use (or via admin/sweep) with 100% SHA-256 verification.
 * - `"workerd"`: all new shards run directly on `BotShardDO`; any remaining legacy shards are
 *   migrated lazily before first use.
 */
export class WorkerdBotStore implements BotStoreLike {
  readonly mode: WorkerdStorageMode;
  readonly migrator: ShardMigrator;
  private readonly legacy: BotStore;
  private readonly db: pg.Pool;
  private readonly client: WorkerdClient;
  private readonly fallbackToLegacyOnMigrationError: boolean;
  private readonly maxStorageBytes?: number;
  /** Monotonic cache of shards confirmed on `'workerd'` (evicted on `destroy`). */
  private readonly knownWorkerd = new Set<string>();
  private readonly workerdDbs = new Map<string, WorkerdBotDatabase>();
  private readonly opening = new Map<string, Promise<BotDatabaseLike>>();

  constructor(options: WorkerdBotStoreOptions) {
    this.mode = options.mode;
    this.legacy = options.legacy;
    this.db = options.db;
    this.client = options.client;
    this.maxStorageBytes = options.maxStorageBytes;
    this.fallbackToLegacyOnMigrationError =
      options.fallbackToLegacyOnMigrationError ?? (options.mode === "dual_lazy");
    this.migrator =
      options.migrator ??
      new ShardMigrator({
        db: options.db,
        legacy: options.legacy,
        ownership: options.ownership,
        client: options.client,
        ...(options.maxStorageBytes !== undefined ? { maxStorageBytes: options.maxStorageBytes } : {}),
      });
  }

  /** Where `bot`'s events go: `"self"` for workerd shards (zero Postgres lease overhead), else legacy routing. */
  async route(bot: string): Promise<Route> {
    if (this.mode === "legacy") return this.legacy.route(bot);
    if (isPreviewShard(bot)) return "self";
    if (this.mode === "preview_only") return this.legacy.route(bot);

    if (this.knownWorkerd.has(bot)) return "self";
    const backend = await this.migrator.backendOf(bot);
    if (backend === "workerd") {
      this.knownWorkerd.add(bot);
      return "self";
    }
    // Unmigrated live shard: route to current legacy owner (if any) so migration acquires locally.
    return this.legacy.route(bot);
  }

  /** Open `bot` on `BotShardDO` (migrating lazily if needed) or legacy `BotStore` per `mode`. */
  async open(bot: string): Promise<BotDatabaseLike> {
    if (this.mode === "legacy") return this.legacy.open(bot);

    // Previews in preview_only / dual_lazy / workerd go straight to BotShardDO (zero bot_owners rows!).
    if (isPreviewShard(bot)) {
      // Only record per-server preview child shards (`...--g<guild>`) in `bot_shard_storage`
      // so `previewServers` and `destroy` can enumerate them without touching `bot_owners`.
      if (storeGroup(bot) !== bot && !this.knownWorkerd.has(bot)) {
        await this.db.query(
          `insert into bot_shard_storage (shard_id, storage_backend, migrated_at, updated_at)
           values ($1, 'workerd', now(), now())
           on conflict (shard_id) do nothing`,
          [bot],
        );
        this.knownWorkerd.add(bot);
      }
      return this.getOrCreateWorkerdDb(bot);
    }

    if (this.mode === "preview_only") {
      return this.legacy.open(bot);
    }

    // Fast path: already confirmed on workerd (zero Postgres query!).
    if (this.knownWorkerd.has(bot)) {
      return this.getOrCreateWorkerdDb(bot);
    }

    // Coalesce concurrent opens/migrations for the same live shard.
    const existing = this.opening.get(bot);
    if (existing) return existing;

    const pending = this.openLiveWorkerdOrMigrate(bot).finally(() => {
      if (this.opening.get(bot) === pending) this.opening.delete(bot);
    });
    this.opening.set(bot, pending);
    return pending;
  }

  private async openLiveWorkerdOrMigrate(bot: string): Promise<BotDatabaseLike> {
    const backend = await this.migrator.backendOf(bot);
    if (backend === "workerd") {
      this.knownWorkerd.add(bot);
      return this.getOrCreateWorkerdDb(bot);
    }

    try {
      await this.migrator.migrateShard(bot, { allowEmptyInit: true });
      this.knownWorkerd.add(bot);
      return this.getOrCreateWorkerdDb(bot);
    } catch (error) {
      if (error instanceof NotOwner) throw error;
      if (this.fallbackToLegacyOnMigrationError) {
        console.error(
          JSON.stringify({
            type: "workerd_shard_migration_fallback",
            shardId: bot,
            mode: this.mode,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        return this.legacy.open(bot);
      }
      throw error;
    }
  }

  private getOrCreateWorkerdDb(shardId: string): WorkerdBotDatabase {
    let db = this.workerdDbs.get(shardId);
    if (!db) {
      db = new WorkerdBotDatabase(shardId, this.client, {
        ...(this.maxStorageBytes !== undefined ? { maxStorageBytes: this.maxStorageBytes } : {}),
      });
      this.workerdDbs.set(shardId, db);
    }
    return db;
  }

  /** Release cached local handles for `bot`. */
  async release(bot: string, options: { compact?: boolean } = {}): Promise<void> {
    const db = this.workerdDbs.get(bot);
    if (db) {
      this.workerdDbs.delete(bot);
      await db.close();
    }
    if (!isPreviewShard(bot) || this.mode === "legacy") {
      await this.legacy.release(bot, options);
    }
  }

  /**
   * Delete all storage for `bot` (both `BotShardDO` shards + `bot_shard_storage` rows, and any
   * legacy `bot_owners`/`bot_log`/`bot_snapshots`/S3 state if present).
   */
  async destroy(bot: string): Promise<void> {
    if (this.mode === "legacy") {
      await this.legacy.destroy(bot);
      return;
    }

    const preview = isPreviewShard(bot);
    const isRoot = storeGroup(bot) === bot;

    // Collect all tracked workerd shards belonging to `bot`.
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
    if (preview || this.mode !== "preview_only" || this.knownWorkerd.has(bot) || this.workerdDbs.has(bot)) {
      toWipe.add(bot);
    }
    // Also wipe any cached guild/preview handles in memory.
    for (const cached of this.workerdDbs.keys()) {
      if (cached === bot || (isRoot && (cached.startsWith(`${bot}--g`) || cached.startsWith(`${bot}--preview-`)))) {
        toWipe.add(cached);
      }
    }

    for (const shardId of toWipe) {
      const handle = this.workerdDbs.get(shardId);
      this.workerdDbs.delete(shardId);
      this.knownWorkerd.delete(shardId);
      await handle?.close();
      await this.client.wipeShard(shardId);
    }

    if (toWipe.size > 0) {
      await this.db.query(
        "delete from bot_shard_storage where shard_id = any($1::text[])",
        [[...toWipe]],
      );
    }

    // Only touch legacy `BotStore.destroy` if legacy rows actually exist in `bot_owners` / `bot_snapshots` / `bot_log`.
    // This guarantees preview shards in `preview_only`+ mode NEVER create or touch `bot_owners` rows!
    const { rows: [hasLegacy] } = await this.db.query<{ exists: boolean }>(
      isRoot
        ? `select (
            exists (select 1 from bot_owners where bot = $1 or starts_with(bot, $1 || '--g'))
            or exists (select 1 from bot_snapshots where bot = $1 or starts_with(bot, $1 || '--g'))
            or exists (select 1 from bot_log where bot = $1 or starts_with(bot, $1 || '--g'))
          ) as exists`
        : `select (
            exists (select 1 from bot_owners where bot = $1)
            or exists (select 1 from bot_snapshots where bot = $1)
            or exists (select 1 from bot_log where bot = $1)
          ) as exists`,
      [bot],
    );
    if (hasLegacy?.exists) {
      await this.legacy.destroy(bot);
    }
  }

  /** Admin/ops helper: explicitly migrate a single shard (e.g., canary a test bot in production). */
  async migrateShard(
    shardId: string,
    options?: { force?: boolean; allowEmptyInit?: boolean },
  ): Promise<ShardMigrationResult> {
    const result = await this.migrator.migrateShard(shardId, options);
    this.knownWorkerd.add(shardId);
    return result;
  }

  /** Admin/ops helper: inspect rollout progress & recent migration errors. */
  migrationStatus(): Promise<StorageMigrationStatus> {
    return this.migrator.migrationStatus(this.mode);
  }

  /** Admin/ops helper: list unmigrated legacy live shards. */
  listLegacyShards(options?: { limit?: number; includePreviews?: boolean }): Promise<string[]> {
    return this.migrator.listLegacyShards(options);
  }

  /** Admin/ops helper: run a controlled background batch sweep across legacy live shards. */
  async sweepLegacyShards(options?: SweepLegacyOptions): Promise<SweepLegacyResult> {
    const res = await this.migrator.sweepLegacyShards(options);
    for (const id of res.migrated) this.knownWorkerd.add(id);
    for (const id of res.alreadyMigrated) this.knownWorkerd.add(id);
    return res;
  }

  async close(): Promise<void> {
    const handles = [...this.workerdDbs.values()];
    this.workerdDbs.clear();
    this.knownWorkerd.clear();
    await Promise.all(handles.map((db) => db.close()));
    await this.legacy.close();
  }
}
