import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { constants, DatabaseSync, type Session, type StatementSync } from "node:sqlite";
import type { SqlRow, SqlValue } from "../types.ts";
import { QuotaExceeded, SqlRefused, StatementTimeout } from "./errors.ts";
import { GuardedConnection } from "./guard.ts";
import { chain, decodeRecord, encodeRecord, GENESIS, type Step } from "./log.ts";
import { classify, hasSql } from "./sql-text.ts";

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
  maxBytes: 400 * 1024 * 1024,
  statementMs: 1_000,
  maxRows: 10_000,
  maxResultBytes: 4 * 1024 * 1024,
  maxEventBytes: 16 * 1024 * 1024,
};

/** What a restore starts from: the snapshot (gzipped, as stored) and the log records after it, as Postgres has them. */
export interface RestoreInput {
  snapshot?: { gzipped: Uint8Array; sha256: string; seq: number; hash: Uint8Array; key: string };
  rows: Array<{ seq: number; record: Uint8Array; hash: Uint8Array }>;
}

/** A position in the bot's log: the last record the file holds, and its link in the hash chain. */
export interface Position { seq: number; hash: Uint8Array }

/** A closed local cache, reusable only while its owner and durable log position are unchanged. */
export interface IdleFile extends Position { sha256: string }

/** The table in each bot's database of the events (inbox keys, agent turns) delivered to it, kept 30 days. */
const DELIVERIES_TABLE = "create table if not exists _camel_deliveries (id text primary key not null, at integer not null)";
const MIGRATIONS_TABLE = "create table if not exists _camel_migrations (id integer primary key, checksum text not null)";
const DELIVERIES_KEPT_MS = 30 * 24 * 3600_000;
/**
 * The table of page method calls by call id (docs/design/pages.md §3), written with the event's own writes: "started"
 * by an event of its own before the method runs, then its result ("ok", "failed") with the method's writes. Bot SQL may
 * read these two tables but not write them (native/sqlite-guard/guard.c).
 */
const PAGE_CALLS_TABLE = "create table if not exists _camel_page_calls (id text primary key not null, args text not null, state text not null, result text, at integer not null)";
const PAGE_CALLS_KEPT_MS = 24 * 3600_000;
/** What SQLite says to a write under `pragma query_only`, and what a data handler is told instead. */
const READ_ONLY_REFUSAL = "data handlers only read; do this in a method";

/**
 * A page method call's record: `args` the hash of its op, name, args and caller; `result` the JSON it returned ("ok"),
 * that JSON's hash when it was too big to keep ("done"), or its error ("failed").
 */
export interface PageCallRecord { id: string; args: string; state: "started" | "ok" | "done" | "failed"; result: string | null }
/** How deep a bot's transactions nest (lib/core runs each module's part of an event in one, and modules nest theirs). */
const MAX_TRANSACTIONS = 16;
/** Why an event whose transactions ended out of order can only abort: what it wrote may be in the wrong one. */
const OUT_OF_ORDER = "ctx.sql: a transaction ended out of order (two ran side by side, or one wasn't awaited), so this event's writes are undone: run transactions one after another, each awaited";

interface EventState {
  steps: Step[];
  /** The session recording row changes since the last step; none while a schema change runs. */
  session?: Session;
  /** sqlite_sequence as the event began, to see whether AUTOINCREMENT counters moved. */
  sequences: string;
  /**
   * The bot's open transactions (savepoints), outermost first: how many steps there were when each began. A nested one
   * is a savepoint inside the one around it, so its rollback undoes only its own writes.
   */
  transactions: number[];
  /** Set once SQLite rolled the event's transaction back by itself (an interrupt, a full disk): it can only abort. */
  broken?: Error;
  /** A page's data handler: `pragma query_only` is on, so nothing it runs writes. */
  readOnly?: boolean;
}

/**
 * A bot's local SQLite file and the SQLite side of its events. Everything here is synchronous and runs in a SQLite
 * worker thread (sqlite-worker.ts), never on the main thread: a bot's statement may run for up to its deadline, and that
 * must not stall other bots or the node's timers. BotDatabase, on the main thread, drives it and owns the Postgres side.
 *
 * Every event is one local transaction. `prepareCommit` turns what it wrote (session changesets, schema changes,
 * AUTOINCREMENT counters) into one record and leaves the transaction open; once the record is in the log the main thread
 * calls `finishCommit`, or `abort`.
 */
export class LocalDatabase {
  private readonly path: string;
  private readonly limits: StorageLimits;
  private connection?: GuardedConnection;
  private schemaVersion?: StatementSync;
  private position: Position = { seq: 0, hash: GENESIS };
  private event?: EventState;

  constructor(path: string, limits: StorageLimits) {
    this.path = path;
    this.limits = limits;
  }

  /**
   * Rebuild the file: check the snapshot against its sha256, apply each record after it in order (each must continue
   * the hash chain), then swap the result in. It always starts from the snapshot, so it can be run again.
   */
  restore(input: RestoreInput): Position {
    const building = `${this.path}.${randomUUID()}.restoring`;
    let seq = 0, hash: Uint8Array = GENESIS;
    try {
      if (input.snapshot) {
        const { gzipped, sha256, key } = input.snapshot;
        const file = gunzipSync(gzipped);
        if (createHash("sha256").update(file).digest("hex") !== sha256) throw new Error(`Snapshot ${key} does not match its checksum`);
        writeFileSync(building, file);
        ({ seq, hash } = input.snapshot);
      }
      const connection = new GuardedConnection(building);
      try {
        connection.trusted(db => db.exec("pragma journal_mode = delete; pragma synchronous = off"));
        // camel's own tables are there from the start, on every copy alike (never logged: each restore makes them), so
        // no bot table can take their names first (a rename) and the records' rows in them always have their table.
        connection.trusted(db => db.exec(`${DELIVERIES_TABLE}; ${PAGE_CALLS_TABLE}`));
        for (const row of input.rows) {
          if (row.seq !== seq + 1) throw new Error(`The log skips from ${seq} to ${row.seq}`);
          const link = chain(hash, row.seq, row.record);
          if (!link.equals(row.hash)) throw new Error(`Record ${row.seq} does not continue its hash chain`);
          replay(connection, decodeRecord(row.record));
          seq = row.seq;
          hash = link;
        }
      } finally { connection.close(); }
      this.close();
      for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(this.path + suffix, { force: true });
      renameSync(building, this.path);
    } finally { rmSync(building, { force: true }); }
    const connection = this.connection = new GuardedConnection(this.path);
    connection.trusted(db => {
      // Durability is the log's: the local file needs no fsync.
      db.exec("pragma journal_mode = wal; pragma synchronous = off");
      const pageSize = Number((db.prepare("pragma page_size").get() as { page_size: number }).page_size);
      db.exec(`pragma max_page_count = ${Math.max(1, Math.floor(this.limits.maxBytes / pageSize))}`);
    });
    this.schemaVersion = connection.db.prepare("pragma schema_version");
    this.position = { seq, hash };
    return this.position;
  }

  /** Close the handle and fingerprint the checkpointed file. No snapshot is uploaded for idle eviction. */
  closeIdle(): IdleFile {
    if (this.event) throw new Error("Cannot idle-close an active database");
    const position = this.position;
    this.close();
    return { ...position, sha256: createHash("sha256").update(readFileSync(this.path)).digest("hex") };
  }

  /** Reopen an unchanged local cache. The caller has already checked its position against the durable log. */
  reopen(file: IdleFile): boolean {
    try {
      if (createHash("sha256").update(readFileSync(this.path)).digest("hex") !== file.sha256) return false;
      const connection = this.connection = new GuardedConnection(this.path);
      connection.trusted(db => {
        db.exec("pragma journal_mode = wal; pragma synchronous = off");
        const pageSize = Number((db.prepare("pragma page_size").get() as { page_size: number }).page_size);
        db.exec(`pragma max_page_count = ${Math.max(1, Math.floor(this.limits.maxBytes / pageSize))}`);
      });
      this.schemaVersion = connection.db.prepare("pragma schema_version");
      this.position = { seq: file.seq, hash: file.hash };
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  private get open(): GuardedConnection {
    if (!this.connection) throw new Error("The database is not open");
    return this.connection;
  }

  /**
   * `readOnly`: a page's data handler, under `pragma query_only` (#677's read-only mode), which the bot's SQL cannot
   * turn off (the guard's PRAGMA allowlist), so even a write passed to query() is refused. Every way the event ends
   * turns it off again.
   */
  begin(readOnly = false) {
    if (this.event) throw new Error("An event is already open");
    this.open.trusted(db => db.exec(readOnly ? "pragma query_only = on; begin" : "pragma query_only = off; begin immediate"));
    this.event = { steps: [], sequences: this.sequences(), session: this.open.db.createSession(), transactions: [], ...(readOnly ? { readOnly: true } : {}) };
  }

  /** Apply bot-supplied SQL under the same authorizer and deadline as event SQL. */
  migrate(sqls: string[]) {
    const event = this.current();
    const exists = this.open.trusted(db => db.prepare("select 1 from sqlite_schema where type = 'table' and name = '_camel_migrations'").get());
    const rows = exists ? this.open.trusted(db => db.prepare("select id, checksum from _camel_migrations order by id").all()) as Array<{ id: number; checksum: string }> : [];
    if (rows.length > sqls.length) throw new Error("Migrations are append-only: an applied migration was removed");
    const hashes = sqls.map(sql => createHash("sha256").update(sql).digest("hex"));
    for (let i = 0; i < rows.length; i++) if (rows[i].id !== i || rows[i].checksum !== hashes[i]) throw new Error(`Migration ${i + 1} changed after it was applied`);
    if (rows.length === sqls.length) return;
    this.hostTable(event, MIGRATIONS_TABLE);
    for (let i = rows.length; i < sqls.length; i++) {
      // Execute each statement through the normal event recorder. DDL is retained as schema; DML, including
      // nondeterministic expressions and trigger effects, is captured as rows and never evaluated on restore.
      const started = performance.now();
      for (const statement of this.open.statements(sqls[i])) {
        if (!hasSql(statement)) continue;
        if (performance.now() - started >= this.limits.statementMs) throw new StatementTimeout(`The migration ran longer than ${this.limits.statementMs} ms`);
        if (classify(statement) === "schema") {
          try { this.open.migrationSchema(() => this.exec(statement, [])); }
          catch (error) {
            if (/authorized/i.test((error as Error).message)) throw new SqlRefused("Migration schema statements cannot write other tables through triggers or foreign-key actions; perform those data changes explicitly before the schema change");
            throw error;
          }
        } else this.exec(statement, []);
      }
      this.hostWrite("insert into _camel_migrations (id, checksum) values (?, ?)", [i, hashes[i]]);
    }
  }

  /**
   * End the event's writing: its record and the position it takes in the log, with the transaction left open (null
   * when it wrote nothing: then it is committed already). `delivery` is recorded in it, with the event's writes.
   * `wrote`: whether the handler itself changed rows the commit keeps (bot_events.worked, src/app/dispatcher.ts), not
   * counting the delivery's row, which is camel's.
   */
  prepareCommit(delivery?: string, page?: PageCallRecord): { record: Uint8Array; seq: number; hash: Uint8Array; wrote: boolean } | null {
    const event = this.current();
    if (event.readOnly) throw new Error("A read-only event cannot commit");
    // A transaction the handler left open is rolled back, as closing a connection would; the delivery is written after,
    // so that rollback never takes it.
    while (event.transactions.length) this.undo(event);
    // The handler's run of row changes ends here, before the delivery's row: whether it holds rows is whether the
    // handler wrote. A schema change alone, an AUTOINCREMENT counter, or rows changed back aren't rows changed. With a
    // delivery, its row is a step of its own after them (as around a schema change), which replay applies in order: the
    // changeset is still built once.
    this.cut(event);
    const wrote = event.steps.some(step => step.type === "changeset");
    if (delivery !== undefined) {
      // Without a session the delivery's row would go unlogged: then the event can only abort.
      try { event.session = this.open.db.createSession(); }
      catch (error) { event.broken = error as Error; throw error; }
      this.hostTable(event, DELIVERIES_TABLE);
      // Already there when an earlier commit's append landed though it seemed to fail (BotDatabase.commitEvent).
      this.hostWrite("insert into _camel_deliveries (id, at) values (?, ?) on conflict (id) do nothing", [delivery, Date.now()]);
      this.hostWrite("delete from _camel_deliveries where at < ?", [Date.now() - DELIVERIES_KEPT_MS]);
      this.cut(event);
    }
    if (page !== undefined) {
      // As a delivery's: after the handler's own rows, in a step of its own, so the rollback of a transaction it left
      // open never takes it, and `wrote` stays the handler's word.
      try { event.session ??= this.open.db.createSession(); }
      catch (error) { event.broken = error as Error; throw error; }
      this.hostTable(event, PAGE_CALLS_TABLE);
      this.hostWrite(`insert into _camel_page_calls (id, args, state, result, at) values (?, ?, ?, ?, ?)
        on conflict (id) do update set state = excluded.state, result = excluded.result`, [page.id, page.args, page.state, page.result, Date.now()]);
      this.hostWrite("delete from _camel_page_calls where at < ?", [Date.now() - PAGE_CALLS_KEPT_MS]);
      this.cut(event);
    }
    const sequences = this.sequences();
    if (sequences !== event.sequences) event.steps.push({ type: "sequence", rows: JSON.parse(sequences) });
    if (!event.steps.length) {
      this.open.trusted(db => db.exec("commit"));
      this.event = undefined;
      return null;
    }
    const record = encodeRecord(event.steps);
    if (record.byteLength > this.limits.maxEventBytes) throw new QuotaExceeded(`This event wrote ${record.byteLength} bytes of changes, more than the ${this.limits.maxEventBytes} allowed`);
    const seq = this.position.seq + 1;
    return { record, seq, hash: chain(this.position.hash, seq, record), wrote };
  }

  /** The record is in the log: commit locally, at its position. */
  finishCommit(position: Position) {
    this.current();
    this.event = undefined;
    this.open.trusted(db => db.exec("commit"));
    this.position = position;
  }

  /** Whether an event that committed recorded `delivery` (`prepareCommit`). */
  delivered(delivery: string): boolean {
    this.current();
    return this.open.trusted(db => !!db.prepare("select 1 from sqlite_schema where type = 'table' and name = '_camel_deliveries'").get()
      && !!db.prepare("select 1 from _camel_deliveries where id = ?").get(delivery));
  }

  /** The record of page method call `id` the bot's committed events hold, read in the open event (null: none). */
  pageCall(id: string): PageCallRecord | null {
    this.current();
    return this.open.trusted(db => {
      if (!db.prepare("select 1 from sqlite_schema where type = 'table' and name = '_camel_page_calls'").get()) return null;
      const row = db.prepare("select id, args, state, result from _camel_page_calls where id = ?").get(id) as PageCallRecord | undefined;
      return row ? { id: row.id, args: row.args, state: row.state, result: row.result } : null;
    });
  }

  /** Roll the event back, if one is open. */
  abort() {
    const event = this.event;
    this.event = undefined;
    event?.session?.close();
    if (this.connection?.db.isOpen && this.connection.db.isTransaction) this.connection.trusted(db => db.exec("rollback"));
    if (this.connection?.db.isOpen) this.connection.trusted(db => db.exec("pragma query_only = off"));
  }

  /** One of camel's own tables, made in the event when missing: logged as a schema change, as the bot's are. */
  private hostTable(event: EventState, sql: string) {
    const before = this.schemaVersion!.get()?.schema_version;
    this.cut(event);
    this.open.trusted(db => db.exec(sql));
    if (this.schemaVersion!.get()?.schema_version !== before) event.steps.push({ type: "schema", sql });
    event.session = this.open.db.createSession();
  }

  /** A write of camel's own (its tables, which the bot's SQL can't write), under the statement deadline. */
  private hostWrite(sql: string, params: SqlValue[]) {
    this.open.deadline(this.limits.statementMs);
    // Triggers off: none of the bot's code runs inside camel's own writes (no bot table can reference these tables, so
    // no foreign key action reaches the bot's tables either: hostReference).
    this.open.triggers(false);
    try { this.open.trusted(db => db.prepare(sql).run(...params)); }
    catch (error) {
      const translated = translate(error, this.limits);
      if (this.event && !this.open.db.isTransaction) this.event.broken = translated;
      throw translated;
    } finally {
      this.open.triggers(true);
      this.open.deadline(0);
    }
  }


  private current(): EventState {
    if (!this.event) throw new Error("No event is open: SQL runs only inside a handler");
    if (this.event.broken) throw this.event.broken;
    return this.event;
  }

  /** End the current run of row changes: its changeset becomes a step. */
  private cut(event: EventState) {
    if (!event.session) return;
    // Sessions read the schema with SQL of their own, which the authorizer must let through.
    const changeset = this.open.trusted(() => event.session!.changeset());
    event.session.close();
    event.session = undefined;
    if (changeset.byteLength) event.steps.push({ type: "changeset", bytes: changeset });
  }

  private sequences(): string {
    return this.open.trusted(db => {
      // SQLite creates the table with the first AUTOINCREMENT table.
      if (!db.prepare("select 1 from sqlite_schema where name = 'sqlite_sequence'").get()) return "[]";
      return JSON.stringify(db.prepare("select name, seq from sqlite_sequence order by name").all());
    });
  }

  exec(sql: string, params: SqlValue[]): { changes: number; lastInsertRowid: number | null } {
    return this.statement(sql, params, statement => {
      const { changes, lastInsertRowid } = statement.run(...params);
      return { changes: Number(changes), lastInsertRowid: Number(changes) ? Number(lastInsertRowid) : null };
    });
  }

  query(sql: string, params: SqlValue[]): SqlRow[] {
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

  /** A transaction, or one inside the open one (a nested savepoint): its depth (1 the outermost), 16 at most. */
  beginTransaction(): number {
    const event = this.current();
    if (event.transactions.length >= MAX_TRANSACTIONS) throw new Error(`Transactions nest ${MAX_TRANSACTIONS} deep at most`);
    this.cut(event);
    this.open.trusted(db => db.exec(`savepoint bot_transaction_${event.transactions.length}`));
    event.transactions.push(event.steps.length);
    event.session = this.open.db.createSession();
    return event.transactions.length;
  }

  /**
   * The transaction at `depth` (the innermost when left out) ends: its writes join the one around it (or the event's).
   * Only the innermost can: another depth means they ended out of order, and the event can only abort.
   */
  commitTransaction(depth?: number) {
    const event = this.current();
    if (!event.transactions.length && depth === undefined) throw new Error("No transaction is open");
    if (depth !== undefined && (depth < 1 || depth !== event.transactions.length)) this.outOfOrder(event);
    this.open.trusted(db => db.exec(`release bot_transaction_${event.transactions.length - 1}`));
    event.transactions.pop();
  }

  /**
   * Undo the transaction at `depth` (the innermost when left out), with any still open inside it. One already undone
   * (by one around it) means what it wrote since went elsewhere: the event can only abort.
   */
  rollbackTransaction(depth?: number) {
    const event = this.current();
    if (!event.transactions.length && depth === undefined) throw new Error("No transaction is open");
    const level = depth ?? event.transactions.length;
    if (level < 1 || level > event.transactions.length) this.outOfOrder(event);
    while (event.transactions.length >= level) this.undo(event);
  }

  private outOfOrder(event: EventState): never {
    event.broken = new SqlRefused(OUT_OF_ORDER);
    throw event.broken;
  }

  /** Undo the innermost open transaction: its rows, its schema changes and its log steps. */
  private undo(event: EventState) {
    event.session?.close();
    const depth = event.transactions.length - 1;
    this.open.trusted(db => db.exec(`rollback to bot_transaction_${depth}; release bot_transaction_${depth}`));
    // Schema changes made inside it are undone too.
    event.steps.length = event.transactions.pop()!;
    event.session = this.open.db.createSession();
  }

  private statement<T>(sql: string, params: SqlValue[], run: (statement: StatementSync) => T): T {
    const event = this.current();
    if (typeof sql !== "string") throw new SqlRefused("SQL must be a string");
    if (!Array.isArray(params) || !params.every(value => value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint" || value instanceof Uint8Array)) {
      throw new SqlRefused("Parameters must be strings, numbers, bigints, null or bytes");
    }
    if (classify(sql) === "schema") return this.schemaChange(event, sql, params, run);
    const version = this.schemaVersion!.get();
    try { return this.bounded(event, () => run(this.open.db.prepare(sql))); }
    finally {
      // classify() said this changes no schema; were it wrong, the log would miss the change.
      if (!event.broken && this.schemaVersion!.get()?.schema_version !== version?.schema_version) {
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
    this.open.trusted(db => db.exec("savepoint schema_change"));
    let done = false;
    const before = this.schemaVersion!.get()?.schema_version;
    try {
      const result = this.bounded(event, () => run(this.open.db.prepare(sql)));
      const problem = this.open.trusted(db => keylessTable(db) ?? hostReference(db));
      if (problem) throw new SqlRefused(problem);
      this.open.trusted(db => db.exec("release schema_change"));
      done = true;
      // One that changed nothing (`create table if not exists`, which ctx.kv runs in each event using it) is not logged.
      if (this.schemaVersion!.get()?.schema_version !== before) event.steps.push({ type: "schema", sql });
      return result;
    } catch (error) {
      if (!done && !event.broken && this.open.db.isTransaction) this.open.trusted(db => db.exec("rollback to schema_change; release schema_change"));
      throw error;
    } finally {
      if (!event.broken) event.session = this.open.db.createSession();
    }
  }

  /** Run one of the bot's statements under the statement deadline, translating SQLite's refusals. */
  private bounded<T>(event: EventState, work: () => T): T {
    this.open.deadline(this.limits.statementMs);
    try { return work(); }
    catch (error) {
      const translated = event.readOnly && /attempt to write a readonly database/.test((error as Error)?.message ?? "") ? new SqlRefused(READ_ONLY_REFUSAL) : translate(error, this.limits);
      // An interrupt or a full disk can roll the whole transaction back: then the event can only abort.
      if (!this.open.db.isTransaction) event.broken = translated;
      throw translated;
    } finally { this.open.deadline(0); }
  }

  /**
   * A gzipped consistent copy of the committed database (`VACUUM INTO` on a second connection, which sees only committed
   * transactions) and the log position it holds, or null when that is not past `after`.
   */
  snapshot(after: number): (Position & { gzipped: Uint8Array; sha256: string; bytes: number }) | null {
    const { seq, hash } = this.position;
    if (seq <= after) return null;
    const copy = `${this.path}.${randomUUID()}.snapshot`;
    try {
      this.copyTo(copy);
      const file = readFileSync(copy);
      return { seq, hash, gzipped: gzipSync(file), sha256: createHash("sha256").update(file).digest("hex"), bytes: file.byteLength };
    } finally { rmSync(copy, { force: true }); }
  }

  /** A consistent copy of the committed database at `path`. */
  exportTo(path: string) {
    if (!this.connection) throw new Error("The database is not open");
    rmSync(path, { force: true });
    this.copyTo(path);
  }

  private copyTo(path: string) {
    const reader = new DatabaseSync(this.path, { readOnly: true });
    try { reader.exec(`vacuum into '${path.replaceAll("'", "''")}'`); }
    finally { reader.close(); }
  }

  close() {
    this.abort();
    this.connection?.close();
    this.connection = undefined;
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
export function keylessTable(db: DatabaseSync): string | undefined {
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

/**
 * Why the schema reaches into camel's own tables, if it does: a foreign key to one would let a write of camel's run
 * the bot's foreign key actions and triggers, or fail it.
 */
export function hostReference(db: DatabaseSync): string | undefined {
  const found = db.prepare(`select m.name as name, f."table" as target from sqlite_schema m join pragma_foreign_key_list(m.name) f
    where m.type = 'table' and f."table" like '\\_camel\\_%' escape '\\' limit 1`).get() as { name: string; target: string } | undefined;
  return found ? `Table ${found.name} references ${found.target}, one of camel's own tables: a bot's tables can't reference them` : undefined;
}

function translate(error: unknown, limits: StorageLimits): Error {
  const message = (error as Error)?.message ?? String(error);
  if (/^interrupted$/.test(message)) return new StatementTimeout(`The statement ran longer than ${limits.statementMs} ms`);
  if (/database or disk is full/.test(message)) return new QuotaExceeded(`The database is full (${limits.maxBytes} bytes at most)`);
  if (/not authorized|authorization denied/.test(message)) return new SqlRefused(`Not allowed: ${message}`);
  return error instanceof Error ? error : new Error(message);
}
