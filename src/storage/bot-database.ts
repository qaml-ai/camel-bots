import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip as gunzipCallback, gzip as gzipCallback } from "node:zlib";
import { constants, DatabaseSync, type Session, type StatementSync } from "node:sqlite";
import type pg from "pg";
import type { BotHost, BotStorage, SqlRow, SqlValue } from "../types.ts";
import { LostClaim, QuotaExceeded, SqlRefused, StatementTimeout } from "./errors.ts";
import { GuardedConnection } from "./guard.ts";
import { appendRecord, chain, decodeRecord, encodeRecord, GENESIS, readLog, recordSnapshot, type Step } from "./log.ts";
import type { ObjectStore } from "./object-store.ts";
import type { Claim, Ownership } from "./ownership.ts";
import { classify } from "./sql-text.ts";

type BotSql = BotHost["sql"];

const gzip = promisify(gzipCallback);
const gunzip = promisify(gunzipCallback);

export interface StorageLimits {
  /** The database's size cap (page_count × page_size), enforced by SQLite's max_page_count: writes past it fail. */
  maxBytes: number;
  /** How long one statement may run before SQLite interrupts it. */
  statementMs: number;
  /** The most rows, and bytes (strings and blobs at their length, numbers at 8), one query may return. */
  maxRows: number;
  maxResultBytes: number;
  /** The largest log record one event may write. */
  maxEventBytes: number;
}

export const DEFAULT_LIMITS: StorageLimits = {
  maxBytes: 100 * 1024 * 1024,
  statementMs: 1_000,
  maxRows: 10_000,
  maxResultBytes: 4 * 1024 * 1024,
  maxEventBytes: 16 * 1024 * 1024,
};

/** When a snapshot is taken by itself, after a commit: this many records, or bytes of them, since the last. */
export interface CompactionPolicy { records: number; bytes: number }
export const DEFAULT_COMPACTION: CompactionPolicy = { records: 1_000, bytes: 32 * 1024 * 1024 };

/** A bot id names files and object keys, so it is kept plain. */
const BOT_ID = /^[A-Za-z0-9_-]{1,128}$/;

interface EventState {
  steps: Step[];
  /** The session recording row changes since the last step; none while a schema change runs. */
  session?: Session;
  /** sqlite_sequence as the event began, to see whether AUTOINCREMENT counters moved. */
  sequences: string;
  /** The bot's open transaction (a savepoint), and how many steps there were when it began. */
  transaction?: { mark: number };
  /** Set once SQLite rolled the event's transaction back by itself (an interrupt, a full disk): it can only abort. */
  broken?: Error;
  /** What is running for the event now (a statement, or the commit's append): nothing else may start meanwhile. */
  busy?: "statement" | "commit";
}

export interface BotDatabaseOptions {
  bot: string;
  /** Where the local file lives (`<dir>/<bot>.sqlite`): a cache, rebuilt from the log on every acquire. */
  dir: string;
  db: pg.Pool;
  objects: ObjectStore;
  ownership: Ownership;
  claim: Claim;
  limits?: Partial<StorageLimits>;
  compaction?: Partial<CompactionPolicy>;
}

/**
 * One bot's SQLite database on the node that owns it (BotHost["sql"] for its handlers).
 *
 * Every event is one local transaction: `beginEvent`, the handler's statements, then `commitEvent`, which turns what the
 * event wrote (session changesets, schema changes, AUTOINCREMENT counters) into one record, appends it to the bot's log
 * in Postgres under the owner's epoch, and only then commits locally and resolves. So when `commitEvent` resolves the
 * event's writes are durable, and the local file never holds writes the log does not. `abortEvent` rolls back. Events
 * run one at a time (`beginEvent` waits its turn). A bot's own begin/commit/rollback is a savepoint inside the event.
 *
 * The local file is only a cache: every acquire rebuilds it from the latest snapshot and the log after it (`open`), and
 * after a failed append it is rebuilt again before the next event, since that append may yet have landed.
 */
export class BotDatabase implements BotStorage, BotSql {
  readonly bot: string;
  readonly limits: StorageLimits;
  readonly claim: Claim;
  private readonly options: BotDatabaseOptions;
  private readonly compaction: CompactionPolicy;
  private readonly path: string;
  private connection!: GuardedConnection;
  private schemaVersion!: StatementSync;
  /** The last record in the log, and its link in the hash chain. */
  private seq = 0;
  private hash: Buffer = GENESIS;
  private snapshotSeq = 0;
  private bytesSinceSnapshot = 0;
  private event?: EventState;
  private turn: Promise<void> = Promise.resolve();
  private endTurn?: () => void;
  /** Set when the local file may not match the log (an append failed): rebuilt before the next event. */
  private stale = false;
  private closed = false;
  private compacting?: Promise<{ seq: number } | undefined>;

  private constructor(options: BotDatabaseOptions) {
    if (!BOT_ID.test(options.bot)) throw new Error(`Bad bot id: ${options.bot}`);
    this.options = options;
    this.bot = options.bot;
    this.claim = options.claim;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.compaction = { ...DEFAULT_COMPACTION, ...options.compaction };
    this.path = join(options.dir, `${options.bot}.sqlite`);
  }

  /** Open a bot this node has just acquired: rebuild its file from the latest snapshot and the log after it. */
  static async open(options: BotDatabaseOptions): Promise<BotDatabase> {
    const database = new BotDatabase(options);
    await database.restore();
    return database;
  }

  /** BotHost["sql"] for the event's handler: this database's own statement methods. */
  get sql(): BotSql { return this; }

  /** The log position the local file reflects. */
  get position() { return { seq: this.seq, snapshotSeq: this.snapshotSeq }; }

  /**
   * Rebuild the local file: download and verify the snapshot (its sha256), apply each record after it in order (each
   * must continue the hash chain), then swap the result in. It always starts from the snapshot, so it can be run again.
   */
  private async restore() {
    const { db, objects } = this.options;
    const { snapshot, rows } = await readLog(db, this.bot);
    const building = `${this.path}.${randomUUID()}.restoring`;
    let seq = 0, hash: Buffer = GENESIS;
    try {
      if (snapshot) {
        const packed = await objects.get(snapshot.key);
        if (!packed) throw new Error(`Snapshot ${snapshot.key} of bot ${this.bot} is missing`);
        const file = await gunzip(packed);
        if (createHash("sha256").update(file).digest("hex") !== snapshot.sha256) throw new Error(`Snapshot ${snapshot.key} of bot ${this.bot} does not match its checksum`);
        await writeFile(building, file);
        ({ seq, hash } = snapshot);
      }
      const connection = new GuardedConnection(building);
      try {
        connection.trusted(db => db.exec("pragma journal_mode = delete; pragma synchronous = off"));
        for (const row of rows) {
          if (row.seq !== seq + 1) throw new Error(`The log of bot ${this.bot} skips from ${seq} to ${row.seq}`);
          const link = chain(hash, row.seq, row.record);
          if (!link.equals(row.hash)) throw new Error(`Record ${row.seq} of bot ${this.bot} does not continue its hash chain`);
          replay(connection, decodeRecord(row.record));
          seq = row.seq;
          hash = link;
        }
      } finally { connection.close(); }
      this.connection?.close();
      for (const suffix of ["", "-wal", "-shm", "-journal"]) await rm(this.path + suffix, { force: true });
      await rename(building, this.path);
    } finally { await rm(building, { force: true }); }
    this.connection = new GuardedConnection(this.path);
    this.connection.trusted(db => {
      // Durability is the log's: the local file needs no fsync.
      db.exec("pragma journal_mode = wal; pragma synchronous = off");
      const pageSize = Number((db.prepare("pragma page_size").get() as { page_size: number }).page_size);
      db.exec(`pragma max_page_count = ${Math.max(1, Math.floor(this.limits.maxBytes / pageSize))}`);
    });
    this.schemaVersion = this.connection.db.prepare("pragma schema_version");
    this.seq = seq;
    this.hash = hash;
    this.snapshotSeq = snapshot?.seq ?? 0;
    this.bytesSinceSnapshot = rows.reduce((total, row) => total + row.record.byteLength, 0);
    this.stale = false;
  }

  private owned() {
    if (this.closed || !this.options.ownership.holds(this.claim)) throw new LostClaim(this.bot);
  }

  /** Start an event: waits for the one before to finish, then opens its transaction. */
  async beginEvent(): Promise<void> {
    const previous = this.turn;
    let endTurn!: () => void;
    this.turn = new Promise(resolve => { endTurn = resolve; });
    await previous;
    this.endTurn = endTurn;
    try {
      this.owned();
      if (this.stale) await this.restore();
      this.connection.trusted(db => db.exec("begin immediate"));
      this.event = { steps: [], sequences: this.sequences(), session: this.connection.db.createSession() };
    } catch (error) {
      this.finish();
      throw error;
    }
  }

  /**
   * Make the event's writes durable, then commit them locally. Resolves with the record's position in the log (null
   * when the event wrote nothing). On a failed append the local transaction rolls back and the event fails, but the
   * append may still have landed (its outcome is unknown); the file is rebuilt from the log before the next event.
   */
  async commitEvent(): Promise<{ seq: number | null }> {
    const event = this.event;
    if (!event) throw new Error("No event is open");
    if (event.busy) throw new Error(`The event cannot commit while ${event.busy === "commit" ? "it is already committing" : "a statement runs"}`);
    event.busy = "commit";
    try {
      if (event.broken) throw event.broken;
      // A transaction the handler left open is rolled back, as closing a connection would.
      if (event.transaction) this.undo(event);
      this.cut(event);
      const sequences = this.sequences();
      if (sequences !== event.sequences) event.steps.push({ type: "sequence", rows: JSON.parse(sequences) });
      if (!event.steps.length) {
        this.connection.trusted(db => db.exec("commit"));
        return { seq: null };
      }
      const record = encodeRecord(event.steps);
      if (record.byteLength > this.limits.maxEventBytes) throw new QuotaExceeded(`This event wrote ${record.byteLength} bytes of changes, more than the ${this.limits.maxEventBytes} allowed`);
      this.owned();
      const seq = this.seq + 1, hash = chain(this.hash, seq, record);
      try { await appendRecord(this.options.db, this.claim, seq, record, hash); }
      catch (error) { this.stale = true; throw error; }
      // Durable from here: whatever happens locally, the next open replays it.
      try { this.connection.trusted(db => db.exec("commit")); }
      catch (error) { this.stale = true; console.error(JSON.stringify({ type: "bot_local_commit_failed", bot: this.bot, error: (error as Error).message })); }
      this.seq = seq;
      this.hash = hash;
      this.bytesSinceSnapshot += record.byteLength;
      if (seq - this.snapshotSeq >= this.compaction.records || this.bytesSinceSnapshot >= this.compaction.bytes) {
        void this.compact().catch(error => console.error(JSON.stringify({ type: "bot_compaction_failed", bot: this.bot, error: (error as Error).message })));
      }
      return { seq };
    } finally {
      this.end(event);
    }
  }

  /** Roll the event back (not once its commit has begun: that ends it either way). */
  abortEvent(): void {
    if (this.event && this.event.busy !== "commit") this.end(this.event);
  }

  private end(event: EventState) {
    event.session?.close();
    event.session = undefined;
    try { if (this.connection.db.isOpen && this.connection.db.isTransaction) this.connection.trusted(db => db.exec("rollback")); }
    catch (error) { this.stale = true; console.error(JSON.stringify({ type: "bot_rollback_failed", bot: this.bot, error: (error as Error).message })); }
    this.finish();
  }

  private finish() {
    this.event = undefined;
    const endTurn = this.endTurn;
    this.endTurn = undefined;
    endTurn?.();
  }

  private current(): EventState {
    if (!this.event) throw new Error("No event is open: SQL runs only inside a handler");
    if (this.event.broken) throw this.event.broken;
    // The runtime sends one call at a time per event; one that arrives anyway must not run inside another, or slip into
    // the transaction after its record was cut (it would commit locally without being logged).
    if (this.event.busy) throw new Error(`Another SQL call of this event is still running (${this.event.busy === "commit" ? "the event is committing" : "a statement"}): await each call before the next`);
    return this.event;
  }

  /** End the current run of row changes: its changeset becomes a step. */
  private cut(event: EventState) {
    if (!event.session) return;
    // Sessions read the schema with SQL of their own, which the authorizer must let through.
    const changeset = this.connection.trusted(() => event.session!.changeset());
    event.session.close();
    event.session = undefined;
    if (changeset.byteLength) event.steps.push({ type: "changeset", bytes: changeset });
  }

  private sequences(): string {
    return this.connection.trusted(db => {
      // SQLite creates the table with the first AUTOINCREMENT table.
      if (!db.prepare("select 1 from sqlite_schema where name = 'sqlite_sequence'").get()) return "[]";
      return JSON.stringify(db.prepare("select name, seq from sqlite_sequence order by name").all());
    });
  }

  async exec(sql: string, params: SqlValue[] = []): Promise<{ changes: number; lastInsertRowid: number | null }> {
    return this.statement(sql, params, statement => {
      const { changes, lastInsertRowid } = statement.run(...params);
      return { changes: Number(changes), lastInsertRowid: Number(changes) ? Number(lastInsertRowid) : null };
    });
  }

  async query(sql: string, params: SqlValue[] = []): Promise<SqlRow[]> {
    return this.statement(sql, params, statement => {
      const rows: SqlRow[] = [];
      let bytes = 0;
      for (const row of statement.iterate(...params)) {
        if (rows.length >= this.limits.maxRows) throw new QuotaExceeded(`The query returned more than ${this.limits.maxRows} rows`);
        for (const value of Object.values(row)) bytes += typeof value === "string" ? value.length : value instanceof Uint8Array ? value.byteLength : 8;
        if (bytes > this.limits.maxResultBytes) throw new QuotaExceeded(`The query returned more than ${this.limits.maxResultBytes} bytes`);
        rows.push({ ...row } as SqlRow);
      }
      return rows;
    });
  }

  async begin() {
    const event = this.current();
    if (event.transaction) throw new Error("A transaction is already open");
    this.cut(event);
    this.connection.trusted(db => db.exec("savepoint bot_transaction"));
    event.transaction = { mark: event.steps.length };
    event.session = this.connection.db.createSession();
  }

  async commit() {
    const event = this.current();
    if (!event.transaction) throw new Error("No transaction is open");
    this.connection.trusted(db => db.exec("release bot_transaction"));
    event.transaction = undefined;
  }

  async rollback() {
    const event = this.current();
    if (!event.transaction) throw new Error("No transaction is open");
    this.undo(event);
  }

  private undo(event: EventState) {
    event.session?.close();
    this.connection.trusted(db => db.exec("rollback to bot_transaction; release bot_transaction"));
    // Schema changes made inside it are undone too.
    event.steps.length = event.transaction!.mark;
    event.transaction = undefined;
    event.session = this.connection.db.createSession();
  }

  private statement<T>(sql: string, params: SqlValue[], run: (statement: StatementSync) => T): T {
    const event = this.current();
    event.busy = "statement";
    try { return this.unguarded(event, sql, params, run); }
    finally { event.busy = undefined; }
  }

  private unguarded<T>(event: EventState, sql: string, params: SqlValue[], run: (statement: StatementSync) => T): T {
    if (typeof sql !== "string") throw new SqlRefused("SQL must be a string");
    if (!Array.isArray(params) || !params.every(value => value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint" || value instanceof Uint8Array)) {
      throw new SqlRefused("Parameters must be strings, numbers, bigints, null or bytes");
    }
    if (classify(sql) === "schema") return this.schemaChange(event, sql, params, run);
    const version = this.schemaVersion.get();
    try { return this.bounded(event, () => run(this.connection.db.prepare(sql))); }
    finally {
      // classify() said this changes no schema; were it wrong, the log would miss the change.
      if (!event.broken && this.schemaVersion.get()?.schema_version !== version?.schema_version) {
        event.broken = new SqlRefused("This statement changed the schema without CREATE, ALTER or DROP");
      }
    }
  }

  /** A schema change: logged as its SQL (sessions record rows only), between the changesets before and after it. */
  private schemaChange<T>(event: EventState, sql: string, params: SqlValue[], run: (statement: StatementSync) => T): T {
    if (params.length) throw new SqlRefused("CREATE, ALTER and DROP take no parameters");
    // Row changes the statement itself makes (a dropped table's foreign key actions) are not recorded: replaying the
    // statement makes them again.
    this.cut(event);
    this.connection.trusted(db => db.exec("savepoint schema_change"));
    let done = false;
    const before = this.schemaVersion.get()?.schema_version;
    try {
      const result = this.bounded(event, () => run(this.connection.db.prepare(sql)));
      const problem = this.connection.trusted(keylessTable);
      if (problem) throw new SqlRefused(problem);
      this.connection.trusted(db => db.exec("release schema_change"));
      done = true;
      // One that changed nothing (`create table if not exists`, which ctx.kv runs in each event using it) is not logged.
      if (this.schemaVersion.get()?.schema_version !== before) event.steps.push({ type: "schema", sql });
      return result;
    } catch (error) {
      if (!done && !event.broken && this.connection.db.isTransaction) this.connection.trusted(db => db.exec("rollback to schema_change; release schema_change"));
      throw error;
    } finally {
      if (!event.broken) event.session = this.connection.db.createSession();
    }
  }

  /** Run one of the bot's statements under the statement deadline, translating SQLite's refusals. */
  private bounded<T>(event: EventState, work: () => T): T {
    this.connection.deadline(this.limits.statementMs);
    try { return work(); }
    catch (error) {
      const translated = translate(error, this.limits);
      // An interrupt or a full disk can roll the whole transaction back: then the event can only abort.
      if (!this.connection.db.isTransaction) event.broken = translated;
      throw translated;
    } finally { this.connection.deadline(0); }
  }

  /**
   * Write a snapshot to object storage and drop the log records it covers. The copy is taken in one synchronous step
   * between commits (`VACUUM INTO` on a second connection, which sees only committed transactions), so it matches the
   * log position read beside it. The upload happens outside any database transaction; then one short transaction, fenced
   * by the claim, records it and deletes the records it covers.
   */
  compact(): Promise<{ seq: number } | undefined> {
    return this.compacting ??= this.snapshot().finally(() => { this.compacting = undefined; });
  }

  private async snapshot(): Promise<{ seq: number } | undefined> {
    this.owned();
    const seq = this.seq, hash = this.hash;
    if (seq <= this.snapshotSeq) return undefined;
    const copy = `${this.path}.${randomUUID()}.snapshot`;
    try {
      this.copyTo(copy);
      const file = await readFile(copy);
      // The epoch keeps a fenced owner's late upload from overwriting its successor's snapshot of the same position.
      const key = `snapshots/${this.bot}/${seq}-${this.claim.epoch}.sqlite.gz`;
      await this.options.objects.put(key, await gzip(file));
      const { recorded, replaced } = await recordSnapshot(this.options.db, this.claim, { seq, key, sha256: createHash("sha256").update(file).digest("hex"), hash, bytes: file.byteLength });
      if (!recorded) return undefined;
      if (seq > this.snapshotSeq) {
        this.snapshotSeq = seq;
        this.bytesSinceSnapshot = 0;
      }
      if (replaced) await this.options.objects.delete(replaced).catch(error => console.error(JSON.stringify({ type: "bot_snapshot_delete_failed", key: replaced, error: (error as Error).message })));
      return { seq };
    } finally { await rm(copy, { force: true }); }
  }

  /** A consistent copy of the committed database, for the bot's owner to download. */
  async exportTo(path: string): Promise<void> {
    if (this.closed) throw new Error("The database is closed");
    await rm(path, { force: true });
    this.copyTo(path);
  }

  private copyTo(path: string) {
    const reader = new DatabaseSync(this.path, { readOnly: true });
    try { reader.exec(`vacuum into '${path.replaceAll("'", "''")}'`); }
    finally { reader.close(); }
  }

  /** Stop serving: an open event is rolled back. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.abortEvent();
    this.connection.close();
  }
}

/** Apply one record to a database being rebuilt. */
function replay(connection: GuardedConnection, steps: Step[]) {
  connection.trusted(db => {
    for (const step of steps) {
      if (step.type === "schema") {
        // As it first ran: with foreign keys on, so a dropped table's foreign key actions happen again.
        db.exec(step.sql);
      } else if (step.type === "changeset") {
        // A changeset holds every row its event changed, those that triggers and foreign key actions changed too.
        db.exec("pragma foreign_keys = off");
        connection.triggers(false);
        try {
          const applied = db.applyChangeset(step.bytes, { onConflict: () => constants.SQLITE_CHANGESET_ABORT });
          if (!applied) throw new Error("A changeset did not apply cleanly: the database differs from the log");
        } finally {
          connection.triggers(true);
          db.exec("pragma foreign_keys = on");
        }
      } else {
        db.exec("delete from sqlite_sequence");
        const insert = db.prepare("insert into sqlite_sequence (name, seq) values (?, ?)");
        for (const row of step.rows) insert.run(row.name, row.seq);
      }
    }
  });
}

/**
 * Why the schema cannot be logged, if it cannot: sessions record only rows of tables with a primary key, and skip rows
 * whose key holds a NULL, which an ordinary table's non-INTEGER key allows.
 */
function keylessTable(db: DatabaseSync): string | undefined {
  const tables = db.prepare("select name, wr from pragma_table_list where schema = 'main' and type = 'table' and name not like 'sqlite\\_%' escape '\\'").all() as Array<{ name: string; wr: number }>;
  const keys = db.prepare("select name, type, \"notnull\" from pragma_table_info(?) where pk > 0");
  for (const table of tables) {
    const columns = keys.all(table.name) as Array<{ name: string; type: string; notnull: number }>;
    if (!columns.length) return `Table ${table.name} needs a PRIMARY KEY (for example id INTEGER PRIMARY KEY): changes to tables without one cannot be saved`;
    if (table.wr || (columns.length === 1 && columns[0].type.toUpperCase() === "INTEGER")) continue;
    const nullable = columns.find(column => !column.notnull);
    if (nullable) return `Column ${table.name}.${nullable.name} is part of the PRIMARY KEY, so declare it NOT NULL`;
  }
  return undefined;
}

function translate(error: unknown, limits: StorageLimits): Error {
  const message = (error as Error)?.message ?? String(error);
  if (/^interrupted$/.test(message)) return new StatementTimeout(`The statement ran longer than ${limits.statementMs} ms`);
  if (/database or disk is full/.test(message)) return new QuotaExceeded(`The database is full (${limits.maxBytes} bytes at most)`);
  if (/not authorized|authorization denied/.test(message)) return new SqlRefused(`Not allowed: ${message}`);
  return error instanceof Error ? error : new Error(message);
}
