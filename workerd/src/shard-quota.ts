/** The slice of DurableObjectStorage the tracker uses (structural, so Node tests can fake it). */
export interface QuotaStorage {
  sql: { exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] } };
  transactionSync<T>(fn: () => T): T;
}

const QUOTA_TABLE_SQL =
  "create table if not exists _camel_quota (day text primary key not null, rows_written integer not null, rows_read integer not null)";

/**
 * SQLite usage caps are OBSERVE-ONLY while this is false (Miguel's call: nothing may block a bot for usage). A crossed
 * cap never throws or refuses a query; the first crossing per cap per UTC day is logged and handed to the node (result
 * `capsObserved`), which records an ops_event `sqlite_cap_observed`. The cap numbers stay as reference data
 * (wrangler.jsonc). Miguel turns enforcement back on by setting this to true.
 */
export const SQLITE_CAP_ENFORCEMENT = false;

export type SqliteCapName = "daily_write" | "daily_read" | "event_read";
export interface SqliteCapObservation {
  cap: SqliteCapName;
  limit: number;
  value: number;
  day: string;
}

export interface ShardQuotaSnapshot {
  day: string;
  rowsWritten: number;
  maxRowsWritten: number;
  rowsRead: number;
  maxRowsRead: number;
  maxEventRowsRead: number;
}

export function parsePositiveInt(raw: string | undefined): number {
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function utcDayString(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Per-shard daily SQLite rowsWritten/rowsRead quota tracker with lazy persistence.
 * Zero overhead when all caps are 0/unset; when enabled, loads once per DO cold start and flushes
 * every >= 250 writes or >= 500,000 reads (<0.4% write overhead).
 */
export class ShardQuotaTracker {
  private readonly storage: QuotaStorage;
  readonly maxDailyRowsWritten: number;
  readonly maxDailyRowsRead: number;
  readonly maxEventRowsRead: number;
  private loaded = false;
  private tableReady = false;
  private dayPruned = "";
  private day = "";
  private rowsWritten = 0;
  private rowsRead = 0;
  private dirtyWrites = 0;
  private dirtyReads = 0;
  private readonly observedCaps = new Set<string>();
  private pendingObservations: SqliteCapObservation[] = [];

  constructor(
    storage: QuotaStorage,
    limits: { maxDailyRowsWritten: number; maxDailyRowsRead: number; maxEventRowsRead: number },
  ) {
    this.storage = storage;
    this.maxDailyRowsWritten = limits.maxDailyRowsWritten;
    this.maxDailyRowsRead = limits.maxDailyRowsRead;
    this.maxEventRowsRead = limits.maxEventRowsRead;
  }

  get enabled(): boolean {
    return this.maxDailyRowsWritten > 0 || this.maxDailyRowsRead > 0 || this.maxEventRowsRead > 0;
  }

  resetCache(): void {
    this.loaded = false;
    this.tableReady = false;
    this.dayPruned = "";
    this.day = "";
    this.rowsWritten = 0;
    this.rowsRead = 0;
    this.dirtyWrites = 0;
    this.dirtyReads = 0;
  }

  private ensureCurrentDay(): void {
    const today = utcDayString();
    if (!this.loaded && (this.maxDailyRowsWritten > 0 || this.maxDailyRowsRead > 0)) {
      this.loaded = true;
      this.day = today;
      try {
        const exists = this.storage.sql
          .exec("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '_camel_quota' LIMIT 1")
          .toArray();
        if (exists.length > 0) {
          const row = this.storage.sql
            .exec("SELECT rows_written, rows_read FROM _camel_quota WHERE day = ? LIMIT 1", today)
            .toArray()[0] as { rows_written?: number; rows_read?: number } | undefined;
          if (row) {
            this.rowsWritten = Number(row.rows_written ?? 0);
            this.rowsRead = Number(row.rows_read ?? 0);
          }
        }
      } catch {
        // Best-effort load; never block execution on quota metadata read failure.
      }
      return;
    }
    if (this.day !== today) {
      this.day = today;
      this.rowsWritten = 0;
      this.rowsRead = 0;
      this.dirtyWrites = 0;
      this.dirtyReads = 0;
    }
  }

  /** Observe-only: first crossing per cap per UTC day is queued for the node and logged; never throws. */
  private observeCap(cap: SqliteCapName, limit: number, value: number): void {
    const day = utcDayString();
    const key = `${day}:${cap}`;
    if (this.observedCaps.has(key)) return;
    for (const k of this.observedCaps) if (!k.startsWith(day)) this.observedCaps.delete(k);
    this.observedCaps.add(key);
    this.pendingObservations.push({ cap, limit, value, day });
    console.log(JSON.stringify({ type: "sqlite_cap_observed", cap, limit, value, day }));
  }

  /** The observations made since the last call (each cap at most once a day). */
  drainObservations(): SqliteCapObservation[] {
    const out = this.pendingObservations;
    this.pendingObservations = [];
    return out;
  }

  checkBeforeWrite(eventRowsWritten: number): void {
    if (this.maxDailyRowsWritten <= 0) return;
    this.ensureCurrentDay();
    const value = this.rowsWritten + eventRowsWritten;
    if (value >= this.maxDailyRowsWritten) {
      if (!SQLITE_CAP_ENFORCEMENT) return this.observeCap("daily_write", this.maxDailyRowsWritten, value);
      throw new Error(
        `SQLite daily write limit reached (${this.maxDailyRowsWritten.toLocaleString()} rows/day); resets at 00:00 UTC`,
      );
    }
  }

  checkAfterRead(eventRowsRead: number): void {
    if (this.maxEventRowsRead > 0 && eventRowsRead > this.maxEventRowsRead) {
      if (!SQLITE_CAP_ENFORCEMENT) this.observeCap("event_read", this.maxEventRowsRead, eventRowsRead);
      else {
        throw new Error(
          `SQLite per-event read limit reached (${this.maxEventRowsRead.toLocaleString()} rows/event); add an index to reduce full-table scans`,
        );
      }
    }
    if (this.maxDailyRowsRead > 0) {
      this.ensureCurrentDay();
      const value = this.rowsRead + eventRowsRead;
      if (value > this.maxDailyRowsRead) {
        if (!SQLITE_CAP_ENFORCEMENT) return this.observeCap("daily_read", this.maxDailyRowsRead, value);
        throw new Error(
          `SQLite daily read limit reached (${this.maxDailyRowsRead.toLocaleString()} rows/day); resets at 00:00 UTC`,
        );
      }
    }
  }

  recordEvent(eventRowsWritten: number, eventRowsRead: number): void {
    if (this.maxDailyRowsWritten <= 0 && this.maxDailyRowsRead <= 0) return;
    if (eventRowsWritten <= 0 && eventRowsRead <= 0) return;
    this.ensureCurrentDay();
    this.rowsWritten += eventRowsWritten;
    this.rowsRead += eventRowsRead;
    this.dirtyWrites += eventRowsWritten;
    this.dirtyReads += eventRowsRead;
    if (
      this.dirtyWrites >= 1_000 ||
      this.dirtyReads >= 500_000 ||
      (this.maxDailyRowsWritten > 0 && this.rowsWritten >= this.maxDailyRowsWritten) ||
      (this.maxDailyRowsRead > 0 && this.rowsRead >= this.maxDailyRowsRead)
    ) {
      this.flush();
    }
  }

  private flush(): void {
    try {
      this.storage.transactionSync(() => {
        if (!this.tableReady) {
          this.storage.sql.exec(QUOTA_TABLE_SQL).toArray();
          this.tableReady = true;
        }
        this.storage.sql
          .exec(
            "insert into _camel_quota (day, rows_written, rows_read) values (?, ?, ?) on conflict (day) do update set rows_written = excluded.rows_written, rows_read = excluded.rows_read",
            this.day,
            this.rowsWritten,
            this.rowsRead,
          )
          .toArray();
        if (this.dayPruned !== this.day) {
          this.storage.sql.exec("delete from _camel_quota where day < ?", this.day).toArray();
          this.dayPruned = this.day;
        }
      });
      this.dirtyWrites = 0;
      this.dirtyReads = 0;
    } catch {
      // Never fail an event because of quota persistence.
    }
  }

  snapshot(): ShardQuotaSnapshot {
    this.ensureCurrentDay();
    return {
      day: this.day || utcDayString(),
      rowsWritten: this.rowsWritten,
      maxRowsWritten: this.maxDailyRowsWritten,
      rowsRead: this.rowsRead,
      maxRowsRead: this.maxDailyRowsRead,
      maxEventRowsRead: this.maxEventRowsRead,
    };
  }
}

