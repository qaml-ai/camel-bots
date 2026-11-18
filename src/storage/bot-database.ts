import { join } from "node:path";
import type pg from "pg";
import type { BotHost, BotStorage, SqlRow, SqlValue } from "../types.ts";
import { LostClaim } from "./errors.ts";
import { DEFAULT_LIMITS, type PageCallRecord, type IdleFile, type Position, type RestoreInput, type StorageLimits } from "./local-db.ts";
import { appendRecord, readLog, recordSnapshot } from "./log.ts";
import type { ObjectStore } from "./object-store.ts";
import type { Claim, Ownership } from "./ownership.ts";
import type { SqliteWorkers, WorkerSlot } from "./worker-pool.ts";

export { DEFAULT_LIMITS, type PageCallRecord, type StorageLimits };

/** A page call's deadline passed before its turn came (`beginEvent`'s `deadline`): it never began. */
export class TurnExpired extends Error {
  constructor() { super("The page call expired while waiting for the bot's turn: nothing of it ran"); }
}

type BotSql = BotHost["sql"];

/** When a snapshot is taken by itself, after a commit: this many records, or bytes of them, since the last. */
export interface CompactionPolicy { records: number; bytes: number }
export const DEFAULT_COMPACTION: CompactionPolicy = { records: 1_000, bytes: 32 * 1024 * 1024 };

/** A bot id names files and object keys, so it is kept plain. */
export const BOT_ID = /^[A-Za-z0-9_-]{1,128}$/;

interface EventState {
  /** What is running for the event now (a statement, or the commit): nothing else may start meanwhile. */
  busy?: "statement" | "commit";
  /** Set when the event's SQLite worker died under it: it can only fail. */
  lost?: Error;
}

export interface ReopenState {
  claim: Claim;
  file: IdleFile;
  snapshotSeq: number;
  bytesSinceSnapshot: number;
}

export interface BotDatabaseOptions {
  bot: string;
  /** Where the local file lives (`<dir>/<bot>.sqlite`): a cache, rebuilt from the log on every acquire. */
  dir: string;
  db: pg.Pool;
  objects: ObjectStore;
  ownership: Ownership;
  claim: Claim;
  /** The node's SQLite workers: the bot's local database lives on one of them. */
  workers: SqliteWorkers;
  limits?: Partial<StorageLimits>;
  compaction?: Partial<CompactionPolicy>;
}

/**
 * One bot's storage on the node that owns it (BotStorage; BotHost["sql"] for its handlers).
 *
 * Every event is one local transaction: `beginEvent`, the handler's statements, then `commitEvent`, which has the bot's
 * SQLite worker turn what the event wrote into one record, appends it to the bot's log in Postgres under the owner's
 * epoch, and only then commits locally and resolves. So when `commitEvent` resolves the event's writes are durable, and
 * the local file never holds writes the log does not. `abortEvent` rolls back. Events run one at a time (`beginEvent`
 * waits its turn). A bot's own begin/commit/rollback is a savepoint inside the event.
 *
 * SQLite runs on a worker thread (local-db.ts, worker-pool.ts); this class, on the main thread, keeps ownership, the
 * Postgres log, object storage and the order of calls. The local file is only a cache: every acquire rebuilds it from
 * the latest snapshot and the log after it, and so does the next event after a failed append (it may yet have landed)
 * or after the worker died.
 */
export class BotDatabase implements BotStorage, BotSql {
  readonly bot: string;
  readonly limits: StorageLimits;
  readonly claim: Claim;
  private readonly options: BotDatabaseOptions;
  private readonly compaction: CompactionPolicy;
  private readonly path: string;
  private readonly slot: WorkerSlot;
  private seq = 0;
  private snapshotSeq = 0;
  private bytesSinceSnapshot = 0;
  private event?: EventState;
  private waiting: Array<{ lane: "interactive" | "background" | "barrier"; page: boolean; start: () => void }> = [];
  private endTurn?: () => void;
  private turns = 0;
  /** Set when the local file may not match the log (an append failed, the worker died): rebuilt before the next event. */
  private stale = false;
  private closed = false;
  private touchedAt = Date.now();
  private exports = 0;
  private compacting?: Promise<{ seq: number } | undefined>;

  private constructor(options: BotDatabaseOptions) {
    if (!BOT_ID.test(options.bot)) throw new Error(`Bad bot id: ${options.bot}`);
    this.options = options;
    this.bot = options.bot;
    this.claim = options.claim;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.compaction = { ...DEFAULT_COMPACTION, ...options.compaction };
    this.path = join(options.dir, `${options.bot}.sqlite`);
    this.slot = options.workers.pin(options.bot, () => this.workerLost());
  }

  /** Open an acquired store from durable storage, or reuse an intact idle cache under the same claim. */
  static async open(options: BotDatabaseOptions, reopen?: ReopenState): Promise<BotDatabase> {
    const database = new BotDatabase(options);
    try { if (!reopen || !(await database.reopen(reopen))) await database.restore(); }
    catch (error) { await database.slot.release(); throw error; }
    return database;
  }

  /** BotHost["sql"] for the event's handler: this database's own statement methods. */
  get sql(): BotSql { return this; }

  /** The log position the local file reflects. */
  get position() { return { seq: this.seq, snapshotSeq: this.snapshotSeq }; }

  /** Which SQLite worker the bot is pinned to. */
  get worker() { return this.slot.index; }

  /** Read the latest snapshot and the log after it, and have the worker rebuild the file from them (local-db.ts). */
  private async restore() {
    const { snapshot, rows } = await readLog(this.options.db, this.bot);
    const input: RestoreInput = { rows };
    if (snapshot) {
      const gzipped = await this.options.objects.get(snapshot.key);
      if (!gzipped) throw new Error(`Snapshot ${snapshot.key} of bot ${this.bot} is missing`);
      input.snapshot = { gzipped, sha256: snapshot.sha256, seq: snapshot.seq, hash: snapshot.hash, key: snapshot.key };
    }
    try {
      const { seq } = await this.slot.call<Position>("restore", this.path, this.limits, input);
      this.seq = seq;
    } catch (error) {
      throw new Error(`Bot ${this.bot}: ${(error as Error).message}`);
    }
    this.snapshotSeq = snapshot?.seq ?? 0;
    this.bytesSinceSnapshot = rows.reduce((total, row) => total + row.record.byteLength, 0);
    this.stale = false;
  }

  private async reopen(state: ReopenState): Promise<boolean> {
    if (state.claim !== this.claim || !this.options.ownership.holds(state.claim)) return false;
    const { rows: [latest] } = await this.options.db.query<{ seq: string; hash: Buffer }>(`
      select seq, hash from (
        (select seq, hash from bot_log where bot = $1 order by seq desc limit 1)
        union all select seq, hash from bot_snapshots where bot = $1
      ) positions order by seq desc limit 1`, [this.bot]);
    if (Number(latest?.seq ?? 0) !== state.file.seq || (latest && !latest.hash.equals(Buffer.from(state.file.hash)))) return false;
    if (!(await this.slot.call<boolean>("reopen", this.path, this.limits, state.file))) return false;
    this.seq = state.file.seq;
    this.snapshotSeq = state.snapshotSeq;
    this.bytesSinceSnapshot = state.bytesSinceSnapshot;
    return true;
  }

  /** Release an idle handle while keeping enough state to reuse its local cache under this same claim. */
  async closeIdle(): Promise<ReopenState | undefined> {
    if (this.idleSince === undefined || this.closed) throw new Error("Cannot idle-close an active database");
    this.closed = true;
    const reusable = !this.stale;
    try {
      const file = reusable ? await this.slot.call<IdleFile>("closeIdle") : undefined;
      return file ? { claim: this.claim, file, snapshotSeq: this.snapshotSeq, bytesSinceSnapshot: this.bytesSinceSnapshot } : undefined;
    } finally { await this.slot.release(); }
  }

  private workerLost() {
    this.stale = true;
    if (this.event) this.event.lost = new Error("The bot's SQLite worker stopped during the event: its writes were not kept");
  }

  private owned() {
    if (this.closed || !this.options.ownership.holds(this.claim)) throw new LostClaim(this.bot);
  }

  /** Events running or waiting their turn (`beginEvent`): how many a new one would wait behind. */
  get queued() { return this.turns; }

  get idleSince(): number | undefined { return this.turns || this.compacting || this.exports ? undefined : this.touchedAt; }

  touch() { this.touchedAt = Date.now(); }

  /** Waiting only; `queued` also includes the running event. */
  get backlog() { return Math.max(0, this.turns - 1); }

  /**
   * Page calls waiting (`beginEvent`'s `page`): in `backlog` too, but not the bot's own waits, which alone decide its
   * shedding and its rate waits (src/app/dispatcher.ts), so a burst of page reads never slows or drops its own events.
   */
  get pages(): number {
    let count = 0;
    for (const turn of this.waiting) if (turn.page) count++;
    return count;
  }

  /** Waiting in `lane` (`backlog` counts every lane); without page calls when `pages` is false. */
  waitingIn(lane: "interactive" | "background" | "barrier", { pages = true } = {}): number {
    let count = 0;
    for (const turn of this.waiting) if (turn.lane === lane && (pages || !turn.page)) count++;
    return count;
  }

  /**
   * Interactive events pass background work, but never pass an agent/tool or other default caller. `page`: a page
   * call's turn, counted in `pages`.
   */
  async beginEvent(lane: "interactive" | "background" | "barrier" = "barrier", options: { readOnly?: boolean; deadline?: number; page?: boolean } = {}): Promise<void> {
    // A page call's deadline counts from when it was asked (#677): one still waiting for its turn then leaves the line.
    if (options.deadline !== undefined && options.deadline <= Date.now()) throw new TurnExpired();
    const previous = this.turns++;
    if (previous) await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const turn = { lane, page: options.page === true, start: () => { clearTimeout(timer); resolve(); } };
      this.waiting.push(turn);
      if (options.deadline !== undefined) timer = setTimeout(() => {
        const index = this.waiting.indexOf(turn);
        if (index < 0) return;
        this.waiting.splice(index, 1);
        this.turns--;
        reject(new TurnExpired());
      }, Math.max(0, options.deadline - Date.now()));
    });
    this.endTurn = () => {
      this.turns--;
      const barrier = this.waiting.findIndex(turn => turn.lane === "barrier");
      const interactive = this.waiting.findIndex((turn, i) => turn.lane === "interactive" && (barrier < 0 || i < barrier));
      const next = this.waiting.splice(interactive < 0 ? 0 : interactive, 1)[0];
      next?.start();
    };
    try {
      if (options.deadline !== undefined && options.deadline <= Date.now()) throw new TurnExpired();
      this.owned();
      // A bot whose statements keep hitting their deadline moves to a worker of its own (worker-pool.ts).
      if (await this.slot.isolate()) this.stale = true;
      if (this.stale) await this.restore();
      this.event = {};
      // A page's data handler reads only (LocalDatabase.begin): it is rolled back, never committed.
      await this.slot.call("begin", options.readOnly === true);
    } catch (error) {
      this.finish();
      throw error;
    }
  }

  /**
   * Make the event's writes durable, then commit them locally. Resolves with the record's position in the log (null
   * when the event wrote nothing). `delivery` is recorded with them (`delivered`), after a transaction the bot left
   * open is rolled back. On a failed append the local transaction rolls back and the event fails, but the append may
   * still have landed (its outcome is unknown); the file is rebuilt from the log before the next event. The event ends
   * however this goes, unless it was committing already. `wrote`: whether the event's own statements changed rows it
   * kept, the delivery's row aside (LocalDatabase.prepareCommit; bot_events.worked): told with the commit, at no cost of
   * its own.
   */
  async commitEvent(options: { delivery?: string; page?: PageCallRecord } = {}): Promise<{ seq: number | null; wrote: boolean }> {
    const event = this.event;
    if (!event) throw new Error("No event is open");
    if (event.busy === "commit") throw new Error("The event cannot commit while it is already committing");
    const running = event.busy;
    event.busy = "commit";
    let done = false;
    try {
      if (running) throw new Error("The event cannot commit while a statement runs");
      if (event.lost) throw event.lost;
      const prepared = await this.slot.call<{ record: Uint8Array; seq: number; hash: Uint8Array; wrote: boolean } | null>("prepareCommit", options.delivery, options.page);
      if (!prepared) { done = true; return { seq: null, wrote: false }; }
      const { record, seq, hash, wrote } = prepared;
      if (event.lost) throw event.lost;
      this.owned();
      try { await appendRecord(this.options.db, this.claim, seq, Buffer.from(record), Buffer.from(hash)); }
      catch (error) { this.stale = true; throw error; }
      // Durable from here: whatever happens locally, the next open replays it.
      done = true;
      try { await this.slot.call("finishCommit", { seq, hash }); }
      catch (error) { this.stale = true; console.error(JSON.stringify({ type: "bot_local_commit_failed", bot: this.bot, error: (error as Error).message })); }
      this.seq = seq;
      this.bytesSinceSnapshot += record.byteLength;
      if (seq - this.snapshotSeq >= this.compaction.records || this.bytesSinceSnapshot >= this.compaction.bytes) {
        void this.compact().catch(error => console.error(JSON.stringify({ type: "bot_compaction_failed", bot: this.bot, error: (error as Error).message })));
      }
      return { seq, wrote };
    } finally {
      if (!done) this.rollBack();
      this.finish();
    }
  }

  /** Roll the event back (not once its commit has begun: that ends it either way). */
  abortEvent(): void {
    if (!this.event || this.event.busy === "commit") return;
    this.rollBack();
    this.finish();
  }

  /** Have the worker roll back; the next operation on it (the next event's begin) runs after. */
  private rollBack() {
    this.slot.call("abort").catch(error => {
      this.stale = true;
      console.error(JSON.stringify({ type: "bot_rollback_failed", bot: this.bot, error: (error as Error).message }));
    });
  }

  private finish() {
    this.event = undefined;
    this.touchedAt = Date.now();
    const endTurn = this.endTurn;
    this.endTurn = undefined;
    endTurn?.();
  }

  /**
   * Run one call of the event on the worker. The runtime sends one at a time per event; one that arrives anyway must
   * not run inside another, or slip into the transaction after its record was cut (it would commit locally without being
   * logged).
   */
  private async call<T>(op: string, ...args: unknown[]): Promise<T> {
    const event = this.event;
    if (!event) throw new Error("No event is open: SQL runs only inside a handler");
    if (event.lost) throw event.lost;
    if (event.busy) throw new Error(`Another SQL call of this event is still running (${event.busy === "commit" ? "the event is committing" : "a statement"}): await each call before the next`);
    event.busy = "statement";
    try { return await this.slot.call<T>(op, ...args); }
    finally { event.busy = undefined; }
  }

  /** Validate append-only migrations and durably commit pending scripts before the handler's event. */
  async migrate(sqls: string[] = []): Promise<void> {
    await this.beginEvent();
    try {
      await this.call("migrate", sqls);
      await this.commitEvent();
    } catch (error) {
      this.abortEvent();
      throw new Error(`Storage migration failed: ${(error as Error).message}`);
    }
  }

  /**
   * Whether an event that committed recorded `delivery` (an inbox key, an agent turn's: Dispatcher), read in the open
   * event. Events run one at a time, so once one has committed with it, every later event sees it.
   */
  delivered(delivery: string): Promise<boolean> { return this.call("delivered", delivery); }

  /** Page method call `id`'s record in the bot's committed events (`commitEvent`'s `page`), read in the open event. */
  pageCall(id: string): Promise<PageCallRecord | null> { return this.call("pageCall", id); }

  exec(sql: string, params: SqlValue[] = []): Promise<{ changes: number; lastInsertRowid: number | null }> { return this.call("exec", sql, params); }
  query(sql: string, params: SqlValue[] = []): Promise<SqlRow[]> { return this.call("query", sql, params); }
  /** A transaction (nested in the open one): its depth, which commit and rollback name. */
  begin(): Promise<number> { return this.call("beginTransaction"); }
  commit(depth?: number): Promise<void> { return this.call("commitTransaction", depth); }
  rollback(depth?: number): Promise<void> { return this.call("rollbackTransaction", depth); }

  /**
   * Write a snapshot to object storage and drop the log records it covers. The worker takes the copy (`VACUUM INTO`,
   * which sees only committed transactions) and says which log position it holds. The upload happens outside any
   * database transaction; then one short transaction, fenced by the claim, records it and deletes the records it covers.
   */
  compact(): Promise<{ seq: number } | undefined> {
    return this.compacting ??= this.snapshot().finally(() => { this.compacting = undefined; });
  }

  private async snapshot(): Promise<{ seq: number } | undefined> {
    this.owned();
    const copy = await this.slot.call<(Position & { gzipped: Uint8Array; sha256: string; bytes: number }) | null>("snapshot", this.snapshotSeq);
    if (!copy) return undefined;
    const { seq, hash, gzipped, sha256, bytes } = copy;
    // The epoch keeps a fenced owner's late upload from overwriting its successor's snapshot of the same position.
    const key = `snapshots/${this.bot}/${seq}-${this.claim.epoch}.sqlite.gz`;
    await this.options.objects.put(key, gzipped);
    // The snapshot it replaces stays: SnapshotGc deletes it after a grace period, keeping the latest two per bot.
    const { recorded } = await recordSnapshot(this.options.db, this.claim, { seq, key, sha256, hash: Buffer.from(hash), bytes });
    if (!recorded) return undefined;
    if (seq > this.snapshotSeq) {
      this.snapshotSeq = seq;
      this.bytesSinceSnapshot = 0;
    }
    return { seq };
  }

  /** A consistent copy of the committed database, for the bot's owner to download. */
  async exportTo(path: string): Promise<void> {
    if (this.closed) throw new Error("The database is closed");
    this.exports++;
    try { await this.slot.call("exportTo", path); } finally { this.exports--; this.touchedAt = Date.now(); }
  }

  /** Stop serving: an open event is rolled back, and the local database leaves its worker. */
  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    this.finish();
    return this.slot.release();
  }
}
